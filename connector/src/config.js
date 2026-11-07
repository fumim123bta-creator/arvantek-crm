import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = '0.9.0';

export const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
export const SUPABASE_SECRET_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();
// Opcional: so precisa se o banco tiver mais de uma organizacao.
export const ORG_ID_ENV = (process.env.ORG_ID || '').trim();

export const AUTH_DIR = path.join(ROOT, 'auth');   // sessao do WhatsApp (NAO vai pro backup)
export const TMP_DIR = path.join(ROOT, 'tmp');
export const LOG_DIR = path.join(ROOT, 'logs');
export const STATE_FILE = path.join(ROOT, 'tmp', 'estado.json');
export const BUCKET = 'crm-media';

export const HEARTBEAT_MS = 30_000;
export const SCHEDULER_MS = 3_000;
export const OUTBOX_POLL_MS = 5_000;

export function checkConfig() {
  const erros = [];
  if (!/^https:\/\/.+\.supabase\.co$/.test(SUPABASE_URL)) erros.push('SUPABASE_URL ausente ou invalida no .env');
  if (!SUPABASE_SECRET_KEY.startsWith('sb_secret_')) erros.push('SUPABASE_SECRET_KEY ausente no .env (precisa comecar com sb_secret_)');
  return erros;
}
