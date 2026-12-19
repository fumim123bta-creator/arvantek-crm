// CONVERSA COM A IA LOCAL + SUGESTÕES DE MELHORIA (só no conector do PC, só com a IA local ligada).
// A IA responde ao dono com os números da conta (vendas, despesas, números, quedas, comportamentos, fluxos)
// e as anotações dele. Ela pode anotar fatos que o dono contar (ANOTAR:) e propor melhorias (SUGERIR:),
// que viram "Sugestões da IA" para o dono aprovar. Nada aqui envia mensagem a lead.
import { sb, ctx, notifyMembers } from './db.js';
import { log } from './log.js';
import { nowIso, localDate } from './util.js';
import { behaviorSettings, loadBehaviorConfig, behaviorReady, stages } from './behavior.js';
import { askModel, pingModel, parseJson } from './ai.js';
import { statsLines, activeNotes } from './incidents.js';

const H = 3_600_000;
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const money = (v) => `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`;

async function sum(table, col, dateCol, fromIso) {
  let total = 0; let n = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select(col).eq('org_id', ctx.orgId).gte(dateCol, fromIso).order(dateCol).range(from, from + 999);
    if (error) return { total, n };
    for (const r of data || []) { total += Number(r[col] || 0); n += 1; }
    if (!data || data.length < 1000) return { total, n };
  }
}

