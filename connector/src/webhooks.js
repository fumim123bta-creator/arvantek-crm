// Webhooks de saída: envia a fila crm_webhook_deliveries (preenchida por gatilhos no banco) para os endereços
// cadastrados em Configurações → Webhooks. Roda no conector que lidera a conta.
// Cada envio leva os cabeçalhos X-Arvantek-Event, X-Arvantek-Delivery e X-Arvantek-Signature (HMAC-SHA256 do corpo
// com a chave do webhook, em hex, prefixo "sha256="). Falhou? Tenta de novo em 1 min, 5 min, 30 min, 2 h e 6 h.
import crypto from 'node:crypto';
import { sb, ctx } from './db.js';
import { log } from './log.js';
import { VERSION } from './config.js';

const RETRY_MIN = [1, 5, 30, 120, 360];
const TIMEOUT_MS = 10_000;

export async function processWebhooks() {
  const { data, error } = await sb
    .from('crm_webhook_deliveries')
    .select('id, event, payload, attempts, webhook_id, crm_webhooks(url, secret, active)')
    .eq('org_id', ctx.orgId)
    .eq('status', 'pending')
    .lte('next_at', new Date().toISOString())
    .order('created_at')
    .limit(20);
  if (error) {
    // Antes de rodar o SQL dos webhooks a tabela não existe: fica quieto
    if (!/crm_webhook/.test(error.message)) log.warn('Webhooks:', error.message);
    return;
  }
  for (const d of data ?? []) await deliver(d);
}

async function deliver(d) {
  const hook = d.crm_webhooks;
  const attempts = d.attempts + 1;
  if (!hook?.active) {
    await sb.from('crm_webhook_deliveries').update({ status: 'error', attempts, last_error: 'Webhook desligado' }).eq('id', d.id);
    return;
  }
  const body = JSON.stringify({ id: d.id, ...d.payload });
  const signature = crypto.createHmac('sha256', hook.secret).update(body).digest('hex');
  let httpStatus = null;
  let errText = null;
  try {
    const res = await fetch(hook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': `Arvantek-CRM-Webhook/${VERSION}`,
        'x-arvantek-event': d.event,
        'x-arvantek-delivery': d.id,
        'x-arvantek-signature': `sha256=${signature}`,
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    httpStatus = res.status;
    if (!res.ok) errText = `Respondeu ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`;
  } catch (e) {
    errText = e.name === 'TimeoutError' ? 'Sem resposta em 10 s' : (e.cause?.code ?? e.message);
  }

  if (!errText) {
    await sb.from('crm_webhook_deliveries').update({ status: 'sent', attempts, http_status: httpStatus, last_error: null, sent_at: new Date().toISOString() }).eq('id', d.id);
    return;
  }
  const wait = RETRY_MIN[attempts - 1];
  await sb
    .from('crm_webhook_deliveries')
    .update({
      status: wait ? 'pending' : 'error',
      attempts,
      http_status: httpStatus,
      last_error: errText,
      next_at: new Date(Date.now() + (wait ?? 0) * 60_000).toISOString(),
    })
    .eq('id', d.id);
  log.warn(`Webhook ${d.event} falhou (tentativa ${attempts}): ${errText}`);
}
