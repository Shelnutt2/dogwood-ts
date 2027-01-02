/**
 * The type checker checks a policy once for each class of request
 * environments its check cannot tell apart (`src/typecheck-envs.ts`). The
 * definition is one check in every environment, one at a time, which is what
 * the test-only switch in `src/internal/typecheck-mode.ts` makes it do. These
 * tests load the same policy sets both ways and require the same outcome:
 * accepted or refused, and every finding, in order.
 *
 * They also count the checks (the switch's observer), so that a change that
 * quietly sent every policy down the slow path, or shared nothing, fails
 * here and not in a benchmark.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, EngineLimitError } from '../src/index.ts';
import { parseCedarSchema } from '../src/cedar-schema.ts';
import { MAX_HIERARCHY_STEPS } from '../src/errors.ts';
import { unsafeSetTypecheckMode } from '../src/internal/typecheck-mode.ts';
import { EnvSet, EnvSpace, Kept, type EntityLiteral } from '../src/typecheck-envs.ts';
import { ours, type Case, type Verdict } from './reference-validator.ts';
import { HAND_WRITTEN } from './validator-cases/index.ts';
import { generate } from './validator-gen/gen.ts';

interface Texts { policies: string; schema: string; eventSchema?: string; macros?: string }
interface Count {
  /** Policies that reached the environment checks. */
  policies: number;
  /** Checks the definition makes: each of those policies in every environment. */
  definition: number;
  /** Checks made on the first environment of a class. */
  classChecks: number;
  /** Policies checked in every environment. */
  everyEnvironment: number;
  diverged: number;
}

/** Run `f` with the type checker in one mode, counting what it does. */
function counted<T>(everyEnvironment: boolean, f: () => T): { result: T; count: Count } {
  const count: Count = { policies: 0, definition: 0, classChecks: 0, everyEnvironment: 0, diverged: 0 };
  unsafeSetTypecheckMode({
    everyEnvironment,
    observer: (c) => {
      count.policies += c.policies;
      count.definition += c.policies * c.environments;
      count.classChecks += c.classChecks;
      count.everyEnvironment += c.everyEnvironment;
      count.diverged += c.diverged;
    },
  });
  try { return { result: f(), count }; } finally { unsafeSetTypecheckMode({ everyEnvironment: false, observer: undefined }); }
}
const asCase = (t: Texts): Case => ({ corpus: 'classes', name: 'case', policies: t.policies, schema: t.schema, ...(t.eventSchema === undefined ? {} : { eventSchema: t.eventSchema }), ...(t.macros === undefined ? {} : { macros: t.macros }) });

/** Both ways; fails unless they agree on everything. Returns the shared way's outcome and count. */
function bothWays(t: Texts, label: string): { result: Verdict; count: Count } { return bothWaysCase(asCase(t), label); }
function bothWaysCase(c: Case, label: string, shared = counted(false, () => ours(c))): { result: Verdict; count: Count } {
  const each = counted(true, () => ours(c));
  assert.deepEqual(shared.result, each.result, `${label}: checking each class once and checking every environment differ\n--- policies\n${c.policies}\n--- schema\n${c.schema}`);
  assert.equal(shared.count.diverged, 0, `${label}: a class check did not retrace the check that set its class aside`);
  assert.equal(each.count.classChecks, 0, `${label}: the switch leaves no class check`);
  assert.equal(each.count.everyEnvironment, each.count.policies, `${label}: the switch checks every policy in every environment`);
  return shared;
}

test('generated policy sets: each class checked once gives the findings of every environment checked', () => {
  const total = { cases: 0, wide: 0, accepted: 0, cedar: 0, policies: 0, definition: 0, classChecks: 0, everyEnvironment: 0 };
  for (const seed of [41, 42, 43]) {
    for (let i = 0; i < 700; i++) {
      const g = generate(seed, i);
      const { result, count } = bothWays(g, g.name);
      total.cases++;
      if (g.tags.includes('world:wide')) total.wide++;
      if (result.accepted) total.accepted++;
      if (result.classes.some((k) => k.startsWith('cedar-'))) total.cedar++;
      total.policies += count.policies;
      total.definition += count.definition;
      total.classChecks += count.classChecks;
      total.everyEnvironment += count.everyEnvironment;
    }
  }
  // The comparison is only evidence if it saw both outcomes, findings of the type checker, and worlds of many actions.
  assert.ok(total.accepted > total.cases * 0.2 && total.accepted < total.cases * 0.8, `accepted ${total.accepted} of ${total.cases}`);
  assert.ok(total.cedar > total.cases * 0.05, `${total.cedar} cases refused by the type checker`);
  assert.ok(total.wide > total.cases * 0.2, `${total.wide} wide worlds`);
  // Sharing happened (fewer checks than environments), and so did the pass over every environment (a policy with a finding).
  assert.ok(total.classChecks < total.definition / 2, `${total.classChecks} class checks for ${total.definition} environment checks`);
  assert.ok(total.everyEnvironment > 0 && total.everyEnvironment < total.policies / 2, `${total.everyEnvironment} of ${total.policies} policies were checked in every environment`);
});

