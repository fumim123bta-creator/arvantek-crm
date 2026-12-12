// Distribuição automática de conversas novas (Configurações → Organização).
// round_robin: cada conversa nova vai para a próxima pessoa ativa da equipe escolhida, em rodízio.
// Se o mesmo lead já tem conversa com alguém (ex.: outro número), continua com essa pessoa.
import { sb, ctx } from './db.js';
import { log } from './log.js';

export async function assignNewConversation(conv) {
  const s = ctx.settings;
  if (s?.distribution_mode !== 'round_robin' || !s.distribution_team_id || conv.assignee_id) return conv;
  try {
    const { data: prev } = await sb.from('crm_conversations').select('assignee_id').eq('contact_id', conv.contact_id).neq('id', conv.id).not('assignee_id', 'is', null).order('last_message_at', { ascending: false }).limit(1);
    let userId = prev?.[0]?.assignee_id ?? null;
    if (!userId) {
      const { data: people } = await sb.from('crm_members').select('user_id').eq('org_id', ctx.orgId).eq('team_id', s.distribution_team_id).eq('active', true).order('user_id');
      const ids = (people ?? []).map((p) => p.user_id);
      if (!ids.length) return conv;
      const i = ids.indexOf(s.distribution_last_user);
      userId = ids[(i + 1) % ids.length];
      s.distribution_last_user = userId;
      await sb.from('crm_settings').update({ distribution_last_user: userId }).eq('org_id', ctx.orgId);
    }
    await sb.from('crm_conversations').update({ assignee_id: userId }).eq('id', conv.id);
    return { ...conv, assignee_id: userId };
  } catch (e) {
    log.warn('Distribuição:', e.message);
    return conv;
  }
}
