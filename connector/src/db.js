import { createClient } from '@supabase/supabase-js';
import { SUPABASE_URL, SUPABASE_SECRET_KEY, ORG_ID_ENV } from './config.js';
import { log } from './log.js';
import { phoneKey, phoneVariants, nowIso } from './util.js';

export const sb = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
  realtime: { params: { eventsPerSecond: 20 } },
});

/** Lanca erro se a resposta do Supabase tiver erro. */
export function must({ data, error }, ctx = '') {
  if (error) throw new Error(`${ctx ? ctx + ': ' : ''}${error.message}`);
  return data;
}

// ---------------------------------------------------------------- contexto
export const ctx = {
  orgId: null,
  orgTz: 'America/Sao_Paulo',
  instanceId: null,
  settings: null,
  blocklist: new Set(),
  flows: new Map(),
};

export async function loadOrg() {
  if (ORG_ID_ENV) {
    ctx.orgId = ORG_ID_ENV;
  } else {
    const orgs = must(await sb.from('crm_organizations').select('id,name,timezone'), 'organizacoes');
    if (orgs.length !== 1) throw new Error(`Encontrei ${orgs.length} organizacoes. Coloque ORG_ID=<id> no .env.`);
    ctx.orgId = orgs[0].id;
  }
  const org = must(await sb.from('crm_organizations').select('id,name,timezone').eq('id', ctx.orgId).single(), 'organizacao');
  ctx.orgTz = org.timezone || 'America/Sao_Paulo';

  // Instancia "WhatsApp do PC" (kind unofficial). Reaproveita a existente; so cria se nao houver.
  const insts = must(await sb.from('crm_instances').select('*').eq('org_id', ctx.orgId).eq('kind', 'unofficial').order('created_at'), 'instancias');
  if (insts.length) ctx.instanceId = insts[0].id;
  else {
    const ins = must(await sb.from('crm_instances').insert({ org_id: ctx.orgId, name: 'WhatsApp do PC', kind: 'unofficial', provider: 'Conector Arvantek (PC)', status: 'pending' }).select('id').single(), 'criar instancia');
    ctx.instanceId = ins.id;
  }
  log.info(`Organizacao: ${org.name} (${ctx.orgId}) | instancia ${ctx.instanceId}`);
}

const DEFAULT_SETTINGS = {
  min_delay_s: 4, max_delay_s: 12, per_minute: 8, per_day: 300, typing: true,
  hours_enabled: false, hours_days: [], hours_start: '08:00:00', hours_end: '18:00:00',
  hours_timezone: 'America/Sao_Paulo', hours_reply: '', hours_cooldown_h: 12,
  default_delay_min: 4, default_delay_max: 10, default_delay_unit: 'seconds', max_recording_s: 30,
};

export async function loadSettings() {
  const { data, error } = await sb.from('crm_settings').select('*').eq('org_id', ctx.orgId).maybeSingle();
  if (error) log.warn('Configuracoes:', error.message);
  ctx.settings = { ...DEFAULT_SETTINGS, ...(data || {}) };
  return ctx.settings;
}

export async function loadBlocklist() {
  const { data, error } = await sb.from('crm_blocklist').select('phone_key').eq('org_id', ctx.orgId);
  if (error) return log.warn('Lista negra:', error.message);
  ctx.blocklist = new Set((data || []).map((r) => r.phone_key));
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

export async function loadFlows() {
  const { data, error } = await sb.from('crm_flows').select('*').eq('org_id', ctx.orgId);
  if (error) return log.warn('Fluxos:', error.message);
  ctx.flows = new Map((data || []).map((f) => [f.id, f]));
}

export async function getFlow(id) {
  if (!ctx.flows.has(id)) {
    const { data } = await sb.from('crm_flows').select('*').eq('id', id).maybeSingle();
    if (data) ctx.flows.set(id, data);
  }
  return ctx.flows.get(id) || null;
}

/** Notificacao no sino do CRM para os membros ativos (ou um usuario especifico). */
export async function notifyMembers(text, link = null, userId = null) {
  let users = userId ? [userId] : [];
  if (!users.length) {
    const { data } = await sb.from('crm_members').select('user_id').eq('org_id', ctx.orgId).eq('active', true);
    users = (data || []).map((m) => m.user_id);
  }
  if (!users.length) return;
  const { error } = await sb.from('crm_notifications').insert(users.map((u) => ({ org_id: ctx.orgId, user_id: u, text, link })));
  if (error) log.warn('Notificacao:', error.message);
}
