/**
 * Generates policy sets that are valid by construction (mostly: a small share
 * deliberately is not, to exercise the reject paths), over a generated schema.
 *
 * Plain Cedar conditions are built from typed sources so Cedar's type checker
 * accepts them; temporal conditions are built from shapes that satisfy the
 * binding, range-restriction and timepoint-dependence rules.
 */
import type { Rng } from './prng.ts';
import { cedarValue, leaves, q, quote, termValue, valueOf, type ActionDecl, type EntityDecl, type EventKind, type EventSchemaModel, type Field, type Pools, type SchemaModel, type Ty, type Val } from './gen-model.ts';

export interface PolicyGen { statements: string[]; windows: number[]; focus: string[]; macros?: string }

/** The type of a temporal variable. */
type VTy = 'Long' | 'String' | 'Bool' | 'decimal' | 'Timepoint' | `entity:${string}`;
interface Var { name: string; ty: VTy }
interface Src { text: string; guard: string[] }
interface PField { path: string[]; ty: Ty | 'principal' | 'resource' }

interface Cx {
  rng: Rng; schema: SchemaModel; es: EventSchemaModel; pools: Pools; features: Set<string>;
  /** The single action the policy applies to, when its scope is `action == X`. */
  target?: ActionDecl;
  principalTypes: string[];
  resourceTypes: string[];
  windows: number[];
  focus: Set<string>;
  cedarMacros: { name: string; kind: 'long-pred' | 'bool2' | 'string-eq' }[];
  temporalMacros: { name: string; kind: 'recent' | 'agg' | 'not-since' | 'zero' | 'twice'; text?: string }[];
  fresh: number;
}

const UNIT: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const vty = (t: Ty | 'principal' | 'resource'): VTy | null =>
  t === 'principal' || t === 'resource' ? null : t.k === 'Long' || t.k === 'String' || t.k === 'Bool' || t.k === 'decimal' ? t.k : t.k === 'entity' ? `entity:${t.name}` : null;
const and = (parts: string[]): string => parts.join(' && ');
const guarded = (s: Src, body: string): string => (s.guard.length ? `(${and([...s.guard, body])})` : body);

export function genPolicies(rng: Rng, schema: SchemaModel, es: EventSchemaModel, pools: Pools, features: Set<string>): PolicyGen {
  const base: Omit<Cx, 'target' | 'principalTypes' | 'resourceTypes'> = { rng, schema, es, pools, features, windows: [], focus: new Set(), cedarMacros: [], temporalMacros: [], fresh: 0 };
  const defs: string[] = [];
  const concrete = schema.actions.filter((a) => !a.group);
  const anyAction = concrete[0]!;

  // ---- user macros
  if (rng.chance(0.3)) {
    features.add('macro:user-cedar');
    for (const kind of rng.sample(['long-pred', 'bool2', 'string-eq'] as const, rng.range(1, 2))) {
      const name = { 'long-pred': 'is_small', bool2: 'both', 'string-eq': 'same' }[kind];
      defs.push({
        'long-pred': `def cedar is_small(?n) { ?n < ${rng.pick([1, 3, 10, 100])} };`,
        bool2: 'def cedar both(?a, ?b) { ?a && ?b };',
        'string-eq': 'def cedar same(?a, ?b) { ?a == ?b };',
      }[kind]);
      base.cedarMacros.push({ name, kind });
    }
  }
  if (rng.chance(0.35)) {
    features.add('macro:user-temporal');
    const kinds: ('recent' | 'agg' | 'not-since' | 'zero' | 'twice')[] = rng.sample(['recent', 'agg', 'not-since', 'zero'] as const, rng.range(1, 3));
    // The reference has no macro-in-macro: a body that calls a macro rejects the set, used or not.
    if (rng.chance(0.04)) { kinds.push('twice'); features.add('invalid:macro-in-macro'); if (!kinds.includes('recent')) kinds.push('recent'); }
    // `twice` calls `recent`: define the callee first half of the time (order must not matter).
    const ordered = rng.chance(0.5) ? kinds : [...kinds].reverse();
    for (const kind of ordered) {
      const cx: Cx = { ...base, principalTypes: anyAction.principals, resourceTypes: anyAction.resources };
      if (kind === 'recent') defs.push('def temporal recent(?w, ?p) { formerly within ?w ?p };');
      if (kind === 'agg') defs.push('def temporal my_count(?w, ?s) {\n    count for ($t: Timepoint). where (formerly within ?w (?s && tp($t)))\n};');
      if (kind === 'not-since') defs.push('def temporal not_since(?a, ?w, ?b) { !?a since within ?w ?b };');
      if (kind === 'twice') defs.push(`def temporal twice(?p) { recent(${window(cx)}, ?p) && recent(${window(cx)}, ?p) };`);
      if (kind === 'zero') defs.push(`def temporal happened() { formerly within ${window(cx)} ${predicate(cx, [], {}).text} };`);
      base.temporalMacros.push({ name: { recent: 'recent', agg: 'my_count', 'not-since': 'not_since', zero: 'happened', twice: 'twice' }[kind], kind });
    }
  }

  // ---- policies
  // A broad permit alone allows everything, so it always comes with something that narrows it.
  const baseline = rng.chance(0.45);
  const count = rng.weighted([[baseline ? 0 : 24, 1], [33, 2], [25, 3], [12, 4], [6, rng.range(5, 8)]] as const);
  const policies: string[] = [];
  let permits = 0;
  // The usual shape of a real set: one broad permit, narrowed by forbids and guarded permits.
  // Without it most random sets deny everything, which compares little.
  if (baseline) { features.add('policy:baseline-permit'); policies.push(policy(base, 'permit', true)); permits++; }
  for (let i = policies.length; i < count; i++) {
    // Without a permit everything is DENY; make sure there is one, and lean toward permits.
    const effect = i === count - 1 && permits === 0 ? 'permit' : rng.chance(baseline ? 0.35 : 0.68) ? 'permit' : 'forbid';
    if (effect === 'permit') permits++;
    policies.push(policy(base, effect));
  }
  if (baseline && rng.chance(0.5)) policies.push(policies.shift()!);
  if (policies.length > 1) features.add('policy:multiple');
  if (permits < policies.length) features.add('policy:forbid');

  // Macro definitions and policies may be interleaved.
  const statements = rng.chance(0.8) ? [...defs, ...policies] : rng.shuffle([...defs, ...policies]);
  const out: PolicyGen = { statements, windows: [...new Set(base.windows)], focus: [...base.focus] };
  if (defs.length && rng.chance(0.12)) {
    // The same definitions as a macro library file instead: it replaces the built-in library.
    features.add('macro:library-file');
    out.statements = policies;
    out.macros = defs.join('\n') + '\n';
  }
  return out;
}

// ---------------------------------------------------------------- one policy

