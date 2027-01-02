/**
 * Seed inputs for the fuzzer: a built-in set (so the harness runs with no
 * setup) and, when DOGWOOD_REPO is set, the reference corpora read as data.
 * Nothing from a corpus is ever executed.
 */
import { readFileSync, readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

export type Target = 'policy' | 'schema' | 'event-schema' | 'trace';
export const TARGETS: readonly Target[] = ['policy', 'schema', 'event-schema', 'trace'];
export type Pool = Record<Target, string[]>;

/** The schema every policy, event-schema and trace input is checked against. */
export const FIXED_SCHEMA = `
namespace Fz {
  type Doc = { doc: String, n: Long, s: String, t?: String, flag?: Bool, tags?: Set<String>, amount?: decimal };
  entity Group;
  entity User in [Group] = { level: Long, name: String, roles: Set<String>, score?: decimal } tags String;
  entity Box = { owner: User, size: Long };
  action "Any";
  action "Read" in [Action::"Any"] appliesTo { principal: [User], resource: [Box], context: { input: Doc, output?: { ok: Bool } } };
  action "Write" in [Action::"Any"] appliesTo { principal: [User], resource: [Box], context: { input: Doc, output?: { ok: Bool } } };
  action "Login" appliesTo { principal: [User], resource: [Box], context: { input: { doc: String }, output?: { ok: Bool } } };
}`;

const SCOPE = 'scope(principal: Fz::User::"u1", resource: Fz::Box::"b1")';
const ENTITIES = 'entities(Fz::User::"u1": { level: 3, name: "u1", roles: ["admin", "dev"] } in [Fz::Group::"g1"], Fz::Box::"b1": { owner: Fz::User::"u1", size: 2 })';
const CALLER = 'callerPrincipal: Fz::User::"u1", callerResource: Fz::Box::"b1"';
const DOC = '{ doc: "d", n: 5, s: "aab" }';

/** A short valid history against FIXED_SCHEMA and the default event schema. */
export const FIXED_TRACE: readonly string[] = [
  `@10 ${SCOPE} ${ENTITIES} request_context(input: { doc: "d" }) Fz::Action::"Login"::request(input: { doc: "d" }, ${CALLER}, requestId: "r1", sessionId: "s1")`,
  `@11 ${SCOPE} Fz::Action::"Login"::response(input: { doc: "d" }, output: { ok: true }, ${CALLER}, requestId: "r1", sessionId: "s1")`,
  `@20 ${SCOPE} ${ENTITIES} request_context(input: ${DOC}) Fz::Action::"Read"::request(input: ${DOC}, ${CALLER}, requestId: "r2", sessionId: "s1")`,
  `@3700 ${SCOPE} ${ENTITIES} request_context(input: ${DOC}) Fz::Action::"Write"::request(input: ${DOC}, ${CALLER}, requestId: "r3", sessionId: "s1")`,
];

const LOGIN = 'Fz::Action::"Login"::request{ input.doc: context.input.doc }';

export const BUILTIN_POLICIES: readonly string[] = [
  'permit (principal, action, resource);',
  '@id("a")\nforbid (principal == Fz::User::"u1", action == Fz::Action::"Read", resource in Fz::Box::"b1")\nunless { context.input.n < 10 && principal.level >= 2 };',
  'permit (principal is Fz::User in Fz::Group::"g1", action in [Fz::Action::"Read", Fz::Action::"Write"], resource is Fz::Box)\nwhen { principal.roles.contains("admin") || context.input.s like "a*b\\*c" };',
  'permit (principal, action in Fz::Action::"Any", resource)\nwhen { if context.input has flag && context.input.flag then context.input.n + 1 * 2 - 3 == 0 else !(context.input.doc == "x") };',
  'permit (principal, action == Fz::Action::"Read", resource)\nwhen { (context.input has amount && context.input.amount.lessThan(decimal("1.5"))) || ip("10.0.0.1").isInRange(ip("10.0.0.0/8")) || datetime("2024-01-01").toDate() == datetime("2024-01-01") || duration("1h").toMinutes() == 60 };',
  'permit (principal, action == Fz::Action::"Write", resource)\nwhen { {a: 1, "b c": [1, 2, {x: "y"}]}.a == 1 && [principal].containsAny([principal]) && resource.owner == principal && principal.hasTag("k") && principal["name"] == "u1" && -context.input.n < 0 };',
  'forbid (principal, action, resource) when { context.input.s == "a\\n\\t\\u{1F600}\\x41\\"\\\\\\0\'" };',
  `permit (principal, action == Fz::Action::"Read", resource)\nwhen temporal { formerly within 1h ${LOGIN} };`,
  'forbid (principal, action == Fz::Action::"Write", resource)\nwhen temporal { !Fz::Action::"Login"::response{ input.doc: _ } since within 30m Fz::Action::"Read"::request{ input.doc: context.input.doc, input.n: * } && previous within 10s Fz::Action::"Login"::request{} };',
  'permit (principal, action == Fz::Action::"Read", resource)\nwhen temporal {\n  exists (x: String). (formerly within 1h Fz::Action::"Read"::request{ input.doc: x } && x != context.input.doc)\n  && exists (n: Long). ((count for (t: Timepoint). where (formerly within 1h (Fz::Action::"Login"::request{ callerPrincipal: principal } && tp(t)))) == n && n >= 1)\n};',
  'forbid (principal, action == Fz::Action::"Read", resource)\nwhen temporal {\n  exists (total: Long). ((sum a for (a: Long), (t: Timepoint). where (formerly within 1h (Fz::Action::"Read"::request{ input.n: a } && tp(t)))) == total && total > 10)\n};',
  'permit (principal, action == Fz::Action::"Read", resource)\nwhen temporal { bind(c, count_within(1h, Fz::Action::"Login"::request{ input.doc: _ }), c >= 2) };',
  `def temporal recent(?w, ?p) { formerly within ?w ?p };\ndef temporal on_doc(?p) { formerly within 1h ?p{ input.doc: context.input.doc } };\ndef cedar big(?x) { ?x > 100 };\npermit (principal, action == Fz::Action::"Read", resource)\nwhen { big(context.input.n) }\nwhen temporal { recent(5m, ${LOGIN}) && on_doc(Fz::Action::"Login"::request{}) };`,
  'permit (principal, action == Fz::Action::"Write", resource)\nwhen { context.input.n > 0 && temporal { formerly within 1d Fz::Action::"Login"::request{ input.doc: "d" } } }\nunless temporal { previous within 1m Fz::Action::"Write"::request{ input.n: context.input.n, callerPrincipal: principal } };',
  'permit (principal, action == Fz::Action::"Read", resource)\nwhen temporal { exists (who: Fz::User). (formerly within 2h Fz::Action::"Login"::response{ callerPrincipal: who } && who != principal) };',
];

export const BUILTIN_SCHEMAS: readonly string[] = [
  FIXED_SCHEMA,
  'entity User; entity Res;\naction "view" appliesTo { principal: [User], resource: [Res], context: { input: { q: String } } };',
  'namespace A {\n  type Id = __cedar::String;\n  type Pair = { left: Id, right?: Set<Set<Long>> };\n  @doc("an enum")\n  entity Color enum ["red", "green"];\n  entity T, U in [T] = { "odd name": Pair, ip: ipaddr, when: datetime, span: duration, c: Color } tags Set<String>;\n  action a;\n  action "b c", d in [a] appliesTo { principal: [T, U], resource: U, context: { input: Pair, output?: { ok: Bool } } };\n}\nnamespace B { entity V; action "go" in [A::Action::"a"] appliesTo { principal: V, resource: V, context: {} }; }',
  'namespace F {\n  type T0 = { a: Long, b: Long };\n  type T1 = { a: T0, b: T0 };\n  type T2 = { a: T1, b: T1 };\n  entity E;\n  action "f" appliesTo { principal: [E], resource: [E], context: { input: T2 } };\n}',
  'type A = B; type B = Set<Long>; entity E = { a: A };\naction x appliesTo { principal: E, resource: E, context: { input: { a: A, s: Set<A> } } };',
];

export const UNPINNED_EVENT_SCHEMA = `
decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String }
event <A>::response { ...inputs(A), ...outputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String }
event <A>::error { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String, sessionId: String }`;

export const BUILTIN_EVENT_SCHEMAS: readonly string[] = [
  UNPINNED_EVENT_SCHEMA,
  'decision event <A>::request {\n    ...inputs(A),\n    pin callerPrincipal: principalType(A) = principal,\n    callerResource: resourceType(A), requestId: String, sessionId: String,\n}\nevent <A>::response {\n    ...inputs(A), ...outputs(A),\n    pin callerPrincipal: principalType(A) = principal,\n    callerResource: resourceType(A), requestId: String, sessionId: String,\n}\nevent <A>::error {\n    ...inputs(A),\n    pin callerPrincipal: principalType(A) = principal,\n    callerResource: resourceType(A), requestId: String, sessionId: String,\n}',
  'max_window = 30d\nmax_horizon = 60d\n// a comment\ndecision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }\nevent <A>::response { ...inputs(A), ...outputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }',
  'max_horizon = 2h\ndecision event <A>::request { ...inputs(A), pin callerResource: resourceType(A) = resource, pin sessionId: String = context.input.doc, callerPrincipal: principalType(A), meta: { a: String, b: { c: Long, d: Fz::User } }, pin: Bool }\nevent <A>::response { ...outputs(A), pin callerResource: resourceType(A) = resource, pin sessionId: String = context.input.doc }\nevent <A>::audit { who: Fz::User, note: String }',
  'decision event <A>::request { ...inputs(A), pin callerPrincipal: principalType(A) = principal }\nevent <A>::response { ...inputs(A), callerPrincipal: principalType(A) }\ndecision event <A>::error { ...inputs(A) }',
];

export const BUILTIN_TRACES: readonly string[] = [
  FIXED_TRACE.join('\n'),
  FIXED_TRACE[2]!,
  `@0 ${SCOPE} request_context(input: { doc: "d\\n\\u{1F600}\\"", n: -5, s: "", flag: true, tags: ["a", "b", ""], amount: 1.50 }) Fz::Action::"Read"::request(input: { doc: "d\\n\\u{1F600}\\"", n: -5, s: "", flag: true, tags: [], amount: decimal("-0.0001") }, ${CALLER}, requestId: "r", sessionId: null)`,
  `@-5 Fz::Action::"Read"::response(input: { doc: "x", n: 9223372036854775807, s: "s" }, output: { ok: false }, ${CALLER}, requestId: "r", extra: [{ a: ip("::1"), b: datetime("2024-01-01T00:00:00.000Z"), c: duration("1d2h3m4s5ms") }, {}, [[]], Fz::User::"\\u{0}"])`,
  `@5 scope(principal: Fz::User::"u2", resource: Fz::Box::"b1") entities(Fz::User::"u2": {} in [Fz::Group::"g1", Fz::Group::"g2"], Fz::Group::"g1": {}, Fz::Box::"b1": { owner: Fz::User::"u2", size: -9223372036854775808 }) request_context(input: { doc: "d" }) Fz::Action::"Login"::error(input: { doc: "d" }, callerPrincipal: Fz::User::"u2", callerResource: Fz::Box::"b1", requestId: "e")\n\n@5 Fz::Action::"Login"::request()`,
];

export const BUILTIN: Pool = {
  policy: [...BUILTIN_POLICIES],
  schema: [...BUILTIN_SCHEMAS],
  'event-schema': [...BUILTIN_EVENT_SCHEMAS],
  trace: [...BUILTIN_TRACES],
};

const MAX_SEED_CHARS = 20_000;

/** Every file under `root` (sorted, so the order is stable), skipping the huge Cedar corpus directory except a sample. */
function walk(root: string, out: string[]): void {
  let entries: Dirent[];
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch (e) { if ((e as { code?: unknown } | null)?.code === 'ENOENT') return; throw e; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const sample = root.endsWith('corpus_fuzz');
  let k = 0;
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && (!sample || k++ % 97 === 0)) out.push(p);
  }
}

