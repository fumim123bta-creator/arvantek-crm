// Conexão com o WhatsApp (Baileys): UMA SESSÃO POR NÚMERO, cada uma com QR, reconexão,
// limites anti-ban, presença e fila por chat próprios.
import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, Browsers } from 'baileys';
import { SESSIONS_DIR, LEGACY_AUTH_DIR, LOG_DIR } from './config.js';
import { log } from './log.js';
import { setStatus, setInstance, getSentToday, countSent, setLimitWarning } from './status.js';
import { sleep, randInt, phoneVariants, nowIso } from './util.js';
import { cur, inSession } from './scope.js';

const handlers = {};
export function setHandlers(h) { Object.assign(handlers, h); }

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
const waLogger = pino({ level: 'warn' }, pino.destination({ dest: path.join(LOG_DIR, `baileys-${new Date().toISOString().slice(0, 10)}.log`), mkdir: true, sync: false }));

let waVersion = null;
async function waWebVersion() {
  if (waVersion) return waVersion;
  try {
    // OBRIGATÓRIO: sem a versão atual do WhatsApp Web o login é recusado com erro 405
    const r = await Promise.race([fetchLatestWaWebVersion(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10_000))]);
    if (r?.version) { waVersion = r.version; setTimeout(() => { waVersion = null; }, 6 * 3_600_000); }
  } catch (e) { log.warn('Versao do WhatsApp Web nao obtida:', e.message); }
  return waVersion;
}

export class LimitError extends Error {}

export class Session {
  constructor(org, inst, { isPrimary = false, adoptLegacy = false } = {}) {
    this.org = org;
    this.instanceId = inst.id;
    this.label = inst.name || inst.phone || inst.id.slice(0, 8);
    this.isPrimary = isPrimary;
    this.adoptLegacy = adoptLegacy;
    this.authDir = path.join(SESSIONS_DIR, inst.id);
    this.status = { state: 'starting', qr: null, phone: inst.phone || null, push_name: null, error: null };
    this.sock = null;
    this.connected = false;
    this.stopped = false;
    this.generation = 0;
    this.reconnectTimer = null;
    this.backoff = 2000;
    this.refusals = 0;
    this.lastEventAt = Date.now();
    this.startLock = Promise.resolve();
    this.ownSent = new Set();
    this.msgCache = new Map();
    this.sentTimes = [];
    this.chatLocks = new Map();
    this.jidCache = new Map();
    this.wasConnected = false;
    this.watchdog = setInterval(() => {
      if (!this.stopped && !this.connected && Date.now() - this.lastEventAt > 90_000) {
        this.log('warn', 'Conexao travada sem QR: reiniciando sozinho...');
        this.lastEventAt = Date.now();
        this.start().catch((e) => this.log('error', 'Vigia:', e));
      }
    }, 30_000);
    this.watchdog.unref();
  }

  log(level, ...a) { log[level](`[${this.org.name} · ${this.label}]`, ...a); }

