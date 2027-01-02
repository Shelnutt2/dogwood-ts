/**
 * Repeated-construct input families. Each is a recipe that builds an input of
 * any size `n`, used three ways: timed at n, 2n and 4n to catch super-linear
 * parsing; probed once at a very large n (100,000 by default) to catch stack
 * overflows; and mixed into the mutation pool at small n.
 */
import type { Target } from './seeds.ts';

/** `policy-eval` parses a policy and then evaluates it against one request whose strings grow with the input. */
export type ExecTarget = Target | 'policy-eval';

/**
 * prefix + open x count + middle + close x count + suffix.
 * In `open`/`close`, `%i%` is the repetition index and `%j%` is index + 1
 * (`close` counts down, so it mirrors `open`). In prefix/middle/suffix, `%n%`
 * is the count.
 */
export interface Recipe { prefix: string; open: string; count: number; middle: string; close: string; suffix: string }

function repeat(part: string, count: number, down: boolean): string {
  if (!part || count <= 0) return '';
  if (!part.includes('%')) return part.repeat(count);
  const out: string[] = new Array<string>(count);
  for (let k = 0; k < count; k++) {
    const i = down ? count - 1 - k : k;
    out[k] = part.replaceAll('%i%', String(i)).replaceAll('%j%', String(i + 1));
  }
  return out.join('');
}

export function expand(r: Recipe, count: number = r.count): string {
  const n = (s: string) => (s.includes('%n%') ? s.replaceAll('%n%', String(count)) : s);
  return n(r.prefix) + repeat(r.open, count, false) + n(r.middle) + repeat(r.close, count, true) + n(r.suffix);
}

export interface Family {
  name: string;
  target: ExecTarget;
  recipe: Omit<Recipe, 'count'>;
  /** True when `count` is a nesting depth (bounded by --max-nesting), false when it is a length. */
  nests: boolean;
  /** Set when super-linear time is the engine's documented behaviour rather than a parser bug: measured and reported, never counted. */
  info?: string;
}

const P = 'permit (principal, action == Fz::Action::"Read", resource) ';
const PRED = 'Fz::Action::"Login"::request{ input.doc: context.input.doc }';
const fam = (name: string, target: ExecTarget, nests: boolean, prefix: string, open: string, middle: string, close: string, suffix: string, info?: string): Family =>
  ({ name, target, nests, recipe: { prefix, open, middle, close, suffix }, ...(info ? { info } : {}) });

const CALLER = 'callerPrincipal: Fz::User::"u1", callerResource: Fz::Box::"b1", requestId: "r", sessionId: "s"';
const TR_HEAD = '@1 scope(principal: Fz::User::"u1", resource: Fz::Box::"b1") ';
const TR_REQ = `Fz::Action::"Login"::response(input: { doc: "d" }, ${CALLER}, extra: `;
const LINE = `@1 scope(principal: Fz::User::"u1", resource: Fz::Box::"b1") Fz::Action::"Login"::response(input: { doc: "d" }, ${CALLER})\n`;
const REQ_LINE = `@1 scope(principal: Fz::User::"u1", resource: Fz::Box::"b1") request_context(input: { doc: "d" }) Fz::Action::"Login"::request(input: { doc: "d" }, ${CALLER})\n`;
const ES_HEAD = 'decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), ';

