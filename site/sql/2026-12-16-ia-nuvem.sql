-- =====================================================================
-- IA NA NUVEM (chave de API da OpenAI, Anthropic ou Google) para os blocos
-- "IA responde" e "IA orquestradora" dos fluxos. Não apaga nenhum dado. Pode rodar mais de uma vez.
-- A CHAVE fica em crm_ai_secrets: ninguém do site consegue LER (sem política de leitura);
-- o site só grava pela função crm_set_ai_key (confere se é gestor). Quem lê é o conector (chave secreta).
-- =====================================================================

-- 1) Configuração visível (sem a chave)
create table if not exists public.crm_ai_settings (
  org_id       uuid primary key references public.crm_organizations(id) on delete cascade,
  provider     text not null default 'openai' check (provider in ('openai', 'anthropic', 'gemini', 'xai')),
  model        text,
  has_key      boolean not null default false,
  models       jsonb,                 -- modelos que a chave enxerga (preenchido no "Testar")
  tested_at    timestamptz,
  test_result  text,
  updated_at   timestamptz not null default now()
);
alter table public.crm_ai_settings enable row level security;
drop policy if exists membros_leem on public.crm_ai_settings;
create policy membros_leem on public.crm_ai_settings for select to authenticated using (public.crm_is_member(org_id));
drop policy if exists gestores_mudam on public.crm_ai_settings;
create policy gestores_mudam on public.crm_ai_settings for all to authenticated
  using (public.crm_can(org_id, 'org.manage')) with check (public.crm_can(org_id, 'org.manage'));
grant select, insert, update on public.crm_ai_settings to authenticated;

-- 2) A chave (sem nenhuma política: o site não lê nem grava direto)
create table if not exists public.crm_ai_secrets (
  org_id      uuid primary key references public.crm_organizations(id) on delete cascade,
  api_key     text not null,
  updated_at  timestamptz not null default now()
);
alter table public.crm_ai_secrets enable row level security;
revoke all on public.crm_ai_secrets from anon, authenticated;

-- 3) Gravar/trocar/remover a chave pelo site (só gestor da conta)
create or replace function public.crm_set_ai_key(p_org uuid, p_key text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.crm_can(p_org, 'org.manage') then
    raise exception 'Sem permissão para mudar a IA desta conta';
  end if;
  if p_key is null or length(trim(p_key)) = 0 then
    delete from public.crm_ai_secrets where org_id = p_org;
  else
    insert into public.crm_ai_secrets (org_id, api_key, updated_at) values (p_org, trim(p_key), now())
    on conflict (org_id) do update set api_key = excluded.api_key, updated_at = now();
  end if;
  insert into public.crm_ai_settings (org_id, has_key, updated_at, tested_at, test_result)
  values (p_org, p_key is not null and length(trim(p_key)) > 0, now(), null, null)
  on conflict (org_id) do update set has_key = excluded.has_key, updated_at = now(), tested_at = null, test_result = null;
end $$;
revoke all on function public.crm_set_ai_key(uuid, text) from public, anon;
grant execute on function public.crm_set_ai_key(uuid, text) to authenticated;

-- 4) Comando novo para o conector: "Testar" a chave (ai_cloud_test)
alter table public.crm_connector_commands drop constraint if exists crm_connector_commands_command_check;
alter table public.crm_connector_commands add constraint crm_connector_commands_command_check
  check (command in ('logout', 'restart', 'daily_report', 'ai_test', 'ai_score', 'weekly_report', 'ai_cloud_test'));

notify pgrst, 'reload schema';
