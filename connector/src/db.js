import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_SECRET_KEY } from './config.js';
import { log } from './log.js';
import { phoneKey, phoneVariants, nowIso } from './util.js';
import { cur } from './scope.js';

export const sb = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
  realtime: { params: { eventsPerSecond: 20 } },
});

/** Lanca erro se a resposta do Supabase tiver erro. */
export function must({ data, error }, label = '') {
  if (error) throw new Error(`${label ? label + ': ' : ''}${error.message}`);
  return data;
}

// ---------------------------------------------------------------- contas
const DEFAULT_SETTINGS = {
  min_delay_s: 4, max_delay_s: 12, per_minute: 8, per_day: 300, typing: true,
  hours_enabled: false, hours_days: [], hours_start: '08:00:00', hours_end: '18:00:00',
  hours_timezone: 'America/Sao_Paulo', hours_reply: '', hours_cooldown_h: 12,
  default_delay_min: 4, default_delay_max: 10, default_delay_unit: 'seconds', max_recording_s: 30,
};

const orgs = new Map();          // orgId -> estado da conta neste conector
export const allOrgs = () => [...orgs.values()];

/** Estado de uma conta (carrega na primeira vez). */
export async function getOrg(orgId) {
  if (orgs.has(orgId)) return orgs.get(orgId);
  const row = must(await sb.from('crm_organizations').select('id,name,timezone').eq('id', orgId).single(), 'conta');
  const org = {
    orgId, name: row.name, orgTz: row.timezone || 'America/Sao_Paulo',
    settings: { ...DEFAULT_SETTINGS }, blocklist: new Set(), flows: new Map(),
    behavior: null, jobs: {}, sessions: new Map(),
  };
  orgs.set(orgId, org);
  await Promise.all([loadSettings(org), loadBlocklist(org), loadFlows(org)]);
  log.info(`Conta carregada: ${org.name} (${orgId})`);
  return org;
}
export function dropOrg(orgId) { orgs.delete(orgId); }

/** Atalho para a conta/numero do contexto atual (mesmos nomes de antes). */
export const ctx = {
  get orgId() { return cur().org.orgId; },
  get orgTz() { return cur().org.orgTz; },
  get settings() { return cur().org.settings; },
  get blocklist() { return cur().org.blocklist; },
  get flows() { return cur().org.flows; },
  get instanceId() { return cur().sess?.instanceId ?? null; },
  get org() { return cur().org; },
  get sess() { return cur().sess; },
};

export async function loadSettings(org = cur().org) {
  const { data, error } = await sb.from('crm_settings').select('*').eq('org_id', org.orgId).maybeSingle();
  if (error) log.warn('Configuracoes:', error.message);
  org.settings = { ...DEFAULT_SETTINGS, ...(data || {}) };
  return org.settings;
}

export async function loadBlocklist(org = cur().org) {
  const { data, error } = await sb.from('crm_blocklist').select('phone_key').eq('org_id', org.orgId);
  if (error) return log.warn('Lista negra:', error.message);
  org.blocklist = new Set((data || []).map((r) => r.phone_key));
}

export async function loadFlows(org = cur().org) {
  const { data, error } = await sb.from('crm_flows').select('*').eq('org_id', org.orgId);
  if (error) return log.warn('Fluxos:', error.message);
  org.flows = new Map((data || []).map((f) => [f.id, f]));
}

/** LISTA NEGRA: confere todas as formas do numero (com/sem 55, com/sem o 9). */
export function isBlockedPhone(...phones) {
  for (const p of phones) {
    if (!p) continue;
    for (const v of phoneVariants(p)) if (ctx.blocklist.has(v)) return true;
  }
  return false;
}

/** Contato bloqueado = esta no Lixo (trash) OU o numero esta na crm_blocklist. Consulta o banco na hora. */
export async function isContactBlocked(contactId) {
  const { data: c } = await sb.from('crm_contacts').select('trash, phone, phone_key').eq('id', contactId).maybeSingle();
  if (!c) return true;
  if (c.trash) return true;
  if (isBlockedPhone(c.phone_key, c.phone)) return true;
  const keys = [...new Set([...phoneVariants(c.phone_key), ...phoneVariants(c.phone)])];
  if (!keys.length) return false;
  const { data } = await sb.from('crm_blocklist').select('phone_key').eq('org_id', ctx.orgId).in('phone_key', keys).limit(1);
  return !!(data && data.length);
}

export async function registerBlockedAttempt(rawPhone) {
  const key = phoneKey(rawPhone);
  const keys = [...phoneVariants(rawPhone)];
  const { data } = await sb.from('crm_blocklist').select('phone_key, attempts').eq('org_id', ctx.orgId).in('phone_key', keys.length ? keys : [key]).limit(1);
  const row = data?.[0];
  if (!row) return;
  await sb.from('crm_blocklist').update({ attempts: (row.attempts || 0) + 1, last_attempt_at: nowIso() })
    .eq('org_id', ctx.orgId).eq('phone_key', row.phone_key);
}

export async function getFlow(id) {
  if (!ctx.flows.has(id)) {
    const { data } = await sb.from('crm_flows').select('*').eq('id', id).maybeSingle();
    if (data) ctx.flows.set(id, data);
  }
  return ctx.flows.get(id) || null;
}

/** Notificacao no sino do CRM para os membros ativos da conta (ou um usuario especifico). */
export async function notifyMembers(text, link = null, userId = null, orgId = ctx.orgId) {
  let users = userId ? [userId] : [];
  if (!users.length) {
    const { data } = await sb.from('crm_members').select('user_id').eq('org_id', orgId).eq('active', true);
    users = (data || []).map((m) => m.user_id);
  }
  if (!users.length) return;
  const { error } = await sb.from('crm_notifications').insert(users.map((u) => ({ org_id: orgId, user_id: u, text, link })));
  if (error) log.warn('Notificacao:', error.message);
}