/** Resumo da conta para a IA (números e nomes; o conteúdo dos fluxos só entra nas sugestões). */
async function snapshot() {
  const J = ctx.org.jobs;
  if (J.snap && Date.now() - J.snap.at < 10 * 60_000) return J.snap.text;
  if (!behaviorReady()) await loadBehaviorConfig().catch(() => {});
  const since30 = new Date(Date.now() - 30 * 24 * H).toISOString();
  const day30 = new Intl.DateTimeFormat('en-CA', { timeZone: ctx.orgTz }).format(new Date(Date.now() - 30 * 24 * H));
  const [sales, exp, leads, inst, incs, mem, flows, runs, weeks, dec] = await Promise.all([
    sum('crm_sales', 'amount', 'sold_at', since30),
    sum('crm_expenses', 'amount', 'spent_at', day30),
    sb.from('crm_contacts').select('id', { count: 'exact', head: true }).eq('org_id', ctx.orgId).eq('is_test', false).gte('created_at', since30),
    sb.from('crm_instances').select('id,name,wa_state,wa_sent_today,created_at').eq('org_id', ctx.orgId).order('created_at'),
    sb.from('crm_number_incidents').select('number_name,down_at,back_at,stats,ai_text,note').eq('org_id', ctx.orgId)
      .gte('down_at', new Date(Date.now() - 90 * 24 * H).toISOString()).order('down_at', { ascending: false }).limit(8),
    sb.from('crm_olheiro_memory').select('text').eq('org_id', ctx.orgId).maybeSingle(),
    sb.from('crm_flows').select('id,name,active,graph').eq('org_id', ctx.orgId).order('name'),
    sb.from('crm_flow_runs').select('flow_id,status').eq('org_id', ctx.orgId).gte('started_at', since30).limit(5000),
    sb.from('crm_weekly_reports').select('week_start,data').eq('org_id', ctx.orgId).order('week_start', { ascending: false }).limit(4),
    sb.from('crm_olheiro_decisions').select('status,corrected_at').eq('org_id', ctx.orgId).gte('created_at', since30).limit(5000),
  ]);
  const runsBy = new Map();
  for (const r of runs.data || []) { const x = runsBy.get(r.flow_id) || { n: 0, done: 0 }; x.n += 1; if (r.status === 'done') x.done += 1; runsBy.set(r.flow_id, x); }
  const now = Date.now();
  const lines = [
    `Hoje: ${br(localDate(ctx.orgTz))} (${weekday(localDate(ctx.orgTz))}). Ontem: ${br(dayList()[1])}.`,
    `Últimos 30 dias: ${leads.count ?? '?'} leads novos; ${sales.n} vendas (${money(sales.total)}); despesas ${money(exp.total)}; resultado ${money(sales.total - exp.total)}.`,
    'Semanas recentes: ' + ((weeks.data || []).map((w) => `${w.week_start}: ${w.data?.leads ?? 0} leads, ${w.data?.sales ?? 0} vendas, ${money(w.data?.revenue)}`).join('; ') || 'sem relatório'),
    'Números de WhatsApp no CRM: ' + ((inst.data || []).map((i) => `${i.name} (${i.wa_state || '?'}, ${i.wa_sent_today ?? 0} envios hoje, no CRM há ${Math.round((now - Date.parse(i.created_at)) / (24 * H))} dias)`).join('; ') || 'nenhum'),
  ];
  if (incs.data?.length) {
    lines.push('Quedas de números (últimos 90 dias):');
    for (const i of incs.data) {
      const back = i.back_at ? `voltou após ${Math.round((Date.parse(i.back_at) - Date.parse(i.down_at)) / H)} h` : `ainda parado há ${Math.round((now - Date.parse(i.down_at)) / H)} h`;
      const s = i.stats;
      lines.push(`- ${i.number_name || '?'} caiu em ${i.down_at.slice(0, 16).replace('T', ' ')}, ${back}`
        + (s ? `; enviou ${s.sent_24h} msgs nas 24 h antes (média ${s.prev_daily_avg}/dia), ${s.blocks_7d} bloqueios em 7 dias, ${s.sales_30d} vendas (${money(s.revenue_30d)}) em 30 dias` : '')
        + (i.note ? `; nota do dono: ${clip(i.note, 120)}` : '') + (i.ai_text ? `; análise: ${clip(i.ai_text, 220)}` : ''));
    }
  }
  if (mem.data?.text) lines.push(`Comportamentos dos leads e o que aconteceu depois:\n${clip(mem.data.text, 1200).replace(/ - /g, '\n- ')}`);
  if (behaviorReady()) lines.push(`Etapas do funil: ${stages().map((s) => s.name).join(' → ')}`);
  lines.push('Fluxos: ' + ((flows.data || []).map((f) => {
    const types = {};
    for (const n of f.graph?.nodes || []) if (n.type !== 'start') types[n.type] = (types[n.type] || 0) + 1;
    const r = runsBy.get(f.id);
    return `${f.name}${f.active ? '' : ' (desligado)'} [${Object.entries(types).map(([k, v]) => `${v} ${k}`).join(', ')}]${r ? ` rodou ${r.n}x em 30 dias, ${r.done} até o fim` : ''}`;
  }).join('; ') || 'nenhum'));
  const d = dec.data || [];
  if (d.length) lines.push(`Olheiro em 30 dias: ${d.length} decisões, ${d.filter((x) => x.corrected_at).length} corrigidas pelo dono.`);
  const notes = await activeNotes(30);
  if (notes) lines.push(`Anotações do dono (fatos que o sistema não vê):\n${notes}`);
  const text = lines.join('\n');
  J.snap = { at: Date.now(), text };
  return text;
}


// ---------- Números por dia (14 dias), por número de WhatsApp. Só contagens, sem textos. ----------
const DAYS = 14;
const dayOf = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: ctx.orgTz }).format(new Date(iso));
const br = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const WEEK = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const weekday = (d) => WEEK[new Date(`${d}T12:00:00Z`).getUTCDay()];

async function pages(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) return out;
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}

