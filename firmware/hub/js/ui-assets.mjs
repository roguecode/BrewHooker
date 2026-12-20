// The board's screen draws the web app's own icons and logo (main/ui_theme.c renders them with ThorVG when it
// starts): this writes them into a C file, from src/web/app/components/Icon.tsx and src/web/public/icons/icon.svg.
// Usage: node ui-assets.mjs <out.c>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const out = process.argv[2];
if (!out) throw new Error('usage: node ui-assets.mjs <out.c>');

// The icons the screen uses (main/ui_internal.h's icon_t, in this order).
const ICONS = [
  'wifi',
  'wifiOff',
  'bluetooth',
  'sliders',
  'tv',
  'grid',
  'rows',
  'check',
  'x',
  'left',
  'right',
  'refresh',
  'lock',
  'alert',
  'thermometer',
  'battery',
  'clock',
  'sun',
  'info',
  'key',
  'eye',
  'eyeOff',
  'activity',
  'cpu',
  'beer',
];

const source = readFileSync(join(repo, 'src', 'web', 'app', 'components', 'Icon.tsx'), 'utf8');
const table = source.slice(source.indexOf('const PATHS = {'), source.indexOf('} satisfies'));
const entries = new Map();
const starts = [...table.matchAll(/^ {2}([a-zA-Z0-9]+): /gm)];
starts.forEach((m, i) => entries.set(m[1], table.slice(m.index, starts[i + 1]?.index ?? table.length)));

const kebab = (name) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function svgOf(name) {
  const body = entries.get(name);
  if (!body) throw new Error(`Icon.tsx has no "${name}" icon`);
  const shapes = [...body.matchAll(/<(path|rect|circle)\b([^>]*?)\/>/g)].map(([, tag, attrs]) => {
    const converted = attrs.replace(/([a-zA-Z]+)=/g, (_, a) => `${kebab(a)}=`).replace(/currentColor/g, '#fff');
    return `<${tag}${converted.trimEnd()}/>`;
  });
  if (!shapes.length) throw new Error(`couldn't read the "${name}" icon from Icon.tsx`);
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" ' +
    `stroke-linecap="round" stroke-linejoin="round">${shapes.join('')}</svg>`
  );
}

const logo = readFileSync(join(repo, 'src', 'web', 'public', 'icons', 'icon.svg'), 'utf8')
  .replace(/\s*\n\s*/g, ' ')
  .trim();
const c = (s) => JSON.stringify(s);

writeFileSync(
  out,
  `// Made by js/ui-assets.mjs from the web app's icons: don't edit.\n#include <stddef.h>\n\n` +
    `const char *const UI_ICON_SVG[] = {\n${ICONS.map((n) => `    ${c(svgOf(n))},  // ${n}`).join('\n')}\n};\n` +
    `const size_t UI_ICON_COUNT = ${ICONS.length};\n\nconst char UI_LOGO_SVG[] = ${c(logo)};\n`,
);
