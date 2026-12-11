# Fase 1 — CONCLUÍDA em 11/12/2026 (no PC)

Feito: itens 1, 2, 3, 5, 6, 7 e 8 abaixo, e a tela do item 4. **Falta só o envio de e-mail dos avisos** (item 4),
que precisa escolher um serviço de e-mail. A IA local também foi ligada (ver CONTEXTO-CLAUDE.md).

Feito sem o PC (08/12/2026): banco (`site/sql/crm_v3_fase1.sql`), conector v1.0 multi-conta/multi-número
(notebook e servidor), trava, avisos no sino, servidor instalado (`/opt/arvantek-crm`, pm2 `crm-conector`).

## Telas do CRM (código-fonte)
1. **Números por conta** (página WhatsApp): lista de números com "Onde roda" (Meu PC / Servidor / API oficial),
   QR de cada número (`crm_instances.wa_qr`), estado e sinal de vida (`wa_state`, `wa_last_seen`), adicionar,
   remover e mover número. Hoje o QR aparece no cartão antigo, só do número principal da conta.
2. **Conectores** (PC / servidor) com sinal de vida (`crm_connectors.last_seen`).
3. **Liga/desliga de módulos por conta** (`crm_org_modules`) escondendo os menus desligados.
4. **Avisos** por conta (`crm_alert_settings`): tela + envio de e-mail (Edge Function).
5. **Conversas**: mostrar por qual número é cada conversa e filtrar por número (`crm_conversations.instance_id`).
6. Trazer para o código-fonte o que hoje está em `site/extensao` e `site/patches` (comportamento,
   "Não enviar ao Meta") e tirar os emojis usados como ícone (sugestão da IA na barra do chat).
7. `npm run build` + `deploy-hostgator` e publicação das Edge Functions com `supabase-go.exe`.
8. Atualizar o `CLAUDE.md` do projeto com a arquitetura do conector v1 (sessão por número, trava, `scope.js`).

## Fases seguintes
Fase 2 (Produtos, Webhooks, Organização) até Fase 7 (Ligações): todas mexem em telas, ficam para o PC.

## Comandos úteis (neste notebook)
- Ver contas, números e conectores: `cd connector` e `node scripts/numeros.mjs`
- Criar número numa conta (roda no servidor): `node scripts/numeros.mjs novo "Nome da conta" "WhatsApp Vendas" server`
- Mover número: `node scripts/numeros.mjs mover <id> pc` (ou `server`)
- Atualizar o conector do servidor com o código deste notebook: `bash atualizar-servidor.sh`
