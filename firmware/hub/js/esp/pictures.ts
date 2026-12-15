/**
 * Screen pictures on the ESP32, in place of src/server/screen/raster.ts and assets-files.ts (resvg as WebAssembly,
 * which the board can't run): ThorVG draws the same SVG with the same fonts (main/pictures.c). ThorVG's SVG text has no
 * font-weight, text-anchor, letter-spacing or tspans of their own, so the text is laid out here first with the hub's
 * own font metrics (as render.ts measures it), into plain <text> elements ThorVG draws as they are.
 */
import { Buffer } from 'buffer';
import type { ScreenFormat } from '@rapthooker/shared';
import { FONT_WEIGHTS, TextMeasure, type FontWeight, type ScreenAssets } from '../../../../src/server/screen/assets.js';

export const CONTENT_TYPES: Record<ScreenFormat, string> = { png: 'image/png', jpg: 'image/jpeg', bmp: 'image/bmp' };

let measure: TextMeasure | null = null;

type Attrs = Map<string, string>;

function attrsOf(s: string): Attrs {
  const out: Attrs = new Map();
  for (const m of s.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) out.set(m[1]!, m[2]!);
  return out;
}

const attrText = (a: Attrs): string => [...a].map(([k, v]) => ` ${k}="${v}"`).join('');

const unescape = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');

const escape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function weightOf(value: string | undefined): FontWeight {
  const w = Number(value) || 400;
  return FONT_WEIGHTS.reduce((best, f) => (Math.abs(f - w) < Math.abs(best - w) ? f : best), FONT_WEIGHTS[0]);
}

const num = (v: string | undefined, fallback = 0): number => {
  const n = Number.parseFloat(v ?? '');
  return Number.isFinite(n) ? n : fallback;
};

const fmt = (n: number): string => String(Math.round(n * 100) / 100);

/** What ThorVG doesn't do itself, laid out into plain <text> elements. */
const HANDLED = ['x', 'dx', 'font-family', 'font-weight', 'letter-spacing', 'text-anchor'];

function layoutText(m: TextMeasure, doc: Doc, attrStr: string, inner: string): string {
  const base = attrsOf(attrStr);
  const runs: { text: string; attrs: Attrs }[] = [];
  for (const part of inner.matchAll(/<tspan\b([^>]*)>([\s\S]*?)<\/tspan>|([^<]+)/g)) {
    if (part[3] !== undefined) runs.push({ text: unescape(part[3]), attrs: new Map(base) });
    else runs.push({ text: unescape(part[2]!), attrs: new Map([...base, ...attrsOf(part[1]!)]) });
  }
  const sized = runs.map((r) => {
    const size = num(r.attrs.get('font-size'), 16);
    const weight = weightOf(r.attrs.get('font-weight'));
    const spacing = num(r.attrs.get('letter-spacing'));
    const dx = num(r.attrs.get('dx'));
    const chars = [...r.text];
    const advances = chars.map((ch) => m.width(ch, { size, weight }) + spacing);
    return { ...r, weight, spacing, dx, chars, width: dx + advances.reduce((a, b) => a + b, 0), advances };
  });
  const total = sized.reduce((a, r) => a + r.width, 0);
  const anchor = base.get('text-anchor');
  let x = num(base.get('x')) - (anchor === 'middle' ? total / 2 : anchor === 'end' ? total : 0);
  const gradient = wholeTextGradient(doc, base, x, total, Math.max(...sized.map((r) => num(r.attrs.get('font-size'), 16))));
  let out = '';
  for (const r of sized) {
    x += r.dx;
    const attrs = new Map([...r.attrs].filter(([k]) => !HANDLED.includes(k)));
    attrs.set('font-family', `Inter-${r.weight}`);
    const graded = gradient && attrs.get('fill') === base.get('fill');
    const y = num(attrs.get('y'));
    const piece = (at: number, text: string): string => {
      if (graded) attrs.set('fill', `url(#${gradient(at, y)})`);
      return `<text x="${fmt(at)}"${attrText(attrs)}>${escape(text)}</text>`;
    };
    if (!r.spacing) {
      if (r.text) out += piece(x, r.text);
      x += r.width - r.dx;
      continue;
    }
    // Letter by letter, spaced as on a Pi.
    r.chars.forEach((ch, i) => {
      if (ch.trim()) out += piece(x, ch);
      x += r.advances[i]!;
    });
  }
  return out;
}

