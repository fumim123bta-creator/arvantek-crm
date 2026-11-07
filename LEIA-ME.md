# Conector WhatsApp do Arvantek CRM

## Ligar
Dê dois cliques em **iniciar-conector.bat** e deixe a janela aberta (pode minimizar).
O QR aparece no CRM em **Conector do PC**. Se a janela fechar, o CRM mostra "PC desligado".

**Nunca deixe dois conectores ligados ao mesmo tempo com o mesmo número.**

## O que fica fora do backup (de propósito)
- `connector/.env` → contém a chave secreta do Supabase. Guarde uma cópia num gerenciador de senhas.
- `connector/auth/` → é a sessão do WhatsApp. Se perder, basta escanear o QR de novo.
- `connector/node_modules/` → reinstalado sozinho pelo `iniciar-conector.bat`.

## Backup
Dê dois cliques em **fazer-backup.bat** sempre que algo mudar: ele grava as mudanças e envia para o GitHub privado.

Configurar o GitHub (uma vez só):
1. Em github.com → **New repository** → nome `arvantek-crm` → marque **Private** → **Create repository** (sem README).
2. No PowerShell, dentro de `Documentos\arvantek-crm`:
   ```
   git remote add origin https://github.com/SEU-USUARIO/arvantek-crm.git
   git push -u origin main
   ```
   Uma janela de login do GitHub abre na primeira vez.

Guarde o conteúdo do `connector/.env` num gerenciador de senhas (ou num arquivo protegido no OneDrive Cofre Pessoal), nunca no GitHub.

## Restaurar num PC novo
1. Instale o Node.js LTS (nodejs.org) e o Git (git-scm.com).
2. Baixe o projeto: `git clone https://github.com/SEU-USUARIO/arvantek-crm.git`
3. Crie `connector/.env` com:
   ```
   SUPABASE_URL=https://sbmoyipfaepwwxjfdvur.supabase.co
   SUPABASE_SECRET_KEY=sb_secret_...   (Supabase > Project Settings > API Keys > Secret keys)
   ```
4. Dois cliques em `iniciar-conector.bat` e escaneie o QR no CRM.

## Estrutura
- `connector/src/index.js` – inicia tudo (timers, Realtime, desligamento)
- `connector/src/wa.js` – conexão Baileys, QR, reconexão, limites anti-ban, "digitando..."
- `connector/src/inbound.js` – mensagens recebidas: lista negra → contato/conversa → mensagem/mídia → anúncio → gatilhos/horário
- `connector/src/outbox.js` – fila `crm_outbox` (envios do CRM)
- `connector/src/flows.js` – motor de fluxos (`crm_flows.graph`, `crm_flow_runs`, `crm_flow_events`)
- `connector/src/jobs.js` – comandos do CRM, lembretes de tarefas, pós-venda
- `connector/scripts/inspecionar-banco.mjs` – lê o esquema do banco (só leitura)
- Logs diários em `connector/logs/`