function policy(base: Omit<Cx, 'target' | 'principalTypes' | 'resourceTypes'>, effect: 'permit' | 'forbid', broad = false): string {
  const { rng, schema, features } = base;
  const ns = schema.ns;
  const concrete = schema.actions.filter((a) => !a.group);
  const groups = schema.actions.filter((a) => a.group);
  const uid = (type: string, id: string) => `${q(ns, type)}::${quote(id)}`;
  const actionUid = (a: ActionDecl) => `${q(ns, 'Action')}::${quote(a.name)}`;
  const principals = schema.entities.filter((e) => concrete.some((a) => a.principals.includes(e.name)));
  const resources = schema.entities.filter((e) => concrete.some((a) => a.resources.includes(e.name)));

  // ---- action scope
  let target: ActionDecl | undefined;
  let actionText: string;
  const actionForm = broad ? 'any' : rng.weighted([[70, 'eq'], [8, 'in-list'], [groups.length ? 9 : 0, 'in-group'], [13, 'any']] as const);
  let picked: ActionDecl[] = [];
  if (actionForm === 'eq') { target = rng.pick(concrete); picked = [target]; actionText = `action == ${actionUid(target)}`; }
  else if (actionForm === 'in-list') {
    picked = rng.sample(concrete, rng.range(1, 2));
    if (picked.length === 1) target = picked[0];
    actionText = `action in [${picked.map(actionUid).join(', ')}]`;
    features.add('scope:action-in-list');
  } else if (actionForm === 'in-group') { actionText = `action in ${actionUid(rng.pick(groups))}`; features.add('scope:action-in-group'); }
  else { actionText = 'action'; features.add('scope:action-any'); }
  // `action in [X]` is typed by Cedar over X and anything below it; only `==` gives one known context.
  const typed = actionForm === 'eq' ? target : undefined;
  if (target) base.focus.add(target.name);

  // ---- principal and resource scopes
  // The types the request's principal and resource can have: every type some applicable action accepts.
  const candidates = actionForm === 'eq' || actionForm === 'in-list' ? picked : concrete;
  const union = (of: (a: ActionDecl) => string[]) => [...new Set(candidates.flatMap(of))];
  let principalTypes = union((a) => a.principals);
  let resourceTypes = union((a) => a.resources);
  const scope = (variable: 'principal' | 'resource', types: string[]): { text: string; types: string[] } => {
    const decl = (name: string): EntityDecl => schema.entities.find((e) => e.name === name)!;
    const form = broad ? 'any' : rng.weighted([[58, 'any'], [12, 'eq'], [15, 'is'], [8, 'in'], [5, 'is-in'], [2, 'unknown-type']] as const);
    const t = rng.pick(types);
    const ancestors = decl(t).memberOf;
    if (form === 'eq') { features.add('scope:eq'); return { text: `${variable} == ${uid(t, rng.pick(decl(t).ids))}`, types: [t] }; }
    if (form === 'is') { features.add('scope:is'); return { text: `${variable} is ${q(ns, t)}`, types: [t] }; }
    if (form === 'in' && ancestors.length) { const g = rng.pick(ancestors); features.add('scope:in'); return { text: `${variable} in ${uid(g, rng.pick(decl(g).ids))}`, types }; }
    if (form === 'is-in' && ancestors.length) { const g = rng.pick(ancestors); features.add('scope:is-in'); return { text: `${variable} is ${q(ns, t)} in ${uid(g, rng.pick(decl(g).ids))}`, types: [t] }; }
    if (form === 'unknown-type' && rng.chance(0.5)) { features.add('invalid:unknown-entity-type'); return { text: `${variable} is ${q(ns, 'Nope')}`, types }; }
    return { text: variable, types };
  };
  const p = scope('principal', principalTypes), r = scope('resource', resourceTypes);
  principalTypes = p.types; resourceTypes = r.types;

  const cx: Cx = { ...base, ...(typed ? { target: typed } : {}), principalTypes, resourceTypes };
  // Shared mutable state lives on `base`; keep the counters in sync.
  cx.windows = base.windows; cx.focus = base.focus;

  // ---- conditions
  const clauses: string[] = [];
  const n = broad ? (rng.chance(0.25) ? 1 : 0) : rng.weighted([[effect === 'permit' ? 10 : 2, 0], [70, 1], [15, 2], [3, 3]] as const);
  for (let i = 0; i < n; i++) {
    const kw = rng.chance(0.68) ? 'when' : 'unless';
    if (kw === 'unless') features.add('policy:unless');
    const form = rng.weighted([[48, 'temporal'], [30, 'cedar'], [22, 'mixed']] as const);
    cx.fresh = base.fresh;
    // Now and then, nest the clause near the reference's depth limit (32) without changing what it means:
    // both sides must then draw the accept/reject line at exactly the same depth.
    const deepen = (body: string, temporalBody = false): string => {
      if (!rng.chance(0.04)) return body;
      const k = rng.range(22, 36);
      // `previous`, not `formerly`: n nested `formerly` cost (history length)^n to evaluate, on both sides.
      // The reference CLI has no step budget and does not finish such a case (see docs/testing.md).
      const style = rng.pick(['parens', 'not-pairs', 'and-chain', temporalBody ? 'previous' : 'if'] as const);
      features.add(`nesting:${style}`);
      if (style === 'parens') return '('.repeat(k) + body + ')'.repeat(k);
      if (style === 'not-pairs') return '!'.repeat(k - (k % 2)) + `(${body})`;
      if (style === 'and-chain') return Array(k).fill(`(${body})`).join(' && ');
      // A keyword and its bracket are two levels each.
      const half = k >> 1;
      if (style === 'previous') { const w = window(cx); return `previous within ${w} (`.repeat(half) + body + ')'.repeat(half); }
      return '(if true then '.repeat(half) + `(${body})` + ' else false)'.repeat(half);
    };
    if (form === 'temporal') { features.add('cond:temporal'); clauses.push(`${kw} temporal {\n    ${deepen(temporal(cx, 0), true)}\n}`); }
    else if (form === 'cedar') { features.add('cond:cedar'); clauses.push(`${kw} {\n    ${deepen(cedarBool(cx, 0))}\n}`); }
    else { features.add('cond:mixed'); clauses.push(`${kw} {\n    ${deepen(mixed(cx))}\n}`); }
    base.fresh = cx.fresh;
  }
  const annotation = rng.chance(0.1) ? `@id(${quote(`p${rng.int(100)}`)})\n` : '';
  const comment = rng.chance(0.1) ? '// generated\n' : '';
  return `${comment}${annotation}${effect} (${p.text}, ${actionText}, ${r.text})${clauses.length ? '\n' + clauses.join('\n') : ''};`;
}

// ---------------------------------------------------------------- Cedar expressions

