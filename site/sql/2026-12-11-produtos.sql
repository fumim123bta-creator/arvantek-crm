-- Fase 2, etapa 1: PRODUTOS
-- Cadastro de produtos por conta e o produto em cada venda. Seguro para rodar mais de uma vez.
-- Nada é apagado nem renomeado.

-- 1) Produtos
create table if not exists public.crm_products (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.crm_organizations(id) on delete cascade,
  name        text not null check (length(trim(name)) > 0),
  price       numeric(14, 2) check (price is null or price >= 0),
  description text,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists crm_products_org_idx on public.crm_products (org_id, active, name);

-- 2) Produto da venda (o nome fica guardado na venda, então o histórico não muda se o produto for editado ou removido)
alter table public.crm_sales add column if not exists product_id uuid references public.crm_products(id) on delete set null;
alter table public.crm_sales add column if not exists product_name text;
create index if not exists crm_sales_product_idx on public.crm_sales (org_id, product_id);

-- 3) Segurança: toda a equipe vê; quem cria e move negócios (deals.edit) cadastra e edita
alter table public.crm_products enable row level security;
drop policy if exists membros_leem on public.crm_products;
create policy membros_leem on public.crm_products for select to authenticated using (public.crm_is_member(org_id));
drop policy if exists vendedores_alteram on public.crm_products;
create policy vendedores_alteram on public.crm_products for all to authenticated
  using (public.crm_can(org_id, 'deals.edit')) with check (public.crm_can(org_id, 'deals.edit'));
grant select, insert, update, delete on public.crm_products to authenticated;

notify pgrst, 'reload schema';
