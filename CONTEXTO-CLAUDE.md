# Contexto para o Claude (passagem do notebook para o PC) — leia antes de tudo

Escrito em 10/12/2026 pelo Claude que trabalhou no notebook de 07/11 a 08/12/2026, enquanto o PC estava
queimado. Este repositório (`github.com/fumim123bta-creator/arvantek-crm`) é o **conector de WhatsApp + os
ajustes no site publicado**. O código-fonte React/Vite do CRM fica no PC (projeto separado, com `CLAUDE.md` próprio).

## Como o dono trabalha (preferências)
- Português, linguagem simples; ele é leigo em terminal: comandos prontos, **um bloco por vez**,
  nunca colar `ssh` junto com outros comandos.
- **Mostrar o plano antes** de cada fase/mudança grande e esperar o OK.
- **Banco**: nunca apagar/renomear nada; SQL sempre seguro para rodar 2 vezes e **mostrado inteiro no chat**
  (ele copia e roda no SQL Editor do Supabase).
- **Design**: nunca emoji como ícone/selo; só ícones SVG.
- Não quebrar nada que já existe (atendimento, fluxos em canvas, LIXO/lista negra, CLIENTE/recompra,
  vendas, meta-capi, financeiro, comportamentos).
- No fim de cada fase: backup no GitHub + passo a passo numerado só do que ELE precisa fazer.

## Infra
- **Supabase**: projeto `sbmoyipfaepwwxjfdvur`, tabelas `crm_*`. Conta principal: "Eu-presa"
  (`d772ea4e-ac80-42f6-83c2-9d72fc051d42`, operação solo, roda no PC/notebook).
- **Site**: Hostgator `public_html/crm/` (arvantek.com.br/crm/). Desde 11/12/2026 tudo o que era `site/patches/` e
  `site/extensao/` está no código-fonte do PC (`Downloads\CRM - Arvantek`) — essas pastas ficam só como histórico, não usar mais.
  Publicação pelo `publicar-site.bat` daquele projeto (FTPS).
- **Servidor (VPS Hostinger KVM1, Ubuntu 24.04)**: `root@2.24.80.61`. NÃO mexer no pm2 `ia-chave-lunar`
  (porta 8081, `/opt/arvantek-ia`). O CRM usa `/opt/arvantek-crm/connector`, pm2 `crm-conector`,
  saúde em `127.0.0.1:8090`. Acesso por chave SSH só do notebook (`~/.ssh/arvantek_vps`); no PC é preciso
  autorizar uma chave nova (o dono roda: `ssh root@2.24.80.61` e depois o `echo "<chave pública>" >> ~/.ssh/authorized_keys`).
- **Baileys 7.0.0-rc14**: usar `fetchLatestWaWebVersion()` no `makeWASocket` (sem isso, erro 405).

