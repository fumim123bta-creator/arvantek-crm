import fs from 'node:fs';
import path from 'node:path';
import { LOG_DIR } from './config.js';

fs.mkdirSync(LOG_DIR, { recursive: true });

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
