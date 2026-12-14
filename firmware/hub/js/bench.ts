/**
 * The trial: how fast the hub's own code runs on the ESP32's engine. Run at start-up, and again with `js bench()` on
 * the serial console. `node firmware/hub/js/bench-node.mjs` runs the same bundle on a computer to compare.
 */
import './runtime.js';
import { predictFermentation, relayBodySchema } from '@rapthooker/shared';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

function time(name: string, runs: number, fn: () => unknown): number {
  const start = performance.now();
  for (let i = 0; i < runs; i++) fn();
  const ms = (performance.now() - start) / runs;
  console.log(`${name}: ${ms < 10 ? ms.toFixed(2) : ms.toFixed(0)} ms`);
  return ms;
}

/** Ten days of a fermentation, a reading every 5 minutes. */
function readings(): { t: number; g: number }[] {
  const pts: { t: number; g: number }[] = [];
  for (let i = 0; i < 10 * 24 * 12; i++) {
    const h = i / 12;
    pts.push({ t: T0 + i * 300_000, g: 1.012 + 0.038 / (1 + Math.exp(0.08 * (h - 60))) + Math.sin(i) * 0.0003 });
  }
  return pts;
}

/** A chart's worth of history, as the API sends it: 1500 points of 7 series. */
function history(): Record<string, (number | null)[]> {
  const h: Record<string, (number | null)[]> = { ts: [], gravity: [], temperature: [], velocity: [], battery: [], rssi: [], tilt: [] };
  for (let i = 0; i < 1500; i++) {
    h.ts!.push(T0 + i * 600_000);
    h.gravity!.push(Math.round((1.05 - i * 0.00002) * 10000) / 10000);
    h.temperature!.push(Math.round((18 + Math.sin(i / 50)) * 100) / 100);
    h.velocity!.push(i % 7 === 0 ? null : -1.5);
    h.battery!.push(80);
    h.rssi!.push(-70 - (i % 10));
    h.tilt!.push(Math.round(45 + Math.cos(i / 30) * 100) / 100);
  }
  return h;
}

const relayBody = {
  relay: 'shed',
  adverts: Array.from({ length: 10 }, (_, i) => ({
    address: `AA:BB:CC:DD:EE:${String(i).padStart(2, '0')}`,
    rssi: -70,
    manufacturerData: { '16722': '5054020001bc09485c929b4483d4ae291b3203f79e6400' },
  })),
};

export function bench(): void {
  const mem = () => {
    const m = __rh.memory();
    return `engine ${(m.engineUsed / 1024).toFixed(0)} KB, PSRAM free ${(m.psramFree / 1048576).toFixed(1)} MB, internal free ${(m.internalFree / 1024).toFixed(0)} KB, stack left ${(m.stackFree / 1024).toFixed(0)} KB`;
  };
  console.log(`bench: start (${mem()})`);
  const pts = readings();
  time('fermentation prediction, 10 days of readings', 1, () => predictFermentation(pts, { og: 1.05, now: T0 + 240 * HOUR }));
  time('relay request checked (zod), 10 adverts', 20, () => relayBodySchema.parse(relayBody));
  let json = '';
  time('chart history built (1500 points x 7)', 5, () => history());
  time('chart history to JSON', 5, () => (json = JSON.stringify(history())));
  console.log(`  (${(json.length / 1024).toFixed(0)} KB of JSON)`);
  time('chart history from JSON', 5, () => JSON.parse(json));
  time('SVG text, 3000 elements', 5, () => {
    let s = '';
    for (let i = 0; i < 3000; i++)
      s += `<path d="M${(i * 0.1).toFixed(1)} ${(Math.sin(i) * 50).toFixed(2)}L${i} 0" fill="#a78bfa" opacity="0.5"/>`;
    return s.length;
  });
  time('100k small objects', 2, () => {
    const a: { i: number; s: string }[] = [];
    for (let i = 0; i < 100_000; i++) a.push({ i, s: 'x' });
    return a.length;
  });
  time('Map, 50k set and get', 2, () => {
    const m = new Map<string, number>();
    for (let i = 0; i < 50_000; i++) m.set(`k${i}`, i);
    let n = 0;
    for (let i = 0; i < 50_000; i++) n += m.get(`k${i}`)!;
    return n;
  });
  const mac = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
  time('regex, 10k addresses', 2, () => {
    let n = 0;
    for (let i = 0; i < 10_000; i++) if (mac.test(`AA:BB:CC:DD:${(i % 256).toString(16).padStart(2, '0')}:FF`)) n++;
    return n;
  });
  time('sort 50k numbers', 2, () => Array.from({ length: 50_000 }, (_, i) => (i * 7919) % 50_000).sort((a, b) => a - b));
  console.log(`bench: done (${mem()})`);
}

(globalThis as Record<string, unknown>).bench = bench;
console.log('the hub engine is up: run the benchmark with `js bench()`');
