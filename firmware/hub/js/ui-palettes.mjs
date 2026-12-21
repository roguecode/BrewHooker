// The board's screen comes in the web app's colours: each palette (src/web/app/theme.ts) dark and light, from
// app/styles.css and app/palettes.css, written into a C table of main/ui_internal.h's ui_palette_t.
// Usage: node ui-palettes.mjs <out.c>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, '..', '..', '..', 'src', 'web', 'app');
const out = process.argv[2];
if (!out) throw new Error('usage: node ui-palettes.mjs <out.c>');

const styles = readFileSync(join(app, 'styles.css'), 'utf8');
const palettesCss = readFileSync(join(app, 'palettes.css'), 'utf8');
const theme = readFileSync(join(app, 'theme.ts'), 'utf8');

/** The custom properties a block sets. */
function block(css, selector) {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) throw new Error(`no "${selector}" block`);
  const body = css.slice(at, css.indexOf('\n}', at));
  return Object.fromEntries([...body.matchAll(/^\s*--([a-z0-9-]+):\s*(.+?);$/gm)].map((m) => [m[1], m[2]]));
}

const list = theme.slice(theme.indexOf('export const PALETTES'));
const palettes = [...list.matchAll(/id: '([a-z]+)',\s*label: tk\('([^']+)'\),[\s\S]*?swatch: '([^']+)'/g)].map((m) => ({
  id: m[1],
  label: m[2],
  swatch: m[3],
}));
if (palettes[0]?.id !== 'violet') throw new Error("couldn't read the palettes from theme.ts");

const root = block(styles, ':root');
const rootLight = block(styles, ":root[data-theme='light']");

function color(value, name) {
  let m = value.match(/^#([0-9a-f]{6})$/i);
  if (m) return { rgb: parseInt(m[1], 16), a: 1 };
  m = value.match(/^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/);
  if (m) return { rgb: (+m[1] << 16) | (+m[2] << 8) | +m[3], a: m[4] === undefined ? 1 : +m[4] };
  throw new Error(`--${name}: can't read "${value}"`);
}

const stops = (value) => [...value.matchAll(/#([0-9a-f]{6})/gi)].map((m) => parseInt(m[1], 16));
/** A gradient's colours and where each is (0 to 100), four of them (the last repeated if it has fewer). */
function gradient(value) {
  const found = [...value.matchAll(/#([0-9a-f]{6})(?:\s+([\d.]+)%)?/gi)].map((m, i, all) => ({
    rgb: parseInt(m[1], 16),
    at: m[2] === undefined ? Math.round((i * 100) / Math.max(1, all.length - 1)) : Math.round(+m[2]),
  }));
  if (found.length < 2 || found.length > 4) throw new Error(`can't read the gradient "${value}"`);
  while (found.length < 4) found.push(found[found.length - 1]);
  return found;
}
const channels = (c) => [(c >> 16) & 255, (c >> 8) & 255, c & 255];
const join3 = ([r, g, b]) => (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b);
const mix = (a, b, t) => join3(channels(a).map((v, i) => v + (channels(b)[i] - v) * t));
const opa = (a) => Math.round(a * 255);

function palette(vars, light, swatch) {
  const get = (name) => {
    if (!(name in vars)) throw new Error(`no --${name}`);
    return color(vars[name], name);
  };
  const solid = (name) => get(name).rgb;
  const accent = stops(vars.accent);
  const strong = stops(vars['accent-strong']);
  if (accent.length < 2 || strong.length < 3) throw new Error("couldn't read --accent or --accent-strong");
  const surface = get('surface'),
    surface2 = get('surface-2'),
    surface3 = get('surface-3');
  const border = get('border'),
    backdrop = get('backdrop');
  const glows = ['bg-glow-1', 'bg-glow-2', 'bg-glow-3'].map(get);
  return {
    light,
    bg: solid('bg'),
    surface: surface.rgb,
    surface_solid: solid('surface-solid'),
    surface2: surface2.rgb,
    surface3: surface3.rgb,
    border: border.rgb,
    text: solid('text'),
    muted: solid('muted'),
    faint: solid('faint'),
    violet: solid('violet'),
    violet2: solid('violet-2'),
    violet_light: accent[0],
    // Buttons and the selected segment: --accent-strong as two stops (they're drawn as a straight gradient).
    accent_a: strong[1],
    accent_b: mix(strong[2], strong[strong.length - 1], 0.35),
    pressed: mix(strong[1], 0, 0.12),
    on_accent: solid('on-accent'),
    success: solid('success'),
    warning: solid('warning'),
    danger: solid('danger'),
    temp: solid('series-temp'),
    backdrop: backdrop.rgb,
    opa_surface: opa(surface.a),
    opa_surface2: opa(surface2.a),
    opa_surface3: opa(surface3.a),
    opa_border: opa(border.a),
    opa_border_strong: opa(get('border-strong').a),
    opa_backdrop: opa(backdrop.a),
    glow: glows.map((g) => g.rgb),
    glow_a: glows.map((g) => g.a),
    accent: gradient(vars['accent-strong']).map((s) => s.rgb),
    accent_at: gradient(vars['accent-strong']).map((s) => s.at),
    swatch: stops(swatch),
  };
}

const hex = (v) => `0x${v.toString(16).padStart(6, '0')}`;
const field = (k, v) =>
  typeof v === 'boolean'
    ? `.${k} = ${v}`
    : Array.isArray(v)
      ? `.${k} = {${v.map((x) => (k === 'glow_a' ? `${x}f` : k === 'accent_at' ? x : hex(x))).join(', ')}}`
      : `.${k} = ${k.startsWith('opa_') ? v : hex(v)}`;
const struct = (p) =>
  `{${Object.entries(p)
    .map(([k, v]) => field(k, v))
    .join(', ')}}`;

const rows = palettes.map(({ id, swatch }) => {
  const dark = id === 'violet' ? root : { ...root, ...block(palettesCss, `:root[data-palette='${id}'][data-theme='dark']`) };
  const light =
    id === 'violet'
      ? { ...root, ...rootLight }
      : { ...root, ...rootLight, ...block(palettesCss, `:root[data-palette='${id}'][data-theme='light']`) };
  return `    {   // ${id}\n        ${struct(palette(dark, false, swatch))},\n        ${struct(palette(light, true, swatch))},\n    },`;
});

writeFileSync(
  out,
  `// Made by js/ui-palettes.mjs from the web app's colours: don't edit.\n#include "ui_internal.h"\n\n` +
    `_Static_assert(UI_PALETTE_COUNT == ${palettes.length}, "UI_PALETTE_COUNT is the number of palettes in theme.ts");\n\n` +
    `const char *const UI_PALETTE_NAMES[UI_PALETTE_COUNT] = {${palettes.map((p) => JSON.stringify(p.label)).join(', ')}};\n\n` +
    `const ui_palette_t UI_PALETTES[UI_PALETTE_COUNT][2] = {\n${rows.join('\n')}\n};\n`,
);