/** Typed things a Cedar condition may read, with the guards that make the read safe. */
function sources(cx: Cx, want: (t: Ty) => boolean): Src[] {
  const out: Src[] = [];
  const ns = cx.schema.ns;
  const walk = (fields: Field[], prefix: string, guard: string[]) => {
    for (const f of fields) {
      const text = `${prefix}.${f.name}`;
      const g = f.optional ? [...guard, `${prefix} has ${f.name}`] : guard;
      if (f.type.k === 'record') walk(f.type.fields, text, g);
      else if (want(f.type)) out.push({ text, guard: g });
    }
  };
  const t = cx.target;
  if (t) {
    if (t.input) walk([{ name: 'input', type: { k: 'record', fields: t.input }, optional: t.inputOptional }], 'context', []);
    walk(t.extra, 'context', []);
  }
  for (const [variable, types] of [['principal', cx.principalTypes], ['resource', cx.resourceTypes]] as const) {
    const decls = types.map((n) => cx.schema.entities.find((e) => e.name === n)!);
    for (const d of decls) {
      // Every possible type must have the attribute for a bare read; otherwise narrow with `is` first.
      const narrow = decls.length > 1 ? [`${variable} is ${q(ns, d.name)}`] : [];
      walk(d.attrs, variable, narrow);
    }
  }
  return out;
}
const isK = (k: Ty['k']) => (t: Ty): boolean => t.k === k;
const isSetOf = (k: Ty['k']) => (t: Ty): boolean => t.k === 'set' && t.of.k === k;

const lit = (cx: Cx, t: Ty): Val => valueOf(t, cx.schema, cx.pools);

function likePattern(cx: Cx): string {
  const { rng } = cx;
  const s = cx.pools.string();
  const star = (x: string) => x.replace(/\*/g, '\\*');
  const body = (x: string) => quote(x).slice(1, -1).replace(/\*/g, '\\*');
  const head = [...s].slice(0, 1).join(''), tail = [...s].slice(-1).join('');
  const pattern = rng.weighted([
    [10, '*'], [14, `${body(head)}*`], [12, `*${body(tail)}`], [10, `*${body(head)}*`], [10, body(s)], [5, '**'],
    [6, `*${body(head)}*${body(tail)}*`], [4, ''], [4, `${body(s)}*`], [3, '\\*'], [3, `*\\**`], [3, `${body(head)}*${body(tail)}`],
  ] as const);
  void star;
  return `"${pattern}"`;
}

/** An expression of type Long that may overflow or not. */
function cedarLong(cx: Cx, depth: number): Src {
  const { rng } = cx;
  const srcs = sources(cx, isK('Long'));
  const leaf = (): Src => (srcs.length && rng.chance(0.75) ? rng.pick(srcs) : { text: cedarValue(lit(cx, { k: 'Long' })), guard: [] });
  if (depth > 1 || rng.chance(0.7)) return leaf();
  const a = leaf(), b = cedarLong(cx, depth + 1);
  const form = rng.weighted([[30, '+'], [25, '-'], [20, '*'], [10, 'neg'], [15, 'if']] as const);
  cx.features.add('cedar:arithmetic');
  if (form === 'neg') return { text: `-(${a.text})`, guard: a.guard };
  if (form === '*') return { text: `${a.text} * ${cedarValue(lit(cx, { k: 'Long' }))}`, guard: a.guard };
  if (form === 'if') { const c = cedarAtom(cx); return { text: `(if ${c} then ${a.text} else ${b.text})`, guard: [...a.guard, ...b.guard] }; }
  return { text: `(${a.text} ${form} ${b.text})`, guard: [...a.guard, ...b.guard] };
}

