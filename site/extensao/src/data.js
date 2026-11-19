// Dados do comportamento: configuração (etapas, comportamentos, ajustes) e utilitários de consulta.
import { sb, useState, useEffect } from './crm.js';

const cache = new Map();          // orgId -> { promise, value }
const listeners = new Set();

export async function loadConfig(orgId, force = false) {
  const c = cache.get(orgId);
  if (c && !force) return c.promise;
  const promise = (async () => {
    const [st, bh, cfg, fl] = await Promise.all([
      sb.from('crm_behavior_stages').select('*').eq('org_id', orgId).order('position'),
      sb.from('crm_behaviors').select('*').eq('org_id', orgId).order('position'),
      sb.from('crm_behavior_settings').select('*').eq('org_id', orgId).maybeSingle(),
      sb.from('crm_flows').select('id,name,emoji').eq('org_id', orgId).order('name'),
    ]);
    const err = st.error || bh.error;
    if (err) throw new Error(err.message);
    const value = { stages: st.data || [], behaviors: bh.data || [], settings: cfg.data || null, flows: fl.data || [] };
    cache.set(orgId, { promise: Promise.resolve(value), value });
    return value;
  })();
  cache.set(orgId, { promise });
  promise.catch(() => cache.delete(orgId));
  return promise;
}

export function cachedConfig(orgId) { return cache.get(orgId)?.value || null; }

export function invalidateConfig(orgId) {
  cache.delete(orgId);
  for (const l of listeners) l();
}

export function useConfig(orgId) {
  const [cfg, setCfg] = useState(() => cachedConfig(orgId));
  const [error, setError] = useState(null);
  useEffect(() => {
    let alive = true;
    const run = () => loadConfig(orgId).then((v) => alive && setCfg(v)).catch((e) => alive && setError(e.message));
    run();
    listeners.add(run);
    return () => { alive = false; listeners.delete(run); };
  }, [orgId]);
  return { cfg, error };
}

/** Busca todas as linhas (o Supabase devolve no máximo 1000 por vez). */
export async function fetchAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

/** Consulta em pedaços quando a lista de ids é grande. */
export async function fetchIn(ids, chunk, build) {
  const out = [];
  for (let i = 0; i < ids.length; i += chunk) out.push(...(await fetchAll(() => build(ids.slice(i, i + chunk)))));
  return out;
}

// ---------- datas no fuso da organização
export function localYmd(tz, d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
}
export function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Início do dia (00:00 no fuso) em ISO/UTC. */
export function dayStart(tz, ymd) {
  const guess = new Date(`${ymd}T00:00:00Z`);
  const off = new Date(guess.toLocaleString('en-US', { timeZone: tz })) - new Date(guess.toLocaleString('en-US', { timeZone: 'UTC' }));
  return new Date(guess.getTime() - off).toISOString();
}

export const money = (v) => (Number(v) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
export const pct = (v) => `${((Number(v) || 0) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%`;
export const num = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : Number(v).toLocaleString('pt-BR', { maximumFractionDigits: d }));
export const time = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

export const SOURCE_LABEL = { user: 'você', auto: 'automático', ai: 'IA' };
