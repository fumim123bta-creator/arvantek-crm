// RELATÓRIO SEMANAL (segunda a domingo, no fuso da conta). Só análise: grava em crm_weekly_reports
// e avisa no sininho do CRM. Nunca envia mensagem pelo WhatsApp.
import { sb, ctx, notifyMembers } from './db.js';
import { log } from './log.js';
import { localDate, localClock, nowIso } from './util.js';
import { behaviorSettings, behaviorReady, stages, behaviors, dayBounds } from './behavior.js';
import { askModel } from './ai.js';
import { lessonsFor, correctionsFor, lessonsBlock } from './ailearn.js';
import { CONNECTOR_KIND } from './config.js';

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Segunda-feira da semana de "day" (YYYY-MM-DD). */
export function mondayOf(day) {
  const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
  return addDays(day, -((wd + 6) % 7));
}

/** Busca tudo de uma consulta, de 1000 em 1000. */
async function all(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}

const originOf = (l) => (l.ad_source?.sourceId ? `Anúncio ${l.ad_source.sourceId}` : (l.source || 'Sem origem'));

export async function buildWeeklyReport(weekStart) {
  const tz = ctx.orgTz;
  const start = dayBounds(tz, weekStart).start;
  const end = dayBounds(tz, addDays(weekStart, 7)).start;
  const org = ctx.orgId;

  const [leadsAll, sales, msgs, lost, scores] = await Promise.all([
    all(() => sb.from('crm_contacts').select('id,source,ad_source,is_test').eq('org_id', org).gte('created_at', start).lt('created_at', end).order('created_at')),
    all(() => sb.from('crm_sales').select('id,contact_id,amount,product_name').eq('org_id', org).gte('sold_at', start).lt('sold_at', end).order('sold_at')),
    all(() => sb.from('crm_messages').select('conversation_id,sender,created_at').eq('org_id', org).eq('internal', false).in('sender', ['contact', 'agent'])
      .gte('created_at', start).lt('created_at', end).order('created_at')),
    all(() => sb.from('crm_lead_tracking').select('contact_id,trash_reason_id').eq('org_id', org).gte('trash_reason_at', start).lt('trash_reason_at', end).order('trash_reason_at'))
      .catch(() => []),
    all(() => sb.from('crm_lead_scores').select('contact_id,temp').eq('org_id', org).gte('analyzed_at', start).lt('analyzed_at', end).order('analyzed_at'))
      .catch(() => []),
  ]);
  const leads = leadsAll.filter((l) => !l.is_test);
  const leadIds = new Set(leads.map((l) => l.id));
  const revenue = sales.reduce((s, x) => s + Number(x.amount), 0);
  const buyers = new Set(sales.map((s) => s.contact_id).filter(Boolean));
  const newBuyers = [...buyers].filter((id) => leadIds.has(id)).length;

  // atendimento: em cada conversa, a 1ª mensagem do lead na semana e a 1ª resposta depois dela
  const conv = new Map();
  for (const m of msgs) {
    const c = conv.get(m.conversation_id) || {};
    if (m.sender === 'contact' && !c.first) c.first = m.created_at;
    if (m.sender === 'agent' && c.first && !c.reply) c.reply = m.created_at;
    conv.set(m.conversation_id, c);
  }
  const talked = [...conv.values()].filter((c) => c.first);
  const answered = talked.filter((c) => c.reply);
  const mins = answered.map((c) => (Date.parse(c.reply) - Date.parse(c.first)) / 60_000).sort((a, b) => a - b);
  const median = mins.length ? mins[Math.floor(mins.length / 2)] : null;

  // origens dos leads novos
  const origins = {};
  for (const l of leads) {
    const o = (origins[originOf(l)] ||= { leads: 0, buyers: 0, revenue: 0 });
    o.leads += 1;
    if (buyers.has(l.id)) o.buyers += 1;
  }
  for (const s of sales) {
    const l = leads.find((x) => x.id === s.contact_id);
    (origins[l ? originOf(l) : 'Leads de semanas anteriores'] ||= { leads: 0, buyers: 0, revenue: 0 }).revenue += Number(s.amount);
  }

  // LIXO por motivo
  const label = new Map(behaviorReady() ? behaviors().map((b) => [b.id, b.label]) : []);
  const trash = {};
  for (const t of lost) {
    const k = t.trash_reason_id ? (label.get(t.trash_reason_id) || 'Motivo apagado') : 'Sem motivo';
    trash[k] = (trash[k] || 0) + 1;
  }

  // termômetro (última nota de cada lead analisado na semana)
  const lastTemp = new Map(scores.map((s) => [s.contact_id, s.temp]));
  const temps = { quente: 0, morno: 0, frio: 0 };
  for (const t of lastTemp.values()) temps[t] += 1;

  // produtos
  const products = {};
  for (const s of sales) {
    const p = (products[s.product_name || 'Sem produto'] ||= { sales: 0, revenue: 0 });
    p.sales += 1;
    p.revenue += Number(s.amount);
  }

  const data = {
    week_start: weekStart, week_end: addDays(weekStart, 6), generated_at: nowIso(),
    leads: leads.length, origins,
    conversations: talked.length, answered: answered.length,
    response_rate: talked.length ? answered.length / talked.length : null,
    response_median_min: median, response_avg_min: mins.length ? mins.reduce((a, b) => a + b, 0) / mins.length : null,
    sales: sales.length, revenue, buyers: buyers.size, new_buyers: newBuyers,
    conversion: leads.length ? newBuyers / leads.length : null,
    trash, trash_total: lost.length, temps, products,
    stages: behaviorReady() ? stages().length : 0,
  };
  // quedas de números na semana (a análise de cada uma fica em Números → Quedas)
  const { data: incs } = await sb.from('crm_number_incidents').select('number_name,down_at,back_at,stats').eq('org_id', org)
    .gte('down_at', start).lt('down_at', end).order('down_at');
  data.incidents = (incs || []).map((i) => ({ name: i.number_name, down_at: i.down_at, back_at: i.back_at,
    sent_24h: i.stats?.sent_24h ?? null, blocks_7d: i.stats?.blocks_7d ?? null, sudden: i.stats?.sudden ?? null }));
  data.ai_text = await aiComment(data).catch((e) => { log.warn('Relatório semanal (IA):', e.message); return null; });
  return data;
}

