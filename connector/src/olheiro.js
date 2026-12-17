// OLHEIRO: a IA local do seu PC observa as conversas por fora e escolhe a PRÓXIMA AÇÃO.
// Só roda no conector do PC (CONNECTOR_KIND=pc), só nas contas com o Olheiro ligado.
// Nasce em modo SUGESTÃO: aparece no chat e você aplica ou ignora. O automático é por etapa e você liga.
// Nunca escreve para o lead: as ações são iniciar um fluxo seu, mudar etapa, marcar comportamento, encerrar ou te avisar.
import { sb, ctx, notifyMembers, getFlow } from './db.js';
import { log } from './log.js';
import { nowIso } from './util.js';
import { behaviorReady, behaviorSettings, stages, behaviors, getTracking, setStage, mark } from './behavior.js';
import { askModel, pingModel, parseJson } from './ai.js';
import { startRun } from './flows.js';
import { lessonsFor, lessonsBlock } from './ailearn.js';
import { transcribe } from './transcribe.js';

export const DEFAULT_PROMPT = `Você é um assistente que analisa conversas de atendimento no WhatsApp e escolhe a PRÓXIMA AÇÃO do atendimento. Você não conversa com o cliente. Etapa atual: {etapa}. Ações possíveis:
{acoes}
Comportamentos já marcados: {comportamentos}.
Sobre este lead: {contexto}
O que o histórico da conta mostra:
{memoria}
{licoes}
{exemplos}
Conversa (mais antiga → mais recente):
{conversa}
Regras: escolha só entre as ações listadas; se a última mensagem do cliente for vazia de sentido (emoji solto, figurinha, risada), escolha 'encerrar'; se houver dúvida, objeção ou pedido fora do previsto, escolha 'me avisar'; não invente. Se o histórico, os comportamentos ou o termômetro indicarem risco (ex.: só quer de graça, costuma bloquear), escreva isso em "alerta". Responda SÓ com JSON: {"acao": "<id>", "confianca": <0 a 1>, "motivo": "<até 12 palavras>", "alerta": "<até 8 palavras ou vazio>"}`;

const KIND_TEXT = { start_flow: 'iniciar fluxo', move_stage: 'mover para a etapa', mark_behavior: 'marcar comportamento', close: 'encerrar e deixar sem resposta', notify: 'me avisar (passar para o dono)' };
const WINDOW_MS = 30 * 60_000;           // só olha mensagens dos últimos 30 min (não analisa o passado ao ligar)

// ------------------------------------------------------------------ configuração (cache por conta)
async function config(fresh = false) {
  const J = ctx.org.jobs;
  if (!fresh && J.olheiro && Date.now() - J.olheiro.at < 30_000) return J.olheiro;
  const [s, st, ac, mem] = await Promise.all([
    sb.from('crm_olheiro_settings').select('*').eq('org_id', ctx.orgId).maybeSingle(),
    sb.from('crm_olheiro_stages').select('*').eq('org_id', ctx.orgId),
    sb.from('crm_olheiro_actions').select('*').eq('org_id', ctx.orgId).eq('active', true).order('position'),
    sb.from('crm_olheiro_memory').select('text,computed_at').eq('org_id', ctx.orgId).maybeSingle(),
  ]);
  if (s.error) throw new Error(`Olheiro: ${s.error.message}`);
  J.olheiro = {
    at: Date.now(), settings: s.data, actions: ac.data || [], memory: mem.data || null,
    modes: new Map((st.data || []).map((r) => [r.stage_id, r])),
  };
  return J.olheiro;
}

// ------------------------------------------------------------------ contexto do lead
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

