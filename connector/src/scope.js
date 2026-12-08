// CONTEXTO de execução: cada número (sessão) e cada conta rodam no seu próprio contexto.
// Todo o código de atendimento, fluxos, lixo, comportamento etc. lê a conta/número daqui,
// então funciona igual para 1 ou para vários números ao mesmo tempo.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();

/** { org, sess } do momento (sess = null em tarefas só da conta). */
export function cur() {
  const s = als.getStore();
  if (!s) throw new Error('codigo rodando fora do contexto de uma conta/numero');
  return s;
}
export const hasScope = () => !!als.getStore();

export const inSession = (sess, fn) => als.run({ org: sess.org, sess }, fn);
export const inOrg = (org, fn, sess = null) => als.run({ org, sess }, fn);
