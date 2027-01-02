/**
 * Reading objects without looking at their prototype chain.
 *
 * An ordinary object answers a read of a property it does not have from
 * `Object.prototype` (an array, from `Array.prototype` first). If anything in
 * the host process has polluted a prototype, every absent property would take
 * the polluted value: an absent option, an absent scope constraint, an absent
 * index. So no read in `src/` may fall through to a prototype:
 *
 * - an object the engine builds has every member of its type, set to
 *   `undefined` where it has no value (the types say `x: T | undefined`, not
 *   `x?: T`, so the compiler refuses a literal that leaves one out);
 * - an object a caller supplies (options, an event, a store's result) is read
 *   with `own`, or copied once with `ownCopy` into an object with no prototype;
 * - an object that must be able to lack a member (an event has a `principal`
 *   or has none, and is what callers see) is an instance of a class made
 *   `bare`: its prototype has no prototype and is frozen, so the member it
 *   lacks is undefined whatever `Object.prototype` holds, and a direct read
 *   of it is safe. Stored events and their entities are such objects
 *   (snapshot.ts); a class is used, not an object with no prototype, because
 *   the latter is a hash table to V8 and these are read on every step;
 * - what the engine hands back to a caller (an `Outcome`, a `HistoryGap`)
 *   keeps the optional members callers know it by (`decision`, `gap`,
 *   `gapError.pending`, `gapError.held`): an outcome without a decision has
 *   no `decision`. From then on it is a caller's object, and where the
 *   engine reads one back it does so with `own`;
 * - membership is asked with `hasOwn`, never with `in`.
 *
 * `test/own-reads.test.ts` checks the reads statically (no read of an
 * optional member, and no `in`, outside this file, whoever built the
 * object); `test/pollution.test.ts` sets every property name the source
 * mentions on the prototypes and requires the same outcomes, and checks that
 * a stored event reads what it lacks as absent.
 */

/** The value of own property `key` of `o`, or undefined. Never reads an inherited property. */
export function own<T extends object, K extends keyof T>(o: T | null | undefined, key: K): T[K] | undefined {
  return o !== null && o !== undefined && (typeof o === 'object' || typeof o === 'function') && Object.hasOwn(o, key) ? o[key] : undefined;
}

/** Whether `o` has own property `key`: what `key in o` asks, without the prototype chain. Narrows a union as `in` does. */
export function hasOwn<T extends object, K extends PropertyKey>(o: T, key: K): o is Having<T, K> {
  return Object.hasOwn(o, key);
}
/** The members of union `T` that declare `K`. */
type Having<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? T : never) : never;

/**
 * Make the objects of class `ctor` inherit nothing: its prototype object is
 * given no prototype of its own, loses `constructor`, and is frozen. A
 * property such an object does not have is then undefined whatever
 * `Object.prototype` holds, as for an object with no prototype at all, and
 * nothing can be added for it to inherit.
 *
 * This is how an object that is read very often gets that safety. An object
 * made with no prototype (`Object.create(null)`, `{ __proto__: null }`) is a
 * hash table to V8, and reading a field of one costs many times what it
 * costs on an object with a fixed layout, which is what a class's are.
 */
export function bare<T extends abstract new (...args: never[]) => object>(ctor: T): T {
  const proto = ctor.prototype as { constructor?: unknown };
  Object.setPrototypeOf(proto, null);
  delete proto.constructor;
  Object.freeze(proto);
  return ctor;
}

/**
 * Member `key` of `o` as `o` or a class it is an instance of defines it: a
 * method of a caller's object (a store, a database client) lives on its
 * class's prototype, so it cannot be read with `own`. `Object.prototype` and
 * `Function.prototype` are not asked: what only they define is undefined here.
 */
export function member<T extends object, K extends keyof T>(o: T, key: K): T[K] | undefined {
  for (let p: object | null = o; p !== null && p !== Object.prototype && p !== Function.prototype; p = Object.getPrototypeOf(p) as object | null) {
    if (Object.hasOwn(p, key)) return o[key];
  }
  return undefined;
}

/** `T` with every member present: what `ownCopy` returns, so that no read of the copy is a read of an optional member. */
export type Own<T> = { readonly [K in keyof T]-?: {} extends Pick<T, K> ? T[K] | undefined : T[K] };

/**
 * A frozen copy of `o` holding its own properties named in `keys`, with no
 * prototype. Each property is read exactly once; every key is present in the
 * copy (as `undefined` when `o` does not have it).
 */
export function ownCopy<T extends object>(o: T | null | undefined, keys: readonly (keyof T & string)[]): Own<T> {
  const out = Object.create(null) as { [K in keyof T]: T[K] | undefined };
  for (const key of keys) out[key] = own(o, key);
  return Object.freeze(out) as unknown as Own<T>;
}
