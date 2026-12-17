// Conector WhatsApp do CRM Arvantek v1 — VÁRIAS CONTAS e VÁRIOS NÚMEROS.
// O mesmo programa roda no seu PC (CONNECTOR_KIND=pc) e no servidor (CONNECTOR_KIND=server):
// cada um só assume os números marcados para ele, com trava para nunca rodar o mesmo número em dois lugares.
import http from 'node:http';
import fs from 'node:fs';
import { checkConfig, VERSION, CONNECTOR_KIND, HEALTH_PORT, LEGACY_AUTH_DIR, LEASE_TTL_S, HEARTBEAT_MS, SCHEDULER_MS, OUTBOX_POLL_MS } from './config.js';
import { log } from './log.js';

const erros = checkConfig();
if (erros.length) {
  for (const e of erros) log.error(e);
  log.error('Abra o arquivo connector\\.env e preencha os valores.');
  process.exit(2);
}

const { sb, getOrg, allOrgs, loadSettings, loadBlocklist, loadFlows } = await import('./db.js');
const { inOrg, inSession } = await import('./scope.js');
const { initCounter, heartbeat } = await import('./status.js');
const { Session, setHandlers } = await import('./wa.js');
const { sessions, ledOrgs, activeOrgs, primarySessionOf } = await import('./registry.js');
const { onMessages, onUpdates } = await import('./inbound.js');
const { processOutbox, handleRow } = await import('./outbox.js');
const { schedulerTick, processRun } = await import('./flows.js');
const { processCommands, processSessionCommands, processReminders, processSales, refreshCaches } = await import('./jobs.js');
const behavior = await import('./behavior.js');
const { processAI } = await import('./ai.js');
const { processWebhooks } = await import('./webhooks.js');
const { processWeeklyReport } = await import('./weekly.js');
const { processOlheiro, processMemory } = await import('./olheiro.js');
const { processChat, processProposals } = await import('./assistant.js');
const { processIncidents } = await import('./incidents.js');
const seen = await import('./read.js');
const { onNumberDisconnected, watchOffline } = await import('./alerts.js');
const { loadIdentity, connectorHeartbeat } = await import('./identity.js');

log.info(`Conector Arvantek v${VERSION} (${CONNECTOR_KIND === 'server' ? 'SERVIDOR' : 'MEU PC'}) iniciando...`);
const identity = await loadIdentity();
log.info(`Conector: ${identity.name} | id ${identity.id}`);

setHandlers({
  onMessages,
  onUpdates,
  onConnected: (sess) => inOrg(sess.org, () => { void schedulerTick(); void processOutbox(); }),
  onDisconnected: (sess, reason) => onNumberDisconnected(sess, reason),
});

// ------------------------------------------------------------ números deste conector
// sessão do conector antigo (1 número): vai para o número que o cartão da conta mostrava
const legacyInstances = new Set();
if (CONNECTOR_KIND === 'pc' && fs.existsSync(LEGACY_AUTH_DIR)) {
  const { data } = await sb.from('crm_connector_status').select('instance_id');
  for (const r of data || []) if (r.instance_id) legacyInstances.add(r.instance_id);
}

const claim = async (instanceId) => {
  const { data, error } = await sb.rpc('crm_claim_instance', { p_instance: instanceId, p_owner: identity.owner, p_runner: CONNECTOR_KIND, p_connector: identity.id, p_ttl_seconds: LEASE_TTL_S });
  if (error) { log.warn('Trava do numero:', error.message); return false; }
  return data === true;
};
const release = (instanceId) => sb.rpc('crm_release_instance', { p_instance: instanceId, p_owner: identity.owner });

async function stopSession(sess, note) {
  sessions.delete(sess.instanceId);
  sess.org.sessions.delete(sess.instanceId);
  await sess.stop(note);
  await release(sess.instanceId);
  sess.log('info', `Numero liberado (${note}).`);
}

