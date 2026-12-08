#!/usr/bin/env bash
# Atualiza o conector no servidor (VPS) com o código deste notebook e reinicia só o "crm-conector".
# Não mexe no .env, nas sessões de WhatsApp nem no "ia-chave-lunar".
set -euo pipefail
cd "$(dirname "$0")/connector"
SSH="ssh -i $HOME/.ssh/arvantek_vps -o BatchMode=yes -o ServerAliveInterval=30 root@2.24.80.61"
tar -czf - src scripts package.json package-lock.json | $SSH 'cd /opt/arvantek-crm/connector && tar -xzf - && chown -R root:root . && npm ci --omit=dev --no-fund --no-audit >/dev/null && pm2 restart crm-conector --update-env >/dev/null && sleep 8 && pm2 describe crm-conector | grep -E " status | restarts " && curl -s http://127.0.0.1:8090; echo'
