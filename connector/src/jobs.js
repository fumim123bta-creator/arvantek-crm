// Tarefas periodicas: comandos do CRM, lembretes de follow-up, pos-venda e atualizacao de configuracoes.
import { sb, ctx, loadSettings, loadBlocklist, loadFlows, isContactBlocked, notifyMembers } from './db.js';
import { log } from './log.js';
import { sessions } from './registry.js';
import { startRun } from './flows.js';
import { readLocal, writeLocal } from './status.js';
import { nowIso } from './util.js';
import { onSale, loadBehaviorConfig, buildDailyReport, behaviorSettings } from './behavior.js';
import { testModel, scoreContact } from './ai.js';
import { computeMemory } from './olheiro.js';
import { generateProposals } from './assistant.js';
import { analyzeIncident } from './incidents.js';
import { testCloud } from './aicloud.js';
import { saveWeeklyReport, mondayOf } from './weekly.js';
import { CONNECTOR_KIND } from './config.js';
import { localDate } from './util.js';

// ----- comandos enviados pelo CRM (botoes "Reiniciar conexao" / "Desconectar") — roda no conector líder da conta
export async function processCommands() {
  const J = ctx.org.jobs;
  if (J.cmdBusy) return;
  J.cmdBusy = true;
  try {
    // comandos de um número específico (args.instance_id) ficam para o conector que roda aquele número
    const { data } = await sb.from('crm_connector_commands').select('*').eq('org_id', ctx.orgId).is('done_at', null).is('args->>instance_id', null).order('created_at');
    for (const c of data || []) {
      const old = Date.now() - new Date(c.created_at).getTime() > 10 * 60_000;
      await sb.from('crm_connector_commands').update({ done_at: nowIso(), result: old ? 'expirado' : 'ok' }).eq('id', c.id);
      if (old) continue;
      log.info(`Comando do CRM: ${c.command}`);
      const mine = [...sessions.values()].filter((s) => s.org.orgId === ctx.orgId);
      if (c.command === 'restart') for (const s of mine) await s.start();          // reinicia os números da conta que rodam aqui
      else if (c.command === 'logout') await ctx.sess?.logout();                   // o cartão do CRM é do número principal
      else if (c.command === 'ai_test') {
        // Testar conexão com a IA local (só o conector do PC fala com o LM Studio/Ollama)
        let result;
        if (CONNECTOR_KIND !== 'pc') result = 'erro: a IA local roda no conector do seu PC, e o número principal desta conta está no servidor';
        else {
          try {
            await loadBehaviorConfig();
            const r = await testModel(behaviorSettings());
            result = r.ok ? `ok: respondeu em ${(r.ms / 1000).toFixed(1)} s` : `erro: o modelo respondeu, mas fora do formato (${r.text})`;
          } catch (e) {
            result = `erro: ${e.name === 'TimeoutError' ? 'demorou mais de 2 minutos' : e.message}`;
          }
        }
        await sb.from('crm_connector_commands').update({ result }).eq('id', c.id);
      }
      else if (c.command === 'daily_report') {
        const day = localDate(ctx.orgTz);
        const data = { ...(await buildDailyReport(day)), partial: true };
        const { error } = await sb.from('crm_daily_reports').upsert({ org_id: ctx.orgId, day, data }, { onConflict: 'org_id,day' });
        await sb.from('crm_connector_commands').update({ result: error ? `erro: ${error.message}` : 'ok' }).eq('id', c.id);
      }
      else if (c.command === 'ai_score') {
        // "Analisar de novo" no painel do lead (termômetro)
        let result;
        if (CONNECTOR_KIND !== 'pc') result = 'erro: a IA local roda no conector do seu PC';
        else {
          try {
            await loadBehaviorConfig();
            const { data: cv } = await sb.from('crm_conversations').select('id').eq('contact_id', c.args?.contact_id).order('last_message_at', { ascending: false }).limit(1);
            const s = cv?.[0] ? await scoreContact(c.args.contact_id, cv[0].id) : null;
            result = s ? `ok: ${s.score} (${s.temp})` : 'erro: sem mensagem do lead para analisar (ou está no LIXO)';
          } catch (e) {
            result = `erro: ${e.name === 'TimeoutError' ? 'a IA demorou mais de 2 minutos' : e.message}`;
          }
        }
        await sb.from('crm_connector_commands').update({ result }).eq('id', c.id);
      }
      else if (c.command === 'ai_proposals') {
        // "Procurar melhorias agora" (IA local)
        let result;
        if (CONNECTOR_KIND !== 'pc') result = 'erro: a IA local roda no conector do seu PC';
        else { try { const n = await generateProposals(); result = `ok: ${n} sugestão(ões) nova(s)`; } catch (e) { result = `erro: ${e.message}`; } }
        await sb.from('crm_connector_commands').update({ result }).eq('id', c.id);
      }
      else if (c.command === 'incident_analyze') {
        // "Analisar de novo" numa queda de número
        let result;
        try {
          const { data: inc } = await sb.from('crm_number_incidents').select('*').eq('id', c.args?.incident_id).eq('org_id', ctx.orgId).maybeSingle();
          if (!inc?.instance_id) result = 'erro: queda não encontrada';
          else { await loadBehaviorConfig(); const r = await analyzeIncident(inc); result = r.status === 'pending' ? 'erro: a IA local não respondeu (o LM Studio está aberto?)' : 'ok: analisada'; }
        } catch (e) { result = `erro: ${e.message}`; }
        await sb.from('crm_connector_commands').update({ result }).eq('id', c.id);
      }
      else if (c.command === 'olheiro_memory') {
        // "Recalcular agora" na Memória do Olheiro (só contagens do histórico)
        let result;
        try { await loadBehaviorConfig(); const m = await computeMemory(); result = m ? `ok: ${m.stats.length} comportamento(s) com histórico` : 'erro: comportamentos ainda não carregados'; }
        catch (e) { result = `erro: ${e.message}`; }
        await sb.from('crm_connector_commands').update({ result }).eq('id', c.id);
      }
      else if (c.command === 'ai_cloud_test') {
        // "Testar" em Configurações → IA (chave de API): qualquer conector líder pode testar
        const result = await testCloud(ctx.orgId).catch((e) => `erro: ${e.message}`);
        await sb.from('crm_connector_commands').update({ result }).eq('id', c.id);
      }
      else if (c.command === 'weekly_report') {
        // "Gerar agora": a semana atual até este momento (parcial)
        let result = 'ok';
        try {
          await loadBehaviorConfig();
          await saveWeeklyReport(mondayOf(localDate(ctx.orgTz)), true);
        } catch (e) { result = `erro: ${e.message}`; }
        await sb.from('crm_connector_commands').update({ result }).eq('id', c.id);
      }
      else await sb.from('crm_connector_commands').update({ result: 'comando desconhecido' }).eq('id', c.id);
    }
  } catch (e) {
    log.warn('Comandos:', e.message);
  } finally { J.cmdBusy = false; }
}

