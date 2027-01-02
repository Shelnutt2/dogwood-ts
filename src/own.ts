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