/** Mapa dia -> { leads, vendas, receita, despesas, envios, recebidas, por número }. */
async function dailyStats() {
  const fromIso = new Date(Date.now() - (DAYS + 1) * 24 * H).toISOString();
  const fromDay = dayOf(fromIso);
  const [contacts, sales, exps, msgs, inst] = await Promise.all([
    pages(() => sb.from('crm_contacts').select('id,created_at').eq('org_id', ctx.orgId).eq('is_test', false).gte('created_at', fromIso).order('created_at')),
    pages(() => sb.from('crm_sales').select('contact_id,amount,sold_at').eq('org_id', ctx.orgId).gte('sold_at', fromIso).order('sold_at')),
    pages(() => sb.from('crm_expenses').select('amount,spent_at').eq('org_id', ctx.orgId).gte('spent_at', fromDay).order('spent_at')),
    pages(() => sb.from('crm_messages').select('conversation_id,sender,created_at').eq('org_id', ctx.orgId).eq('internal', false).gte('created_at', fromIso).order('created_at')),
    sb.from('crm_instances').select('id,name').eq('org_id', ctx.orgId),
  ]);
  const instName = new Map((inst.data || []).map((i) => [i.id, i.name]));
  // conversa -> número, e contato -> número (para dizer de qual número veio o lead e a venda)
  const convIds = [...new Set(msgs.map((m) => m.conversation_id))];
  const contactIds = [...new Set([...contacts.map((c) => c.id), ...sales.map((x) => x.contact_id).filter(Boolean)])];
  const convInst = new Map(); const contactInst = new Map();
  for (let i = 0; i < convIds.length; i += 150) {
    const { data } = await sb.from('crm_conversations').select('id,contact_id,instance_id').in('id', convIds.slice(i, i + 150));
    for (const c of data || []) { convInst.set(c.id, c.instance_id); if (c.contact_id && c.instance_id) contactInst.set(c.contact_id, c.instance_id); }
  }
  const missing = contactIds.filter((id) => !contactInst.has(id));
  for (let i = 0; i < missing.length; i += 150) {
    const { data } = await sb.from('crm_conversations').select('contact_id,instance_id').in('contact_id', missing.slice(i, i + 150));
    for (const c of data || []) if (c.instance_id && !contactInst.has(c.contact_id)) contactInst.set(c.contact_id, c.instance_id);
  }
  const days = new Map();
  const get = (d) => { if (!days.has(d)) days.set(d, { leads: 0, sales: 0, revenue: 0, exp: 0, sent: 0, recv: 0, nums: new Map() }); return days.get(d); };
  const num = (d, instId) => {
    const name = instName.get(instId) || 'sem número'; const x = get(d);
    if (!x.nums.has(name)) x.nums.set(name, { leads: 0, sales: 0, revenue: 0, sent: 0 });
    return x.nums.get(name);
  };
  for (const c of contacts) { const d = dayOf(c.created_at); get(d).leads += 1; num(d, contactInst.get(c.id)).leads += 1; }
  for (const v of sales) {
    const d = dayOf(v.sold_at); const a = Number(v.amount || 0);
    get(d).sales += 1; get(d).revenue += a;
    const n = num(d, contactInst.get(v.contact_id)); n.sales += 1; n.revenue += a;
  }
  for (const e of exps) get(String(e.spent_at).slice(0, 10)).exp += Number(e.amount || 0);
  for (const m of msgs) {
    const d = dayOf(m.created_at);
    if (m.sender === 'agent') { get(d).sent += 1; num(d, convInst.get(m.conversation_id)).sent += 1; } else if (m.sender === 'contact') get(d).recv += 1;
  }
  return days;
}

function dayLine(d, x, label) {
  const nums = [...(x?.nums || new Map()).entries()].filter(([, v]) => v.leads || v.sales || v.sent)
    .map(([k, v]) => `${k}: ${v.leads} leads, ${v.sent} envios, ${v.sales} vendas (${money(v.revenue)})`).join('; ');
  if (!x) return `${br(d)} ${weekday(d)}${label}: sem movimento.`;
  return `${br(d)} ${weekday(d)}${label}: ${x.leads} leads novos, ${x.sales} vendas (${money(x.revenue)}), despesas ${money(x.exp)}, resultado ${money(x.revenue - x.exp)}, ${x.sent} mensagens enviadas, ${x.recv} recebidas${nums ? ` | por número: ${nums}` : ''}`;
}

const dayList = () => Array.from({ length: DAYS }, (_, i) => dayOf(new Date(Date.now() - i * 24 * H).toISOString()));
const labelOf = (d, today, yest) => (d === today ? ' (hoje)' : d === yest ? ' (ontem)' : '');

