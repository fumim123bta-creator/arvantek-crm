// MOTOR DE FLUXOS: le crm_flows.graph (blocos + conexoes do editor em canvas) e executa cada lead
// de forma independente (crm_flow_runs). O LIXO e conferido antes de CADA passo e antes de cada envio.
import { sb, ctx, must, getFlow, isContactBlocked, notifyMembers } from './db.js';
import { log } from './log.js';
import { isConnected, jidForContact, showPresence, sendRaw, withChatLock, LimitError } from './wa.js';
import { buildContent, recordAgentMessage } from './send.js';
import { pickDelayMs, unitMs, renderVars, norm, sleep, nowIso } from './util.js';
import { onFlowStart } from './behavior.js';
import { inSession } from './scope.js';
import { sessionForConversation, primarySessionOf } from './registry.js';
import { cloudConfig, askCloud, parseJson } from './aicloud.js';

export const ACTIVE = ['running', 'waiting', 'paused'];
const busy = new Set();                // runs sendo executados agora (1 worker por lead)
const pendingReplies = new Map();      // respostas que chegaram enquanto o run estava ocupado

const SEND_KIND = {
  send_text: 'text', send_audio: 'audio', send_image: 'image', send_video: 'video',
  send_document: 'document', send_sticker: 'sticker', menu: 'text',
};

// ------------------------------------------------------------------ helpers
const graphOf = (flow) => ((flow?.version ?? 1) >= 3 && flow?.graph?.nodes ? flow.graph : null);

function edgeTarget(graph, source, handle = 'next') {
  const e = graph.edges.find((x) => x.source === source && x.sourceHandle === handle)
    ?? (handle === 'next' ? graph.edges.find((x) => x.source === source && !x.sourceHandle) : null);
  return e?.target && graph.nodes.some((n) => n.id === e.target) ? e.target : null;
}

/** Mesma regra do CRM (Dw): qual presenca mostrar antes do envio. */
function presenceFor(node) {
  if (!SEND_KIND[node.type]) return 'none';
  if (node.presence) return node.presence;
  if (node.type === 'send_text') return node.typing === false ? 'none' : 'composing';
  if (node.type === 'send_audio') return node.recording === false ? 'none' : 'recording';
  if (node.type === 'menu') return 'composing';
  return 'none';
}

async function freshRun(id) {
  const { data } = await sb.from('crm_flow_runs').select('*').eq('id', id).maybeSingle();
  return data;
}

async function updateRun(id, patch) {
  const { error } = await sb.from('crm_flow_runs').update({ ...patch, updated_at: nowIso() }).eq('id', id);
  if (error) log.warn('Atualizar execucao:', error.message);
}

async function event(run, nodeId, kind, handle = null) {
  const { error } = await sb.from('crm_flow_events').insert({ org_id: ctx.orgId, flow_id: run.flow_id, run_id: run.id, node_id: nodeId, kind, handle });
  if (error) log.warn('Evento do fluxo:', error.message);
}

async function finish(run, status, note = null, nodeId = undefined) {
  await updateRun(run.id, { status, note, ended_at: nowIso(), wait_until: null, ...(nodeId ? { node_id: nodeId } : {}) });
}

async function loadContact(id) {
  return must(await sb.from('crm_contacts').select('*').eq('id', id).single(), 'contato');
}

async function conversationFor(run) {
  if (run.conversation_id) {
    const { data } = await sb.from('crm_conversations').select('*').eq('id', run.conversation_id).maybeSingle();
    if (data) return data;
  }
  const { data } = await sb.from('crm_conversations').select('*').eq('contact_id', run.contact_id).eq('instance_id', ctx.instanceId).order('last_message_at', { ascending: false }).limit(1).maybeSingle();
  if (data) {
    await updateRun(run.id, { conversation_id: data.id });
    return data;
  }
  const conv = must(await sb.from('crm_conversations').insert({ org_id: ctx.orgId, instance_id: ctx.instanceId, contact_id: run.contact_id, status: 'open' }).select('*').single(), 'criar conversa');
  await updateRun(run.id, { conversation_id: conv.id });
  return conv;
}

