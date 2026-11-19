// Patch v2 "Comportamento dos leads", aplicado sobre a v1 (site/versoes/v1-nao-enviar-meta).
// Gera site/para-subir/ com index.html + arquivos de nome novo + a extensão (assets/arv-comportamento-*.js).
// Os arquivos antigos continuam no servidor: para voltar, basta subir o index.html da versão anterior.
// Uso: node site/patches/comportamento.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExtension } from '../extensao/build.mjs';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(SITE, 'versoes', 'v1-nao-enviar-meta');
const OUT = path.join(SITE, 'para-subir');
const OLD_INDEX = 'index-Nm1skCap.js', NEW_INDEX = 'index-Cmp2Bhv7.js';
const OLD_FLOW = 'FlowCanvasPage-Nm1skCap.js', NEW_FLOW = 'FlowCanvasPage-Cmp2Bhv7.js';

function replaceOnce(text, from, to, label) {
  const n = text.split(from).length - 1;
  if (n !== 1) throw new Error(`[${label}] esperado 1 ocorrência, achei ${n}`);
  return text.replace(from, () => to);
}

const ext = await buildExtension(NEW_INDEX);
let js = fs.readFileSync(path.join(SRC, 'assets', OLD_INDEX), 'utf8');
if (js.includes('__ArvSlot')) throw new Error('patch já aplicado neste arquivo');

// ---- 1) pontos de encaixe + proteção contra erro da extensão + carregamento
const SLOT = 'class __ArvBoundary extends f.Component{constructor(p){super(p);this.state={err:null}}static getDerivedStateFromError(err){return{err}}'
  + 'componentDidCatch(x){console.warn("[comportamento] erro na extensao",x)}render(){return this.state.err?null:this.props.children}}'
  + 'function __ArvSlot(p){const[,r]=f.useState(0);f.useEffect(()=>{const l=()=>r(x=>x+1);window.addEventListener("arv-ext",l);return()=>window.removeEventListener("arv-ext",l)},[]);'
  + 'const x=window.__arvExt,C=x&&x[p.name];return C?e.jsx(__ArvBoundary,{children:e.jsx(C,p)}):null}';
js = replaceOnce(js, 'uc();Hi(document.getElementById("root"))', SLOT + 'uc();Hi(document.getElementById("root"))', 'slot');
js = replaceOnce(js, '}));export{qe as A,', `}));import("./${ext.name}").then(m=>{window.__arvExt=m.default;window.dispatchEvent(new Event("arv-ext"))}).catch(x=>console.warn("[comportamento] extensao nao carregou",x));export{Te as ArvPageHeader,te as ArvCardHeader,J as ArvBadge,qe as A,`, 'carregar extensao');

// ---- 2) barra de comportamento no chat, logo abaixo dos chips de fluxo
js = replaceOnce(js,
  'o.real&&e.jsx(e0,{contact:C,conversationId:t.id},C.id),',
  'o.real&&e.jsx(e0,{contact:C,conversationId:t.id},C.id),o.real&&e.jsx(__ArvSlot,{name:"chatBar",contact:C,conversationId:t.id},"arv-"+C.id),',
  'barra do chat');

// ---- 3) LIXO com motivo
js = replaceOnce(js,
  'children:e.jsxs("ul",{className:"list-disc space-y-1 pl-5 text-sm text-ink-muted",children:[e.jsxs("li",{children:["O número ",',
  'children:e.jsxs(e.Fragment,{children:[e.jsxs("ul",{className:"list-disc space-y-1 pl-5 text-sm text-ink-muted",children:[e.jsxs("li",{children:["O número ",',
  'lixo: abre fragmento');
js = replaceOnce(js,
  '"Dá para desfazer a qualquer momento."})]})})]})}function If(',
  '"Dá para desfazer a qualquer momento."})]}),e.jsx(__ArvSlot,{name:"trashReason",contact:_,conversationId:t.id})]})})]})}function If(',
  'lixo: motivo');
js = replaceOnce(js,
  'onClick:()=>{d(null),F(!0)}',
  'onClick:()=>{d(null),F(!0),window.__arvExt&&window.__arvExt.onTrash&&window.__arvExt.onTrash(_.id,t.id,i.id)}',
  'lixo: gravar motivo');

// ---- 4) página "Comportamento" (rota + menu)
js = replaceOnce(js,
  'e.jsx(ue,{path:"relatorio",element:e.jsx(E0,{})}),',
  'e.jsx(ue,{path:"comportamento",element:e.jsx(__ArvSlot,{name:"page"})}),e.jsx(ue,{path:"relatorio",element:e.jsx(E0,{})}),',
  'rota');
js = replaceOnce(js,
  '{to:"/relatorio",label:"Relatório",icon:Ni},',
  '{to:"/comportamento",label:"Comportamento",icon:Ln},{to:"/relatorio",label:"Relatório",icon:Ni},',
  'menu');

// ---- 5) nomes novos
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
fs.writeFileSync(path.join(OUT, 'assets', ext.name), ext.code);
console.log('OK ->', OUT, '| extensao:', ext.name, `${Math.round(ext.code.length / 1024)} KB`);