/**
 * The seed pool: built-ins first, then (if `repo` is a Dogwood checkout) its
 * policies, schemas, event schemas and traces. Deterministic for a given checkout.
 */
export function loadPool(repo: string | undefined): Pool {
  const pool: Pool = { policy: [...BUILTIN.policy], schema: [...BUILTIN.schema], 'event-schema': [...BUILTIN['event-schema']], trace: [...BUILTIN.trace] };
  if (!repo) return pool;
  const files: string[] = [];
  for (const sub of ['dogwood-language/tests/passing', 'dogwood-language/tests/expected_failures', 'dogwood-language/tests/fixtures', 'dogwood-docs/examples']) walk(join(repo, sub), files);
  const seen: Record<Target, Set<string>> = { policy: new Set(pool.policy), schema: new Set(pool.schema), 'event-schema': new Set(pool['event-schema']), trace: new Set(pool.trace) };
  const add = (t: Target, text: string) => {
    if (!text || text.length > MAX_SEED_CHARS || seen[t].has(text)) return;
    seen[t].add(text);
    pool[t].push(text);
  };
  for (const f of files) {
    const target: Target | null = f.endsWith('.dw') || f.endsWith('.cedar') ? 'policy' : f.endsWith('.cedarschema') ? 'schema' : f.endsWith('.dwschema') ? 'event-schema' : f.endsWith('.log') ? 'trace' : null;
    if (!target) continue;
    let text: string;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    if (target !== 'trace') { add(target, text); continue; }
    // A trace is one event per line; a few lines is enough context for a seed.
    const lines = text.split('\n').filter((l) => l.trim());
    add('trace', lines.slice(0, 4).join('\n'));
    if (lines.length > 4) add('trace', lines.slice(-2).join('\n'));
  }
  return pool;
}
