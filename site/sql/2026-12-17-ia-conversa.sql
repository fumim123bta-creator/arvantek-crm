-- =====================================================================
-- CONVERSA COM A IA LOCAL + QUEDAS DOS NÚMEROS + ANOTAÇÕES + SUGESTÕES DA IA
-- Só a IA local do seu PC lê e responde. Nada aqui envia mensagem a lead.
-- Não apaga nenhum dado. Pode rodar mais de uma vez.
-- =====================================================================

-- 1) Histórico de estado de cada número (conectou, caiu, desconectou)
create table if not exists public.crm_instance_events (
  id           bigint generated always as identity primary key,
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  instance_id  uuid not null references public.crm_instances(id) on delete cascade,
  state        text not null,          -- connected | disconnected | logged_out
  prev_state   text,
  error        text,
  manual       boolean not null default false,   -- você desconectou pelo CRM
  at           timestamptz not null default now()
);
create index if not exists crm_instance_events_idx on public.crm_instance_events (org_id, instance_id, at desc);

-- 2) Quedas (número deslogado sem você pedir) + análise da IA local
create table if not exists public.crm_number_incidents (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  instance_id  uuid references public.crm_instances(id) on delete set null,
  number_name  text,
  down_at      timestamptz not null default now(),
  back_at      timestamptz,             -- quando voltou a conectar
  error        text,
  stats        jsonb,                   -- números calculados (mensagens, bloqueios, ritmo...)
  ai_text      text,                    -- comentário da IA local
  status       text not null default 'pending' check (status in ('pending', 'done', 'error')),
  note         text,                    -- sua observação
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists crm_number_incidents_idx on public.crm_number_incidents (org_id, down_at desc);

-- 3) Conversa com a IA local
create table if not exists public.crm_ai_chat (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  role         text not null check (role in ('user', 'assistant')),
  text         text not null,
  status       text not null default 'done' check (status in ('pending', 'thinking', 'done', 'error')),
  error        text,
  model        text,
  ms           int,
  created_by   uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists crm_ai_chat_idx on public.crm_ai_chat (org_id, created_at desc);

-- 4) Anotações da operação (o que o sistema não tem como saber: estoque de números, campanha caiu...)
create table if not exists public.crm_ai_notes (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  text         text not null,
  source       text not null default 'user' check (source in ('user', 'chat')),
  active       boolean not null default true,
  created_by   uuid,
  created_at   timestamptz not null default now()
);
create index if not exists crm_ai_notes_idx on public.crm_ai_notes (org_id, created_at desc);

-- 5) Sugestões da IA (lição, funil novo, áudio novo, ajuste...) — você aprova ou recusa
create table if not exists public.crm_ai_proposals (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  kind         text not null check (kind in ('lesson', 'flow', 'audio', 'adjust', 'other')),
  area         text check (area in ('olheiro', 'termometro', 'relatorio')),   -- só para lição
  title        text not null,
  body         text not null,           -- a lição, o roteiro do funil ou do áudio, o ajuste
  reason       text,                    -- por que (com números)
  status       text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_by   uuid,                    -- vazio com status approved = aprovada sozinha
  decided_at   timestamptz,
  lesson_id    uuid references public.crm_ai_lessons(id) on delete set null,
  created_at   timestamptz not null default now()
);
create index if not exists crm_ai_proposals_idx on public.crm_ai_proposals (org_id, status, created_at desc);

-- 6) Configurações da IA conversando (uma linha por conta)
create table if not exists public.crm_ai_assistant_settings (
  org_id                uuid primary key references public.crm_organizations(id) on delete cascade,
  proposals_enabled     boolean not null default true,    -- a IA procura melhorias 1x por dia (só análise)
  auto_approve_lessons  boolean not null default false,   -- aprovar lições sozinha (você liga quando confiar)
  last_proposals_at     timestamptz,
  updated_at            timestamptz not null default now()
);

-- 7) Segurança: só quem gerencia a conta vê e usa (são dados do negócio)
do $$
declare t text;
begin
  foreach t in array array['crm_ai_chat','crm_ai_notes','crm_ai_proposals','crm_ai_assistant_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists gestores on public.%I', t);
    execute format('create policy gestores on public.%I for all to authenticated using (public.crm_can(org_id, ''org.manage'')) with check (public.crm_can(org_id, ''org.manage''))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
  foreach t in array array['crm_instance_events','crm_number_incidents'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists membros_leem on public.%I', t);
    execute format('create policy membros_leem on public.%I for select to authenticated using (public.crm_is_member(org_id))', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;
-- sua observação na queda (só a coluna note)
drop policy if exists gestores_anotam on public.crm_number_incidents;
create policy gestores_anotam on public.crm_number_incidents for update to authenticated
  using (public.crm_can(org_id, 'org.manage')) with check (public.crm_can(org_id, 'org.manage'));
grant update (note, updated_at) on public.crm_number_incidents to authenticated;

-- 8) Comandos novos: "Procurar melhorias agora" e "Analisar queda de novo"
alter table public.crm_connector_commands drop constraint if exists crm_connector_commands_command_check;
alter table public.crm_connector_commands add constraint crm_connector_commands_command_check
  check (command in ('logout', 'restart', 'daily_report', 'ai_test', 'ai_score', 'weekly_report', 'ai_cloud_test',
                     'olheiro_memory', 'ai_proposals', 'incident_analyze'));

-- 9) Ao vivo na tela
do $$
declare t text;
begin
  foreach t in array array['crm_ai_chat','crm_ai_proposals','crm_number_incidents'] loop
    if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
