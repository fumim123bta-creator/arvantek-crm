// IA NA NUVEM (chave de API do dono: OpenAI, Anthropic, Google ou xAI/Grok) para os blocos "IA responde" e
// "IA orquestradora". A chave fica em crm_ai_secrets (o site não lê; só este conector, com a chave secreta).
// Só é usada dentro de fluxos que o dono montou e ligou.
import { sb, ctx } from './db.js';
import { nowIso } from './util.js';

const cache = new Map(); // orgId -> { at, cfg }

/** Configuração da conta (serviço, modelo, chave). Cache de 60 s. */
export async function cloudConfig(orgId = ctx.orgId, fresh = false) {
  const c = cache.get(orgId);
  if (!fresh && c && Date.now() - c.at < 60_000) return c.cfg;
  const [{ data: s, error: e1 }, { data: k, error: e2 }] = await Promise.all([
    sb.from('crm_ai_settings').select('provider,model').eq('org_id', orgId).maybeSingle(),
    sb.from('crm_ai_secrets').select('api_key').eq('org_id', orgId).maybeSingle(),
  ]);
  if (e1 || e2) throw new Error(`IA na nuvem sem configuração (rode o SQL da IA): ${(e1 || e2).message}`);
  const cfg = s && k?.api_key ? { provider: s.provider, model: s.model, key: k.api_key } : null;
  cache.set(orgId, { at: Date.now(), cfg });
  return cfg;
}

async function req(url, init, label) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(90_000) });
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* resposta sem JSON */ }
  if (!r.ok) {
    const msg = body?.error?.message || body?.error?.type || text.slice(0, 160);
    if (r.status === 401 || r.status === 403) throw new Error(`${label}: chave recusada (${msg})`);
    if (r.status === 429) throw new Error(`${label}: limite ou crédito da conta esgotado (${msg})`);
    if (r.status === 404) throw new Error(`${label}: modelo não encontrado (${msg})`);
    throw new Error(`${label} ${r.status}: ${msg}`);
  }
  return body;
}

/**
 * Pergunta ao modelo. history = [{ role: 'user' | 'assistant', text }]. json = pedir resposta em JSON.
 * Devolve o texto da resposta.
 */
export async function askCloud(cfg, system, history, { json = false, maxTokens = 1024 } = {}) {
  if (!cfg?.key) throw new Error('IA sem chave: configure em Configurações → IA');
  if (!cfg.model) throw new Error('IA sem modelo: escolha em Configurações → IA');
  // as APIs pedem começar com "user" e alternar; junta mensagens seguidas do mesmo lado
  const msgs = [];
  for (const m of history) {
    if (!m.text) continue;
    const last = msgs[msgs.length - 1];
    if (last && last.role === m.role) last.text += `\n${m.text}`;
    else msgs.push({ role: m.role, text: m.text });
  }
  if (!msgs.length || msgs[0].role !== 'user') msgs.unshift({ role: 'user', text: '(início da conversa)' });
  if (msgs[msgs.length - 1].role !== 'user') msgs.push({ role: 'user', text: '(o lead ainda não respondeu a última mensagem; continue a conversa a partir daqui)' });

  if (cfg.provider === 'anthropic') {
    const body = await req('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: cfg.model, max_tokens: maxTokens * 4, system, messages: msgs.map((m) => ({ role: m.role, content: m.text })) }),
    }, 'Anthropic');
    if (body.stop_reason === 'refusal') throw new Error('Anthropic: a IA recusou responder');
    return (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  }
  if (cfg.provider === 'gemini') {
    const body = await req(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model.replace(/^models\//, ''))}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: msgs.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] })),
        generationConfig: json ? { responseMimeType: 'application/json' } : {},
      }),
    }, 'Google');
    return (body.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
  }
  // OpenAI e xAI (Grok): mesmo formato de pedido (chat/completions)
  const xai = cfg.provider === 'xai';
  const body = await req(xai ? 'https://api.x.ai/v1/chat/completions' : 'https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: 'system', content: system }, ...msgs.map((m) => ({ role: m.role, content: m.text }))],
      ...(json && !xai ? { response_format: { type: 'json_object' } } : {}),
    }),
  }, xai ? 'xAI (Grok)' : 'OpenAI');
  return String(body.choices?.[0]?.message?.content || '').trim();
}

/** Modelos que a chave enxerga (para a lista do CRM) */
export async function listCloudModels(cfg) {
  if (cfg.provider === 'anthropic') {
    const b = await req('https://api.anthropic.com/v1/models?limit=100', { headers: { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' } }, 'Anthropic');
    return (b.data || []).map((m) => m.id);
  }
  if (cfg.provider === 'gemini') {
    const b = await req('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': cfg.key } }, 'Google');
    return (b.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => String(m.name).replace(/^models\//, ''));
  }
  if (cfg.provider === 'xai') {
    const b = await req('https://api.x.ai/v1/models', { headers: { authorization: `Bearer ${cfg.key}` } }, 'xAI (Grok)');
    return (b.data || []).map((m) => m.id).filter((id) => !/image|imagine|embed|video/.test(id)).sort();
  }
  const b = await req('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${cfg.key}` } }, 'OpenAI');
  return (b.data || []).map((m) => m.id).filter((id) => /^(gpt|o\d|chatgpt)/.test(id) && !/audio|realtime|transcribe|tts|image|search/.test(id)).sort();
}

export function parseJson(text) {
  try { return JSON.parse(text); } catch { /* tenta achar o JSON dentro do texto */ }
  const m = String(text).match(/\{[\s\S]*\}/);
  try { return m ? JSON.parse(m[0]) : null; } catch { return null; }
}

/** Botão "Testar" do CRM: lista modelos e faz uma pergunta curta; grava o resultado em crm_ai_settings */
export async function testCloud(orgId = ctx.orgId) {
  const cfg = await cloudConfig(orgId, true);
  let result, models = null;
  try {
    if (!cfg) throw new Error('falta a chave ou o serviço');
    models = await listCloudModels(cfg).catch(() => null);
    const t0 = Date.now();
    const text = await askCloud(cfg, 'Responda só com JSON.', [{ role: 'user', text: 'Responda exatamente {"ok":true}' }], { json: true, maxTokens: 50 });
    if (!parseJson(text)?.ok) throw new Error(`o modelo respondeu fora do formato: ${text.slice(0, 60)}`);
    result = `ok: ${cfg.model} respondeu em ${((Date.now() - t0) / 1000).toFixed(1)} s`;
  } catch (e) {
    result = `erro: ${e.name === 'TimeoutError' ? 'demorou mais de 90 segundos' : e.message}`;
  }
  await sb.from('crm_ai_settings').update({ tested_at: nowIso(), test_result: result.slice(0, 300), ...(models ? { models } : {}) }).eq('org_id', orgId);
  return result;
}
