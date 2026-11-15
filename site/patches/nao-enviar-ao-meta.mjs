// Patch "Não enviar ao Meta" no Registrar venda, aplicado sobre o site publicado (site/publicado-original).
// Gera site/para-subir/ com index.html + arquivos de nome novo (os antigos continuam no servidor = volta fácil).
// Uso: node site/patches/nao-enviar-ao-meta.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(SITE, 'publicado-original');
const OUT = path.join(SITE, 'para-subir');
const OLD_INDEX = 'index-Cnac6nGx.js', NEW_INDEX = 'index-Nm1skCap.js';
const OLD_FLOW = 'FlowCanvasPage-GFibMFVT.js', NEW_FLOW = 'FlowCanvasPage-Nm1skCap.js';

function replaceOnce(text, from, to, label) {
  const n = text.split(from).length - 1;
  if (n !== 1) throw new Error(`[${label}] esperado 1 ocorrência, achei ${n}`);
  return text.replace(from, () => to);
}

let js = fs.readFileSync(path.join(SRC, 'assets', OLD_INDEX), 'utf8');
if (js.includes('nmS') || js.includes('skip_capi')) throw new Error('nomes do patch já existem no arquivo');

// ---- 1) gravar a venda com skip_capi e não chamar o meta-capi
js = replaceOnce(js,
  'ad_id:t.adId??null,manual:!!t.manual,created_by:s==null?void 0:s.id}',
  'ad_id:t.adId??null,manual:!!t.manual,created_by:s==null?void 0:s.id,...(t.skipCapi?{skip_capi:!0}:{})}',
  'insert skip_capi');
js = replaceOnce(js,
  'const o=await Zl(t.orgId);return{sale:Yl(a),capi:o}',
  'const o=t.skipCapi?{skipped:!0}:await Zl(t.orgId);return{sale:Yl(a),capi:o}',
  'nao chamar meta-capi');

// ---- 2) estado da opção (desligada por padrão) no painel de vendas do lead
js = replaceOnce(js,
  '[w,_]=f.useState(""),M=n("deals.edit");',
  '[w,_]=f.useState(""),[nmS,nmSet]=f.useState(!1),M=n("deals.edit");',
  'estado');
js = replaceOnce(js,
  'onClick:()=>{x(Cr(new Date)),u(!0)},children:"Registrar venda"',
  'onClick:()=>{x(Cr(new Date)),nmSet(!1),u(!0)},children:"Registrar venda"',
  'abrir desmarcado');
js = replaceOnce(js,
  'adId:((S=t.adSource)==null?void 0:S.sourceId)??null})',
  'adId:((S=t.adSource)==null?void 0:S.sourceId)??null,skipCapi:nmS})',
  'passar opcao');
js = replaceOnce(js,
  'const U=F.sent?"Purchase enviado ao Meta.":',
  'const U=nmS?"Não enviada ao Meta (entra no faturamento e no histórico).":F.sent?"Purchase enviado ao Meta.":',
  'aviso');
js = replaceOnce(js,
  'u(!1),p(""),v("")}catch(F){_(F.message)}',
  'u(!1),p(""),v(""),nmSet(!1)}catch(F){_(F.message)}',
  'limpar');

// ---- 3) caixinha "Não enviar ao Meta" no formulário
js = replaceOnce(js,
  'e.jsx(D,{label:"Observação (opcional)",children:A=>e.jsx(st,{id:A,value:b,onChange:G=>v(G.target.value),className:"min-h-[60px]"})}),',
  'e.jsx(D,{label:"Observação (opcional)",children:A=>e.jsx(st,{id:A,value:b,onChange:G=>v(G.target.value),className:"min-h-[60px]"})}),'
  + 'e.jsxs("label",{className:"flex cursor-pointer items-center gap-2 text-sm text-ink",children:['
  + 'e.jsx("input",{type:"checkbox",checked:nmS,onChange:G=>nmSet(G.target.checked),className:"h-4 w-4 cursor-pointer rounded accent-[var(--brand)]"}),'
  + '"Não enviar ao Meta"]}),',
  'caixinha');
js = replaceOnce(js,
  `' Um evento "Purchase" vai para o Meta com um código único (não duplica), e o fluxo de pós-venda começa, se estiver ativo.'`,
  `nmS?" Nenhum evento vai para o Meta. A venda conta no faturamento e no painel, e o fluxo de pós-venda começa, se estiver ativo.":' Um evento "Purchase" vai para o Meta com um código único (não duplica), e o fluxo de pós-venda começa, se estiver ativo.'`,
  'texto explicativo');

// ---- 4) ícone no histórico do lead
const ICON = 'A.skip_capi&&e.jsxs("span",{title:"Não enviada ao Meta","aria-label":"Não enviada ao Meta",className:"flex shrink-0 items-center gap-1 text-[10px] font-semibold text-warn desk:text-xs",children:['
  + 'e.jsxs("svg",{width:13,height:13,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:2,strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":!0,children:[e.jsx("circle",{cx:12,cy:12,r:10}),e.jsx("path",{d:"m4.9 4.9 14.2 14.2"})]}),'
  + '"Meta"]}),';
js = replaceOnce(js,
  ']})]}),M&&e.jsx("button",{type:"button",onClick:()=>d(A),className:"text-ink-muted hover:text-danger","aria-label":"Excluir venda"',
  ']})]}),' + ICON + 'M&&e.jsx("button",{type:"button",onClick:()=>d(A),className:"text-ink-muted hover:text-danger","aria-label":"Excluir venda"',
  'icone historico');

// ---- 5) nomes novos (o editor de fluxos importa o arquivo principal pelo nome)
js = js.split(OLD_FLOW).join(NEW_FLOW);
let flow = fs.readFileSync(path.join(SRC, 'assets', OLD_FLOW), 'utf8');
flow = replaceOnce(flow, `from"./${OLD_INDEX}"`, `from"./${NEW_INDEX}"`, 'import do editor');
let html = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
html = replaceOnce(html, `/crm/assets/${OLD_INDEX}`, `/crm/assets/${NEW_INDEX}`, 'index.html');

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'assets'), { recursive: true });
fs.writeFileSync(path.join(OUT, 'index.html'), html);
fs.writeFileSync(path.join(OUT, 'assets', NEW_INDEX), js);
fs.writeFileSync(path.join(OUT, 'assets', NEW_FLOW), flow);
console.log('OK ->', OUT);