export const FAMILIES: readonly Family[] = [
  // ---- policies: Cedar expressions
  fam('cedar-parens', 'policy', true, `${P}when { `, '(', 'true', ')', ' };'),
  fam('cedar-sets', 'policy', true, `${P}when { `, '[', '1', ']', '.isEmpty() };'),
  fam('cedar-records', 'policy', true, `${P}when { `, '{a: ', '1', '}', ' has a };'),
  fam('cedar-and-chain', 'policy', false, `${P}when { `, 'true && ', 'true', '', ' };'),
  fam('cedar-or-chain', 'policy', false, `${P}when { `, 'false || ', 'true', '', ' };'),
  fam('cedar-not-chain', 'policy', true, `${P}when { `, '!', 'true', '', ' };'),
  fam('cedar-neg-chain', 'policy', true, `${P}when { `, '-', '1', '', ' == 1 };'),
  fam('cedar-if-chain', 'policy', true, `${P}when { `, 'if true then true else ', 'false', '', ' };'),
  fam('cedar-if-cond-nest', 'policy', true, `${P}when { `, 'if ', 'true', ' then true else false', ' };'),
  fam('cedar-member-chain', 'policy', false, `${P}when { context`, '.a', '', '', ' == 1 };'),
  fam('cedar-index-chain', 'policy', false, `${P}when { context`, '["a"]', '', '', ' == 1 };'),
  fam('cedar-method-chain', 'policy', false, `${P}when { [1]`, '.contains(1)', '', '', ' };'),
  fam('cedar-call-arg-nest', 'policy', true, `${P}when { `, '[1].contains(', '1', ')', ' };'),
  fam('cedar-add-chain', 'policy', false, `${P}when { `, '1 + ', '1', '', ' == 1 };'),
  fam('cedar-mul-chain', 'policy', false, `${P}when { `, '1 * ', '1', '', ' == 1 };'),
  fam('cedar-wide-set', 'policy', false, `${P}when { [`, '1, ', '1', '', '].isEmpty() };'),
  fam('cedar-wide-record', 'policy', false, `${P}when { {`, 'a%i%: 1, ', 'z: 1', '', '} has z };'),
  fam('cedar-has-path', 'policy', false, `${P}when { context has a`, '.a', '', '', ' };'),
  fam('cedar-entity-path', 'policy', false, `${P}when { principal == A`, '::A', '', '', '::"x" };'),
  fam('cedar-long-string-escapes', 'policy', false, `${P}when { context.input.s == "`, 'a\\n\\u{1F600}\\x41\\"\\\\', '', '', '" };'),
  fam('cedar-like-pattern-parse', 'policy', false, `${P}when { context.input.s like "`, '*a\\*', '', '', '" };'),
  fam('cedar-long-int', 'policy', false, `${P}when { context.input.n == `, '9', '', '', ' };'),
  fam('cedar-long-ident', 'policy', false, `${P}when { context.`, 'abcdefgh', '', '', ' == 1 };'),
  fam('cedar-comments', 'policy', false, '', '// a comment line\n', `${P};`, '', ''),
  fam('cedar-whitespace', 'policy', false, `${P}when {`, ' \t\n', 'true', '', '};'),
  fam('policy-many', 'policy', false, '', 'permit (principal, action, resource) when { context.input.n > 1 };\n', '', '', ''),
  fam('policy-many-annotations', 'policy', false, '', '@a%i%("x") ', 'permit (principal, action, resource);', '', ''),
  fam('policy-many-conditions', 'policy', false, 'permit (principal, action, resource) ', 'when { true } ', '', '', ';'),
  fam('policy-action-list', 'policy', false, 'permit (principal, action in [', 'Fz::Action::"Read", ', 'Fz::Action::"Read"', '', '], resource);'),
  fam('cedar-macro-call-nest', 'policy', true, `def cedar g(?x) { ?x };\n${P}when { `, 'g(', 'true', ')', ' };'),
  fam('cedar-macro-def-chain', 'policy', false, 'def cedar m0(?x) { ?x };\n', 'def cedar m%j%(?x) { m%i%(?x) };\n', `${P}when { m%n%(true) };`, '', ''),
  // ---- policies: temporal conditions
  fam('temporal-parens', 'policy', true, `${P}when temporal { formerly within 1h `, '(', PRED, ')', ' };'),
  fam('temporal-cmp-parens', 'policy', true, `${P}when temporal { formerly within 1h (${PRED} && `, '(', '1', ')', ' == 1) };'),
  fam('temporal-arrays', 'policy', true, `${P}when temporal { formerly within 1h (${PRED} && `, '[', '1', ']', ' == context.input.tags) };'),
  fam('temporal-and-chain', 'policy', false, `${P}when temporal { formerly within 1h (`, `${PRED} && `, PRED, '', ') };'),
  fam('temporal-not-chain', 'policy', true, `${P}when temporal { formerly within 1h (`, '!', PRED, '', ') };'),
  fam('temporal-formerly-chain', 'policy', true, `${P}when temporal { `, 'formerly within 1s ', PRED, '', ' };'),
  fam('temporal-previous-chain', 'policy', true, `${P}when temporal { `, 'previous within 1s ', PRED, '', ' };'),
  fam('temporal-since-nest', 'policy', true, `${P}when temporal { `, `${PRED} since within 1s (`, PRED, ')', ' };'),
  fam('temporal-exists-chain', 'policy', true, `${P}when temporal { `, 'exists (x%i%: String). ', 'formerly within 1h Fz::Action::"Login"::request{ input.doc: x0 }', '', ' };'),
  fam('temporal-count-nest', 'policy', true, `${P}when temporal { `, '(count for (t%i%: Timepoint). where (tp(t%i%) && ', PRED, ')) >= 0', ' };'),
  fam('temporal-wide-pred-args', 'policy', false, `${P}when temporal { formerly within 1h Fz::Action::"Login"::request{ `, 'input.doc: "x", ', 'input.doc: "x"', '', ' } };'),
  fam('temporal-wide-for-binders', 'policy', false, `${P}when temporal { (count for `, '(v%i%: String), ', '(t: Timepoint)', '', `. where (formerly within 1h (${PRED} && tp(t)))) >= 0 };`),
  fam('temporal-arith-chain', 'policy', false, `${P}when temporal { formerly within 1h (${PRED} && `, '1 + ', '1', '', ' == 1) };'),
  fam('temporal-macro-call-nest', 'policy', true, `def temporal f(?x) { ?x };\n${P}when temporal { formerly within 1h `, 'f(', PRED, ')', ' };'),
  fam('temporal-macro-def-chain', 'policy', false, 'def temporal m0(?x) { ?x };\n', 'def temporal m%j%(?x) { m%i%(?x) };\n', `${P}when temporal { formerly within 1h m%n%(${PRED}) };`, '', ''),
  fam('temporal-macro-wide-args', 'policy', false, `def temporal w(?x) { ?x };\n${P}when temporal { formerly within 1h w(`, `${PRED}, `, PRED, '', ') };'),
  fam('temporal-refine-chain', 'policy', false, 'def temporal r(?p) { formerly within 1h ?p', '{ input.doc: "x" }', '', '', ` };\n${P}when temporal { r(Fz::Action::"Login"::request{}) };`),
  // The same shapes with a syntax error at the very bottom, which is where a backtracking parser pays.
  fam('temporal-parens-bad-bottom', 'policy', true, `${P}when temporal { formerly within 1h `, '(', ';', ')', ' };'),
  fam('temporal-count-nest-bad-bottom', 'policy', true, `${P}when temporal { `, '(count for (t%i%: Timepoint). where (tp(t%i%) && ', ';', ')) >= 0', ' };'),
  fam('temporal-macro-call-nest-bad-bottom', 'policy', true, `def temporal f(?x) { ?x };\n${P}when temporal { formerly within 1h `, 'f(', ';', ')', ' };'),
  fam('temporal-exists-nest-bad-bottom', 'policy', true, `${P}when temporal { `, 'exists (x%i%: String). (', ';', ')', ' };'),
  fam('temporal-macro-def-body-nest', 'policy', true, 'def temporal d(?x) { ', '(', '?x', ')', ` };\n${P}when temporal { formerly within 1h d(${PRED}) };`),
  fam('cedar-parens-bad-bottom', 'policy', true, `${P}when { `, '(', ';', ')', ' };'),
  fam('cedar-macro-call-nest-bad-bottom', 'policy', true, `def cedar g(?x) { ?x };\n${P}when { `, 'g(', ';', ')', ' };'),
  fam('temporal-in-cedar-nest', 'policy', true, `${P}when { `, '(true && temporal { formerly within 1h (', PRED, ') })', ' };'),
  // ---- policies, evaluated: the matched string is as long as the policy text
  fam('like-eval-wildcards', 'policy-eval', false, `${P}when { context.input.s like "`, '*a', 'b', '', '" };'),
  fam('like-eval-literal-tail', 'policy-eval', false, `${P}when { context.input.s like "*`, 'a', 'b', '', '" };'),
  fam('like-eval-escaped-stars', 'policy-eval', false, `${P}when { context.input.t like "`, '\\*', '', '', '" };'),
  fam('eval-set-equality', 'policy-eval', false, `${P}when { [`, '%i%, ', '0] == [', '%i%, ', '0] };'),
  fam('eval-set-contains-all', 'policy-eval', false, `${P}when { [`, '%i%, ', '0].containsAll([', '%i%, ', '0]) };'),
  fam('eval-and-chain', 'policy-eval', false, `${P}when { `, 'context.input.n > 0 && ', 'true', '', ' };'),
  // ---- Cedar schemas
  fam('schema-set-nest', 'schema', true, 'type T = ', 'Set<', 'Long', '>', ';'),
  fam('schema-record-nest', 'schema', true, 'type T = ', '{ a: ', 'Long', ' }', ';'),
  fam('schema-namespace-nest', 'schema', true, '', 'namespace N%i% { ', 'entity E;', ' }', ''),
  fam('schema-many-namespaces', 'schema', false, '', 'namespace N%i% { entity E; }\n', '', '', ''),
  fam('schema-many-entities', 'schema', false, '', 'entity E%i% = { a: Long };\n', '', '', ''),
  fam('schema-many-actions', 'schema', false, 'entity U;\n', 'action "a%i%" appliesTo { principal: [U], resource: [U], context: { input: { a: Long } } };\n', '', '', ''),
  fam('schema-many-types', 'schema', false, '', 'type T%i% = { a: Long, b?: Set<String> };\n', '', '', ''),
  fam('schema-wide-record', 'schema', false, 'type T = { ', 'a%i%?: Long, ', 'z: Long', '', ' };'),
  fam('schema-alias-chain', 'schema', false, 'type T0 = Long;\n', 'type T%j% = T%i%;\n', 'entity E;\naction "a" appliesTo { principal: [E], resource: [E], context: { input: { v: T%n% } } };', '', ''),
  fam('schema-entity-list', 'schema', false, 'entity ', 'E%i%, ', 'Z', '', ';'),
  fam('schema-entity-parents', 'schema', false, 'entity P;\nentity C in [', 'P, ', 'P', '', '];'),
  fam('schema-enum-wide', 'schema', false, 'entity C enum [', '"v%i%", ', '"z"', '', '];'),
  fam('schema-action-parents', 'schema', false, 'entity U;\naction "p";\naction "c" in [', '"p", ', '"p"', '', '];'),
  // A chain of groups, and a leaf that is in every one of them, deepest first. The schema target scopes a policy
  // to the first declared action (the root) and sends a request for the last (the leaf).
  fam('schema-action-chain', 'schema', false, 'entity U;\naction a0;\n', 'action a%j% in [a%i%];\n', 'action leaf in [', 'a%j%, ', 'a0] appliesTo { principal: U, resource: U, context: { input: { n: Long } } };'),
  fam('schema-annotations', 'schema', false, '', '@a("x") ', 'entity E;', '', ''),
  fam('schema-comments', 'schema', false, '', '// a comment line\n', 'entity E;', '', ''),
  fam('schema-optional-marks', 'schema', false, 'type T = { a', '?', ': Long', '', ' };'),
  fam('schema-question-whitespace', 'schema', false, 'type T = { a?', ' ', '', '', ' };'),
  fam('schema-unterminated-string', 'schema', false, 'entity E; type T = "', '\\"', '', '', ''),
  fam('schema-long-string', 'schema', false, 'entity E = { "', 'a\\n\\"', '', '', '": Long };'),
  fam('schema-long-path', 'schema', false, 'type T = A', '::A', '', '', ';'),
  fam('schema-required-cycle', 'schema', false, 'entity E;\ntype T0 = { next: T%n% };\n', 'type T%j% = { next: T%i% };\n', 'action "f" appliesTo { principal: [E], resource: [E], context: { input: T0 } };', '', ''),
  fam('schema-optional-cycle', 'schema', false, 'entity E;\ntype T0 = { v: Long, next?: T%n% };\n', 'type T%j% = { v: Long, next?: T%i% };\n', 'action "f" appliesTo { principal: [E], resource: [E], context: { input: T0 } };', '', ''),
  fam('schema-alias-cycle', 'schema', false, 'entity E;\ntype T0 = T%n%;\n', 'type T%j% = T%i%;\n', 'action "f" appliesTo { principal: [E], resource: [E], context: { input: { a: T0 } } };', '', ''),
  fam('schema-fanout-types', 'schema', true, 'entity E;\ntype T0 = { a: Long, b: Long };\n', 'type T%j% = { a: T%i%, b: T%i% };\n', 'action "f" appliesTo { principal: [E], resource: [E], context: { input: T%n% } };', '', ''),
  // ---- event schemas
  fam('event-record-nest', 'event-schema', true, ES_HEAD, 'f: { ', 'x: String', ' }', ' }'),
  fam('event-set-nest', 'event-schema', true, `${ES_HEAD}f: `, 'Set<', 'String', '>', ' }'),
  fam('event-many-kinds', 'event-schema', false, `${ES_HEAD}x: String }\n`, 'event <A>::k%i% { x: String }\n', '', '', ''),
  fam('event-wide-fields', 'event-schema', false, ES_HEAD, 'f%i%: String, ', 'z: String', '', ' }'),
  fam('event-pin-nest', 'event-schema', true, ES_HEAD, 'pin f: { ', 'x: String', ' }', ' }'),
  fam('event-many-pins', 'event-schema', false, ES_HEAD, 'pin p%i%: String = context.input.doc, ', 'z: String', '', ' }'),
  fam('event-pin-path', 'event-schema', false, `${ES_HEAD}pin p: String = context`, '.a', '', '', ' }'),
  fam('event-many-spreads', 'event-schema', false, ES_HEAD, '...inputs(A), ', 'z: String', '', ' }'),
  fam('event-comments', 'event-schema', false, '', '// a comment line\n', `${ES_HEAD}z: String }`, '', ''),
  fam('event-long-number', 'event-schema', false, 'max_window = ', '9', '', '', `h\n${ES_HEAD}z: String }`),
  fam('event-type-path', 'event-schema', false, `${ES_HEAD}f: A`, '::A', '', '', ' }'),
  // ---- traces
  fam('trace-set-nest', 'trace', true, TR_HEAD + TR_REQ, '[', '1', ']', ')'),
  fam('trace-record-nest', 'trace', true, TR_HEAD + TR_REQ, '{ a: ', '1', ' }', ')'),
  fam('trace-neg-chain', 'trace', true, TR_HEAD + TR_REQ, '-', '1', '', ')'),
  fam('trace-wide-set', 'trace', false, `${TR_HEAD + TR_REQ}[`, '1, ', '1', '', '])'),
  fam('trace-wide-record', 'trace', false, `${TR_HEAD + TR_REQ}{ `, 'f%i%: 1, ', 'z: 1', '', ' })'),
  fam('trace-many-fields', 'trace', false, `${TR_HEAD}Fz::Action::"Login"::response(input: { doc: "d" }, ${CALLER}`, ', f%i%: 1', '', '', ')'),
  fam('trace-long-string-escapes', 'trace', false, `${TR_HEAD + TR_REQ}"`, 'a\\n\\u{1F600}\\x41\\"\\\\', '', '', '")'),
  fam('trace-long-int', 'trace', false, TR_HEAD + TR_REQ, '9', '', '', ')'),
  fam('trace-long-timestamp', 'trace', false, '@', '9', ` ${TR_REQ}1)`, '', ''),
  fam('trace-many-entities', 'trace', false, '@1 scope(principal: Fz::User::"u1", resource: Fz::Box::"b1") entities(', 'Fz::User::"u%i%": { level: 1 }, ', 'Fz::User::"z": {}', '', `) ${TR_REQ}1)`),
  fam('trace-entity-parents', 'trace', false, '@1 scope(principal: Fz::User::"u1", resource: Fz::Box::"b1") entities(Fz::User::"u1": {} in [', 'Fz::Group::"g%i%", ', 'Fz::Group::"z"', '', `]) ${TR_REQ}1)`),
  fam('trace-uid-path', 'trace', false, `${TR_HEAD + TR_REQ}A`, '::A', '', '', '::"x")'),
  // Long runs of blanks: between words, at the ends of a line, and as blank lines.
  fam('trace-space-run', 'trace', false, `${TR_HEAD + TR_REQ}1`, ' ', '', '', ')'),
  fam('trace-space-run-inside-number', 'trace', false, `${TR_HEAD + TR_REQ}1`, ' ', '1', '', ')'),
  fam('trace-line-end-spaces', 'trace', false, `${TR_HEAD + TR_REQ}1)`, ' \t', '', '', '\r'),
  fam('trace-line-start-spaces', 'trace', false, '', '\t ', `${TR_HEAD + TR_REQ}1)`, '', ''),
  fam('trace-blank-lines', 'trace', false, '', ' \t\r\n', `${TR_HEAD + TR_REQ}1)`, '', ''),
  fam('trace-many-history-lines', 'trace', false, '', LINE, '', '', ''),
  fam('trace-many-request-lines', 'trace', false, '', REQ_LINE, '', '', '',
    'each request rescans its partition of the history (README "Before relying on it"; incremental evaluation is workstream E)'),
];

export const familiesFor = (target: Target): Family[] => FAMILIES.filter((f) => f.target === target || (target === 'policy' && f.target === 'policy-eval'));