const stillRunning = (runId) => async () => {
  const r = await freshRun(runId);
  return !r || r.status !== 'running';
};

/** Espera em pedacos, parando se o run for pausado/cancelado. Retorna true se foi interrompido. */
async function waitAbortable(ms, shouldStop) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await sleep(Math.min(5000, end - Date.now()));
    if (await shouldStop()) return true;
  }
  return false;
}

// --------------------------------------------------------------- iniciar run
/** Igual ao CRM: cancela fluxos ativos do contato ("Substituido por outro fluxo") e cria o novo. */
export async function startRun({ flowId, contactId, conversationId = null, origin = 'manual', cancelOthers = true }) {
  if (await isContactBlocked(contactId)) {
    log.info(`Fluxo NAO iniciado: contato ${contactId} esta no Lixo/lista negra.`);
    return null;
  }
  if (cancelOthers) {
    await sb.from('crm_flow_runs').update({ status: 'canceled', note: 'Substituído por outro fluxo', ended_at: nowIso(), updated_at: nowIso() })
      .eq('contact_id', contactId).in('status', ACTIVE);
  }
  const row = { org_id: ctx.orgId, flow_id: flowId, contact_id: contactId, conversation_id: conversationId, origin, started_by: null };
  let res = await sb.from('crm_flow_runs').insert(row).select('*').single();
  if (res.error && /check|constraint|violat/i.test(res.error.message) && origin !== 'manual') {
    // se o banco so aceitar algumas origens, registra como manual (o fluxo roda igual)
    res = await sb.from('crm_flow_runs').insert({ ...row, origin: 'manual', note: `Gatilho: ${origin}` }).select('*').single();
  }
  const run = must(res, 'iniciar fluxo');
  log.info(`Fluxo iniciado (${origin}) run ${run.id.slice(0, 8)} para contato ${contactId.slice(0, 8)}`);
  void processRun(run.id);
  return run;
}

export async function activeRunsForContact(contactId) {
  const { data } = await sb.from('crm_flow_runs').select('*').eq('contact_id', contactId).in('status', ACTIVE).order('started_at', { ascending: false });
  return data || [];
}

/** Resposta manual sua (CRM ou celular) pausa o fluxo daquele lead. */
export async function pauseRunsForContact(contactId, note = 'Pausado: você respondeu manualmente') {
  // o Olheiro não age logo depois de uma resposta sua
  await sb.from('crm_lead_tracking').upsert({ contact_id: contactId, org_id: ctx.orgId, manual_reply_at: nowIso(), updated_at: nowIso() }, { onConflict: 'contact_id' })
    .then(({ error }) => error && log.warn('Olheiro (resposta manual):', error.message));
  const { data } = await sb.from('crm_flow_runs').update({ status: 'paused', note, updated_at: nowIso() })
    .eq('contact_id', contactId).in('status', ['running', 'waiting']).select('id');
  if (data?.length) log.info(`Fluxo pausado para o contato ${contactId.slice(0, 8)} (${note}).`);
}

// --------------------------------------------------------------- execucao
/** Roda o fluxo no número certo (o da conversa); se o número dela estiver em outro conector, não faz nada. */
export async function processRun(runId) {
  if (busy.has(runId)) return;
  const { data: r } = await sb.from('crm_flow_runs').select('id,org_id,conversation_id').eq('id', runId).maybeSingle();
  if (!r) return;
  const sess = r.conversation_id ? await sessionForConversation(r.conversation_id, r.org_id) : primarySessionOf(r.org_id);
  if (!sess) return;
  return inSession(sess, () => processRunHere(runId));
}

