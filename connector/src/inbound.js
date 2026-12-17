// Mensagens RECEBIDAS (e as que voce manda pelo celular). Ordem:
// 1) LISTA NEGRA  2) contato/conversa  3) mensagem + midia  4) anuncio  5) automacoes (fluxos/gatilhos/horario)
import {
  isJidGroup, isJidBroadcast, isJidStatusBroadcast, isLidUser, isPnUser, jidDecode,
  normalizeMessageContent, getContentType, downloadMediaMessage,
} from 'baileys';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { TMP_DIR } from './config.js';
import { sb, ctx, must, isBlockedPhone, registerBlockedAttempt } from './db.js';
import { log } from './log.js';
import { getSock, wasSentByMe, jidForContact, showPresence, sendRaw, withChatLock } from './wa.js';
import { uploadToStorage, extFor } from './media.js';
import { recordAgentMessage } from './send.js';
import { onLeadMessage, startRun, pauseRunsForContact } from './flows.js';
import * as behavior from './behavior.js';
import { phoneKey, phoneVariants, formatPhone, norm, renderVars, localClock, timeToMin, nowIso } from './util.js';
import { assignNewConversation } from './distribution.js';

const silent = pino({ level: 'silent' });
const IGNORE = new Set(['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo', 'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage', 'editedMessage']);
const MEDIA = { imageMessage: 'image', videoMessage: 'video', ptvMessage: 'video', audioMessage: 'audio', documentMessage: 'document', stickerMessage: 'sticker' };

export async function onMessages({ messages, type }) {
  for (const m of messages) {
    try { await handleOne(m, type); } catch (e) { log.error('Erro ao processar mensagem recebida:', e); }
  }
}

/** Confirmacoes de entrega/leitura das mensagens enviadas. */
export async function onUpdates(updates) {
  for (const { key, update } of updates) {
    if (!key?.fromMe || update?.status == null) continue;
    const st = update.status;
    if (st >= 4) await sb.from('crm_messages').update({ delivery: 'read' }).eq('org_id', ctx.orgId).eq('wa_id', key.id).in('delivery', ['queued', 'sent', 'delivered']);
    else if (st === 3) await sb.from('crm_messages').update({ delivery: 'delivered' }).eq('org_id', ctx.orgId).eq('wa_id', key.id).in('delivery', ['queued', 'sent']);
  }
}

async function liveBlocked(digits, jid) {
  if (isBlockedPhone(digits)) return true;
  const keys = [...phoneVariants(digits)];
  if (keys.length) {
    const { data } = await sb.from('crm_blocklist').select('phone_key').eq('org_id', ctx.orgId).in('phone_key', keys).limit(1);
    if (data?.length) return true;
  }
  if (jid) {
    const { data } = await sb.from('crm_contacts').select('trash').eq('org_id', ctx.orgId).eq('wa_jid', jid).eq('trash', true).limit(1);
    if (data?.length) return true;
  }
  return false;
}

function extractText(content, ctype) {
  const c = content[ctype] || {};
  switch (ctype) {
    case 'conversation': return content.conversation || '';
    case 'extendedTextMessage': return c.text || '';
    case 'imageMessage': case 'videoMessage': case 'documentMessage': case 'ptvMessage': return c.caption || '';
    case 'buttonsResponseMessage': return c.selectedDisplayText || c.selectedButtonId || '';
    case 'listResponseMessage': return c.title || c.singleSelectReply?.selectedRowId || '';
    case 'templateButtonReplyMessage': return c.selectedDisplayText || '';
    case 'locationMessage': case 'liveLocationMessage':
      return `Localização: https://maps.google.com/?q=${c.degreesLatitude},${c.degreesLongitude}`;
    case 'contactMessage': return `Contato: ${c.displayName || ''}`;
    case 'contactsArrayMessage': return `Contatos: ${(c.contacts || []).map((x) => x.displayName).join(', ')}`;
    default: return '';
  }
}

/** Procura o contextInfo em qualquer parte da mensagem (o WhatsApp muda o lugar conforme o tipo). */
function findContextInfos(obj, out = [], depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6 || Buffer.isBuffer(obj) || obj instanceof Uint8Array) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'contextInfo' && v && typeof v === 'object') out.push(v);
    else if (v && typeof v === 'object') findContextInfos(v, out, depth + 1);
  }
  return out;
}

