// Status do conector (o que a tela "Conector do PC" do CRM mostra) + sinal de vida + contador diario.
import fs from 'node:fs';
import { sb, ctx } from './db.js';
import { VERSION, STATE_FILE, TMP_DIR } from './config.js';
import { log } from './log.js';
import { localDate, nowIso } from './util.js';

const current = { state: 'starting', qr: null, phone: null, push_name: null, error: null };
let sentToday = 0;
let sentDay = null;
let limitWarning = null;

// ---------- estado local (persistente entre reinicios, fica so no notebook)
fs.mkdirSync(TMP_DIR, { recursive: true });
export function readLocal() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
export function writeLocal(patch) {
  const s = { ...readLocal(), ...patch };
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); } catch (e) { log.warn('estado local:', e.message); }
}

export async function initCounter() {
  const { data } = await sb.from('crm_connector_status').select('sent_today, updated_at, last_seen').eq('org_id', ctx.orgId).maybeSingle();
  const today = localDate(ctx.orgTz);
  const local = readLocal();
  sentDay = today;
  sentToday = local.sentDay === today ? local.sentToday || 0 : 0;
  // Se o banco mostra envios de hoje maiores (outro PC hoje), respeita.
  if (data?.last_seen && localDate(ctx.orgTz) === new Intl.DateTimeFormat('en-CA', { timeZone: ctx.orgTz }).format(new Date(data.last_seen))) {
    sentToday = Math.max(sentToday, data.sent_today || 0);
  }
  return data;
}

function rollDay() {
  const today = localDate(ctx.orgTz);
  if (today !== sentDay) { sentDay = today; sentToday = 0; limitWarning = null; }
}

export function getSentToday() { rollDay(); return sentToday; }
export function countSent() {
  rollDay();
  sentToday += 1;
  writeLocal({ sentDay, sentToday });
}
export function setLimitWarning(w) {
  if (w === limitWarning) return;
  limitWarning = w;
  void setStatus({});
}

export async function setStatus(patch) {
  Object.assign(current, patch);
  rollDay();
  const row = {
    org_id: ctx.orgId,
    instance_id: ctx.instanceId,
    state: current.state,
    qr: current.qr,
    qr_expires_at: current.qr ? new Date(Date.now() + 20_000).toISOString() : null,
    phone: current.phone,
    push_name: current.push_name,
    last_seen: nowIso(),
    connector_version: VERSION,
    error: current.error,
    updated_at: nowIso(),
    sent_today: sentToday,
    limit_warning: limitWarning,
  };
  const { error } = await sb.from('crm_connector_status').upsert(row, { onConflict: 'org_id' });
  if (error) log.warn('Status:', error.message);
}

export function getState() { return current.state; }

/** Sinal de vida a cada 30 s (o CRM mostra "PC desligado" apos 90 s sem sinal). */
export async function heartbeat() {
  rollDay();
  const { error } = await sb.from('crm_connector_status')
    .update({ last_seen: nowIso(), sent_today: sentToday, limit_warning: limitWarning, connector_version: VERSION })
    .eq('org_id', ctx.orgId);
  if (error) log.warn('Sinal de vida:', error.message);
}

export async function setInstance(patch) {
  const { error } = await sb.from('crm_instances').update(patch).eq('id', ctx.instanceId);
  if (error) log.warn('Instancia:', error.message);
}
