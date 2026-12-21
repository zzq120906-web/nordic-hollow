// 打包脚本：把 src 下的 ES 模块与 three 打成一个文件，减少 GitHub Pages 上的请求数与体积
// 用法：node build.mjs
// 产物：src/app.min.js（已 minify）+ index.html 中 __APPVER__ / 旧 hash 替换为内容哈希，规避 Pages 10 分钟缓存
import esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const outfile = 'src/app.min.js';

await esbuild.build({
  entryPoints: ['src/main.js'],
  bundle: true,
  format: 'esm',
  target: ['es2020'],
  minify: true,
  legalComments: 'none',
  outfile,
  logLevel: 'info',
});

const buf = await readFile(outfile);
const hash = createHash('sha1').update(buf).digest('hex').slice(0, 8);
console.log(`built ${outfile}  ${buf.length} bytes  ver=${hash}`);

// index.html 里两处引用（预取 + module src）都带同一个版本号
const htmlPath = 'index.html';
let html = await readFile(htmlPath, 'utf8');
html = html
  .replace(/app\.min\.js\?v=__APPVER__/g, `app.min.js?v=${hash}`)
  .replace(/app\.min\.js\?v=[0-9a-f]{6,12}/g, `app.min.js?v=${hash}`);

// styles.css 不走 bundler，但它同样会被 Pages 缓存 10 分钟。
// 改样式却不改版本号，用户就会看到"我明明改了怎么没变" —— 所以按内容哈希一起刷新。
const css = await readFile('styles.css');
const cssHash = createHash('sha1').update(css).digest('hex').slice(0, 8);
html = html.replace(/styles\.css(\?v=[0-9a-f]{6,12})?/g, `styles.css?v=${cssHash}`);

await writeFile(htmlPath, html);
console.log(`index.html → app.min.js?v=${hash}  styles.css?v=${cssHash}`);
