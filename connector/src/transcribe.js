// TRANSCRIÇÃO DE ÁUDIO NO SEU PC (whisper.cpp). Nada sai do computador.
// Programa e modelo ficam em connector/whisper/ (whisper-cli.exe + um arquivo ggml-*.bin).
// Sem eles, o áudio fica como "[áudio não transcrito]" e o Olheiro só sugere "me avisar".
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { ROOT, TMP_DIR } from './config.js';
import { downloadFromStorage } from './media.js';
import { log } from './log.js';

const DIR = process.env.WHISPER_DIR || path.join(ROOT, 'whisper');
const CACHE_FILE = path.join(TMP_DIR, 'transcricoes.json');
let cache = null;

function findFile(dir, test, depth = 0) {
  if (!fs.existsSync(dir) || depth > 3) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && test(e.name)) return p;
    if (e.isDirectory()) { const f = findFile(p, test, depth + 1); if (f) return f; }
  }
  return null;
}
let tools; let toolsAt = 0;
export function whisperTools() {
  if (!tools || Date.now() - toolsAt > 60_000) {
    tools = {
      exe: findFile(DIR, (n) => /^whisper-cli(\.exe)?$/i.test(n)) || findFile(DIR, (n) => /^main(\.exe)?$/i.test(n)),
      model: findFile(DIR, (n) => /^ggml-.*\.bin$/i.test(n)),
    };
    toolsAt = Date.now();
  }
  return tools.exe && tools.model ? tools : null;
}

function loadCache() {
  if (!cache) { try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { cache = {}; } }
  return cache;
}
function saveCache() {
  try { fs.mkdirSync(TMP_DIR, { recursive: true }); fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch { /* ignora */ }
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = ''; let err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error('tempo esgotado')); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(`código ${code}: ${err.slice(-200)}`)); });
  });
}

/** Texto do áudio (ou null se não deu). Guarda o resultado para não transcrever de novo. */
export async function transcribe(msg) {
  if (!msg?.id || !msg.media_path) return null;
  const c = loadCache();
  if (c[msg.id] !== undefined) return c[msg.id];
  const t = whisperTools();
  if (!t) return null;
  const base = path.join(TMP_DIR, `whisper-${msg.id}`);
  try {
    fs.mkdirSync(TMP_DIR, { recursive: true });
    fs.writeFileSync(`${base}.in`, await downloadFromStorage(msg.media_path));
    await run(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', `${base}.in`, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', `${base}.wav`], 60_000);
    const out = await run(t.exe, ['-m', t.model, '-f', `${base}.wav`, '-l', 'pt', '-nt', '-np', '-t', '4'], 180_000);
    const text = out.replace(/\s+/g, ' ').trim().slice(0, 2000);
    c[msg.id] = text || '';
    saveCache();
    return c[msg.id];
  } catch (e) {
    log.warn('Transcrição de áudio:', e.message);
    return null;
  } finally {
    for (const ext of ['in', 'wav']) fs.rm(`${base}.${ext}`, { force: true }, () => {});
  }
}
