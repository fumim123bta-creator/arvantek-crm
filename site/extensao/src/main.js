// Extensão do CRM Arvantek: classificação de comportamento dos leads.
// O site carrega este arquivo e encaixa os componentes em pontos fixos (ArvSlot).
import { h, useState, PageHeader, Button, useOrg } from './crm.js';
import { ChatBar } from './ChatBar.js';
import { TrashReason, onTrash } from './Trash.js';
import { Analysis } from './Analysis.js';
import { Reports } from './Reports.js';
import { Settings } from './Settings.js';

const TABS = [['analise', 'Análise'], ['resumo', 'Resumo diário'], ['config', 'Configurações']];

function Page() {
  const { org } = useOrg();
  const [tab, setTab] = useState(() => {
    try { return localStorage.getItem('arv-comportamento-aba') || 'analise'; } catch { return 'analise'; }
  });
  const go = (t) => { setTab(t); try { localStorage.setItem('arv-comportamento-aba', t); } catch { /* ok */ } };
  if (!org?.real) return h('p', { className: 'p-6 text-sm text-ink-muted' }, 'Disponível na sua organização real.');
  return h('div', null,
    h(PageHeader, { title: 'Comportamento dos leads', subtitle: 'Quem comprou × quem não comprou: que tipo de lead vale a pena atender.' }),
    h('div', { className: 'mb-4 flex flex-wrap gap-2' }, TABS.map(([k, l]) => h(Button, { key: k, size: 'sm', variant: tab === k ? 'primary' : 'ghost', onClick: () => go(k) }, l))),
    tab === 'analise' ? h(Analysis) : tab === 'resumo' ? h(Reports) : h(Settings),
  );
}

export default {
  chatBar: ChatBar,
  trashReason: TrashReason,
  page: Page,
  onTrash,
};