function cedarAtom(cx: Cx): string {
  const { rng, schema, features } = cx;
  const ns = schema.ns;
  const longs = sources(cx, isK('Long')), strings = sources(cx, isK('String')), bools = sources(cx, isK('Bool'));
  const decimals = sources(cx, isK('decimal')), stringSets = sources(cx, isSetOf('String')), longSets = sources(cx, isSetOf('Long'));
  const dates = sources(cx, isK('datetime')), ips = sources(cx, isK('ipaddr')), durations = sources(cx, isK('duration'));
  const entities = sources(cx, isK('entity'));
  const principalDecls = cx.principalTypes.map((n) => schema.entities.find((e) => e.name === n)!);
  const cmp = () => rng.pick(['==', '!=', '<', '<=', '>', '>=']);
  const uidOf = (d: EntityDecl) => `${q(ns, d.name)}::${quote(rng.pick(d.ids))}`;
  const options: [number, () => string][] = [
    [longs.length ? 22 : 3, () => { const a = cedarLong(cx, 0), b = cedarLong(cx, 1); return guarded({ text: '', guard: [...a.guard, ...b.guard] }, `${a.text} ${cmp()} ${b.text}`); }],
    [strings.length ? 16 : 0, () => { const a = rng.pick(strings); features.add('cedar:string-eq'); return guarded(a, `${a.text} ${rng.pick(['==', '!='])} ${cedarValue(lit(cx, { k: 'String' }))}`); }],
    [strings.length > 1 ? 4 : 0, () => { const [a, b] = rng.sample(strings, 2) as [Src, Src]; return guarded({ text: '', guard: [...a.guard, ...b.guard] }, `${a.text} == ${b.text}`); }],
    [strings.length ? 10 : 0, () => { const a = rng.pick(strings); features.add('cedar:like'); return guarded(a, `${a.text} like ${likePattern(cx)}`); }],
    [bools.length ? 8 : 0, () => { const a = rng.pick(bools); return guarded(a, rng.chance(0.5) ? a.text : `${a.text} == ${rng.chance(0.5)}`); }],
    [decimals.length ? 7 : 0, () => {
      const a = rng.pick(decimals); features.add('cedar:decimal');
      const d = cedarValue(lit(cx, { k: 'decimal' }));
      return guarded(a, rng.chance(0.25) ? `${a.text} == ${d}` : `${a.text}.${rng.pick(['lessThan', 'lessThanOrEqual', 'greaterThan', 'greaterThanOrEqual'])}(${d})`);
    }],
    [stringSets.length ? 7 : 0, () => {
      const a = rng.pick(stringSets); features.add('cedar:set');
      const items = `[${Array.from({ length: rng.range(1, 2) }, () => cedarValue(lit(cx, { k: 'String' }))).join(', ')}]`;
      return guarded(a, rng.weighted([[4, `${a.text}.contains(${cedarValue(lit(cx, { k: 'String' }))})`], [2, `${a.text}.containsAll(${items})`], [2, `${a.text}.containsAny(${items})`], [2, `${a.text}.isEmpty()`], [1, `${a.text} == ${items}`]] as const));
    }],
    [longSets.length ? 3 : 0, () => { const a = rng.pick(longSets); features.add('cedar:set'); return guarded(a, `${a.text}.contains(${cedarValue(lit(cx, { k: 'Long' }))})`); }],
    [strings.length ? 3 : 0, () => { const a = rng.pick(strings); features.add('cedar:set'); return guarded(a, `[${[0, 1].map(() => cedarValue(lit(cx, { k: 'String' }))).join(', ')}].contains(${a.text})`); }],
    [dates.length ? 3 : 0, () => {
      const a = rng.pick(dates); features.add('cedar:datetime');
      return guarded(a, rng.weighted([
        [3, `${a.text} ${rng.pick(['<', '>=', '=='])} datetime("2026-06-01")`],
        [2, `${a.text}.toDate() == datetime("2026-06-01")`],
        [2, `${a.text}.offset(duration("1h")) > datetime("2026-06-01T12:30:00Z")`],
        [2, `${a.text}.durationSince(datetime("2026-06-01")) ${rng.pick(['<', '>'])} duration("12h")`],
        [1, `${a.text}.toTime().toMilliseconds() >= 43200000`],
      ] as const));
    }],
    [ips.length ? 3 : 0, () => { const a = rng.pick(ips); features.add('cedar:ip'); return guarded(a, rng.pick([`${a.text}.isInRange(ip("10.0.0.0/8"))`, `${a.text}.isLoopback()`, `${a.text}.isIpv4()`, `${a.text} == ip("10.0.0.1")`, `${a.text}.isMulticast()`, `${a.text}.isIpv6()`])); }],
    [durations.length ? 2 : 0, () => { const a = rng.pick(durations); features.add('cedar:duration'); return guarded(a, rng.pick([`${a.text} > duration("30m")`, `${a.text}.toMinutes() >= 60`, `${a.text}.toSeconds() < 0`, `${a.text}.toDays() == 1`, `${a.text}.toHours() != 1`])); }],
    [entities.length ? 4 : 0, () => { const a = rng.pick(entities); features.add('cedar:entity-attr'); return guarded(a, rng.chance(0.5) ? `${a.text} == principal` : `principal ${rng.pick(['==', '!='])} ${a.text}`); }],
    // ---- principal / resource identity and hierarchy
    [8, () => { features.add('cedar:entity-eq'); return `principal ${rng.pick(['==', '!='])} ${uidOf(rng.pick(principalDecls))}`; }],
    // With one possible type `is` is a constant, and Cedar rejects a policy it can prove never applies.
    [principalDecls.length > 1 ? 8 : 0.3, () => { features.add('cedar:is'); return `principal is ${q(ns, rng.pick(principalDecls).name)}`; }],
    [principalDecls.some((d) => d.memberOf.length) ? 10 : 0, () => {
      const d = rng.pick(principalDecls.filter((x) => x.memberOf.length));
      const gName = rng.pick(d.memberOf);
      const g = schema.entities.find((e) => e.name === gName)!;
      features.add('cedar:in');
      return rng.weighted([
        [5, `principal in ${uidOf(g)}`],
        [2, `principal in [${uidOf(g)}, ${uidOf(g)}]`],
        [2, `principal is ${q(ns, d.name)} in ${uidOf(g)}`],
      ] as const);
    }],
    [3, () => { const name = rng.pick(cx.resourceTypes); return `resource == ${uidOf(schema.entities.find((e) => e.name === name)!)}`; }],
    [cx.target ? 0.3 : 2, () => `action == ${q(ns, 'Action')}::${quote((cx.target ?? rng.pick(schema.actions.filter((a) => !a.group))).name)}`],
    [schema.actions.some((a) => a.group) ? (cx.target ? 0.3 : 3) : 0, () => { features.add('cedar:action-in'); return `action in ${q(ns, 'Action')}::${quote(rng.pick(schema.actions.filter((a) => a.group)).name)}`; }],
    // ---- presence tests
    [cx.target?.input ? 6 : 0, () => {
      features.add('cedar:has');
      const fields = cx.target!.input!;
      const f = fields.length ? rng.pick(fields) : undefined;
      const inputGuard = cx.target!.inputOptional ? 'context has input && ' : '';
      if (!f) return 'context has input';
      // `has` on a required attribute is a constant to Cedar; prefer the optional ones.
      const optional = fields.filter((x) => x.optional);
      const g = optional.length && rng.chance(0.9) ? rng.pick(optional) : f;
      const sub = g.type.k === 'record' ? g.type.fields.filter((x) => x.optional) : [];
      const nested = sub.length ? `.${rng.pick(sub).name}` : '';
      return rng.weighted([
        [g.optional ? 8 : 0.4, `(${inputGuard}context.input has ${g.name})`], [cx.target!.inputOptional ? 4 : 0.2, 'context has input'],
        [nested ? 4 : 0, `(${inputGuard}context.input has ${g.name}${nested})`], [g.optional ? 2 : 0.1, `(${inputGuard}context.input has "${g.name}")`],
        [cx.target!.output ? 3 : 0, 'context has output'],
      ] as const);
    }],
    // ---- run-time errors behind a valid type: overflow, and short-circuits that must not reach them
    [longs.length ? 5 : 0, () => {
      const a = rng.pick(longs); features.add('cedar:overflow');
      const boom = rng.pick([`${a.text} + 9223372036854775807 > 0`, `${a.text} * 4611686018427387904 >= 0`, `${a.text} - 9223372036854775807 < 0`, `-(${a.text}) != 1`, `(${a.text} * ${a.text}) * ${a.text} >= ${a.text}`]);
      const form = rng.weighted([[5, 'bare'], [3, 'or-true'], [3, 'and-false'], [2, 'or-after'], [2, 'if']] as const);
      const other = bools.length ? rng.pick(bools) : null;
      if (form === 'or-true' && other) return guarded({ text: '', guard: [...a.guard, ...other.guard] }, `(${other.text} || ${boom})`);
      if (form === 'and-false' && other) return guarded({ text: '', guard: [...a.guard, ...other.guard] }, `(${other.text} && ${boom})`);
      if (form === 'or-after') return guarded(a, `(${boom} || ${a.text} == ${cedarValue(lit(cx, { k: 'Long' }))})`);
      if (form === 'if') return guarded(a, `(if ${a.text} > 2 then ${boom} else ${rng.chance(0.5)})`);
      return guarded(a, boom);
    }],
    [cx.cedarMacros.length ? 8 : 0, () => {
      const m = rng.pick(cx.cedarMacros);
      if (m.kind === 'long-pred') { const a = cedarLong(cx, 1); return guarded(a, `is_small(${a.text})`); }
      if (m.kind === 'string-eq' && strings.length) { const a = rng.pick(strings); return guarded(a, `same(${a.text}, ${cedarValue(lit(cx, { k: 'String' }))})`); }
      if (m.kind === 'bool2') return `both(${cedarAtomSimple(cx)}, ${cedarAtomSimple(cx)})`;
      return cedarAtomSimple(cx);
    }],
    // ---- deliberately ill-typed for Cedar (the reference rejects; see the known difference)
    [0.12, () => { features.add('invalid:cedar-type'); return strings.length ? `${rng.pick(strings).text} == 5` : `principal == 5`; }],
    [0.12, () => { features.add('invalid:cedar-unguarded'); const f = cx.target?.input?.find((x) => x.optional); return f ? `context.input.${f.name} == context.input.${f.name}` : 'context.nope == 1'; }],
  ];
  return rng.weighted(options.filter(([w]) => w > 0))();
}
function cedarAtomSimple(cx: Cx): string {
  const ns = cx.schema.ns;
  const name = cx.rng.pick(cx.principalTypes);
  const d = cx.schema.entities.find((e) => e.name === name)!;
  return cx.rng.chance(0.5) || cx.principalTypes.length < 2 ? `principal ${cx.rng.pick(['==', '!='])} ${q(ns, d.name)}::${quote(cx.rng.pick(d.ids))}` : `principal is ${q(ns, d.name)}`;
}

