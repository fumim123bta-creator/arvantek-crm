// QUEDAS DOS NÚMEROS: todo conector anota quando um número conecta/cai (crm_instance_events).
// Queda = número deslogado sem você pedir (crm_number_incidents). O conector do PC calcula os números da queda
// (mensagens antes de cair, bloqueios, em qual bloco do fluxo, se foi repentino) e a IA local comenta.
import { sb, ctx, notifyMembers } from './db.js';
import { log } from './log.js';
import { nowIso } from './util.js';
import { behaviorReady, behaviorSettings, behaviors, loadBehaviorConfig } from './behavior.js';
import { askModel, pingModel, parseJson } from './ai.js';
import { CONNECTOR_KIND } from './config.js';

const TRACKED = new Set(['connected', 'disconnected', 'logged_out']);
const H = 3_600_000;
const BLOCK = { send_text: 'texto', send_audio: 'áudio', send_image: 'imagem', send_video: 'vídeo', send_document: 'documento', send_sticker: 'figurinha', menu: 'menu', wait: 'espera', wait_reply: 'espera resposta', ai_reply: 'IA responde', ai_route: 'IA orquestradora' };

/** Chamado pelo setStatus quando o estado do número muda. Nunca deixa o conector cair por causa disso. */
export async function recordStateChange(sess, prev, state, error) {
  if (!TRACKED.has(state) || prev === state || !sess?.instanceId) return;
  const orgId = sess.org?.orgId;
  if (!orgId) return;
  const manual = !!sess.manualLogoutAt && Date.now() - sess.manualLogoutAt < 3 * 60_000;
  try {
    await sb.from('crm_instance_events').insert({ org_id: orgId, instance_id: sess.instanceId, state, prev_state: prev || null, error: error || null, manual });
    if (state === 'connected') {
      await sb.from('crm_number_incidents').update({ back_at: nowIso(), updated_at: nowIso() })
        .eq('instance_id', sess.instanceId).is('back_at', null);
    }
    if (state === 'logged_out' && !manual) {
      const { data: inst } = await sb.from('crm_instances').select('name').eq('id', sess.instanceId).maybeSingle();
      const { data: open } = await sb.from('crm_number_incidents').select('id').eq('instance_id', sess.instanceId).is('back_at', null)
        .gt('down_at', new Date(Date.now() - 6 * H).toISOString()).limit(1);
      if (!open?.length) {
        await sb.from('crm_number_incidents').insert({ org_id: orgId, instance_id: sess.instanceId, number_name: inst?.name || null, error: error || null });
        await notifyMembers(`O número ${inst?.name || ''} caiu (foi deslogado do WhatsApp). A IA vai analisar o que aconteceu.`, '/whatsapp', null, orgId);
      }
    }
  } catch (e) {
    log.warn('Queda do número (registro):', e.message);
  }
}

async function all(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}
const chunks = (arr, n = 150) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

