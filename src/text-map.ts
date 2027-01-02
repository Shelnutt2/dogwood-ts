/**
 * Maps and sets keyed by texts a caller chose the length of.
 *
 * V8, through Node 24, hashes a string of more than 16,383 characters by its
 * length alone. In a `Map` or a `Set`, all such strings of one length then
 * lie in one bucket, and finding one compares it with each of the others,
 * reading both as far as they agree: a table of n long keys that differ only
 * at their ends takes n times their length to look into, once for every
 * lookup. (Measured: a `Set` of 200 strings of 16,384 characters, 112
 * microseconds a lookup; of 16,383 characters, 1.)
 *
 * So a key that long is not handed to a `Map` whole. It is cut into pieces
 * the engine does hash by their content, and the pieces lead down a tree of
 * maps: a lookup reads the key once (1.3 ns a character, measured), whatever
 * else the table holds and however alike its keys are. A key of ordinary
 * length goes to one `Map` as before.
 *
 * What this does not charge: the caller charges for a long key by its length
 * (`TEXT_PER_STEP`, `QUOTE_PER_STEP` in budget.ts) when it makes it.
 */

/** The longest string V8 hashes by its content (`String::kMaxHashCalcLength`). */
export const HASHED_CHARS = 16_383;
/** Characters in one piece of a long key. */
const PIECE = 8192;

class Branch<V> {
  /** The value of the key that ends here. */
  value: V | undefined = undefined;
  /** Whether a key ends here. */
  ends = false;
  /** By the next piece. */
  next: Map<string, Branch<V>> | undefined = undefined;
}

export class TextMap<V> {
  private readonly short = new Map<string, V>();
  /** Keys longer than `HASHED_CHARS`, by their pieces. Made with the first of them: almost no table has one. */
  private long: Branch<V> | undefined = undefined;
  private longs = 0;

  get size(): number { return this.short.size + this.longs; }

  /** The branch a long key ends at, if the tree has its pieces. */
  private find(key: string): Branch<V> | undefined {
    let at = this.long;
    for (let i = 0; i < key.length && at !== undefined; i += PIECE) at = at.next?.get(key.slice(i, i + PIECE));
    return at;
  }

  get(key: string): V | undefined {
    if (key.length <= HASHED_CHARS) return this.short.get(key);
    const at = this.find(key);
    return at !== undefined && at.ends ? at.value : undefined;
  }

  has(key: string): boolean {
    if (key.length <= HASHED_CHARS) return this.short.has(key);
    return this.find(key)?.ends === true;
  }

  set(key: string, value: V): this {
    if (key.length <= HASHED_CHARS) { this.short.set(key, value); return this; }
    let at = this.long ??= new Branch<V>();
    for (let i = 0; i < key.length; i += PIECE) {
      const piece = key.slice(i, i + PIECE), next = at.next ??= new Map<string, Branch<V>>();
      let down = next.get(piece);
      if (down === undefined) next.set(piece, down = new Branch<V>());
      at = down;
    }
    if (!at.ends) { at.ends = true; this.longs++; }
    at.value = value;
    return this;
  }

  delete(key: string): boolean {
    if (key.length <= HASHED_CHARS) return this.short.delete(key);
    // The path to the key, so that branches nothing else needs are dropped with it.
    const path: [from: Branch<V>, piece: string][] = [];
    let at = this.long;
    for (let i = 0; i < key.length && at !== undefined; i += PIECE) {
      const piece = key.slice(i, i + PIECE);
      path.push([at, piece]);
      at = at.next?.get(piece);
    }
    if (at === undefined || !at.ends) return false;
    at.ends = false;
    at.value = undefined;
    this.longs--;
    for (let i = path.length - 1; i >= 0 && !at.ends && (at.next === undefined || at.next.size === 0); i--) {
      const [from, piece] = path[i]!;
      from.next!.delete(piece);
      at = from;
    }
    if (this.longs === 0) this.long = undefined;
    return true;
  }

  /** Every value, those of ordinary keys first. */
  *values(): IterableIterator<V> {
    yield* this.short.values();
    if (this.long === undefined) return;
    const todo: Branch<V>[] = [this.long];
    while (todo.length) {
      const at = todo.pop()!;
      if (at.ends) yield at.value as V;
      if (at.next !== undefined) for (const down of at.next.values()) todo.push(down);
    }
  }
}

/** A set of texts, as `TextMap` is a map. */
export class TextSet {
  private readonly map = new TextMap<true>();
  get size(): number { return this.map.size; }
  has(key: string): boolean { return this.map.has(key); }
  add(key: string): this { this.map.set(key, true); return this; }
}
