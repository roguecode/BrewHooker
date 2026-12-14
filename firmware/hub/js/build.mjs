// Bundles the hub's JavaScript for the ESP32's engine (QuickJS) into one file. firmware/hub/main/CMakeLists.txt
// runs it with the output path; RH_ENTRY picks the entry point in this folder (bench.ts for now).
import { build } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ?? join(here, '..', 'build', 'app.js');
const entry = process.env.RH_ENTRY ?? 'bench.ts';

await build({
  entryPoints: [join(here, entry)],
  outfile: out,
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  target: 'es2023',
  mainFields: ['module', 'main'],
  minify: true,
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'warning',
});