const b64 = (v) => (v == null ? undefined : Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString('base64') : String(v));

/** Dados do anuncio (clique para o WhatsApp): externalAdReply/ctwaClid e os campos novos (ctwaPayload, origem da conversao). */
function adFrom(message) {
  for (const ci of findContextInfos(message)) {
    const ad = ci.externalAdReply;
    const src = ci.entryPointConversionSource || ci.conversionSource;
    const hasAd = !!(ad && (ad.ctwaClid || ad.sourceId || ad.sourceUrl || ad.showAdAttribution))
      || !!ci.ctwaPayload || !!ci.ctwaSignals || /ctwa|ads|fb_ad/i.test(String(src || ''));
    if (!hasAd) continue;
    return {
      title: ad?.title || undefined,
      body: ad?.body || undefined,
      sourceId: ad?.sourceId || undefined,
      sourceUrl: ad?.sourceUrl || undefined,
      sourceType: ad?.sourceType || undefined,
      sourceApp: ad?.sourceApp || ci.entryPointConversionApp || undefined,
      mediaUrl: ad?.mediaUrl || undefined,
      thumbnailUrl: ad?.thumbnailUrl || undefined,
      ref: ad?.ref || undefined,
      ctwaClid: b64(ad?.ctwaClid),
      ctwaPayload: b64(ci.ctwaPayload),
      ctwaSignals: b64(ci.ctwaSignals),
      conversionSource: src || undefined,
      conversionData: b64(ci.conversionData),
      at: nowIso(),
    };
  }
  return null;
}

/** Diagnostico: guarda (so neste notebook) a 1a mensagem de leads novos, para conferir os dados de anuncio. */
function saveSample(m) {
  try {
    const dir = path.join(TMP_DIR, 'amostras-anuncio');
    fs.mkdirSync(dir, { recursive: true });
    const json = JSON.stringify(m, (k, v) => (k === 'thumbnail' || k === 'jpegThumbnail' ? '[imagem]' : v && v.type === 'Buffer' && Array.isArray(v.data) ? Buffer.from(v.data).toString('base64') : v), 2);
    fs.writeFileSync(path.join(dir, `${Date.now()}-${m.key.id}.json`), json);
    const files = fs.readdirSync(dir).sort();
    for (const old of files.slice(0, Math.max(0, files.length - 30))) fs.rmSync(path.join(dir, old), { force: true });
  } catch { /* diagnostico e opcional */ }
}

async function resolvePhone(m, jid) {
  const alt = m.key.remoteJidAlt;
  let pn = isPnUser(jid) ? jid : alt && isPnUser(alt) ? alt : null;
  if (!pn && isLidUser(jid)) {
    try { pn = await getSock()?.signalRepository?.lidMapping?.getPNForLID?.(jid); } catch { /* sem mapeamento */ }
  }
  const digits = pn ? (jidDecode(pn)?.user || '').replace(/\D/g, '') : null;
  return digits || null;
}

async function findOrCreateContact({ digits, jid, pushName, fromMe, blocked, ad }) {
  const key = phoneKey(digits);
  let contact = null;
  if (key) {
    const { data } = await sb.from('crm_contacts').select('*').eq('org_id', ctx.orgId).eq('phone_key', key).order('created_at').limit(1).maybeSingle();
    contact = data;
  }
  if (!contact) {
    const { data } = await sb.from('crm_contacts').select('*').eq('org_id', ctx.orgId).eq('wa_jid', jid).order('created_at').limit(1).maybeSingle();
    contact = data;
  }
  if (contact) {
    const patch = { last_activity_at: nowIso() };
    if (contact.wa_jid !== jid) patch.wa_jid = jid;
    if (key && !contact.phone_key) { patch.phone_key = key; patch.phone = formatPhone(digits); }
    if (!fromMe && pushName && (!contact.name || contact.name === contact.phone || contact.name === formatPhone(digits))) patch.name = pushName;
    if (ad) patch.ad_source = ad;
    await sb.from('crm_contacts').update(patch).eq('id', contact.id);
    return { contact: { ...contact, ...patch }, isNew: false };
  }
  const row = {
    org_id: ctx.orgId,
    name: (!fromMe && pushName) || formatPhone(digits) || 'Contato do WhatsApp',
    phone: digits ? formatPhone(digits) : '',
    phone_key: key,
    wa_jid: jid,
    source: 'WhatsApp',
    lifecycle: 'lead',
    tags: [],
    flow_vars: {},
    trash: !!blocked,
    ad_source: ad || null,
  };
  const created = must(await sb.from('crm_contacts').insert(row).select('*').single(), 'criar contato');
  return { contact: created, isNew: true };
}

