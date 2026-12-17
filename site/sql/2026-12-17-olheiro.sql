-- =====================================================================
-- OLHEIRO (IA local do PC observando as conversas e sugerindo a próxima ação)
-- + MEMÓRIA (o que o histórico mostra + suas lições) + CORREÇÕES do termômetro e do relatório.
-- Tudo nasce DESLIGADO e em modo SUGESTÃO. Não apaga nenhum dado. Pode rodar mais de uma vez.
-- =====================================================================

-- 1) Configurações gerais do Olheiro (uma linha por conta)
create table if not exists public.crm_olheiro_settings (
  org_id             uuid primary key references public.crm_organizations(id) on delete cascade,
  enabled            boolean not null default false,
  prompt             text,                          -- vazio = usa o padrão
  wait_seconds       int not null default 30,       -- espera para juntar mensagens seguidas
  history_count      int not null default 15,       -- quantas mensagens a IA lê
  manual_pause_min   int not null default 30,       -- não age se você respondeu à mão há menos de X min
  flow_repeat_hours  int not null default 12,       -- não repete o mesmo fluxo no mesmo lead antes de X horas
  max_auto_per_day   int not null default 3,        -- máximo de ações automáticas por lead por dia
  analyze_timeout_s  int not null default 60,       -- tempo máximo da análise (a conexão é testada em 10 s)
  audio_enabled      boolean not null default true, -- transcrever áudio no PC (whisper)
  updated_at         timestamptz not null default now()
);

-- 2) Modo por etapa: sugestão (padrão) ou automático acima de um limite de confiança
create table if not exists public.crm_olheiro_stages (
  org_id          uuid not null references public.crm_organizations(id) on delete cascade,
  stage_id        uuid not null references public.crm_behavior_stages(id) on delete cascade,
  mode            text not null default 'suggest' check (mode in ('suggest', 'auto')),
  min_confidence  numeric not null default 0.8 check (min_confidence between 0 and 1),
  updated_at      timestamptz not null default now(),
  primary key (org_id, stage_id)
);

-- 3) Ações possíveis (por etapa; stage_id vazio = vale em todas as etapas)
create table if not exists public.crm_olheiro_actions (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.crm_organizations(id) on delete cascade,
  stage_id         uuid references public.crm_behavior_stages(id) on delete cascade,
  kind             text not null check (kind in ('start_flow', 'move_stage', 'mark_behavior', 'close', 'notify')),
  flow_id          uuid references public.crm_flows(id) on delete cascade,
  target_stage_id  uuid references public.crm_behavior_stages(id) on delete cascade,
  behavior_id      uuid references public.crm_behaviors(id) on delete cascade,
  label            text not null,
  when_text        text not null default '',
  position         int not null default 0,
  active           boolean not null default true,
  created_at       timestamptz not null default now()
);
create index if not exists crm_olheiro_actions_org_idx on public.crm_olheiro_actions (org_id, stage_id);

-- 4) Decisões (cada análise do Olheiro) e correções suas
create table if not exists public.crm_olheiro_decisions (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references public.crm_organizations(id) on delete cascade,
  contact_id           uuid not null references public.crm_contacts(id) on delete cascade,
  conversation_id      uuid references public.crm_conversations(id) on delete cascade,
  stage_id             uuid references public.crm_behavior_stages(id) on delete set null,
  action_id            uuid references public.crm_olheiro_actions(id) on delete set null,
  action_kind          text,
  action_label         text,
  confidence           numeric,
  reason               text,
  alert                text,                         -- aviso curto (ex.: "provável só quer grátis")
  status               text not null default 'suggested'
                       check (status in ('suggested', 'auto', 'applied', 'ignored', 'expired', 'error')),
  error                text,
  corrected_action_id  uuid references public.crm_olheiro_actions(id) on delete set null,
  corrected_label      text,
  correction_note      text,
  corrected_by         uuid,
  corrected_at         timestamptz,
  applied_by           uuid,
  applied_at           timestamptz,
  last_msg_at          timestamptz,                  -- última mensagem do lead que a IA leu
  model                text,
  ms                   int,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
-- trecho das últimas mensagens do lead (só a IA local lê; vira exemplo quando você corrige)
alter table public.crm_olheiro_decisions add column if not exists excerpt text;
create index if not exists crm_olheiro_decisions_org_idx on public.crm_olheiro_decisions (org_id, created_at desc);
create index if not exists crm_olheiro_decisions_contact_idx on public.crm_olheiro_decisions (contact_id, created_at desc);

-- Quando você respondeu à mão por último (o Olheiro não age logo depois disso)
alter table public.crm_lead_tracking add column if not exists manual_reply_at timestamptz;

-- 5) Suas lições para a IA local (Olheiro, termômetro e relatório)
create table if not exists public.crm_ai_lessons (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.crm_organizations(id) on delete cascade,
  area        text not null check (area in ('olheiro', 'termometro', 'relatorio')),
  stage_id    uuid references public.crm_behavior_stages(id) on delete cascade,
  text        text not null,
  active      boolean not null default true,
  created_by  uuid,
  created_at  timestamptz not null default now()
);
create index if not exists crm_ai_lessons_org_idx on public.crm_ai_lessons (org_id, area);

