import fs from 'node:fs';
import path from 'node:path';
import { LOG_DIR } from './config.js';

fs.mkdirSync(LOG_DIR, { recursive: true });

/** Apaga logs com mais de 30 dias (no servidor o disco não pode encher). */
function cleanOldLogs() {
  try {
    const limit = Date.now() - 30 * 86_400_000;
    for (const f of fs.readdirSync(LOG_DIR)) {
      const p = path.join(LOG_DIR, f);
      if (f.endsWith('.log') && fs.statSync(p).mtimeMs < limit) fs.rmSync(p, { force: true });
    }
  } catch { /* opcional */ }
}
cleanOldLogs();
setInterval(cleanOldLogs, 24 * 3_600_000).unref();

function stamp() {
  return new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

function write(level, args) {
  const msg = args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  const line = `[${stamp()}] ${level} ${msg}`;
  (level === 'ERRO' ? console.error : console.log)(line);
  try {
    const file = path.join(LOG_DIR, `conector-${new Date().toISOString().slice(0, 10)}.log`);
    fs.appendFileSync(file, line + '\n');
  } catch { /* log em arquivo e opcional */ }
}

export const log = {
  info: (...a) => write('INFO', a),
  warn: (...a) => write('AVISO', a),
  error: (...a) => write('ERRO', a),
};
