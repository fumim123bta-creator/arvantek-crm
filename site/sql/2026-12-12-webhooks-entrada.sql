-- Fase 2, etapa 3: WEBHOOKS DE ENTRADA
-- Endereços que RECEBEM leads e vendas de fora (Kiwify, Hotmart, formulário do site, Make/n8n).
-- Quem recebe é a função "crm-inbound" do Supabase. Seguro para rodar mais de uma vez; nada é apagado nem renomeado.

-- 1) Endereços de entrada (cada um tem um código secreto que vai na URL)
create table if not exists public.crm_inbound_hooks (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.crm_organizations(id) on delete cascade,
  name        text not null,
  token       text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  mode        text not null default 'lead' check (mode in ('lead', 'sale')),  -- só cria o lead, ou também registra a venda
  product_id  uuid references public.crm_products(id) on delete set null,      -- produto padrão das vendas deste endereço
  send_meta   boolean not null default false,  -- vendas daqui vão para o Meta? (desligado: a plataforma já costuma ter o Pixel)
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists crm_inbound_hooks_org_idx on public.crm_inbound_hooks (org_id);

-- 2) Registro do que chegou (para conferir na tela e não registrar a mesma venda duas vezes)
create table if not exists public.crm_inbound_events (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  hook_id      uuid not null references public.crm_inbound_hooks(id) on delete cascade,
  external_id  text,
  status       text not null check (status in ('ok', 'ignored', 'error')),
  summary      text,
  contact_id   uuid references public.crm_contacts(id) on delete set null,
  sale_id      uuid references public.crm_sales(id) on delete set null,
  payload      jsonb,
  created_at   timestamptz not null default now()
);
create index if not exists crm_inbound_events_hook_idx on public.crm_inbound_events (hook_id, created_at desc);
create unique index if not exists crm_inbound_events_dedupe_idx on public.crm_inbound_events (hook_id, external_id)
  where external_id is not null and status = 'ok';

-- 3) Segurança: só quem gerencia a conta vê e altera (a função usa a chave secreta do servidor)
alter table public.crm_inbound_hooks enable row level security;
drop policy if exists gestores on public.crm_inbound_hooks;
create policy gestores on public.crm_inbound_hooks for all to authenticated
  using (public.crm_can(org_id, 'org.manage')) with check (public.crm_can(org_id, 'org.manage'));
grant select, insert, update, delete on public.crm_inbound_hooks to authenticated;

alter table public.crm_inbound_events enable row level security;
drop policy if exists gestores_leem on public.crm_inbound_events;
create policy gestores_leem on public.crm_inbound_events for select to authenticated using (public.crm_can(org_id, 'org.manage'));
grant select on public.crm_inbound_events to authenticated;

notify pgrst, 'reload schema';
