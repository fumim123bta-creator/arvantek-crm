// Configuração: etapas, comportamentos, regras automáticas, resumo diário e IA local (desligada).
import { h, Fragment, useState, useEffect, sb, useOrg, useToast, Card, CardHeader, Button, Input, Select, Field, Switch } from './crm.js';
import { useConfig, invalidateConfig } from './data.js';

const RULES = [
  ['', 'Só manual'], ['no_reply', 'Automático: não respondeu em X horas'], ['blocked', 'Automático: foto sumiu (provável bloqueio)'],
  ['returned_2', 'Automático: voltou 2x sem avançar'], ['returned_3', 'Automático: voltou 3x ou mais'],
  ['pix_sent', 'Automático: chave Pix enviada'], ['pix_paid', 'Automático: chave enviada e venda registrada'],
  ['pix_blocked', 'Automático: bloqueou depois da chave'],
];
const KINDS = [['open', 'Em andamento'], ['won', 'Comprou'], ['lost', 'Perdido']];
const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'item';

export function Settings() {
  const { org, can } = useOrg();
  const toast = useToast();
  const { cfg } = useConfig(org.id);
  const [s, setS] = useState(null);
  const [newB, setNewB] = useState({ label: '', stage_id: '' });
  const [newStage, setNewStage] = useState('');
  const admin = can ? can('whatsapp.manage') || can('org.manage') : true;

  useEffect(() => { if (cfg?.settings) setS({ ...cfg.settings, summary_time: String(cfg.settings.summary_time || '23:30').slice(0, 5) }); }, [cfg]);
  if (!cfg || !s) return h('p', { className: 'text-sm text-ink-muted' }, 'Carregando…');

  const save = async (fn, msg) => {
    const { error } = await fn();
    if (error) return toast({ tone: 'warn', title: 'Não foi possível salvar', description: error.message });
    invalidateConfig(org.id);
    toast({ tone: 'success', title: msg || 'Salvo', description: 'O conector usa os novos valores em até 1 minuto.' });
  };
  const set = (k) => (e) => setS({ ...s, [k]: e?.target ? (e.target.type === 'number' ? Number(e.target.value) : e.target.value) : e });
  const saveSettings = () => save(() => sb.from('crm_behavior_settings').upsert({ ...s, org_id: org.id, updated_at: new Date().toISOString() }), 'Configurações salvas');
  const numField = (label, k, hint, step = 1) => h(Field, { label, hint }, (id) => h(Input, { id, type: 'number', min: 0, step, value: s[k] ?? '', onChange: set(k), disabled: !admin }));

  const updStage = (st, patch) => save(() => sb.from('crm_behavior_stages').update(patch).eq('id', st.id));
  const updB = (b, patch) => save(() => sb.from('crm_behaviors').update(patch).eq('id', b.id));
  const addB = () => {
    const label = newB.label.trim();
    if (!label) return;
    save(() => sb.from('crm_behaviors').insert({ org_id: org.id, label, key: `${slug(label)}_${Date.now().toString(36).slice(-4)}`, stage_id: newB.stage_id || null, position: 50 }), 'Comportamento criado');
    setNewB({ label: '', stage_id: newB.stage_id });
  };
  const addStage = () => {
    const name = newStage.trim();
    if (!name) return;
    const pos = Math.max(0, ...cfg.stages.map((x) => x.position)) + 1;
    save(() => sb.from('crm_behavior_stages').insert({ org_id: org.id, name, key: `${slug(name)}_${Date.now().toString(36).slice(-4)}`, position: pos, kind: 'open' }), 'Etapa criada');
    setNewStage('');
  };
  const toggleFlow = (st, flowId) => {
    const ids = new Set(st.flow_ids || []);
    ids.has(flowId) ? ids.delete(flowId) : ids.add(flowId);
    updStage(st, { flow_ids: [...ids] });
  };

  return h(Fragment, null,
    !admin ? h('p', { className: 'mb-4 text-sm text-ink-muted' }, 'Só administradores alteram estas configurações.') : null,

    h(Card, { className: 'mb-4' },
      h(CardHeader, { title: 'Etapas do atendimento', subtitle: 'O lead avança sozinho quando um destes fluxos começa, quando a chave Pix é enviada (Pagamento) ou quando a venda é registrada (Comprou). Você também muda pelo chat.' }),
      h('div', { className: 'space-y-3' }, cfg.stages.map((st) => h('div', { key: st.id, className: 'rounded-[12px] border border-line p-3' },
        h('div', { className: 'grid gap-2 sm:grid-cols-[80px_1fr_180px]' },
          h(Input, { type: 'number', defaultValue: st.position, disabled: !admin, 'aria-label': 'Ordem', onBlur: (e) => Number(e.target.value) !== st.position && updStage(st, { position: Number(e.target.value) }) }),
          h(Input, { defaultValue: st.name, disabled: !admin, 'aria-label': 'Nome da etapa', onBlur: (e) => e.target.value.trim() && e.target.value !== st.name && updStage(st, { name: e.target.value.trim() }) }),
          h(Select, { value: st.kind, disabled: !admin, onChange: (e) => updStage(st, { kind: e.target.value }), 'aria-label': 'Tipo' }, KINDS.map(([v, l]) => h('option', { key: v, value: v }, l)))),
        st.kind === 'open' ? h('div', { className: 'mt-2 flex flex-wrap gap-1.5 text-xs' },
          h('span', { className: 'text-ink-muted' }, 'Fluxos que levam para cá:'),
          cfg.flows.map((f) => {
            const onIt = (st.flow_ids || []).includes(f.id);
            return h('button', { key: f.id, type: 'button', disabled: !admin, onClick: () => toggleFlow(st, f.id), className: 'rounded-full border border-line px-2 py-0.5',
              style: onIt ? { background: 'var(--brand)', borderColor: 'var(--brand)', color: '#fff' } : undefined }, `${f.emoji || ''} ${f.name}`);
          })) : null))),
      admin ? h('div', { className: 'mt-3 flex gap-2' },
        h(Input, { value: newStage, onChange: (e) => setNewStage(e.target.value), placeholder: 'Nova etapa', 'aria-label': 'Nova etapa' }),
        h(Button, { onClick: addStage }, 'Adicionar')) : null),

    h(Card, { className: 'mb-4' },
      h(CardHeader, { title: 'Comportamentos', subtitle: 'Separados das etiquetas normais. Desativar esconde o botão, mas mantém o histórico na análise.' }),
      h('div', { className: 'space-y-2' }, cfg.behaviors.map((b) => h('div', { key: b.id, className: 'grid items-center gap-2 border-b border-line pb-2 sm:grid-cols-[1fr_180px_260px_auto]' },
        h(Input, { defaultValue: b.label, disabled: !admin, 'aria-label': 'Nome', onBlur: (e) => e.target.value.trim() && e.target.value !== b.label && updB(b, { label: e.target.value.trim() }) }),
        h(Select, { value: b.stage_id || '', disabled: !admin, onChange: (e) => updB(b, { stage_id: e.target.value || null }), 'aria-label': 'Etapa' },
          h('option', { value: '' }, 'Todas as etapas'), cfg.stages.map((st) => h('option', { key: st.id, value: st.id }, st.name))),
        h(Select, { value: b.auto_rule || '', disabled: !admin, onChange: (e) => updB(b, { auto_rule: e.target.value || null }), 'aria-label': 'Regra' },
          RULES.map(([v, l]) => h('option', { key: v, value: v }, l))),
        h(Switch, { checked: b.active, disabled: !admin, label: b.active ? 'Ativo' : 'Inativo', onChange: (v) => updB(b, { active: v }) })))),
      admin ? h('div', { className: 'mt-3 grid gap-2 sm:grid-cols-[1fr_200px_auto]' },
        h(Input, { value: newB.label, onChange: (e) => setNewB({ ...newB, label: e.target.value }), placeholder: 'Novo comportamento', 'aria-label': 'Novo comportamento' }),
        h(Select, { value: newB.stage_id, onChange: (e) => setNewB({ ...newB, stage_id: e.target.value }), 'aria-label': 'Etapa do novo' },
          h('option', { value: '' }, 'Todas as etapas'), cfg.stages.map((st) => h('option', { key: st.id, value: st.id }, st.name))),
        h(Button, { onClick: addB }, 'Adicionar')) : null),

    h(Card, { className: 'mb-4' },
      h(CardHeader, { title: 'Detecção automática', subtitle: 'Feita pelo conector do PC.' }),
      h('div', { className: 'grid gap-3 sm:grid-cols-2' },
        numField('"Não respondeu" depois de (horas)', 'no_reply_hours', 'Sem resposta depois da nossa última mensagem.', 0.5),
        numField('Retorno conta depois de (horas sem falar)', 'return_gap_hours', 'Para o contador "voltou Nx".', 0.5),
        h(Field, { label: 'Chave Pix (para detectar "Chave enviada")' }, (id) => h(Input, { id, value: s.pix_key || '', onChange: set('pix_key'), disabled: !admin })),
        numField('Bloqueio depois da chave: janela (minutos)', 'pix_block_window_min', 'Foto sumiu até X min depois da chave = "Aceitou a chave e bloqueou".'),
        numField('Conferir fotos a cada (minutos)', 'photo_check_interval_min', 'Mínimo 10.'),
        numField('Máximo de fotos por rodada', 'photo_check_max_per_round', 'Baixo = mais discreto.'),
        h(Switch, { checked: !!s.photo_check_enabled, disabled: !admin, label: 'Conferir foto de perfil (provável bloqueio)', onChange: set('photo_check_enabled') }),
      )),

    h(Card, { className: 'mb-4' },
      h(CardHeader, { title: 'Análise e resumo diário' }),
      h('div', { className: 'grid gap-3 sm:grid-cols-2' },
        numField('Mínimo de leads para dar veredito', 'min_leads_verdict'),
        numField('Margem do "No limite" (0,2 = 20%)', 'verdict_margin', null, 0.05),
        h(Field, { label: 'Horário do resumo diário' }, (id) => h(Input, { id, type: 'time', value: s.summary_time, onChange: set('summary_time'), disabled: !admin })),
        h(Switch, { checked: !!s.summary_enabled, disabled: !admin, label: 'Gerar resumo diário e notificar', onChange: set('summary_enabled') }),
      )),

    h(Card, { className: 'mb-4' },
      h(CardHeader, { title: 'IA local (preparada, desligada)', subtitle: 'Quando ligada, a IA no seu PC (Ollama ou LM Studio) lê as mensagens de cada etapa e cria SUGESTÕES de comportamento (✨). Elas só contam depois que você confirma no chat.' }),
      h('div', { className: 'grid gap-3 sm:grid-cols-2' },
        h(Field, { label: 'Programa' }, (id) => h(Select, { id, value: s.ai_provider, onChange: set('ai_provider'), disabled: !admin },
          h('option', { value: 'ollama' }, 'Ollama (http://localhost:11434)'), h('option', { value: 'lmstudio' }, 'LM Studio (http://localhost:1234)'))),
        h(Field, { label: 'Endereço' }, (id) => h(Input, { id, value: s.ai_url || '', onChange: set('ai_url'), disabled: !admin })),
        h(Field, { label: 'Modelo', hint: 'Ex.: llama3.1:8b, qwen2.5:7b' }, (id) => h(Input, { id, value: s.ai_model || '', onChange: set('ai_model'), disabled: !admin })),
        h(Switch, { checked: !!s.ai_enabled, disabled: !admin || !s.ai_model, label: 'Ligar sugestões da IA', onChange: set('ai_enabled') }),
      )),

    admin ? h('div', { className: 'flex justify-end' }, h(Button, { variant: 'primary', onClick: saveSettings }, 'Salvar configurações')) : null,
  );
}
