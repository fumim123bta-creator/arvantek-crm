// LIXO com motivo: seleção dentro da janela "Marcar como LIXO?" + gravação ao confirmar.
import { h, useState, sb, useOrg, Field, Select } from './crm.js';
import { useConfig, loadConfig } from './data.js';

const pending = new Map(); // contactId -> behaviorId escolhido

export function TrashReason({ contact }) {
  const { org } = useOrg();
  const { cfg } = useConfig(org.id);
  const [value, setValue] = useState(pending.get(contact.id) || '');
  if (!cfg) return null;
  const groups = [
    ...cfg.stages.map((s) => ({ label: s.name, items: cfg.behaviors.filter((b) => b.active && b.stage_id === s.id) })),
    { label: 'Geral', items: cfg.behaviors.filter((b) => b.active && !b.stage_id) },
  ].filter((g) => g.items.length);
  return h('div', { className: 'mt-4' },
    h(Field, { label: 'Motivo do LIXO (entra na análise)' }, (id) => h(Select, {
      id, value,
      onChange: (e) => { setValue(e.target.value); if (e.target.value) pending.set(contact.id, e.target.value); else pending.delete(contact.id); },
    },
    h('option', { value: '' }, 'Sem motivo'),
    groups.map((g) => h('optgroup', { key: g.label, label: g.label }, g.items.map((b) => h('option', { key: b.id, value: b.id }, b.label)))))),
  );
}

/** Chamado quando você confirma "Marcar LIXO": etapa Perdido + motivo + comportamento marcado. */
export async function onTrash(contactId, conversationId, orgId) {
  try {
    const cfg = await loadConfig(orgId);
    const reason = pending.get(contactId) || null;
    pending.delete(contactId);
    const lost = cfg.stages.find((s) => s.kind === 'lost');
    const now = new Date().toISOString();
    await sb.from('crm_lead_tracking').upsert({
      contact_id: contactId, org_id: orgId, ...(lost ? { stage_id: lost.id, stage_at: now } : {}),
      trash_reason_id: reason, trash_reason_at: reason ? now : null, updated_at: now,
    }, { onConflict: 'contact_id' });
    if (reason) {
      const b = cfg.behaviors.find((x) => x.id === reason);
      const { data: { user } } = await sb.auth.getUser();
      await sb.from('crm_lead_behaviors').upsert({
        org_id: orgId, contact_id: contactId, behavior_id: reason, stage_id: b?.stage_id || null,
        conversation_id: conversationId || null, source: 'user', status: 'confirmed', marked_by: user?.id ?? null,
        evidence: { lixo: true }, updated_at: now,
      }, { onConflict: 'contact_id,behavior_id' });
    }
  } catch (e) {
    console.warn('[comportamento] motivo do lixo:', e);
  }
}