async function processRunHere(runId) {
  if (busy.has(runId) || !isConnected()) return;
  busy.add(runId);
  try {
    for (let guard = 0; guard < 300; guard++) {
      const run = await freshRun(runId);
      if (!run || run.status !== 'running') break;
      if (run.wait_until && new Date(run.wait_until).getTime() > Date.now()) break;

      // LIXO antes de CADA passo
      if (await isContactBlocked(run.contact_id)) {
        await finish(run, 'canceled', 'Número no Lixo (lista negra)');
        log.info(`Run ${runId.slice(0, 8)} cancelado: contato no Lixo.`);
        break;
      }

      const flow = await getFlow(run.flow_id);
      const graph = graphOf(flow);
      if (!graph) { await finish(run, 'error', 'Fluxo não encontrado ou em formato antigo (abra e salve no editor)'); break; }
      const speed = Math.max(0.01, Number(run.speed) || 1);

      if (!run.node_id) {
        await onFlowStart(run).catch((e) => log.warn('comportamento:', e.message));
        const first = edgeTarget(graph, 'start');
        if (!first) { await finish(run, 'done', 'Fluxo vazio'); break; }
        const d = flow.initial_delay ? pickDelayMs(flow.initial_delay) / speed : 0;
        await updateRun(run.id, { node_id: first, step_index: 0, step_state: null, wait_until: d > 0 ? new Date(Date.now() + d).toISOString() : null });
        continue;
      }

      const node = graph.nodes.find((n) => n.id === run.node_id);
      if (!node) { await finish(run, 'done', null); break; }
      const stop = await execNode(run, flow, graph, node, speed);
      if (stop) break;
    }
  } catch (e) {
    if (e instanceof LimitError) {
      await updateRun(runId, { wait_until: new Date(Date.now() + 30 * 60_000).toISOString(), note: 'Limite diário atingido: continua depois' });
      log.warn(`Run ${runId.slice(0, 8)} adiado: limite diario.`);
    } else {
      log.error(`Run ${runId.slice(0, 8)} com erro:`, e);
      await updateRun(runId, { status: 'error', note: String(e.message || e).slice(0, 300), ended_at: nowIso() });
    }
  } finally {
    busy.delete(runId);
    const pend = pendingReplies.get(runId);
    if (pend) {
      pendingReplies.delete(runId);
      const r = await freshRun(runId);
      if (r?.status === 'waiting') void handleReply(r, pend);
    }
  }
}

