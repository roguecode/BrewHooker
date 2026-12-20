// @vitest-environment happy-dom
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AlignedData, Options } from 'uplot';
import type { BrewCurve, BrewEvent } from '@rapthooker/shared';
import { makeBrew, renderWithHub, settle } from '../../test/render';
import { ComparePanel } from './Compare';

const DAY = 86_400_000;

// uPlot draws on a canvas, which happy-dom doesn't have: this one keeps what it was asked to draw.
const plots = vi.hoisted(() => [] as { opts: Options; data: AlignedData }[]);
vi.mock('uplot', async (importOriginal) => {
  const real = (await importOriginal<{ default: { join: unknown } }>()).default;
  class FakePlot {
    static join = real.join;
    static pxRatio = 1;
    over = document.createElement('div');
    root = document.createElement('div');
    cursor = { left: -1 };
    bbox = { left: 0, top: 80, width: 2000, height: 300 };
    width: number;
    height: number;
    constructor(
      public opts: Options,
      public data: AlignedData,
    ) {
      this.width = opts.width;
      this.height = opts.height;
      plots.push(this);
    }
    /** 100 px a day. */
    valToPos = (day: number) => day * 100;
    setSize() {}
    setCursor() {}
    destroy() {}
  }
  return { default: FakePlot };
});

const event = (brewId: string, at: number, over: Partial<BrewEvent> = {}): BrewEvent => ({
  id: `${brewId}-${at}`,
  brewId,
  at,
  endAt: null,
  kind: 'note',
  text: '',
  hidden: false,
  remind: false,
  ...over,
});

const start2 = Date.now() - 70 * DAY;
const start3 = Date.now() - 45 * DAY;
const brews = [
  makeBrew({
    id: 'b2',
    name: 'Hazy IPA #2',
    startedAt: start2,
    events: [
      event('b2', start2 + 3 * DAY, { kind: 'dry_hop', endAt: start2 + 6 * DAY }),
      event('b2', start2 + 10 * DAY, { kind: 'cold_crash', hidden: true }),
    ],
  }),
  makeBrew({
    id: 'b3',
    name: 'Hazy IPA #3',
    startedAt: start3,
    events: [
      event('b3', start3 + 11 * DAY, { kind: 'cold_crash' }),
      // Too near the end for its label (50 px) to fit after it.
      event('b3', start3 + 19.5 * DAY, { kind: 'note', text: ' Pitched more yeast ' }),
    ],
  }),
];
const curve = (b: (typeof brews)[number]): BrewCurve => ({
  brewId: b.id,
  name: b.name,
  pillId: b.pillId,
  startedAt: b.startedAt,
  hours: [0, 24, 48],
  gravity: [1.064, 1.04, 1.02],
  temperature: [19, 19.5, 19],
});

async function compare() {
  plots.length = 0;
  await renderWithHub(<ComparePanel ids={['b2', 'b3']} brews={brews} onClear={() => undefined} />, {
    routes: { 'GET /api/brews/compare': brews.map(curve) },
  });
  await settle();
  return () => plots.at(-1)!;
}

/** What the last chart drew above the plot: each label and where it starts. */
function drawnLabels(plot: { opts: Options }) {
  const drawn: { text: string; x: number }[] = [];
  const ctx = new Proxy({} as Record<string | symbol, unknown>, {
    get: (target, key) =>
      key in target
        ? target[key]
        : key === 'measureText'
          ? () => ({ width: 40 })
          : key === 'fillText'
            ? (text: string, x: number) => drawn.push({ text, x })
            : () => undefined,
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  });
  plot.opts.hooks!.draw![0]!(Object.assign(Object.create(plot), { ctx }) as never);
  return drawn;
}

const labels = (plot: { opts: Options }) => plot.opts.series.slice(1).map((s) => s.label);

describe('comparing brews', () => {
  it("marks each brew's events by days since it started, leaving out those hidden from the charts", async () => {
    const plot = await compare();
    expect(drawnLabels(plot())).toEqual([
      { text: 'Dry hop', x: 305 },
      { text: 'Cold crash', x: 1105 },
      { text: 'Pitched more yeast', x: 1903 },
    ]);
  });

  it('brings a brew tapped in the legend to the front, and leaves out one that is hidden', async () => {
    const plot = await compare();
    expect(labels(plot())).toEqual(['Hazy IPA #2', 'Hazy IPA #3']);

    const pick = screen.getByRole('button', { name: /^Hazy IPA #2/ });
    fireEvent.click(pick);
    expect(pick.getAttribute('aria-pressed')).toBe('true');
    expect(labels(plot())).toEqual(['Hazy IPA #3', 'Hazy IPA #2']);
    expect(plot().opts.series.map((s) => s.stroke)).toEqual([undefined, '#f9731640', '#8b5cf6']);

    fireEvent.click(screen.getByRole('button', { name: 'Hide Hazy IPA #2' }));
    expect(labels(plot())).toEqual(['Hazy IPA #3']);
    expect(drawnLabels(plot()).map((d) => d.text)).toEqual(['Cold crash', 'Pitched more yeast']);
    expect(screen.getByRole('button', { name: /^Hazy IPA #3/ }).getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Show Hazy IPA #2' }));
    expect(labels(plot())).toEqual(['Hazy IPA #2', 'Hazy IPA #3']);
  });
});