function cedarBool(cx: Cx, depth: number): string {
  const { rng } = cx;
  if (depth >= 3 || rng.chance(depth === 0 ? 0.5 : 0.65)) return cedarAtom(cx);
  const form = rng.weighted([[34, '&&'], [26, '||'], [18, '!'], [10, 'if'], [12, 'paren']] as const);
  const a = cedarBool(cx, depth + 1);
  if (form === '!') return `!(${a})`;
  if (form === 'paren') return `(${a})`;
  const b = cedarBool(cx, depth + 1);
  if (form === 'if') { cx.features.add('cedar:if'); return `(if ${a} then ${b} else ${cedarBool(cx, depth + 1)})`; }
  return `(${a} ${form} ${b})`;
}

/** A Cedar condition with `temporal { ... }` blocks inside it. */
function mixed(cx: Cx): string {
  const { rng } = cx;
  const t = () => `temporal { ${temporal(cx, 1)} }`;
  return rng.weighted([
    [30, () => `${cedarBool(cx, 1)} && ${t()}`],
    [15, () => `${t()} && ${cedarBool(cx, 1)}`],
    [15, () => `${cedarBool(cx, 1)} || ${t()}`],
    [10, () => `!(${t()}) && ${cedarBool(cx, 1)}`],
    [8, () => `${t()} || ${t()}`],
    [8, () => `(if ${t()} then ${cedarBool(cx, 2)} else ${cedarBool(cx, 2)})`],
    [8, () => `(if ${cedarBool(cx, 2)} then ${t()} else ${rng.chance(0.5)})`],
    [6, () => `(${t()}) == ${rng.chance(0.5)}`],
  ] as const)();
}

// ---------------------------------------------------------------- temporal conditions

function window(cx: Cx): string {
  const { rng } = cx;
  let n: number = rng.weighted([[1, 0], [14, 1], [12, 2], [12, 5], [14, 10], [12, 30], [8, 59], [12, 60], [6, 90], [4, 3600]] as const);
  let unit = rng.weighted([[46, 's'], [34, 'm'], [15, 'h'], [5, 'd']] as const);
  // Stay inside max_window, except rarely (an over-long window must be rejected by both).
  if (n * UNIT[unit]! > cx.es.maxWindow) {
    if (rng.chance(0.06)) cx.features.add('invalid:window-over-max');
    else { unit = 's'; n = Math.min(n, cx.es.maxWindow); }
  }
  if (rng.chance(0.006)) { cx.features.add('invalid:odd-window'); return rng.pick(['-5s', '1w', '99999999999999999999s', '1', '9223372036854775807d', '5 s', '1H', '0d']); }
  if (n === 0) cx.features.add('invalid:zero-window');
  cx.windows.push(n * UNIT[unit]!);
  return `${n}${unit}`;
}
const freshVar = (cx: Cx, hint: string): string => `${hint}${cx.fresh++ || ''}`;

/** The fields a predicate over `a::kind` may name. */
function predicateFields(cx: Cx, a: ActionDecl, k: EventKind): PField[] {
  const out: PField[] = [];
  if (k.inputs && a.input) for (const l of leaves(a.input)) out.push({ path: ['input', ...l.path], ty: l.type });
  if (k.outputs && a.output) for (const l of leaves(a.output)) out.push({ path: ['output', ...l.path], ty: l.type });
  if (k.principalField) out.push({ path: [k.principalField], ty: 'principal' });
  if (k.resourceField) out.push({ path: [k.resourceField], ty: 'resource' });
  for (const p of k.plain) out.push({ path: [p.name], ty: { k: p.type } });
  if (k.contextPin) out.push({ path: [k.contextPin.name], ty: { k: 'String' } });
  if (k.nested) out.push({ path: [k.nested.group, k.nested.name], ty: { k: 'String' } });
  return out;
}

