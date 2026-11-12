// Conexao com o WhatsApp (Baileys): QR, reconexao, envio com limites anti-ban e presenca.
import fs from 'node:fs';
import pino from 'pino';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers,
} from 'baileys';
import path from 'node:path';
import { AUTH_DIR, LOG_DIR } from './config.js';
import { ctx } from './db.js';
import { log } from './log.js';
import { setStatus, setInstance, getSentToday, countSent, setLimitWarning } from './status.js';
import { sleep, randInt, phoneVariants, nowIso } from './util.js';

let sock = null;
let connected = false;
let generation = 0;
let reconnectTimer = null;
let backoff = 2000;
let refusals = 0;
const handlers = {};
const ownSent = new Set();         // ids das mensagens enviadas por este conector
const msgCache = new Map();        // para reenvio (getMessage)

export const getSock = () => sock;
export const isConnected = () => connected && !!sock;
export const wasSentByMe = (id) => ownSent.has(id);
export function setHandlers(h) { Object.assign(handlers, h); }

function remember(id, message) {
  ownSent.add(id);
  msgCache.set(id, message);
  if (msgCache.size > 1000) {
    const first = msgCache.keys().next().value;
    msgCache.delete(first);
    ownSent.delete(first);
  }
}

const waLogger = pino({ level: 'debug' }, pino.destination({ dest: path.join(LOG_DIR, `baileys-${new Date().toISOString().slice(0, 10)}.log`), mkdir: true, sync: false }));
let startLock = Promise.resolve();
let lastEventAt = Date.now();
/** Uma conexao por vez: pedidos seguidos de reinicio entram em fila em vez de abrir dois sockets. */
export function startWA() {
  const run = startLock.catch(() => {}).then(startWAInner);
  startLock = run;
  return run;
}

async function startWAInner() {
  clearTimeout(reconnectTimer);
  const gen = ++generation;
  if (sock) { try { sock.end(undefined); } catch { /* ignora */ } sock = null; }
  connected = false;
  lastEventAt = Date.now();
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await Promise.race([fetchLatestBaileysVersion(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 8000))]));
  } catch { /* usa a versao embutida */ }

  await setStatus({ state: 'connecting', qr: null, error: null });
  const s = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: waLogger,
    browser: Browsers.windows('Desktop'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => msgCache.get(key.id),
  });
  sock = s;

  s.ev.on('creds.update', saveCreds);

  s.ev.on('connection.update', async (u) => {
    if (gen !== generation) return;
    const { connection, lastDisconnect, qr } = u;
    if (qr || connection === 'open' || connection === 'close') lastEventAt = Date.now();
    if (qr) {
      const dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 300 });
      log.info('QR Code novo: abra o CRM > Conector do PC e escaneie com o WhatsApp do celular.');
      await setStatus({ state: 'qr', qr: dataUrl, error: null });
    }
    if (connection === 'open') {
      connected = true;
      backoff = 2000;
      refusals = 0;
      const phone = String(s.user?.id || '').split(':')[0].split('@')[0];
      const name = s.user?.name || s.user?.verifiedName || null;
      log.info(`WhatsApp CONECTADO: ${phone} (${name || 'sem nome'})`);
      await setStatus({ state: 'connected', qr: null, phone, push_name: name, error: null });
      await setInstance({ status: 'connected', phone, connected_at: nowIso(), status_note: null });
      handlers.onConnected?.();
    }
    if (connection === 'close') {
      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = DisconnectReason[code] || code || 'desconhecido';
      if (code === DisconnectReason.loggedOut) {
        log.warn('Numero DESCONECTADO (saiu pelo celular ou pelo CRM). Gerando QR novo...');
        archiveSession();
        await setStatus({ state: 'logged_out', qr: null, phone: null, push_name: null, error: 'Numero desconectado' });
        await setInstance({ status: 'disconnected', status_note: 'Desconectado' });
        scheduleReconnect(3000);
      } else if (code === DisconnectReason.connectionReplaced) {
        log.error('Outra sessao do conector abriu com este numero (connection replaced). Feche o outro conector!');
        await setStatus({ state: 'disconnected', qr: null, error: 'Outro conector abriu com este numero' });
        await setInstance({ status: 'disconnected', status_note: 'Outro conector abriu' });
        scheduleReconnect(60_000);
      } else if (code === DisconnectReason.restartRequired) {
        // normal logo depois de escanear o QR
        log.info('Finalizando a conexao apos o QR...');
        scheduleReconnect(500);
      } else if (!state.creds?.me) {
        // ainda sem numero vinculado: o QR expirou sem ser lido, gera outro na hora
        scheduleReconnect(1000);
      } else if (code === DisconnectReason.forbidden || code === 402) {
        refusals += 1;
        if (refusals < 2) {
          log.warn(`O WhatsApp recusou o login (codigo ${code}). Tentando mais uma vez...`);
          scheduleReconnect(5000);
        } else {
          // numero restrito/banido: guarda a sessao e ja mostra QR novo para trocar de numero
          log.error(`O WhatsApp RECUSOU este numero (codigo ${code}: conta restrita ou banida). Sessao guardada; QR novo no CRM para conectar outro numero.`);
          archiveSession();
          refusals = 0;
          await setStatus({ state: 'logged_out', qr: null, phone: null, push_name: null, error: `Número anterior recusado pelo WhatsApp (${code}). Escaneie o QR com outro número.` });
          await setInstance({ status: 'disconnected', status_note: `Número recusado pelo WhatsApp (${code})` });
          scheduleReconnect(1000);
        }
      } else {
        log.warn(`Conexao caiu (${reason}, codigo ${code}${lastDisconnect?.error?.data ? ' ' + JSON.stringify(lastDisconnect.error.data) : ''}). Reconectando em ${Math.round(backoff / 1000)} s...`);
        await setStatus({ state: 'connecting', qr: null, error: `Reconectando (${reason})` });
        scheduleReconnect(backoff);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  });

  s.ev.on('messages.upsert', (ev) => {
    if (gen !== generation) return;
    handlers.onMessages?.(ev).catch?.((e) => log.error('mensagem recebida:', e));
  });
  s.ev.on('messages.update', (updates) => {
    if (gen !== generation) return;
    handlers.onUpdates?.(updates).catch?.((e) => log.error('recibo:', e));
  });
}

