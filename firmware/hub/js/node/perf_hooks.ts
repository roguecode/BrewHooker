/** node:perf_hooks for the hub on the ESP32: performance, and an event-loop delay monitor (the hub warns when it's slow). */

export const performance = globalThis.performance;

/** How late a timer that should fire every `resolution` ms really fires: Node's histogram, in nanoseconds. */
class LoopDelay {
  private samples: number[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private last = 0;

  constructor(private readonly resolution: number) {}

  enable(): boolean {
    if (this.timer) return false;
    this.last = performance.now();
    this.timer = setInterval(() => {
      const now = performance.now();
      this.samples.push(Math.max(0, now - this.last - this.resolution) * 1e6);
      if (this.samples.length > 2000) this.samples.splice(0, this.samples.length - 2000);
      this.last = now;
    }, this.resolution);
    (this.timer as unknown as { unref?: () => void }).unref?.();
    return true;
  }

  disable(): boolean {
    if (!this.timer) return false;
    clearInterval(this.timer);
    this.timer = null;
    return true;
  }

  reset(): void {
    this.samples = [];
  }

  percentile(p: number): number {
    if (!this.samples.length) return 0;
    const s = [...this.samples].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
  }

  get min(): number {
    return this.samples.length ? Math.min(...this.samples) : 0;
  }

  get max(): number {
    return this.samples.length ? Math.max(...this.samples) : 0;
  }

  get mean(): number {
    return this.samples.length ? this.samples.reduce((a, b) => a + b, 0) / this.samples.length : 0;
  }

  get count(): number {
    return this.samples.length;
  }
}

export function monitorEventLoopDelay(opts: { resolution?: number } = {}): LoopDelay {
  return new LoopDelay(opts.resolution ?? 10);
}

export default { performance, monitorEventLoopDelay };