/** A term for one predicate argument of type `f.ty` that binds nothing new. */
function argValue(cx: Cx, a: ActionDecl, f: PField, vars: Var[]): string {
  const { rng, schema } = cx;
  const ns = schema.ns;
  const wild = () => rng.pick(['_', '_', '*']);
  if (f.ty === 'principal' || f.ty === 'resource') {
    const types = f.ty === 'principal' ? a.principals : a.resources;
    // A variable may sit on this field only if its type is the field's one and only type; the
    // request's own principal/resource only if each type it can have is one the field accepts.
    const v = types.length === 1 ? vars.filter((x) => x.ty === `entity:${types[0]}`) : [];
    const mine = f.ty === 'principal' ? cx.principalTypes : cx.resourceTypes;
    const fits = mine.every((t) => types.includes(t));
    if (!fits && rng.chance(0.03)) { cx.features.add('invalid:temporal-entity-type'); return f.ty; }
    const dName = rng.pick(types);
    const d = schema.entities.find((e) => e.name === dName)!;
    return rng.weighted([[fits ? 5 : 0, f.ty], [2, wild()], [2, `${q(ns, d.name)}::${quote(rng.pick(d.ids))}`], [v.length ? 4 : 0, v.length ? rng.pick(v).name : '_']] as const);
  }
  const ty = f.ty;
  const kind = vty(ty);
  if (!kind) return wild();
  // Envelope fields hold the trace generator's own values, not pool values: name ones that occur.
  const envelope = f.path.length === 1 && cx.es.kinds.some((k) => k.plain.some((x) => x.name === f.path[0]));
  const literal = (): string => {
    const name = f.path[f.path.length - 1]!;
    if (name === 'tenant_id') return quote(rng.pick(['t1', 't2']));
    if (name === 'sid' || (envelope && ty.k === 'String' && name !== 'requestId')) return quote(rng.pick(['s1', 's2']));
    if (envelope && name === 'requestId') return quote(`r${rng.int(8)}`);
    if (envelope && ty.k === 'Long') return String(rng.int(8));
    return termValue(lit(cx, ty));
  };
  const options: [number, () => string][] = [[3, wild], [6, literal]];
  const same = vars.filter((x) => x.ty === kind);
  if (same.length) options.push([7, () => rng.pick(same).name]);
  // The request's own context: only paths that exist for the policy's action.
  if (cx.target?.input && !cx.target.inputOptional) {
    const match = leaves(cx.target.input).filter((l) => l.required && vty(l.type) === kind);
    if (match.length) options.push([9, () => `context.input.${rng.pick(match).path.join('.')}`]);
    const optional = leaves(cx.target.input).filter((l) => !l.required && vty(l.type) === kind);
    // Reading an optional attribute with no `has` guard is a validation error in the reference.
    if (optional.length) options.push([0.3, () => { cx.features.add('invalid:temporal-optional-read'); return `context.input.${rng.pick(optional).path.join('.')}`; }]);
  }
  if (kind === 'String' && cx.target?.extra.some((x) => x.name === 'tenant_id')) options.push([2, () => 'context.tenant_id']);
  if (ty.k === 'entity') {
    if (cx.principalTypes.length === 1 && cx.principalTypes[0] === ty.name) options.push([5, () => 'principal']);
  }
  // An attribute of the requesting principal, when every possible principal type has it.
  const decls = cx.principalTypes.map((n) => schema.entities.find((e) => e.name === n)!);
  const shared = leaves(decls[0]?.attrs ?? []).filter((l) => l.required && vty(l.type) === kind && decls.every((d) => leaves(d.attrs).some((m) => m.path.join('.') === l.path.join('.') && vty(m.type) === kind)));
  if (shared.length) options.push([3, () => { cx.features.add('temporal:principal-attribute'); return `principal.${rng.pick(shared).path.join('.')}`; }]);
  return rng.weighted(options)();
}

interface PredOptions {
  /** Restrict to this action (default: any concrete action, favouring the policy's). */
  action?: ActionDecl;
  /** Create a fresh variable bound to one of this predicate's fields. */
  bind?: { ty?: VTy; hint?: string };
  /** Make one argument this existing variable (on a field of its type). */
  use?: Var;
  /** Only these event kinds. */
  kinds?: EventKind[];
}
/** `Ns::Action::"A"::kind{ args }`; with `bind`, one argument is a new variable (returned). */
function predicate(cx: Cx, vars: Var[], o: PredOptions): { text: string; bound?: Var; action: ActionDecl; kind: EventKind } {
  const { rng, schema } = cx;
  const concrete = schema.actions.filter((a) => !a.group);
  const kinds = o.kinds ?? cx.es.kinds;
  // Find an (action, kind) that has a field the variable can bind to.
  for (let attempt = 0; attempt < 12; attempt++) {
    const a = o.action ?? (cx.target && rng.chance(0.6) ? cx.target : rng.pick(concrete));
    const k = rng.pick(kinds);
    // A pin conjoins `field: principal` (or resource) onto the predicate, so every type the request's
    // principal can have must be one this action's events can carry.
    const pinned = (k.pinPrincipal && !cx.principalTypes.every((t) => a.principals.includes(t))) || (k.pinResource && !cx.resourceTypes.every((t) => a.resources.includes(t)));
    if (pinned && !o.action) { if (attempt < 11 || !rng.chance(0.1)) continue; cx.features.add('invalid:temporal-entity-type'); }
    const fields = predicateFields(cx, a, k);
    let bound: Var | undefined;
    let bindField: PField | undefined;
    const wantTy = o.use?.ty ?? o.bind?.ty;
    if (o.bind || o.use) {
      const candidates = fields.filter((f) => {
        // Binding a variable to a field of several entity types is a type error: no one type covers it.
        if (f.ty === 'principal') return a.principals.length === 1 && (!wantTy || wantTy === `entity:${a.principals[0]}`);
        if (f.ty === 'resource') return a.resources.length === 1 && (!wantTy || wantTy === `entity:${a.resources[0]}`);
        const kk = vty(f.ty);
        return kk !== null && (!wantTy || wantTy === kk);
      });
      if (!candidates.length) continue;
      bindField = rng.pick(candidates);
      const ty: VTy = wantTy ?? (bindField.ty === 'principal' ? `entity:${a.principals[0]!}` : bindField.ty === 'resource' ? `entity:${a.resources[0]!}` : vty(bindField.ty)!);
      bound = o.use ?? { name: freshVar(cx, o.bind?.hint ?? rng.pick(['x', 'y', 'v', 'who', 'u'])), ty };
    }
    const others = rng.sample(fields.filter((f) => f !== bindField), rng.weighted([[42, 0], [38, 1], [15, 2], [5, 3]] as const));
    const args = [
      ...(bindField && bound ? [`${bindField.path.join('.')}: ${bound.name}`] : []),
      ...others.map((f) => `${f.path.join('.')}: ${argValue(cx, a, f, vars)}`),
    ];
    cx.focus.add(a.name);
    const text = `${q(schema.ns, 'Action')}::${quote(a.name)}::${k.name}{${args.length ? ` ${rng.shuffle(args).join(', ')} ` : ''}}`;
    return { text, action: a, kind: k, ...(bound ? { bound } : {}) };
  }
  // No bindable field anywhere: fall back to a plain predicate (the caller copes with a missing variable).
  const a = o.action ?? rng.pick(concrete);
  const k = rng.pick(kinds);
  cx.focus.add(a.name);
  return { text: `${q(schema.ns, 'Action')}::${quote(a.name)}::${k.name}{}`, action: a, kind: k };
}

const binderType = (cx: Cx, ty: VTy): string => (ty.startsWith('entity:') ? q(cx.schema.ns, ty.slice(7)) : ty);
const thresholds = [0, 1, 1, 2, 2, 3, 5];

