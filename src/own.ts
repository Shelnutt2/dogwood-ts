/**
 * Reading caller-supplied objects without looking at their prototype chain.
 *
 * An options object is an ordinary object, so a property it does not have is
 * normally looked up on `Object.prototype`. If anything in the host process
 * has polluted that prototype, every absent option would take the polluted
 * value. Options are therefore read as own properties, once, into an object
 * that has no prototype.
 */

/** The value of own property `key` of `o`, or undefined. Never reads an inherited property. */
export function own<T extends object, K extends keyof T>(o: T | null | undefined, key: K): T[K] | undefined {
  return o !== null && o !== undefined && (typeof o === 'object' || typeof o === 'function') && Object.hasOwn(o, key) ? o[key] : undefined;
}

/**
 * A frozen copy of `o` holding only its own properties named in `keys`, with
 * no prototype. Each property is read exactly once.
 */
export function ownCopy<T extends object>(o: T | null | undefined, keys: readonly (keyof T & string)[]): Readonly<T> {
  const out = Object.create(null) as T;
  for (const key of keys) {
    const v = own(o, key);
    if (v !== undefined) out[key] = v;
  }
  return Object.freeze(out);
}
