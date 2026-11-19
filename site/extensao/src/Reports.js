// Resumos diários gerados pelo conector (no horário configurado).
import { h, Fragment, useState, useEffect, useCallback, sb, useOrg, useToast, Card, CardHeader, Button } from './crm.js';
import { money, pct, num, time } from './data.js';

export function Reports() {
  const { org } = useOrg();
  const toast = useToast();
  const [list, setList] = useState(null);
  const [sel, setSel] = useState(null);

  const load = useCallback(async () => {
    const { data, error } = await sb.from('crm_daily_reports').select('*').eq('org_id', org.id).order('day', { ascending: false }).limit(60);
    if (error) return toast({ tone: 'warn', title: 'Resumos indisponíveis', description: error.message });
    setList(data || []);
    setSel((s) => (s && data.find((r) => r.id === s.id)) || data?.[0] || null);
  }, [org.id, toast]);

  useEffect(() => {
    load();
    const ch = sb.channel(`arv-resumos-${org.id}-${Math.random().toString(36).slice(2)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'crm_daily_reports', filter: `org_id=eq.${org.id}` }, load).subscribe();
    return () => { sb.removeChannel(ch); };
  }, [org.id, load]);

  const generate = async () => {
    const { error } = await sb.from('crm_connector_commands').insert({ org_id: org.id, command: 'daily_report' });
    toast(error ? { tone: 'warn', title: 'Não foi possível pedir', description: error.message }
      : { tone: 'info', title: 'Pedido enviado ao conector', description: 'O resumo de hoje (até agora) aparece aqui em alguns segundos. O conector do PC precisa estar ligado.' });
  };

  const d = sel?.data;
  const kv = (label, value) => h('div', { className: 'rounded-[12px] bg-surface-sunken/60 px-3 py-2.5' },
    h('p', { className: 'num text-base font-bold desk:text-lg' }, value), h('p', { className: 'text-[11px] text-ink-muted desk:text-xs' }, label));

  return h('div', { className: 'grid gap-4 md:grid-cols-[220px_1fr]' },
    h(Card, { padded: false },
      h('div', { className: 'flex items-center justify-between border-b border-line px-4 py-3' },
        h('span', { className: 'text-sm font-semibold' }, 'Dias'), h(Button, { size: 'sm', variant: 'ghost', onClick: generate }, 'Gerar hoje')),
      !list ? h('p', { className: 'p-4 text-sm text-ink-muted' }, 'Carregando…') :
        list.length ? h('ul', null, list.map((r) => h('li', { key: r.id },
          h('button', { type: 'button', onClick: () => setSel(r), className: 'block w-full border-b border-line px-4 py-2.5 text-left text-sm hover:bg-surface-sunken/60', style: sel?.id === r.id ? { background: 'var(--surface-sunken)' } : undefined },
            h('span', { className: 'block font-semibold' }, r.day.split('-').reverse().join('/')),
            h('span', { className: 'block text-xs text-ink-muted' }, `${r.data.leads} leads · ${r.data.sales} vendas · ${money(r.data.revenue)}`))))) :
          h('p', { className: 'p-4 text-sm text-ink-muted' }, 'Nenhum resumo ainda. O conector gera um por dia no horário configurado.')),
    d ? h(Card, null,
      h(CardHeader, { title: `Resumo de ${sel.day.split('-').reverse().join('/')}`, subtitle: `Gerado em ${time(d.generated_at)}` }),
      h('div', { className: 'mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4' },
        kv('leads', d.leads), kv('vendas', d.sales), kv('faturamento', money(d.revenue)), kv('gasto com anúncio', money(d.spend)),
        kv('lucro', money(d.profit)), kv('ROAS', d.roas != null ? num(d.roas) : '—'), kv('custo por lead', d.cost_per_lead ? money(d.cost_per_lead) : '—'),
        kv('mais travaram em', d.stuck_stage ? `${d.stuck_stage.name} (${d.stuck_stage.leads})` : '—')),
      h('p', { className: 'mb-1 text-xs font-bold uppercase tracking-wide text-brand-cyan' }, 'Leads do dia por etapa'),
      h('div', { className: 'mb-4 flex flex-wrap gap-2 text-sm' }, Object.entries(d.leads_by_stage || {}).map(([k, v]) =>
        h('span', { key: k, className: 'rounded-full border border-line px-2.5 py-1' }, `${k}: `, h('b', { className: 'num' }, v)))),
      h('p', { className: 'mb-1 text-xs font-bold uppercase tracking-wide text-brand-cyan' }, 'Comportamentos do dia'),
      Object.keys(d.behaviors || {}).length ? h('table', { className: 'mb-4 w-full text-left text-sm' },
        h('tbody', null, Object.entries(d.behaviors).sort((a, b) => b[1].leads - a[1].leads).map(([k, b]) => h('tr', { key: k, className: 'border-t border-line' },
          h('td', { className: 'py-1.5' }, b.label), h('td', { className: 'num py-1.5 text-right' }, `${b.leads} leads`),
          h('td', { className: 'num py-1.5 text-right' }, `${b.bought} compraram`), h('td', { className: 'num py-1.5 text-right' }, pct(b.conversion)))))) :
        h('p', { className: 'mb-4 text-sm text-ink-muted' }, 'Nenhum comportamento marcado nesse dia.'),
      h('p', { className: 'mb-1 text-xs font-bold uppercase tracking-wide text-brand-cyan' }, 'Por origem'),
      h('table', { className: 'w-full text-left text-sm' }, h('tbody', null, Object.entries(d.origins || {}).map(([k, o]) => h('tr', { key: k, className: 'border-t border-line' },
        h('td', { className: 'py-1.5' }, k), h('td', { className: 'num py-1.5 text-right' }, `${o.leads} leads`),
        h('td', { className: 'num py-1.5 text-right' }, `${o.buyers} compraram`), h('td', { className: 'num py-1.5 text-right' }, money(o.revenue)))))),
    ) : h(Card, null, h('p', { className: 'text-sm text-ink-muted' }, 'Escolha um dia.')),
  );
}
