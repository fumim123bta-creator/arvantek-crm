-- IA na nuvem: aceita também o Grok (xAI). Não apaga nada. Pode rodar mais de uma vez.
alter table public.crm_ai_settings drop constraint if exists crm_ai_settings_provider_check;
alter table public.crm_ai_settings add constraint crm_ai_settings_provider_check
  check (provider in ('openai', 'anthropic', 'gemini', 'xai'));
notify pgrst, 'reload schema';
