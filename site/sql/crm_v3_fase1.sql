-- =====================================================================
-- CRM v3 · FASE 1 — contas, números, conectores (PC × servidor) e trava
-- Só ACRESCENTA (tabelas/colunas/funções novas). Não apaga, não renomeia.
-- Pode rodar mais de uma vez.
-- =====================================================================

-- 1) CONECTORES (o do seu PC e o do servidor). O token fica só no conector; aqui vai o hash.
create table if not exists public.crm_connectors (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  kind        text not null check (kind in ('pc', 'server', 'cloud')),
  token_hash  text not null,
  host        text,
  version     text,
  started_at  timestamptz,
  last_seen   timestamptz,
  info        jsonb,
  offline_alerted_at timestamptz,
  created_at  timestamptz not null default now()
);

-- 2) NÚMEROS: "onde roda" + status por número + trava (lease)
do $$
begin
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'crm_instances' and column_name = 'runner') then
    alter table public.crm_instances add column runner text not null default 'server' check (runner in ('pc', 'server', 'cloud'));
    -- números que já existiam continuam no seu PC
    update public.crm_instances set runner = 'pc';
  end if;
end $$;

alter table public.crm_instances
  add column if not exists lease_owner      text,          -- "id-do-conector:id-da-execução" que está rodando o número
  add column if not exists lease_until      timestamptz,   -- trava válida até (renovada a cada 30 s)
  add column if not exists connector_id     uuid references public.crm_connectors(id) on delete set null,
  add column if not exists wa_state         text,          -- starting | connecting | qr | connected | disconnected | logged_out
  add column if not exists wa_qr            text,
  add column if not exists wa_qr_expires_at timestamptz,
  add column if not exists wa_push_name     text,
  add column if not exists wa_error         text,
  add column if not exists wa_last_seen     timestamptz,
  add column if not exists wa_sent_today    int not null default 0,
  add column if not exists wa_alerted_at    timestamptz;

-- 3) TRAVA: um número só roda em UM conector por vez
create or replace function public.crm_claim_instance(p_instance uuid, p_owner text, p_runner text, p_connector uuid, p_ttl_seconds int default 90)
returns boolean language plpgsql security definer set search_path = public as $$
declare ok boolean;
begin
  update public.crm_instances
     set lease_owner = p_owner, lease_until = now() + make_interval(secs => p_ttl_seconds), connector_id = p_connector
   where id = p_instance
     and runner = p_runner
     and (lease_owner is null or lease_owner = p_owner or lease_until < now())
  returning true into ok;
  return coalesce(ok, false);
end $$;

create or replace function public.crm_release_instance(p_instance uuid, p_owner text)
returns void language sql security definer set search_path = public as $$
  update public.crm_instances set lease_owner = null, lease_until = null where id = p_instance and lease_owner = p_owner;
$$;

revoke all on function public.crm_claim_instance(uuid, text, text, uuid, int) from public, anon, authenticated;
revoke all on function public.crm_release_instance(uuid, text) from public, anon, authenticated;
grant execute on function public.crm_claim_instance(uuid, text, text, uuid, int) to service_role;
grant execute on function public.crm_release_instance(uuid, text) to service_role;

-- 4) MÓDULOS POR CONTA (liga/desliga)
create table if not exists public.crm_org_modules (
  org_id     uuid not null references public.crm_organizations(id) on delete cascade,
  module     text not null,
  enabled    boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (org_id, module)
);

-- 5) AVISOS POR CONTA
create table if not exists public.crm_alert_settings (
  org_id             uuid primary key references public.crm_organizations(id) on delete cascade,
  notify_disconnect  boolean not null default true,
  offline_minutes    int not null default 3,
  email_enabled      boolean not null default false,   -- preparado (envio de e-mail entra depois)
  email_to           text,
  updated_at         timestamptz not null default now()
);

-- 6) SEGURANÇA
alter table public.crm_connectors enable row level security;
drop policy if exists donos_leem on public.crm_connectors;
create policy donos_leem on public.crm_connectors for select to authenticated
  using (exists (select 1 from public.crm_members m where m.user_id = auth.uid() and m.role in ('owner', 'admin') and m.active));
grant select on public.crm_connectors to authenticated;

do $$
declare t text;
begin
  foreach t in array array['crm_org_modules', 'crm_alert_settings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists membros_leem on public.%I', t);
    execute format('create policy membros_leem on public.%I for select to authenticated using (public.crm_is_member(org_id))', t);
    execute format('drop policy if exists gestores_alteram on public.%I', t);
    execute format('create policy gestores_alteram on public.%I for all to authenticated using (public.crm_can(org_id, ''org.manage'')) with check (public.crm_can(org_id, ''org.manage''))', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- 7) Atualização ao vivo dos números na tela (para a tela nova de números)
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'crm_instances') then
    alter publication supabase_realtime add table public.crm_instances;
  end if;
end $$;

-- 8) Avisos ligados por padrão em todas as contas
insert into public.crm_alert_settings (org_id) select id from public.crm_organizations on conflict (org_id) do nothing;

notify pgrst, 'reload schema';
