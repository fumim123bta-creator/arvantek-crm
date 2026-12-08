// Fila de envio do CRM (crm_outbox): o que voce manda pelo atendimento.
import { sb, ctx, isContactBlocked } from './db.js';
import { log } from './log.js';
import { isConnected, jidForContact, showPresence, sendRaw, withChatLock, LimitError } from './wa.js';
import { buildContent, touchConversation } from './send.js';
import { pauseRunsForContact } from './flows.js';
import { nowIso } from './util.js';
import { onAgentMessage } from './behavior.js';
import { inConversation } from './registry.js';

const inFlight = new Set();
const retryAt = new Map();
const KIND = { audio: 'audio', image: 'image', video: 'video', document: 'document', sticker: 'sticker' };

/** Uma vez por conta: cada mensagem da fila vai para o número da conversa (se ele rodar aqui). */
export async function processOutbox() {
  const { data, error } = await sb.from('crm_outbox').select('*').eq('org_id', ctx.orgId).eq('status', 'queued').order('created_at').limit(30);
  if (error) return log.warn('Fila:', error.message);
  for (const row of data || []) void handleRow(row);
}

export async function handleRow(row) {
  if (!row || row.status !== 'queued' || inFlight.has(row.id)) return;
  return inConversation(row.conversation_id, row.org_id, () => handleRowHere(row));
}

async function handleRowHere(row) {
  if (!row || row.status !== 'queued' || inFlight.has(row.id) || !isConnected()) return;
  if ((retryAt.get(row.id) || 0) > Date.now()) return;
  inFlight.add(row.id);
  try {
    const { data: msg } = await sb.from('crm_messages').select('*').eq('id', row.message_id).maybeSingle();
    if (!msg) return await fail(row, null, 'Mensagem não encontrada', true);
    const { data: conv } = await sb.from('crm_conversations').select('*').eq('id', row.conversation_id).maybeSingle();
    if (!conv?.contact_id) return await fail(row, msg, 'Conversa sem contato', true);
    const { data: contact } = await sb.from('crm_contacts').select('*').eq('id', conv.contact_id).maybeSingle();
    if (!contact) return await fail(row, msg, 'Contato não encontrado', true);

    // Envio automatico nunca vai para numero bloqueado. Envio manual (voce) e permitido.
    if (row.origin !== 'manual' && (await isContactBlocked(contact.id))) return await fail(row, msg, 'Número no Lixo (lista negra)', true);
    if (row.origin === 'manual') await pauseRunsForContact(contact.id);

    const jid = await jidForContact(contact);
    const kind = KIND[msg.media_type] || 'text';
    const content = await buildContent(kind, {
      text: msg.body || '', caption: msg.body || '',
      media: msg.media_path ? { path: msg.media_path, mime: msg.media_mime, name: msg.media_name } : null,
    });
    const presence = row.presence || (kind === 'audio' ? 'recording' : kind === 'text' ? 'composing' : 'none');
    const ms = row.typing_ms ?? Math.min(6000, Math.max(1500, (msg.body || '').length * 60));

    const waId = await withChatLock(conv.id, async () => {
      await showPresence(jid, presence, ms);
      return sendRaw(jid, content);
    });
    const at = nowIso();
    await sb.from('crm_messages').update({ delivery: 'sent', wa_id: waId, error: null }).eq('id', msg.id);
    await sb.from('crm_outbox').update({ status: 'sent', sent_at: at, attempts: (row.attempts || 0) + 1, error: null }).eq('id', row.id);
    await touchConversation(conv.id, contact.id, at);
    await onAgentMessage(contact.id, conv.id, msg.body).catch(() => {});
    retryAt.delete(row.id);
    log.info(`Enviada (${row.origin}) para ${contact.name}: ${(msg.body || `[${kind}]`).slice(0, 50)}`);
  } catch (e) {
    if (e instanceof LimitError) { retryAt.set(row.id, Date.now() + 10 * 60_000); return; }
    const attempts = (row.attempts || 0) + 1;
    const permanent = /nao tem WhatsApp|sem telefone|Bloco sem arquivo/i.test(e.message);
    if (attempts >= 3 || permanent) {
      const { data: msg } = await sb.from('crm_messages').select('id').eq('id', row.message_id).maybeSingle();
      await fail(row, msg, e.message, true);
    } else {
      await sb.from('crm_outbox').update({ attempts, error: e.message }).eq('id', row.id);
      retryAt.set(row.id, Date.now() + attempts * 15_000);
      log.warn(`Falha ao enviar (tentativa ${attempts}): ${e.message}`);
    }
  } finally {
    inFlight.delete(row.id);
  }
}

async function fail(row, msg, reason) {
  await sb.from('crm_outbox').update({ status: 'error', error: reason, attempts: (row.attempts || 0) + 1 }).eq('id', row.id);
  if (msg) await sb.from('crm_messages').update({ delivery: 'error', error: reason }).eq('id', msg.id);
  log.warn(`Mensagem NAO enviada: ${reason}`);
}
