-- Fase 2, etapa 4: HORÁRIO POR DIA e DISTRIBUIÇÃO DE CONVERSAS
-- Tudo em crm_settings (a mesma linha da resposta fora do horário e do anti-ban). Seguro para rodar mais de uma vez.

-- 1) Horário diferente por dia (ex.: sábado só de manhã). Formato: {"1": ["08:00", "18:00"], "6": ["08:00", "12:00"]}
--    (0 = domingo … 6 = sábado; dia que não aparece = fechado). Vazio = usa o horário único antigo (hours_days/start/end).
alter table public.crm_settings add column if not exists hours_schedule jsonb;

-- 2) Distribuição automática: off = tudo cai na Fila; round_robin = rodízio entre as pessoas ativas da equipe escolhida
alter table public.crm_settings add column if not exists distribution_mode text not null default 'off';
alter table public.crm_settings add column if not exists distribution_team_id uuid references public.crm_teams(id) on delete set null;
alter table public.crm_settings add column if not exists distribution_last_user uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'crm_settings_distribution_mode_check') then
    alter table public.crm_settings add constraint crm_settings_distribution_mode_check check (distribution_mode in ('off', 'round_robin'));
  end if;
end $$;

notify pgrst, 'reload schema';
