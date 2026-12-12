// CLASSIFICAÇÃO DE COMPORTAMENTO: etapas do atendimento, marcações automáticas,
// conferência de foto (provável bloqueio), chave Pix e resumo diário.
// Cada marcação guarda a origem: 'user' (você), 'auto' (este conector) ou 'ai' (IA local, futuro).
import { sb, ctx, notifyMembers } from './db.js';
import { log } from './log.js';
import { isConnected, getSock, jidForContact } from './wa.js';
import { nowIso, sleep, randInt, localDate, localClock, timeToMin } from './util.js';

// configuração de comportamento: uma por CONTA (cada conta tem suas etapas e comportamentos)
const freshB = () => ({
  settings: null, stages: [], stageById: new Map(), stageByKey: new Map(), stageByFlow: new Map(),
  behaviors: [], behaviorByKey: new Map(), ready: false,
});
const B = new Proxy({}, {
  get: (_, k) => (ctx.org.behavior ||= freshB())[k],
  set: (_, k, v) => { (ctx.org.behavior ||= freshB())[k] = v; return true; },
});
// estado das rodadas: por NÚMERO (foto/chave) e por CONTA (resumo)
const SJ = () => (ctx.sess.jobs ||= {});
const OJ = () => ctx.org.jobs;

export async function loadBehaviorConfig() {
  const [st, bh, cfg] = await Promise.all([
    sb.from('crm_behavior_stages').select('*').eq('org_id', ctx.orgId).order('position'),
    sb.from('crm_behaviors').select('*').eq('org_id', ctx.orgId).eq('active', true).order('position'),
    sb.from('crm_behavior_settings').select('*').eq('org_id', ctx.orgId).maybeSingle(),
  ]);
  if (st.error || bh.error) {
    if (B.ready) log.warn('Comportamento:', (st.error || bh.error).message);
    else log.warn('Comportamento desligado (rode o SQL de comportamento):', (st.error || bh.error).message);
    return;
  }
  B.stages = st.data || [];
  B.stageById = new Map(B.stages.map((s) => [s.id, s]));
  B.stageByKey = new Map(B.stages.map((s) => [s.key, s]));
  B.stageByFlow = new Map();
  for (const s of B.stages) for (const f of s.flow_ids || []) B.stageByFlow.set(f, s);
  B.behaviors = bh.data || [];
  B.behaviorByKey = new Map(B.behaviors.map((b) => [b.key, b]));
  B.settings = cfg.data || {
    no_reply_hours: 6, return_gap_hours: 2, pix_key: null, pix_block_window_min: 60,
    photo_check_enabled: true, photo_check_interval_min: 30, photo_check_max_per_round: 20,
    summary_enabled: true, summary_time: '23:30', ai_enabled: false,
  };
  B.ready = true;
}

export const behaviorReady = () => B.ready;
export const behaviorSettings = () => B.settings;
export const stages = () => B.stages;
export const behaviors = () => B.behaviors;

const firstOpenStage = () => B.stages.find((s) => s.kind === 'open') || null;
const wonStage = () => B.stages.find((s) => s.kind === 'won') || null;
const lostStage = () => B.stages.find((s) => s.kind === 'lost') || null;

/** Comportamento automático de uma regra na etapa (ou geral, sem etapa). */
function behaviorFor(rule, stageId) {
  return B.behaviors.find((b) => b.auto_rule === rule && b.stage_id === stageId)
    || B.behaviors.find((b) => b.auto_rule === rule && !b.stage_id) || null;
}

// ------------------------------------------------------------- acompanhamento
export async function getTracking(contactId) {
  const { data } = await sb.from('crm_lead_tracking').select('*').eq('contact_id', contactId).maybeSingle();
  return data;
}

