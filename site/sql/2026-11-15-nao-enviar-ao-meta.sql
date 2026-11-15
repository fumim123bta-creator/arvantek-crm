-- "Não enviar ao Meta" no Registrar venda
-- Só ACRESCENTA: uma coluna nova em crm_sales e uma regra (trigger) nova em crm_capi_events.
-- Não apaga, não renomeia e não altera nenhum dado existente. Vendas antigas ficam com skip_capi = false.

-- 1) Marca da venda: true = não enviar Purchase ao Meta
alter table public.crm_sales
  add column if not exists skip_capi boolean not null default false;

-- 2) Regra: quando o banco for criar o evento Purchase de uma venda marcada, não cria
create or replace function public.crm_capi_skip_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.sale_id is not null
     and exists (select 1 from public.crm_sales s where s.id = new.sale_id and s.skip_capi) then
    return null;  -- evento não é criado, então o meta-capi não tem o que enviar
  end if;
  return new;
end;
$$;

-- (o "drop ... if exists" abaixo só remove esta mesma regra nova, caso o SQL seja rodado 2 vezes)
drop trigger if exists crm_capi_skip_guard on public.crm_capi_events;
create trigger crm_capi_skip_guard
  before insert on public.crm_capi_events
  for each row execute function public.crm_capi_skip_guard();

-- 3) Avisa a API do Supabase que existe coluna nova
notify pgrst, 'reload schema';