test('the hand-written validator cases: the same findings both ways', () => {
  // The cases of the audit (docs/validator-audit.md): several namespaces, provider leaves, contexts that
  // declare `providers`, groups the reference's lowering misses a member of, the hierarchy budget.
  // Left out: the cases that are megabytes of text to try a size limit somewhere else (they take half a
  // minute between them), except those about the action hierarchy.
  const size = (c: Case): number => c.policies.length + c.schema.length + (c.eventSchema?.length ?? 0) + (c.macros?.length ?? 0) + (c.providersJson?.length ?? 0);
  let compared = 0, typed = 0, findings = 0;
  for (const c of HAND_WRITTEN) {
    if (size(c.run) > 64 * 1024 && !/chain of \d+ actions/.test(c.id)) continue;
    compared++;
    // A case that is refused before any policy is checked in an environment is the same both ways: there is one way there.
    const shared = counted(false, () => ours(c.run));
    if (!shared.count.policies) continue;
    const { count } = bothWaysCase(c.run, c.id, shared);
    typed++;
    if (count.everyEnvironment) findings++;
  }
  assert.ok(compared > HAND_WRITTEN.length - 40 && typed > 2000, `${typed} of ${compared} cases reached the environment checks (${HAND_WRITTEN.length} cases in all)`);
  assert.ok(findings > 100, `${findings} cases had a policy with a finding in some environment`);
});

// ---------------------------------------------------------------- a world of many actions

/**
 * `n` actions `T0` … that a policy can be about, most of them alike. The others
 * differ in one thing a type check reads of a request environment:
 * what they apply to (every tenth from `T3`), the context (`tenant` optional
 * from `T5`, `input.n` a `String` from `T7`, the attributes in the other
 * order from `T9`), and the groups they are in.
 */
function world(n: number): string {
  const lines = [
    'entity Team;', 'entity User in [Team] = { level: Long, name?: String };', 'entity Bot = { level: Long };', 'entity Doc = { size: Long };',
    'type In = { n: Long, note?: String };',
    'action All;', 'action Writes in [All];', 'action Risky;',
  ];
  for (let i = 0; i < n; i++) {
    const context = i % 10 === 5 ? '{ input: In, tenant?: String }' : i % 10 === 7 ? '{ input: { n: String }, tenant: String }' : i % 10 === 9 ? '{ tenant: String, input: In }' : '{ input: In, tenant: String }';
    const groups = [...(i % 4 === 0 ? ['Writes'] : []), ...(i % 6 === 0 ? ['Risky'] : [])];
    lines.push(`action T${i}${groups.length ? ` in [${groups.join(', ')}]` : ''} appliesTo { principal: [${i % 10 === 3 ? 'User, Bot' : 'User'}], resource: [Doc], context: ${context} };`);
  }
  return `namespace W {\n  ${lines.join('\n  ')}\n}\n`;
}
const T = (i: number): string => `W::Action::"T${i}"`;