async function upsertTracking(contactId, patch) {
  const { error } = await sb.from('crm_lead_tracking')
    .upsert({ contact_id: contactId, org_id: ctx.orgId, ...patch, updated_at: nowIso() }, { onConflict: 'contact_id' });
  if (error) log.warn('Acompanhamento do lead:', error.message);
}

/** Garante que o lead tem acompanhamento; lead sem etapa começa na primeira etapa (Boas-vindas). */
export async function ensureTracking(contactId) {
  if (!B.ready) return null;
  let t = await getTracking(contactId);
  if (!t) {
    const s = firstOpenStage();
    await upsertTracking(contactId, { stage_id: s?.id ?? null, stage_at: nowIso() });
    t = await getTracking(contactId);
  }
  return t;
}

/** Muda a etapa (zera o contador de retornos). Automático nunca tira o lead de "Comprou". */
export async function setStage(contactId, stage, { auto = true, why = '' } = {}) {
  if (!B.ready || !stage) return;
  const t = await ensureTracking(contactId);
  if (!t || t.stage_id === stage.id) return;
  const cur = B.stageById.get(t.stage_id);
  if (auto && cur?.kind === 'won' && stage.kind !== 'won') return;
  await upsertTracking(contactId, { stage_id: stage.id, stage_at: nowIso(), return_count: 0, last_return_at: null });
  log.info(`Etapa: ${contactId.slice(0, 8)} -> ${stage.name}${why ? ` (${why})` : ''}`);
}

/** Marca um comportamento (nunca sobrescreve uma marcação sua nem uma recusada). */
export async function mark(contactId, behavior, { source = 'auto', status = 'confirmed', conversationId = null, evidence = null, confidence = null } = {}) {
  if (!B.ready || !behavior) return false;
  const t = await getTracking(contactId);
  const { data, error } = await sb.from('crm_lead_behaviors').upsert({
    org_id: ctx.orgId, contact_id: contactId, behavior_id: behavior.id,
    stage_id: behavior.stage_id || t?.stage_id || null, conversation_id: conversationId,
    source, status, marked_by: null, evidence, confidence,
  }, { onConflict: 'contact_id,behavior_id', ignoreDuplicates: true }).select('id');
  if (error) { log.warn('Marcar comportamento:', error.message); return false; }
  const novo = !!data?.length;
  if (novo) log.info(`Comportamento (${source}): ${behavior.label} -> ${contactId.slice(0, 8)}`);
  return novo;
}

async function convOf(contactId) {
  const { data } = await sb.from('crm_conversations').select('id').eq('contact_id', contactId).order('last_message_at', { ascending: false }).limit(1).maybeSingle();
  return data?.id ?? null;
}

// ------------------------------------------------------------------ eventos
/** Lead mandou mensagem. prevContactAt = hora da mensagem anterior dele (antes desta). */
export async function onLeadMessage(contact, conversationId, prevContactAt) {
  if (!B.ready) return;
  const t = await ensureTracking(contact.id);
  if (!t) return;
  const gapMs = Number(B.settings.return_gap_hours || 2) * 3_600_000;
  const prev = prevContactAt ? new Date(prevContactAt).getTime() : 0;
  const isReturn = prev && Date.now() - prev > gapMs;
  if (!isReturn) return;
  const count = (t.return_count || 0) + 1;
  await upsertTracking(contact.id, { return_count: count, last_return_at: nowIso() });
  const stage = B.stageById.get(t.stage_id);
  const ev = { returns: count, stage: stage?.key };
  if (count >= 3) await mark(contact.id, behaviorFor('returned_3', t.stage_id), { conversationId, evidence: ev });
  else if (count >= 2) await mark(contact.id, behaviorFor('returned_2', t.stage_id), { conversationId, evidence: ev });
}

/** Um fluxo começou para o lead: avança para a etapa ligada a esse fluxo. */
export async function onFlowStart(run) {
  if (!B.ready) return;
  const s = B.stageByFlow.get(run.flow_id);
  if (s) await setStage(run.contact_id, s, { why: 'fluxo' });
}

