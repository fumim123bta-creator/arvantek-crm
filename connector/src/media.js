// Midia: baixar/subir no Supabase Storage e converter com ffmpeg (audio -> nota de voz, imagem -> figurinha).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { sb } from './db.js';
import { BUCKET, TMP_DIR } from './config.js';

const CACHE = path.join(TMP_DIR, 'cache');
fs.mkdirSync(CACHE, { recursive: true });

export async function downloadFromStorage(storagePath) {
  const { data, error } = await sb.storage.from(BUCKET).download(storagePath);
  if (error) throw new Error(`Nao consegui baixar ${storagePath}: ${error.message}`);
  return Buffer.from(await data.arrayBuffer());
}

export async function uploadToStorage(storagePath, buffer, contentType) {
  const { error } = await sb.storage.from(BUCKET).upload(storagePath, buffer, { contentType, upsert: true });
  if (error) throw new Error(`Nao consegui salvar midia: ${error.message}`);
  return storagePath;
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg falhou (${code}): ${err.slice(0, 300)}`))));
  });
}

async function convertCached(key, input, ext, argsFn) {
  const hash = crypto.createHash('sha1').update(key).update(input).digest('hex').slice(0, 16);
  const out = path.join(CACHE, `${hash}.${ext}`);
  if (fs.existsSync(out)) return fs.readFileSync(out);
  const inFile = path.join(CACHE, `${hash}.in`);
  fs.writeFileSync(inFile, input);
  try {
    await runFfmpeg(argsFn(inFile, out));
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(inFile, { force: true });
  }
}

/** Qualquer audio -> OGG/Opus mono 48 kHz (formato de nota de voz do WhatsApp). Retorna {buffer, seconds}. */
export async function toVoiceNote(input) {
  const buffer = await convertCached('ptt-v1', input, 'ogg', (i, o) => [
    '-i', i, '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', '-f', 'ogg', o,
  ]);
  return { buffer, seconds: oggSeconds(buffer), waveform: await waveformOf(buffer) };
}

/** As "ondinhas" da nota de voz: 64 barras de 0 a 100, calculadas do proprio audio. */
async function waveformOf(oggBuffer) {
  try {
    const pcm = await new Promise((resolve, reject) => {
      const p = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'], { windowsHide: true });
      const chunks = [];
      p.stdout.on('data', (d) => chunks.push(d));
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg waveform (${code})`))));
      p.stdin.on('error', () => {});
      p.stdin.end(oggBuffer);
    });
    const samples = Math.floor(pcm.length / 2);
    if (!samples) return undefined;
    const bars = 64;
    const block = Math.max(1, Math.floor(samples / bars));
    const levels = [];
    for (let b = 0; b < bars; b++) {
      let sum = 0;
      const start = b * block, end = Math.min(samples, start + block);
      for (let i = start; i < end; i++) sum += Math.abs(pcm.readInt16LE(i * 2));
      levels.push(end > start ? sum / (end - start) : 0);
    }
    const max = Math.max(...levels) || 1;
    return new Uint8Array(levels.map((v) => Math.floor((v / max) * 100)));
  } catch {
    return undefined;
  }
}

/** Imagem -> figurinha WEBP 512x512 com fundo transparente. */
export async function toSticker(input) {
  return convertCached('sticker-v1', input, 'webp', (i, o) => [
    '-i', i, '-vf',
    'scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    '-frames:v', '1', '-c:v', 'libwebp', '-lossless', '0', '-q:v', '80', o,
  ]);
}

/** Duracao de um OGG lendo o granule position da ultima pagina (48 kHz). */
function oggSeconds(buf) {
  for (let i = buf.length - 14; i >= 0; i--) {
    if (buf[i] === 0x4f && buf[i + 1] === 0x67 && buf[i + 2] === 0x67 && buf[i + 3] === 0x53) {
      const gp = Number(buf.readBigUInt64LE(i + 6));
      return Math.max(1, Math.round(gp / 48000));
    }
  }
  return undefined;
}

const EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'audio/webm': 'webm',
  'application/pdf': 'pdf',
};
export function extFor(mime, fileName) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  if (EXT[base]) return EXT[base];
  const fromName = String(fileName || '').split('.').pop();
  if (fromName && fromName.length <= 5 && fromName !== fileName) return fromName.toLowerCase();
  return 'bin';
}