interface Expect { name: string; policy: string; accepted: boolean; first?: RegExp; bounded?: boolean }
const CASES: Expect[] = [
  { name: 'one action, its context', policy: `permit (principal, action == ${T(1)}, resource) when { context.input.n > 1 };`, accepted: true, bounded: true },
  { name: 'one action whose context differs', policy: `permit (principal, action == ${T(7)}, resource) when { context.input.n > 1 };`, accepted: false, first: /unexpected type: expected Long but saw String/ },
  { name: 'every action, an attribute some declare optional', policy: 'permit (principal, action, resource) when { context.tenant == "a" };', accepted: false, first: /optional attribute `tenant` in context for W::Action::"T5"/ },
  { name: 'every action, the optional attribute guarded', policy: 'permit (principal, action, resource) when { context has tenant && context.tenant == "a" };', accepted: true, bounded: true },
  { name: 'every action, an attribute of another type on some', policy: 'permit (principal, action, resource) when { context.input.n > 1 };', accepted: false, first: /unexpected type: expected Long but saw String/ },
  { name: 'a group none of whose members differs', policy: 'permit (principal, action in W::Action::"Writes", resource) when { context.input.n > 1 };', accepted: true, bounded: true },
  { name: 'a group through its parent', policy: 'permit (principal, action in W::Action::"All", resource) when { context.input.n > 1 && context.tenant like "a*" };', accepted: true, bounded: true },
  { name: 'a list with a member that differs', policy: `permit (principal, action in [W::Action::"Risky", ${T(7)}], resource) when { context.input.n > 1 };`, accepted: false, first: /unexpected type: expected Long but saw String/ },
  { name: 'a test of the action that selects one that differs', policy: `permit (principal, action, resource) when { (action == ${T(5)} || action == ${T(1)}) && context.tenant == "a" };`, accepted: false, first: /optional attribute `tenant` in context for W::Action::"T5"/ },
  { name: 'a test of the action that leaves out those that differ', policy: `permit (principal, action, resource) when { action == ${T(7)} || action == ${T(17)} || action == ${T(27)} || context.input.n > 1 };`, accepted: false, first: /unexpected type/ },
  { name: 'a test of group membership in a condition', policy: 'permit (principal, action, resource) when { action in W::Action::"Writes" && context.input.n > 1 };', accepted: true, bounded: true },
  { name: 'a test of membership in a list, negated', policy: `permit (principal, action, resource) when { !(action in [W::Action::"Risky", ${T(2)}]) || context.tenant == "a" };`, accepted: true, bounded: true },
  { name: 'a principal type only some actions apply to', policy: 'permit (principal is W::Bot, action, resource) when { principal.level > 1 };', accepted: true, bounded: true },
  { name: 'an attribute only one principal type has', policy: 'permit (principal, action, resource) when { principal has name && principal.name == "x" };', accepted: true, bounded: true },
  { name: 'an attribute one principal type lacks', policy: 'permit (principal, action, resource) when { principal.name == "x" };', accepted: false, first: /optional attribute `name` on entity type `W::User`/ },
  { name: 'a condition no action satisfies', policy: `permit (principal, action == ${T(1)}, resource) when { action == ${T(2)} };`, accepted: false, first: /policy is impossible/ },
  { name: 'the action against itself and against a list that holds it', policy: `permit (principal, action, resource) when { action == action && action in [action, ${T(2)}] };`, accepted: true, bounded: true },
  { name: 'an action in the action', policy: `permit (principal, action, resource) when { ${T(4)} in action || W::Action::"Writes" in action };`, accepted: true, bounded: true },
  { name: 'no scope and no condition', policy: 'forbid (principal, action, resource);', accepted: true, bounded: true },
  // One action after another left out, the first of the schema first: what is left is every environment but theirs.
  { name: 'actions left out one by one', policy: `permit (principal, action, resource) when { action != ${T(0)} && action != ${T(1)} && action != ${T(2)} && context has input };`, accepted: true, bounded: true },
  { name: 'actions left out one by one, then one that differs', policy: `permit (principal, action, resource) when { action != ${T(0)} && action != ${T(1)} && action != ${T(5)} && context.tenant == "a" };`, accepted: false, first: /optional attribute `tenant` in context for W::Action::"T15"/ },
];

test('a world of many actions: the same findings both ways, in the same order, and a number of checks that does not grow with the actions', () => {
  const small = world(40), large = world(400);
  for (const c of CASES) {
    const few = bothWays({ policies: c.policy, schema: small }, `${c.name}, 40 actions`);
    const many = bothWays({ policies: c.policy, schema: large }, `${c.name}, 400 actions`);
    for (const [label, run] of [['40 actions', few], ['400 actions', many]] as const) {
      assert.equal(run.result.accepted, c.accepted, `${c.name}, ${label}: ${run.result.messages.join(' | ')}`);
      if (c.first) assert.match(run.result.messages[0] ?? '', c.first, `${c.name}, ${label}`);
    }
    if (c.bounded) {
      assert.equal(many.count.everyEnvironment, 0, `${c.name}: an accepted policy is not checked in every environment`);
      assert.ok(many.count.classChecks <= 12, `${c.name}: ${many.count.classChecks} checks over 400 actions`);
      assert.equal(many.count.classChecks, few.count.classChecks, `${c.name}: as many checks over 400 actions as over 40`);
    }
  }
  // All of them as one policy set: each policy's findings are its own.
  const set = CASES.map((c) => c.policy).join('\n');
  const all = bothWays({ policies: set, schema: large }, 'every case in one set');
  assert.equal(all.result.accepted, false);
  assert.equal(all.count.everyEnvironment, CASES.filter((c) => !c.accepted && !/impossible/.test(String(c.first))).length, 'only the policies with a finding in some environment are checked in every one');
});

