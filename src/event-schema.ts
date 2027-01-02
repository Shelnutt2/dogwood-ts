/**
 * The rules of an event schema that are checked against the actions of the
 * Cedar schema: the reference derives one event signature per action and
 * declaration (`event_schema/derive.rs`), and these are the errors that
 * derivation raises. They run once per action, so a Cedar schema with no
 * action raises none of them.
 */
import type { RawType } from './cedar-schema.ts';
import { DogwoodError } from './lexer.ts';
import { escapeDebug } from './providers.ts';
import type { EventSchema, Schema, WrittenField } from './schema.ts';

/** The deepest record under `context.input` / `context.output`, and the longest chain of common types to one. */
const MAX_RECORD_DEPTH = 64;
/** The most groups and fields one spread may expand to, the spread record itself counted. */
const MAX_RECORD_NODES = 10_000;

const refuse = (m: string): never => { throw new DogwoodError(`event schema error: ${m}`); };
/** Byte order of the UTF-8 forms, which is the order of code points. */
const byCodePoint = (a: string, b: string): number => {
  const x = [...a], y = [...b];
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
};
/** The order the reference holds namespaces in: the empty one first, then by last segment, then by the segments before it. */
const byNamespace = (a: string, b: string): number => {
  if (!a || !b) return a ? 1 : b ? -1 : 0;
  const x = a.split('::'), y = b.split('::');
  const last = byCodePoint(x.pop()!, y.pop()!);
  if (last) return last;
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = byCodePoint(x[i]!, y[i]!);
    if (d) return d;
  }
  return x.length - y.length;
};

/**
 * The errors of deriving one event per action and declared kind, in the
 * reference's order: namespaces, then actions by name, then declarations as
 * written; within a declaration, field by field.
 */
export function checkDerivation(schema: Schema, events: EventSchema): void {
  // The limits count references to common types, which resolving a type removes: they are taken over the schema as written.
  const written = schema.cedar.written;
  const commons = new Map<string, { ns: string; def: RawType }>();
  const contexts = new Map<string, { ns: string; type: RawType }>();
  for (const c of written?.commonTypes ?? []) {
    const q = c.ns ? `${c.ns}::${c.name}` : c.name;
    if (!commons.has(q)) commons.set(q, c);
  }
  const key = (ns: string, id: string): string => JSON.stringify([ns, id]);
  for (const a of written?.actions ?? []) if (a.context) contexts.set(key(a.ns, a.id), { ns: a.ns, type: a.context });

  /** `resolve_to_record`: the record a type is, through common types, with the namespace its names are read in; null for any other type. */
  const record = (ty: RawType, ns: string, depth: number): { attrs: [string, { type: RawType }][]; ns: string } | null => {
    for (;;) {
      if (depth > MAX_RECORD_DEPTH) {
        return refuse(`event-schema field type aliases through more than ${MAX_RECORD_DEPTH} common types; the action schema likely has a cyclic type definition`);
      }
      if (ty.t === 'record') return { attrs: ty.attrs, ns };
      if (ty.t !== 'name' || ty.path[0] === '__cedar') return null;
      const name = ty.path.join('::');
      // A qualified name is looked up as written; a bare one in its own namespace, then in the empty one.
      // A common type is followed, an entity type ends the search, and a name declared nowhere is the Cedar schema's error.
      let next: { ns: string; def: RawType } | undefined;
      for (const q of ty.path.length === 1 && ns ? [`${ns}::${name}`, name] : [name]) {
        next = commons.get(q);
        if (next || schema.cedar.entityTypes.has(q)) break;
      }
      if (!next) return null;
      ty = next.def;
      ns = next.ns;
      depth += 1;
    }
  };
  /** `type_to_node`, for its limits only: every group and field under a spread is one node. */
  const expand = (root: RawType, rootNs: string): void => {
    let nodes = 0;
    const todo: { ty: RawType; ns: string; depth: number }[] = [{ ty: root, ns: rootNs, depth: 0 }];
    for (let at = todo.pop(); at; at = todo.pop()) {
      if (at.depth > MAX_RECORD_DEPTH) {
        refuse(`event-schema field record nests deeper than ${MAX_RECORD_DEPTH} levels; the action schema likely has a cyclic type definition`);
      }
      if (++nodes > MAX_RECORD_NODES) {
        refuse(`event-schema field record expands to more than ${MAX_RECORD_NODES} fields; the action schema likely has a type whose nesting fans out exponentially`);
      }
      const r = record(at.ty, at.ns, at.depth);
      // Attributes are visited in name order, depth first, so the first limit met is the one the reference meets.
      if (r) for (const [, a] of [...r.attrs].sort((x, y) => byCodePoint(y[0], x[0]))) todo.push({ ty: a.type, ns: r.ns, depth: at.depth + 1 });
    }
  };
  const expanded = new Set<string>();
  /** `context_subrecord`: the limits on what `...inputs(A)` / `...outputs(A)` splices in for one action. */
  const spread = (ns: string, id: string, group: 'input' | 'output'): void => {
    const k = `${group} ${key(ns, id)}`;
    if (expanded.has(k)) return;
    const applies = contexts.get(key(ns, id));
    const context = applies && record(applies.type, applies.ns, 0);
    const attribute = context?.attrs.find(([name]) => name === group);
    if (context && attribute) expand(attribute[1].type, context.ns);
    expanded.add(k);
  };

  const actions = [...schema.cedar.actions.values()].map((a) => ({ id: a.id, ns: a.type.split('::').slice(0, -1).join('::') }));
  actions.sort((a, b) => byNamespace(a.ns, b.ns) || byCodePoint(a.id, b.id));
  for (const action of actions) {
    for (const [kind, decl] of events.kinds) {
      const on = `\`${escapeDebug(action.id)}::${kind}\``;
      const level = (fields: WrittenField[]): void => {
        const names = new Set<string>();
        const groups = new Set<string>();
        for (const f of fields) {
          if (f.spread !== undefined) {
            if (f.spread === 'principalType' || f.spread === 'resourceType') {
              refuse(`selector \`${f.spread}\` cannot be spread (it yields entity types, not a field record); use it as a field type instead`);
            }
            const group = f.spread === 'inputs' ? 'input' : 'output';
            spread(action.ns, action.id, group);
            if (names.has(group)) {
              refuse(`the \`${group}\` field group produced by \`...${f.spread}(A)\` (on ${on}) collides with another field named \`${group}\`; a spread group and a named field may not share a name`);
            }
            names.add(group);
            groups.add(group);
          } else {
            if (f.selector) {
              refuse(`selector \`${f.selector}\` cannot be used as a field type (it yields a field record, not a type); spread it with \`...\` instead`);
            }
            if (f.fields) level(f.fields);
            if (names.has(f.name)) {
              refuse(groups.has(f.name)
                ? `event-schema field \`${f.name}\` (injected on ${on}) collides with the \`${f.name}\` field group produced by a spread; a named field may not shadow a spread group`
                : `event-schema field \`${f.name}\` is defined more than once on ${on}; field names must be unique at each level`);
            }
            names.add(f.name);
          }
        }
      };
      level(decl.written);
    }
  }
}