/** Parágrafo da IA local (só no conector do PC, só com a IA ligada). */
async function aiComment(d) {
  const s = behaviorSettings();
  if (CONNECTOR_KIND !== 'pc' || !s?.ai_enabled || !s.ai_model) return null;
  if (!d.leads && !d.conversations && !d.sales) return null;      // semana vazia: nada a comentar
  const money = (v) => `R$ ${Number(v || 0).toFixed(2)}`;
  const facts = [
    `Semana ${d.week_start} a ${d.week_end}`,
    `Leads novos: ${d.leads}`,
    `Conversas com mensagem de lead: ${d.conversations}; respondidas: ${d.answered}`,
    d.response_median_min != null ? `Tempo mediano até a 1ª resposta: ${Math.round(d.response_median_min)} min` : null,
    `Vendas: ${d.sales} (${money(d.revenue)}); compradores entre os leads novos: ${d.new_buyers}`,
    `Foram para o LIXO: ${d.trash_total} (${Object.entries(d.trash).map(([k, v]) => `${k}: ${v}`).join(', ') || 'sem detalhes'})`,
    `Termômetro: ${d.temps.quente} quentes, ${d.temps.morno} mornos, ${d.temps.frio} frios`,
    d.incidents?.length ? `Números que caíram: ${d.incidents.map((i) => `${i.name || '?'} (${i.sent_24h ?? '?'} envios nas 24 h antes, ${i.blocks_7d ?? '?'} bloqueios em 7 dias${i.sudden ? ', subida repentina' : ''})`).join('; ')}` : null,
    `Origens: ${Object.entries(d.origins).map(([k, v]) => `${k}: ${v.leads} leads, ${v.buyers} compraram`).join('; ') || 'nenhuma'}`,
  ].filter(Boolean).join('\n');
  const system = 'Você é um analista de vendas. Escreva em português do Brasil, em até 5 frases curtas e diretas, '
    + 'o que chamou atenção na semana e 1 ou 2 sugestões práticas de melhoria. Use só os números fornecidos; não invente dados. '
    + 'Responda SOMENTE com JSON {"texto":"..."}.';
  const fixes = (await correctionsFor('relatorio', 6)).filter((c) => c.note)
    .map((c) => `- Semana ${c.week_start || '?'}: ${c.note}`).join('\n');
  const learned = [lessonsBlock(await lessonsFor('relatorio')), fixes ? `Correções do dono em relatórios anteriores (não repita esses erros):\n${fixes}` : ''].filter(Boolean).join('\n\n');
  const raw = await askModel(s, system, learned ? `${learned}\n\n${facts}` : facts);
  try { return String(JSON.parse(raw.match(/\{[\s\S]*\}/)?.[0] || raw).texto || '').slice(0, 1200) || null; } catch { return String(raw).slice(0, 1200); }
}

export async function saveWeeklyReport(weekStart, partial) {
  const data = { ...(await buildWeeklyReport(weekStart)), partial: !!partial };
  const { error } = await sb.from('crm_weekly_reports').upsert({ org_id: ctx.orgId, week_start: weekStart, data }, { onConflict: 'org_id,week_start' });
  if (error) throw new Error(error.message);
  return data;
}

/** Roda a cada 10 min: na segunda a partir das 7h (ou depois, se o PC estava desligado), fecha a semana anterior. */
export async function processWeeklyReport() {
  const J = ctx.org.jobs;
  if (J.weeklyBusy) return;
  const tz = ctx.orgTz;
  const today = localDate(tz);
  const { weekday, minutes } = localClock(tz);
  if (weekday === 1 && minutes < 7 * 60) return;
  const lastWeek = addDays(mondayOf(today), -7);
  if (J.weeklyDone === lastWeek) return;
  J.weeklyBusy = true;
  try {
    const { data: ex, error } = await sb.from('crm_weekly_reports').select('data').eq('org_id', ctx.orgId).eq('week_start', lastWeek).maybeSingle();
    if (error) return;                                           // SQL ainda não rodou
    if (ex && !ex.data?.partial) { J.weeklyDone = lastWeek; return; }
    const d = await saveWeeklyReport(lastWeek, false);
    J.weeklyDone = lastWeek;
    const money = `R$ ${d.revenue.toFixed(2).replace('.', ',')}`;
    await notifyMembers(`Relatório da semana pronto: ${d.leads} leads · ${d.sales} vendas · ${money}`, '/relatorio-semanal');
    log.info(`Relatório semanal de ${lastWeek} gerado.`);
  } catch (e) {
    log.warn('Relatório semanal:', e.message);
  } finally { J.weeklyBusy = false; }
}
