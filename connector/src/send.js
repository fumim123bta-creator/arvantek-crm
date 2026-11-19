// Monta o conteudo (texto/midia) e registra no banco o que foi enviado.
import { sb, ctx, must } from './db.js';
import { downloadFromStorage, toVoiceNote, toSticker } from './media.js';
import { nowIso } from './util.js';
import { onAgentMessage } from './behavior.js';

/**
 * kind: 'text' | 'audio' | 'image' | 'video' | 'document' | 'sticker'
 * media: { path, mime, name } (caminho no bucket crm-media)
 */
export async function buildContent(kind, { text = '', media = null, caption = '' } = {}) {
  if (kind === 'text') return { text };
  if (!media?.path) throw new Error('Bloco sem arquivo');
  const raw = await downloadFromStorage(media.path);
  const mime = media.mime || 'application/octet-stream';
  switch (kind) {
    case 'audio': {
      const { buffer, seconds, waveform } = await toVoiceNote(raw);
      return {
        audio: buffer, mimetype: 'audio/ogg; codecs=opus', ptt: true,
        ...(seconds ? { seconds } : {}), ...(waveform ? { waveform } : {}),
      };
    }
    case 'sticker':
      return { sticker: await toSticker(raw) };
    case 'image':
      return { image: raw, mimetype: mime, ...(caption ? { caption } : {}) };
    case 'video':
      return { video: raw, mimetype: mime, ...(caption ? { caption } : {}) };
    case 'document':
      return { document: raw, mimetype: mime, fileName: media.name || 'arquivo', ...(caption ? { caption } : {}) };
    default:
      throw new Error(`Tipo de envio desconhecido: ${kind}`);
  }
}

/** Mensagem enviada por fluxo/resposta automatica: grava em crm_messages + crm_outbox (ja como enviada). */
export async function recordAgentMessage({ conversationId, contactId, body, kind, media, waId, origin, presence, typingMs, sentAt }) {
  const at = sentAt || nowIso();
  const msg = must(await sb.from('crm_messages').insert({
    org_id: ctx.orgId,
    conversation_id: conversationId,
    sender: 'agent',
    body: body || '',
    internal: false,
    delivery: 'sent',
    created_at: at,
    wa_id: waId,
    media_path: kind !== 'text' ? media?.path ?? null : null,
    media_type: kind !== 'text' ? kind : null,
    media_mime: kind !== 'text' ? media?.mime ?? null : null,
    media_name: kind !== 'text' ? media?.name ?? null : null,
  }).select('id').single(), 'gravar mensagem');
  await sb.from('crm_outbox').insert({
    org_id: ctx.orgId, message_id: msg.id, conversation_id: conversationId, origin,
    status: 'sent', attempts: 1, sent_at: at, presence: presence || 'none', typing_ms: typingMs ?? null,
  });
  await touchConversation(conversationId, contactId, at);
  await onAgentMessage(contactId, conversationId, body).catch(() => {});
  return msg.id;
}

export async function touchConversation(conversationId, contactId, at = nowIso()) {
  await sb.from('crm_conversations').update({ last_message_at: at }).eq('id', conversationId);
  if (contactId) await sb.from('crm_contacts').update({ last_activity_at: at }).eq('id', contactId);
}