/** Executa um bloco. Retorna true se o worker deve parar (esperando, pausado, fim...). */
async function execNode(run, flow, graph, node, speed) {
  const state = run.step_state || {};
  if (state.entered !== node.id) {
    await event(run, node.id, 'enter');
    run.step_index = (run.step_index || 0) + (node.type === 'start' ? 0 : 1);
    run.step_state = { entered: node.id };
    await updateRun(run.id, { step_index: run.step_index, step_state: run.step_state });
  }
  const goNext = async (handle = 'next', extra = {}) => {
    const target = edgeTarget(graph, node.id, handle);
    if (!target) { await finish(run, 'done', null, node.id); return true; }
    await updateRun(run.id, { node_id: target, step_state: null, wait_until: null, ...extra });
    return false;
  };

  switch (node.type) {
    case 'start':
      return goNext();

    case 'send_text': case 'send_audio': case 'send_image': case 'send_video':
    case 'send_document': case 'send_sticker': {
      const sent = await sendStep(run, node, speed);
      if (sent === 'deferred' || sent === 'stopped') return true;
      return goNext();
    }

    case 'menu': {
      if (!state.prompted) {
        const sent = await sendStep(run, node, speed);
        if (sent === 'deferred' || sent === 'stopped') return true;
      }
      return enterWaiting(run, node, speed);
    }

    case 'wait_reply': case 'capture':
      return enterWaiting(run, node, speed);

    case 'wait': {
      const target = edgeTarget(graph, node.id, 'next');
      if (!target) { await finish(run, 'done', null, node.id); return true; }
      const ms = pickDelayMs({ min: node.min, max: node.max, unit: node.unit }) / speed;
      await updateRun(run.id, { node_id: target, step_state: null, wait_until: new Date(Date.now() + ms).toISOString() });
      return false; // o loop sai porque wait_until esta no futuro; o agendador retoma
    }

    case 'keyword': {
      const reply = norm(run.last_reply);
      const hit = (node.keywords || []).filter(Boolean).some((k) => reply.includes(norm(k)));
      await event(run, node.id, 'branch', hit ? 'match' : 'otherwise');
      return goNext(hit ? 'match' : 'otherwise');
    }

    case 'split': {
      const paths = (node.paths || []).filter((p) => Number(p.weight) > 0);
      const total = paths.reduce((s, p) => s + Number(p.weight), 0);
      let r = Math.random() * total, chosen = paths[0];
      for (const p of paths) { r -= Number(p.weight); if (r <= 0) { chosen = p; break; } }
      if (!chosen) return goNext();
      await event(run, node.id, 'branch', `out:${chosen.id}`);
      return goNext(`out:${chosen.id}`);
    }

    case 'add_tag': case 'remove_tag': {
      const tag = String(node.tag || '').trim();
      if (tag) {
        const c = await loadContact(run.contact_id);
        const tags = (c.tags || []).filter((t) => norm(t) !== norm(tag));
        if (node.type === 'add_tag') tags.push(tag);
        await sb.from('crm_contacts').update({ tags }).eq('id', c.id);
      }
      return goNext();
    }

    case 'mark_customer':
      await sb.from('crm_contacts').update({ customer: true }).eq('id', run.contact_id);
      return goNext();

    case 'move_stage':
      await moveStage(run, node);
      return goNext();

    case 'notify': {
      const c = await loadContact(run.contact_id);
      const conv = await conversationFor(run);
      const text = renderVars(node.text || '{nome} precisa de atenção.', c, ctx.orgTz);
      await notifyMembers(text, `/atendimento?conversa=${conv.id}`, conv.assignee_id || null);
      if (node.handoff) {
        const target = edgeTarget(graph, node.id, 'next');
        if (!target) { await finish(run, 'done', 'Passado para humano', node.id); return true; }
        await updateRun(run.id, { status: 'paused', note: 'Passado para humano', node_id: target, step_state: null });
        return true;
      }
      return goNext();
    }

    case 'start_flow': {
      await finish(run, 'done', 'Seguiu para outro fluxo', node.id);
      if (node.flowId) {
        const conv = await conversationFor(run);
        await startRun({ flowId: node.flowId, contactId: run.contact_id, conversationId: conv.id, origin: run.origin === 'test' ? 'test' : 'flow', cancelOthers: false });
      }
      return true;
    }

    case 'goto': {
      if (!node.target || !graph.nodes.some((n) => n.id === node.target)) return goNext();
      await updateRun(run.id, { node_id: node.target, step_state: null, wait_until: null });
      return false;
    }

    case 'ai_reply':
      return aiReplyStep(run, node, speed, goNext);

    case 'ai_route':
      return aiRouteStep(run, node, goNext);

    case 'end':
      await finish(run, 'done', null, node.id);
      return true;

    default:
      log.warn(`Bloco desconhecido "${node.type}" - pulando.`);
      return goNext();
  }
}