/** A filter over an already-bound variable: a comparison, or `null` when the type has none worth writing. */
function filter(cx: Cx, v: Var): string {
  const { rng } = cx;
  const eq = () => rng.pick(['==', '!=']);
  if (v.ty === 'Long') return `${v.name} ${rng.pick(['==', '!=', '<', '<=', '>', '>='])} ${rng.chance(0.3) && cx.target?.input?.some((f) => f.type.k === 'Long' && !f.optional) && !cx.target.inputOptional ? `context.input.${rng.pick(cx.target.input!.filter((f) => f.type.k === 'Long' && !f.optional)).name}` : cx.pools.long()}`;
  if (v.ty === 'String') return `${v.name} ${eq()} ${rng.chance(0.4) && cx.target?.input?.some((f) => f.type.k === 'String' && !f.optional) && !cx.target.inputOptional ? `context.input.${rng.pick(cx.target.input!.filter((f) => f.type.k === 'String' && !f.optional)).name}` : quote(cx.pools.string())}`;
  if (v.ty === 'Bool') return `${v.name} ${eq()} ${rng.chance(0.5)}`;
  if (v.ty === 'decimal') { cx.features.add('temporal:decimal-compare'); return `${v.name} ${rng.pick(['==', '!=', '<', '<=', '>', '>='])} decimal(${quote(cx.pools.decimal())})`; }
  if (v.ty.startsWith('entity:')) {
    const name = v.ty.slice(7);
    const d = cx.schema.entities.find((e) => e.name === name)!;
    const self = cx.principalTypes.length === 1 && cx.principalTypes[0] === name;
    return `${v.name} ${eq()} ${self && rng.chance(0.6) ? 'principal' : `${q(cx.schema.ns, name)}::${quote(rng.pick(d.ids))}`}`;
  }
  return `${v.name} == ${v.name}`;
}

/** Something that can follow `within W`: a predicate, a macro call, or a parenthesized condition. */
function atom(cx: Cx, vars: Var[], depth: number): string {
  const { rng } = cx;
  const form = rng.weighted([[58, 'pred'], [depth < 2 ? 26 : 0, 'paren'], [cx.temporalMacros.some((m) => m.kind === 'zero') ? 6 : 0, 'zero'], [8, 'refined']] as const);
  if (form === 'pred') return predicate(cx, vars, {}).text;
  if (form === 'zero') return 'happened()';
  if (form === 'refined') {
    // A predicate refined by a second field block: `P{ a: 1 }{ b: 2 }`.
    cx.features.add('temporal:refinement');
    const p = predicate(cx, vars, {});
    const extra = predicateFields(cx, p.action, p.kind);
    const f = extra.length ? rng.pick(extra) : null;
    return f ? `${p.text}{ ${f.path.join('.')}: ${argValue(cx, p.action, f, vars)} }` : `${p.text}{}`;
  }
  return `(${inner(cx, vars, depth + 1)})`;
}

/**
 * Two predicates that must hold of one event. An event has one action and one kind, so they
 * usually name the same one (with different fields); rarely two different ones, which never holds.
 */
function samePoint(cx: Cx, vars: Var[]): string {
  const first = predicate(cx, vars, {});
  const second = cx.rng.chance(0.88) ? predicate(cx, vars, { action: first.action, kinds: [first.kind] }) : predicate(cx, vars, {});
  return `${first.text} && ${second.text}`;
}

/** A condition for inside parentheses under a temporal operator: conjunctions, nesting, negation. */
function inner(cx: Cx, vars: Var[], depth: number): string {
  const { rng } = cx;
  const form = rng.weighted([
    [30, 'pred-and-pred'], [depth < 3 ? 22 : 0, 'pred-and-nested'], [14, 'pred-and-not'], [depth < 3 ? 12 : 0, 'nested'],
    [10, 'pred'], [vars.length ? 12 : 0, 'pred-and-filter'],
  ] as const);
  const p = () => predicate(cx, vars, {}).text;
  if (form === 'pred') return p();
  if (form === 'pred-and-pred') return samePoint(cx, vars);
  if (form === 'pred-and-not') { cx.features.add('temporal:negation'); return `${p()} && !${rng.chance(0.5) ? p() : `(${p()})`}`; }
  if (form === 'pred-and-filter') return `${p()} && ${filter(cx, rng.pick(vars))}`;
  cx.features.add('temporal:nested-operator');
  const nested = `${rng.pick(['formerly', 'previous'])} within ${window(cx)} ${atom(cx, vars, depth + 1)}`;
  return form === 'nested' ? nested : `${p()} && ${rng.chance(0.25) ? '!' : ''}${nested}`;
}

/** One top-level conjunct of a temporal condition. */
function conjunct(cx: Cx, vars: Var[], depth: number): string {
  const { rng, features } = cx;
  const not = () => (rng.chance(0.22) ? (features.add('temporal:negation'), '!') : '');
  const macros = cx.temporalMacros;
  const has = (k: string) => macros.some((m) => m.kind === k);
  const form = rng.weighted([
    [24, 'formerly'], [12, 'previous'], [12, 'since'], [16, 'exists'], [14, 'aggregate'], [6, 'now'],
    [has('recent') ? 6 : 0, 'recent'], [has('not-since') ? 4 : 0, 'not-since'], [has('twice') ? 3 : 0, 'twice'], [has('zero') ? 3 : 0, 'zero'],
    [depth < 2 ? 4 : 0, 'paren'],
  ] as const);
  switch (form) {
    case 'formerly': features.add('temporal:formerly'); return `${not()}formerly within ${window(cx)} ${atom(cx, vars, depth)}`;
    case 'previous': features.add('temporal:previous'); return `${not()}previous within ${window(cx)} ${atom(cx, vars, depth)}`;
    case 'since': {
      features.add('temporal:since');
      const left = rng.weighted([[5, () => predicate(cx, vars, {}).text], [3, () => `(${samePoint(cx, vars)})`], [2, () => `(${inner(cx, vars, depth + 1)})`]] as const)();
      return `${rng.chance(0.6) ? '!' : ''}${left} since within ${window(cx)} ${atom(cx, vars, depth)}`;
    }
    case 'now': features.add('temporal:current-event'); return `${not()}${predicate(cx, vars, { kinds: cx.es.kinds.filter((k) => k.decision), ...(cx.target && rng.chance(0.9) ? { action: cx.target } : {}) }).text}`;
    case 'recent': return `${not()}recent(${window(cx)}, ${predicate(cx, vars, {}).text})`;
    case 'twice': return `twice(${predicate(cx, vars, {}).text})`;
    case 'zero': return `${not()}happened()`;
    case 'not-since': return `not_since(${predicate(cx, vars, {}).text}, ${window(cx)}, ${predicate(cx, vars, {}).text})`;
    case 'paren': return `(${temporal(cx, depth + 1, vars)})`;
    case 'exists': return exists(cx, vars, depth);
    case 'aggregate': return aggregate(cx, vars);
  }
}

