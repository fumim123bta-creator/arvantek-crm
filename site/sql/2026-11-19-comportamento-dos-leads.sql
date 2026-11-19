-- =====================================================================
-- CLASSIFICAÇÃO DE COMPORTAMENTO DOS LEADS
-- Só CRIA tabelas novas (prefixo crm_) e preenche a lista padrão.
-- Não altera, não apaga e não renomeia nenhuma tabela ou dado existente.
-- Pode rodar mais de uma vez sem duplicar nada.
-- =====================================================================

-- 1) ETAPAS DO ATENDIMENTO (editáveis)
create table if not exists public.crm_behavior_stages (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.crm_organizations(id) on delete cascade,
  key        text not null,
  name       text not null,
  position   int  not null default 0,
  kind       text not null default 'open' check (kind in ('open', 'won', 'lost')),
  flow_ids   uuid[] not null default '{}',   -- fluxos que, ao começar, levam o lead para esta etapa
  created_at timestamptz not null default now(),
  unique (org_id, key)
);

-- 2) COMPORTAMENTOS (separados das etiquetas normais)
create table if not exists public.crm_behaviors (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.crm_organizations(id) on delete cascade,
  stage_id   uuid references public.crm_behavior_stages(id) on delete set null,  -- vazio = vale para todas as etapas
  key        text not null,
  label      text not null,
  position   int  not null default 0,
  auto_rule  text,     -- regra automática do conector (no_reply, blocked, returned_2, returned_3, pix_sent, pix_paid, pix_blocked)
  active     boolean not null default true,
  created_at timestamptz not null default now(),
  unique (org_id, key)
);

-- 3) MARCAÇÕES (quem marcou: você, o automático ou a IA)
create table if not exists public.crm_lead_behaviors (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.crm_organizations(id) on delete cascade,
  contact_id      uuid not null references public.crm_contacts(id) on delete cascade,
  behavior_id     uuid not null references public.crm_behaviors(id) on delete cascade,
  stage_id        uuid references public.crm_behavior_stages(id) on delete set null,
  conversation_id uuid references public.crm_conversations(id) on delete set null,
  source          text not null default 'user' check (source in ('user', 'auto', 'ai')),
  status          text not null default 'confirmed' check (status in ('confirmed', 'suggested', 'rejected')),
  marked_by       uuid default auth.uid(),
  confidence      numeric,
  evidence        jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists crm_lead_behaviors_unico
  on public.crm_lead_behaviors (contact_id, behavior_id);
create index if not exists crm_lead_behaviors_org_data
  on public.crm_lead_behaviors (org_id, created_at);

-- 4) ACOMPANHAMENTO DO LEAD (etapa atual, retornos, chave Pix, foto, motivo do lixo)
create table if not exists public.crm_lead_tracking (
  contact_id        uuid primary key references public.crm_contacts(id) on delete cascade,
  org_id            uuid not null references public.crm_organizations(id) on delete cascade,
  stage_id          uuid references public.crm_behavior_stages(id) on delete set null,
  stage_at          timestamptz,
  return_count      int not null default 0,
  last_return_at    timestamptz,
  pix_sent_at       timestamptz,
  photo_state       text,          -- has | none | unknown
  photo_seen_at     timestamptz,   -- última vez que a foto estava visível
  photo_checked_at  timestamptz,
  trash_reason_id   uuid references public.crm_behaviors(id) on delete set null,
  trash_reason_at   timestamptz,
  updated_at        timestamptz not null default now()
);
create index if not exists crm_lead_tracking_org_stage on public.crm_lead_tracking (org_id, stage_id);

-- 5) CONFIGURAÇÕES
create table if not exists public.crm_behavior_settings (
  org_id                    uuid primary key references public.crm_organizations(id) on delete cascade,
  no_reply_hours            numeric not null default 6,
  return_gap_hours          numeric not null default 2,
  pix_key                   text,
  pix_block_window_min      int not null default 60,
  photo_check_enabled       boolean not null default true,
  photo_check_interval_min  int not null default 30,
  photo_check_max_per_round int not null default 20,
  min_leads_verdict         int not null default 40,
  verdict_margin            numeric not null default 0.2,
  summary_enabled           boolean not null default true,
  summary_time              time not null default '23:30',
  ai_enabled                boolean not null default false,
  ai_provider               text not null default 'ollama',
  ai_url                    text not null default 'http://localhost:11434',
  ai_model                  text,
  updated_at                timestamptz not null default now()
);

