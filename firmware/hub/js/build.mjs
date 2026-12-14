// Bundles the hub's JavaScript for the ESP32's engine (QuickJS) into one file. firmware/hub/main/CMakeLists.txt
// runs it with the output path; RH_ENTRY picks the entry point in this folder (trial.ts for now). The Node modules
// the hub's code imports are swapped for the ones in node/, built for the ESP32.
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2] ?? join(here, '..', 'build', 'app.js');
const entry = process.env.RH_ENTRY ?? 'trial.ts';

if (!existsSync(join(here, 'node_modules', 'buffer'))) {
  console.error(`firmware/hub/js has no node_modules yet: run \`npm ci\` in ${here}`);
  process.exit(1);
}

const node = (name) => join(here, 'node', `${name}.ts`);
const swapped = {
  sqlite: node('sqlite'),
  crypto: node('crypto'),
  fs: node('fs'),
  path: node('path'),
  events: join(here, 'node_modules', 'events', 'events.js'),
  buffer: join(here, 'node_modules', 'buffer', 'index.js'),
};
const alias = {};
for (const [name, file] of Object.entries(swapped)) {
  alias[`node:${name}`] = file;
  alias[name] = file;
}

await build({
  entryPoints: [join(here, entry)],
  outfile: out,
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  target: 'es2023',
  mainFields: ['module', 'main'],
  alias,
  minify: true,
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'warning',
});
