// Status de cada número (crm_instances.wa_*), sinal de vida e contador diário por número.
// O número "principal" de cada conta também atualiza crm_connector_status (o cartão "Conector do PC" do CRM de hoje).
import fs from 'node:fs';
import { sb } from './db.js';
import { VERSION, STATE_FILE, TMP_DIR } from './config.js';
import { log } from './log.js';
import { localDate, nowIso } from './util.js';
import { cur } from './scope.js';

// ---------- estado local (fica só nesta máquina): por conta e por número
fs.mkdirSync(TMP_DIR, { recursive: true });
let fileCache = null;
function readFile() {
  if (fileCache) return fileCache;
  try { fileCache = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { fileCache = {}; }
  if (!fileCache.orgs) {
    // formato antigo (1 conta só): guarda para a primeira conta que pedir
    const { orgs, sessions, ...legacy } = fileCache;
    fileCache = { orgs: {}, sessions: {}, legacy: Object.keys(legacy).length ? legacy : null };
  }
  return fileCache;
}
function saveFile() {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(fileCache, null, 2)); } catch (e) { log.warn('estado local:', e.message); }
}

/** Estado local da conta atual (lastSaleAt, readAt, aiSince...). */
export function readLocal() {
  const f = readFile();
  const id = cur().org.orgId;
  if (!f.orgs[id]) {
    f.orgs[id] = f.legacy ? { ...f.legacy } : {};
    if (f.legacy) { f.legacy = null; saveFile(); }
  }
  return f.orgs[id];
}
export function writeLocal(patch) {
  const s = readLocal();
  Object.assign(s, patch);
  saveFile();
}

// ---------- contador diário por número
function sessLocal(sess) {
  const f = readFile();
  return (f.sessions[sess.instanceId] ||= {});
}

export function initCounter(sess, instRow) {
  const today = localDate(sess.org.orgTz);
  const l = sessLocal(sess);
  sess.sentDay = today;
  sess.sentToday = l.sentDay === today ? l.sentToday || 0 : 0;
  if (instRow?.wa_last_seen && localDate(sess.org.orgTz) === new Intl.DateTimeFormat('en-CA', { timeZone: sess.org.orgTz }).format(new Date(instRow.wa_last_seen))) {
    sess.sentToday = Math.max(sess.sentToday, instRow.wa_sent_today || 0);
  }
  sess.limitWarning = null;
}

function rollDay(sess) {
  const today = localDate(sess.org.orgTz);
  if (today !== sess.sentDay) { sess.sentDay = today; sess.sentToday = 0; sess.limitWarning = null; }
}

export function getSentToday() { const s = cur().sess; rollDay(s); return s.sentToday; }
export function countSent() {
  const s = cur().sess;
  rollDay(s);
  s.sentToday += 1;
  Object.assign(sessLocal(s), { sentDay: s.sentDay, sentToday: s.sentToday });
  saveFile();
}
export function setLimitWarning(w) {
  const s = cur().sess;
  if (w === s.limitWarning) return;
  s.limitWarning = w;
  void setStatus({});
}

const INSTANCE_STATUS = { connected: 'connected', qr: 'pending', connecting: 'pending', starting: 'pending', disconnected: 'disconnected', logged_out: 'disconnected' };

/** Atualiza o status do número (e o cartão antigo da conta, se for o número principal). */
export async function setStatus(patch, sess = cur().sess) {
  const prev = sess.status.state;
  Object.assign(sess.status, patch);
  // histórico de conexão e quedas (import tardio para não criar ciclo de imports)
  if (patch.state && patch.state !== prev) void import('./incidents.js').then((m) => m.recordStateChange(sess, prev, patch.state, sess.status.error)).catch(() => {});
  rollDay(sess);
  const st = sess.status;
  const now = nowIso();
  const inst = {
    wa_state: st.state, wa_qr: st.qr, wa_qr_expires_at: st.qr ? new Date(Date.now() + 20_000).toISOString() : null,
    wa_push_name: st.push_name, wa_error: st.error, wa_last_seen: now, wa_sent_today: sess.sentToday,
    status: INSTANCE_STATUS[st.state] || 'pending',
    ...(st.state === 'connected' && st.phone ? { phone: st.phone } : {}),
  };
  const { error } = await sb.from('crm_instances').update(inst).eq('id', sess.instanceId);
  if (error) log.warn('Status do numero:', error.message);
  if (sess.isPrimary) {
    const row = {
      org_id: sess.org.orgId, instance_id: sess.instanceId, state: st.state, qr: st.qr,
      qr_expires_at: inst.wa_qr_expires_at, phone: st.phone, push_name: st.push_name, last_seen: now,
      connector_version: VERSION, error: st.error, updated_at: now, sent_today: sess.sentToday, limit_warning: sess.limitWarning,
    };
    const r = await sb.from('crm_connector_status').upsert(row, { onConflict: 'org_id' });
    if (r.error) log.warn('Status da conta:', r.error.message);
  }
}

/** Sinal de vida do número a cada 30 s (o CRM mostra "PC desligado" após 90 s sem sinal). */
export async function heartbeat(sess = cur().sess) {
  rollDay(sess);
  const now = nowIso();
  await sb.from('crm_instances').update({ wa_last_seen: now, wa_sent_today: sess.sentToday }).eq('id', sess.instanceId);
  if (sess.isPrimary) {
    const { error } = await sb.from('crm_connector_status')
      .update({ last_seen: now, sent_today: sess.sentToday, limit_warning: sess.limitWarning, connector_version: VERSION })
      .eq('org_id', sess.org.orgId);
    if (error) log.warn('Sinal de vida:', error.message);
  }
}

export async function setInstance(patch, sess = cur().sess) {
  const { error } = await sb.from('crm_instances').update(patch).eq('id', sess.instanceId);
  if (error) log.warn('Instancia:', error.message);
}
