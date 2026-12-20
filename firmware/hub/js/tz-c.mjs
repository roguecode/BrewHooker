// Every time zone with its POSIX rule, as js/node/intl.ts has them, for the hub's set-up on its screen and from a phone
// (main/setup.c): written into a C file when the firmware is built. Usage: node tz-c.mjs <out.c>
import { writeFileSync } from 'node:fs';
import { posixZones } from './tz.mjs';

const out = process.argv[2];
if (!out) throw new Error('usage: node tz-c.mjs <out.c>');

const zones = posixZones();
const names = Object.keys(zones)
  .filter((n) => n !== 'UTC')
  .sort();
const lines = ['UTC', ...names].map((n) => `    {${JSON.stringify(n)}, ${JSON.stringify(zones[n])}},`);
writeFileSync(
  out,
  [
    '// Made by js/tz-c.mjs when the firmware is built.',
    '#include "setup.h"',
    '',
    'const setup_zone_t SETUP_ZONES[] = {',
    ...lines,
    '};',
    `const int SETUP_ZONE_COUNT = ${lines.length};`,
    '',
  ].join('\n'),
);
