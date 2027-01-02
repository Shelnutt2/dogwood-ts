/**
 * The type rules of temporal conditions, row by row: 189 policy sets that the differential tests
 * (test/differential/, docs/testing.md) reduced from disagreements with the reference, grouped by rule.
 *
 * Every row is one policy against one schema with what the reference does with it: `ok` it validates,
 * `no` its temporal checks refuse it, `cedar` Cedar's own type checker refuses it. The rows are
 * hand-written cases of the validator audit like any other (`TABLE_CASES`, part of the `temporal-types`
 * stage): the reference's verdict for each is recorded in test/fixtures/validator-reference.json and
 * compared on every `npm test` (test/validator-recorded.test.ts), and test/validator-parity.ts checks the
 * recording against the binary. A refused row also names the diagnostic this package gives.
 *
 * A condition that is ill-typed never matches. Loading it anyway would be a guard that silently does
 * nothing, so each `no` row is a policy set that must not load.
 */
import type { Case } from './types.ts';

type Expected = 'ok' | 'no' | 'cedar';
const TABLES: { family: string; schema: string; cases: [name: string, policies: string, expected: Expected, diagnostic?: string][] }[] = [
  {
    family: 'values and comparisons',
    schema: `namespace N {
  entity U { level: Long, boss?: U }; entity R;
  type Rec = { a: Long, w?: datetime };
  action "a" appliesTo { principal: U, resource: R, context: { input: { n: Long, m?: Long, when: datetime, tags: Set<Long>, ips: Set<ipaddr>, rec: Rec, plain: { a: Long }, s: String, d: decimal, b: Bool, owner: U, res: R, us: Set<U> } } };
  action "b" appliesTo { principal: U, resource: R, context: { input: { n: Long, when: Long, tags: Set<String>, s: String, owner: R } } };
}`,
    cases: [
    ["when==when", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.when == context.input.when) };", 'no', "`context.input.when` has the type `datetime`; temporal condition"],
    ["any when==when", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.when == context.input.when) };", 'no', "`context.input.when` has the type `datetime`; temporal condition"],
    ["b when==1", "permit (principal, action == N::Action::\"b\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.when == 1) };", 'ok'],
    ["in when==1", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.when == 1) };", 'no', "`context.input.when` has the type `datetime`; temporal condition"],
    ["pred arg when", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.when: context.input.when } };", 'no', "`context.input.when` has the type `datetime`; temporal condition"],
    ["ips==ips", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.ips == context.input.ips) };", 'no', "`context.input.ips` has the type `array<ipaddr>`; temporal condi"],
    ["rec==rec", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.rec == context.input.rec) };", 'no', "`context.input.rec` has the type `{ a: int, w?: datetime }`; tem"],
    ["rec.a==1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.rec.a == 1) };", 'ok'],
    ["plain==plain", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.plain == context.input.plain) };", 'ok'],
    ["plain==1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.plain == 1) };", 'no', "equality requires both sides to have the same type, got `{ a: in"],
    ["tags==5", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.tags == 5) };", 'no', "equality requires both sides to have the same type, got `array<i"],
    ["tags==tags", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.tags == context.input.tags) };", 'ok'],
    ["tags==us", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.tags == context.input.us) };", 'no', "equality requires both sides to have the same type, got `array<i"],
    ["pred tags ctx", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.tags: context.input.tags } };", 'ok'],
    ["pred tags us", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.tags: context.input.us } };", 'no', "argument `input.tags` of `a` expects `array<int>` but got `array"],
    ["pred tags lit", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.tags: 5 } };", 'no', "argument `input.tags` of `a` expects `array<int>` but got `int`"],
    ["pred tags var", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: Long). formerly within 1h N::Action::\"a\"::request{ input.tags: x } };", 'no', "argument `input.tags` of `a` expects `array<int>` but got `int`"],
    ["pred plain group", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.plain: context.input.plain } };", 'no', "predicate `N::Action::\"a\"::request` mentions `input.plain`, whic"],
    ["pred rec group", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.rec: context.input.rec } };", 'no', "predicate `N::Action::\"a\"::request` mentions `input.rec`, which"],
    ["pred input group", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input: context.input } };", 'no', "predicate `N::Action::\"a\"::request` mentions `input`, which is a"],
    ["pred rec.a", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.rec.a: 1 } };", 'ok'],
    ["pred rec.w", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.rec.w: 1 } };", 'no', "argument `input.rec.w` of `a` expects `datetime` but got `int`"],
    ["pred when lit", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.when: 1 } };", 'no', "argument `input.when` of `a` expects `datetime` but got `int`"],
    ["pred when var", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: Long). formerly within 1h N::Action::\"a\"::request{ input.when: x } };", 'no', "argument `input.when` of `a` expects `datetime` but got `int`"],
    ["n==s", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == context.input.s) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["n==d", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == context.input.d) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["n<d", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n < context.input.d) };", 'no', "comparison requires operands of the same numeric type, got `int`"],
    ["s<s", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.s < context.input.s) };", 'no', "comparison requires numeric operands on both sides, got `string`"],
    ["d<d", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.d < context.input.d) };", 'ok'],
    ["b<b", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.b < context.input.b) };", 'no', "comparison requires numeric operands on both sides, got `boolean"],
    ["n==\"x\"", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == \"x\") };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["owner==res", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == context.input.res) };", 'ok'],
    ["owner==R lit", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == N::R::\"r\") };", 'ok'],
    ["owner==U lit", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == N::U::\"u\") };", 'ok'],
    ["owner==1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == 1) };", 'no', "equality requires both sides to have the same type, got `N::U` a"],
    ["var U == ctx res", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: N::U). formerly within 1h (N::Action::\"a\"::request{ input.owner: x } && x == context.input.res) };", 'no', "equality requires both sides to have the same type, got `N::U` a"],
    ["var U == ctx owner", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: N::U). formerly within 1h (N::Action::\"a\"::request{ input.owner: x } && x == context.input.owner) };", 'ok'],
    ["var U == R lit", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: N::U). formerly within 1h (N::Action::\"a\"::request{ input.owner: x } && x == N::R::\"r\") };", 'no', "equality requires both sides to have the same type, got `N::U` a"],
    ["var Long == ctx s", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: Long). formerly within 1h (N::Action::\"a\"::request{ input.n: x } && x == context.input.s) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["var Long == var String", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: Long). exists (y: String). formerly within 1h (N::Action::\"a\"::request{ input.n: x, input.s: y } && x == y) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["var U == var R", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: N::U). exists (y: N::R). formerly within 1h (N::Action::\"a\"::request{ input.owner: x, input.res: y } && x == y) };", 'ok'],
    ["any tags==tags", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.tags == context.input.tags) };", 'ok'],
    ["any rec.a==1", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.rec.a == 1) };", 'no', "record has no field `rec` in `context.input.rec.a` path"],
    ["any n==s", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == context.input.s) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["any tags==5", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.tags == 5) };", 'no', "equality requires both sides to have the same type, got `array<i"],
    ["any n==1", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["any owner==U lit", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == N::U::\"u\") };", 'ok'],
    ["in owner==U lit", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == N::U::\"u\") };", 'ok'],
    ["in owner==owner", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == context.input.owner) };", 'ok'],
    ["in tags==tags", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.tags == context.input.tags) };", 'ok'],
    ["in rec.a==1", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.rec.a == 1) };", 'no', "record has no field `rec` in `context.input.rec.a` path"],
    ["any nosuch==1", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.nosuch == 1) };", 'no', "record has no field `nosuch` in `context.input.nosuch` path"],
    ["a nosuch==1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.nosuch == 1) };", 'no', "context.input.nosuch is not in the schema"],
    ["a m==1 optional", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.m == 1) };", 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ["pred n: ctx s", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.n: context.input.s } };", 'no', "argument `input.n` of `a` expects `int` but got `string`"],
    ["pred n: ctx n", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.n: context.input.n } };", 'ok'],
    ["pred owner: ctx res", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.owner: context.input.res } };", 'no', "argument `input.owner` of `a` expects `N::U` but got `N::R`"],
    ["pred owner: R lit", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.owner: N::R::\"r\" } };", 'no', "argument `input.owner` of `a` expects `N::U` but got `N::R`"],
    ["pred callerPrincipal: R lit", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ callerPrincipal: N::R::\"r\" } };", 'no', "argument `callerPrincipal` of `a` expects `N::U` but got `N::R`"],
    ["pred requestId: 1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ requestId: 1 } };", 'no', "argument `requestId` of `a` expects `String` but got `int`"],
    ["var n binder String", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: String). formerly within 1h N::Action::\"a\"::request{ input.n: x } };", 'no', "argument `input.n` of `a` expects `int` but got `string`"],
    ["var owner binder R", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: N::R). formerly within 1h N::Action::\"a\"::request{ input.owner: x } };", 'no', "argument `input.owner` of `a` expects `N::U` but got `N::R`"],
    ["var callerPrincipal binder R", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: N::R). formerly within 1h N::Action::\"a\"::request{ callerPrincipal: x } };", 'no', "argument `callerPrincipal` of `a` expects `N::U`, but binds the"],
    ["binder datetime", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: datetime). formerly within 1h N::Action::\"a\"::request{ input.when: x } };", 'no', "unknown type 'datetime'"],
    ["x == x same", "permit (principal, action == N::Action::\"a\", resource) when temporal { exists (x: Long). formerly within 1h (N::Action::\"a\"::request{ input.n: x } && x == x) };", 'ok'],
    ["ctx owner == principal", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.owner == principal) };", 'ok'],
    ["ctx n == principal", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == principal) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["ctx n == principal.level", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == principal.level) };", 'ok'],
    ["ctx s == principal.level", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.s == principal.level) };", 'no', "equality requires both sides to have the same type, got `string`"],
    ["pred owner: principal", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.owner: principal } };", 'ok'],
    ["pred res: principal", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.res: principal } };", 'no', "argument `input.res` of `a` expects `N::R` but got `N::U`"],
    ["in n==1", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["in n==s", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == context.input.s) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["in tags==5", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.tags == 5) };", 'no', "equality requires both sides to have the same type, got `array<i"],
    ["in pred tags ctx", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.tags: context.input.tags } };", 'no', "argument `input.tags` of `a` expects `array<int>` but got `array"],
    ["in pred owner ctx", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.owner: context.input.owner } };", 'no', "argument `input.owner` of `a` expects `N::U` but got `N::R`"],
    ["in pred when ctx", "permit (principal, action in [N::Action::\"a\", N::Action::\"b\"], resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.n: context.input.when } };", 'no', "`context.input.when` has the type `datetime`; temporal condition"],
    ["b pred a-when: ctx when", "permit (principal, action == N::Action::\"b\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.n: context.input.when } };", 'ok'],
    ["b pred a-tags: ctx tags", "permit (principal, action == N::Action::\"b\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.tags: context.input.tags } };", 'no', "argument `input.tags` of `a` expects `array<int>` but got `array"],
    ["any pred n ctx n", "permit (principal, action, resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.n: context.input.n } };", 'ok'],
    ],
  },
  {
    family: 'scopes and action groups',
    schema: `namespace N {
  entity G; entity U in [G] { level: Long }; entity Bot; entity R; entity R2;
  action "grp";
  action "sub" in ["grp"];
  action "a" in ["sub"] appliesTo { principal: U, resource: R, context: { input: { n: Long, s: String, x: Long, t: datetime } } };
  action "b" in ["grp"] appliesTo { principal: [U, Bot], resource: R, context: { input: { n: Long, s: Long } } };
  action "bot" appliesTo { principal: Bot, resource: R2, context: { input: { n: String, y: Long, t: datetime } } };
  action "noctx" appliesTo { principal: Bot, resource: R2 };
  action "lone" in ["grp"] appliesTo { principal: U, resource: R, context: { input: { n: Long, x: Long } } };
}`,
    cases: [
    ["any n==1 (bot has String n)", "permit (principal, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["U-scoped is: n==1", "permit (principal is N::U, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["U-scoped ==: n==1", "permit (principal == N::U::\"u\", action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["in G: n==1", "permit (principal in N::G::\"g\", action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["is U in G: n==1", "permit (principal is N::U in N::G::\"g\", action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["in U uid: n==1", "permit (principal in N::U::\"u\", action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["res R: n==1", "permit (principal, action, resource is N::R) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["res R: s==\"x\" (b has Long s)", "permit (principal, action, resource is N::R) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.s == \"x\") };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["Bot scoped: n==\"x\" (b Long, bot String)", "permit (principal is N::Bot, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == \"x\") };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["Bot+R2: n==\"x\"", "permit (principal is N::Bot, action, resource is N::R2) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == \"x\") };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["Bot+R2: y==1 (noctx lacks)", "permit (principal is N::Bot, action, resource is N::R2) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.y == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["in grp: n==1", "permit (principal, action in [N::Action::\"grp\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["in grp: x==1 (b lacks x)", "permit (principal, action in [N::Action::\"grp\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.x == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["in sub: x==1", "permit (principal, action in [N::Action::\"sub\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.x == 1) };", 'ok'],
    ["in grp Bot: s==1 (only b)", "permit (principal is N::Bot, action in [N::Action::\"grp\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.s == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["in a single: x==1", "permit (principal, action in N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.x == 1) };", 'ok'],
    ["== grp: n==1", "permit (principal, action == N::Action::\"grp\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'cedar', "unable to find an applicable action given the policy scope const"],
    ["== noctx: n==1", "permit (principal, action == N::Action::\"noctx\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["== a, Bot: nosuch==1 (no env)", "permit (principal is N::Bot, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.nosuch == 1) };", 'cedar', "unable to find an applicable action given the policy scope const"],
    ["== a, Bot: n==\"x\" (no env)", "permit (principal is N::Bot, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == \"x\") };", 'cedar', "unable to find an applicable action given the policy scope const"],
    ["== a: t == t", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.t == context.input.t) };", 'no', "`context.input.t` has the type `datetime`; temporal conditions d"],
    ["in grp: t-free", "permit (principal, action in [N::Action::\"grp\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == context.input.n) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["in [a,bot]: t == t", "permit (principal, action in [N::Action::\"a\", N::Action::\"bot\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.t == context.input.t) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["U, in [a,bot]: y (bot excluded) nosuch in a", "permit (principal is N::U, action in [N::Action::\"a\", N::Action::\"bot\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.y == 1) };", 'no', "record has no field `y` in `context.input.y` path"],
    ["Bot, in [a,bot]: y==1 (a excluded)", "permit (principal is N::Bot, action in [N::Action::\"a\", N::Action::\"bot\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.y == 1) };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ],
  },
  {
    family: 'entity attributes and optional reads',
    schema: `namespace N {
  entity G; entity U in [G] { level: Long, name: String, boss?: U }; entity Bot { level: String }; entity R { owner: U };
  action "grp";
  action "a" in ["grp"] appliesTo { principal: U, resource: R, context: { input: { n: Long, s: String, o: U, m?: Long, deep: { q?: Long, r: Long } } } };
  action "b" in ["grp"] appliesTo { principal: [U, Bot], resource: R, context: { input: { n: Long, s: String, o: U } } };
}`,
    cases: [
    ["any n==1 with pure group", "permit (principal is N::U, action, resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["in grp n==1", "permit (principal is N::U, action in [N::Action::\"grp\"], resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["in grp single", "permit (principal is N::U, action in N::Action::\"grp\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == 1) };", 'ok'],
    ["in grp deep.r (b lacks)", "permit (principal is N::U, action in N::Action::\"grp\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.deep.r == 1) };", 'no', "record has no field `deep` in `context.input.deep.r` path"],
    ["a: n == principal.level", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == principal.level) };", 'ok'],
    ["a: s == principal.level", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.s == principal.level) };", 'no', "equality requires both sides to have the same type, got `string`"],
    ["b: n == principal.level (Bot String)", "permit (principal, action == N::Action::\"b\", resource) when temporal { formerly within 1h (N::Action::\"b\"::request{} && context.input.n == principal.level) };", 'no', "equality requires both sides to have the same type, got `int` an"],
    ["b U: n == principal.level", "permit (principal is N::U, action == N::Action::\"b\", resource) when temporal { formerly within 1h (N::Action::\"b\"::request{} && context.input.n == principal.level) };", 'ok'],
    ["a: principal.nosuch == 1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && principal.nosuch == 1) };", 'no', "`principal.nosuch` does not resolve for every entity the rule's"],
    ["a: principal.boss == principal (optional)", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && principal.boss == principal) };", 'no', "`principal.boss` reads the optional attribute `boss` of `N::U` w"],
    ["a: o == principal", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.o == principal) };", 'ok'],
    ["a: o == resource", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.o == resource) };", 'ok'],
    ["a: o == resource.owner", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.o == resource.owner) };", 'ok'],
    ["a: n == resource.owner.level", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.n == resource.owner.level) };", 'no', "`level` accesses a field of a non-record type in `resource.owner"],
    ["a: principal == 1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && principal == 1) };", 'no', "equality requires both sides to have the same type, got `N::U` a"],
    ["a: pred o: principal", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.o: principal } };", 'ok'],
    ["a: pred o: resource", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.o: resource } };", 'no', "argument `input.o` of `a` expects `N::U` but got `N::R`"],
    ["a: pred n: principal.level", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.n: principal.level } };", 'ok'],
    ["a: pred s: principal.level", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.s: principal.level } };", 'no', "argument `input.s` of `a` expects `string` but got `int`"],
    ["a: m == 1 (optional)", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.m == 1) };", 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ["a: deep.q == 1 (optional nested)", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.deep.q == 1) };", 'no', "`context.input.deep.q` reads the optional attribute `input.deep."],
    ["a: pred m: 1", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.m: 1 } };", 'ok'],
    ["a: pred m: ctx m", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.m: context.input.m } };", 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ["a: pred n: ctx m", "permit (principal, action == N::Action::\"a\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{ input.n: context.input.m } };", 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ["a: has m && m == 1", "permit (principal, action == N::Action::\"a\", resource) when { context.input has m } when temporal { formerly within 1h (N::Action::\"a\"::request{} && context.input.m == 1) };", 'ok'],
    ["b: pred of a with callerPrincipal pin, b admits Bot", "permit (principal, action == N::Action::\"b\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{} };", 'no', "pin `callerPrincipal` of `N::Action::\"a\"::request` correlates th"],
    ["b U: pred of a", "permit (principal is N::U, action == N::Action::\"b\", resource) when temporal { formerly within 1h N::Action::\"a\"::request{} };", 'ok'],
    ["b: pred of b", "permit (principal, action == N::Action::\"b\", resource) when temporal { formerly within 1h N::Action::\"b\"::request{} };", 'ok'],
    ],
  },
];

// Optional attributes and the `has` tests that guard them (facts.rs): a test guards what Cedar evaluates after it.
const GUARD_SCHEMA = `namespace N {
  entity U { boss?: U, level: Long }; entity R;
  action "a" appliesTo { principal: U, resource: R, context: { input: { n: Long, m?: Long, deep?: { q?: Long, r: Long } } } };
}`;
const READ_M = 'temporal { formerly within 1h (N::Action::"a"::request{} && context.input.m == 1) }';
const READ_Q = 'temporal { formerly within 1h (N::Action::"a"::request{} && context.input.deep.q == 1) }';
const READ_BOSS = 'temporal { formerly within 1h (N::Action::"a"::request{} && principal.boss == principal) }';
const guard = (conditions: string) => `permit (principal, action == N::Action::"a", resource) ${conditions};`;
TABLES.push({
  family: 'has guards',
  schema: GUARD_SCHEMA,
  cases: [
    ['no test', guard(`when ${READ_M}`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a test in the same clause, before the read', guard(`when { context.input has m && ${READ_M} }`), 'ok'],
    ['a test after the read', guard(`when { ${READ_M} && context.input has m }`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a test in an earlier when clause', guard(`when { context.input has m } when ${READ_M}`), 'ok'],
    ['a test in a later when clause', guard(`when ${READ_M} when { context.input has m }`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a test in an unless clause, which negates', guard(`unless { context.input has m } when ${READ_M}`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a test under ||', guard(`when { (context.input has m || context.input.n == 1) && ${READ_M} }`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a test under !', guard(`when { !(context.input has m) && ${READ_M} }`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a test as the condition of if, read in then', guard(`when { if context.input has m then ${READ_M} else false }`), 'ok'],
    ['a test as the condition of if, read in else', guard(`when { if context.input has m then false else ${READ_M} }`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a test of another attribute', guard(`when { context.input has n && ${READ_M} }`), 'no', "`context.input.m` reads the optional attribute `input.m` of the"],
    ['a nested read needs every optional step tested', guard(`when { context.input has deep && ${READ_Q} }`), 'no', "`context.input.deep.q` reads the optional attribute `input.deep."],
    ['a dotted has tests every step', guard(`when { context.input has deep.q && ${READ_Q} }`), 'ok'],
    ['two tests, one per step', guard(`when { context.input has deep && context.input.deep has q && ${READ_Q} }`), 'ok'],
    ['an optional attribute of the principal, untested', guard(`when ${READ_BOSS}`), 'no', "`principal.boss` reads the optional attribute `boss` of `N::U` w"],
    ['an optional attribute of the principal, tested', guard(`when { principal has boss && ${READ_BOSS} }`), 'ok'],
    ['a test on the resource does not guard the principal', guard(`when { resource has boss && ${READ_BOSS} }`), 'no', "policy is impossible: the policy expression evaluates to false f"],
    ['a read inside unless, tested before it in the same clause', guard(`unless { context.input has m && ${READ_M} }`), 'ok'],
  ],
});

// Aggregations: a count or a sum is a Long, a summand is a Long, and the body is typed like any condition.
const AGG_SCHEMA = `namespace N {
  entity U; entity R;
  action "a" appliesTo { principal: U, resource: R, context: { input: { n: Long, s: String, d: decimal, tags: Set<Long> } } };
}`;
const agg = (body: string) => `permit (principal, action == N::Action::"a", resource) when temporal { ${body} };`;
const COUNT = '(count for (t: Timepoint). where (formerly within 1h (N::Action::"a"::request{} && tp(t))))';
const sum = (type: string, field: string) => `(sum v for (v: ${type}), (t: Timepoint). where (formerly within 1h (N::Action::"a"::request{ input.${field}: v } && tp(t))))`;
TABLES.push({
  family: 'aggregations',
  schema: AGG_SCHEMA,
  cases: [
    ['a count against a number', agg(`exists (k: Long). (${COUNT} == k && k > 2)`), 'ok'],
    ['a count bound to a String variable', agg(`exists (k: String). (${COUNT} == k)`), 'no', "equality requires both sides to have the same type, got `int` an"],
    ['a count against a Long of the context', agg(`${COUNT} == context.input.n`), 'ok'],
    ['a count against a String of the context', agg(`${COUNT} == context.input.s`), 'no', "equality requires both sides to have the same type, got `int` an"],
    ['a count against a decimal of the context', agg(`${COUNT} == context.input.d`), 'no', "equality requires both sides to have the same type, got `int` an"],
    ['a count ordered against a set', agg(`${COUNT} > context.input.tags`), 'no', "comparison requires numeric operands on both sides, got `int` an"],
    ['a sum of a Long field', agg(`exists (k: Long). (${sum('Long', 'n')} == k && k > 2)`), 'ok'],
    ['a sum whose variable binds a String field', agg(`exists (k: Long). (${sum('Long', 's')} == k)`), 'no', "argument `input.s` of `a` expects `string` but got `int`"],
    ['a sum of a String', agg(`exists (k: Long). (${sum('String', 's')} == k)`), 'no', "cannot sum 'v': sum requires a Long"],
    ['a sum against a String of the context', agg(`${sum('Long', 'n')} == context.input.s`), 'no', "equality requires both sides to have the same type, got `int` an"],
  ],
});

// A binder's type: a built-in by the last segment of its name (validity.rs `binder_value_type`), or an entity type in full.
const bind = (type: string, field: string) => agg(`exists (x: ${type}). formerly within 1h N::Action::"a"::request{ input.${field}: x }`);
TABLES.push({
  family: 'binder types',
  schema: AGG_SCHEMA,
  cases: [
    ['Long', bind('Long', 'n'), 'ok'],
    ['Boolean for Bool', agg('exists (x: Boolean). formerly within 1h (N::Action::"a"::request{} && x == true)'), 'ok'],
    ['a built-in behind a path', bind('N::Long', 'n'), 'ok'],
    ['a built-in behind a path that names nothing', bind('Foo::String', 's'), 'ok'],
    ['a built-in of the wrong type for the field', bind('Foo::String', 'n'), 'no', "argument `input.n` of `a` expects `int` but got `string`"],
    ['Timepoint behind a path', agg('exists (t: Foo::Timepoint). formerly within 1h (N::Action::"a"::request{} && tp(t))'), 'no', "unknown type 'Foo::Timepoint'"],
    ['a built-in in lower case', bind('long', 'n'), 'no', "unknown type 'long'"],
    ['an entity type without its namespace', agg('exists (x: U). formerly within 1h (N::Action::"a"::request{ callerPrincipal: x })'), 'no', "unknown type 'U'"],
    ['an entity type in full', agg('exists (x: N::U). formerly within 1h (N::Action::"a"::request{ callerPrincipal: x })'), 'ok'],
  ],
});

// Action literals, binder names, and a `for` list (reference: validate.rs, check.rs, validity.rs).
const LIT_SCHEMA = `namespace N {
  entity U; entity R; entity Color enum ["red", "green"];
  action "a" appliesTo { principal: U, resource: R, context: { input: { n: Long, o: U, c: Color, act: Action } } };
  action "b" appliesTo { principal: U, resource: R, context: { input: { n: Long } } };
}`;
const PAST = 'N::Action::"a"::request';
TABLES.push({
  family: 'literals, binder names and for lists',
  schema: LIT_SCHEMA,
  cases: [
    ['an action literal that is declared, compared', agg(`formerly within 1h (${PAST}{} && context.input.act == N::Action::"b")`), 'ok'],
    ['an action literal that is declared, as an argument', agg(`formerly within 1h ${PAST}{ input.act: N::Action::"b" }`), 'ok'],
    ['an action literal that is not declared, compared', agg(`formerly within 1h (${PAST}{} && context.input.act == N::Action::"nosuch")`), 'no', "`N::Action::\"nosuch\"` is not a declared action; an action litera"],
    ['an action literal that is not declared, as an argument', agg(`formerly within 1h ${PAST}{ input.act: N::Action::"nosuch" }`), 'no', "`N::Action::\"nosuch\"` is not a declared action; an action litera"],
    ['an entity literal of an unknown type', agg(`formerly within 1h (${PAST}{} && context.input.o == N::Nope::"x")`), 'no', "unknown entity type N::Nope"],
    ['an enum literal with an id the type has', agg(`formerly within 1h (${PAST}{} && context.input.c == N::Color::"red")`), 'ok'],
    ['an enum literal with an id the type lacks', agg(`formerly within 1h (${PAST}{} && context.input.c == N::Color::"blue")`), 'no', "\"blue\" is not a permitted id of enum N::Color"],
    ['a binder of the Action type', agg(`exists (x: N::Action). formerly within 1h ${PAST}{ input.act: x }`), 'no', "unknown type 'N::Action'"],
    ['a binder named principal', agg(`exists (principal: Long). formerly within 1h ${PAST}{ input.n: principal }`), 'no', "`principal` is a reserved word and cannot be used as a binder na"],
    ['a binder named action', agg(`exists (action: Long). formerly within 1h ${PAST}{ input.n: action }`), 'no', "`action` is a reserved word and cannot be used as a binder name;"],
    ['a binder named resource', agg(`exists (resource: Long). formerly within 1h ${PAST}{ input.n: resource }`), 'no', "`resource` is a reserved word and cannot be used as a binder nam"],
    ['a binder named context', agg(`exists (context: Long). formerly within 1h ${PAST}{ input.n: context }`), 'no', "`context` is a reserved word and cannot be used as a binder name"],
    ['a for-binder named context', agg(`exists (k: Long). ((count for (context: Long). where (formerly within 1h ${PAST}{ input.n: context })) == k && k > 1)`), 'no', "`context` is a reserved word and cannot be used as a binder name"],
    ['binders named after keywords of the temporal language', agg(`exists (within: Long). exists (tp: Long). exists (count: Long). exists (formerly: Long). formerly within 1h (${PAST}{ input.n: within } && ${PAST}{ input.n: tp } && ${PAST}{ input.n: count } && ${PAST}{ input.n: formerly })`), 'ok'],
    ['a for list that binds a name twice', agg(`exists (k: Long). ((count for (t: Timepoint), (t: Timepoint). where (formerly within 1h (${PAST}{} && tp(t)))) == k && k > 1)`), 'no', "the `for` list of this aggregation binds `t` more than once; giv"],
    ['an equality with a value binds a variable', agg(`exists (x: Long). formerly within 1h (${PAST}{} && x == context.input.n)`), 'ok'],
    ['an equality of two variables binds neither', agg(`exists (x: Long). exists (y: Long). formerly within 1h (${PAST}{ input.n: x } && y == x && y > 2)`), 'no', "variable 'y' is used before anything restricts it"],
    ['an equality of two bound variables is a filter', agg(`exists (x: Long). exists (y: Long). formerly within 1h (${PAST}{ input.n: x } && N::Action::"b"::request{ input.n: y } && y == x)`), 'ok'],
    ['a for list with two names', agg(`exists (k: Long). ((count for (t: Timepoint), (v: Long). where (formerly within 1h (${PAST}{ input.n: v } && tp(t)))) == k && k > 1)`), 'ok'],
  ],
});

/** The table as case families of the audit: `temporal-types: table: <rule>`. */
export const TABLE_CASES: Record<string, Case[]> = Object.fromEntries(TABLES.map(({ family, schema, cases }) => [
  `temporal-types: table: ${family}`,
  cases.map(([name, policies, expected, diagnostic]): Case => {
    if ((expected === 'ok') !== (diagnostic === undefined)) throw new Error(`${family}: ${name}: a refused row names its diagnostic, and only a refused row`);
    return [name, schema, policies, diagnostic ?? null];
  }),
]));