-- 6) RESUMOS DIÁRIOS
create table if not exists public.crm_daily_reports (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.crm_organizations(id) on delete cascade,
  day        date not null,
  data       jsonb not null,
  created_at timestamptz not null default now(),
  unique (org_id, day)
);

-- 7) SEGURANÇA: só membros da organização enxergam/alteram (mesma regra do resto do CRM)
do $$
declare t text;
begin
  foreach t in array array['crm_behavior_stages','crm_behaviors','crm_lead_behaviors','crm_lead_tracking','crm_behavior_settings','crm_daily_reports'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists membros on public.%I', t);
    execute format('create policy membros on public.%I for all to authenticated using (public.crm_is_member(org_id)) with check (public.crm_is_member(org_id))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- 8) Atualização ao vivo na tela (Realtime)
do $$
declare t text;
begin
  foreach t in array array['crm_lead_behaviors','crm_lead_tracking','crm_daily_reports'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- 9) LISTA PADRÃO (para cada organização; não duplica se já existir)
insert into public.crm_behavior_stages (org_id, key, name, position, kind, flow_ids)
select o.id, s.key, s.name, s.pos, s.kind,
       coalesce((select array_agg(f.id) from public.crm_flows f where f.org_id = o.id and f.name = any (s.flows)), '{}')
from public.crm_organizations o
cross join (values
  ('boas_vindas', 'Boas-vindas',       1, 'open', array['Parte 1', 'Parte 2']),
  ('tabela',      'Tabela de preços',  2, 'open', array['Chamada', 'Pacote']),
  ('pagamento',   'Pagamento',         3, 'open', array['Pix']),
  ('comprou',     'Comprou',           4, 'won',  array[]::text[]),
  ('perdido',     'Perdido',           5, 'lost', array[]::text[])
) as s(key, name, pos, kind, flows)
on conflict (org_id, key) do nothing;

insert into public.crm_behaviors (org_id, stage_id, key, label, position, auto_rule)
select o.id, st.id, b.key, b.label, b.pos, b.rule
from public.crm_organizations o
cross join (values
  (null,          'provavel_bloqueio',   'Provável bloqueio',             0, 'blocked'),
  ('boas_vindas', 'respondeu_normal',    'Respondeu normal',              1, null),
  ('boas_vindas', 'nao_respondeu',       'Não respondeu',                 2, 'no_reply'),
  ('boas_vindas', 'bloqueou_foto',       'Bloqueou (foto sumiu)',         3, null),
  ('boas_vindas', 'voltou_2x',           'Voltou 2x sem avançar',         4, 'returned_2'),
  ('boas_vindas', 'voltou_3x',           'Voltou 3x+ (só enchendo)',      5, 'returned_3'),
  ('tabela',      'pediu_mais_caro',     'Pediu o mais caro',             1, null),
  ('tabela',      'pediu_mais_barato',   'Pediu o mais barato',           2, null),
  ('tabela',      'pediu_gratis',        'Pediu grátis',                  3, null),
  ('tabela',      'pediu_desconto',      'Pediu desconto',                4, null),
  ('tabela',      'receber_antes',       'Quer receber antes de pagar',   5, null),
  ('tabela',      'sumiu_tabela',        'Sumiu depois da tabela',        6, 'no_reply'),
  ('pagamento',   'chave_enviada',       'Chave enviada',                 0, 'pix_sent'),
  ('pagamento',   'chave_pagou',         'Aceitou a chave e pagou',       1, 'pix_paid'),
  ('pagamento',   'chave_bloqueou',      'Aceitou a chave e bloqueou',    2, 'pix_blocked'),
  ('pagamento',   'chave_sumiu',         'Aceitou a chave e sumiu',       3, 'no_reply')
) as b(stage_key, key, label, pos, rule)
left join public.crm_behavior_stages st on st.org_id = o.id and st.key = b.stage_key
on conflict (org_id, key) do nothing;

-- chave Pix inicial = a que o fluxo "Pix" já envia (você pode trocar depois na tela de configuração)
insert into public.crm_behavior_settings (org_id, pix_key)
select o.id, '14959765357' from public.crm_organizations o
on conflict (org_id) do nothing;

notify pgrst, 'reload schema';
