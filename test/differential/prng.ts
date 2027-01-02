/**
 * A small seeded PRNG (xoshiro128** seeded through splitmix32). Deterministic
 * for a seed on every platform: only 32-bit integer arithmetic, no Math.random.
 */
export class Rng {
  private s: Uint32Array;

  constructor(seed: number | string) {
    // Hash the seed (number or string) into 32 bits, then expand with splitmix32.
    let h = 0x9e3779b9;
    for (const ch of String(seed)) {
      h = Math.imul(h ^ ch.codePointAt(0)!, 0x85ebca6b);
      h = (h << 13) | (h >>> 19);
    }
    const next = () => {
      h = (h + 0x9e3779b9) | 0;
      let z = h;
      z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
      z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
      return (z ^ (z >>> 15)) >>> 0;
    };
    this.s = new Uint32Array([next(), next(), next(), next()]);
    if (!this.s.some((x) => x !== 0)) this.s[0] = 1;
  }

  /** A uniform 32-bit unsigned integer. */
  u32(): number {
    const s = this.s;
    const r = Math.imul(rotl(Math.imul(s[1]!, 5), 7), 9) >>> 0;
    const t = s[1]! << 9;
    s[2]! ^= s[0]!;
    s[3]! ^= s[1]!;
    s[1]! ^= s[2]!;
    s[0]! ^= s[3]!;
    s[2]! ^= t;
    s[3] = rotl(s[3]!, 11);
    return r;
  }

  /** Uniform in [0, 1). */
  float(): number { return this.u32() / 0x1_0000_0000; }

  /** Uniform integer in [0, n). */
  int(n: number): number {
    if (n <= 1) return 0;
    return Math.floor(this.float() * n);
  }

  /** Uniform integer in [lo, hi], both inclusive. */
  range(lo: number, hi: number): number { return lo + this.int(hi - lo + 1); }

  /** True with probability p. */
  chance(p: number): boolean { return this.float() < p; }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('pick from an empty list');
    return items[this.int(items.length)]!;
  }

  /** Pick by weight: `[[weight, value], ...]`. */
  weighted<T>(items: readonly (readonly [number, T])[]): T {
    let total = 0;
    for (const [w] of items) total += w;
    let x = this.float() * total;
    for (const [w, v] of items) {
      x -= w;
      if (x < 0) return v;
    }
    return items[items.length - 1]![1];
  }

  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  /** `k` distinct items (or all of them when there are fewer). */
  sample<T>(items: readonly T[], k: number): T[] { return this.shuffle(items).slice(0, Math.max(0, k)); }

  /** An independent generator derived from this one's seed and a label. */
  fork(label: string | number): Rng { return new Rng(`${this.u32()}:${label}`); }
}

const rotl = (x: number, k: number): number => ((x << k) | (x >>> (32 - k))) >>> 0;
