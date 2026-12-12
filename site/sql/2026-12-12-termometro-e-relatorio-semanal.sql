-- =====================================================================
-- TERMÔMETRO DO LEAD (IA local) e RELATÓRIO SEMANAL. Só análise: nada aqui envia mensagem.
-- Não apaga nenhum dado. Pode rodar mais de uma vez.
-- =====================================================================

-- 1) Termômetro: uma nota por lead (a IA do conector do PC grava; o CRM só lê)
create table if not exists public.crm_lead_scores (
  contact_id   uuid primary key references public.crm_contacts(id) on delete cascade,
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  score        integer not null check (score between 0 and 100),
  temp         text not null check (temp in ('quente', 'morno', 'frio')),
  reason       text,
  model        text,
  last_msg_at  timestamptz,          -- última mensagem do lead que a IA leu
  analyzed_at  timestamptz not null default now()
);
create index if not exists crm_lead_scores_org_idx on public.crm_lead_scores (org_id, temp);

alter table public.crm_lead_scores enable row level security;
drop policy if exists membros_leem on public.crm_lead_scores;
create policy membros_leem on public.crm_lead_scores for select to authenticated using (public.crm_is_member(org_id));
grant select on public.crm_lead_scores to authenticated;

-- liga/desliga o termômetro (só funciona com a IA local ligada)
alter table public.crm_behavior_settings add column if not exists score_enabled boolean not null default true;

-- 2) Relatório semanal: um por semana (segunda-feira = início)
create table if not exists public.crm_weekly_reports (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.crm_organizations(id) on delete cascade,
  week_start  date not null,
  data        jsonb not null,
  created_at  timestamptz not null default now(),
  unique (org_id, week_start)
);
alter table public.crm_weekly_reports enable row level security;
drop policy if exists membros_leem on public.crm_weekly_reports;
create policy membros_leem on public.crm_weekly_reports for select to authenticated using (public.crm_is_member(org_id));
grant select on public.crm_weekly_reports to authenticated;

-- 3) Comandos novos do CRM para o conector: "Analisar de novo" (ai_score) e "Gerar agora" (weekly_report)
alter table public.crm_connector_commands add column if not exists args jsonb;
alter table public.crm_connector_commands drop constraint if exists crm_connector_commands_command_check;
alter table public.crm_connector_commands add constraint crm_connector_commands_command_check
  check (command in ('logout', 'restart', 'daily_report', 'ai_test', 'ai_score', 'weekly_report'));

-- Realtime: o termômetro aparece nas conversas assim que a IA termina
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'crm_lead_scores') then
    alter publication supabase_realtime add table public.crm_lead_scores;
  end if;
end $$;

notify pgrst, 'reload schema';