async function dailyText() {
  const J = ctx.org.jobs;
  if (J.daily && Date.now() - J.daily.at < 10 * 60_000) return J.daily;
  const stats = await dailyStats();
  const list = dayList(); const [today, yest] = list;
  const text = list.map((d) => dayLine(d, stats.get(d), labelOf(d, today, yest))).join('\n');
  J.daily = { at: Date.now(), text, stats };
  return J.daily;
}

/** Dias que a pergunta cita (hoje, ontem, anteontem, "dia 18", 18/12). */
function daysAsked(q) {
  const t = String(q).toLowerCase();
  const list = dayList(); const out = new Set();
  if (/\bhoje\b/.test(t)) out.add(list[0]);
  if (/\banteontem\b/.test(t)) out.add(list[2]);
  else if (/\bontem\b/.test(t)) out.add(list[1]);
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})\b/g)) { const hit = list.find((d) => +d.slice(8, 10) === +m[1] && +d.slice(5, 7) === +m[2]); if (hit) out.add(hit); }
  for (const m of t.matchAll(/\bdia\s+(\d{1,2})\b/g)) { const hit = list.find((d) => +d.slice(8, 10) === +m[1]); if (hit) out.add(hit); }
  return [...out].sort();
}

const KIND = { licao: 'lesson', 'lição': 'lesson', lesson: 'lesson', funil: 'flow', fluxo: 'flow', flow: 'flow', audio: 'audio', 'áudio': 'audio', ajuste: 'adjust', adjust: 'adjust' };

async function addProposal(p, auto) {
  const kind = KIND[String(p.tipo || '').toLowerCase().trim()] || 'other';
  const title = clip(p.titulo, 120);
  const body = String(p.texto || '').trim().slice(0, 4000);
  if (!title || !body) return null;
  const { data: dup } = await sb.from('crm_ai_proposals').select('id').eq('org_id', ctx.orgId).ilike('title', title)
    .gte('created_at', new Date(Date.now() - 30 * 24 * H).toISOString()).limit(1);
  if (dup?.length) return null;
  const area = ['olheiro', 'termometro', 'relatorio'].includes(p.area) ? p.area : (kind === 'lesson' ? 'olheiro' : null);
  const row = { org_id: ctx.orgId, kind, area, title, body, reason: clip(p.motivo, 800) || null };
  if (kind === 'lesson' && auto) {
    const { data: l } = await sb.from('crm_ai_lessons').insert({ org_id: ctx.orgId, area, text: clip(body, 500) }).select('id').single();
    Object.assign(row, { status: 'approved', decided_at: nowIso(), lesson_id: l?.id || null });
  }
  const { data, error } = await sb.from('crm_ai_proposals').insert(row).select('id,title,status').single();
  if (error) { log.warn('Sugestão da IA:', error.message); return null; }
  return data;
}

async function assistantSettings() {
  const { data } = await sb.from('crm_ai_assistant_settings').select('*').eq('org_id', ctx.orgId).maybeSingle();
  return data || { proposals_enabled: true, auto_approve_lessons: false, last_proposals_at: null };
}

const CHAT_SYSTEM = `Você é a IA local da operação de vendas pelo WhatsApp do dono desta conta. Você conversa só com o dono, nunca com leads, e não envia mensagens.
Responda em português do Brasil, direto e curto, usando os números do resumo abaixo. Nunca invente números: se faltar dado, diga qual falta e faça UMA pergunta ao dono.
Responda exatamente o que foi perguntado. Se a pergunta for sobre um dia ou período (hoje, ontem, dia 18, esta semana), use a tabela POR DIA e o bloco DIA PEDIDO; NÃO repita o resumo de 30 dias.
Se o dono corrigir ou explicar a pergunta anterior, responda de novo a pergunta anterior com essa correção.
Quando fizer conta (lucro, custo por número, quanto rendeu um tipo de lead), mostre a conta em uma linha.
Só use ANOTAR quando o dono AFIRMAR, com as palavras dele na mensagem atual, um fato da operação que o sistema não sabe (quantos números aquecidos tem no estoque, campanha caiu, custo de um número, tempo de aquecimento), acrescente no final uma linha:
ANOTAR: <o fato em uma frase curta, com a data de hoje se fizer sentido>
Nunca anote pergunta, correção, dedução sua ou algo que já está no resumo. Na dúvida, não anote.
Se tiver uma ideia concreta de melhoria, acrescente no final uma linha por ideia:
SUGERIR: <licao|funil|audio|ajuste> | <título curto> | <o texto: a lição, o roteiro do funil em mensagens numeradas, o roteiro falado do áudio ou o ajuste> | <motivo com números>`;