## Conector v1.0 (pasta `connector/`) — o mesmo programa no PC e no servidor
- `.env`: `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `CONNECTOR_KIND=pc|server` (+ `CONNECTOR_NAME`, `HEALTH_PORT`).
- **Uma sessão por número** (`src/wa.js`, classe `Session`), pasta `connector/sessions/<instance_id>`.
- **Contexto** por conta/número com AsyncLocalStorage (`src/scope.js`); `ctx` (em `db.js`) lê a conta/número
  atual, então todo o código de atendimento funciona para N contas/números.
- **Onde roda**: `crm_instances.runner` (`pc`/`server`/`cloud`). Gerenciador em `src/index.js` assume só os
  números do seu tipo, com **trava** (`crm_claim_instance` / `crm_release_instance`, lease de 90 s renovado a
  cada 30 s) → um número nunca roda em dois conectores.
- Conta "liderada" = conector que roda o número mais antigo da conta: só ele faz tarefas da conta
  (comandos do CRM, lembretes, vendas, resumo diário, IA). `src/registry.js` leva cada conversa ao número dela.
- Avisos (`src/alerts.js`): número desconectado/recusado e número sem conector → sino do CRM.
- Status: `crm_instances.wa_*` por número; o número principal também atualiza `crm_connector_status`
  (o cartão "Conector do PC" que o site de hoje mostra).
- Utilitário: `node scripts/numeros.mjs` (listar / `novo "<conta>" "<nome>" server` / `mover <id> pc|server`).
  Atualizar o servidor: `bash atualizar-servidor.sh` (a partir de uma máquina com a chave SSH).
- Outras peças: fila `crm_outbox`, motor de fluxos (`flows.js`, lê `crm_flows.graph`), LIXO antes de tudo,
  anti-ban (`crm_settings`), visualização ao abrir a conversa no CRM (`read.js`), comportamento (`behavior.js`),
  notas de voz com ondinhas (waveform calculado com ffmpeg), troca automática de número recusado (403).

## Banco: o que foi criado nestas semanas (SQLs em `site/sql/`)
- `2026-11-15-nao-enviar-ao-meta.sql`: `crm_sales.skip_capi` + trigger que não cria o Purchase.
- `2026-11-19-comportamento-dos-leads.sql`: etapas, comportamentos, marcações (`source` user/auto/ai,
  `status` confirmed/suggested/rejected), acompanhamento do lead, configurações, resumos diários.
- `crm_v3_fase1.sql`: `crm_connectors`, colunas `runner`/trava/`wa_*` em `crm_instances`, `crm_org_modules`,
  `crm_alert_settings`.

## IA local (LIGADA desde 11/12/2026, conector 1.1.0)
- `connector/src/ai.js`: quando `crm_behavior_settings.ai_enabled = true` (com `ai_provider` = ollama ou
  lmstudio, `ai_url`, `ai_model`), a cada 5 min lê as mensagens da etapa atual de cada lead que falou e cria
  **sugestões** de comportamento (`status='suggested'`, `source='ai'`, com confiança e motivo). O dono
  confirma/recusa no chat (barra de comportamento). Ideia do dono: no futuro, a IA local no PC
  (Ollama/LM Studio) avaliar as conversas sozinha — primeiro como sugestão.
- Só o conector com `CONNECTOR_KIND=pc` roda a IA e o comando `ai_test` (botão "Testar conexão" no CRM, só para o dono).
  No PC: LM Studio 0.4.30 (servidor em http://localhost:1234) com `qwen2.5-7b-instruct` (Q4_K_M) na RX 580 8 GB.
  O LM Studio precisa estar aberto com o servidor ligado (aba Developer).
- SQL: `site/sql/2026-12-11-comandos-ia.sql` (comandos `daily_report` e `ai_test` liberados).

## Próximos passos
1. `PENDENCIAS-PC.md`: Fase 1 concluída em 11/12/2026, menos o envio de e-mail dos avisos.
2. Depois, Fases 2 a 7 do pedido "CRM v3" (produtos, webhooks, organização, gerenciador de anúncios,
   trackeamento, equipe/disparo, agentes de IA, ligações), sempre com plano antes.

## Conector 1.3.0 (Fase 2, etapa 4)
- Horário por dia: `crm_settings.hours_schedule` ({"1":["08:00","18:00"]}, 0 = domingo; vazio = usa hours_days/start/end). Função `isOpen` em `src/inbound.js`.
- Distribuição: `crm_settings.distribution_mode` (off | round_robin) + `distribution_team_id`; `src/distribution.js` atribui a conversa nova (mesmo dono se o lead já tem conversa com alguém). SQL: `site/sql/2026-12-12-horario-e-distribuicao.sql`.

## Conector 1.4.0 (termômetro e relatório semanal — só análise)
- Termômetro: `scoreContact` em `src/ai.js` (roda no `processAI`, só PC, com `ai_enabled` e `score_enabled`); grava `crm_lead_scores`. Comando `ai_score` (args.contact_id).
- Relatório semanal: `src/weekly.js`, a cada 10 min no líder; fecha a semana anterior na segunda a partir das 7h; comando `weekly_report` gera a semana atual (parcial). Avisa só no sininho.
- IA local liga sozinha com o Windows: `ia-local/` (atalho na pasta Inicializar).
- SQL: `site/sql/2026-12-12-termometro-e-relatorio-semanal.sql`.

## Conector 1.4.1 (QR)
- Comandos por número: `crm_connector_commands.args.instance_id`; quem roda o número executa (`processSessionCommands` em `jobs.js`, a cada 4 s). `restart` e `logout` (= desconectar e gerar QR). O líder ignora comandos com instance_id.
- Sessão estragada (badSession 500) agora guarda a sessão e gera QR sozinho, igual ao loggedOut.

## 1.5.0 (16/12/2026) — IA na nuvem nos fluxos
- SQL `site/sql/2026-12-16-ia-nuvem.sql`: `crm_ai_settings` (serviço/modelo/teste), `crm_ai_secrets` (chave; sem política, só service key lê),
  função `crm_set_ai_key`, comando `ai_cloud_test`.
- `connector/src/aicloud.js`: `askCloud` (OpenAI chat/completions, Anthropic /v1/messages, Gemini generateContent, só fetch), `listCloudModels`, `testCloud`.
- `flows.js`: blocos `ai_reply` (gera JSON {resposta, terminou}, envia como texto com atraso/digitando; modo conversa espera o lead e repete até
  maxTurns; saídas next/timeout/error) e `ai_route` (escolhe caminho, grava variáveis em flow_vars; saídas route:<id>/other). Erro avisa no sino.
- `inbound.js`: gatilhos (contato novo/palavra) só iniciam fluxo ATIVO.

## 1.6.0 (17/12/2026) — Olheiro (IA local escolhendo a próxima ação)
- SQL `site/sql/2026-12-17-olheiro.sql`. Só roda no conector do PC (`processOlheiro` a cada 10 s, `processMemory` 1x/dia, comando `olheiro_memory`).
- `olheiro.js`: espera `wait_seconds` após a última mensagem do lead (janela de 30 min), travas (LIXO, fluxo rodando, resposta manual recente via
  `crm_lead_tracking.manual_reply_at` gravado em `pauseRunsForContact`, mesmo fluxo < X h, máximo automático/dia), ping da IA em 10 s,
  prompt com etapa/ações/comportamentos/último fluxo/termômetro/memória/lições/correções; JSON {acao,confianca,motivo,alerta}.
- `ailearn.js`: lições (`crm_ai_lessons`) e correções (`crm_ai_corrections`) entram também no termômetro (`scoreContact`) e no relatório semanal.
- `transcribe.js`: whisper.cpp (whisper-cli + ggml-*.bin em `connector/whisper/`, fora do git); cache em tmp/transcricoes.json.
- Privacidade: o Claude não lê mensagens nem textos dos fluxos do dono (ver CLAUDE.md do site); testes só com banco falso.

## 1.7.0 (17/12/2026) — Conversa com a IA local, quedas dos números e sugestões
- SQL `site/sql/2026-12-17-ia-conversa.sql`.
- `incidents.js`: `recordStateChange` (chamado pelo `setStatus` com import tardio) grava `crm_instance_events`; `logged_out` sem `sess.manualLogoutAt`
  (setado em `logout()`) cria `crm_number_incidents` + aviso; `connected` fecha a queda (`back_at`). No PC, `processIncidents` (1 min) calcula
  `incidentStats` (envios 7 dias/24 h/por hora, subida repentina, bloqueios e em qual bloco, vendas 30 dias, quedas anteriores) e a IA comenta.
  Comando `incident_analyze` (args.incident_id).
- `assistant.js`: `processChat` (4 s) responde `crm_ai_chat` pendente com resumo da conta (`snapshot`, sem textos dos fluxos) + anotações;
  linhas `ANOTAR:` viram `crm_ai_notes` (source chat) e `SUGERIR:` viram `crm_ai_proposals`. `processProposals` 1x/dia (ou comando `ai_proposals`)
  usa também o roteiro dos fluxos ativos (só a IA local lê). `auto_approve_lessons` cria a lição direto.
- Relatório semanal: `data.incidents` e linha das quedas no comentário da IA.
- Transcrição: whisper.cpp b5907 (whisper-blas-bin-x64) em `connector/whisper/bin/Release/` + `ggml-small.bin` (fora do git).
