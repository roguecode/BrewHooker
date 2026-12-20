// Bundles the hub's JavaScript for the ESP32's engine (QuickJS) into one file. firmware/hub/main/CMakeLists.txt
// runs it with the output path. RH_ENTRY picks the entry point in this folder: hub.ts (the hub itself, the default),
// or trial.ts and bench.ts for measuring.
//
// The hub's code (src/server) is bundled as it is. Node's modules and the packages it imports are swapped for the
// ones in node/, and the few parts that are Linux's own (BlueZ, NetworkManager, esptool...) for the ESP32's in esp/.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { posixZones } from './tz.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const server = join(repo, 'src', 'server');
const out = process.argv[2] ?? join(here, '..', 'build', 'app.js');
const entry = process.env.RH_ENTRY ?? 'hub.ts';

if (!existsSync(join(here, 'node_modules', 'readable-stream'))) {
  console.error(`firmware/hub/js has no node_modules yet: run \`npm ci\` in ${here}`);
  process.exit(1);
}

const node = (name) => join(here, 'node', `${name}.ts`);
const esp = (name) => join(here, 'esp', `${name}.ts`);
const pkg = (path) => join(here, 'node_modules', ...path.split('/'));

// Node's modules: `name` and `node:name`.
const builtins = {
  sqlite: node('sqlite'),
  crypto: node('crypto'),
  fs: node('fs'),
  'fs/promises': node('fs-promises'),
  path: node('path'),
  os: node('os'),
  perf_hooks: node('perf_hooks'),
  url: node('url'),
  child_process: node('child_process'),
  http: node('http'),
  https: node('https'),
  'dns/promises': node('dns'),
  module: node('module'),
  worker_threads: node('worker_threads'),
  events: pkg('events/events.js'),
  buffer: pkg('buffer/index.js'),
  stream: pkg('readable-stream/lib/ours/browser.js'),
  'stream/promises': pkg('readable-stream/lib/stream/promises.js'),
};

// Packages, by what the hub imports from them.
const packages = {
  fastify: node('fastify'),
  pino: node('pino'),
  qrcode: join(repo, 'node_modules', 'qrcode', 'lib', 'browser.js'),
};

// Small ones, written here: the export each package's importers use.
const virtual = {
  '@fastify/cookie': `export { cookiePlugin as default } from ${JSON.stringify(node('fastify'))};`,
  '@fastify/websocket': `export { websocketPlugin as default } from ${JSON.stringify(node('fastify'))};`,
  '@fastify/static': `export { staticPlugin as default } from ${JSON.stringify(node('fastify'))};`,
  mqtt: `import { mqtt } from ${JSON.stringify(node('packages'))}; export const connect = mqtt.connect; export default mqtt;`,
  nodemailer: `import { nodemailer } from ${JSON.stringify(node('packages'))}; export default nodemailer;`,
  'web-push': `import { webPush } from ${JSON.stringify(node('packages'))}; export default webPush;`,
  'multicast-dns': `import { multicastDns } from ${JSON.stringify(node('packages'))}; export default multicastDns;`,
  'dbus-next': `import { dbus } from ${JSON.stringify(node('packages'))}; export const { systemBus, Message, Variant, MessageType } = dbus; export default dbus;`,
  // readable-stream's: the engine has these as globals (runtime.ts, web.ts).
  'process/': 'export default globalThis.process;',
  'abort-controller': 'export const AbortController = globalThis.AbortController; export const AbortSignal = globalThis.AbortSignal;',
};

// The hub's modules that are Linux's own (or Node's), by their place in src/server, and the ESP32's in their place.
const overrides = {
  'ble/bluez.ts': esp('bluetooth'),
  'ble/listener.ts': esp('listener'),
  'screens/wifi/networkmanager.ts': esp('wifi'),
  'screens/usb/esptool.ts': esp('usb-setup'),
  'backup/check.ts': esp('db-check'),
  'backup/usb.ts': esp('usb-drive'),
  'screen/raster.ts': esp('pictures'),
  'screen/assets-files.ts': esp('pictures'),
  'screens/firmware-files.ts': esp('pictures'),
  'screens/firmware.ts': esp('screen-firmware'),
  'routes/web.ts': esp('web-app'),
  'system/platform.ts': esp('platform'),
};