test('temporal conditions: an action like one before it is left out, and the first finding is the same', () => {
  // The rules on temporal conditions (src/temporal-validity.ts) go through the actions too, in the order of their uids, up to the first finding.
  const head = `entity Team; entity User = { level: Long, name?: String, team: Team }; entity Bot = { level: String }; entity Doc = { size: Long }; entity Img = { size: String };
  type In = { n: Long, s: String };`;
  const of = (principals: string, resources: string, context: string): string => `appliesTo { principal: [${principals}], resource: [${resources}], context: ${context} }`;
  const alike = of('User', 'Doc', '{ input: In }');
  const schema = (odd: string): string => `namespace W {\n${head}\n${Array.from({ length: 30 }, (_, i) => `action A${String(i).padStart(2, '0')} in [G] ${i === 17 || i === 23 ? odd : alike};`).join('\n')}\naction G;\naction Z ${of('User, Bot', 'Doc, Img', '{ input: In }')};\n}\n`;
  // `Z` is the event the rules read; they decide requests for the others.
  const rule = (args: string): string => `permit (principal, action in W::Action::"G", resource) when temporal { formerly within 1h W::Action::"Z"::request{ ${args} } };`;
  const compare = (cmp: string): string => `permit (principal, action in W::Action::"G", resource) when temporal { exists (x: Long). (formerly within 1h W::Action::"Z"::request{ input.n: x } && ${cmp}) };`;
  const cases: { name: string; odd: string; policy: string; first: RegExp | undefined }[] = [
    { name: 'nothing differs', odd: alike, policy: rule('input.n: context.input.n'), first: undefined },
    { name: 'a context without the attribute', odd: of('User', 'Doc', '{ input: { s: String } }'), policy: rule('input.n: context.input.n'), first: /no field `n`|attribute/ },
    { name: 'a context without input', odd: of('User', 'Doc', '{ s: String }'), policy: rule('input.n: context.input.n'), first: /W::Action::"A17"/ },
    { name: 'a context with it optional', odd: of('User', 'Doc', '{ input: { n?: Long, s: String } }'), policy: rule('input.n: context.input.n'), first: /optional attribute `.*n` of the context of `W::Action::"A17"`/ },
    { name: 'a context with it of another type', odd: of('User', 'Doc', '{ input: { n: String, s: String } }'), policy: rule('input.n: context.input.n'), first: /expects `int` but got `string`/ },
    { name: 'another principal type', odd: of('Bot', 'Doc', '{ input: In }'), policy: rule('input.n: principal.level'), first: /expects `int` but got `string`/ },
    { name: 'one more principal type', odd: of('User, Bot', 'Doc', '{ input: In }'), policy: compare('x < principal.level'), first: /numeric/ },
    { name: 'another resource type', odd: of('User', 'Img', '{ input: In }'), policy: rule('input.n: resource.size'), first: /expects `int` but got `string`/ },
    { name: 'one more resource type', odd: of('User', 'Doc, Img', '{ input: In }'), policy: compare('x < resource.size'), first: /numeric/ },
  ];
  for (const c of cases) {
    const { result } = bothWays({ policies: c.policy, schema: schema(c.odd) }, c.name);
    assert.equal(result.accepted, c.first === undefined, `${c.name}: ${result.messages.join(' | ')}`);
    if (c.first) assert.match(result.messages[0] ?? '', c.first, c.name);
  }
});

