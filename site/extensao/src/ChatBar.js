// Barra do chat (abaixo dos chips de fluxo): etapa do lead + comportamentos da etapa em 1 clique.
import { h, Fragment, useState, useEffect, useCallback, sb, useOrg, useToast } from './crm.js';
import { useConfig, time, SOURCE_LABEL } from './data.js';

const pill = 'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors desk:px-2.5 desk:py-1 desk:text-xs';
const on = { background: 'var(--brand)', borderColor: 'var(--brand)', color: '#fff' };
const suggested = { borderStyle: 'dashed', borderColor: 'var(--brand)', color: 'var(--ink)' };

export function ChatBar({ contact, conversationId }) {
  const { org, user, can } = useOrg();
  const toast = useToast();
  const { cfg } = useConfig(org.id);
  const [track, setTrack] = useState(null);
  const [marks, setMarks] = useState([]);
  const [busy, setBusy] = useState(false);
  const canEdit = can ? can('contacts.edit') : true;

  const load = useCallback(async () => {
    const [t, m] = await Promise.all([
      sb.from('crm_lead_tracking').select('*').eq('contact_id', contact.id).maybeSingle(),
      sb.from('crm_lead_behaviors').select('id,behavior_id,source,status,created_at,confidence,evidence').eq('contact_id', contact.id),
    ]);
    setTrack(t.data || null);
    setMarks(m.data || []);
  }, [contact.id]);

  useEffect(() => {
    load();
    const ch = sb.channel(`arv-comp-${contact.id}-${Math.random().toString(36).slice(2)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'crm_lead_behaviors', filter: `contact_id=eq.${contact.id}` }, load)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'crm_lead_tracking', filter: `contact_id=eq.${contact.id}` }, load)
      .subscribe();
    return () => { sb.removeChannel(ch); };
  }, [contact.id, load]);

  if (!cfg || !cfg.stages.length) return null;
  const stage = cfg.stages.find((s) => s.id === track?.stage_id) || null;
  const viewStage = stage || cfg.stages.find((s) => s.kind === 'open');
  const list = cfg.behaviors.filter((b) => b.active && (b.stage_id === viewStage?.id || !b.stage_id));
  const markOf = (b) => marks.find((m) => m.behavior_id === b.id);
  const others = marks.filter((m) => m.status === 'confirmed' && !list.some((b) => b.id === m.behavior_id))
    .map((m) => cfg.behaviors.find((b) => b.id === m.behavior_id)).filter(Boolean);

  const run = async (fn, okMsg) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fn();
      if (r?.error) throw new Error(r.error.message);
      if (okMsg) toast({ tone: 'success', title: okMsg });
      await load();
    } catch (e) {
      toast({ tone: 'warn', title: 'Não foi possível salvar', description: e.message });
    } finally { setBusy(false); }
  };

  const setStage = (s) => run(() => sb.from('crm_lead_tracking').upsert({
    contact_id: contact.id, org_id: org.id, stage_id: s.id, stage_at: new Date().toISOString(),
    return_count: 0, last_return_at: null, updated_at: new Date().toISOString(),
  }, { onConflict: 'contact_id' }));

  const toggle = (b) => {
    const m = markOf(b);
    if (m && m.status === 'confirmed') return run(() => sb.from('crm_lead_behaviors').delete().eq('id', m.id));
    if (m && m.status === 'suggested') return run(() => sb.from('crm_lead_behaviors').update({ status: 'confirmed', marked_by: user?.id ?? null, updated_at: new Date().toISOString() }).eq('id', m.id));
    return run(() => sb.from('crm_lead_behaviors').upsert({
      org_id: org.id, contact_id: contact.id, behavior_id: b.id, stage_id: b.stage_id || viewStage?.id || null,
      conversation_id: conversationId || null, source: 'user', status: 'confirmed', marked_by: user?.id ?? null,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'contact_id,behavior_id' }));
  };
  const reject = (m) => run(() => sb.from('crm_lead_behaviors').update({ status: 'rejected', marked_by: user?.id ?? null, updated_at: new Date().toISOString() }).eq('id', m.id));

  const info = [
    track?.return_count ? `voltou ${track.return_count}x` : null,
    track?.pix_sent_at ? `chave enviada ${time(track.pix_sent_at)}` : null,
    track?.photo_state === 'none' && track?.photo_seen_at ? 'foto sumiu' : null,
  ].filter(Boolean);

  return h('div', { className: 'mb-2 rounded-[12px] border border-line bg-surface-sunken/40 px-3 py-2 text-xs desk:mb-3 desk:text-sm' },
    h('div', { className: 'flex flex-wrap items-center gap-1.5' },
      h('span', { className: 'mr-0.5 font-semibold text-ink-muted' }, 'Etapa'),
      cfg.stages.map((s) => h('button', {
        key: s.id, type: 'button', disabled: !canEdit || busy, onClick: () => setStage(s),
        className: `${pill} border-line hover:text-ink`, style: stage?.id === s.id ? on : undefined,
        title: stage?.id === s.id ? 'Etapa atual' : `Mover para ${s.name}`,
      }, s.name)),
      info.length ? h('span', { className: 'ml-auto text-[11px] text-ink-muted' }, info.join(' · ')) : null,
    ),
    h('div', { className: 'mt-1.5 flex flex-wrap items-center gap-1.5' },
      h('span', { className: 'mr-0.5 font-semibold text-ink-muted' }, 'Comportamento'),
      list.map((b) => {
        const m = markOf(b);
        const isOn = m?.status === 'confirmed';
        const isSug = m?.status === 'suggested';
        const title = m ? `${isSug ? 'Sugestão' : 'Marcado'} por ${SOURCE_LABEL[m.source] || m.source} · ${time(m.created_at)}${m.evidence?.motivo ? ` · ${m.evidence.motivo}` : ''}` : 'Clique para marcar';
        return h('span', { key: b.id, className: 'inline-flex items-center gap-0.5' },
          h('button', {
            type: 'button', disabled: !canEdit || busy || m?.status === 'rejected', onClick: () => toggle(b), title,
            className: `${pill} border-line text-ink-muted hover:text-ink disabled:opacity-40`,
            style: isOn ? on : isSug ? suggested : undefined,
          }, isSug ? '✨ ' : null, b.label, isOn && m.source !== 'user' ? h('span', { style: { opacity: 0.75 } }, ` · ${SOURCE_LABEL[m.source]}`) : null),
          isSug && canEdit ? h('button', { type: 'button', onClick: () => reject(m), title: 'Recusar sugestão', className: 'px-1 text-ink-muted hover:text-danger' }, '✕') : null,
        );
      }),
      others.length ? h('span', { className: 'text-[11px] text-ink-muted' }, `· também: ${others.map((b) => b.label).join(', ')}`) : null,
    ),
  );
}