function exists(cx: Cx, vars: Var[], depth: number): string {
  const { rng, features } = cx;
  features.add('temporal:exists');
  const form = rng.weighted([[26, 'filter'], [18, 'join'], [14, 'anti-join'], [10, 'current'], [10, 'two'], [8, 'since'], [8, 'timepoint'], [6, 'unfiltered']] as const);
  const op = () => rng.pick(['formerly', 'formerly', 'previous']);
  if (form === 'timepoint') {
    features.add('temporal:timepoint-binder');
    const t = freshVar(cx, 't');
    return `exists (${t}: Timepoint). (${op()} within ${window(cx)} (${predicate(cx, vars, {}).text} && tp(${t})))`;
  }
  const first = predicate(cx, vars, { bind: {} });
  const v = first.bound;
  if (!v) return `formerly within ${window(cx)} ${first.text}`;
  const decl = `exists (${v.name}: ${binderType(cx, v.ty)}).`;
  const scope = [...vars, v];
  // A second event carrying the same value.
  const second = (kinds?: EventKind[]) => predicate(cx, scope, { use: v, ...(kinds ? { kinds } : {}) }).text;
  switch (form) {
    case 'filter': return `${decl} (${op()} within ${window(cx)} ${first.text} && ${filter(cx, v)})`;
    case 'unfiltered': return `${decl} ${op()} within ${window(cx)} ${first.text}`;
    case 'join': features.add('temporal:join'); return `${decl} (${op()} within ${window(cx)} ${first.text} && ${op()} within ${window(cx)} ${second()})`;
    case 'anti-join': features.add('temporal:anti-join'); return `${decl} (formerly within ${window(cx)} ${first.text} && !formerly within ${window(cx)} ${second()})`;
    case 'current': return `${decl} (${op()} within ${window(cx)} ${first.text} && ${rng.chance(0.3) ? '!' : ''}${second(cx.es.kinds.filter((k) => k.decision))})`;
    case 'since': return `${decl} (!${second()} since within ${window(cx)} ${first.text})`;
    case 'two': {
      const other = predicate(cx, scope, { bind: { hint: 'w' } });
      if (!other.bound) return `${decl} (formerly within ${window(cx)} ${first.text} && ${filter(cx, v)})`;
      features.add('temporal:nested-exists');
      return `${decl} exists (${other.bound.name}: ${binderType(cx, other.bound.ty)}). (formerly within ${window(cx)} ${first.text} && formerly within ${window(cx)} ${other.text} && ${filter(cx, rng.pick([v, other.bound]))})`;
    }
  }
  void depth;
  return `formerly within ${window(cx)} ${first.text}`;
}

function aggregate(cx: Cx, vars: Var[]): string {
  const { rng, features } = cx;
  features.add('temporal:aggregate');
  const k = () => rng.pick(thresholds);
  const cmp = () => rng.pick(['==', '!=', '<', '<=', '>', '>=', '>=', '>']);
  const n = freshVar(cx, rng.pick(['n', 'total', 'c']));
  const form = rng.weighted([
    [16, 'count-raw'], [16, 'count-bind'], [10, 'count-exists-macro'], [8, 'count-direct'], [10, 'sum-bind'], [8, 'sum-raw'],
    [8, 'distinct'], [6, 'distinct-raw'], [cx.temporalMacros.some((m) => m.kind === 'agg') ? 8 : 0, 'user-agg'], [5, 'two'], [5, 'vs-context'],
  ] as const);
  const p = () => predicate(cx, vars, {}).text;
  const longField = () => predicate(cx, vars, { bind: { ty: 'Long', hint: 'a' } });
  switch (form) {
    case 'count-raw': {
      const t = freshVar(cx, 't');
      features.add('temporal:count');
      return `exists (${n}: Long). ((count for (${t}: Timepoint). where (formerly within ${window(cx)} (${p()} && tp(${t})))) == ${n} && ${n} ${cmp()} ${k()})`;
    }
    case 'count-bind': features.add('macro:default-library'); features.add('temporal:count'); return `bind(${n}, count_within(${window(cx)}, ${p()}), ${n} ${cmp()} ${k()})`;
    case 'count-exists-macro': features.add('macro:default-library'); features.add('temporal:count'); return `exists (${n}: Long). ((count_within(${window(cx)}, ${p()})) == ${n} && ${n} ${cmp()} ${k()})`;
    case 'count-direct': features.add('macro:default-library'); features.add('temporal:count'); return `count_within(${window(cx)}, ${p()}) ${cmp()} ${k()}`;
    case 'user-agg': features.add('temporal:count'); return rng.chance(0.5) ? `my_count(${window(cx)}, ${p()}) ${cmp()} ${k()}` : `exists (${n}: Long). (my_count(${window(cx)}, ${p()}) == ${n} && ${n} ${cmp()} ${k()})`;
    case 'two': features.add('macro:default-library'); features.add('temporal:count'); return `count_within(${window(cx)}, ${p()}) ${cmp()} count_within(${window(cx)}, ${p()})`;
    case 'vs-context': {
      features.add('macro:default-library'); features.add('temporal:count');
      const longs = cx.target?.input && !cx.target.inputOptional ? cx.target.input.filter((f) => f.type.k === 'Long' && !f.optional) : [];
      return `count_within(${window(cx)}, ${p()}) ${cmp()} ${longs.length ? `context.input.${rng.pick(longs).name}` : k()}`;
    }
    case 'sum-bind': case 'sum-raw': {
      const f = longField();
      if (!f.bound) return `count_within(${window(cx)}, ${f.text}) ${cmp()} ${k()}`;
      features.add('temporal:sum');
      const limit = rng.pick([0n, 1n, 5n, 10n, 100n, cx.pools.long(), cx.pools.long() + cx.pools.long()]);
      if (form === 'sum-bind') { features.add('macro:default-library'); return `bind(${n}, sum_within(${f.bound.name}, ${window(cx)}, ${f.text}), ${n} ${cmp()} ${limit})`; }
      const t = freshVar(cx, 't');
      return `exists (${n}: Long). ((sum ${f.bound.name} for (${f.bound.name}: Long), (${t}: Timepoint). where (formerly within ${window(cx)} (${f.text} && tp(${t})))) == ${n} && ${n} ${cmp()} ${limit})`;
    }
    case 'distinct': case 'distinct-raw': {
      const f = predicate(cx, vars, { bind: { ty: 'String', hint: 'key' } });
      if (!f.bound) return `count_within(${window(cx)}, ${f.text}) ${cmp()} ${k()}`;
      features.add('temporal:count-distinct');
      if (form === 'distinct') { features.add('macro:default-library'); return `bind(${n}, count_distinct_within(${f.bound.name}, ${window(cx)}, ${f.text}), ${n} ${cmp()} ${k()})`; }
      return `exists (${n}: Long). ((count for (${f.bound.name}: String). where (formerly within ${window(cx)} ${f.text})) == ${n} && ${n} ${cmp()} ${k()})`;
    }
  }
}

/** A whole temporal condition: one to three conjuncts. */
function temporal(cx: Cx, depth: number, vars: Var[] = []): string {
  const n = cx.rng.weighted([[70, 1], [23, 2], [7, 3]] as const);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(conjunct(cx, vars, depth));
  if (n > 1) cx.features.add('temporal:conjunction');
  return parts.join(' && ');
}