const digits = (s) => String(s || '').replace(/\D/g, '');

/** Mensagem enviada por nós (fluxo, CRM ou celular): detecta a chave Pix. */
export async function onAgentMessage(contactId, conversationId, body) {
  if (!B.ready || !contactId) return;
  const key = digits(B.settings.pix_key);
  if (!key || key.length < 6 || !digits(body).includes(key)) return;
  await ensureTracking(contactId);
  await upsertTracking(contactId, { pix_sent_at: nowIso() });
  const pay = B.stageByKey.get('pagamento') || B.stageById.get(B.behaviors.find((b) => b.auto_rule === 'pix_sent')?.stage_id);
  if (pay) await setStage(contactId, pay, { why: 'chave Pix enviada' });
  const t = await getTracking(contactId);
  await mark(contactId, behaviorFor('pix_sent', t?.stage_id), { conversationId, evidence: { at: nowIso() } });
}

/** Venda registrada: etapa "Comprou"; se a chave tinha sido enviada, "Aceitou a chave e pagou". */
export async function onSale(sale) {
  if (!B.ready || !sale.contact_id) return;
  const t = await ensureTracking(sale.contact_id);
  const won = wonStage();
  if (won) await setStage(sale.contact_id, won, { why: 'venda' });
  if (t?.pix_sent_at) {
    const pay = B.stageByKey.get('pagamento');
    await mark(sale.contact_id, behaviorFor('pix_paid', pay?.id ?? null), { conversationId: sale.conversation_id, evidence: { sale_id: sale.id, amount: sale.amount } });
  }
}

// ------------------------------------------------------ "não respondeu" (X h)
export async function processNoReply() {
  if (!B.ready) return;
  const hours = Number(B.settings.no_reply_hours || 6);
  const limit = new Date(Date.now() - hours * 3_600_000).toISOString();
  const from = new Date(Date.now() - (hours + 48) * 3_600_000).toISOString();
  const { data: convs } = await sb.from('crm_conversations').select('id,contact_id,last_message_at,last_contact_message_at')
    .eq('org_id', ctx.orgId).lte('last_message_at', limit).gte('last_message_at', from).limit(1000);
  for (const c of convs || []) {
    if (!c.contact_id) continue;
    const ours = new Date(c.last_message_at).getTime() - new Date(c.last_contact_message_at).getTime() > 1000;
    if (!ours) continue;                                     // a última mensagem é do lead
    const t = await getTracking(c.contact_id);
    if (!t) continue;
    const st = B.stageById.get(t.stage_id);
    if (!st || st.kind !== 'open') continue;
    await mark(c.contact_id, behaviorFor('no_reply', t.stage_id), { conversationId: c.id, evidence: { since: c.last_message_at, hours } });
  }
}

// ----------------------------------------------------- foto de perfil (bloqueio)
async function photoOf(contact) {
  const sock = getSock();
  const jid = await jidForContact(contact);
  try {
    const url = await sock.profilePictureUrl(jid, 'preview');
    return url ? 'has' : 'none';
  } catch (e) {
    const m = String(e?.message || e);
    if (/item-not-found|not-authorized|404|401|403/i.test(m)) return 'none';
    return 'unknown';                                        // erro de rede etc.: não conclui nada
  }
}

