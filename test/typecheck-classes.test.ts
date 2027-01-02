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
import { MAX_HIERARCHY_STEPS } from '../src/errors.ts';
import { unsafeSetTypecheckMode } from '../src/internal/typecheck-mode.ts';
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
