// Análise: compraram × não compraram, por comportamento, com veredito pelo custo por lead.
import { h, Fragment, useState, useEffect, useMemo, sb, useOrg, Card, CardHeader, Button, Input, Badge } from './crm.js';
import { useConfig, fetchAll, fetchIn, localYmd, addDays, dayStart, money, pct, num } from './data.js';

const PERIODS = [
  { key: 'today', label: 'Hoje' }, { key: 'yesterday', label: 'Ontem' },
  { key: '7d', label: '7 dias' }, { key: '30d', label: '30 dias' }, { key: 'custom', label: 'Personalizado' },
];

function range(key, tz, from, to) {
  const today = localYmd(tz);
  if (key === 'today') return [today, today];
  if (key === 'yesterday') return [addDays(today, -1), addDays(today, -1)];
  if (key === '7d') return [addDays(today, -6), today];
  if (key === '30d') return [addDays(today, -29), today];
  return [from || today, to || from || today];
}

async function loadAnalysis(orgId, tz, fromDay, toDay) {
  const start = dayStart(tz, fromDay);
  const end = dayStart(tz, addDays(toDay, 1));
  const leads = await fetchAll(() => sb.from('crm_contacts').select('id,trash').eq('org_id', orgId).eq('is_test', false).gte('created_at', start).lt('created_at', end).order('created_at'));
  const ids = leads.map((l) => l.id);
  const [marks, tracks, sales, cats, spends] = await Promise.all([
    fetchIn(ids, 150, (part) => sb.from('crm_lead_behaviors').select('contact_id,behavior_id,source').in('contact_id', part).eq('status', 'confirmed')),
    fetchIn(ids, 150, (part) => sb.from('crm_lead_tracking').select('contact_id,stage_id,trash_reason_id').in('contact_id', part)),
    fetchIn(ids, 150, (part) => sb.from('crm_sales').select('contact_id,amount').in('contact_id', part)),
    fetchAll(() => sb.from('crm_expense_categories').select('id,is_ads').eq('org_id', orgId)),
    fetchAll(() => sb.from('crm_expenses').select('amount,category_id').eq('org_id', orgId).gte('spent_at', fromDay).lte('spent_at', toDay)),
  ]);
  const ads = new Set(cats.filter((c) => c.is_ads).map((c) => c.id));
  return { leads, marks, tracks, sales, spend: spends.filter((e) => ads.has(e.category_id)).reduce((s, e) => s + Number(e.amount), 0) };
}

function verdictOf(n, rpl, cpl, settings) {
  const min = Number(settings?.min_leads_verdict ?? 40);
  const margin = Number(settings?.verdict_margin ?? 0.2);
  if (n < min) return { label: `Poucos dados (${n}/${min})`, tone: 'neutral' };
  if (!cpl) return rpl > 0 ? { label: 'Vale a pena', tone: 'success' } : { label: 'Sem venda', tone: 'neutral' };
  if (rpl > cpl * (1 + margin)) return { label: 'Vale a pena', tone: 'success' };
  if (rpl >= cpl * (1 - margin)) return { label: 'No limite', tone: 'warn' };
  return { label: 'Prejuízo – cortar', tone: 'danger' };
}