/** Envia o conteudo de um bloco com atraso aleatorio + presenca. 'sent' | 'deferred' | 'stopped' */
async function sendStep(run, node, speed) {
  const s = ctx.settings;
  const state = run.step_state || {};
  const kind = SEND_KIND[node.type];
  const presence = presenceFor(node);
  const shouldStop = stillRunning(run.id);

  let presMs = state.presMs;
  if (!state.silentDone) {
    const delayCfg = node.delay || { min: s.default_delay_min, max: s.default_delay_max, unit: s.default_delay_unit };
    const total = pickDelayMs(delayCfg) / speed;
    presMs = node.presenceLast > 0 ? (node.presenceLast * 1000) / speed : delayCfg.unit === 'hours' || total > 90_000 ? 20_000 / speed : total;
    presMs = Math.min(presMs, total);
    const silent = total - presMs;
    if (silent > 60_000) {
      // espera longa: devolve para o agendador (sem segurar o worker)
      await updateRun(run.id, { wait_until: new Date(Date.now() + silent).toISOString(), step_state: { ...state, silentDone: true, presMs } });
      return 'deferred';
    }
    if (silent > 0 && (await waitAbortable(silent, shouldStop))) return 'stopped';
  }

  const contact = await loadContact(run.contact_id);
  const conv = await conversationFor(run);
  const jid = await jidForContact(contact);

  let body = '', caption = '';
  if (node.type === 'send_text') {
    const variants = (node.variants || []).filter((v) => String(v).trim());
    body = renderVars(variants[Math.floor(Math.random() * variants.length)] || '', contact, ctx.orgTz);
    if (!body) return 'sent';
  } else if (node.type === 'menu') {
    const opts = (node.options || []).map((o) => `${o.key} - ${o.label}`).join('\n');
    body = `${renderVars(node.text || '', contact, ctx.orgTz)}${opts ? `\n\n${opts}` : ''}`;
  } else {
    caption = renderVars(node.caption || '', contact, ctx.orgTz);
    body = caption;
  }
  const content = await buildContent(kind, { text: body, media: node.media, caption });

  return withChatLock(conv.id, async () => {
    await showPresence(jid, presence, presMs, shouldStop);
    // confere de novo LIXO e status logo antes de enviar
    if (await shouldStop()) return 'stopped';
    if (await isContactBlocked(run.contact_id)) return 'stopped';
    const waId = await sendRaw(jid, content);
    await recordAgentMessage({
      conversationId: conv.id, contactId: contact.id, body, kind, media: node.media, waId,
      origin: 'flow', presence, typingMs: Math.round(presMs),
    });
    if (node.type === 'menu') await updateRun(run.id, { step_state: { ...(run.step_state || {}), entered: node.id, prompted: true } });
    return 'sent';
  });
}

// ------------------------------------------------------------------ IA (chave de API do dono)
const AI_STYLE = 'Você responde um lead pelo WhatsApp em nome da empresa. Escreva em português do Brasil, curto e natural, como uma pessoa digitando no WhatsApp: sem markdown, sem títulos, no máximo 3 frases curtas. Não invente preços, prazos, links ou promessas que não estejam nas instruções; se não souber, diga que vai confirmar.';

/** Últimas mensagens da conversa, no formato das APIs */
async function chatHistory(run, limit = 30) {
  const conv = await conversationFor(run);
  const { data } = await sb.from('crm_messages').select('sender,body,media_type,created_at').eq('conversation_id', conv.id).eq('internal', false).order('created_at', { ascending: false }).limit(limit);
  return (data || []).reverse().map((m) => ({ role: m.sender === 'contact' ? 'user' : 'assistant', text: m.body || `[${m.media_type || 'mídia'}]` }));
}

function leadFacts(c) {
  const vars = Object.entries(c.flow_vars || {}).filter(([, v]) => v != null && String(v).trim()).map(([k, v]) => `${k}: ${String(v).slice(0, 120)}`);
  return [`Nome do lead: ${c.name || 'não informado'}`, ...vars].join('\n');
}

async function aiError(run, node, e, goNext) {
  const msg = e.name === 'TimeoutError' ? 'a IA demorou demais' : String(e.message || e);
  log.warn(`Run ${run.id.slice(0, 8)} IA: ${msg}`);
  const c = await loadContact(run.contact_id).catch(() => null);
  const conv = await conversationFor(run).catch(() => null);
  await notifyMembers(`A IA do fluxo não conseguiu ${node.type === 'ai_reply' ? 'responder' : 'decidir o caminho de'} ${c?.name || 'um lead'}: ${msg}`.slice(0, 300), conv ? `/atendimento?conversa=${conv.id}` : null).catch(() => {});
  const handle = node.type === 'ai_reply' ? 'error' : 'other';
  await event(run, node.id, 'branch', handle);
  return goNext(handle, { note: `IA: ${msg}`.slice(0, 300) });
}