const alias = { ...packages };
for (const [name, file] of Object.entries(builtins)) {
  alias[`node:${name}`] = file;
  alias[name] = file;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const esp32 = {
  name: 'esp32',
  setup(b) {
    const names = Object.keys(virtual).map(escape).join('|');
    b.onResolve({ filter: new RegExp(`^(${names})$`) }, (args) => ({ path: args.path, namespace: 'virtual' }));
    b.onResolve({ filter: /^process$/ }, () => ({ path: 'process/', namespace: 'virtual' }));
    b.onLoad({ filter: /.*/, namespace: 'virtual' }, (args) => ({ contents: virtual[args.path], loader: 'js', resolveDir: here }));

    b.onResolve({ filter: /^\.\.?\// }, (args) => {
      if (!args.importer.startsWith(server)) return undefined;
      const target = relative(server, resolve(args.resolveDir, args.path)).split(sep).join('/').replace(/\.js$/, '.ts');
      const swap = overrides[target];
      return swap ? { path: swap } : undefined;
    });
  },
};

const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));

/** As tsup.config.ts: the commit being built and whether there are uncommitted changes. */
function gitState() {
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    return { commit: git('rev-parse', '--short', 'HEAD'), changes: git('status', '--porcelain', '--untracked-files=no') !== '' };
  } catch {
    return { commit: null, changes: false };
  }
}

/**
 * The screen firmware this build is for: esp/screen-firmware.ts fetches the files from this commit and checks them
 * against these hashes. The images' details are worked out here, by the hub's own loadFirmware, as walking every byte
 * of them takes the board's JavaScript half a minute.
 */
async function screenFirmware() {
  const dir = join(repo, 'firmware', 'screen', 'bin');
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.bin'))
    .sort();
  const data = new Map(names.map((name) => [name, readFileSync(join(dir, name))]));
  const sha256 = (d) => createHash('sha256').update(d).digest('hex');
  const files = names.map((name) => ({ name, size: data.get(name).length, sha256: sha256(data.get(name)) }));

  const bundled = join(dirname(out), 'screen-firmware-check.mjs');
  await build({
    entryPoints: [join(server, 'screens', 'firmware.ts')],
    outfile: bundled,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'warning',
  });
  const { loadFirmware } = await import(pathToFileURL(bundled).href);
  const loaded = loadFirmware(names.map((name) => ({ name, data: new Uint8Array(data.get(name)) })));
  const images = [...loaded.values()].map((fw) => ({
    model: fw.model,
    chip: fw.chip,
    version: fw.version,
    size: fw.size,
    md5: fw.md5,
    file: names.find((name) => sha256(data.get(name)) === sha256(fw.data)),
    boot: fw.boot ? `${fw.model}.boot.bin` : null,
  }));

  let commit = process.env.GITHUB_SHA || null;
  try {
    commit ??= execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}
  return { commit, files, images };
}

const result = await build({
  entryPoints: [join(here, entry)],
  outfile: out,
  bundle: true,
  format: 'iife',
  platform: 'neutral',
  target: 'es2023',
  mainFields: ['module', 'main'],
  conditions: ['import', 'default'],
  alias,
  plugins: [esp32],
  define: {
    __RAPTHOOKER_VERSION__: JSON.stringify(version),
    __RAPTHOOKER_BUILD__: JSON.stringify({ ...gitState(), builtAt: Date.now() }),
    // RH_RELEASE=1 for the firmware attached to a release (.github/workflows/esp32-hub.yml): the hub updates itself
    // from releases. Anything else is a development build.
    __RAPTHOOKER_ESP_RELEASE__: JSON.stringify(process.env.RH_RELEASE === '1'),
    // Time zones for js/node/intl.ts, from this Node's zone data.
    __RAPTHOOKER_TZ__: JSON.stringify(posixZones()),
    __RAPTHOOKER_SCREEN_FIRMWARE__: JSON.stringify(await screenFirmware()),
  },
  // RH_DEBUG=1 keeps the names, for readable stacks.
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: !process.env.RH_DEBUG,
  keepNames: false,
  legalComments: 'none',
  charset: 'utf8',
  metafile: !!process.env.RH_META,
  logLevel: 'warning',
});

if (result.metafile) {
  const inputs = Object.entries(result.metafile.outputs)[0][1].inputs;
  const sizes = Object.entries(inputs)
    .map(([file, { bytesInOutput }]) => [bytesInOutput, file])
    .sort((a, b) => b[0] - a[0])
    .slice(0, 40);
  for (const [bytes, file] of sizes) console.log(`${String(bytes).padStart(8)}  ${file}`);
}