/** Confere a foto de um lead; se ela sumiu, marca provável bloqueio (e "aceitou a chave e bloqueou" se for o caso). */
async function checkPhoto(contactId) {
  const { data: contact } = await sb.from('crm_contacts').select('id,name,phone,phone_key,wa_jid,trash').eq('id', contactId).maybeSingle();
  if (!contact || contact.trash) return;
  const t = await getTracking(contactId);
  const state = await photoOf(contact);
  if (state === 'unknown') return;
  const patch = { photo_state: state, photo_checked_at: nowIso() };
  if (state === 'has') patch.photo_seen_at = nowIso();
  await upsertTracking(contactId, patch);
  if (state !== 'none' || t?.photo_state !== 'has') return;  // só conclui quando a foto existia e sumiu

  const conversationId = await convOf(contactId);
  const ev = { photo_seen_at: t.photo_seen_at, checked_at: nowIso() };
  const novo = await mark(contactId, behaviorFor('blocked', null), { conversationId, evidence: ev });
  const winMs = Number(B.settings.pix_block_window_min || 60) * 60_000;
  let pix = false;
  if (t.pix_sent_at && Date.now() - new Date(t.pix_sent_at).getTime() <= winMs + 30 * 60_000) {
    pix = await mark(contactId, behaviorFor('pix_blocked', B.stageByKey.get('pagamento')?.id ?? t.stage_id), { conversationId, evidence: { ...ev, pix_sent_at: t.pix_sent_at } });
  }
  if (novo || pix) {
    await notifyMembers(`${contact.name}: a foto de perfil sumiu${pix ? ' depois da chave Pix' : ''} (provável bloqueio).`, conversationId ? `/atendimento?conversa=${conversationId}` : null);
  }
}

/** Rodada calma POR NÚMERO: leads esperando resposta, no máximo N por rodada, com pausas aleatórias. */
export async function processPhotoChecks() {
  const J = SJ();
  if (!B.ready || !B.settings.photo_check_enabled || J.photoBusy || !isConnected()) return;
  const every = Math.max(10, Number(B.settings.photo_check_interval_min || 30)) * 60_000;
  if (Date.now() - (J.lastRound || 0) < every) return;
  J.photoBusy = true;
  J.lastRound = Date.now();
  try {
    const max = Math.max(1, Number(B.settings.photo_check_max_per_round || 20));
    const from = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const { data: convs } = await sb.from('crm_conversations').select('contact_id,last_message_at,last_contact_message_at')
      .eq('org_id', ctx.orgId).eq('instance_id', ctx.instanceId).gte('last_message_at', from).order('last_message_at', { ascending: false }).limit(500);
    const waiting = (convs || []).filter((c) => c.contact_id && new Date(c.last_message_at) - new Date(c.last_contact_message_at) > 1000);
    const ids = [...new Set(waiting.map((c) => c.contact_id))];
    if (!ids.length) return;
    const { data: tr } = await sb.from('crm_lead_tracking').select('contact_id,stage_id,photo_checked_at').in('contact_id', ids);
    const open = (tr || []).filter((t) => B.stageById.get(t.stage_id)?.kind === 'open')
      .sort((a, b) => new Date(a.photo_checked_at || 0) - new Date(b.photo_checked_at || 0))
      .slice(0, max);
    const gap = Math.max(15_000, Math.min(60_000, (every * 0.6) / Math.max(1, open.length)));
    for (const t of open) {
      if (!isConnected()) break;
      await checkPhoto(t.contact_id).catch((e) => log.warn('Foto:', e.message));
      await sleep(randInt(gap * 0.6, gap * 1.4));
    }
  } finally { J.photoBusy = false; }
}

/** Leads que receberam a chave há pouco (neste número): confere a foto com mais frequência (a cada ~5 min). */
export async function processPixWatch() {
  const J = SJ();
  if (!B.ready || !B.settings.photo_check_enabled || J.pixBusy || !isConnected()) return;
  J.pixBusy = true;
  try {
    const winMs = Number(B.settings.pix_block_window_min || 60) * 60_000;
    const from = new Date(Date.now() - winMs).toISOString();
    const { data: all } = await sb.from('crm_lead_tracking').select('contact_id,photo_checked_at').eq('org_id', ctx.orgId).gte('pix_sent_at', from).limit(30);
    const ids = (all || []).map((t) => t.contact_id);
    const { data: mine } = ids.length ? await sb.from('crm_conversations').select('contact_id').eq('instance_id', ctx.instanceId).in('contact_id', ids) : { data: [] };
    const here = new Set((mine || []).map((c) => c.contact_id));
    const data = (all || []).filter((t) => here.has(t.contact_id));
    for (const t of data) {
      if (t.photo_checked_at && Date.now() - new Date(t.photo_checked_at).getTime() < 4 * 60_000) continue;
      await checkPhoto(t.contact_id).catch((e) => log.warn('Foto (chave):', e.message));
      await sleep(randInt(8000, 20_000));
    }
  } finally { J.pixBusy = false; }
}