  /** Uma conexão por vez: pedidos seguidos de reinício entram em fila. */
  start() {
    const run = this.startLock.catch(() => {}).then(() => inSession(this, () => this.#startInner()));
    this.startLock = run;
    return run;
  }

  async #startInner() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const gen = ++this.generation;
    if (this.sock) { try { this.sock.end(undefined); } catch { /* ignora */ } this.sock = null; }
    this.connected = false;
    this.lastEventAt = Date.now();
    if (this.adoptLegacy && !fs.existsSync(this.authDir) && fs.existsSync(LEGACY_AUTH_DIR)) {
      fs.renameSync(LEGACY_AUTH_DIR, this.authDir);       // sessão do conector antigo (1 número) passa a ser deste número
      this.log('info', 'Sessao antiga migrada para a pasta do numero.');
    }
    fs.mkdirSync(this.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const version = await waWebVersion();

    await setStatus({ state: 'connecting', qr: null, error: null }, this);
    const s = makeWASocket({
      ...(version ? { version } : {}),
      auth: state,
      logger: waLogger,
      browser: Browsers.windows('Desktop'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      getMessage: async (key) => this.msgCache.get(key.id),
    });
    this.sock = s;
    s.ev.on('creds.update', saveCreds);
    s.ev.on('connection.update', (u) => inSession(this, () => this.#onConnection(u, gen, state)).catch((e) => this.log('error', 'conexao:', e)));
    s.ev.on('messages.upsert', (ev) => {
      if (gen !== this.generation) return;
      inSession(this, () => handlers.onMessages?.(ev)).catch?.((e) => this.log('error', 'mensagem recebida:', e));
    });
    s.ev.on('messages.update', (updates) => {
      if (gen !== this.generation) return;
      inSession(this, () => handlers.onUpdates?.(updates)).catch?.((e) => this.log('error', 'recibo:', e));
    });
  }

  async #onConnection(u, gen, state) {
    if (gen !== this.generation || this.stopped) return;
    const { connection, lastDisconnect, qr } = u;
    if (qr || connection === 'open' || connection === 'close') this.lastEventAt = Date.now();
    if (qr) {
      const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 300 });
      this.log('info', 'QR Code novo: escaneie no CRM (WhatsApp > Conector).');
      await setStatus({ state: 'qr', qr: dataUrl, error: null }, this);
    }
    if (connection === 'open') {
      this.connected = true;
      this.wasConnected = true;
      this.backoff = 2000;
      this.refusals = 0;
      this.serverErrors = 0;
      const phone = String(this.sock.user?.id || '').split(':')[0].split('@')[0];
      const name = this.sock.user?.name || this.sock.user?.verifiedName || null;
      this.log('info', `WhatsApp CONECTADO: ${phone} (${name || 'sem nome'})`);
      await setStatus({ state: 'connected', qr: null, phone, push_name: name, error: null }, this);
      await setInstance({ status: 'connected', phone, connected_at: nowIso(), status_note: null, wa_alerted_at: null }, this);
      handlers.onConnected?.(this);
    }
    if (connection === 'close') {
      const was = this.connected;
      this.connected = false;
      if (this.stopped) return;
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = DisconnectReason[code] || code || 'desconhecido';
      // 500 ("badSession") é erro do servidor do WhatsApp, não sessão estragada: reconecta mantendo a sessão.
      // Com esta versão da biblioteca ele aparece a cada ~50 min. Só desiste depois de 5 seguidos sem conseguir conectar.
      const giveUp = code === DisconnectReason.badSession && (this.serverErrors = (this.serverErrors || 0) + 1) >= 5;
      if (code === DisconnectReason.badSession && !giveUp) this.log('info', `WhatsApp fechou a conexao (erro do servidor, codigo 500). Reconectando sem perder a sessao (tentativa ${this.serverErrors}).`);
      if (code === DisconnectReason.loggedOut || giveUp) {
        this.serverErrors = 0;
        this.log('warn', code === DisconnectReason.badSession ? 'Sessao do WhatsApp estragada (codigo 500). Guardando e gerando QR novo...' : 'Numero DESCONECTADO (saiu pelo celular ou pelo CRM). Gerando QR novo...');
        this.archive();
        await setStatus({ state: 'logged_out', qr: null, phone: null, push_name: null, error: 'Numero desconectado' }, this);
        await setInstance({ status: 'disconnected', status_note: 'Desconectado' }, this);
        handlers.onDisconnected?.(this, 'O número foi desconectado do WhatsApp (saiu pelo celular ou pelo CRM).');
        this.#reconnect(3000);
      } else if (code === DisconnectReason.connectionReplaced) {
        this.log('error', 'Outra sessao abriu com este numero (connection replaced).');
        await setStatus({ state: 'disconnected', qr: null, error: 'Outro conector abriu com este numero' }, this);
        await setInstance({ status: 'disconnected', status_note: 'Outro conector abriu' }, this);
        handlers.onDisconnected?.(this, 'Outro aparelho/conector abriu com este número.');
        this.#reconnect(60_000);
      } else if (code === DisconnectReason.restartRequired) {
        this.log('info', 'Finalizando a conexao apos o QR...');
        this.#reconnect(500);
      } else if (!state.creds?.me) {
        this.#reconnect(1000);                                        // QR expirou sem ser lido
      } else if (code === DisconnectReason.forbidden || code === 402) {
        this.refusals += 1;
        if (this.refusals < 2) {
          this.log('warn', `O WhatsApp recusou o login (codigo ${code}). Tentando mais uma vez...`);
          this.#reconnect(5000);
        } else {
          this.log('error', `O WhatsApp RECUSOU este numero (codigo ${code}: conta restrita ou banida). Sessao guardada; QR novo no CRM.`);
          this.archive();
          this.refusals = 0;
          await setStatus({ state: 'logged_out', qr: null, phone: null, push_name: null, error: `Número anterior recusado pelo WhatsApp (${code}). Escaneie o QR com outro número.` }, this);
          await setInstance({ status: 'disconnected', status_note: `Número recusado pelo WhatsApp (${code})` }, this);
          handlers.onDisconnected?.(this, `O WhatsApp recusou o número (código ${code}): conta restrita ou banida.`);
          this.#reconnect(1000);
        }
      } else {
        this.log('warn', `Conexao caiu (${reason}, codigo ${code}). Reconectando em ${Math.round(this.backoff / 1000)} s...`);
        await setStatus({ state: 'connecting', qr: null, error: `Reconectando (${reason})` }, this);
        if (was && this.backoff >= 16_000) handlers.onDisconnected?.(this, `Conexão caiu e não voltou (${reason}).`);
        this.#reconnect(this.backoff);
        this.backoff = Math.min(this.backoff * 2, 60_000);
      }
    }
  }

  #reconnect(ms) {
    clearTimeout(this.reconnectTimer);
    if (this.stopped) return;
    this.reconnectTimer = setTimeout(() => this.start().catch((e) => {
      this.log('error', 'Falha ao reconectar:', e);
      this.#reconnect(10_000);
    }), ms);
  }

  /** Para a sessão (sem deslogar o WhatsApp). */
  async stop(note = 'Conector desligado') {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.watchdog);
    try { this.sock?.end(undefined); } catch { /* ignora */ }
    this.connected = false;
    try {
      await setStatus({ state: 'disconnected', qr: null, error: note }, this);
      await setInstance({ status: 'disconnected', status_note: note }, this);
    } catch { /* ignora */ }
  }

