// O QUE A IA LOCAL APRENDE COM VOCÊ: suas lições (crm_ai_lessons) e suas correções
// (crm_ai_corrections e decisões corrigidas do Olheiro). Entram no texto que a IA lê, para errar menos.
import { sb, ctx } from './db.js';

/** Lições ativas de uma área (stageId: só as da etapa + as gerais). */
export async function lessonsFor(area, stageId = null) {
  const { data } = await sb.from('crm_ai_lessons').select('text,stage_id')
    .eq('org_id', ctx.orgId).eq('area', area).eq('active', true).order('created_at');
  return (data || []).filter((l) => !l.stage_id || l.stage_id === stageId).map((l) => l.text.trim()).filter(Boolean);
}

/** Últimas correções do termômetro ou do relatório. */
export async function correctionsFor(area, limit = 8) {
  const { data } = await sb.from('crm_ai_corrections').select('ai_value,correct_value,note,excerpt,week_start')
    .eq('org_id', ctx.orgId).eq('area', area).order('created_at', { ascending: false }).limit(limit);
  return data || [];
}

/** Bloco de texto pronto para o prompt (vazio se não houver nada). */
export function lessonsBlock(lessons, title = 'Lições do dono (siga sempre)') {
  return lessons.length ? `${title}:\n${lessons.map((t) => `- ${t}`).join('\n')}` : '';
}

/** Correções do termômetro como exemplos. */
export function scoreExamples(rows) {
  if (!rows.length) return '';
  return 'Correções do dono (use como exemplo; ele conhece o negócio):\n' + rows.map((r) =>
    `- Mensagens do lead: "${String(r.excerpt || '').slice(0, 300)}" → a IA disse ${r.ai_value || '?'}, o certo é ${r.correct_value}`
    + (r.note ? ` (porque: ${r.note})` : '')).join('\n');
}