export function Analysis() {
  const { org } = useOrg();
  const tz = org.timezone || 'America/Sao_Paulo';
  const { cfg, error: cfgError } = useConfig(org.id);
  const [period, setPeriod] = useState('7d');
  const [from, setFrom] = useState(localYmd(tz));
  const [to, setTo] = useState(localYmd(tz));
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [fromDay, toDay] = range(period, tz, from, to);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    loadAnalysis(org.id, tz, fromDay, toDay)
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [org.id, tz, fromDay, toDay]);

  const result = useMemo(() => {
    if (!data || !cfg) return null;
    const revenueBy = new Map();
    for (const s of data.sales) revenueBy.set(s.contact_id, (revenueBy.get(s.contact_id) || 0) + Number(s.amount));
    const leadIds = data.leads.map((l) => l.id);
    const buyers = new Set(leadIds.filter((id) => revenueBy.has(id)));
    const totalRevenue = [...revenueBy.values()].reduce((a, b) => a + b, 0);
    const nLeads = leadIds.length;
    const cpl = nLeads && data.spend ? data.spend / nLeads : 0;

    const byBehavior = new Map();
    for (const m of data.marks) {
      if (!byBehavior.has(m.behavior_id)) byBehavior.set(m.behavior_id, new Set());
      byBehavior.get(m.behavior_id).add(m.contact_id);
    }
    const marked = new Set(data.marks.map((m) => m.contact_id));
    const reasonOf = new Map(data.tracks.map((t) => [t.contact_id, t.trash_reason_id]));
    const rowFor = (label, set, extra = {}) => {
      const n = set.size;
      let bought = 0, revenue = 0;
      for (const id of set) { if (buyers.has(id)) bought += 1; revenue += revenueBy.get(id) || 0; }
      const rpl = n ? revenue / n : 0;
      return { label, n, bought, conv: n ? bought / n : 0, revenue, rpl, verdict: verdictOf(n, rpl, cpl, cfg.settings), ...extra };
    };
    const groups = [
      ...cfg.stages.map((s) => ({ title: s.name, items: cfg.behaviors.filter((b) => b.stage_id === s.id) })),
      { title: 'Geral', items: cfg.behaviors.filter((b) => !b.stage_id) },
    ].map((g) => ({ title: g.title, rows: g.items.filter((b) => b.active || byBehavior.has(b.id)).map((b) => rowFor(b.label, byBehavior.get(b.id) || new Set(), { auto: !!b.auto_rule })) }))
      .filter((g) => g.rows.length);
    const extras = [
      rowFor('LIXO sem motivo', new Set(data.leads.filter((l) => l.trash && !reasonOf.get(l.id)).map((l) => l.id))),
      rowFor('Nenhum comportamento marcado', new Set(leadIds.filter((id) => !marked.has(id)))),
    ];

    // perfil: compraram × não compraram
    const nonBuyers = leadIds.filter((id) => !buyers.has(id));
    const profile = (ids) => {
      const set = new Set(ids);
      return cfg.behaviors.map((b) => {
        const s = byBehavior.get(b.id);
        let c = 0; if (s) for (const id of s) if (set.has(id)) c += 1;
        return { label: b.label, count: c, share: ids.length ? c / ids.length : 0 };
      }).filter((x) => x.count > 0).sort((a, b) => b.share - a.share).slice(0, 8);
    };
    return {
      nLeads, buyers: buyers.size, revenue: totalRevenue, spend: data.spend, cpl,
      roas: data.spend ? totalRevenue / data.spend : null, profit: totalRevenue - data.spend,
      groups, extras, profileBuyers: profile([...buyers]), profileNon: profile(nonBuyers), nNon: nonBuyers.length,
    };
  }, [data, cfg]);

  const stat = (label, value, hint) => h('div', { className: 'rounded-[12px] bg-surface-sunken/60 px-3 py-2.5' },
    h('p', { className: 'num text-base font-bold desk:text-lg' }, value),
    h('p', { className: 'text-[11px] text-ink-muted desk:text-xs' }, label), hint ? h('p', { className: 'text-[10px] text-ink-muted' }, hint) : null);

  const table = (rows, cpl) => h('div', { className: 'overflow-x-auto' },
    h('table', { className: 'w-full min-w-[720px] text-left text-xs desk:text-sm' },
      h('thead', null, h('tr', { className: 'text-[11px] uppercase tracking-wide text-ink-muted' },
        ['Comportamento', 'Leads', 'Compraram', 'Conversão', 'Faturamento', 'Fat./lead', 'Custo/lead', 'Veredito'].map((c, i) => h('th', { key: c, className: `px-2 py-2 font-semibold ${i ? 'text-right' : ''}` }, c)))),
      h('tbody', null, rows.map((r) => h('tr', { key: r.label, className: 'border-t border-line' },
        h('td', { className: 'px-2 py-2 font-medium text-ink' }, r.label, r.auto ? h('span', { className: 'text-[10px] text-ink-muted' }, ' (auto)') : null),
        h('td', { className: 'num px-2 py-2 text-right' }, r.n),
        h('td', { className: 'num px-2 py-2 text-right' }, r.bought),
        h('td', { className: 'num px-2 py-2 text-right' }, r.n ? pct(r.conv) : '—'),
        h('td', { className: 'num px-2 py-2 text-right' }, money(r.revenue)),
        h('td', { className: 'num px-2 py-2 text-right' }, r.n ? money(r.rpl) : '—'),
        h('td', { className: 'num px-2 py-2 text-right' }, cpl ? money(cpl) : '—'),
        h('td', { className: 'px-2 py-2 text-right' }, r.n ? h(Badge, { tone: r.verdict.tone }, r.verdict.label) : h('span', { className: 'text-ink-muted' }, '—')),
      )))));

  const profileList = (title, total, list, tone) => h(Card, null,
    h(CardHeader, { title, subtitle: `${total} lead${total === 1 ? '' : 's'} no período` }),
    list.length ? h('ul', { className: 'space-y-2' }, list.map((x) => h('li', { key: x.label },
      h('div', { className: 'flex justify-between text-xs desk:text-sm' }, h('span', null, x.label), h('span', { className: 'num text-ink-muted' }, `${pct(x.share)} · ${x.count}`)),
      h('div', { className: 'mt-1 h-1.5 overflow-hidden rounded-full bg-surface-sunken' },
        h('div', { style: { width: `${Math.max(2, x.share * 100)}%`, height: '100%', background: tone } }))))) :
      h('p', { className: 'text-sm text-ink-muted' }, 'Nenhum comportamento marcado nesse grupo.'));

  return h(Fragment, null,
    h(Card, { className: 'mb-4' },
      h('div', { className: 'flex flex-wrap items-end gap-2' },
        PERIODS.map((p) => h(Button, { key: p.key, size: 'sm', variant: period === p.key ? 'primary' : 'ghost', onClick: () => setPeriod(p.key) }, p.label)),
        period === 'custom' ? h(Fragment, null,
          h(Input, { type: 'date', value: from, onChange: (e) => setFrom(e.target.value), className: 'w-auto', 'aria-label': 'De' }),
          h(Input, { type: 'date', value: to, onChange: (e) => setTo(e.target.value), className: 'w-auto', 'aria-label': 'Até' })) : null,
        h('span', { className: 'ml-auto text-xs text-ink-muted' }, loading ? 'Carregando…' : `${fromDay.split('-').reverse().join('/')} a ${toDay.split('-').reverse().join('/')}`)),
    ),
    cfgError || error ? h('p', { className: 'mb-4 rounded-[12px] border border-warn/30 bg-warn/5 px-4 py-3 text-sm text-warn' }, cfgError || error) : null,
    result ? h(Fragment, null,
      h('div', { className: 'mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8' },
        stat('leads', result.nLeads), stat('compraram', result.buyers), stat('conversão', result.nLeads ? pct(result.buyers / result.nLeads) : '—'),
        stat('faturamento', money(result.revenue)), stat('gasto com anúncio', money(result.spend)), stat('custo por lead', result.cpl ? money(result.cpl) : '—'),
        stat('ROAS', result.roas != null ? num(result.roas) : '—'), stat('lucro', money(result.profit))),
      h(Card, { className: 'mb-4' },
        h(CardHeader, { title: 'Por comportamento', subtitle: 'Leads que chegaram no período. Faturamento = tudo o que esses leads já compraram. Veredito: faturamento por lead comparado ao custo por lead.' }),
        result.groups.map((g) => h('div', { key: g.title, className: 'mb-4' },
          h('p', { className: 'mb-1 text-xs font-bold uppercase tracking-wide text-brand-cyan' }, g.title), table(g.rows, result.cpl))),
        h('p', { className: 'mb-1 text-xs font-bold uppercase tracking-wide text-brand-cyan' }, 'Outros'), table(result.extras, result.cpl)),
      h('div', { className: 'grid gap-4 md:grid-cols-2' },
        profileList('Perfil de quem COMPROU', result.buyers, result.profileBuyers, 'var(--success, #35C28E)'),
        profileList('Perfil de quem NÃO comprou', result.nNon, result.profileNon, 'var(--danger, #E5484D)')),
    ) : !error ? h('p', { className: 'text-sm text-ink-muted' }, 'Carregando…') : null,
  );
}