// ----- comandos de UM número (botões do cartão do número): roda em cada sessão deste conector
export async function processSessionCommands() {
  const sess = ctx.sess;
  if (!sess?.instanceId || sess.cmdBusy) return;
  sess.cmdBusy = true;
  try {
    const { data, error } = await sb.from('crm_connector_commands').select('id,command,created_at').eq('org_id', ctx.orgId).is('done_at', null)
      .eq('args->>instance_id', sess.instanceId).order('created_at');
    if (error) return;
    for (const c of data || []) {
      const old = Date.now() - new Date(c.created_at).getTime() > 10 * 60_000;
      await sb.from('crm_connector_commands').update({ done_at: nowIso(), result: old ? 'expirado' : 'ok' }).eq('id', c.id);
      if (old) continue;
      sess.log('info', `Comando do CRM para este numero: ${c.command}`);
      if (c.command === 'restart') await sess.start();
      else if (c.command === 'logout') await sess.logout();       // desconecta e mostra QR novo
    }
  } catch (e) {
    sess.log('warn', 'Comandos do numero:', e.message);
  } finally { sess.cmdBusy = false; }
}

// ----- lembretes de follow-up (tarefas vencidas -> sino do CRM)
export async function processReminders() {
  const { data, error } = await sb.from('crm_tasks').select('*').eq('org_id', ctx.orgId).eq('done', false)
    .is('reminded_at', null).lte('due_at', nowIso()).limit(50);
  if (error) return log.warn('Lembretes:', error.message);
  for (const t of data || []) {
    await sb.from('crm_tasks').update({ reminded_at: nowIso() }).eq('id', t.id);
    if (t.contact_id && (await isContactBlocked(t.contact_id))) continue; // LIXO: nenhum follow-up
    await notifyMembers(`Lembrete: ${t.title}`, '/tarefas', t.assignee_id || t.created_by || null);
    log.info(`Lembrete enviado: ${t.title}`);
  }
}

// ----- pos-venda: fluxo com system_key "post_sale" comeca a cada venda registrada
export async function processSales() {
  const local = readLocal();
  if (!local.lastSaleAt) { writeLocal({ lastSaleAt: nowIso() }); return; }
  const { data, error } = await sb.from('crm_sales').select('*').eq('org_id', ctx.orgId).gt('created_at', local.lastSaleAt).order('created_at').limit(50);
  if (error) return log.warn('Vendas:', error.message);
  if (!data?.length) return;
  const flow = [...ctx.flows.values()].find((f) => f.system_key === 'post_sale' && f.active);
  for (const sale of data) {
    writeLocal({ lastSaleAt: sale.created_at });
    await onSale(sale).catch((e) => log.warn('comportamento:', e.message));
    if (!flow || !sale.contact_id) continue;
    log.info(`Venda registrada: iniciando pos-venda para o contato ${sale.contact_id.slice(0, 8)}`);
    await startRun({ flowId: flow.id, contactId: sale.contact_id, conversationId: sale.conversation_id || null, origin: 'post_sale' });
  }
}

// ----- recarrega configuracoes, lista negra e fluxos
export async function refreshCaches() {
  await Promise.all([loadSettings(), loadBlocklist(), loadFlows(), loadBehaviorConfig()]);
}