let stopping = false;
const busyWarned = new Set();
let syncing = false;
async function syncInstances() {
  if (syncing || stopping) return;
  syncing = true;
  try {
    const { data, error } = await sb.from('crm_instances')
      .select('id,org_id,name,phone,runner,kind,created_at,wa_last_seen,wa_sent_today').eq('kind', 'unofficial').order('created_at');
    if (error) return log.warn('Numeros:', error.message);
    const primary = new Map();
    for (const i of data) if (!primary.has(i.org_id)) primary.set(i.org_id, i.id);
    const wanted = new Map(data.filter((i) => i.runner === CONNECTOR_KIND).map((i) => [i.id, i]));

    for (const s of [...sessions.values()]) if (!wanted.has(s.instanceId)) await stopSession(s, 'Numero passou para outro lugar');

    for (const inst of wanted.values()) {
      const isPrimary = primary.get(inst.org_id) === inst.id;
      const running = sessions.get(inst.id);
      if (running) { running.isPrimary = isPrimary; continue; }
      if (!(await claim(inst.id))) {
        if (!busyWarned.has(inst.id)) { log.warn(`Numero ${inst.name || inst.id} esta em uso por outro conector (trava ativa). Aguardando...`); busyWarned.add(inst.id); }
        continue;
      }
      busyWarned.delete(inst.id);
      const org = await getOrg(inst.org_id);
      await inOrg(org, async () => { await behavior.loadBehaviorConfig(); await seen.initSeen(); });
      const adoptLegacy = legacyInstances.has(inst.id) && fs.existsSync(LEGACY_AUTH_DIR);
      if (adoptLegacy) legacyInstances.clear();
      const sess = new Session(org, inst, { isPrimary, adoptLegacy });
      initCounter(sess, inst);
      sessions.set(inst.id, sess);
      org.sessions.set(inst.id, sess);
      sess.log('info', `Numero assumido por este conector${isPrimary ? ' (principal da conta)' : ''}.`);
      void sess.start();
    }
  } catch (e) {
    log.warn('Sincronizar numeros:', e.message);
  } finally { syncing = false; }
}

async function renewLeases() {
  for (const s of [...sessions.values()]) {
    if (!(await claim(s.instanceId))) await stopSession(s, 'Outro conector assumiu este numero');
  }
}

await syncInstances();

// ------------------------------------------------------------ Realtime (todas as contas)
let syncTimer = null;
const orgOf = (p) => allOrgs().find((o) => o.orgId === (p.new?.org_id || p.old?.org_id));
const onLed = (p, fn) => { const o = orgOf(p); const s = o && primarySessionOf(o.orgId); if (s) void inOrg(o, fn, s); };
const subs = [
  ['crm_outbox', 'INSERT', (p) => handleRow(p.new)],
  ['crm_flow_runs', '*', (p) => p.new?.status === 'running' && processRun(p.new.id)],
  ['crm_blocklist', '*', (p) => { const o = orgOf(p); if (o) void loadBlocklist(o); }],
  ['crm_settings', '*', (p) => { const o = orgOf(p); if (o) void loadSettings(o); }],
  ['crm_flows', '*', (p) => { const o = orgOf(p); if (o) void loadFlows(o); }],
  ['crm_connector_commands', 'INSERT', (p) => onLed(p, processCommands)],
  ['crm_sales', 'INSERT', (p) => onLed(p, processSales)],
  ['crm_conversations', 'UPDATE', (p) => p.new?.unread === 0 && seen.markConversationSeen(p.new)],
  ['crm_instances', '*', () => { clearTimeout(syncTimer); syncTimer = setTimeout(() => void syncInstances(), 2000); }],
];
let channel = sb.channel(`conector-${identity.id}`);
for (const [table, event, fn] of subs) {
  channel = channel.on('postgres_changes', { event, schema: 'public', table }, (p) => {
    try { void fn(p); } catch (e) { log.warn('realtime:', e.message); }
  });
}
channel.subscribe((status) => {
  if (status === 'SUBSCRIBED') log.info('Realtime ligado (todas as contas).');
  else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') log.warn(`Realtime: ${status} (seguindo pela verificacao periodica).`);
});