function scheduleReconnect(ms) {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => startWA().catch((e) => {
    log.error('Falha ao reconectar:', e);
    scheduleReconnect(10_000);
  }), ms);
}

export async function restartWA() {
  await startWA();
}

/** Vigia: se ficar mais de 90 s "abrindo a conexao" sem QR nem conexao, reinicia sozinho. */
setInterval(() => {
  if (!connected && Date.now() - lastEventAt > 90_000) {
    log.warn('Conexao travada sem QR: reiniciando sozinho...');
    lastEventAt = Date.now();
    startWA().catch((e) => log.error('Vigia:', e));
  }
}, 30_000).unref();

/** Desconectar pelo CRM: sai do WhatsApp se estiver conectado; se nao estiver, so guarda a sessao e mostra QR novo. */
export async function logoutWA() {
  if (isConnected()) {
    try { await sock.logout(); return; } catch (e) { log.warn('logout:', e.message); }
  }
  archiveSession();
  await setStatus({ state: 'logged_out', qr: null, phone: null, push_name: null, error: null });
  await setInstance({ status: 'disconnected', status_note: 'Desconectado' });
  await restartWA();
}

/** Nunca apaga a sessao: move para connector/auth-antigo-AAAAMMDD-HHMM (fora do backup). */
function archiveSession() {
  try {
    if (!fs.existsSync(AUTH_DIR)) return;
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dest = `${AUTH_DIR}-antigo-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    fs.renameSync(AUTH_DIR, dest);
    log.info(`Sessao anterior guardada em ${path.basename(dest)}`);
  } catch (e) {
    log.warn('Guardar sessao:', e.message);
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ anti-ban
export class LimitError extends Error {}
const sentTimes = [];

async function acquireSendSlot() {
  for (;;) {
    const st = ctx.settings;
    if (getSentToday() >= st.per_day) {
      setLimitWarning(`Limite diario de ${st.per_day} mensagens atingido. Os envios voltam amanha.`);
      throw new LimitError('limite diario');
    }
    const now = Date.now();
    while (sentTimes.length && now - sentTimes[0] > 60_000) sentTimes.shift();
    if (sentTimes.length < Math.max(1, st.per_minute)) {
      const gap = now - (sentTimes[sentTimes.length - 1] || 0);
      if (gap < 1500) { await sleep(1500 - gap); continue; }
      sentTimes.push(Date.now());
      return;
    }
    await sleep(60_000 - (now - sentTimes[0]) + 250);
  }
}

// ------------------------------------------------------------- fila por chat
const chatLocks = new Map();
/** Garante a ordem das mensagens dentro do mesmo chat (chats diferentes andam em paralelo). */
export function withChatLock(key, fn) {
  const prev = chatLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  chatLocks.set(key, tail);
  tail.then(() => { if (chatLocks.get(key) === tail) chatLocks.delete(key); });
  return run;
}

// ------------------------------------------------------------- envio/presenca
const jidCache = new Map();
export async function jidForContact(contact) {
  if (contact.wa_jid) return contact.wa_jid;
  const digits = String(contact.phone || contact.phone_key || '').replace(/\D/g, '');
  if (!digits) throw new Error('Contato sem telefone');
  if (jidCache.has(digits)) return jidCache.get(digits);
  if (!isConnected()) throw new Error('WhatsApp desconectado');
  for (const v of [digits, ...phoneVariants(digits)]) {
    const r = await sock.onWhatsApp(v).catch(() => null);
    if (r?.[0]?.exists) { jidCache.set(digits, r[0].jid); return r[0].jid; }
  }
  throw new Error('Este numero nao tem WhatsApp');
}

/** "digitando..." / "gravando audio..." renovado a cada ~8-10 s; 'paused' no fim. */
export async function showPresence(jid, kind, ms, shouldStop) {
  const useIt = kind && kind !== 'none' && ctx.settings?.typing !== false && isConnected();
  const end = Date.now() + ms;
  if (useIt) await sock.presenceSubscribe(jid).catch(() => {});
  while (Date.now() < end) {
    if (shouldStop && (await shouldStop())) break;
    if (useIt) await sock.sendPresenceUpdate(kind, jid).catch(() => {});
    await sleep(Math.min(randInt(8000, 10_000), end - Date.now()));
  }
  if (useIt) await sock.sendPresenceUpdate('paused', jid).catch(() => {});
}

/** Envia respeitando os limites por minuto/dia. Retorna o id da mensagem no WhatsApp. */
export async function sendRaw(jid, content) {
  if (!isConnected()) throw new Error('WhatsApp desconectado');
  await acquireSendSlot();
  const r = await sock.sendMessage(jid, content);
  countSent();
  if (r?.key?.id) remember(r.key.id, r.message);
  return r?.key?.id || null;
}