/** Primeira foto logo que o lead chega (para depois saber se ela sumiu). */
export async function firstPhotoCheck(contactId) {
  if (!B.ready || !B.settings.photo_check_enabled) return;
  setTimeout(() => { checkPhoto(contactId).catch(() => {}); }, randInt(20_000, 90_000));
}

// --------------------------------------------- lixo -> etapa "Perdido"
export async function processTrash() {
  if (!B.ready) return;
  const lost = lostStage();
  if (!lost) return;
  const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const { data } = await sb.from('crm_contacts').select('id').eq('org_id', ctx.orgId).eq('trash', true).gte('last_activity_at', from).limit(500);
  for (const c of data || []) {
    const t = await getTracking(c.id);
    if (t && t.stage_id !== lost.id && B.stageById.get(t.stage_id)?.kind !== 'won') await setStage(c.id, lost, { why: 'lixo' });
  }
}

// --------------------------------------------------------- resumo diário
export function dayBounds(tz, day) {
  // início do dia "day" no fuso tz, em UTC
  const guess = new Date(`${day}T00:00:00Z`);
  const off = new Date(guess.toLocaleString('en-US', { timeZone: tz })) - new Date(guess.toLocaleString('en-US', { timeZone: 'UTC' }));
  const start = new Date(guess.getTime() - off);
  return { start: start.toISOString(), end: new Date(start.getTime() + 86_400_000).toISOString() };
}