/** "IA responde": gera a resposta, envia com atraso + digitando; em modo conversa espera o lead e repete. */
async function aiReplyStep(run, node, speed, goNext) {
  const state = run.step_state || {};
  const turns = state.turns || 0;
  let text = state.aiText;
  let done = state.aiDone;
  if (text == null) {
    try {
      const cfg = await cloudConfig();
      const contact = await loadContact(run.contact_id);
      const history = await chatHistory(run);
      const lastTurn = node.mode === 'chat' && turns + 1 >= Number(node.maxTurns || 6);
      const system = [
        renderVars(node.instructions || '', contact, ctx.orgTz),
        '', AI_STYLE, '', leadFacts(contact),
        '', 'Responda SÓ com JSON: {"resposta": "texto para enviar ao lead", "terminou": true ou false}. "terminou" = true quando o objetivo foi atingido, o lead encerrou a conversa ou precisa de uma pessoa da equipe. Se não houver nada a dizer, deixe "resposta" vazia.',
        lastTurn ? 'Esta é a sua última resposta nesta conversa: feche de forma educada.' : '',
      ].join('\n');
      const out = parseJson(await askCloud(cfg, system, history, { json: true }));
      if (!out || typeof out !== 'object') throw new Error('a IA respondeu fora do formato');
      text = String(out.resposta ?? '').trim();
      done = node.mode !== 'chat' || out.terminou === true || lastTurn;
      run.step_state = { ...state, entered: node.id, turns, aiText: text, aiDone: done };
      await updateRun(run.id, { step_state: run.step_state });
    } catch (e) {
      return aiError(run, node, e, goNext);
    }
  }
  if (text) {
    // envia como um bloco de texto normal (mesmo atraso, "digitando" e conferência do LIXO)
    const sent = await sendStep(run, { ...node, type: 'send_text', variants: [text], presence: 'composing' }, speed);
    if (sent === 'deferred' || sent === 'stopped') return true;
  }
  if (done) return goNext('next');
  const amount = Number(node.amount || 0);
  await updateRun(run.id, {
    status: 'waiting',
    wait_until: amount ? new Date(Date.now() + (amount * unitMs(node.unit || 'hours')) / speed).toISOString() : null,
    step_state: { entered: node.id, turns: turns + (text ? 1 : 0) },
  });
  return true;
}

/** "IA orquestradora": lê a conversa, escolhe um caminho e guarda as variáveis pedidas. Não envia nada. */
async function aiRouteStep(run, node, goNext) {
  const routes = node.routes || [];
  try {
    const cfg = await cloudConfig();
    const contact = await loadContact(run.contact_id);
    const history = await chatHistory(run, 40);
    const vars = (node.vars || []).filter(Boolean);
    const conversa = history.map((m) => `${m.role === 'user' ? 'Lead' : 'Empresa'}: ${m.text}`).join('\n') || '(sem mensagens)';
    const system = [
      'Você analisa uma conversa de WhatsApp entre uma empresa e um lead e escolhe o próximo caminho do atendimento.',
      node.instructions ? `Instruções do dono: ${renderVars(node.instructions, contact, ctx.orgTz)}` : '',
      '', 'Caminhos possíveis:',
      ...routes.map((r, i) => `${i + 1}. ${r.label}${r.hint ? ` (quando: ${r.hint})` : ''}`),
      '0. Nenhum dos caminhos combina',
      vars.length ? `\nTambém extraia da conversa, se o lead tiver dito: ${vars.join(', ')}. Use null quando não houver.` : '',
      '', `Responda SÓ com JSON: {"caminho": número do caminho, "variaveis": {${vars.map((v) => `"${v}": "valor"`).join(', ')}}}`,
    ].join('\n');
    const out = parseJson(await askCloud(cfg, system, [{ role: 'user', text: `${leadFacts(contact)}\n\nConversa:\n${conversa}` }], { json: true, maxTokens: 300 }));
    if (!out || typeof out !== 'object') throw new Error('a IA respondeu fora do formato');
    const got = {};
    for (const v of vars) {
      const val = out.variaveis?.[v];
      if (val != null && String(val).trim() && String(val).trim().toLowerCase() !== 'null') got[v] = String(val).trim().slice(0, 300);
    }
    if (Object.keys(got).length) await sb.from('crm_contacts').update({ flow_vars: { ...(contact.flow_vars || {}), ...got } }).eq('id', contact.id);
    const route = routes[Number(out.caminho) - 1];
    const handle = route ? `route:${route.id}` : 'other';
    await event(run, node.id, 'branch', handle);
    return goNext(handle);
  } catch (e) {
    return aiError(run, node, e, goNext);
  }
}

