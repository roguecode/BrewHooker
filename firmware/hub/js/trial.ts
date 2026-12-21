/**
 * The trial on the board: the benchmark (`js bench()`) and the hub's own database code on the microSD card
 * (`js storeTest()`), run from the serial console.
 */
import './runtime.js';
import './bench.js';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../../src/server/db.js';

const DIR = '/sd/trial';
const PILL = 'trial-pill';
const DAY = 86_400_000;

function ms(start: number): string {
  return `${(performance.now() - start).toFixed(0)} ms`;
}

function reading(ts: number, i: number) {
  return {
    ts,
    sg: 1.05 - i * 0.000002,
    temp: 18 + (i % 10) / 10,
    velocity: -1.5,
    battery: 80,
    rssi: -70,
    x: 10,
    y: 20,
    z: 1000,
    flags: 0,
  };
}

/** Opens (creating and migrating) a database on the card, records into it as the hub does, and reads it back. */
export function storeTest(count = 3000): void {
  const file = `${DIR}/rapthooker.db`;
  mkdirSync(DIR, { recursive: true });
  rmSync(file, { force: true });
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-journal`, { force: true });
  console.log(`storeTest: SQLite ${__sqlite.version()}, ${count} readings`);

  let t = performance.now();
  let store = new Store(file);
  console.log(`created and migrated to schema ${store.schemaVersion} in ${ms(t)}`);

  const start = Math.floor(Date.now() / DAY) * DAY - 30 * DAY;
  t = performance.now();
  store.transaction(() => {
    for (let i = 0; i < count; i++) store.addReading(PILL, reading(start + i * 600_000, i));
  });
  console.log(`${count} readings in one transaction: ${ms(t)}`);

  const singles = 30;
  t = performance.now();
  for (let i = 0; i < singles; i++) store.addReading(PILL, reading(start + (count + i) * 600_000, count + i));
  console.log(`one reading at a time (each committed to the card): ${((performance.now() - t) / singles).toFixed(1)} ms each`);

  const end = start + (count + singles) * 600_000;
  t = performance.now();
  const h = store.history(PILL, start, end, { maxPoints: 1500, gapMs: 3_600_000, offsets: { gravity: 0, temperature: 0 } });
  console.log(`history of ${((end - start) / DAY).toFixed(0)} days: ${h.ts.length} points in ${ms(t)}`);
  t = performance.now();
  const json = JSON.stringify(h);
  console.log(`  as JSON: ${(json.length / 1024).toFixed(0)} KB in ${ms(t)}`);

  t = performance.now();
  store.close();
  store = new Store(file);
  const n = store.countReadings(PILL);
  console.log(`closed and opened again in ${ms(t)}: ${n} readings (expected ${count + singles})`);

  // A second connection on the same file while the hub's is open, as the backup check does.
  t = performance.now();
  const check = new DatabaseSync(file, { readOnly: true });
  const result = check.prepare('PRAGMA quick_check').all();
  check.close();
  store.addReading(PILL, reading(end + 600_000, count + singles));
  console.log(`quick_check on a second connection: ${JSON.stringify(result)} in ${ms(t)}; still recording`);
  store.close();
  console.log(`database file: ${(statSync(file).size / 1024).toFixed(0)} KB`);
}

(globalThis as Record<string, unknown>).storeTest = storeTest;
console.log('trial: `js bench()` runs the benchmark, `js storeTest()` the database on the card');