test('a context is told apart by what it declares, not by where it is declared', () => {
  // The same record written inline, as a common type and through an alias is one context; one attribute's type, presence or requiredness makes another.
  const schema = `namespace W {
  entity User = { level: Long }; entity Doc;
  type Ctx = { a: Long, b: { c: String, d?: Set<Long> }, w: User };
  type Alias = Ctx;
  action A1 appliesTo { principal: [User], resource: [Doc], context: Ctx };
  action A2 appliesTo { principal: [User], resource: [Doc], context: Alias };
  action A3 appliesTo { principal: [User], resource: [Doc], context: { a: Long, b: { c: String, d?: Set<Long> }, w: User } };
  action B1 appliesTo { principal: [User], resource: [Doc], context: { a: Long, b: { c: String, d: Set<Long> }, w: User } };
  action B2 appliesTo { principal: [User], resource: [Doc], context: { a: Long, b: { c: String, d?: Set<String> }, w: User } };
  action B3 appliesTo { principal: [User], resource: [Doc], context: { a: Long, b: { c: String }, w: User } };
  action B4 appliesTo { principal: [User], resource: [Doc], context: { a: Long, b: { c: String, d?: Set<Long> }, w: User, e: Bool } };
  action B5 appliesTo { principal: [User], resource: [Doc], context: { a: Long, b: { c: String, d?: Set<Long> }, w: Doc } };
}
`;
  const accepted = bothWays({ policies: 'permit (principal, action, resource) when { context.a > 1 && context.b.c == "x" };', schema }, 'what every context declares');
  assert.equal(accepted.result.accepted, true, accepted.result.messages.join(' | '));
  // A1, A2 and A3 between them, and one for each of the others.
  assert.equal(accepted.count.classChecks, 6);
  const findings = (policy: string, label: string): string[] => {
    const { result } = bothWays({ policies: policy, schema }, label);
    return result.messages.map((m) => m.replace(/^for policy `policy_0`, /, ''));
  };
  assert.deepEqual(findings('permit (principal, action, resource) when { context.b has d && context.b.d.contains(1) };', 'the type of a set\'s elements'), ['the types Long and String are not compatible']);
  assert.deepEqual(findings('permit (principal, action, resource) when { context.w.level > 1 };', 'the entity type of an attribute'), ['attribute `level` on entity type `W::Doc` not found']);
  assert.deepEqual(findings('permit (principal, action, resource) when { context.e };', 'an attribute one context has'), [
    ...['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'B5'].map((a) => `attribute \`e\` in context for W::Action::"${a}" not found`),
  ]);
});

/** A `providers.json` with one provider, `P::Plain`, whose value is `{ ok: Bool }`. */
const PROVIDERS = JSON.stringify({ entityTypes: {}, availableProviders: { 'P::Plain': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } });
const CALL = (scope: string): string => `permit (principal, ${scope}, resource) when { P::Plain(context.input.document).ok };`;
const IN = 'input: { document: String }';

test('a provider leaf: actions are told apart by the `providers` their contexts declare', () => {
  const provider = (schema: string, policies: string, label: string): Verdict => bothWaysCase({ corpus: 'classes', name: label, schema, policies, providersJson: PROVIDERS }, label).result;
  // Both actions get the provider values; one declares the attribute they are read from required, the other optional.
  const optional = provider(
    `@dogwood_provider_context("1.1") type DogwoodProviders = { }; entity U;
     action a appliesTo { principal: [U], resource: [U], context: { ${IN}, providers: DogwoodProviders } };
     action b appliesTo { principal: [U], resource: [U], context: { ${IN}, providers?: DogwoodProviders } };`,
    CALL('action'), 'required on one action, optional on the next');
  assert.equal(optional.accepted, false);
  assert.match(optional.messages.join(' | '), /optional attribute `providers` in context for Action::"b"/);
  // Neither action is reached by the lowering (each is a member the reference's walk misses), so each is read as declared: one declares the value, the other does not.
  const declared = (second: string): Verdict => provider(
    `action g;
     namespace N { @dogwood_provider_context("1.1") type DP = { policy_0_p_0: { ok: Bool } }; entity U; action a in [Action::"g"] appliesTo { principal: [U], resource: [U], context: { ${IN}, providers: DP } }; }
     namespace M { @dogwood_provider_context("1.1") type DP = ${second}; entity U; action b in [Action::"g"] appliesTo { principal: [U], resource: [U], context: { ${IN}, providers: DP } }; }`,
    CALL('action in Action::"g"'), `the second action declares ${second}`);
  const same = declared('{ policy_0_p_0: { ok: Bool } }'), other = declared('{ }');
  assert.equal(same.accepted, true, same.messages.join(' | '));
  assert.equal(other.accepted, false);
  assert.match(other.messages.join(' | '), /attribute `providers\.policy_0_p_0` in context for M::Action::"b" not found/);
  // The same within one namespace, where nothing but the type of `providers` tells the two actions apart.
  const within = provider(
    `action g;
     namespace N { @dogwood_provider_context("1.1") type DP = { policy_0_p_0: { ok: Bool } }; type Other = { }; entity U;
       action a in [Action::"g"] appliesTo { principal: [U], resource: [U], context: { ${IN}, providers: DP } };
       action b in [Action::"g"] appliesTo { principal: [U], resource: [U], context: { ${IN}, providers: Other } }; }`,
    CALL('action in Action::"g"'), 'two types of `providers` in one namespace');
  assert.match(within.messages.join(' | '), /attribute `providers\.policy_0_p_0` in context for N::Action::"b" not found/);
});

test('two actions whose contexts differ in one thing are told apart when a policy reads it', () => {
  const schema = (one: string, other: string): string => `entity U = { l: Long }; entity V; action a, a2 appliesTo { principal: [U], resource: [U], context: ${one} }; action b appliesTo { principal: [U], resource: [U], context: ${other} };`;
  // The policy is right about `a` and wrong about `b`, which is checked second: a class that held both would accept it.
  const cases: [string, string, string, string][] = [
    ['the name of an attribute', '{ n: Long }', '{ m: Long }', 'context.n > 1'],
    ['whether it is required', '{ n: Long }', '{ n?: Long }', 'context.n > 1'],
    ['a scalar type', '{ n: Long }', '{ n: String }', 'context.n > 1'],
    ['an extension type', '{ n: __cedar::ipaddr }', '{ n: __cedar::decimal }', 'context.n.isIpv4()'],
    ['an entity type', '{ n: U }', '{ n: V }', 'context.n.l > 1'],
    ['the type of the elements of a set', '{ n: Set<Long> }', '{ n: Set<String> }', 'context.n.contains(1)'],
    ['the name of an attribute one level down', '{ r: { n: Long } }', '{ r: { m: Long } }', 'context.r.n > 1'],
    ['whether it is required, one level down', '{ r: { n: Long } }', '{ r: { n?: Long } }', 'context.r.n > 1'],
    ['a type inside a set of records', '{ n: Set<{ x: Long }> }', '{ n: Set<{ x: String }> }', 'context.n.contains({ x: 1 })'],
  ];
  for (const [what, one, other, condition] of cases) {
    const policies = `permit (principal, action, resource) when { ${condition} };`;
    const apart = bothWays({ policies, schema: schema(one, other) }, what);
    assert.equal(apart.result.accepted, false, what);
    const alike = bothWays({ policies, schema: schema(one, one) }, `${what}, alike`);
    assert.equal(alike.result.accepted, true, `${what}: ${alike.result.messages.join(' | ')}`);
    assert.equal(alike.count.classChecks, 1, what);
  }
});

test('policies that ask nearly the same question of the same environments do not take each other\'s answer', () => {
  // `b` has no `n`. What is asked differs only in the operand on the left.
  const schema = 'entity U; action a, c appliesTo { principal: [U], resource: [U], context: { n: Long } }; action b appliesTo { principal: [U], resource: [U], context: {} };';
  const of = (test: string): string => `permit (principal, action, resource) when { ${test} };`;
  const a = 'Action::"a"', b = 'Action::"b"';
  for (const [first, second, accepted] of [
    [`${a} in action || true`, `!(${b} in action) && context.n > 1`, true],
    [`${b} in action || true`, `!(${a} in action) && context.n > 1`, false],
    [`action in action`, `!(${b} in action) && context.n > 1`, true],
    [`${b} in [action, ${a}] || true`, `!(action in [action, ${a}]) || context.n > 1`, false],
  ] as const) {
    const { result } = bothWays({ policies: `${of(first)}\n${of(second)}`, schema }, `${first}, then ${second}`);
    assert.equal(result.accepted, accepted, `${first}, then ${second}: ${result.messages.join(' | ')}`);
  }
});

test('policies that differ in one part of the scope only do not take each other\'s answer', () => {
  const schema = `entity Team; entity U in [Team] = { level: Long }; entity V = { level: String }; entity D = { size: Long }; entity E = { size: String };
  type In = { n: Long };
  action g appliesTo { principal: [U], resource: [D], context: { input: In } };
  action a in [g] appliesTo { principal: [U, V], resource: [D, E], context: { input: In } };
  action b appliesTo { principal: [V], resource: [D], context: { input: { n: String } } };
  action z appliesTo { principal: [U, V], resource: [D, E], context: { input: In } };
`;
  const parts = [
    ['principal', 'principal is U', 'principal is V', 'principal == U::"x"', 'principal == V::"x"', 'principal in Team::"t"', 'principal is U in Team::"t"', 'principal is V in Team::"t"'],
    ['action', 'action == Action::"g"', 'action in Action::"g"', 'action in [Action::"g"]', 'action == Action::"b"', 'action in [Action::"a", Action::"b"]'],
    ['resource', 'resource is D', 'resource is E', 'resource == D::"x"'],
  ];
  const leaf = (arg: string): string => `when temporal { formerly within 1h Action::"z"::request{ ${arg} } }`;
  const bodies = ['', leaf('input.n: context.input.n'), leaf('input.n: principal.level'), leaf('input.n: resource.size')];
  let pairs = 0, refused = 0;
  const load = (policies: string): Verdict => { pairs++; return bothWays({ policies, schema }, policies).result; };
  for (const body of bodies) {
    for (const p of parts[0]!) for (const a of parts[1]!) for (const r of parts[2]!) {
      const at = [p, a, r];
      const policy = (scope: string[]): string => `permit (${scope.join(', ')}) ${body};`;
      // The second policy is where an answer kept for the first would do harm, so the first is one that is accepted.
      if (!ours(asCase({ policies: policy(at), schema })).accepted) continue;
      for (let k = 0; k < 3; k++) for (const other of parts[k]!) {
        if (other === at[k]) continue;
        if (!load(`${policy(at)}\n${policy(at.map((x, i) => (i === k ? other : x)))}`).accepted) refused++;
      }
    }
  }
  assert.ok(refused > 300 && pairs - refused > 300, `${refused} of ${pairs} pairs refused`);
});

test('the two passes that add leaves to contexts are two questions', () => {
  // The first rule has the provider values added to every action. The second reads one, which both `a` and `m` have, and then
  // a temporal leaf, which only `a` does: `m` is in `x` through a group of the empty namespace, where the reference's walk does not find it.
  const schema = `action g in [N::Action::"x"]; namespace N { entity U; action x; action a in ["x"] appliesTo { principal: [U], resource: [U], context: { ${IN} } }; action m in [Action::"g"] appliesTo { principal: [U], resource: [U], context: { ${IN} } }; }`;
  const both = `permit (principal, action in N::Action::"x", resource) when { P::Plain(context.input.document).ok } when temporal { formerly within 1h N::Action::"a"::request{ input.document: "x" } };`;
  const { result } = bothWaysCase({ corpus: 'classes', name: 'passes', schema, policies: `${CALL('action')}\n${both}`, providersJson: PROVIDERS }, 'both passes');
  assert.equal(result.accepted, false);
  assert.deepEqual(result.messages, ['for policy `policy_1`, attribute `policy_1__temporal_1` in context for N::Action::"m" not found']);
});

// ---------------------------------------------------------------- the divisions themselves

function random(seed: number): (n: number) => number {
  let x = seed;
  return (n) => { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; return (x >>> 8) % n; };
}
type Key = string | number | boolean;
const asLists = (parts: Map<Key, EnvSet>): [Key, number[]][] => [...parts].map(([k, s]): [Key, number[]] => [k, [...s.members()]]).sort((a, b) => a[1][0]! - b[1][0]!);
/** What a division is by definition: the members in order, each put with those that answer as it does. */
function divided(members: readonly number[], answerOf: (x: number) => Key): [Key, number[]][] {
  const out = new Map<Key, number[]>();
  for (const x of members) { const k = answerOf(x); const list = out.get(k); if (list) list.push(x); else out.set(k, [x]); }
  return [...out];
}

test('a set of environments is divided as asking each member one by one divides it', () => {
  let divisions = 0, whole = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed * 7919);
    const n = 1 + r(60);
    // Nothing kept, a store that fills on the way, and everything kept.
    const kept = new Kept([0, 300, Infinity][seed % 3]!);
    const all = EnvSet.of(Array.from({ length: n }, (_, i) => i), kept);
    const tables = Array.from({ length: 4 }, () => { const k = 1 + r(4); return Array.from({ length: n }, () => r(k)); });
    const ranges = Array.from({ length: 12 }, (): [number, number] => { const lo = r(n); return [lo, Math.min(n, lo + r(4))]; });
    for (let walk = 0; walk < 40; walk++) {
      let set = all, members: readonly number[] = Array.from({ length: n }, (_, i) => i);
      for (let step = 0; step < 8; step++) {
        const q = r(ranges.length + tables.length * 2);
        let parts: Map<Key, EnvSet>, want: [Key, number[]][];
        if (q < ranges.length) {
          const [lo, hi] = ranges[q]!;
          const at = set;
          parts = set.splitInside(`r${q}`, () => { const inside: number[] = []; assert.equal(at.within(lo, hi, inside), inside.length); return inside; }, 'yes', 'no');
          want = divided(members, (x) => (x >= lo && x < hi ? 'yes' : 'no'));
        } else {
          const t = (q - ranges.length) >> 1, pure = (q - ranges.length) % 2 === 0;
          const mine = new Set(members);
          // A question that is not pure is asked of the set's own members and of nothing else.
          parts = set.split(`t${t}${pure}`, (x) => { assert.ok(pure || mine.has(x)); return tables[t]![x]!; }, pure);
          want = divided(members, (x) => tables[t]![x]!);
        }
        const label = `seed ${seed}, walk ${walk}, step ${step}`;
        for (const [k, part] of parts) assert.equal(part.first, want.find(([x]) => x === k)![1][0], label);
        // Counting the members out changes how a set is held, so half of the walks leave it to the end.
        if (walk % 2) assert.deepEqual(asLists(parts), want, label);
        else assert.deepEqual([...parts].map(([k, s]) => [k, s.size]).sort(), want.map(([k, l]) => [k, l.length]).sort(), label);
        divisions++;
        if (parts.size === 1) { whole++; assert.equal([...parts.values()][0], set, `${label}: a set that gives one answer stays itself`); }
        const next = want[r(want.length)]!;
        set = parts.get(next[0])!;
        members = next[1];
        assert.equal(set.first, members[0], label);
        assert.equal(set.size, members.length, label);
      }
      assert.deepEqual([...set.members()], [...members]);
    }
    assert.ok(kept.limit > 0 || kept.entries === 0, 'nothing is kept when nothing may be');
  }
  assert.ok(whole > 1000 && divisions - whole > 1000, `${divisions} divisions, ${whole} of them in one part`);
});