async function enterWaiting(run, node, speed) {
  const amount = Number(node.amount || 0);
  await updateRun(run.id, {
    status: 'waiting',
    wait_until: amount ? new Date(Date.now() + (amount * unitMs(node.unit || 'hours')) / speed).toISOString() : null,
    step_state: { entered: node.id, prompted: true, invalid: 0 },
  });
  return true;
}

// --------------------------------------------------------- respostas/tempo
/** O lead respondeu: segue o caminho certo do bloco que estava esperando. */
export async function handleReply(run, text) {
  if (busy.has(run.id)) { pendingReplies.set(run.id, text); return; }
  const flow = await getFlow(run.flow_id);
  const graph = graphOf(flow);
  const node = graph?.nodes.find((n) => n.id === run.node_id);
  if (!node) return;
  const edge = (h) => edgeTarget(graph, node.id, h);
  let handle = null;

  if (node.type === 'ai_reply') {
    // modo conversa: cada mensagem do lead gera a próxima resposta da IA no mesmo bloco
    await event(run, node.id, 'reply', 'ai');
    await updateRun(run.id, { status: 'running', wait_until: null, step_state: { entered: node.id, turns: run.step_state?.turns || 0 }, last_reply: text });
    void processRun(run.id);
    return;
  }
  if (node.type === 'wait_reply') handle = 'replied';
  else if (node.type === 'capture') {
    const variable = String(node.variable || 'resposta').trim();
    const c = await loadContact(run.contact_id);
    await sb.from('crm_contacts').update({ flow_vars: { ...(c.flow_vars || {}), [variable]: text } }).eq('id', c.id);
    handle = 'next';
  } else if (node.type === 'menu') {
    const t = norm(text);
    const num = (t.match(/\d+/) || [])[0];
    const opt = (node.options || []).find((o) => (num && String(o.key) === num) || (o.label && norm(o.label) === t));
    if (!opt) {
      // resposta invalida: avisa e continua esperando
      busy.add(run.id);
      try {
        const contact = await loadContact(run.contact_id);
        const conv = await conversationFor(run);
        const jid = await jidForContact(contact);
        const body = renderVars(node.invalidText || 'Não entendi 😅 Responda só com o número da opção.', contact, ctx.orgTz);
        await withChatLock(conv.id, async () => {
          await showPresence(jid, 'composing', 2500);
          if (await isContactBlocked(run.contact_id)) return;
          const waId = await sendRaw(jid, { text: body });
          await recordAgentMessage({ conversationId: conv.id, contactId: contact.id, body, kind: 'text', waId, origin: 'flow', presence: 'composing', typingMs: 2500 });
        });
        await updateRun(run.id, { last_reply: text, step_state: { ...(run.step_state || {}), invalid: (run.step_state?.invalid || 0) + 1 } });
      } finally { busy.delete(run.id); }
      return;
    }
    handle = `opt:${opt.id}`;
  } else return;

  await event(run, node.id, 'reply', handle);
  const target = edge(handle);
  if (!target) { await finish(run, 'done', null); await updateRun(run.id, { last_reply: text }); return; }
  await updateRun(run.id, { status: 'running', node_id: target, wait_until: null, step_state: null, last_reply: text });
  void processRun(run.id);
}