function parseTags(text) {
  const notes = []; const props = []; const keep = [];
  for (const line of String(text).split('\n')) {
    const a = line.match(/^\s*\**ANOTAR\**\s*:\s*(.+)$/i);
    const s = line.match(/^\s*\**SUGERIR\**\s*:\s*(.+)$/i);
    if (a) notes.push(clip(a[1], 300));
    else if (s) {
      const [tipo, titulo, texto, motivo] = s[1].split('|').map((x) => x.trim());
      props.push({ tipo, titulo, texto: (texto || '').replace(/\\n/g, '\n'), motivo });
    } else keep.push(line);
  }
  return { text: keep.join('\n').trim(), notes, props };
}

/** A anotação só vale se tiver palavras que o dono escreveu na mensagem (o modelo às vezes inventa). */
const STOP = new Set(['para', 'como', 'mais', 'esse', 'essa', 'isso', 'desde', 'hoje', 'ontem', 'estou', 'está', 'tenho', 'temos', 'numero', 'número', 'usando', 'quando', 'sobre', 'muito', 'agora']);
const words = (t) => String(t).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]{4,}/g) || [];
function saidByOwner(note, said) {
  const mine = new Set(words(said));
  const hits = words(note).filter((w) => !STOP.has(w) && mine.has(w));
  return words(said).length >= 4 && hits.length >= 2;
}

async function answer(msg, ai) {
  const t0 = Date.now();
  const { data: hist } = await sb.from('crm_ai_chat').select('role,text').eq('org_id', ctx.orgId).eq('status', 'done')
    .lt('created_at', msg.created_at).order('created_at', { ascending: false }).limit(12);
  const history = (hist || []).reverse().map((m) => `${m.role === 'user' ? 'Dono' : 'IA'}: ${clip(m.text, 600)}`).join('\n');
  const daily = await dailyText();
  const asked = daysAsked(msg.text);
  const list = dayList();
  const focus = asked.map((d) => dayLine(d, daily.stats.get(d), labelOf(d, list[0], list[1]))).join('\n');
  const user = [`RESUMO DA CONTA\n${await snapshot()}`, `POR DIA (últimos ${DAYS} dias, mais recente primeiro)\n${daily.text}`,
    history ? `CONVERSA ATÉ AQUI\n${history}` : '', focus ? `DIA PEDIDO\n${focus}` : '', `PERGUNTA DO DONO\n${msg.text}`].filter(Boolean).join('\n\n');
  const raw = await askModel(ai, CHAT_SYSTEM, user, { timeoutMs: 240_000, json: false });
  const { text, notes, props } = parseTags(raw);
  const extra = [];
  for (const n of notes) {
    if (!saidByOwner(n, msg.text)) { log.info('IA: anotação ignorada (o dono não disse isso)'); continue; }
    const { error } = await sb.from('crm_ai_notes').insert({ org_id: ctx.orgId, text: n, source: 'chat', created_by: msg.created_by });
    if (!error) extra.push(`Anotei: ${n}`);
  }
  if (notes.length) ctx.org.jobs.snap = null;
  const cfg = await assistantSettings();
  for (const p of props) {
    const r = await addProposal(p, cfg.auto_approve_lessons);
    if (r) extra.push(r.status === 'approved' ? `Lição aplicada: ${r.title}` : `Sugestão para você aprovar: ${r.title}`);
  }
  const final = [text || (extra.length ? '' : '(a IA não respondeu nada)'), extra.length ? extra.map((e) => `— ${e}`).join('\n') : ''].filter(Boolean).join('\n\n');
  await sb.from('crm_ai_chat').insert({ org_id: ctx.orgId, role: 'assistant', text: final, model: ai.ai_model, ms: Date.now() - t0 });
  await sb.from('crm_ai_chat').update({ status: 'done', updated_at: nowIso() }).eq('id', msg.id);
}