test('`action in [...]` divides a set as the action hierarchy decides it for each member, and follows the same groups', () => {
  const answers = new Map<string, number>();
  for (let seed = 1; seed <= 300; seed++) {
    const r = random(seed * 104729);
    const groups = 1 + r(6), leaves = 1 + r(12);
    const lines = ['entity U, V;', 'entity D;'];
    const above = (k: number): string => { const l = Array.from({ length: k }, (_, i) => i).filter(() => r(3) === 0); return l.length ? ` in [${l.map((i) => `g${i}`).join(', ')}]` : ''; };
    // A group may apply to something itself, and an action to nothing.
    for (let i = 0; i < groups; i++) lines.push(`action g${i}${above(i)}${r(3) ? '' : ' appliesTo { principal: [U], resource: [D] }'};`);
    for (let i = 0; i < leaves; i++) lines.push(`action t${i}${above(groups)}${r(8) ? ` appliesTo { principal: [${r(3) ? 'U' : 'U, V'}], resource: [D] }` : ''};`);
    const literal = (type: string, id: string): EntityLiteral => ({ type, id, uid: `${type}::${JSON.stringify(id)}` });
    const pick = (): EntityLiteral => (r(25) === 0 ? literal('Action', 'nope') : r(12) === 0 ? literal('U', 'u') : r(2) ? literal('Action', `g${r(groups)}`) : literal('Action', `t${r(leaves)}`));
    /** One copy of the schema for each way, telling which groups' members were asked for. */
    const copy = (): { space: EnvSpace; asked: string[] } => {
      const schema = parseCedarSchema(lines.join('\n') + '\n');
      const asked: string[] = [];
      for (const a of schema.actions.values()) {
        const members = a.descendants;
        const note = (): typeof members => { if (!asked.includes(a.uid)) asked.push(a.uid); return members; };
        a.descendants = { has: (x) => note().has(x), get size() { return note().size; }, [Symbol.iterator]: () => note()[Symbol.iterator]() };
      }
      return { space: new EnvSpace(schema, new Set()), asked };
    };
    const one = copy(), each = copy();
    const start = one.space.start()[0];
    if (!start) continue;
    let set = start.set, members = [...set.members()];
    for (let step = 0; step < 4; step++) {
      const targets = Array.from({ length: 1 + r(4) }, pick);
      const parts = one.space.splitIn(set, `k${step}`, targets);
      const want = divided(members, (env) => each.space.actionIn(env, null, targets));
      assert.deepEqual(asLists(parts), want, `seed ${seed}, step ${step}: ${JSON.stringify(targets)}\n${lines.join('\n')}`);
      assert.deepEqual([...one.asked].sort(), [...each.asked].sort(), `seed ${seed}, step ${step}: the groups whose members were found`);
      for (const [k] of want) answers.set(String(k), (answers.get(String(k)) ?? 0) + 1);
      const next = want[r(want.length)]!;
      set = parts.get(next[0])!;
      members = next[1];
    }
  }
  for (const k of ['in', 'not-in', 'no-action-target', 'undeclared-target']) assert.ok(answers.get(k)! > 10, `${k}: ${answers.get(k)}`);
});