// ---------------------------------------------------------------- gradients and filters ThorVG draws differently

interface Doc {
  gradients: Map<string, { tag: string; attrs: Attrs; inner: string }>;
  saturations: Map<string, number>;
  extra: string[];
  count: number;
}

function docOf(svg: string): Doc {
  const gradients: Doc['gradients'] = new Map();
  for (const g of svg.matchAll(/<(linearGradient|radialGradient)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const attrs = attrsOf(g[2]!);
    const id = attrs.get('id');
    if (id) gradients.set(id, { tag: g[1]!, attrs, inner: g[3]! });
  }
  const saturations = new Map<string, number>();
  for (const f of svg.matchAll(/<filter\b([^>]*)>([\s\S]*?)<\/filter>/g)) {
    const id = attrsOf(f[1]!).get('id');
    const m = /^\s*<feColorMatrix\b[^>]*type="saturate"[^>]*values="([\d.]+)"[^>]*\/>\s*$/.exec(f[2]!);
    if (id && m) saturations.set(id, Number(m[1]));
  }
  return { gradients, saturations, extra: [], count: 0 };
}

const urlId = (v: string | undefined): string | null => /^url\(#([^)]+)\)$/.exec(v ?? '')?.[1] ?? null;

/**
 * A text filled with a gradient over its own box (the default) is one box on a Pi, but separate pieces here: the same
 * gradient over the whole text, so every piece shows its part of it. ThorVG puts a text's gradient where the text
 * starts (x and the baseline), so each piece gets its own copy, moved to it. Gives the id for a piece at x, y.
 */
function wholeTextGradient(doc: Doc, base: Attrs, x0: number, width: number, size: number): ((x: number, y: number) => string) | null {
  const id = urlId(base.get('fill'));
  const g = id ? doc.gradients.get(id) : undefined;
  if (!g || g.tag !== 'linearGradient' || g.attrs.has('gradientTransform')) return null;
  const [gx1, gy1, gx2, gy2] = ['x1', 'y1', 'x2', 'y2'].map((k, i) => num(g.attrs.get(k), i === 2 ? 1 : 0)) as [
    number,
    number,
    number,
    number,
  ];
  let line: [number, number, number, number];
  if (g.attrs.get('gradientUnits') === 'userSpaceOnUse') {
    if (['x1', 'y1', 'x2', 'y2'].some((k) => g.attrs.get(k)?.includes('%'))) return null;
    line = [gx1, gy1, gx2, gy2];
  } else {
    // The glyphs' box: digits and capitals stand about 0.73 em above the baseline.
    const y0 = num(base.get('y')) - size * 0.73;
    const bw = Math.max(width, 1);
    const bh = Math.max(size * 0.73, 1);
    const dx = gx2 - gx1;
    const dy = gy2 - gy1;
    const len = dx * dx + dy * dy || 1;
    // Where t runs 0 to 1 in the box, as a vector in the picture's coordinates.
    const a = dx / (bw * len);
    const b = dy / (bh * len);
    const e = a * a + b * b || 1;
    const x1 = x0 + gx1 * bw;
    const y1 = y0 + gy1 * bh;
    line = [x1, y1, x1 + a / e, y1 + b / e];
  }
  const attrs = new Map([...g.attrs].filter(([k]) => !['id', 'x1', 'y1', 'x2', 'y2'].includes(k)));
  attrs.set('gradientUnits', 'userSpaceOnUse');
  const rest = attrText(attrs);
  return (x, y) => {
    const newId = `${id}-text${doc.count++}`;
    const [x1, y1, x2, y2] = [line[0] - x, line[1] - y, line[2] - x, line[3] - y].map(fmt);
    doc.extra.push(`<linearGradient id="${newId}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"${rest}>${g.inner}</linearGradient>`);
    return newId;
  };
}

/** A colour with feColorMatrix saturate applied, in linear RGB as SVG filters work. */
function saturate(hex: string, s: number): string {
  const lin = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const [r, g, b] = lin as [number, number, number];
  const out = [
    (0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b,
    (0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b,
    (0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b,
  ].map((l) => {
    const v = Math.min(1, Math.max(0, l));
    const c = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
    return Math.round(c * 255)
      .toString(16)
      .padStart(2, '0');
  });
  return `#${out.join('')}`;
}

const expandHex = (h: string): string => (h.length === 4 ? `#${[...h.slice(1)].map((c) => c + c).join('')}` : h).toLowerCase();

/** Colours (and the gradients they use) with saturation s applied. */
function saturateMarkup(doc: Doc, markup: string, s: number): string {
  return markup
    .replace(
      /\b(fill|stroke|stop-color)="(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})"/g,
      (_, attr: string, hex: string) => `${attr}="${saturate(expandHex(hex), s)}"`,
    )
    .replace(/\b(fill|stroke)="url\(#([^)]+)\)"/g, (whole, attr: string, id: string) => {
      const g = doc.gradients.get(id);
      if (!g) return whole;
      const newId = `${id}-sat${String(s).replace('.', '')}`;
      if (!doc.gradients.has(newId)) {
        const attrs = new Map(g.attrs);
        attrs.set('id', newId);
        const inner = g.inner.replace(
          /\bstop-color="(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})"/g,
          (_m, hex: string) => `stop-color="${saturate(expandHex(hex), s)}"`,
        );
        doc.gradients.set(newId, { tag: g.tag, attrs, inner });
        doc.extra.push(`<${g.tag}${attrText(attrs)}>${inner}</${g.tag}>`);
      }
      return `${attr}="url(#${newId})"`;
    });
}

/** <g filter="url(#saturate)"> (an offline device): its colours made greyer here, as ThorVG has no colour matrix. */
function applySaturation(doc: Doc, svg: string): string {
  if (!doc.saturations.size) return svg;
  let out = '';
  let at = 0;
  const open = /<g\b([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = open.exec(svg))) {
    const attrs = attrsOf(m[1]!);
    const s = doc.saturations.get(urlId(attrs.get('filter')) ?? '');
    if (s === undefined) continue;
    // The matching </g>.
    let depth = 1;
    const tags = /<g\b[^>]*>|<\/g>/g;
    tags.lastIndex = open.lastIndex;
    let t: RegExpExecArray | null;
    let end = -1;
    while ((t = tags.exec(svg))) {
      depth += t[0] === '</g>' ? -1 : t[0].endsWith('/>') ? 0 : 1;
      if (depth === 0) {
        end = t.index;
        break;
      }
    }
    if (end < 0) break;
    attrs.delete('filter');
    out += svg.slice(at, m.index) + `<g${attrText(attrs)}>` + saturateMarkup(doc, svg.slice(open.lastIndex, end), s) + '</g>';
    at = end + 4;
    open.lastIndex = at;
  }
  return out + svg.slice(at);
}

export function layoutSvgText(svg: string, m: TextMeasure): string {
  const doc = docOf(svg);
  const body = applySaturation(doc, svg).replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/g, (_, attrStr: string, inner: string) =>
    layoutText(m, doc, attrStr, inner),
  );
  if (!doc.extra.length) return body;
  // Defined before they're used.
  const defs = `<defs>${doc.extra.join('')}</defs>`;
  return body.replace(/(<svg\b[^>]*>)/, `$1${defs}`);
}

function hexColor(css: string): string {
  const s = css.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${[...s.slice(1)].map((c) => c + c).join('')}`;
  return '#000000';
}

/** A board without pictures for screens (main/Kconfig.projbuild): too little memory to draw them. */
function pictures(): PicturesNatives {
  if (typeof __pictures === 'undefined') throw new Error("This hub's hardware can't draw pictures for screens");
  return __pictures;
}

export async function rasterize(svg: string, format: ScreenFormat, assets: ScreenAssets, background: string): Promise<Buffer> {
  measure ??= new TextMeasure(assets.fonts);
  const drawn = layoutSvgText(svg, measure);
  // For comparing with a Pi's from the console: js globalThis.__keepPictures = true
  const debug = globalThis as { __keepPictures?: boolean; __lastPicture?: { svg: string; drawn: string } };
  if (debug.__keepPictures) debug.__lastPicture = { svg, drawn };
  const bytes = await pictures().render(drawn, format, hexColor(background));
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function loadScreenAssets(): ScreenAssets {
  return { wasm: new Uint8Array(0), fonts: pictures().fonts() };
}

export interface FirmwareFile {
  name: string;
  data: Uint8Array;
}

/** Firmware for screens: not on the board yet (setting screens up from it comes later). */
export function loadFirmwareFiles(): FirmwareFile[] {
  return [];
}