/** Números de uma queda: o que o número fez nos 7 dias antes de cair. Sem textos de mensagens. */
export async function incidentStats(instanceId, downAtIso) {
  const down = Date.parse(downAtIso);
  const from7 = new Date(down - 7 * 24 * H).toISOString();
  const convs = await all(() => sb.from('crm_conversations').select('id,contact_id').eq('org_id', ctx.orgId).eq('instance_id', instanceId).order('id'));
  const convIds = convs.map((c) => c.id);
  const contactIds = [...new Set(convs.map((c) => c.contact_id).filter(Boolean))];
  const msgs = [];
  for (const part of chunks(convIds)) {
    msgs.push(...await all(() => sb.from('crm_messages').select('conversation_id,sender,created_at').eq('org_id', ctx.orgId).eq('internal', false)
      .in('conversation_id', part).gte('created_at', from7).lte('created_at', downAtIso).order('created_at')));
  }
  const out = msgs.filter((m) => m.sender === 'agent');
  const inn = msgs.filter((m) => m.sender === 'contact');
  const since = (ms) => (m) => Date.parse(m.created_at) >= down - ms;
  const perDay = Array.from({ length: 7 }, (_, i) => out.filter((m) => {
    const t = Date.parse(m.created_at); return t < down - i * 24 * H && t >= down - (i + 1) * 24 * H;
  }).length).reverse();                                     // do mais antigo ao dia da queda
  const sent24 = perDay[6];
  const prevAvg = perDay.slice(0, 6).reduce((a, b) => a + b, 0) / 6;
  const perHour = Array.from({ length: 24 }, (_, i) => out.filter((m) => {
    const t = Date.parse(m.created_at); return t < down - i * H && t >= down - (i + 1) * H;
  }).length);
  // conversas que receberam a 1ª mensagem nossa nas últimas 24 h (contatos novos abordados)
  const firstOut = new Map();
  for (const m of out) if (!firstOut.has(m.conversation_id)) firstOut.set(m.conversation_id, Date.parse(m.created_at));
  const newContacts24 = [...firstOut.values()].filter((t) => t >= down - 24 * H).length;
  const talked24 = new Set(out.filter(since(24 * H)).map((m) => m.conversation_id));
  const replied24 = new Set(inn.filter(since(24 * H)).map((m) => m.conversation_id));

  // bloqueios e comportamentos marcados nos leads deste número
  if (!behaviorReady()) await loadBehaviorConfig().catch(() => {});
  const bList = behaviorReady() ? behaviors() : [];
  const blockIds = new Set(bList.filter((b) => ['blocked', 'pix_blocked'].includes(b.auto_rule) || /bloque/i.test(b.key)).map((b) => b.id));
  const label = new Map(bList.map((b) => [b.id, b.label]));
  const marks = [];
  for (const part of chunks(contactIds)) {
    marks.push(...await all(() => sb.from('crm_lead_behaviors').select('contact_id,behavior_id,created_at').eq('org_id', ctx.orgId)
      .in('contact_id', part).gte('created_at', from7).lte('created_at', new Date(down + H).toISOString()).order('created_at')));
  }
  const blocks = marks.filter((m) => blockIds.has(m.behavior_id));
  const behaviorCount = {};
  for (const m of marks) if (!blockIds.has(m.behavior_id)) behaviorCount[label.get(m.behavior_id) || 'outro'] = (behaviorCount[label.get(m.behavior_id) || 'outro'] || 0) + 1;

  // em qual bloco do fluxo o lead estava quando bloqueou
  const flowCache = new Map();
  const where = {};
  for (const b of blocks.slice(0, 60)) {
    const { data: run } = await sb.from('crm_flow_runs').select('id,flow_id').eq('contact_id', b.contact_id).lte('started_at', b.created_at)
      .order('started_at', { ascending: false }).limit(1).maybeSingle();
    if (!run) { where['fora de fluxo'] = (where['fora de fluxo'] || 0) + 1; continue; }
    const { data: ev } = await sb.from('crm_flow_events').select('node_id').eq('run_id', run.id).eq('kind', 'enter').lte('created_at', b.created_at)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!flowCache.has(run.flow_id)) {
      const { data: f } = await sb.from('crm_flows').select('name,graph').eq('id', run.flow_id).maybeSingle();
      flowCache.set(run.flow_id, f);
    }
    const f = flowCache.get(run.flow_id);
    const nodes = (f?.graph?.nodes || []).filter((n) => n.type !== 'start');
    const idx = nodes.findIndex((n) => n.id === ev?.node_id);
    const k = `${f?.name || 'fluxo apagado'} · ${idx >= 0 ? `bloco ${idx + 1} (${BLOCK[nodes[idx].type] || nodes[idx].type})` : 'início'}`;
    where[k] = (where[k] || 0) + 1;
  }

  // vendas dos leads deste número nos 30 dias antes da queda
  let sales = 0; let revenue = 0;
  for (const part of chunks(contactIds)) {
    const rows = await all(() => sb.from('crm_sales').select('amount').eq('org_id', ctx.orgId).in('contact_id', part)
      .gte('sold_at', new Date(down - 30 * 24 * H).toISOString()).lte('sold_at', downAtIso).order('sold_at'));
    sales += rows.length; revenue += rows.reduce((s, r) => s + Number(r.amount || 0), 0);
  }

  // quedas anteriores deste número
  const { data: prev } = await sb.from('crm_number_incidents').select('down_at,back_at').eq('instance_id', instanceId)
    .lt('down_at', downAtIso).order('down_at', { ascending: false }).limit(10);
  const pauses = (prev || []).filter((p) => p.back_at).map((p) => (Date.parse(p.back_at) - Date.parse(p.down_at)) / H);
  const { data: inst } = await sb.from('crm_instances').select('created_at').eq('id', instanceId).maybeSingle();

  return {
    sent_24h: sent24, sent_7d: out.length, sent_per_day: perDay, sent_last_3h: perHour.slice(0, 3).reduce((a, b) => a + b, 0),
    max_per_hour_24h: Math.max(0, ...perHour), prev_daily_avg: Math.round(prevAvg * 10) / 10,
    sudden: prevAvg > 0 ? sent24 >= prevAvg * 2 : sent24 >= 30,
    new_contacts_24h: newContacts24, talked_24h: talked24.size, replied_24h: [...talked24].filter((c) => replied24.has(c)).length,
    received_7d: inn.length,
    blocks_24h: blocks.filter((b) => Date.parse(b.created_at) >= down - 24 * H).length, blocks_7d: blocks.length,
    block_where: Object.entries(where).sort((a, b) => b[1] - a[1]).slice(0, 5),
    behaviors_7d: Object.entries(behaviorCount).sort((a, b) => b[1] - a[1]).slice(0, 6),
    sales_30d: sales, revenue_30d: Math.round(revenue * 100) / 100,
    previous_downs: (prev || []).length, previous_pause_hours: pauses.map((h) => Math.round(h)),
    number_age_days: inst?.created_at ? Math.round((down - Date.parse(inst.created_at)) / (24 * H)) : null,
  };
}

