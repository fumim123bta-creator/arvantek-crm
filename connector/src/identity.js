// IDENTIDADE do conector: ID + token próprios (arquivo conector-id.json, fora do backup).
// O banco guarda só o hash do token. Cada execução ganha um ID de execução, usado na trava dos números.
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { sb, must } from './db.js';
import { IDENTITY_FILE, CONNECTOR_KIND, CONNECTOR_NAME, VERSION } from './config.js';
import { log } from './log.js';
import { nowIso } from './util.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export async function loadIdentity() {
  let idf = null;
  try { idf = JSON.parse(fs.readFileSync(IDENTITY_FILE, 'utf8')); } catch { /* primeira vez */ }

  let row = null;
  if (idf?.id) {
    const { data } = await sb.from('crm_connectors').select('id,kind,token_hash,name').eq('id', idf.id).maybeSingle();
    if (data && data.token_hash === sha(idf.token)) row = data;
    else log.warn('Identidade do conector nao confere com o banco: registrando de novo.');
  }
  if (!row) {
    const token = crypto.randomBytes(24).toString('base64url');
    row = must(await sb.from('crm_connectors').insert({ name: CONNECTOR_NAME, kind: CONNECTOR_KIND, token_hash: sha(token), host: os.hostname(), version: VERSION })
      .select('id,kind,token_hash,name').single(), 'registrar conector');
    idf = { id: row.id, token, kind: CONNECTOR_KIND };
    fs.writeFileSync(IDENTITY_FILE, JSON.stringify(idf, null, 2));
    log.info(`Conector registrado: ${CONNECTOR_NAME} (${CONNECTOR_KIND}) ${row.id}`);
  }
  if (row.kind !== CONNECTOR_KIND || row.name !== CONNECTOR_NAME) {
    await sb.from('crm_connectors').update({ kind: CONNECTOR_KIND, name: CONNECTOR_NAME }).eq('id', row.id);
  }
  const bootId = crypto.randomUUID().slice(0, 8);
  await sb.from('crm_connectors').update({ started_at: nowIso(), last_seen: nowIso(), version: VERSION, host: os.hostname() }).eq('id', row.id);
  return { id: row.id, kind: CONNECTOR_KIND, name: CONNECTOR_NAME, owner: `${row.id}:${bootId}` };
}

export async function connectorHeartbeat(identity, info) {
  const { error } = await sb.from('crm_connectors').update({ last_seen: nowIso(), version: VERSION, info }).eq('id', identity.id);
  if (error) log.warn('Sinal de vida do conector:', error.message);
}
