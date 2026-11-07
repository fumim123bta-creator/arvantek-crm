// Leitura SOMENTE do esquema e de amostras do banco. Nao grava nada no Supabase.
// Uso: node scripts/inspecionar-banco.mjs <pasta-de-saida>
import fs from 'node:fs';
import path from 'node:path';
import 'dotenv/config';

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SECRET_KEY;
const out = process.argv[2] || './tmp/inspecao';
if (!URL_ || !KEY || KEY.startsWith('COLE_AQUI')) {
  console.error('ERRO: preencha SUPABASE_SECRET_KEY no arquivo .env');
  process.exit(1);
}
fs.mkdirSync(out, { recursive: true });
const h = { apikey: KEY, Authorization: `Bearer ${KEY}` };

async function get(p) {
  const r = await fetch(URL_ + p, { headers: h });
  const t = await r.text();
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${t.slice(0, 300)}`);
  return JSON.parse(t);
}

const spec = await get('/rest/v1/');
fs.writeFileSync(path.join(out, 'openapi.json'), JSON.stringify(spec, null, 2));

const defs = spec.definitions || {};
const tables = Object.keys(defs).filter((n) => n.startsWith('crm_')).sort();
let resumo = '';
for (const t of tables) {
  const props = defs[t].properties || {};
  const req = new Set(defs[t].required || []);
  resumo += `\n## ${t}\n`;
  for (const [c, p] of Object.entries(props)) {
    resumo += `- ${c}: ${p.format || p.type}${req.has(c) ? ' NOT NULL' : ''}${p.default !== undefined ? ` default=${JSON.stringify(p.default)}` : ''}${p.description ? ` -- ${p.description.replace(/\n/g, ' ')}` : ''}${p.enum ? ` enum=${JSON.stringify(p.enum)}` : ''}\n`;
  }
}
const rpcs = Object.keys(spec.paths || {}).filter((p) => p.startsWith('/rpc/'));
resumo += `\n## RPCs\n${rpcs.join('\n')}\n`;
const outrasTabelas = Object.keys(defs).filter((n) => !n.startsWith('crm_'));
resumo += `\n## Outras tabelas/views\n${outrasTabelas.join('\n')}\n`;
fs.writeFileSync(path.join(out, 'esquema.md'), resumo);

// Amostras (ate 3 linhas, mais recentes quando possivel) e contagem
const amostras = {};
for (const t of tables) {
  try {
    const r = await fetch(`${URL_}/rest/v1/${t}?select=*&limit=3`, {
      headers: { ...h, Prefer: 'count=exact' },
    });
    const total = (r.headers.get('content-range') || '').split('/')[1];
    amostras[t] = { total, linhas: r.ok ? await r.json() : await r.text() };
  } catch (e) {
    amostras[t] = { erro: String(e) };
  }
}
fs.writeFileSync(path.join(out, 'amostras.json'), JSON.stringify(amostras, null, 2));

try {
  const buckets = await get('/storage/v1/bucket');
  fs.writeFileSync(path.join(out, 'buckets.json'), JSON.stringify(buckets, null, 2));
} catch (e) {
  fs.writeFileSync(path.join(out, 'buckets.json'), JSON.stringify({ erro: String(e) }));
}
console.log(`OK: ${tables.length} tabelas crm_* -> ${out}`);