/** Roda no conector do PC a cada poucos segundos: responde as perguntas do dono. */
export async function processChat() {
  const J = ctx.org.jobs;
  if (J.chatBusy || (J.chatPause && Date.now() < J.chatPause)) return;
  J.chatBusy = true;
  try {
    const { data, error } = await sb.from('crm_ai_chat').select('*').eq('org_id', ctx.orgId).eq('role', 'user').eq('status', 'pending')
      .order('created_at').limit(1);
    if (error) { J.chatPause = Date.now() + 10 * 60_000; return; }   // SQL ainda não rodou
    const msg = data?.[0];
    if (!msg) return;
    await loadBehaviorConfig().catch(() => {});
    const ai = behaviorSettings();
    const fail = (e) => sb.from('crm_ai_chat').update({ status: 'error', error: e, updated_at: nowIso() }).eq('id', msg.id);
    if (!ai?.ai_enabled || !ai.ai_model) { await fail('A IA local está desligada (Comportamento → IA local).'); return; }
    if (!(await pingModel(ai))) { await fail('A IA local não respondeu em 10 s. O LM Studio está aberto com o servidor ligado?'); return; }
    await sb.from('crm_ai_chat').update({ status: 'thinking', updated_at: nowIso() }).eq('id', msg.id);
    try { await answer(msg, ai); }
    catch (e) { await fail(e.name === 'TimeoutError' ? 'A IA demorou mais de 4 minutos. Tente uma pergunta mais curta.' : e.message); }
  } finally { J.chatBusy = false; }
}

// ------------------------------------------------------------------ sugestões de melhoria
async function flowScripts() {
  const { data } = await sb.from('crm_flows').select('name,active,graph').eq('org_id', ctx.orgId).eq('active', true).limit(8);
  return (data || []).map((f) => {
    const parts = [];
    for (const n of (f.graph?.nodes || []).filter((x) => x.type !== 'start').slice(0, 12)) {
      if (n.type === 'send_text') parts.push(`texto: ${clip((n.variants || [])[0], 140)}`);
      else if (n.type === 'menu') parts.push(`menu: ${clip(n.text, 100)} [${(n.options || []).map((o) => o.label).join(' / ')}]`);
      else parts.push(n.type);
    }
    return `${f.name}: ${parts.join(' → ')}`;
  }).join('\n');
}

async function correctionsSummary() {
  const since = new Date(Date.now() - 60 * 24 * H).toISOString();
  const [dec, fix, les] = await Promise.all([
    sb.from('crm_olheiro_decisions').select('action_label,corrected_label,correction_note').eq('org_id', ctx.orgId).not('corrected_at', 'is', null)
      .gte('created_at', since).order('created_at', { ascending: false }).limit(15),
    sb.from('crm_ai_corrections').select('area,ai_value,correct_value,note').eq('org_id', ctx.orgId).gte('created_at', since).order('created_at', { ascending: false }).limit(10),
    sb.from('crm_ai_lessons').select('area,text').eq('org_id', ctx.orgId).eq('active', true).limit(30),
  ]);
  const out = [];
  if (dec.data?.length) out.push('Correções do dono no Olheiro (escolheu → certo):\n' + dec.data.map((d) => `- ${d.action_label} → ${d.corrected_label}${d.correction_note ? ` (${clip(d.correction_note, 100)})` : ''}`).join('\n'));
  if (fix.data?.length) out.push('Correções no termômetro/relatório:\n' + fix.data.map((c) => `- ${c.area}: ${c.ai_value || ''} → ${c.correct_value || ''} ${clip(c.note, 100)}`).join('\n'));
  if (les.data?.length) out.push('Lições que já existem (não repita):\n' + les.data.map((l) => `- ${l.area}: ${clip(l.text, 120)}`).join('\n'));
  return out.join('\n\n');
}