export async function buildDailyReport(day) {
  const tz = ctx.orgTz;
  const { start, end } = dayBounds(tz, day);
  const [leadsR, salesR, catsR, expR, marksR] = await Promise.all([
    sb.from('crm_contacts').select('id,source,ad_source,trash,is_test').eq('org_id', ctx.orgId).gte('created_at', start).lt('created_at', end).limit(5000),
    sb.from('crm_sales').select('id,contact_id,amount,skip_capi').eq('org_id', ctx.orgId).gte('sold_at', start).lt('sold_at', end).limit(5000),
    sb.from('crm_expense_categories').select('id,is_ads').eq('org_id', ctx.orgId),
    sb.from('crm_expenses').select('amount,category_id').eq('org_id', ctx.orgId).eq('spent_at', day),
    sb.from('crm_lead_behaviors').select('contact_id,behavior_id,source,status').eq('org_id', ctx.orgId).gte('created_at', start).lt('created_at', end).neq('status', 'rejected').limit(10000),
  ]);
  const leads = (leadsR.data || []).filter((c) => !c.is_test);
  const sales = salesR.data || [];
  const adsCats = new Set((catsR.data || []).filter((c) => c.is_ads).map((c) => c.id));
  const spend = (expR.data || []).filter((e) => adsCats.has(e.category_id)).reduce((s, e) => s + Number(e.amount), 0);
  const revenue = sales.reduce((s, x) => s + Number(x.amount), 0);
  const buyers = new Set(sales.map((s) => s.contact_id).filter(Boolean));

  // etapas dos leads do dia
  const ids = leads.map((l) => l.id);
  const byStage = {};
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await sb.from('crm_lead_tracking').select('contact_id,stage_id').in('contact_id', ids.slice(i, i + 200));
    for (const t of data || []) {
      const name = B.stageById.get(t.stage_id)?.name || 'Sem etapa';
      byStage[name] = (byStage[name] || 0) + 1;
    }
  }
  const semEtapa = ids.length - Object.values(byStage).reduce((a, b) => a + b, 0);
  if (semEtapa > 0) byStage['Sem etapa'] = (byStage['Sem etapa'] || 0) + semEtapa;
  const openStages = B.stages.filter((s) => s.kind === 'open').map((s) => s.name);
  const stuck = Object.entries(byStage).filter(([n]) => openStages.includes(n)).sort((a, b) => b[1] - a[1])[0] || null;

  // comportamentos do dia
  const perBehavior = {};
  for (const m of marksR.data || []) {
    if (m.status !== 'confirmed') continue;
    const b = B.behaviors.find((x) => x.id === m.behavior_id);
    if (!b) continue;
    const r = (perBehavior[b.key] ||= { label: b.label, leads: 0, bought: 0, auto: 0 });
    r.leads += 1;
    if (buyers.has(m.contact_id)) r.bought += 1;
    if (m.source !== 'user') r.auto += 1;
  }
  for (const r of Object.values(perBehavior)) r.conversion = r.leads ? r.bought / r.leads : 0;

  // origem (sem anúncio identificado, agrupa pela origem do contato)
  const origins = {};
  for (const l of leads) {
    const k = l.ad_source?.sourceId ? `Anúncio ${l.ad_source.sourceId}` : (l.source || 'Sem origem');
    const o = (origins[k] ||= { leads: 0, buyers: 0, revenue: 0 });
    o.leads += 1;
    if (buyers.has(l.id)) o.buyers += 1;
  }
  for (const s of sales) {
    const l = leads.find((x) => x.id === s.contact_id);
    const k = l ? (l.ad_source?.sourceId ? `Anúncio ${l.ad_source.sourceId}` : (l.source || 'Sem origem')) : 'Leads de outros dias';
    (origins[k] ||= { leads: 0, buyers: 0, revenue: 0 }).revenue += Number(s.amount);
  }

  return {
    day, generated_at: nowIso(),
    leads: leads.length, leads_by_stage: byStage, stuck_stage: stuck ? { name: stuck[0], leads: stuck[1] } : null,
    sales: sales.length, revenue, spend, profit: revenue - spend, roas: spend > 0 ? revenue / spend : null,
    cost_per_lead: leads.length && spend ? spend / leads.length : null,
    behaviors: perBehavior, origins,
  };
}

const fmt = (v) => `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`;
export async function processDailySummary() {
  if (!B.ready || !B.settings.summary_enabled || OJ().summaryBusy) return;
  const tz = ctx.orgTz;
  const { minutes } = localClock(tz);
  if (minutes < timeToMin(B.settings.summary_time || '23:30')) return;
  const day = localDate(tz);
  const { data: ex } = await sb.from('crm_daily_reports').select('id,data').eq('org_id', ctx.orgId).eq('day', day).maybeSingle();
  if (ex && !ex.data?.partial) return;   // o resumo "oficial" do dia substitui um gerado antes pelo botão
  OJ().summaryBusy = true;
  try {
    const data = await buildDailyReport(day);
    const { error } = await sb.from('crm_daily_reports').upsert({ org_id: ctx.orgId, day, data }, { onConflict: 'org_id,day' });
    if (error) return log.warn('Resumo diario:', error.message);
    const roas = data.roas != null ? ` · ROAS ${data.roas.toFixed(2).replace('.', ',')}` : '';
    await notifyMembers(`Resumo do dia: ${data.leads} leads · ${data.sales} vendas · ${fmt(data.revenue)} · lucro ${fmt(data.profit)}${roas}${data.stuck_stage ? ` · mais travaram em ${data.stuck_stage.name}` : ''}`, '/comportamento');
    log.info(`Resumo diario de ${day} gerado.`);
  } finally { OJ().summaryBusy = false; }
}
