/**
 * Cedar type checking of a policy set that calls information providers.
 *
 * The reference lowers each provider call to a read of
 * `context.providers.<field>` and declares that field, with the call's
 * declared output type, in the schema Cedar's validator sees. Here the type
 * checker is given the same: the call's declared type (`providerOutputType`)
 * and the provider enums in use, as entity types under their exported names.
 */
import type { Policy } from './ast.ts';
import type { CedarSchema, Ty } from './cedar-schema.ts';
import { providerOutputType, type CType } from './provider-validate.ts';
import type { ProviderSet } from './providers.ts';
import { TypecheckError, typecheckPolicies } from './typecheck.ts';

/** A declared provider type as the type checker's. */
function toTy(t: CType | null): Ty | undefined {
  if (!t) return undefined;
  switch (t.k) {
    case 'Bool': return { k: 'bool' };
    case 'Long': return { k: 'long' };
    case 'String': return { k: 'string' };
    case 'decimal': return { k: 'ext', name: 'decimal' };
    case 'ext': return t.name === 'ipaddr' || t.name === 'datetime' || t.name === 'duration' || t.name === 'decimal' ? { k: 'ext', name: t.name } : undefined;
    case 'entity': return { k: 'entity', name: t.name };
    case 'set': { const of = toTy(t.of); return of && { k: 'set', of }; }
    case 'record': {
      const attrs = new Map<string, { ty: Ty; required: boolean }>();
      for (const [name, a] of t.attrs) {
        const ty = toTy(a.type);
        if (!ty) return undefined;
        attrs.set(name, { ty, required: a.required });
      }
      return { k: 'record', attrs, open: false };
    }
  }
}

/**
 * `text` with each exported provider enum name replaced by its declared name
 * (`Drupe::GuardDuty_Severity` -> `GuardDuty::Severity`), as the reference
 * shows Cedar's messages (`declared_enum_names`). Only whole names are
 * replaced. `names` maps declared to exported names.
 */
export function declaredEnumNames(text: string, names: Map<string, string>): string {
  const nameChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_:]/u.test(c);
  let out = text;
  // Longest first, so `A::B_C` is not rewritten through `B_C`.
  for (const [declared, exported] of [...names].sort((a, b) => b[1].length - a[1].length)) {
    let result = '';
    let rest = out;
    for (let i = rest.indexOf(exported); i >= 0; i = rest.indexOf(exported)) {
      const before = i > 0 ? [...rest.slice(0, i)].at(-1) : undefined;
      const tail = rest.slice(i + exported.length);
      const after = [...tail][0];
      // `::` may follow (`…_Score::"LOW"`), a name character may not.
      const afterOk = after === undefined || (after === ':' ? tail.startsWith('::') : !nameChar(after));
      result += rest.slice(0, i) + (!nameChar(before) && afterOk ? declared : exported);
      rest = tail;
    }
    out = result + rest;
  }
  return out;
}

/** Throws a `TypecheckError` unless the policy set, provider calls included, type checks against the schema. */
export function assertWellTypedWithProviders(policies: Policy[], base: CedarSchema, set: ProviderSet): void {
  const schema: CedarSchema = { ...base, entityTypes: new Map(base.entityTypes) };
  let replaced = false;
  for (const [declared, exported] of set.names) {
    replaced ||= schema.entityTypes.has(exported);
    schema.entityTypes.set(exported, { name: exported, attrs: new Map(), parents: [], descendants: new Set(), enum: set.decls.enums.get(declared) ?? [] });
  }
  // A declaration an earlier lowering wrote (see `exportEnums`) is replaced whole: it is a member of
  // nothing now, so which type can be in which is worked out again.
  if (replaced) {
    for (const [q, info] of schema.entityTypes) schema.entityTypes.set(q, { ...info, descendants: new Set() });
    for (const child of schema.entityTypes.keys()) {
      const seen = new Set<string>();
      const todo = [...(schema.entityTypes.get(child)!.parents ?? [])];
      while (todo.length) {
        const x = todo.pop()!;
        if (seen.has(x)) continue;
        seen.add(x);
        const info = schema.entityTypes.get(x);
        if (!info) continue;
        if (x !== child) info.descendants.add(child);
        for (const parent of info.parents ?? []) todo.push(parent);
      }
    }
  }
  const found = typecheckPolicies(policies, schema, { leafType: (e) => (e.t === 'provider' ? toTy(providerOutputType(e.call, set)) : undefined) });
  if (found.length) throw new TypecheckError(found.map((f) => ({ ...f, message: declaredEnumNames(f.message, set.names) })));
}
