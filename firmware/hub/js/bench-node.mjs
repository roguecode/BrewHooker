// Runs the hub's ESP32 bundle on this computer, with Node standing in for the ESP32's natives, to compare timings:
//   node firmware/hub/js/bench-node.mjs [--jitless]
// (--jitless runs it in Node's interpreter, which is closer to the ESP32's engine than its compiler.)
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const bundle = join(tmpdir(), 'rapthooker-hub-bench.js');

if (!process.execArgv.includes('--jitless')) {
  const r = spawnSync(process.execPath, [join(here, 'build.mjs'), bundle], { stdio: 'inherit', env: process.env });
  if (r.status !== 0) process.exit(r.status ?? 1);
  if (process.argv.includes('--jitless')) {
    const child = spawnSync(process.execPath, ['--jitless', fileURLToPath(import.meta.url)], { stdio: 'inherit', env: process.env });
    process.exit(child.status ?? 1);
  }
}

const timers = new Map();
let next = 1;
const start = performance.now();
const natives = {
  log: (_level, text) => console.log(text),
  now: () => performance.now() - start,
  setTimer: (ms, fn) => {
    const id = next++;
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms),
    );
    return id;
  },
  clearTimer: (id) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
  },
  memory: () => {
    const m = process.memoryUsage();
    return { internalFree: 0, internalLowest: 0, psramFree: 0, psramTotal: 0, engineUsed: m.heapUsed, engineObjects: 0, stackFree: 0 };
  },
  gc: () => {},
};

const context = vm.createContext({ __rh: natives, Date, Math, JSON });
vm.runInContext(readFileSync(bundle, 'utf8'), context, { filename: 'app.js' });
