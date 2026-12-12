import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = '1.2.0';

export const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
export const SUPABASE_SECRET_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();

// Onde este conector roda: 'pc' (seu notebook/PC) ou 'server' (VPS). Ele só assume os números marcados assim.
export const CONNECTOR_KIND = ((process.env.CONNECTOR_KIND || 'pc').trim().toLowerCase() === 'server') ? 'server' : 'pc';
export const CONNECTOR_NAME = (process.env.CONNECTOR_NAME || `${CONNECTOR_KIND === 'server' ? 'Servidor' : 'Meu PC'} (${os.hostname()})`).trim();
// Porta da checagem de saúde (só no servidor; 0 = desligada)
export const HEALTH_PORT = Number(process.env.HEALTH_PORT || (CONNECTOR_KIND === 'server' ? 8090 : 0));

export const SESSIONS_DIR = path.join(ROOT, 'sessions');      // uma pasta por número (NÃO vai pro backup)
export const LEGACY_AUTH_DIR = path.join(ROOT, 'auth');        // sessão antiga (1 número só), migrada sozinha
export const TMP_DIR = path.join(ROOT, 'tmp');
export const LOG_DIR = path.join(ROOT, 'logs');
export const STATE_FILE = path.join(ROOT, 'tmp', 'estado.json');
export const IDENTITY_FILE = path.join(ROOT, 'conector-id.json'); // id + token deste conector (NÃO vai pro backup)
export const BUCKET = 'crm-media';

export const HEARTBEAT_MS = 30_000;
export const SCHEDULER_MS = 3_000;
export const OUTBOX_POLL_MS = 5_000;
export const LEASE_TTL_S = 90;        // trava do número vale 90 s e é renovada a cada 30 s

export function checkConfig() {
  const erros = [];
  if (!/^https:\/\/.+\.supabase\.co$/.test(SUPABASE_URL)) erros.push('SUPABASE_URL ausente ou invalida no .env');
  if (!SUPABASE_SECRET_KEY.startsWith('sb_secret_')) erros.push('SUPABASE_SECRET_KEY ausente no .env (precisa comecar com sb_secret_)');
  return erros;
}