  /** Desconectar pelo CRM: sai do WhatsApp se conectado; se não, guarda a sessão e mostra QR novo. */
  async logout() {
    this.manualLogoutAt = Date.now();                // você pediu: não conta como queda
    if (this.connected) {
      try { await this.sock.logout(); return; } catch (e) { this.log('warn', 'logout:', e.message); }
    }
    this.archive();
    await setStatus({ state: 'logged_out', qr: null, phone: null, push_name: null, error: null }, this);
    await setInstance({ status: 'disconnected', status_note: 'Desconectado' }, this);
    await this.start();
  }

  /** Nunca apaga: move a sessão para sessions/<id>-antigo-AAAAMMDD-HHMMSS (fora do backup). */
  archive() {
    try {
      if (!fs.existsSync(this.authDir)) return;
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const dest = `${this.authDir}-antigo-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
      fs.renameSync(this.authDir, dest);
      this.log('info', `Sessao anterior guardada em ${path.basename(dest)}`);
    } catch (e) {
      this.log('warn', 'Guardar sessao:', e.message);
      fs.rmSync(this.authDir, { recursive: true, force: true });
    }
  }

  remember(id, message) {
    this.ownSent.add(id);
    this.msgCache.set(id, message);
    if (this.msgCache.size > 1000) {
      const first = this.msgCache.keys().next().value;
      this.msgCache.delete(first);
      this.ownSent.delete(first);
    }
  }
}

// ---------------------------------------------------- funções do número atual
const S = () => cur().sess;
export const getSock = () => S()?.sock || null;
export const isConnected = () => !!(S()?.connected && S()?.sock);
export const wasSentByMe = (id) => !!S()?.ownSent.has(id);
export const restartWA = () => S().start();
export const logoutWA = () => S().logout();

async function acquireSendSlot() {
  const sess = S();
  for (;;) {
    const st = sess.org.settings;
    if (getSentToday() >= st.per_day) {
      setLimitWarning(`Limite diario de ${st.per_day} mensagens atingido. Os envios voltam amanha.`);
      throw new LimitError('limite diario');
    }
    const now = Date.now();
    const t = sess.sentTimes;
    while (t.length && now - t[0] > 60_000) t.shift();
    if (t.length < Math.max(1, st.per_minute)) {
      const gap = now - (t[t.length - 1] || 0);
      if (gap < 1500) { await sleep(1500 - gap); continue; }
      t.push(Date.now());
      return;
    }
    await sleep(60_000 - (now - t[0]) + 250);
  }
}

/** Garante a ordem das mensagens dentro do mesmo chat (chats diferentes andam em paralelo). */
export function withChatLock(key, fn) {
  const locks = S().chatLocks;
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

export async function jidForContact(contact) {
  if (contact.wa_jid) return contact.wa_jid;
  const sess = S();
  const digits = String(contact.phone || contact.phone_key || '').replace(/\D/g, '');
  if (!digits) throw new Error('Contato sem telefone');
  if (sess.jidCache.has(digits)) return sess.jidCache.get(digits);
  if (!isConnected()) throw new Error('WhatsApp desconectado');
  for (const v of [digits, ...phoneVariants(digits)]) {
    const r = await sess.sock.onWhatsApp(v).catch(() => null);
    if (r?.[0]?.exists) { sess.jidCache.set(digits, r[0].jid); return r[0].jid; }
  }
  throw new Error('Este numero nao tem WhatsApp');
}

/** "digitando..." / "gravando audio..." renovado a cada ~8-10 s; 'paused' no fim. */
export async function showPresence(jid, kind, ms, shouldStop) {
  const sess = S();
  const useIt = kind && kind !== 'none' && sess.org.settings?.typing !== false && isConnected();
  const end = Date.now() + ms;
  if (useIt) await sess.sock.presenceSubscribe(jid).catch(() => {});
  while (Date.now() < end) {
    if (shouldStop && (await shouldStop())) break;
    if (useIt) await sess.sock.sendPresenceUpdate(kind, jid).catch(() => {});
    await sleep(Math.min(randInt(8000, 10_000), end - Date.now()));
  }
  if (useIt) await sess.sock.sendPresenceUpdate('paused', jid).catch(() => {});
}

/** Envia respeitando os limites por minuto/dia do número. Retorna o id da mensagem no WhatsApp. */
export async function sendRaw(jid, content) {
  const sess = S();
  if (!isConnected()) throw new Error('WhatsApp desconectado');
  await acquireSendSlot();
  const r = await sess.sock.sendMessage(jid, content);
  countSent();
  if (r?.key?.id) sess.remember(r.key.id, r.message);
  return r?.key?.id || null;
}