const PROPOSAL_SYSTEM = `Você é a IA local que ajuda o dono a melhorar a operação de vendas pelo WhatsApp. Olhe os dados e proponha até 4 melhorias CONCRETAS, cada uma apoiada em números do resumo.
Tipos: "licao" (uma regra curta para a IA local seguir; diga a area: olheiro, termometro ou relatorio), "funil" (um fluxo novo ou mudança num fluxo: escreva o roteiro em mensagens numeradas), "audio" (um áudio novo: escreva o roteiro falado, curto e natural, para o dono gravar), "ajuste" (mudança de configuração ou de rotina, como limite de envios por número).
Nunca proponha enviar mensagens sozinho para leads. Não repita lições que já existem. Se os dados forem poucos, proponha menos.
Responda SOMENTE com JSON {"sugestoes":[{"tipo":"licao|funil|audio|ajuste","area":"olheiro|termometro|relatorio","titulo":"...","texto":"...","motivo":"..."}]}`;

export async function generateProposals() {
  await loadBehaviorConfig().catch(() => {});
  const ai = behaviorSettings();
  if (!ai?.ai_enabled || !ai.ai_model) throw new Error('a IA local está desligada');
  if (!(await pingModel(ai))) throw new Error('a IA local não respondeu (o LM Studio está aberto?)');
  const cfg = await assistantSettings();
  const user = [`RESUMO DA CONTA\n${await snapshot()}`, await correctionsSummary(), `FLUXOS ATIVOS (roteiro resumido)\n${await flowScripts() || 'nenhum'}`].filter(Boolean).join('\n\n');
  const raw = await askModel(ai, PROPOSAL_SYSTEM, user, { timeoutMs: 300_000 });
  const list = parseJson(raw)?.sugestoes;
  const made = [];
  for (const p of Array.isArray(list) ? list.slice(0, 4) : []) { const r = await addProposal(p, cfg.auto_approve_lessons); if (r) made.push(r); }
  await sb.from('crm_ai_assistant_settings').upsert({ org_id: ctx.orgId, last_proposals_at: nowIso(), updated_at: nowIso() }, { onConflict: 'org_id' });
  if (made.length) {
    const pending = made.filter((m) => m.status === 'pending');
    const text = `Pensei em ${made.length} ${made.length === 1 ? 'melhoria' : 'melhorias'}:\n${made.map((m) => `— ${m.title}${m.status === 'approved' ? ' (lição aplicada)' : ''}`).join('\n')}`
      + (pending.length ? '\n\nVeja e aprove na aba Sugestões.' : '');
    await sb.from('crm_ai_chat').insert({ org_id: ctx.orgId, role: 'assistant', text, model: ai.ai_model });
    if (pending.length) await notifyMembers(`A IA local tem ${pending.length} ${pending.length === 1 ? 'sugestão' : 'sugestões'} de melhoria para você ver.`, '/ia');
  }
  return made.length;
}

/** Uma vez por dia (se ligado): procura melhorias. */
export async function processProposals() {
  const J = ctx.org.jobs;
  if (J.propBusy || (J.propPause && Date.now() < J.propPause)) return;
  const { data: cfg, error } = await sb.from('crm_ai_assistant_settings').select('*').eq('org_id', ctx.orgId).maybeSingle();
  if (error) { J.propPause = Date.now() + 60 * 60_000; return; }
  if (cfg && !cfg.proposals_enabled) return;
  const last = cfg?.last_proposals_at ? Date.parse(cfg.last_proposals_at) : 0;
  if (Date.now() - last < 22 * H) return;
  const ai = behaviorSettings();
  if (!ai?.ai_enabled || !ai.ai_model) return;
  J.propBusy = true;
  try { const n = await generateProposals(); log.info(`IA local: ${n} sugestão(ões) de melhoria.`); }
  catch (e) { log.warn('Sugestões da IA:', e.message); J.propPause = Date.now() + 2 * H; }
  finally { J.propBusy = false; }
}
