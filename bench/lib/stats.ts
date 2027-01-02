/** Exact order statistics over collected samples (no bucketing, so no bucket error). */

export interface Summary { n: number; min: number; p50: number; p90: number; p99: number; max: number; mean: number }

/** A growable sample buffer. Values are milliseconds unless a caller says otherwise. */
export class Samples {
  private buf: Float64Array;
  private len = 0;
  constructor(capacity = 1024) { this.buf = new Float64Array(capacity); }
  get length(): number { return this.len; }
  push(v: number): void {
    if (this.len === this.buf.length) {
      const next = new Float64Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = v;
  }
  addAll(other: Samples): void { for (let i = 0; i < other.len; i++) this.push(other.buf[i]!); }
  values(): Float64Array { return this.buf.slice(0, this.len); }
  sum(): number { let s = 0; for (let i = 0; i < this.len; i++) s += this.buf[i]!; return s; }
  summary(): Summary { return summarize(this.values()); }
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: ArrayLike<number>, p: number): number {
  if (sorted.length === 0) return NaN;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

export function summarize(values: ArrayLike<number>): Summary {
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (const v of sorted) sum += v;
  const n = sorted.length;
  return {
    n,
    min: n ? sorted[0]! : NaN,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p99: percentile(sorted, 99),
    max: n ? sorted[n - 1]! : NaN,
    mean: n ? sum / n : NaN,
  };
}

export const median = (values: number[]): number => percentile([...values].sort((a, b) => a - b), 50);

/** Least-squares slope of log(y) against log(x): the exponent k if y grows like x^k. */
export function growthExponent(points: { x: number; y: number }[]): number {
  const usable = points.filter((p) => p.x > 0 && p.y > 0);
  if (usable.length < 2) return NaN;
  const lx = usable.map((p) => Math.log(p.x)), ly = usable.map((p) => Math.log(p.y));
  const mx = lx.reduce((a, b) => a + b, 0) / lx.length, my = ly.reduce((a, b) => a + b, 0) / ly.length;
  let num = 0, den = 0;
  for (let i = 0; i < lx.length; i++) { num += (lx[i]! - mx) * (ly[i]! - my); den += (lx[i]! - mx) ** 2; }
  return den === 0 ? NaN : num / den;
}
