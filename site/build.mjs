// Bundles site/src/app.js (and the lounge modules and viem it imports) into site/public/app.js.
//   npx esbuild@0.28 is enough: node site/build.mjs (with esbuild installed) or
//   npx esbuild site/src/app.js --bundle --format=esm --target=es2022 --minify --outfile=site/public/app.js
import { build } from 'esbuild';

await build({
  entryPoints: [new URL('./src/app.js', import.meta.url).pathname],
  outfile: new URL('./public/app.js', import.meta.url).pathname,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
});
