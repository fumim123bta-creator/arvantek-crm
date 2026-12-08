// VISUALIZAÇÃO (tracinhos azuis): quando você abre a conversa no CRM, o CRM zera "não lidas" (unread = 0).
// O conector percebe isso e marca as mensagens do lead como lidas NO NÚMERO DAQUELA CONVERSA, ficando
// "online" por alguns segundos, como quem abriu o chat no celular. Lead no Lixo nunca recebe visualização.
import { sb, ctx, isContactBlocked } from './db.js';
import { log } from './log.js';
import { getSock, isConnected } from './wa.js';
import { readLocal, writeLocal } from './status.js';
import { sleep, randInt } from './util.js';
import { inConversation } from './registry.js';

const busy = new Set();

/** conversa -> última mensagem do lead já marcada como lida (por conta). */
function readAtMap() {
  const org = ctx.org;
  if (!org.readAt) org.readAt = new Map(Object.entries(readLocal().readAt || {}));
  return org.readAt;
}

function persist() {
  const readAt = readAtMap();
  const cutoff = Date.now() - 3 * 86_400_000;
  for (const [k, v] of readAt) if (new Date(v).getTime() < cutoff) readAt.delete(k);
  writeLocal({ readAt: Object.fromEntries(readAt) });
}

async function goOnlineBriefly(sess, sock) {
  await sock.sendPresenceUpdate('available').catch(() => {});
  clearTimeout(sess.offlineTimer);
  sess.offlineTimer = setTimeout(() => { sock.sendPresenceUpdate('unavailable').catch(() => {}); }, randInt(15_000, 30_000));
}

/** Marca como lidas as mensagens do lead nesta conversa (no número dela, se ele roda aqui). */
export async function markConversationSeen(conv) {
  if (!conv?.contact_id) return;
  return inConversation(conv.id, conv.org_id, () => markHere(conv));
}

async function markHere(conv) {
  if (busy.has(conv.id) || !isConnected()) return;
  const readAt = readAtMap();
  const last = readAt.get(conv.id);
  if (last && new Date(last) >= new Date(conv.last_contact_message_at)) return;   // nada novo
  busy.add(conv.id);
  try {
    if (await isContactBlocked(conv.contact_id)) { readAt.set(conv.id, conv.last_contact_message_at); persist(); return; }
    const { data: contact } = await sb.from('crm_contacts').select('wa_jid,name').eq('id', conv.contact_id).maybeSingle();
    if (!contact?.wa_jid) return;
    const { data: msgs } = await sb.from('crm_messages').select('wa_id,created_at').eq('conversation_id', conv.id).eq('sender', 'contact')
      .not('wa_id', 'is', null).gt('created_at', last || new Date(Date.now() - 2 * 86_400_000).toISOString())
      .order('created_at', { ascending: false }).limit(30);
    if (msgs?.length) {
      const sock = getSock();
      await sleep(randInt(800, 2500));                // tempo de "abrir o chat"
      await goOnlineBriefly(ctx.sess, sock);
      await sock.readMessages(msgs.map((m) => ({ remoteJid: contact.wa_jid, id: m.wa_id, fromMe: false })));
      log.info(`Visualizado (${msgs.length} msg) - ${contact.name}`);
    }
    readAt.set(conv.id, conv.last_contact_message_at);
    persist();
  } catch (e) {
    log.warn('Visualizacao:', e.message);
  } finally { busy.delete(conv.id); }
}

/** Verificação periódica POR NÚMERO: conversas dele com mensagem do lead nas últimas 48 h que você já abriu. */
export async function processSeen() {
  if (!isConnected()) return;
  const from = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const { data } = await sb.from('crm_conversations').select('id,org_id,contact_id,unread,last_contact_message_at')
    .eq('org_id', ctx.orgId).eq('instance_id', ctx.instanceId).eq('unread', 0).gte('last_contact_message_at', from).limit(300);
  for (const c of data || []) await markHere(c);
}

/** Primeira execução da conta: o que você já tinha aberto antes não é marcado de novo em massa. */
export async function initSeen() {
  if (readLocal().readAtInit) return;
  const readAt = readAtMap();
  const from = new Date(Date.now() - 48 * 3_600_000).toISOString();
  const { data } = await sb.from('crm_conversations').select('id,last_contact_message_at').eq('org_id', ctx.orgId).eq('unread', 0).gte('last_contact_message_at', from).limit(1000);
  for (const c of data || []) readAt.set(c.id, c.last_contact_message_at);
  writeLocal({ readAt: Object.fromEntries(readAt), readAtInit: true });
}
