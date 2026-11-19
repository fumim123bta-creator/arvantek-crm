// Gera o arquivo da extensão (assets/arv-comportamento-XXXXXXXX.js).
// Uso: import { buildExtension } from './build.mjs'  (o patch do site chama isto)
//      ou: node build.mjs <nome-do-index.js>   (só para testar o build)
import * as esbuild from 'esbuild';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const REACT_FILE = 'react-CB24VXFL.js';

export async function buildExtension(indexFile) {
  const r = await esbuild.build({
    entryPoints: [path.join(DIR, 'src', 'main.js')],
    bundle: true, format: 'esm', minify: true, write: false, target: 'es2020', charset: 'utf8',
    plugins: [{
      name: 'crm-externos',
      setup(b) {
        b.onResolve({ filter: /^crm-index$/ }, () => ({ path: `./${indexFile}`, external: true }));
        b.onResolve({ filter: /^crm-react$/ }, () => ({ path: `./${REACT_FILE}`, external: true }));
      },
    }],
  });
  const code = r.outputFiles[0].text;
  const hash = crypto.createHash('sha256').update(code).digest('base64url').replace(/[-_]/g, 'x').slice(0, 8);
  return { name: `arv-comportamento-${hash}.js`, code };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const out = await buildExtension(process.argv[2] || 'index-XXXX.js');
  console.log(out.name, out.code.length, 'bytes');
}