/** Uma conversa por lead POR NÚMERO (o mesmo lead falando com 2 números da conta = 2 conversas). */
async function findOrCreateConversation(contactId) {
  const { data } = await sb.from('crm_conversations').select('*').eq('contact_id', contactId).eq('instance_id', ctx.instanceId).order('last_message_at', { ascending: false }).limit(1).maybeSingle();
  if (data) return data;
  const created = must(await sb.from('crm_conversations').insert({ org_id: ctx.orgId, instance_id: ctx.instanceId, contact_id: contactId, status: 'open' }).select('*').single(), 'criar conversa');
  return assignNewConversation(created);
}

async function handleOne(m, type) {
  const jid = m.key?.remoteJid;
  if (!jid || isJidGroup(jid) || isJidBroadcast(jid) || isJidStatusBroadcast(jid) || jid.endsWith('@newsletter')) return;
  const content = normalizeMessageContent(m.message);
  if (!content) return;
  const ctype = getContentType(content);
  if (!ctype || IGNORE.has(ctype)) return;
  const fromMe = !!m.key.fromMe;
  if (fromMe && wasSentByMe(m.key.id)) return;          // enviada por este conector (ja registrada)

  const { data: dup } = await sb.from('crm_messages').select('id').eq('org_id', ctx.orgId).eq('wa_id', m.key.id).limit(1);
  if (dup?.length) return;

  const tsMs = Number(m.messageTimestamp || 0) * 1000 || Date.now();
  const fresh = Date.now() - tsMs < 10 * 60_000;
  if (type !== 'notify' && !fresh) return;               // historico antigo: ignora

  const digits = await resolvePhone(m, jid);

  // 1) LISTA NEGRA - antes de tudo
  const blocked = await liveBlocked(digits, jid);

  const ad = fromMe ? null : adFrom(m.message);
  const { contact, isNew } = await findOrCreateContact({ digits, jid, pushName: m.pushName, fromMe, blocked, ad });
  const conv = await findOrCreateConversation(contact.id);
  if (isNew && !fromMe) saveSample(m);
  const isBlocked = blocked || contact.trash;

  // 3) mensagem + midia
  let body = extractText(content, ctype);
  let media = null;
  const mediaType = MEDIA[ctype];
  if (mediaType) {
    const info = content[ctype];
    try {
      const sock = getSock();
      const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: silent, reuploadRequest: sock?.updateMediaMessage });
      const mime = info.mimetype || (mediaType === 'sticker' ? 'image/webp' : 'application/octet-stream');
      const path = `${ctx.orgId}/${conv.id}/${m.key.id}.${extFor(mime, info.fileName)}`;
      await uploadToStorage(path, buf, mime.split(';')[0]);
      media = { path, type: mediaType, mime: mime.split(';')[0], name: info.fileName || null };
    } catch (e) {
      log.warn('Midia nao baixada:', e.message);
      body = body || `[${mediaType} não pôde ser baixado]`;
    }
  }
  const at = new Date(tsMs).toISOString();
  must(await sb.from('crm_messages').insert({
    org_id: ctx.orgId, conversation_id: conv.id, sender: fromMe ? 'agent' : 'contact', body: body || '',
    internal: false, delivery: fromMe ? 'sent' : null, created_at: at, wa_id: m.key.id,
    media_path: media?.path ?? null, media_type: media?.type ?? null, media_mime: media?.mime ?? null, media_name: media?.name ?? null,
  }), 'gravar mensagem recebida');

  if (fromMe) {
    await sb.from('crm_conversations').update({ last_message_at: at }).eq('id', conv.id);
    // Voce respondeu pelo celular: pausa o fluxo deste lead
    await pauseRunsForContact(contact.id);
    await behavior.onAgentMessage(contact.id, conv.id, body).catch((e) => log.warn('comportamento:', e.message));
    return;
  }
  await sb.from('crm_conversations').update({
    last_message_at: at, last_contact_message_at: at, unread: (conv.unread || 0) + 1,
    ...(conv.status === 'resolved' ? { status: 'open' } : {}),
  }).eq('id', conv.id);

  if (isBlocked) {
    await registerBlockedAttempt(digits || contact.phone_key || contact.phone);
    log.info(`LISTA NEGRA: mensagem de ${contact.phone || jid} registrada; nenhuma automacao disparada.`);
    return;
  }
  // comportamento: etapa inicial, contador de retornos e primeira foto
  try {
    await behavior.onLeadMessage(contact, conv.id, isNew ? null : conv.last_contact_message_at);
    if (isNew) await behavior.firstPhotoCheck(contact.id);
  } catch (e) { log.warn('comportamento:', e.message); }
  log.info(`Recebida de ${contact.name} (${contact.phone || jid})${ad ? ' [ANUNCIO]' : ''}: ${(body || `[${mediaType}]`).slice(0, 60)}`);
  if (!fresh) return;

  // 5) automacoes
  const text = body || '';
  const hadActive = await onLeadMessage(contact.id, text);
  if (hadActive) return;                                  // fluxo em andamento: nao dispara gatilhos

  const { data: triggers } = await sb.from('crm_triggers').select('*').eq('org_id', ctx.orgId).eq('active', true);
  // gatilho só vale para fluxo ATIVO (fluxo inativo nunca envia sozinho)
  const ids = [...new Set((triggers || []).map((t) => t.flow_id).filter(Boolean))];
  const { data: liveFlows } = ids.length ? await sb.from('crm_flows').select('id').in('id', ids).eq('active', true) : { data: [] };
  const live = new Set((liveFlows || []).map((f) => f.id));
  for (const t of triggers || []) if (!live.has(t.flow_id)) t.flow_id = null;
  const newContact = (triggers || []).find((t) => t.kind === 'new_contact' && t.flow_id);
  if (isNew && newContact) {
    await startRun({ flowId: newContact.flow_id, contactId: contact.id, conversationId: conv.id, origin: 'new_contact' });
    return;
  }
  const t = norm(text);
  if (t) {
    for (const tr of (triggers || []).filter((x) => x.kind === 'keyword' && x.flow_id)) {
      if ((tr.keywords || []).some((k) => norm(k) && t.includes(norm(k)))) {
        await startRun({ flowId: tr.flow_id, contactId: contact.id, conversationId: conv.id, origin: 'keyword' });
        return;
      }
    }
  }
  await maybeOutOfHours(contact, conv);
}

