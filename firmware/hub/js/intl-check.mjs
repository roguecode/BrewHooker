// Checks js/node/intl.ts (with js/tz.mjs's rules) against Node's own Intl: offsets in every zone over two years,
// numbers, plurals and the clock in the screens' languages. node js/intl-check.mjs
import { build } from 'esbuild';
import { posixZones } from './tz.mjs';

const zones = posixZones();
const out = await build({
  entryPoints: [new URL('./node/intl.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  define: { __RAPTHOOKER_TZ__: JSON.stringify(zones) },
});
const realIntl = globalThis.Intl;
const realToLocale = Number.prototype.toLocaleString;
delete globalThis.Intl;
const mod = await import(`data:text/javascript,${encodeURIComponent(out.outputFiles[0].text)}`);
const mine = mod.default;
globalThis.Intl = realIntl;
Number.prototype.toLocaleString = realToLocale;

let bad = 0;
const year = new Date().getUTCFullYear() + 1;
for (const zone of Object.keys(zones)) {
  const fmt = new realIntl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const ours = new mine.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
  for (let t = Date.UTC(year, 0, 1); t < Date.UTC(year + 1, 0, 1); t += 7 * 3600e3) {
    const a = fmt.format(t).replace(/^24/, '00');
    const b = ours.format(t);
    if (a !== b) {
      if (bad++ < 10) console.log('zone', zone, new Date(t).toISOString(), a, b, zones[zone]);
      break;
    }
  }
}
for (const l of ['en', 'en-GB', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'pt-BR']) {
  for (const n of [0, 1, 2, 5, 12, 22, 1.5, 1234.5, 12345.678, -0.5, 1000000, 1234567]) {
    for (const [min, max] of [
      [0, 0],
      [0, 2],
      [1, 1],
    ]) {
      const a = new realIntl.NumberFormat(l, { minimumFractionDigits: min, maximumFractionDigits: max }).format(n);
      const b = new mine.NumberFormat(l, { minimumFractionDigits: min, maximumFractionDigits: max }).format(n);
      if (a !== b && bad++ < 20) console.log('number', l, n, min, max, JSON.stringify(a), JSON.stringify(b));
    }
    const pa = new realIntl.PluralRules(l).select(n);
    const pb = new mine.PluralRules(l).select(n);
    if (pa !== pb && bad++ < 30) console.log('plural', l, n, pa, pb);
  }
  const t = Date.UTC(2026, 11, 14, 21, 5);
  const ca = new realIntl.DateTimeFormat(l, { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin' }).format(t);
  const cb = new mine.DateTimeFormat(l, { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin' }).format(t);
  if (ca !== cb && bad++ < 40) console.log('clock', l, JSON.stringify(ca), JSON.stringify(cb));
}
console.log(bad ? `${bad} difference(s)` : `all the same (${Object.keys(zones).length} zones)`);
process.exitCode = bad ? 1 : 0;