async function conversationText(conversationId, n, audioOn) {
  const { data } = await sb.from('crm_messages').select('id,sender,body,media_type,media_path,created_at')
    .eq('conversation_id', conversationId).eq('internal', false).order('created_at', { ascending: false }).limit(n);
  const list = (data || []).reverse();
  let lastLeadAudioMissing = false;
  const lines = [];
  for (const m of list) {
    const who = m.sender === 'contact' ? 'Cliente' : 'Atendimento';
    let text = clip(m.body, 400);
    if (m.media_type === 'audio') {
      const t = audioOn && m.sender === 'contact' ? await transcribe(m) : null;
      text = t ? `[áudio] ${clip(t, 400)}` : '[áudio não transcrito]';
      if (m.sender === 'contact') lastLeadAudioMissing = !t;
    } else {
      if (m.media_type) text = `[${m.media_type}]${text ? ` ${text}` : ''}`;
      if (m.sender === 'contact') lastLeadAudioMissing = false;
    }
    lines.push(`${who}: ${text || '[vazio]'}`);
  }
  const leadLines = lines.filter((l) => l.startsWith('Cliente:')).slice(-3).map((l) => l.slice(9));
  return { text: lines.join('\n'), last: list[list.length - 1], lastLeadAudioMissing, excerpt: clip(leadLines.join(' | '), 400) };
}

async function leadContext(contactId) {
  const [beh, run, score] = await Promise.all([
    sb.from('crm_lead_behaviors').select('behavior_id,status').eq('contact_id', contactId).in('status', ['confirmed', 'suggested']),
    sb.from('crm_flow_runs').select('flow_id,status,started_at').eq('contact_id', contactId).order('started_at', { ascending: false }).limit(1).maybeSingle(),
    sb.from('crm_lead_scores').select('score,temp,reason,corrected_temp').eq('contact_id', contactId).maybeSingle(),
  ]);
  const byId = new Map(behaviors().map((b) => [b.id, b]));
  const marked = (beh.data || []).map((r) => `${byId.get(r.behavior_id)?.label || '?'}${r.status === 'suggested' ? ' (sugerido)' : ''}`);
  const facts = [];
  if (run.data) {
    const f = await getFlow(run.data.flow_id);
    const h = Math.round((Date.now() - new Date(run.data.started_at).getTime()) / 3_600_000);
    facts.push(`último fluxo: "${f?.name || '?'}" (${run.data.status}, há ${h} h)`);
  } else facts.push('nenhum fluxo rodou ainda');
  if (score.data) {
    const temp = score.data.corrected_temp || score.data.temp;
    facts.push(`termômetro: ${temp}${score.data.corrected_temp ? ' (corrigido pelo dono)' : ` (${score.data.score}/100: ${clip(score.data.reason, 160)})`}`);
  }
  return { marked: marked.length ? marked.join(', ') : 'nenhum', facts: facts.join('; ') };
}

async function examples(stageId) {
  let q = sb.from('crm_olheiro_decisions').select('excerpt,action_label,corrected_label,correction_note')
    .eq('org_id', ctx.orgId).not('corrected_action_id', 'is', null).order('corrected_at', { ascending: false }).limit(8);
  q = stageId ? q.eq('stage_id', stageId) : q.is('stage_id', null);
  const { data } = await q;
  if (!data?.length) return '';
  return 'Correções anteriores do dono nesta etapa (siga o mesmo critério):\n' + data.map((d) =>
    `- Cliente: "${clip(d.excerpt, 200)}" → certo: ${d.corrected_label} (a IA tinha escolhido ${d.action_label || '?'})${d.correction_note ? `; porque: ${clip(d.correction_note, 160)}` : ''}`).join('\n');
}

function actionLine(a, i) {
  let what = KIND_TEXT[a.kind];
  if (a.kind === 'start_flow') what += ` "${ctx.flows.get(a.flow_id)?.name || 'fluxo'}"`;
  if (a.kind === 'move_stage') what += ` "${stages().find((s) => s.id === a.target_stage_id)?.name || '?'}"`;
  if (a.kind === 'mark_behavior') what += ` "${behaviors().find((b) => b.id === a.behavior_id)?.label || '?'}"`;
  return `a${i + 1}) ${a.label} [${what}] — quando escolher: ${a.when_text || '(sem descrição)'}`;
}