/** Aberto agora? Usa o horário por dia (hours_schedule) se existir; senão o horário único antigo. */
export function isOpen(s, weekday, minutes) {
  const inRange = (a, b) => { const start = timeToMin(a), end = timeToMin(b); return end > start ? minutes >= start && minutes < end : minutes >= start || minutes < end; };
  const sched = s.hours_schedule;
  if (sched && typeof sched === 'object' && Object.keys(sched).length) {
    const day = sched[String(weekday)];
    return Array.isArray(day) && day.length === 2 && inRange(day[0], day[1]);
  }
  const days = s.hours_days?.length ? s.hours_days : [0, 1, 2, 3, 4, 5, 6];
  return days.includes(weekday) && inRange(s.hours_start, s.hours_end);
}

/** Resposta automatica fora do horario (com intervalo minimo por contato). */
async function maybeOutOfHours(contact, conv) {
  const s = ctx.settings;
  if (!s?.hours_enabled || !String(s.hours_reply || '').trim()) return;
  const { weekday, minutes } = localClock(s.hours_timezone || ctx.orgTz);
  if (isOpen(s, weekday, minutes)) return;
  if (contact.auto_reply_at && Date.now() - new Date(contact.auto_reply_at).getTime() < (s.hours_cooldown_h || 12) * 3_600_000) return;

  const body = renderVars(s.hours_reply, contact, ctx.orgTz);
  const jid = await jidForContact(contact);
  await withChatLock(conv.id, async () => {
    await showPresence(jid, 'composing', 3000 + Math.random() * 3000);
    const waId = await sendRaw(jid, { text: body });
    await recordAgentMessage({ conversationId: conv.id, contactId: contact.id, body, kind: 'text', waId, origin: 'flow', presence: 'composing', typingMs: 3000 });
  });
  await sb.from('crm_contacts').update({ auto_reply_at: nowIso() }).eq('id', contact.id);
  log.info(`Resposta fora do horario enviada para ${contact.name}.`);
}
