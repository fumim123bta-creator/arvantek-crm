-- Fase 2, etapa 2: WEBHOOKS DE SAÍDA
-- Quando algo acontece no CRM, o banco coloca um aviso na fila (crm_webhook_deliveries) e o conector que lidera
-- a conta envia para os endereços cadastrados. Seguro para rodar mais de uma vez; nada é apagado nem renomeado.

-- 1) Endereços cadastrados
create table if not exists public.crm_webhooks (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.crm_organizations(id) on delete cascade,
  name        text not null,
  url         text not null check (url ~ '^https?://'),
  events      text[] not null default '{}',
  secret      text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),  -- assina cada envio (cabeçalho X-Arvantek-Signature)
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists crm_webhooks_org_idx on public.crm_webhooks (org_id);

-- 2) Fila + histórico de envios
create table if not exists public.crm_webhook_deliveries (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.crm_organizations(id) on delete cascade,
  webhook_id   uuid not null references public.crm_webhooks(id) on delete cascade,
  event        text not null,
  payload      jsonb not null,
  status       text not null default 'pending' check (status in ('pending', 'sent', 'error')),
  attempts     int not null default 0,
  next_at      timestamptz not null default now(),
  http_status  int,
  last_error   text,
  created_at   timestamptz not null default now(),
  sent_at      timestamptz
);
create index if not exists crm_webhook_deliveries_queue_idx on public.crm_webhook_deliveries (org_id, status, next_at);
create index if not exists crm_webhook_deliveries_hook_idx on public.crm_webhook_deliveries (webhook_id, created_at desc);

-- 3) Coloca um evento na fila de cada endereço ativo que pediu esse evento
create or replace function public.crm_webhook_enqueue(p_org uuid, p_event text, p_data jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.crm_webhook_deliveries (org_id, webhook_id, event, payload)
  select w.org_id, w.id, p_event,
         jsonb_build_object('event', p_event, 'org_id', p_org, 'at', now(), 'data', p_data)
    from public.crm_webhooks w
   where w.org_id = p_org and w.active and p_event = any (w.events);
exception when others then
  -- um problema no webhook nunca pode impedir de salvar o lead, a venda etc.
  raise warning 'crm_webhook_enqueue: %', sqlerrm;
end $$;

-- Dados do lead que vão junto em todo evento
create or replace function public.crm_webhook_contact(p_contact uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone, 'email', c.email,
                            'source', c.source, 'tags', c.tags, 'created_at', c.created_at)
    from public.crm_contacts c where c.id = p_contact
$$;

-- 4) Gatilhos
create or replace function public.crm_webhook_on_contact()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform public.crm_webhook_enqueue(new.org_id, 'lead.created', jsonb_build_object('contact', public.crm_webhook_contact(new.id)));
  elsif new.trash and not coalesce(old.trash, false) then
    perform public.crm_webhook_enqueue(new.org_id, 'lead.trash', jsonb_build_object('contact', public.crm_webhook_contact(new.id)));
  end if;
  return null;
end $$;
drop trigger if exists crm_contacts_webhook on public.crm_contacts;
create trigger crm_contacts_webhook after insert or update of trash on public.crm_contacts
  for each row execute function public.crm_webhook_on_contact();

create or replace function public.crm_webhook_on_sale()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform public.crm_webhook_enqueue(new.org_id, 'sale.created', jsonb_build_object(
    'sale', jsonb_build_object('id', new.id, 'amount', new.amount, 'sold_at', new.sold_at, 'product_id', new.product_id,
                               'product_name', new.product_name, 'source', new.source, 'note', new.note, 'manual', new.manual),
    'contact', public.crm_webhook_contact(new.contact_id)));
  return null;
end $$;
drop trigger if exists crm_sales_webhook on public.crm_sales;
create trigger crm_sales_webhook after insert on public.crm_sales
  for each row execute function public.crm_webhook_on_sale();

create or replace function public.crm_webhook_on_deal()
returns trigger language plpgsql security definer set search_path = public as $$
declare stage_name text;
begin
  if new.stage_id is distinct from old.stage_id or new.status is distinct from old.status then
    select s->>'name' into stage_name from public.crm_pipelines p, jsonb_array_elements(p.stages) s
     where p.id = new.pipeline_id and s->>'id' = new.stage_id limit 1;
    perform public.crm_webhook_enqueue(new.org_id, 'deal.stage_changed', jsonb_build_object(
      'deal', jsonb_build_object('id', new.id, 'title', new.title, 'value', new.value, 'status', new.status,
                                 'stage_id', new.stage_id, 'stage_name', stage_name, 'previous_stage_id', old.stage_id),
      'contact', public.crm_webhook_contact(new.contact_id)));
  end if;
  return null;
end $$;
drop trigger if exists crm_deals_webhook on public.crm_deals;
create trigger crm_deals_webhook after update of stage_id, status on public.crm_deals
  for each row execute function public.crm_webhook_on_deal();

create or replace function public.crm_webhook_on_tracking()
returns trigger language plpgsql security definer set search_path = public as $$
declare st record;
begin
  if new.stage_id is not null and (tg_op = 'INSERT' or new.stage_id is distinct from old.stage_id) then
    select name, kind into st from public.crm_behavior_stages where id = new.stage_id;
    perform public.crm_webhook_enqueue(new.org_id, 'lead.stage_changed', jsonb_build_object(
      'stage', jsonb_build_object('id', new.stage_id, 'name', st.name, 'kind', st.kind),
      'contact', public.crm_webhook_contact(new.contact_id)));
  end if;
  return null;
end $$;
drop trigger if exists crm_lead_tracking_webhook on public.crm_lead_tracking;
create trigger crm_lead_tracking_webhook after insert or update of stage_id on public.crm_lead_tracking
  for each row execute function public.crm_webhook_on_tracking();

-- As funções acima só rodam pelos gatilhos: ninguém de fora pode chamá-las
revoke all on function public.crm_webhook_enqueue(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.crm_webhook_contact(uuid) from public, anon, authenticated;

-- 5) Segurança: só quem gerencia a conta vê e altera (a chave de assinatura fica aqui)
alter table public.crm_webhooks enable row level security;
drop policy if exists gestores on public.crm_webhooks;
create policy gestores on public.crm_webhooks for all to authenticated
  using (public.crm_can(org_id, 'org.manage')) with check (public.crm_can(org_id, 'org.manage'));
grant select, insert, update, delete on public.crm_webhooks to authenticated;

alter table public.crm_webhook_deliveries enable row level security;
drop policy if exists gestores_leem on public.crm_webhook_deliveries;
create policy gestores_leem on public.crm_webhook_deliveries for select to authenticated using (public.crm_can(org_id, 'org.manage'));
-- o botão "Enviar teste" e o "Reenviar" da tela
drop policy if exists gestores_testam on public.crm_webhook_deliveries;
create policy gestores_testam on public.crm_webhook_deliveries for insert to authenticated with check (public.crm_can(org_id, 'org.manage'));
drop policy if exists gestores_reenviam on public.crm_webhook_deliveries;
create policy gestores_reenviam on public.crm_webhook_deliveries for update to authenticated
  using (public.crm_can(org_id, 'org.manage')) with check (public.crm_can(org_id, 'org.manage'));
grant select, insert, update on public.crm_webhook_deliveries to authenticated;

notify pgrst, 'reload schema';
