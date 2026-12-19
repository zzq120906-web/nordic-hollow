// 打包脚本：把 src 下的 ES 模块与 three 打成一个文件，减少 GitHub Pages 上的请求数与体积
// 用法：node build.mjs
import esbuild from 'esbuild';

const res = await esbuild.build({
  entryPoints: ['src/main.js'],
  bundle: true,
  format: 'esm',
  target: ['es2020'],
  minify: true,
  legalComments: 'none',
  outfile: 'src/app.min.js',
  logLevel: 'info',
});
console.log('built src/app.min.js');