test('with the store of divisions full, the next policy starts on an empty one', () => {
  const schema = parseCedarSchema(world(20));
  const space = new EnvSpace(schema, new Set(), 100);
  const first = space.start()[0]!.set;
  assert.equal(space.start()[0]!.set, first, 'the set is kept while there is room');
  first.split('P', space.principalOf, true);
  for (let i = 0; i < 10; i++) first.split(`q${i}`, (env) => env % 2, true);
  assert.equal(first.full, true);
  const second = space.start()[0]!.set;
  assert.notEqual(second, first);
  assert.equal(second.full, false);
  assert.deepEqual([...second.members()], [...first.members()]);
});

// ---------------------------------------------------------------- the hierarchy budget

/**
 * A chain of `groups` action groups (each in the one before) over `leaves`
 * actions in the last, and `m` policies of which policy `j` tests the action
 * against group `j` in its condition, in one of four forms: every
 * environment reaches the test, every environment but one does (which is
 * that action itself), one environment does, none does. The members of a
 * group are found when an environment first asks for them, and only then.
 */
function chain(groups: number, leaves: number, m: number): Texts {
  const lines = ['entity User;', 'entity Doc;', 'action g0;'];
  for (let i = 1; i < groups; i++) lines.push(`action g${i} in [g${i - 1}];`);
  for (let i = 0; i < leaves; i++) lines.push(`action t${i} in [g${groups - 1}] appliesTo { principal: [User], resource: [Doc] };`);
  const policies: string[] = [];
  for (let j = 0; j < m; j++) {
    const g = `Action::"g${j}"`;
    const test = [`action in ${g}`, `action in [Action::"t1", ${g}]`, `action == Action::"t2" && action in ${g}`, `(action == Action::"t3" && action != Action::"t3" && action in ${g}) || true`][j % 4]!;
    policies.push(`permit (principal, action, resource) when { ${test} };`);
  }
  return { policies: policies.join('\n'), schema: lines.join('\n') + '\n' };
}

