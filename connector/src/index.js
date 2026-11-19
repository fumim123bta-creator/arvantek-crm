// Conector WhatsApp do CRM Arvantek - ponto de entrada.
import { checkConfig, VERSION, HEARTBEAT_MS, SCHEDULER_MS, OUTBOX_POLL_MS } from './config.js';
import { log } from './log.js';

const erros = checkConfig();
if (erros.length) {
  for (const e of erros) log.error(e);
  log.error('Abra o arquivo connector\\.env no Bloco de Notas e preencha os valores.');
  process.exit(2);
}

const { sb, ctx, loadOrg, loadSettings, loadBlocklist, loadFlows } = await import('./db.js');
const { initCounter, setStatus, heartbeat, setInstance } = await import('./status.js');
const { startWA, setHandlers } = await import('./wa.js');
const { onMessages, onUpdates } = await import('./inbound.js');
const { processOutbox, handleRow } = await import('./outbox.js');
const { schedulerTick, processRun } = await import('./flows.js');
const { processCommands, processReminders, processSales, refreshCaches } = await import('./jobs.js');
const behavior = await import('./behavior.js');
const { processAI } = await import('./ai.js');

log.info(`Conector Arvantek v${VERSION} iniciando...`);
await loadOrg();
await Promise.all([loadSettings(), loadBlocklist(), loadFlows(), behavior.loadBehaviorConfig()]);
const prev = await initCounter();
if (prev?.last_seen && Date.now() - new Date(prev.last_seen).getTime() < 60_000) {
  log.warn('ATENCAO: outro conector deu sinal de vida ha menos de 1 minuto. Nao deixe dois ligados ao mesmo tempo.');
}

setHandlers({
  onMessages,
  onUpdates,
  onConnected: () => { void schedulerTick(); void processOutbox(); },
});
await startWA();

// --- Realtime (resposta imediata); os timers abaixo cobrem qualquer evento perdido
const tbl = (table, event, fn) => ({ table, event, fn });
const subs = [
  tbl('crm_outbox', 'INSERT', (p) => handleRow(p.new)),
  tbl('crm_flow_runs', '*', (p) => p.new?.status === 'running' && processRun(p.new.id)),
  tbl('crm_blocklist', '*', () => loadBlocklist()),
  tbl('crm_settings', '*', () => loadSettings()),
  tbl('crm_flows', '*', () => loadFlows()),
  tbl('crm_connector_commands', 'INSERT', () => processCommands()),
  tbl('crm_sales', 'INSERT', () => processSales()),
];
let channel = sb.channel(`conector-${ctx.orgId}`);
for (const s of subs) {
  channel = channel.on('postgres_changes', { event: s.event, schema: 'public', table: s.table, filter: `org_id=eq.${ctx.orgId}` }, (p) => {
    try { void s.fn(p); } catch (e) { log.warn('realtime:', e.message); }
  });
}
channel.subscribe((status) => {
  if (status === 'SUBSCRIBED') log.info('Realtime ligado (fila, fluxos, lista negra, comandos).');
  else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') log.warn(`Realtime: ${status} (seguindo pela verificacao periodica).`);
});

// --- timers
const every = (ms, fn) => setInterval(() => { Promise.resolve().then(fn).catch((e) => log.warn(e.message)); }, ms);
every(HEARTBEAT_MS, heartbeat);
every(SCHEDULER_MS, schedulerTick);
every(OUTBOX_POLL_MS, processOutbox);
every(5_000, processCommands);
every(60_000, processReminders);
every(30_000, processSales);
every(60_000, refreshCaches);
// comportamento dos leads
every(5 * 60_000, behavior.processNoReply);
every(60_000, behavior.processPhotoChecks);      // a rodada respeita o intervalo configurado (padrão 30 min)
every(2 * 60_000, behavior.processPixWatch);
every(10 * 60_000, behavior.processTrash);
every(60_000, behavior.processDailySummary);
every(5 * 60_000, processAI);                    // só faz algo se a IA local estiver ligada
void processCommands();
void processSales();

// --- desligar com Ctrl+C / fechar janela
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  log.info('Desligando o conector...');
  try {
    await setStatus({ state: 'disconnected', qr: null, error: 'Conector desligado no PC' });
    await setInstance({ status: 'disconnected', status_note: 'Conector desligado' });
  } catch { /* ignora */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('unhandledRejection', (e) => log.error('Erro nao tratado:', e));
