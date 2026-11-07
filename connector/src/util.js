// Funcoes copiadas da logica do CRM (mesmo resultado que o site gera).

/** Mesmo algoritmo do CRM (It): so digitos, com 55, SEM o 9 extra. */
export function phoneKey(input) {
  let s = String(input ?? '').replace(/\D/g, '');
  if (!s) return null;
  if (s.length === 10 || s.length === 11) s = `55${s}`;
  if (s.startsWith('55') && (s.length === 12 || s.length === 13)) return `55${s.slice(2, 4)}${s.slice(-8)}`;
  return s;
}

/** Todas as formas de um numero: como veio, com/sem 55, com/sem o 9 extra. */
export function phoneVariants(input) {
  const d = String(input ?? '').replace(/\D/g, '');
  const out = new Set();
  if (!d) return out;
  out.add(d);
  const k = phoneKey(d);
  if (k) out.add(k);
  if (k && k.startsWith('55') && k.length === 12) out.add(`55${k.slice(2, 4)}9${k.slice(4)}`); // com o 9
  return out;
}

/** Mesmo formato do CRM (St): "+55 46 99911-2233". */
export function formatPhone(input) {
  let s = String(input ?? '').replace(/\D/g, '');
  if (s.length === 10 || s.length === 11) s = `55${s}`;
  if (s.startsWith('55') && (s.length === 12 || s.length === 13)) {
    const a = s.slice(4);
    return `+55 ${s.slice(2, 4)} ${a.slice(0, a.length - 4)}-${a.slice(-4)}`;
  }
  return s ? `+${s}` : '';
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
export const randInt = (min, max) => Math.floor(min + Math.random() * (Math.max(min, max) - min + 1));
export const randBetween = (min, max) => min + Math.random() * (Math.max(min, max) - min);

const UNIT_MS = { seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
export const unitMs = (unit) => UNIT_MS[unit] ?? UNIT_MS.seconds;

/** Sorteia um tempo {min,max,unit} em ms. */
export function pickDelayMs(d) {
  if (!d) return 0;
  const min = Number(d.min ?? 0), max = Number(d.max ?? min);
  return Math.round(randBetween(min, max) * unitMs(d.unit));
}

/** Sem acento, minusculo, sem espacos sobrando (igual ao CRM). */
export const norm = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export function hourIn(tz) {
  try {
    return Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false }).format(new Date())) % 24;
  } catch { return new Date().getHours(); }
}

export function saudacao(tz) {
  const h = hourIn(tz);
  return h < 12 ? 'bom dia' : h < 18 ? 'boa tarde' : 'boa noite';
}

/** Troca {nome}, {primeiro_nome}, {telefone}, {saudacao}, {Saudacao} e variaveis capturadas. */
export function renderVars(text, contact, tz = 'America/Sao_Paulo') {
  if (!text) return '';
  const nome = (contact?.name || '').trim();
  const primeiro = nome.split(/\s+/)[0] || '';
  const s = saudacao(tz);
  let out = String(text)
    .replaceAll('{nome}', nome)
    .replaceAll('{primeiro_nome}', primeiro)
    .replaceAll('{telefone}', contact?.phone || '')
    .replaceAll('{Saudacao}', s[0].toUpperCase() + s.slice(1))
    .replaceAll('{saudacao}', s);
  const vars = contact?.flow_vars || {};
  for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v ?? ''));
  return out;
}

export const nowIso = () => new Date().toISOString();

/** Data local (YYYY-MM-DD) no fuso informado. */
export function localDate(tz = 'America/Sao_Paulo') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
}

/** Dia da semana (0=Dom) e minutos do dia no fuso. */
export function localClock(tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false })
      .formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return { weekday: wd, minutes: (Number(parts.hour) % 24) * 60 + Number(parts.minute) };
}

export const timeToMin = (t) => {
  const [h, m] = String(t || '0:0').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};