test('the hierarchy budget is spent the same both ways: the same policy set is the first refused', () => {
  const GROUPS = 2000, LEAVES = 24;
  const load = (m: number, everyEnvironment: boolean): 'loaded' | string => counted(everyEnvironment, () => {
    const t = chain(GROUPS, LEAVES, m);
    try { new Engine({ policies: t.policies, schema: t.schema }); return 'loaded'; } catch (e) {
      assert.ok(e instanceof EngineLimitError, `refused for the budget and nothing else: ${(e as Error).message.slice(0, 300)}`);
      assert.equal(e.code, 'hierarchy-budget');
      return e.message;
    }
  }).result;
  /** The fewest policies that are refused. */
  const threshold = (everyEnvironment: boolean): { m: number; message: string } => {
    let lo = 0, hi = GROUPS, message = load(hi, everyEnvironment);
    assert.notEqual(message, 'loaded', 'the whole chain is over the budget');
    while (hi - lo > 1) {
      const mid = (lo + hi) >>> 1;
      const r = load(mid, everyEnvironment);
      if (r === 'loaded') lo = mid; else { hi = mid; message = r; }
    }
    return { m: hi, message };
  };
  const shared = threshold(false), each = threshold(true);
  assert.deepEqual(shared, each);
  assert.ok(shared.m > 1 && shared.m < GROUPS);
  // Policy j, when an environment reaches its test, has the members of group j found: the groups under it and the leaves.
  // Three forms in four reach it; the budget is the sum of those walks, and the first set over it is the one refused.
  let steps = 0, expected = 0;
  for (let j = 0; j < GROUPS && steps <= MAX_HIERARCHY_STEPS; j++) {
    if (j % 4 !== 3) steps += GROUPS - 1 - j + LEAVES;
    expected = j + 1;
  }
  assert.equal(shared.m, expected);
});