// ------------------------------------------------------------ tarefas periódicas
const every = (ms, fn) => setInterval(() => { Promise.resolve().then(fn).catch((e) => log.warn(e.message)); }, ms);
const forSessions = (fn) => Promise.all([...sessions.values()].map((s) => inSession(s, fn).catch((e) => s.log('warn', e.message))));
const forActiveOrgs = (fn) => Promise.all(activeOrgs().map((o) => inOrg(o, fn).catch((e) => log.warn(`[${o.name}]`, e.message))));
const forLedOrgs = (fn) => Promise.all(ledOrgs().map((s) => inOrg(s.org, fn, s).catch((e) => log.warn(`[${s.org.name}]`, e.message))));

every(15_000, syncInstances);
every(30_000, renewLeases);
every(HEARTBEAT_MS, async () => {
  await forSessions(() => heartbeat());
  await connectorHeartbeat(identity, { numeros: [...sessions.values()].map((s) => ({ conta: s.org.name, numero: s.status.phone, estado: s.status.state })) });
});
every(SCHEDULER_MS, () => forActiveOrgs(schedulerTick));
every(OUTBOX_POLL_MS, () => forActiveOrgs(processOutbox));
every(5_000, () => forLedOrgs(processCommands));
every(4_000, () => forSessions(processSessionCommands));            // Reiniciar / Desconectar e gerar QR de cada número
every(60_000, () => forLedOrgs(processReminders));
every(30_000, () => forLedOrgs(processSales));
every(15_000, () => forLedOrgs(processWebhooks));                  // webhooks de saída (Configurações → Webhooks)
every(60_000, () => forActiveOrgs(refreshCaches));
// comportamento dos leads
every(5 * 60_000, () => forLedOrgs(behavior.processNoReply));
every(60_000, () => forSessions(behavior.processPhotoChecks));     // respeita o intervalo configurado (padrão 30 min)
every(2 * 60_000, () => forSessions(behavior.processPixWatch));
every(10 * 60_000, () => forLedOrgs(behavior.processTrash));
every(60_000, () => forLedOrgs(behavior.processDailySummary));
every(10 * 60_000, () => forLedOrgs(processWeeklyReport));          // relatório semanal (segunda, 7h)
// IA local: só no conector do SEU PC (é lá que o LM Studio/Ollama roda) e só nas contas com a IA ligada
if (CONNECTOR_KIND === 'pc') every(5 * 60_000, () => forLedOrgs(processAI));
// Olheiro (IA local escolhendo a próxima ação): também só no PC; nasce desligado
if (CONNECTOR_KIND === 'pc') every(10_000, () => forLedOrgs(processOlheiro));
if (CONNECTOR_KIND === 'pc') every(60 * 60_000, () => forLedOrgs(processMemory));
if (CONNECTOR_KIND === 'pc') every(4_000, () => forLedOrgs(processChat));          // conversa com a IA local
if (CONNECTOR_KIND === 'pc') every(60_000, () => forLedOrgs(processIncidents));   // análise das quedas dos números
if (CONNECTOR_KIND === 'pc') every(60 * 60_000, () => forLedOrgs(processProposals)); // sugestões de melhoria (1x por dia)
every(10_000, () => forSessions(seen.processSeen));                // visualização quando você abre a conversa no CRM
every(60_000, watchOffline);                                       // aviso: número sem conector
setTimeout(() => void forLedOrgs(processCommands), 3000);
setTimeout(() => void forLedOrgs(processSales), 5000);

// ------------------------------------------------------------ saúde (só no servidor, só local)
if (HEALTH_PORT) {
  http.createServer((req, res) => {
    const body = JSON.stringify({
      ok: true, versao: VERSION, conector: identity.name, tipo: CONNECTOR_KIND,
      numeros: [...sessions.values()].map((s) => ({ conta: s.org.name, numero: s.status.phone, estado: s.status.state, conectado: s.connected })),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  }).listen(HEALTH_PORT, '127.0.0.1', () => log.info(`Saude em http://127.0.0.1:${HEALTH_PORT}`));
}

// ------------------------------------------------------------ desligar
async function shutdown() {
  if (stopping) return;
  stopping = true;
  log.info('Desligando o conector...');
  const note = CONNECTOR_KIND === 'server' ? 'Conector do servidor desligado' : 'Conector desligado no PC';
  try { await Promise.all([...sessions.values()].map((s) => stopSession(s, note))); } catch { /* ignora */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('unhandledRejection', (e) => log.error('Erro nao tratado:', e));