function fill(template, vars) {
  let out = template || DEFAULT_PROMPT;
  for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(v);
  // prompt editado sem algum bloco: acrescenta no fim para a IA não perder a memória e as correções
  for (const k of ['contexto', 'memoria', 'licoes', 'exemplos']) {
    if (!(template || DEFAULT_PROMPT).includes(`{${k}}`) && vars[k]) out += `\n${vars[k]}`;
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

// ------------------------------------------------------------------ executar uma ação
export async function executeAction(action, { contactId, conversationId }) {
  if (action.kind === 'start_flow') {
    if (!action.flow_id) throw new Error('ação sem fluxo');
    const run = await startRun({ flowId: action.flow_id, contactId, conversationId, origin: 'olheiro' });
    if (!run) throw new Error('fluxo não iniciado (lead no LIXO ou bloqueado)');
  } else if (action.kind === 'move_stage') {
    const s = stages().find((x) => x.id === action.target_stage_id);
    if (!s) throw new Error('etapa não existe mais');
    await setStage(contactId, s, { auto: false, why: 'Olheiro' });
  } else if (action.kind === 'mark_behavior') {
    const b = behaviors().find((x) => x.id === action.behavior_id);
    if (!b) throw new Error('comportamento não existe mais');
    await mark(contactId, b, { source: 'ai', status: 'confirmed', conversationId, evidence: { olheiro: true } });
  }
  // close: não faz nada (deixa sem resposta); notify: o aviso é enviado por quem chamou
}

// ------------------------------------------------------------------ analisar um lead
async function analyze(conv, cfg, ai) {
  const S = cfg.settings;
  const contactId = conv.contact_id;
  const { data: contact } = await sb.from('crm_contacts').select('id,name,trash,is_test').eq('id', contactId).maybeSingle();
  if (!contact || contact.trash) return 'lixo';
  const { count: running } = await sb.from('crm_flow_runs').select('id', { count: 'exact', head: true })
    .eq('contact_id', contactId).in('status', ['running', 'waiting']);
  if (running) return 'fluxo rodando';
  const t = await getTracking(contactId);
  if (t?.manual_reply_at && Date.now() - new Date(t.manual_reply_at).getTime() < S.manual_pause_min * 60_000) return 'você respondeu há pouco';

  const stage = stages().find((s) => s.id === t?.stage_id) || null;
  const actions = cfg.actions.filter((a) => !a.stage_id || a.stage_id === stage?.id);
  if (!actions.length) return 'sem ações nesta etapa';

  const c = await conversationText(conv.id, S.history_count || 15, S.audio_enabled !== false);
  if (!c.last || c.last.sender !== 'contact') return 'última mensagem não é do lead';
  const base = {
    org_id: ctx.orgId, contact_id: contactId, conversation_id: conv.id, stage_id: stage?.id ?? null,
    last_msg_at: c.last.created_at, excerpt: c.excerpt, model: ai.ai_model,
  };
  await sb.from('crm_olheiro_decisions').update({ status: 'expired', updated_at: nowIso() }).eq('contact_id', contactId).eq('status', 'suggested');

  // áudio que não deu para transcrever: não adivinha, só sugere te avisar
  if (c.lastLeadAudioMissing) {
    const n = actions.find((a) => a.kind === 'notify');
    if (!n) return 'áudio não transcrito';
    await sb.from('crm_olheiro_decisions').insert({ ...base, action_id: n.id, action_kind: n.kind, action_label: n.label, confidence: null, reason: 'Áudio que não consegui transcrever', status: 'suggested' });
    return 'áudio não transcrito → sugeriu te avisar';
  }

  const lead = await leadContext(contactId);
  const prompt = fill(S.prompt, {
    etapa: stage?.name || 'sem etapa',
    acoes: actions.map(actionLine).join('\n'),
    comportamentos: lead.marked,
    contexto: lead.facts,
    memoria: cfg.memory?.text || '(ainda sem histórico suficiente)',
    licoes: lessonsBlock(await lessonsFor('olheiro', stage?.id)),
    exemplos: await examples(stage?.id),
    conversa: c.text,
  });
  const t0 = Date.now();
  const raw = await askModel(ai, 'Responda SOMENTE com JSON válido, sem texto fora dele.', prompt, { timeoutMs: (S.analyze_timeout_s || 60) * 1000 });
  const out = parseJson(raw);
  const pick = String(out?.acao ?? '').trim().toLowerCase();
  const idx = /^a?(\d+)$/.exec(pick) ? Number(/(\d+)/.exec(pick)[1]) - 1 : actions.findIndex((a) => a.label.toLowerCase() === pick || a.id === pick);
  const action = actions[idx];
  if (!action) throw new Error(`a IA respondeu fora do formato (${clip(raw, 80)})`);
  let conf = Number(out?.confianca);
  if (conf > 1 && conf <= 100) conf /= 100;
  conf = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0;
  const row = {
    ...base, action_id: action.id, action_kind: action.kind, action_label: action.label, confidence: conf,
    reason: clip(out?.motivo, 200), alert: clip(out?.alerta, 120) || null, ms: Date.now() - t0,
  };

  // automático só se a etapa estiver em automático e a confiança passar do limite, respeitando as travas
  const mode = stage ? cfg.modes.get(stage.id) : null;
  let auto = mode?.mode === 'auto' && conf >= Number(mode.min_confidence ?? 0.8);
  let note = null;
  if (auto) {
    const { count: today } = await sb.from('crm_olheiro_decisions').select('id', { count: 'exact', head: true })
      .eq('contact_id', contactId).eq('status', 'auto').gt('created_at', new Date(Date.now() - 86_400_000).toISOString());
    if ((today || 0) >= (S.max_auto_per_day ?? 3)) { auto = false; note = `Automático não aplicado: já foram ${today} ações automáticas hoje`; }
  }
  if (action.kind === 'start_flow') {
    const since = new Date(Date.now() - (S.flow_repeat_hours ?? 12) * 3_600_000).toISOString();
    const { count: rep } = await sb.from('crm_flow_runs').select('id', { count: 'exact', head: true })
      .eq('contact_id', contactId).eq('flow_id', action.flow_id).gt('started_at', since);
    if (rep) { if (auto) note = `Automático não aplicado: esse fluxo já rodou neste lead há menos de ${S.flow_repeat_hours ?? 12} h`; auto = false; if (!note) note = `Esse fluxo já rodou neste lead há menos de ${S.flow_repeat_hours ?? 12} h`; }
  }

  if (auto) {
    try {
      await executeAction(action, { contactId, conversationId: conv.id });
      await sb.from('crm_olheiro_decisions').insert({ ...row, status: 'auto', applied_at: nowIso() });
    } catch (e) {
      await sb.from('crm_olheiro_decisions').insert({ ...row, status: 'error', error: clip(e.message, 200) });
    }
  } else {
    await sb.from('crm_olheiro_decisions').insert({ ...row, status: 'suggested', error: note });
  }
  if (action.kind === 'notify') {
    await notifyMembers(`Olheiro: ${contact.name || 'um lead'} precisa de você — ${row.reason || 'veja a conversa'}`, `/atendimento?conversa=${conv.id}`);
  }
  return `${auto ? 'aplicou' : 'sugeriu'} "${action.label}" (${Math.round(conf * 100)}%)`;
}

// ------------------------------------------------------------------ rodada periódica
export async function processOlheiro() {
  const J = ctx.org.jobs;
  if (J.olheiroBusy || (J.olheiroPause && Date.now() < J.olheiroPause)) return;
  const ai = behaviorSettings();
  if (!behaviorReady() || !ai?.ai_enabled || !ai.ai_model) return;
  J.olheiroBusy = true;
  try {
    const cfg = await config();
    if (!cfg.settings?.enabled) return;
    const wait = (cfg.settings.wait_seconds ?? 30) * 1000;
    const now = Date.now();
    const { data: convs } = await sb.from('crm_conversations').select('id,contact_id,last_contact_message_at')
      .eq('org_id', ctx.orgId).gt('last_contact_message_at', new Date(now - WINDOW_MS).toISOString())
      .lt('last_contact_message_at', new Date(now - wait).toISOString()).order('last_contact_message_at').limit(20);
    J.olheiroSeen ||= new Map();
    for (const conv of convs || []) {
      if (!conv.contact_id) continue;
      const at = new Date(conv.last_contact_message_at).getTime();
      if ((J.olheiroSeen.get(conv.contact_id) || 0) >= at) continue;
      const { data: done } = await sb.from('crm_olheiro_decisions').select('id').eq('contact_id', conv.contact_id)
        .gte('last_msg_at', conv.last_contact_message_at).limit(1);
      if (done?.length) { J.olheiroSeen.set(conv.contact_id, at); continue; }
      if (!(await pingModel(ai))) {
        log.warn('Olheiro: IA local não respondeu em 10 s (LM Studio fechado?). Tento de novo depois.');
        J.olheiroPause = Date.now() + 60_000;
        return;
      }
      try {
        const r = await analyze(conv, cfg, ai);
        log.info(`Olheiro ${conv.contact_id.slice(0, 8)}: ${r}`);
      } catch (e) {
        log.warn('Olheiro:', e.message);
      }
      J.olheiroSeen.set(conv.contact_id, at);
    }
  } finally { J.olheiroBusy = false; }
}

// ------------------------------------------------------------------ memória: o que o histórico mostra
async function all(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}

export async function computeMemory() {
  if (!behaviorReady()) return null;
  const [contacts, marks, sales] = await Promise.all([
    all(() => sb.from('crm_contacts').select('id,trash,is_test').eq('org_id', ctx.orgId)),
    all(() => sb.from('crm_lead_behaviors').select('contact_id,behavior_id').eq('org_id', ctx.orgId).eq('status', 'confirmed')),
    all(() => sb.from('crm_sales').select('contact_id').eq('org_id', ctx.orgId)),
  ]);
  const real = new Map(contacts.filter((c) => !c.is_test).map((c) => [c.id, c]));
  const bought = new Set(sales.map((s) => s.contact_id).filter((id) => real.has(id)));
  const blockIds = new Set(behaviors().filter((b) => ['blocked', 'pix_blocked'].includes(b.auto_rule) || /bloque/i.test(b.key)).map((b) => b.id));
  const blocked = new Set(marks.filter((m) => blockIds.has(m.behavior_id)).map((m) => m.contact_id));
  const byBehavior = new Map();
  for (const m of marks) {
    if (!real.has(m.contact_id)) continue;
    if (!byBehavior.has(m.behavior_id)) byBehavior.set(m.behavior_id, new Set());
    byBehavior.get(m.behavior_id).add(m.contact_id);
  }
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const stats = [];
  for (const b of behaviors()) {
    const ids = [...(byBehavior.get(b.id) || [])];
    if (ids.length < 3) continue;
    const n = ids.length;
    const buy = ids.filter((id) => bought.has(id)).length;
    const blk = ids.filter((id) => !bought.has(id) && !blockIds.has(b.id) && blocked.has(id)).length;
    const trash = ids.filter((id) => !bought.has(id) && !blocked.has(id) && real.get(id)?.trash).length;
    stats.push({ behavior: b.label, leads: n, bought: buy, blocked: blk, trash });
  }
  stats.sort((a, b) => b.leads - a.leads);
  const total = real.size;
  const lines = [`- Média geral: ${total} leads, ${bought.size} compraram (${pct(bought.size, total)}%).`];
  for (const s of stats) {
    lines.push(`- ${s.behavior}: ${s.leads} leads → ${s.bought} compraram (${pct(s.bought, s.leads)}%)`
      + (s.blocked ? `, ${s.blocked} bloquearam depois` : '') + (s.trash ? `, ${s.trash} foram para o LIXO` : '') + '.');
  }
  const { data: week } = await sb.from('crm_weekly_reports').select('data').eq('org_id', ctx.orgId).order('week_start', { ascending: false }).limit(1).maybeSingle();
  if (week?.data?.ai_text) lines.push(`- Último relatório semanal: ${clip(week.data.ai_text, 600)}`);
  const text = lines.join('\n');
  const { error } = await sb.from('crm_olheiro_memory').upsert({ org_id: ctx.orgId, stats, text, computed_at: nowIso() }, { onConflict: 'org_id' });
  if (error) throw new Error(`memória: ${error.message}`);
  if (ctx.org.jobs.olheiro) ctx.org.jobs.olheiro.at = 0;
  return { stats, text };
}

/** Recalcula a memória uma vez por dia (só com o Olheiro ligado). */
export async function processMemory() {
  const J = ctx.org.jobs;
  if (J.memBusy) return;
  const cfg = await config();
  if (!cfg.settings?.enabled) return;
  const last = cfg.memory?.computed_at ? new Date(cfg.memory.computed_at).getTime() : 0;
  if (Date.now() - last < 20 * 3_600_000) return;
  J.memBusy = true;
  try { const m = await computeMemory(); if (m) log.info(`Olheiro: memória recalculada (${m.stats.length} comportamentos).`); }
  finally { J.memBusy = false; }
}
