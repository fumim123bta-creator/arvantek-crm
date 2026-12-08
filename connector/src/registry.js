// Quais números (sessões) estão rodando NESTE conector e para qual sessão vai cada conversa.
import { sb } from './db.js';
import { inSession } from './scope.js';

export const sessions = new Map();          // instanceId -> Session (só as deste conector)

const convCache = new Map();                // conversationId -> { instanceId, at }
export async function instanceOfConversation(conversationId) {
  if (!conversationId) return null;
  const c = convCache.get(conversationId);
  if (c && Date.now() - c.at < 10 * 60_000) return c.instanceId;
  const { data } = await sb.from('crm_conversations').select('instance_id').eq('id', conversationId).maybeSingle();
  const instanceId = data?.instance_id || null;
  convCache.set(conversationId, { instanceId, at: Date.now() });
  if (convCache.size > 20_000) convCache.clear();
  return instanceId;
}

/** Sessão principal da conta (número mais antigo), se estiver rodando aqui. */
export function primarySessionOf(orgId) {
  for (const s of sessions.values()) if (s.org.orgId === orgId && s.isPrimary) return s;
  return null;
}

/** Sessão que deve cuidar desta conversa (ou null se o número dela roda em outro conector). */
export async function sessionForConversation(conversationId, orgId) {
  const inst = await instanceOfConversation(conversationId);
  if (inst) return sessions.get(inst) || null;
  return primarySessionOf(orgId);
}

/** Executa fn no contexto do número da conversa; não faz nada se o número não roda aqui. */
export async function inConversation(conversationId, orgId, fn) {
  const s = await sessionForConversation(conversationId, orgId);
  return s ? inSession(s, fn) : undefined;
}

/** Contas que ESTE conector "lidera" (número principal roda aqui): tarefas só da conta rodam uma vez. */
export function ledOrgs() {
  const out = new Map();
  for (const s of sessions.values()) if (s.isPrimary) out.set(s.org.orgId, s);
  return [...out.values()];
}

/** Contas com pelo menos um número rodando aqui. */
export function activeOrgs() {
  const out = new Map();
  for (const s of sessions.values()) out.set(s.org.orgId, s.org);
  return [...out.values()];
}