export function statsLines(s) {
  if (!s) return '';
  return [
    `Mensagens enviadas: ${s.sent_24h} nas últimas 24 h, ${s.sent_7d} em 7 dias (média diária antes: ${s.prev_daily_avg}); por dia: ${s.sent_per_day.join(', ')}`,
    `Ritmo: ${s.sent_last_3h} nas últimas 3 h; pico de ${s.max_per_hour_24h} numa hora; ${s.sudden ? 'subida repentina' : 'sem subida repentina'}`,
    `Contatos novos abordados em 24 h: ${s.new_contacts_24h}; conversas com envio em 24 h: ${s.talked_24h}, responderam: ${s.replied_24h}`,
    `Bloqueios: ${s.blocks_24h} em 24 h, ${s.blocks_7d} em 7 dias${s.block_where.length ? `; onde estavam: ${s.block_where.map(([k, v]) => `${k}: ${v}`).join('; ')}` : ''}`,
    s.behaviors_7d.length ? `Comportamentos marcados em 7 dias: ${s.behaviors_7d.map(([k, v]) => `${k}: ${v}`).join(', ')}` : null,
    `Vendas dos leads deste número nos 30 dias antes: ${s.sales_30d} (R$ ${s.revenue_30d.toFixed(2)})`,
    `Quedas anteriores: ${s.previous_downs}${s.previous_pause_hours.length ? ` (ficou parado ${s.previous_pause_hours.join(', ')} h)` : ''}; idade do número no CRM: ${s.number_age_days ?? '?'} dias`,
  ].filter(Boolean).join('\n');
}

export async function activeNotes(limit = 30) {
  const { data } = await sb.from('crm_ai_notes').select('text,created_at').eq('org_id', ctx.orgId).eq('active', true)
    .order('created_at', { ascending: false }).limit(limit);
  return (data || []).map((n) => `- (${n.created_at.slice(0, 10)}) ${n.text}`).join('\n');
}

async function comment(inc, stats, ai) {
  const notes = await activeNotes(15);
  const system = 'Você é analista da operação de WhatsApp de vendas do dono. Um número caiu (foi deslogado/banido). '
    + 'Em português do Brasil, em até 6 frases curtas: o que provavelmente derrubou o número, se foi repentino, em qual mensagem/bloco os leads mais bloquearam, '
    + 'se o volume compensou em vendas, e 2 sugestões práticas para cair menos sem perder vendas. Use só os números fornecidos; não invente. '
    + 'Responda SOMENTE com JSON {"texto":"..."}.';
  const user = [`Número: ${inc.number_name || '?'}; caiu em ${inc.down_at}${inc.error ? ` (erro: ${inc.error})` : ''}`, statsLines(stats),
    notes ? `Anotações do dono:\n${notes}` : ''].filter(Boolean).join('\n');
  const raw = await askModel(ai, system, user, { timeoutMs: 180_000 });
  return String(parseJson(raw)?.texto || raw).slice(0, 1500);
}

export async function analyzeIncident(inc) {
  const stats = await incidentStats(inc.instance_id, inc.down_at);
  const ai = behaviorSettings();
  let ai_text = null; let status = 'done'; let error = inc.error;
  if (CONNECTOR_KIND === 'pc' && ai?.ai_enabled && ai.ai_model) {
    if (await pingModel(ai)) ai_text = await comment(inc, stats, ai).catch((e) => { log.warn('Queda (IA):', e.message); return null; });
    else status = 'pending';                                 // LM Studio fechado: guarda os números e tenta de novo depois
  }
  await sb.from('crm_number_incidents').update({ stats, ai_text, status, error, updated_at: nowIso() }).eq('id', inc.id);
  return { stats, ai_text, status };
}

/** Roda no conector do PC: analisa as quedas ainda sem análise. */
export async function processIncidents() {
  const J = ctx.org.jobs;
  if (J.incBusy || (J.incPause && Date.now() < J.incPause)) return;
  J.incBusy = true;
  try {
    const { data, error } = await sb.from('crm_number_incidents').select('*').eq('org_id', ctx.orgId).eq('status', 'pending')
      .order('down_at').limit(3);
    if (error) { J.incPause = Date.now() + 10 * 60_000; return; }   // SQL ainda não rodou
    for (const inc of data || []) {
      if (!inc.instance_id) { await sb.from('crm_number_incidents').update({ status: 'error', updated_at: nowIso() }).eq('id', inc.id); continue; }
      const r = await analyzeIncident(inc);
      if (r.status === 'pending') { J.incPause = Date.now() + 5 * 60_000; return; }
      log.info(`Queda do número ${inc.number_name || ''} analisada.`);
    }
  } catch (e) {
    log.warn('Quedas:', e.message);
  } finally { J.incBusy = false; }
}
