// PONTO DE INTEGRAÇÃO DA IA LOCAL (Ollama ou LM Studio no seu PC) — DESLIGADO por padrão.
// Liga em crm_behavior_settings: ai_enabled = true, ai_provider = 'ollama' | 'lmstudio', ai_url, ai_model.
// A IA só cria SUGESTÕES (status 'suggested', source 'ai'); elas aparecem no CRM para você confirmar ou recusar.
import { sb, ctx } from './db.js';
import { log } from './log.js';
import { behaviorReady, behaviorSettings, stages, behaviors, getTracking, mark } from './behavior.js';
import { readLocal, writeLocal } from './status.js';
import { nowIso } from './util.js';

const MIN_CONFIDENCE = 0.6;

async function askModel(settings, system, user) {
  const base = String(settings.ai_url || 'http://localhost:11434').replace(/\/$/, '');
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  const signal = AbortSignal.timeout(120_000);
  if (settings.ai_provider === 'lmstudio') {
    // LM Studio (servidor compatível com OpenAI, normalmente http://localhost:1234)
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ model: settings.ai_model, messages, temperature: 0 }),
    });
    if (!r.ok) throw new Error(`LM Studio ${r.status}`);
    return (await r.json()).choices?.[0]?.message?.content || '';
  }
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ model: settings.ai_model, messages, stream: false, format: 'json', options: { temperature: 0 } }),
  });
  if (!r.ok) throw new Error(`Ollama ${r.status}`);
  return (await r.json()).message?.content || '';
}

/** "Testar conexão" do CRM: pergunta algo curto ao modelo e mede o tempo */
export async function testModel(settings) {
  if (!settings?.ai_model) throw new Error('Escolha o modelo nas configurações');
  const t0 = Date.now();
  const text = await askModel(settings, 'Responda só com JSON.', 'Responda exatamente {"ok":true}');
  return { ms: Date.now() - t0, ok: !!parseJson(text)?.ok, text: String(text).slice(0, 80) };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { /* tenta achar o JSON dentro do texto */ }
  const m = String(text).match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) : null; } catch { return null; }
}

/** Analisa um lead: lê as mensagens da etapa atual e sugere comportamentos da lista dessa etapa. */
export async function suggestForContact(contactId, conversationId) {
  const settings = behaviorSettings();
  const t = await getTracking(contactId);
  const stage = stages().find((s) => s.id === t?.stage_id);
  if (!stage || stage.kind !== 'open') return 0;
  const options = behaviors().filter((b) => (b.stage_id === stage.id || !b.stage_id) && !b.auto_rule);
  if (!options.length) return 0;

  let q = sb.from('crm_messages').select('sender,body,media_type,created_at').eq('conversation_id', conversationId).eq('internal', false).order('created_at', { ascending: false }).limit(40);
  if (t.stage_at) q = q.gte('created_at', t.stage_at);
  const { data: msgs } = await q;
  if (!msgs?.length) return 0;
  const conversa = msgs.reverse().map((m) => `${m.sender === 'contact' ? 'Lead' : 'Atendente'}: ${m.body || `[${m.media_type || 'mídia'}]`}`).join('\n');

  const system = 'Você classifica o comportamento de leads de vendas pelo WhatsApp. Responda SOMENTE com JSON no formato '
    + '{"comportamentos":[{"key":"...","confianca":0.0,"motivo":"..."}]}. Use apenas as chaves da lista. '
    + 'Se nenhum comportamento se aplicar com clareza, devolva a lista vazia.';
  const user = `Etapa atual: ${stage.name}\nComportamentos possíveis (key = descrição):\n`
    + options.map((b) => `- ${b.key} = ${b.label}`).join('\n')
    + `\n\nConversa desta etapa:\n${conversa}`;

  const out = parseJson(await askModel(settings, system, user));
  let n = 0;
  for (const s of out?.comportamentos || []) {
    const b = options.find((x) => x.key === s.key);
    const conf = Number(s.confianca);
    if (!b || !(conf >= MIN_CONFIDENCE)) continue;
    if (await mark(contactId, b, { source: 'ai', status: 'suggested', conversationId, confidence: conf, evidence: { motivo: String(s.motivo || '').slice(0, 300), modelo: settings.ai_model } })) n += 1;
  }
  return n;
}

let busy = false;
/** Roda a cada poucos minutos, só se a IA estiver ligada nas configurações. */
export async function processAI() {
  const settings = behaviorSettings();
  if (!behaviorReady() || !settings?.ai_enabled || !settings.ai_model || busy) return;
  busy = true;
  try {
    const since = readLocal().aiSince || new Date(Date.now() - 3_600_000).toISOString();
    const { data: convs } = await sb.from('crm_conversations').select('id,contact_id,last_contact_message_at')
      .eq('org_id', ctx.orgId).gt('last_contact_message_at', since).order('last_contact_message_at').limit(20);
    for (const c of convs || []) {
      if (!c.contact_id) continue;
      try {
        const n = await suggestForContact(c.contact_id, c.id);
        if (n) log.info(`IA sugeriu ${n} comportamento(s) para ${c.contact_id.slice(0, 8)}`);
      } catch (e) {
        log.warn('IA local:', e.message);
        break;                                   // IA fora do ar: tenta na próxima rodada
      }
      writeLocal({ aiSince: c.last_contact_message_at });
    }
    if (!convs?.length) writeLocal({ aiSince: nowIso() });
  } finally { busy = false; }
}