-- 6) Correções do termômetro e do relatório (viram exemplos para a IA errar menos)
create table if not exists public.crm_ai_corrections (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.crm_organizations(id) on delete cascade,
  area           text not null check (area in ('termometro', 'relatorio')),
  contact_id     uuid references public.crm_contacts(id) on delete cascade,
  week_start     date,
  ai_value       text,
  correct_value  text,
  note           text,
  excerpt        text,          -- trecho das últimas mensagens do lead (só a IA local lê)
  created_by     uuid,
  created_at     timestamptz not null default now()
);
create index if not exists crm_ai_corrections_org_idx on public.crm_ai_corrections (org_id, area, created_at desc);

-- Termômetro corrigido à mão (a próxima análise com mensagem nova volta a ser da IA, já com a correção como exemplo)
alter table public.crm_lead_scores add column if not exists corrected_temp text check (corrected_temp in ('quente', 'morno', 'frio'));
alter table public.crm_lead_scores add column if not exists corrected_at timestamptz;
alter table public.crm_lead_scores add column if not exists corrected_by uuid;
drop policy if exists membros_corrigem on public.crm_lead_scores;
create policy membros_corrigem on public.crm_lead_scores for update to authenticated
  using (public.crm_is_member(org_id)) with check (public.crm_is_member(org_id));
grant update (corrected_temp, corrected_at, corrected_by) on public.crm_lead_scores to authenticated;

-- 7) Memória: o que o histórico mostra (o conector do PC recalcula toda noite)
create table if not exists public.crm_olheiro_memory (
  org_id       uuid primary key references public.crm_organizations(id) on delete cascade,
  stats        jsonb not null default '[]'::jsonb,
  text         text,
  computed_at  timestamptz not null default now()
);

-- 8) Segurança: membros leem; configurações só gestor muda; decisões e correções qualquer membro
do $$
declare t text;
begin
  foreach t in array array['crm_olheiro_settings','crm_olheiro_stages','crm_olheiro_actions','crm_ai_lessons','crm_olheiro_memory'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists membros_leem on public.%I', t);
    execute format('create policy membros_leem on public.%I for select to authenticated using (public.crm_is_member(org_id))', t);
    execute format('drop policy if exists gestores_mudam on public.%I', t);
    execute format('create policy gestores_mudam on public.%I for all to authenticated using (public.crm_can(org_id, ''org.manage'')) with check (public.crm_can(org_id, ''org.manage''))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
  foreach t in array array['crm_olheiro_decisions','crm_ai_corrections'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists membros on public.%I', t);
    execute format('create policy membros on public.%I for all to authenticated using (public.crm_is_member(org_id)) with check (public.crm_is_member(org_id))', t);
    execute format('grant select, insert, update on public.%I to authenticated', t);
  end loop;
end $$;

-- 9) Comando novo: "Recalcular memória agora"
alter table public.crm_connector_commands drop constraint if exists crm_connector_commands_command_check;
alter table public.crm_connector_commands add constraint crm_connector_commands_command_check
  check (command in ('logout', 'restart', 'daily_report', 'ai_test', 'ai_score', 'weekly_report', 'ai_cloud_test', 'olheiro_memory'));

-- 10) Ao vivo na tela: a sugestão aparece no chat assim que a IA decide
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'crm_olheiro_decisions') then
    alter publication supabase_realtime add table public.crm_olheiro_decisions;
  end if;
end $$;

-- 11) Duas ações que valem em todas as etapas (só se a conta ainda não tiver nenhuma ação)
insert into public.crm_olheiro_actions (org_id, stage_id, kind, label, when_text, position)
select o.id, null, a.kind, a.label, a.when_text, a.pos
from public.crm_organizations o
cross join (values
  ('notify', 'Me avisar (passar pra mim)', 'dúvida, objeção, negociação ou pedido fora do previsto', 90),
  ('close', 'Encerrar (deixar sem resposta)', 'mensagem sem sentido: emoji solto, figurinha, risada', 91)
) as a(kind, label, when_text, pos)
where not exists (select 1 from public.crm_olheiro_actions x where x.org_id = o.id);

notify pgrst, 'reload schema';
