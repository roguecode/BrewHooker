// Packs the built web app (src/web/dist) into one file for the ESP32 hub's image, which main/js_http.c serves:
//   node firmware/hub/js/pack-web.mjs <out.bin>
// Text files are gzipped; the hashed assets are marked to be cached for good and index.html, sw.js and the manifest
// not at all, as the Pi serves them (src/server/routes/web.ts). Builds the web app first if it hasn't been.
// Format: "RHWEB001", u32 count, then per file u16+path, u16+type, u8 flags, u32 offset, u32 length; then the data.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const dist = join(repo, 'src', 'web', 'dist');
const out = process.argv[2] ?? join(here, '..', 'build', 'web.bin');

if (!existsSync(join(dist, 'index.html'))) {
  console.log('Building the web app (src/web) first');
  const r = spawnSync('npm', ['run', 'build', '-w', 'src/web'], { cwd: repo, stdio: 'inherit', shell: true });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};
const GZIP = 1;
const IMMUTABLE = 2;
const NO_CACHE = 4;
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.svg', '.txt', '.ico']);

function* walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

const files = [];
for (const file of walk(dist)) {
  const path = `/${relative(dist, file).replace(/\\/g, '/')}`;
  const ext = extname(file).toLowerCase();
  let data = readFileSync(file);
  let flags = 0;
  if (COMPRESSIBLE.has(ext)) {
    const gz = gzipSync(data, { level: 9 });
    if (gz.length < data.length) {
      data = gz;
      flags |= GZIP;
    }
  }
  if (/(sw\.js|index\.html|manifest\.webmanifest)$/.test(path)) flags |= NO_CACHE;
  else if (path.startsWith('/assets/')) flags |= IMMUTABLE;
  files.push({ path, type: TYPES[ext] ?? 'application/octet-stream', flags, data });
}

const parts = [];
const head = Buffer.alloc(12);
head.write('RHWEB001', 0, 'ascii');
head.writeUInt32LE(files.length, 8);
parts.push(head);
let offset = 0;
for (const f of files) {
  const path = Buffer.from(f.path, 'utf8');
  const type = Buffer.from(f.type, 'utf8');
  const e = Buffer.alloc(2 + path.length + 2 + type.length + 1 + 8);
  let at = e.writeUInt16LE(path.length, 0);
  at += path.copy(e, at);
  at = e.writeUInt16LE(type.length, at);
  at += type.copy(e, at);
  at = e.writeUInt8(f.flags, at);
  at = e.writeUInt32LE(offset, at);
  e.writeUInt32LE(f.data.length, at);
  parts.push(e);
  offset += f.data.length;
}
for (const f of files) parts.push(f.data);
const blob = Buffer.concat(parts);
writeFileSync(out, blob);
console.log(`web app packed: ${files.length} files, ${(blob.length / 1024).toFixed(0)} KB`);