/** Tempo limite do "esperar resposta"/menu/captura acabou: segue "nao respondeu". */
async function handleTimeout(run) {
  if (busy.has(run.id)) return;
  const sess = run.conversation_id ? await sessionForConversation(run.conversation_id, run.org_id) : primarySessionOf(run.org_id);
  if (!sess) return;                                   // número desta conversa roda em outro conector
  return inSession(sess, () => handleTimeoutHere(run));
}

async function handleTimeoutHere(run) {
  const flow = await getFlow(run.flow_id);
  const graph = graphOf(flow);
  const node = graph?.nodes.find((n) => n.id === run.node_id);
  if (!node) { await finish(run, 'done', null); return; }
  await event(run, node.id, 'timeout', 'timeout');
  const target = edgeTarget(graph, node.id, 'timeout');
  if (!target) { await finish(run, 'done', 'Sem resposta'); return; }
  await updateRun(run.id, { status: 'running', node_id: target, wait_until: null, step_state: null });
  void processRun(run.id);
}

/** Novas mensagens do lead: atualiza last_reply e entrega a resposta ao run que espera. */
export async function onLeadMessage(contactId, text) {
  const runs = await activeRunsForContact(contactId);
  for (const r of runs) {
    if (r.status === 'waiting') await handleReply(r, text);
    else await updateRun(r.id, { last_reply: text });
  }
  return runs.length > 0;
}

// ---------------------------------------------------------------- agendador
/** Uma vez por conta (no contexto da conta); cada fluxo é levado para o número certo. */
export async function schedulerTick() {
  const jobs = ctx.org.jobs;
  if (jobs.flowTicking) return;
  jobs.flowTicking = true;
  try {
    const now = nowIso();
    const { data: due } = await sb.from('crm_flow_runs').select('id').eq('org_id', ctx.orgId).eq('status', 'running')
      .or(`wait_until.is.null,wait_until.lte.${now}`).limit(100);
    for (const r of due || []) void processRun(r.id);
    const { data: late } = await sb.from('crm_flow_runs').select('*').eq('org_id', ctx.orgId).eq('status', 'waiting')
      .not('wait_until', 'is', null).lte('wait_until', now).limit(100);
    for (const r of late || []) void handleTimeout(r);
  } catch (e) {
    log.warn('Agendador:', e.message);
  } finally { jobs.flowTicking = false; }
}

// --------------------------------------------------------- etapa do funil
async function moveStage(run, node) {
  const { data: pipes } = await sb.from('crm_pipelines').select('*').eq('org_id', ctx.orgId).order('created_at');
  let pipe = null, stage = null;
  for (const p of pipes || []) {
    const st = (p.stages || []).find((s) => (node.stageId && s.id === node.stageId) || (!node.stageId && node.stageName && norm(s.name) === norm(node.stageName)));
    if (st) { pipe = p; stage = st; break; }
  }
  if (!stage) { log.warn(`Etapa do funil nao encontrada: ${node.stageName || node.stageId}`); return; }
  const { data: deal } = await sb.from('crm_deals').select('*').eq('contact_id', run.contact_id).eq('pipeline_id', pipe.id).eq('status', 'open').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (deal) {
    if (deal.stage_id !== stage.id) await sb.from('crm_deals').update({ stage_id: stage.id, stage_changed_at: nowIso() }).eq('id', deal.id);
  } else {
    const c = await loadContact(run.contact_id);
    await sb.from('crm_deals').insert({ org_id: ctx.orgId, pipeline_id: pipe.id, stage_id: stage.id, title: c.name || 'Negócio', contact_id: c.id, value: 0, status: 'open' });
  }
}
