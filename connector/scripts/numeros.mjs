// Utilitário (enquanto a tela de números do CRM não fica pronta):
//   node scripts/numeros.mjs                      -> lista contas e números (onde roda, estado, conector)
//   node scripts/numeros.mjs novo "<conta>" "<nome do número>" <pc|server>
//   node scripts/numeros.mjs mover <id-do-número> <pc|server>
// <conta> pode ser o nome (ou parte dele) ou o id. O conector certo assume o número em até 15 s e mostra o QR no CRM.
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
const [cmd, a, b, c] = process.argv.slice(2);
const RUN = { pc: 'Meu PC', server: 'Servidor', cloud: 'API oficial' };
const runner = (v) => { if (!['pc', 'server'].includes(v)) { console.error('Use pc ou server.'); process.exit(1); } return v; };

async function findOrg(q) {
  const { data } = await sb.from('crm_organizations').select('id,name');
  const hits = data.filter((o) => o.id === q || o.name.toLowerCase().includes(String(q).toLowerCase()));
  if (hits.length !== 1) { console.error(hits.length ? `Mais de uma conta com "${q}": ${hits.map((o) => o.name).join(', ')}` : `Conta "${q}" não encontrada.`); process.exit(1); }
  return hits[0];
}

if (cmd === 'novo') {
  const org = await findOrg(a);
  const { data, error } = await sb.from('crm_instances').insert({
    org_id: org.id, name: b || 'WhatsApp', kind: 'unofficial', runner: runner(c || 'server'), status: 'pending',
    provider: c === 'pc' ? 'Conector Arvantek (PC)' : 'Conector Arvantek (Servidor)',
  }).select('id').single();
  if (error) { console.error(error.message); process.exit(1); }
  console.log(`Número criado em "${org.name}" (${RUN[c || 'server']}): ${data.id}\nAbra o CRM > WhatsApp dessa conta e escaneie o QR (aparece em até 30 s).`);
} else if (cmd === 'mover') {
  const { error } = await sb.from('crm_instances').update({ runner: runner(b) }).eq('id', a);
  if (error) { console.error(error.message); process.exit(1); }
  console.log(`Número ${a} agora roda em: ${RUN[b]}. O conector atual larga em até 15 s e o outro assume (pode pedir QR de novo).`);
} else {
  const [{ data: orgs }, { data: inst }, { data: cons }] = await Promise.all([
    sb.from('crm_organizations').select('id,name').order('created_at'),
    sb.from('crm_instances').select('id,org_id,name,phone,runner,wa_state,wa_last_seen,connector_id,lease_until').order('created_at'),
    sb.from('crm_connectors').select('id,name,kind,last_seen'),
  ]);
  const ago = (t) => (t ? `${Math.round((Date.now() - new Date(t)) / 60_000)} min atrás` : 'nunca');
  console.log('\nCONECTORES');
  for (const k of cons) console.log(`  ${k.name} [${RUN[k.kind]}] - sinal ${ago(k.last_seen)}`);
  for (const o of orgs) {
    console.log(`\nCONTA: ${o.name}  (${o.id})`);
    const list = inst.filter((i) => i.org_id === o.id);
    if (!list.length) console.log('  (sem números)');
    for (const i of list) {
      const con = cons.find((k) => k.id === i.connector_id);
      const live = i.lease_until && new Date(i.lease_until) > new Date();
      console.log(`  ${i.name} ${i.phone ? '+' + i.phone : ''} | roda em: ${RUN[i.runner]} | estado: ${i.wa_state || '-'} | ${live ? `rodando em ${con?.name}` : 'sem conector agora'} | id ${i.id}`);
    }
  }
}
process.exit(0);
