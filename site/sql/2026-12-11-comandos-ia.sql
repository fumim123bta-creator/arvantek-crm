-- =====================================================================
-- Comandos do conector: libera "daily_report" (botão "Gerar hoje" do Resumo diário)
-- e "ai_test" (botão "Testar conexão" da IA local).
-- Só troca a regra de quais comandos são aceitos por uma regra MAIOR (os antigos continuam valendo).
-- Não apaga nenhum dado. Pode rodar mais de uma vez.
-- =====================================================================

alter table public.crm_connector_commands drop constraint if exists crm_connector_commands_command_check;
alter table public.crm_connector_commands add constraint crm_connector_commands_command_check
  check (command in ('logout', 'restart', 'daily_report', 'ai_test'));

notify pgrst, 'reload schema';
