// AVISOS: número desconectado e número sem conector (PC ou servidor desligado / sem internet).
// Vai para o sino do CRM dos membros da conta. E-mail: preparado em crm_alert_settings (envio entra depois).
import { sb, notifyMembers } from './db.js';
import { log } from './log.js';
import { nowIso } from './util.js';

const cache = new Map();   // orgId -> { at, value }
async function alertSettings(orgId) {
  const c = cache.get(orgId);
  if (c && Date.now() - c.at < 5 * 60_000) return c.value;
  const { data } = await sb.from('crm_alert_settings').select('*').eq('org_id', orgId).maybeSingle();
  const value = data || { notify_disconnect: true, offline_minutes: 3 };
  cache.set(orgId, { at: Date.now(), value });
  return value;
}

/** Marca o aviso só se ninguém marcou antes (evita aviso duplicado entre PC e servidor). */
async function claimAlert(inst) {
  let q = sb.from('crm_instances').update({ wa_alerted_at: nowIso() }).eq('id', inst.id);
  q = inst.wa_alerted_at ? q.eq('wa_alerted_at', inst.wa_alerted_at) : q.is('wa_alerted_at', null);
  const { data } = await q.select('id');
  return !!data?.length;
}

const label = (i) => (i.phone ? `+${i.phone}` : i.name || 'sem número');

/** Chamado pela sessão quando o número cai de vez / é desconectado / é recusado. */
export async function onNumberDisconnected(sess, reason) {
  try {
    const s = await alertSettings(sess.org.orgId);
    if (s.notify_disconnect === false) return;
    const { data: inst } = await sb.from('crm_instances').select('id,name,phone,wa_alerted_at').eq('id', sess.instanceId).maybeSingle();
    if (!inst) return;
    if (inst.wa_alerted_at && Date.now() - new Date(inst.wa_alerted_at).getTime() < 30 * 60_000) return;
    if (!(await claimAlert(inst))) return;
    await notifyMembers(`WhatsApp ${label(inst)}: ${reason}`, '/whatsapp', null, sess.org.orgId);
    log.warn(`Aviso enviado (${sess.org.name}): ${label(inst)} - ${reason}`);
  } catch (e) { log.warn('Aviso:', e.message); }
}

/** Vigia (todos os conectores fazem; só um avisa): número sem sinal de vida e sem conector segurando a trava. */
export async function watchOffline() {
  const { data } = await sb.from('crm_instances').select('id,org_id,name,phone,runner,wa_last_seen,wa_alerted_at,lease_until')
    .eq('kind', 'unofficial').in('runner', ['pc', 'server']).not('wa_last_seen', 'is', null).limit(1000);
  const perOrg = new Map();
  for (const i of data || []) {
    const s = await alertSettings(i.org_id);
    if (s.notify_disconnect === false) continue;
    const limit = Date.now() - Math.max(1, Number(s.offline_minutes || 3)) * 60_000;
    const seen = new Date(i.wa_last_seen).getTime();
    if (seen > limit) continue;                                           // ainda vivo
    if (i.lease_until && new Date(i.lease_until).getTime() > Date.now()) continue;   // algum conector ainda segura
    if (i.wa_alerted_at && new Date(i.wa_alerted_at).getTime() >= seen) continue;    // já avisado nesta queda
    if (!(await claimAlert(i))) continue;
    if (!perOrg.has(i.org_id)) perOrg.set(i.org_id, []);
    perOrg.get(i.org_id).push(i);
  }
  for (const [orgId, list] of perOrg) {
    const where = [...new Set(list.map((i) => (i.runner === 'pc' ? 'o seu PC' : 'o servidor')))].join(' e ');
    const mins = Math.round((Date.now() - Math.max(...list.map((i) => new Date(i.wa_last_seen).getTime()))) / 60_000);
    await notifyMembers(`Sem conector há ${mins} min: ${list.map(label).join(', ')} não está(ão) funcionando. Verifique ${where} (desligado ou sem internet).`, '/whatsapp', null, orgId);
    log.warn(`Aviso de conector offline enviado para a conta ${orgId}: ${list.map(label).join(', ')}`);
  }
}
