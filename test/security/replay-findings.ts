/**
 * Replays the reproducers of the security review (docs/security-review.md)
 * for the engine, store and package findings, and prints one line per
 * finding: its ID, what the reviewer observed, and what happens now.
 *
 *   node test/security/replay-findings.ts
 *
 * The store findings need a database (`DOGWOOD_PG_URL`, as for
 * `npm run test:postgres`), and G-15 needs `npm run build` to have run: a
 * finding that could not be replayed is printed as NOT RUN, never left out.
 *
 * Exit status: 0 when every finding was replayed and shows the fixed
 * behaviour; 1 when one still shows what the reviewer saw; 2 when none does
 * but some could not be replayed.
 *
 * The regression tests are test/hardening.test.ts and
 * test/postgres/hardening.pgtest.ts; this is the same ground in the shape of
 * the review, for re-testing.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Engine, MAX_KEY_LENGTH, MemoryStore, STORE_WIDE, estimateBytes, long, parseTraceLine, type Event, type Options, type Value } from '../../src/index.ts';
import { assertsIncremental } from '../../src/internal/assert-incremental.ts';
import type { PostgresOutcome } from '../../src/postgres.ts';
import { CASES, compare, recorded } from '../reference-differential.ts';
import { ATTRIBUTED, UNATTRIBUTED } from '../lost-events.ts';
import { approve, approved, base, pay, pinned, schema, threshold, unpinned } from '../store-fixtures.ts';

/** `byDesign`: the behaviour the reviewer saw stands, recorded against the reference with the reason; `ok` is then that the record holds. */
interface Result { ok: boolean; now: string; byDesign?: boolean }
interface Finding { id: string; observed: string; replay: () => Result | Promise<Result>; needs?: 'postgres' | 'build' }

const verdict = (o: { decision?: { allowed: boolean; rules: number[]; code?: string } }) =>
  (o.decision ? `${o.decision.allowed ? 'ALLOW' : 'DENY'} [rules: ${o.decision.rules.join(', ')}]${o.decision.code ? ` (${o.decision.code})` : ''}` : 'no decision');
const record = (v: Value | undefined) => (v as Extract<Value, { k: 'record' }>).fields;
const ALLOWED = (o: { decision?: { allowed: boolean } }) => o.decision?.allowed === true;
/** Whether this run is in assert mode (test/assert-incremental.ts loaded first), as the process started. */
const asserting = assertsIncremental();

/** Rule 1, a `forbid`, is what stands between a payment and an allow. */
const GUARDED = `permit (principal, action, resource);
forbid (principal, action == Ops::Action::"Pay", resource)
when temporal { formerly within 1h Ops::Action::"Approve"::response{ input.invoice: context.input.invoice } };`;
const guarded: Options = { policies: GUARDED, schema, eventSchema: pinned() };
const malformed = (ts: number, who: string): Event => {
  const ev = approved(ts, who);
  ev.logged.set('requestId', long(7n));
  return ev;
};

/** Milliseconds `run` took, with what it returned. */
function clocked<T>(run: () => T): { out: T; ms: number } {
  const t0 = performance.now();
  const out = run();
  return { out, ms: performance.now() - t0 };
}

const memory: Finding[] = [
  {
    id: 'G-01',
    observed: 'the step budget did not bound a decision: three nested windows over 98,000 old and 1,200 recent events took 446.7 s and ALLOWed without a budget error; `==` and `containsAll` on two sets of 32,000 took 14.5 s and 8.6 s (quadratic); a set of 4,000 compared with each of 400 events took 43.1 s at about 402 steps and ALLOWed',
    replay() {
      const out: string[] = [];
      let ok = true;
      const line = (ts: number, action: string, context: string, logged: string): Event =>
        parseTraceLine(`@${ts} scope(principal: App::User::"mallory", resource: App::Doc::"d1") request_context(input: ${context}) App::Action::"${action}"::request(input: ${logged}, callerPrincipal: App::User::"mallory", callerResource: App::Doc::"d1", requestId: "r", sessionId: "s")`);
      const prompt = (ms: number) => ms < 1000;
      const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

      // 1. Work the budget did not count: loops over events outside the window. The reviewer's sizes.
      {
        const docs = `namespace App { entity User; entity Doc; action "Read", "Ping", "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } }; }`;
        const nested = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource)
when temporal { exists (d: String). formerly within 1h (App::Action::"Ping"::request{ input.document: d } && formerly within 1h (App::Action::"Ping"::request{ input.document: d } && formerly within 1s App::Action::"Read"::request{ input.document: d })) };`;
        const request = (ts: number, action: string, doc: string) => line(ts, action, `{ document: "${doc}" }`, `{ document: "${doc}" }`);
        for (const incremental of [true, false]) {
          // `maxWindowBytes` is raised: since G-28 a key of these events is full, by default, at about 27,000 of them (64 MiB of heap).
          const e = new Engine({ schema: docs, policies: nested, incremental, maxWindowBytes: Infinity });
          for (let i = 0; i < 98_000; i++) e.process(request(0, 'Ping', 'old'));
          for (let i = 0; i < 1200; i++) e.process(request(10_000 + 2 * i, 'Ping', 'same'));
          const write = clocked(() => e.process(request(12_400, 'Write', 'x')));
          ok &&= !ALLOWED(write.out) && write.out.decision?.code === 'step-budget' && write.out.recorded && prompt(write.ms);
          out.push(`nested windows over 98,000 old and 1,200 recent events, ${incremental ? 'from the index' : 'rescanning'}: ${verdict(write.out)} in ${seconds(write.ms)}`);
        }
      }

      // 2. Work that was quadratic in the request's own data: comparing sets.
      {
        const sets = `namespace App { entity User; entity Doc; action "Read", "Check" appliesTo { principal: [User], resource: [Doc], context: { input: { a: Set<String>, b: Set<String> } } }; }`;
        const strings = (n: number) => Array.from({ length: n }, (_, i) => `"k${i}"`);
        const withSets = (ts: number, action: string, a: string[], b: string[]) => { const input = `{ a: [${a.join(',')}], b: [${b.join(',')}] }`; return line(ts, action, input, input); };
        for (const [name, cond] of [['==', 'context.input.a == context.input.b'], ['containsAll', 'context.input.a.containsAll(context.input.b)']] as const) {
          const policies = `permit (principal, action, resource);\nforbid (principal, action, resource) when { ${cond} };`;
          // 8,000 is the largest of the reviewer's sizes that is still within the bounds on one event; the answer is the forbid, and it is linear.
          const a = strings(8000);
          const right = clocked(() => new Engine({ schema: sets, policies }).process(withSets(5, 'Read', a, [...a].reverse())));
          const charged = new Engine({ schema: sets, policies, stepBudget: 5000 }).process(withSets(5, 'Read', a, [...a].reverse()));
          // 32,000, the reviewer's largest, is more than one event may hold: refused before any policy is evaluated.
          const big = strings(32_000);
          const refused = clocked(() => new Engine({ schema: sets, policies }).process(withSets(5, 'Read', big, [...big].reverse())));
          ok &&= right.out.decision?.rules[0] === 1 && !ALLOWED(right.out) && prompt(right.ms) && charged.decision?.code === 'step-budget' && !refused.out.recorded && !ALLOWED(refused.out) && prompt(refused.ms);
          out.push(`\`${name}\` on two sets of 8,000: ${verdict(right.out)} in ${seconds(right.ms)} (with stepBudget 5000: ${verdict(charged)}); of 32,000: ${verdict(refused.out)} in ${seconds(refused.ms)} (${refused.out.reason})`);
        }
        // 3. The same comparison once per event in the window, at one step each. 300 events with sets of 3,000, with
        // `maxWindowBytes` raised (at the default the key fills first, which is also a deny).
        const policies = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Check", resource) when temporal { formerly within 1h App::Action::"Read"::request{ input.a: context.input.a } };`;
        const a = strings(3000);
        for (const incremental of [true, false]) {
          const e = new Engine({ schema: sets, policies, incremental, maxWindowBytes: Infinity });
          let recorded = 0;
          for (let i = 0; i < 300; i++) if (e.process(withSets(i, 'Read', [...a.slice(1), `"x${i}"`], [])).recorded) recorded++;
          const check = clocked(() => e.process(withSets(300, 'Check', [...a].reverse(), [])));
          ok &&= recorded === 300 && !ALLOWED(check.out) && check.out.decision?.code === 'step-budget' && prompt(check.ms);
          out.push(`a set of 3,000 against ${recorded} events, ${incremental ? 'from the index' : 'rescanning'}: ${verdict(check.out)} in ${seconds(check.ms)}`);
        }
      }
      return { ok, now: out.join('; ') };
    },
  },
  {
    id: 'G-03',
    observed: "onPolicyError 'skip' dropped a forbid and ALLOWed when the step budget ran out, when an entity had 200,000 parents, and for three provider failures under evaluation 'reached'",
    async replay() {
      const out: string[] = [];
      let ok = true;
      // The budget: the forbid's temporal condition cannot be finished.
      const e = new Engine({ ...guarded, onPolicyError: 'skip', stepBudget: 3 });
      e.process(approved(1, 'a'));
      for (let t = 2; t < 40; t++) e.process(approve(t, 'a', `x${t}`));
      const budget = e.process(pay(50, 'a', 1));
      ok &&= !ALLOWED(budget) && budget.decision?.code === 'step-budget';
      out.push(`budget exhausted: ${verdict(budget)}`);
      // Entity data: more parents than a spread onto the stack could take.
      const s = 'entity Group; entity User in [Group]; entity Doc; action read appliesTo { principal: [User], resource: [Doc] };';
      const p = 'permit (principal, action, resource);\nforbid (principal in Group::"banned", action, resource);';
      const request = (groups: number): Event => ({
        ts: 1, ns: 'Action', action: 'read', kind: 'request', principal: { type: 'User', id: 'm' }, resource: { type: 'Doc', id: 'd' },
        logged: new Map<string, Value>([['callerPrincipal', { k: 'entity', type: 'User', id: 'm' }], ['callerResource', { k: 'entity', type: 'Doc', id: 'd' }], ['requestId', 'r'], ['sessionId', 's']]),
        context: new Map(),
        entities: new Map([['User::"m"', { attrs: new Map(), parents: [...Array.from({ length: groups }, (_, i) => ({ type: 'Group', id: `g${i}` })), { type: 'Group', id: 'banned' }] }]]),
      });
      const skipping = new Engine({ policies: p, schema: s, onPolicyError: 'skip' });
      const many = skipping.process(request(10_000)), huge = skipping.process(request(200_000));
      ok &&= !ALLOWED(many) && many.decision?.rules[0] === 1 && !ALLOWED(huge);
      out.push(`10,000 parents: ${verdict(many)}; 200,000 parents: ${verdict(huge)} (${huge.reason})`);
      // Providers that fail in a way an ordinary error does not.
      const declarations = { availableProviders: { 'Risk::Flag': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'bool' } } } };
      const flagged = 'permit (principal, action, resource);\nforbid (principal, action == Ops::Action::"Pay", resource) when { Risk::Flag(context.input.invoice) };';
      const failures: (() => unknown)[] = [
        () => { throw Object.create(null); },
        () => ({ get then(): never { throw new Error('getter'); } }),
        () => new Proxy({}, { get() { throw new Error('trap'); }, getPrototypeOf() { throw new Error('trap'); } }),
      ];
      let allows = 0;
      for (const implementation of failures) {
        const lazy = new Engine({ policies: flagged, schema, eventSchema: pinned(), onPolicyError: 'skip', providers: { declarations, implementations: { 'Risk::Flag': implementation as () => boolean }, evaluation: 'reached' } });
        if (ALLOWED(lazy.process(pay(1, 'a', 1)))) allows++;
        if (ALLOWED(await lazy.processAsync(pay(2, 'a', 1)))) allows++;
      }
      ok &&= allows === 0;
      out.push(`provider failures under reached/skip: ${allows} of 6 allowed`);
      return { ok, now: out.join('; ') };
    },
  },
  {
    id: 'G-04',
    observed: "a refused history-only event was only `recorded: false`; one event stamped ahead made other principals' facts 'go backwards', and the payment their approval should have forbidden was ALLOWed (the reference's replay denies)",
    replay() {
      const refusals: string[] = [];
      // Across keys: mallory stamps an event a year ahead; alice's approval at the real time is still a fact.
      const e = new Engine({ ...guarded, onRefused: (_event, reason) => { refusals.push(reason); } });
      e.process(pay(365 * 86_400, 'mallory', 1));
      const fact = e.process(approved(11, 'alice'));
      const across = e.process(pay(13, 'alice', 1));
      // On one key: the approval arrives stamped behind the key's clock, and is refused.
      const f = new Engine({ ...guarded, onRefused: (_event, reason) => { refusals.push(reason); } });
      f.process(pay(100, 'alice', 1, 'other'));
      const late = f.process(approved(50, 'alice'));
      const after = f.process(pay(101, 'alice', 1));
      // The fallback the owner asked for: report only, as before and as the reference's live authorizer.
      const g = new Engine({ ...guarded, onHistoryGap: 'report' });
      g.process(pay(100, 'alice', 1, 'other'));
      g.process(approved(50, 'alice'));
      const reported = g.process(pay(101, 'alice', 1));
      const ok = fact.recorded && across.decision?.rules[0] === 1 && !late.recorded && late.gap !== undefined && after.decision?.code === 'history-gap' && refusals.length === 1 && ALLOWED(reported);
      return { ok, now: `another key's clock refuses nothing: approval recorded=${fact.recorded}, payment ${verdict(across)}; on its own key the late approval is refused, onRefused is told ("${refusals.join('", "')}"), a gap opens (at ${late.gap?.at}, clears at ${late.gap?.clearsAt}) and the payment is ${verdict(after)}; with onHistoryGap 'report' it is ${verdict(reported)}, as before` };
    },
  },
  {
    id: 'G-07',
    observed: 'with the default event schema one principal filled historyLimit and every other principal was denied until restart',
    replay() {
      const e = new Engine({ policies: 'permit (principal, action, resource);', schema, eventSchema: pinned(''), historyLimit: 50 });
      let last = e.process(pay(0, 'mallory', 1));
      for (let t = 1; t <= 50; t++) last = e.process(pay(t, 'mallory', 1));
      const alice = e.process(pay(60, 'alice', 1));
      return { ok: !last.recorded && !ALLOWED(last) && ALLOWED(alice), now: `mallory's key is full (${last.reason}): her request is ${verdict(last)}; alice's is ${verdict(alice)}` };
    },
  },
  {
    id: 'G-08 (in memory)',
    observed: 'nothing bounded the size of one event or of one key\'s history in bytes',
    replay() {
      const e = new Engine({ policies: 'permit (principal, action, resource);', schema, eventSchema: pinned() });
      const big = e.process(pay(1, 'a', 1, 'x'.repeat(2 * 1024 * 1024)));
      const deep = pay(2, 'a', 1);
      let v: Value = 'leaf';
      for (let i = 0; i < 200; i++) v = { k: 'set', items: [v] };
      record(deep.context.get('input')).set('invoice', v);
      const nested = e.process(deep);
      return { ok: !big.recorded && !nested.recorded && !ALLOWED(big) && !ALLOWED(nested), now: `a 2 MiB event: ${verdict(big)} (${big.reason}); 200 levels of nesting: ${verdict(nested)} (${nested.reason})` };
    },
  },
  {
    id: 'G-09',
    observed: 'the trace reader read 29 spellings of one trace line differently from the reference (the review says of 58; its probe holds 59): values the reference refuses were accepted, Longs outside i64 among them',
    replay() {
      const { outputs } = recorded();
      const spelled = CASES.filter((c) => c.name.startsWith('trace:'));
      const results = spelled.map((c) => ({ name: c.name, ...compare(c, outputs[c.name]) }));
      const different = results.filter((r) => r.verdict === 'different'), byDesign = results.filter((r) => r.verdict === 'by design');
      return { ok: spelled.length === 59 && different.length === 0, now: `${results.filter((r) => r.verdict === 'same').length} of ${spelled.length} spellings read as the recorded reference output; ${byDesign.length} differ by design (${byDesign.map((r) => r.name).join('; ')}); ${different.length} differ unexpectedly` };
    },
  },
  {
    id: 'G-10',
    observed: '`{ k: "long", v: 5 }` and a numeric entity id passed the conformance check and then compared unequal to everything, so a forbid on them did not fire',
    replay() {
      const e = new Engine({ policies: `permit (principal, action == Ops::Action::"Pay", resource) when { context.input.amount == 5 };\nforbid (principal == Ops::Agent::"5", action, resource);`, schema, eventSchema: pinned() });
      const plain = pay(1, 'a', 5);
      for (const m of [plain.logged, plain.context]) record(m.get('input')).set('amount', { k: 'long', v: 5 } as unknown as Value);
      const a = e.process(plain);
      const numeric = e.process({ ...pay(2, '5', 5), principal: { type: 'Ops::Agent', id: 5 as unknown as string } });
      return { ok: !a.recorded && !numeric.recorded && !ALLOWED(a) && !ALLOWED(numeric), now: `a Long holding a number: ${verdict(a)} (${a.reason}); a numeric entity id: ${verdict(numeric)} (${numeric.reason})` };
    },
  },
  {
    id: 'G-11',
    observed: 'an event whose `ts` is an accessor answered 20 to the check and NaN to the store, which evicted all history: the payment an approval forbids was ALLOWed',
    replay() {
      const store = new MemoryStore();
      const e = new Engine({ ...guarded, store });
      e.process(approved(10, 'a'));
      let reads = 0;
      const tricky = pay(20, 'a', 1);
      Object.defineProperty(tricky, 'ts', { get: () => (reads++ === 0 ? 20 : NaN), enumerable: true });
      const o = e.process(tricky);
      const honest = e.process(pay(20, 'a', 1));
      let threw = '';
      try { e.process(null as unknown as Event); } catch (err) { threw = String(err); }
      return { ok: !o.recorded && reads === 0 && store.size === 2 && honest.decision?.rules[0] === 1 && threw === '', now: `the accessor is refused without being run (${o.reason}); history is intact and the payment is ${verdict(honest)}; process(null) ${threw ? `throws ${threw}` : 'is a refusal, not a TypeError'}` };
    },
  },
  {
    id: 'G-12',
    observed: '2,000 processAsync calls queued on one key without bound, each holding its own copy of the key\'s event list (heap +331 MB)',
    async replay() {
      const declarations = { availableProviders: { 'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } };
      const policies = 'permit (principal, action == Ops::Action::"Pay", resource) when { Risk::Check(context.input.invoice).ok };';
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const e = new Engine({ policies, schema, eventSchema: pinned(''), providers: { declarations, implementations: { 'Risk::Check': () => gate.then(() => ({ ok: true })) } } });
      for (let t = 0; t < 2000; t++) e.process(approved(t, 'a'));
      const calls = Array.from({ length: 2000 }, (_, i) => e.processAsync(pay(2000 + i, 'a', 1)));
      const copies = (e as unknown as { shared: Map<string, { events: Event[]; waiters: number }> }).shared;
      const held = [...copies.values()].map((s) => `${s.waiters} waiting on ${s.events.length} events`);
      release();
      const outcomes = await Promise.all(calls);
      const full = outcomes.filter((o) => o.decision?.code === 'queue-full').length, allowed = outcomes.filter(ALLOWED).length;
      return { ok: full === 1000 && allowed === 1000 && copies.size === 0 && held.length === 1, now: `of 2,000 calls on one key ${allowed} waited and were decided, ${full} were recorded and denied at once (queue-full); the waiting ones shared one copy of the key's history (${held.join(', ')})` };
    },
  },
  {
    id: 'G-13',
    observed: 'a 188-byte policy with 24 nested macro calls took seconds to load; the reference refuses it at once (its expansion budget is 1,000,000 nodes)',
    replay() {
      const s = 'entity U; action a appliesTo { principal: [U], resource: [U], context: { b: Bool } };';
      const nest = (k: number): string => (k === 0 ? 'context.b' : `dbl(${nest(k - 1)})`);
      const policies = (k: number) => `def cedar dbl(?x) { ?x && ?x };\npermit (principal, action, resource) when { ${nest(k)} };`;
      const attempt = (k: number) => {
        const started = performance.now();
        try { new Engine({ policies: policies(k), schema: s }); return { loaded: true, ms: performance.now() - started, why: '' }; } catch (err) { return { loaded: false, ms: performance.now() - started, why: String((err as Error).message) }; }
      };
      const a = attempt(17), b = attempt(18), c = attempt(24);
      return { ok: a.loaded && !b.loaded && !c.loaded && c.ms < 1000, now: `17 levels ${a.loaded ? 'load' : 'are refused'} and 18 ${b.loaded ? 'load' : 'are refused'} (the reference loads 17 and refuses 18); 24 levels are refused in ${c.ms.toFixed(1)} ms (${c.why})` };
    },
  },
  {
    id: 'G-14',
    observed: 'options and a test switch were read through the prototype chain: `Object.prototype.onPolicyError = "skip"` changed verdicts, `skipKeyLock` turned the Postgres key lock off',
    replay() {
      const overflow = `permit (principal, action, resource);\nforbid (principal, action == Ops::Action::"Pay", resource) when { context.input.amount + 9223372036854775807 > 0 };`;
      const proto = Object.prototype as Record<string, unknown>;
      const polluted: Record<string, unknown> = { onPolicyError: 'skip', onHistoryGap: 'report', historyLimit: 0, monotonicTime: false, stepBudget: 1, maxEventBytes: 1 };
      for (const [k, v] of Object.entries(polluted)) proto[k] = v;
      let o, late;
      try {
        const e = new Engine({ policies: overflow, schema, eventSchema: pinned() });
        o = e.process(pay(5, 'a', 1));
        late = e.process(approved(1, 'a'));
      } finally {
        for (const k of Object.keys(polluted)) delete proto[k];
      }
      return { ok: o.recorded && !ALLOWED(o) && late.reason === 'timestamp went backwards' && late.gap !== undefined, now: `with Object.prototype polluted (${Object.keys(polluted).join(', ')}): the erroring forbid is not skipped (${verdict(o)}), time order is still checked and the gap mode is still 'deny'` };
    },
  },
  {
    id: 'G-29',
    observed: '`in` and `like` were undercharged: 20,000 policies with the scope `principal in Group::"g0"` and a principal with 15,000 parents took 35.6 s under the default budget with no budget error (two steps a policy for a walk of 15,000 edges); `like "*a…ab"` (300 a) against 500,000 a took 2.0 s (one step for 256 turns of a loop that takes pattern x input)',
    replay() {
      const schema = 'namespace App { entity Group; entity User in [Group]; entity Doc; action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }';
      const ask = (s: string): Event => parseTraceLine(`@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { s: "${s}" }) App::Action::"Read"::request(input: { s: "${s}" }, callerPrincipal: App::User::"m", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")`);
      const walked = new Engine({ schema, policies: Array.from({ length: 20_000 }, (_, i) => `permit (principal in App::Group::"g0", action, resource) when { context.input.s == "p${i}" };`).join('\n') });
      const ev = ask('x');
      ev.entities.set('App::User::"m"', { attrs: new Map(), parents: Array.from({ length: 15_000 }, (_, i) => ({ type: 'App::Group', id: `g${i}` })) });
      const inScope = clocked(() => walked.process(ev));
      const searched = new Engine({ schema, policies: `permit (principal, action, resource);\nforbid (principal, action, resource) when { context.input.s like "*${'a'.repeat(300)}b" };` });
      const like = clocked(() => searched.process(ask('a'.repeat(500_000))));
      // And a search that does read the whole input, 200 times over: out of steps, in proportion.
      const many = new Engine({ schema, policies: `permit (principal, action, resource);\n${Array.from({ length: 200 }, (_, i) => `forbid (principal, action, resource) when { context.input.s like "*${'a'.repeat(300)}b*" && context.input.s == "p${i}" };`).join('\n')}` });
      const spent = clocked(() => many.process(ask('a'.repeat(500_000))));
      const ok = inScope.ms < 2000 && !ALLOWED(inScope.out) && inScope.out.decision!.code === undefined && like.ms < 1000 && ALLOWED(like.out) && spent.ms < 2000 && spent.out.decision!.code === 'step-budget';
      return { ok, now: `the 20,000 scopes are decided in ${inScope.ms.toFixed(0)} ms (${verdict(inScope.out)}: what is above the principal is worked out once, a step an edge, and each scope is a lookup); the pattern is matched in ${like.ms.toFixed(0)} ms (${verdict(like.out)}: the matcher is linear); 200 searches of the 500,000 characters run out of steps after ${spent.ms.toFixed(0)} ms (${verdict(spent.out)})` };
    },
  },
  {
    id: 'G-30',
    observed: 'the engine read its own objects through the prototype chain: with `Object.prototype.target = { type: "X", id: "y" }` a request two forbids deny was ALLOWed (an unconstrained scope had no own `target`); `indexAt` and `sum` did the same to the incremental evaluator (1,010 names tried over one trace: those three)',
    replay() {
      const app = `namespace App { entity User; entity Doc;
 action "Read", "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { document?: String } } }; }`;
      const policies = `permit (principal == App::User::"alice", action, resource == App::Doc::"d1");
forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };
forbid (principal, action == App::Action::"Write", resource) when { context.input has document };`;
      const l = (ts: number, action: string, input = '{ }') => parseTraceLine(`@${ts} scope(principal: App::User::"alice", resource: App::Doc::"d1") request_context(input: ${input}) App::Action::"${action}"::request(input: ${input}, callerPrincipal: App::User::"alice", callerResource: App::Doc::"d1", requestId: "r", sessionId: "s")`);
      const proto = Object.prototype as Record<string, unknown>;
      const tries: [string, unknown][] = [['target', { type: 'X', id: 'y' }], ['is', 'Nope'], ['indexAt', 0], ['indexAt', 7], ['sum', true], ['sum', ['input', 'document']], ['fast', true], ['drive', 0], ['gap', undefined], ['decision', { allowed: true, rules: [], errors: [] }], ['refused', { reason: 'x' }], ['unless', true], ['tags', new Map()], ['cum', []]];
      const wrong: string[] = [];
      for (const [name, value] of tries) {
        for (const incremental of [true, false]) {
          // Once with the engine built first (a running service), once built with the name already there.
          for (const builtUnder of [false, true]) {
            let engine = builtUnder ? undefined : new Engine({ schema: app, policies, incremental });
            proto[name] = value;
            let o;
            try {
              engine ??= new Engine({ schema: app, policies, incremental });
              engine.process(l(1, 'Read'));
              o = engine.process(l(2, 'Write', '{ document: "x" }'));
            } finally { delete proto[name]; }
            const d = Object.hasOwn(o, 'decision') ? o.decision : undefined;
            if (!d || d.allowed || d.rules.join() !== '1,2' || d.errors.length) wrong.push(`${name} (incremental ${incremental}, built ${builtUnder ? 'under' : 'before'}): ${verdict(o)}`);
          }
        }
      }
      return { ok: wrong.length === 0, now: wrong.length ? `still steered by ${wrong.join('; ')}` : `with each of ${tries.length} names and values on Object.prototype (${[...new Set(tries.map(([n]) => n))].join(', ')}), engines built before and under it, by the index and by rescanning: DENY [rules: 1, 2] every time. test/own-reads.test.ts checks every property read in src/ with the type checker, and test/pollution.test.ts sets every name the source mentions` };
    },
  },
  {
    id: 'G-33',
    observed: 'with `monotonicTime: false` and a pinned event schema, `previous` and the general `since` ALLOW where the reference\'s `replay` DENIES, on a key whose own timestamps go backwards (Read @36, Pay @41, Write @40): the reference reads by time window, this engine by position',
    replay() {
      const want = recorded().outputs;
      const unordered = CASES.filter((c) => c.name.startsWith('unordered: '));
      const tally = { same: 0, 'by design': 0, different: 0 };
      for (const c of unordered) tally[compare(c, want[c.name]).verdict]++;
      // The reviewer's first trace under the defaults: the event stamped behind its key's last is refused, a deny.
      const v1 = unordered.find((c) => c.name === 'unordered: previous, principal pin: Read @36, Pay @41, Write @40')!;
      const engine = new Engine({ policies: v1.policies, schema: v1.schema });
      const outcomes = v1.trace.map((line) => engine.process(parseTraceLine(line)));
      const refused = outcomes[2]!.recorded === false && !ALLOWED(outcomes[2]!) && outcomes[2]!.reason === 'timestamp went backwards';
      return {
        ok: tally.different === 0 && tally['by design'] === 40 && unordered.length === 180 && refused, byDesign: true,
        now: `not changed, and recorded: ${unordered.length} cases from the reference CLI (previous, since and formerly; six pin layouts; ten orders of one key's and other keys' events), decided by the index and by rescanning alike. ${tally.same} match the reference; ${tally['by design']} differ, each \`previous\` or \`since\` under a pin on every kind with the key's own timestamps going backwards, and in each the reference denies the last Write and this engine allows it. The reference's own documents put such a trace outside its contract, and its two modes disagree on it (its partitioned mode and its specification read by position, as here); under the defaults the backwards event is refused (${verdict(outcomes[2]!)}, "${outcomes[2]!.reason}"). README, "Deliberate differences"`,
      };
    },
  },
  {
    id: 'G-39',
    observed: 'the default budget of 500,000 steps denied ordinary role-based policy sets (5,000 `principal in` policies and a principal in 100 groups: DENY, step-budget) with an error that said "temporal evaluation budget exceeded" for a decision with no temporal condition; the core read `DOGWOOD_ASSERT_INCREMENTAL` from the environment; `maxReplayAgeSeconds: Infinity` was accepted; the replay hash did not cover providers',
    replay() {
      const schema = 'namespace App { entity Group; entity User in [Group]; entity Doc; action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }';
      const out: string[] = [];
      let ok = true;
      for (const [nPolicies, nGroups] of [[5000, 100], [10_000, 50], [20_000, 25], [2000, 250], [10_000, 1000]] as const) {
        const policies = Array.from({ length: nPolicies }, (_, i) => `permit (principal in App::Group::"role${i}", action, resource);`).join('\n');
        const ev = parseTraceLine('@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { s: "x" }) App::Action::"Read"::request(input: { s: "x" }, callerPrincipal: App::User::"m", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")');
        ev.entities.set('App::User::"m"', { attrs: new Map(), parents: [...Array.from({ length: nGroups - 1 }, (_, i) => ({ type: 'App::Group', id: `team${i}` })), { type: 'App::Group', id: `role${nPolicies - 1}` }] });
        const engine = new Engine({ schema, policies });
        const { out: o, ms } = clocked(() => engine.process(ev));
        ok &&= ALLOWED(o) && ms < 1000;
        out.push(`${nPolicies} policies x ${nGroups} groups ${verdict(o)} in ${ms.toFixed(0)} ms`);
      }
      const spent = new Engine({ schema, policies: 'permit (principal in App::Group::"a", action, resource);\npermit (principal in App::Group::"b", action, resource);', stepBudget: 1 }).process(parseTraceLine('@5 scope(principal: App::User::"m", resource: App::Doc::"d") request_context(input: { s: "x" }) App::Action::"Read"::request(input: { s: "x" }, callerPrincipal: App::User::"m", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")'));
      const message = spent.decision!.errors[0] ?? '';
      ok &&= spent.decision!.code === 'step-budget' && /: evaluation step budget exceeded$/.test(message) && !/temporal/.test(message);
      // The engine reads no environment: the variable set, every decision is still reached once.
      const had = process.env['DOGWOOD_ASSERT_INCREMENTAL'];
      process.env['DOGWOOD_ASSERT_INCREMENTAL'] = '1';
      let readsEnvironment: boolean;
      try { readsEnvironment = assertsIncremental() !== asserting; } finally { if (had === undefined) delete process.env['DOGWOOD_ASSERT_INCREMENTAL']; else process.env['DOGWOOD_ASSERT_INCREMENTAL'] = had; }
      ok &&= !readsEnvironment;
      return { ok, now: `${out.join('; ')} (what is above the principal is worked out once: a step a policy, a step a lookup, a step an edge). The error is "${message}", code ${spent.decision!.code}. Assert mode is a module a test loads first (test/assert-incremental.ts), and the engine reads no environment variable. The replay options are replayed under "G-39 (Postgres)"` };
    },
  },
];

// ---------------------------------------------------------------- the second pass of the review (G-26 to G-34)

/** `node <flags> test/heap-accounting.ts <args>`: the lines of JSON it prints. */
function heapAccounting(flags: string[], args: string[]): Promise<Record<string, unknown>[]> {
  return new Promise((done, failed) => {
    const env = { ...process.env };
    delete env['DOGWOOD_ASSERT_INCREMENTAL'];
    execFile(process.execPath, [...flags, join(import.meta.dirname, '../heap-accounting.ts'), ...args], { maxBuffer: 1 << 26, env }, (err, stdout, stderr) => {
      if (err) failed(new Error(`${err.message}\n${stderr.slice(-600)}`));
      else done(stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>));
    });
  });
}

const secondPass: Finding[] = [
  {
    id: 'G-26',
    observed: 'the trace reader was quadratic in a run of white space: one valid event whose document name holds 10,000 spaces took 1.45 s to read and 20,000 took 5.45 s (the reference: 0.01 s)',
    replay() {
      const line = (n: number) => {
        const doc = `a${' '.repeat(n)}b`;
        return `@5 scope(principal: Ops::Agent::"m", resource: Ops::Invoice::"d") request_context(input: { invoice: "${doc}", amount: 1 }) Ops::Action::"Pay"::request(input: { invoice: "${doc}", amount: 1 }, callerPrincipal: Ops::Agent::"m", callerResource: Ops::Invoice::"d", requestId: "r", sessionId: "s")`;
      };
      parseTraceLine(line(1000));
      const out: string[] = [];
      let ok = true;
      for (const n of [10_000, 20_000, 1_000_000]) {
        const text = line(n);
        const { out: ev, ms } = clocked(() => parseTraceLine(text));
        ok &&= ms < 500 && (record(ev.logged.get('input')).get('invoice') as string).length === n + 2;
        out.push(`${n.toLocaleString('en-US')} spaces: ${ms.toFixed(1)} ms`);
      }
      let refused = '';
      try { parseTraceLine(`@5 ${' '.repeat(16 * 1024 * 1024)}`); } catch (e) { refused = (e as Error).message; }
      ok &&= /longer than the limit of 16777216 characters/.test(refused);
      return { ok, now: `${out.join('; ')}; a line over 16 Mi characters is refused before it is read (${refused})` };
    },
  },
  {
    id: 'G-28',
    observed: 'the in-memory limits counted 2 to 14.8 times less than the heap held, so a store within its default limits ran a 1 GiB heap out of memory (FATAL ERROR ... heap out of memory) and lost all history',
    async replay() {
      const [events, keys, small] = await Promise.all([
        heapAccounting(['--expose-gc'], ['events']),
        heapAccounting(['--expose-gc', '--max-old-space-size=1024'], ['fill', 'keys']),
        heapAccounting(['--expose-gc', '--max-old-space-size=1024'], ['fill', 'small']),
      ]);
      const ratios = events.map((r) => r['ratio'] as number);
      const least = Math.min(...ratios), most = Math.max(...ratios);
      const fills = [...keys, ...small];
      const ok = events.length >= 81 && least >= 1 / 1.05 && fills.length === 2 && fills.every((r) => (r['heapUsed'] as number) <= 600 * 1024 * 1024);
      return { ok, now: `over ${events.length} measurements of ${events.length / 3} shapes of event, what is counted is ${least.toFixed(3)} to ${most.toFixed(3)} times what the heap holds (never less); a default store filled until it refuses, under --max-old-space-size=1024, ends at ${fills.map((r) => `${((r['heapUsed'] as number) / 1e6).toFixed(0)} MB of heap (${r['shape'] as string}: ${r['recorded'] as number} events on ${r['keys'] as number} keys)`).join(' and ')}, and does not abort` };
    },
  },
  {
    id: 'G-32',
    observed: 'gap state was outside every limit (300,000 refused responses left 300,000 gaps, +129 MB, and prune removed none); a gap for a response stamped behind an idle key\'s clock was over before the lost fact left the window, and the Write was ALLOWed; with no pins a malformed history event opened no gap',
    replay() {
      // 1. Refused responses, one per principal, into a store with room for a few hundred keys.
      const store = new MemoryStore({ maxBytes: 256 * 1024 });
      const e = new Engine({ ...guarded, store });
      let wide = 0;
      for (let i = 0; i < 20_000; i++) if (e.process(malformed(10, `p${i}`)).gap?.storeWide === true) wide++;
      const held = store.keysHeld, bytes = store.byteSize, storeWide = e.gap(STORE_WIDE);
      // The store is full, so a request on a new key is refused and denied for that alone.
      const covered = e.process(pay(11, 'someone-new', 1));
      // These keys never recorded an event, so nothing vouches for the lost events' own times: the first prune dates the gaps, one a horizon later clears them.
      e.prune(10);
      const pruned = e.prune(10 + 7201, { dropEmptyKeys: true });
      const bounded = bytes <= 256 * 1024 && held < 1000 && wide === 20_000 - held && storeWide?.count === wide && !ALLOWED(covered) && pruned.keys === held && store.byteSize === 0 && e.gaps().length === 0;
      // 2. The reviewer's case 5: the key was last written at 100; the response arrives at 4100, stamped 0.
      const idle = new Engine({ ...guarded, eventSchema: pinned('1h') });
      idle.process(approve(100, 'a'));
      const lost = idle.process(approved(0, 'a', 'inv9'));
      const write = idle.process(pay(4101, 'a', 1, 'inv9'));
      const dated = lost.gap !== undefined && lost.gap.at === undefined && write.decision?.code === 'history-gap' && idle.gap(keyOf('a'))?.clearsAt === 4101 + 3601;
      // 3. No pins: all history is one key, and a malformed or unreadable history event opens its gap.
      const shapes: unknown[] = [malformed(5, 'a'), { ...approved(5, 'a'), action: 'Nope' }, { ...approved(5, 'a'), kind: 'mystery' }, 'not an event', Object.defineProperty({ ...approved(5, 'a') }, 'ts', { get: () => 5, enumerable: true })];
      const opened = shapes.map((shape) => {
        const one = new Engine({ ...guarded, eventSchema: unpinned() });
        const o = one.process(shape as Event);
        return o.gap?.key === '[]' && one.process(pay(6, 'b', 1)).decision?.code === 'history-gap';
      });
      return { ok: bounded && dated && opened.every(Boolean), now: `20,000 refused responses into a store of 256 KiB: ${held} keys hold a gap each in ${bytes} bytes, the other ${wide} are the one store-wide gap (count ${storeWide?.count}; a request on a new key: ${verdict(covered)}), and prune, called again a horizon after it first saw them, removes all ${pruned.keys} keys and every gap; `
        + `the late response opens a gap with no date, the Write at 4101 is ${verdict(write)} and dates it (clears at ${idle.gap(keyOf('a'))?.clearsAt}); with no pins ${opened.filter(Boolean).length} of ${shapes.length} malformed or unreadable history events open the gap on [] and the next request is denied` };
    },
  },
  {
    id: 'G-32 (a store without openGap)',
    observed: 'over a caller\'s store that has `record` and no gap methods, a response refused for its timestamp was reported with `gapError` and the Write after it was `recorded=true ALLOW`, under the default `onHistoryGap: \'deny\'`',
    async replay() {
      const bare = () => { const inner = new MemoryStore(); return { record: (r: Parameters<MemoryStore['record']>[0]) => inner.record(r) }; };
      const e = new Engine({ ...guarded, store: bare() });
      e.process(pay(10, 'a', 1));
      const lost = e.process(approved(9, 'a'));
      const sync = e.process(pay(11, 'a', 1));
      const later = await e.processAsync(pay(12, 'a', 1));
      const other = e.process(pay(12, 'b', 1));
      const held = e.gap(keyOf('a'));
      const cleared = e.process(pay(11 + 7200 + 1, 'a', 1));
      const report = new Engine({ ...guarded, store: bare(), onHistoryGap: 'report' });
      report.process(pay(10, 'a', 1));
      report.process(approved(9, 'a'));
      const reported = report.process(pay(11, 'a', 1));
      const ok = !lost.recorded && lost.gapError?.held === true && sync.recorded && sync.decision?.code === 'history-gap' && later.decision?.code === 'history-gap'
        && ALLOWED(other) && held?.at === 11 && held.clearsAt === 7212 && ALLOWED(cleared) && e.gaps().length === 0 && ALLOWED(reported) && report.gaps().length === 0;
      return { ok, now: `the response is refused (${lost.reason}) with gapError.held=${lost.gapError?.held}: the engine keeps the gap itself; the Write after it is ${verdict(sync)} by process and ${verdict(later)} by processAsync, another key is ${verdict(other)}; the gap is dated by the next event on the key (at ${held?.at}, clears at ${held?.clearsAt}) and the Write at ${11 + 7200 + 1} is ${verdict(cleared)}; under onHistoryGap 'report' the Write is ${verdict(reported)}, as before` };
    },
  },
  {
    id: 'G-34',
    observed: 'MemoryStore.events(key) returned the stored objects: after changing one, `incremental: true` answered ALLOW [0] and `incremental: false` DENY [1]',
    replay() {
      const out: string[] = [];
      let ok = true;
      for (const incremental of [true, false]) {
        const store = new MemoryStore();
        const e = new Engine({ ...guarded, store, incremental });
        e.process(approved(0, 'a', 'public'));
        const stored = store.events(keyOf('a'))[0]!;
        record(stored.logged.get('input')).set('invoice', 'secret');
        const again = record(store.events(keyOf('a'))[0]!.logged.get('input')).get('invoice');
        const o = e.process(pay(1, 'a', 1, 'secret'));
        const plan = e.plan();
        plan.conditions.length = 0;
        ok &&= again === 'public' && ALLOWED(o) && e.plan().conditions.length === 1;
        out.push(`incremental: ${incremental}: ${verdict(o)}`);
      }
      return { ok, now: `the store hands out copies, so the stored response still says "public" and both evaluators agree (${out.join('; ')}); plan() is a copy too` };
    },
  },
  {
    id: 'G-40',
    observed: 'the gaps an engine holds itself were bounded at 8 Mi characters of key text as well as 10,000 keys, so one refused event with a principal id of 1,400,000 non-Latin characters used up the room and became a store-wide gap: every key denied',
    replay() {
      const inner = new MemoryStore();
      const out: string[] = [];
      let ok = true;
      for (const [what, store] of [['the default store', undefined], ['a store without openGap', { record: (q: Parameters<MemoryStore['record']>[0]) => inner.record(q) }]] as const) {
        const e = new Engine({ ...base, policies: threshold(10), ...(store ? { store } : {}) });
        const giant = e.process(approved(5, '\u4e2d'.repeat(1_400_000)));
        const bob = e.process(pay(6, 'bob', 1));
        const own = e.process(pay(6, 'x'.repeat(MAX_KEY_LENGTH), 1));
        ok &&= !giant.recorded && !giant.storeWideGap && e.gaps().length === 0 && ALLOWED(bob) && !own.recorded && !ALLOWED(own);
        out.push(`${what}: the event is refused (${giant.reason}), ${e.gaps().length} gaps are open, bob is ${verdict(bob)}`);
      }
      return { ok, now: `${out.join('; ')}. A request on a key that long is refused by the same rule, so nothing lost there can be missed` };
    },
  },
  {
    id: 'G-42',
    observed: 'a default store filled with keys that hold only a gap refused everything, `acknowledgeGap("*")` did not help, and the way back was one call a key or a restart; a lost event stamped 2^52 denied its key for good; nothing in the outcome said that more than one key was affected',
    replay() {
      const store = new MemoryStore({ maxBytes: 100_000 });
      const e = new Engine({ ...base, policies: threshold(100), eventSchema: pinned(''), store });
      e.process(pay(5, 'bob', 1));
      let n = 0;
      let last = e.process(malformed(5, 'm0'));
      while (!last.storeWideGap && n < 10_000) last = e.process(malformed(5, `m${++n}`));
      const full = e.process(pay(6, 'new', 1));
      const counted = e.prune(6);
      const cleared = e.acknowledgeGaps();
      const after = [e.process(pay(7, 'bob', 1)), e.process(pay(7, 'new', 1))];
      const dated = new Engine({ ...base, policies: threshold(100), eventSchema: pinned('1h') });
      dated.process(pay(100, 'a', 1));
      dated.process({ ...malformed(5, 'a'), ts: 2 ** 52 });
      const soon = dated.process(pay(101, 'a', 1)), later = dated.process(pay(100 + 2 * 3600 + 2, 'a', 1));
      const ok = last.storeWideGap === true && full.storeFull === true && !ALLOWED(full) && cleared === counted.gaps && (counted.gapOnlyKeys ?? 0) > 0 && after.every(ALLOWED) && e.gaps().length === 0
        && soon.decision?.code === 'history-gap' && ALLOWED(later);
      return { ok, now: `a store full of gaps still denies, and says so: storeWideGap=${last.storeWideGap} on the event that opened it, storeFull=${full.storeFull} on a request; prune counts ${counted.gaps} gaps and ${counted.gapOnlyKeys} keys with nothing else; `
        + `one acknowledgeGaps() clears ${cleared}, and a known and a new principal are then ${after.map(verdict).join(' and ')}. A lost event stamped 2^52 denies its key (${verdict(soon)}) until two horizons later (${verdict(later)})` };
    },
  },
  {
    id: 'G-43',
    observed: 'an array\'s `length` was read more than once and never checked to be a length, so a proxy could put a value of the caller\'s own in the stored event',
    replay() {
      const live = { valueOf: () => 0, mine: true };
      const got = [null, live, 'x', -1, 1.5].map((length) => {
        const ev = pay(1, 'a', 1);
        ev.context.set('tags', { k: 'set', items: new Proxy([], { get: (t, k, q) => (k === 'length' ? length : Reflect.get(t, k, q)) }) } as Value);
        return new Engine(base).process(ev);
      });
      return { ok: got.every((o) => !o.recorded && !ALLOWED(o)), now: `${got.filter((o) => !o.recorded).length} of ${got.length} such events are refused (${got[0]!.reason})` };
    },
  },
  {
    id: 'G-44',
    observed: 'events that decisions in `processAsync` wait on were in no limit once the store had let them expire: memory grew by a window a round while `byteSize` stayed level',
    async replay() {
      let release!: () => void;
      const gate = new Promise<void>((res) => { release = res; });
      const declarations = { availableProviders: { 'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } };
      const e = new Engine({
        policies: 'permit (principal, action == Ops::Action::"Pay", resource) when { Risk::Check(context.input.invoice).ok };', schema, eventSchema: pinned('1m'), maxPendingBytes: 2_500_000,
        providers: { declarations, implementations: { 'Risk::Check': () => gate.then(() => ({ ok: true })) } },
      });
      const waiting = [];
      for (let round = 0; round < 6; round++) {
        for (let i = 0; i < 5; i++) e.process(approved(round * 1000, 'a', 'x'.repeat(100_000)));
        waiting.push(e.processAsync(pay(round * 1000, 'a', 1)));
      }
      release();
      const done = await Promise.all(waiting);
      const allowed = done.filter(ALLOWED).length, full = done.filter((o) => o.recorded && o.decision?.code === 'queue-full').length;
      return { ok: allowed >= 1 && full >= 1 && allowed + full === done.length, now: `with maxPendingBytes 2,500,000, of 6 decisions each waiting on about a million bytes that then expire, ${allowed} wait and are decided and ${full} are recorded and denied at once (queue-full)` };
    },
  },
  {
    id: 'G-46',
    observed: 'a response without `ns`, whose resource was not a readable uid, or whose resource id was 16,777,217 characters long was refused with no gap although its kind and principal were readable, and the Write that a forbid should have stopped was ALLOWed',
    async replay() {
      const wrong: string[] = [];
      for (const how of ['process', 'processAsync'] as const) {
        for (const { name, make } of ATTRIBUTED) {
          const e = new Engine(guarded);
          const o = await e[how](make(approved(5, 'a')) as Event);
          const write = e.process(pay(6, 'a', 1));
          if (o.recorded || o.gap?.key !== keyOf('a') || write.decision?.code !== 'history-gap') wrong.push(`${name} (${how}): ${verdict(write)}`);
        }
        for (const { name, make } of UNATTRIBUTED) {
          const e = new Engine(guarded);
          const o = await e[how](make(approved(5, 'a')) as Event);
          if (o.recorded || e.gaps().length > 0) wrong.push(`${name} (${how}): a gap on ${e.gaps()[0]?.key}`);
        }
      }
      return { ok: wrong.length === 0, now: wrong.length ? `still wrong: ${wrong.join('; ')}` : `each of ${ATTRIBUTED.length} ways an event is refused with its principal readable leaves the gap, and the Pay after it is denied; each of ${UNATTRIBUTED.length} that do not say whose history it was leaves none` };
    },
  },
  {
    id: 'G-47',
    observed: '100 gaps held 380 MiB of heap while the store counted 107 KiB: a gap\'s shortened cause was a slice of the whole refused text',
    async replay() {
      const url = (file: string) => JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src', file)).href);
      const script = `
        const { MemoryStore } = await import(${url('index.ts')}), { HeldGaps } = await import(${url('held-gaps.ts')});
        const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
        const out = [];
        for (const gaps of [new MemoryStore(), new HeldGaps()]) {
          const open = (gaps.openGap ?? gaps.open).bind(gaps), before = heap();
          for (let i = 0; i < 100; i++) open('["k' + i + '"]', 'because of ' + String.fromCharCode(97 + i % 26).repeat(4_000_000) + i, 1, { historyLimit: 10, monotonicTime: true });
          out.push((heap() - before) / 2 ** 20);
        }
        console.log(JSON.stringify(out));`;
      const grown = await new Promise<number[]>((done, fail) => {
        execFile(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], (err, stdout) => { if (err) fail(err); else done(JSON.parse(stdout) as number[]); });
      });
      const quoted = new Engine(guarded).process({ ...approved(5, 'a'), kind: 'k'.repeat(1_000_000) }).reason!;
      // The last text handed in may still be there (4 MB), and no other.
      return { ok: grown.every((n) => n < 10) && quoted.length < 200, now: `100 gaps whose reasons were 4,000,000 characters each hold ${grown.map((n) => n.toFixed(1)).join(' and ')} MiB (the store's, the engine's own); a kind of a million characters is quoted in ${quoted.length}` };
    },
  },
];
const keyOf = (who: string) => `[{"entity":["Ops::Agent","${who}"]}]`;

// ---------------------------------------------------------------- the third pass
memory.push({
  id: 'G-41',
  observed: 'reading an entity cost time in proportion to the length of its id, and one to three steps: with a principal id of 300,000 characters, 20,000 policies `principal.level == <i>` took 22.8 s to an ALLOW, and 100,000 took 112.7 s before the step budget ended them; `has` and `in` the same; and (a lead, not run) a provider call read its arguments through each time evaluation reached it',
  replay() {
    const schema = 'namespace App { entity Group; entity User in [Group] { level: Long }; entity Doc; action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }';
    // The default event schema without its pin: a pinned field is part of the partition key, whose length has a bound of its own.
    const eventSchema = 'decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }';
    const ask = (who: string, s: string): Event => {
      const ev = parseTraceLine(`@5 scope(principal: App::User::"${who}", resource: App::Doc::"d") request_context(input: { s: "${s}" }) App::Action::"Read"::request(input: { s: "${s}" }, callerPrincipal: App::User::"${who}", callerResource: App::Doc::"d", requestId: "r")`);
      ev.entities.set(`App::User::${JSON.stringify(who)}`, { attrs: new Map([['level', long(1n)]]), parents: [] });
      return ev;
    };
    const id = 'u'.repeat(300_000), out: string[] = [];
    let ok = true;
    const show = (what: string, n: number, condition: (i: number) => string, ev: Event, options: Partial<Options> = {}): void => {
      const engine = new Engine({ schema, eventSchema, policies: `permit (principal, action, resource);\n${Array.from({ length: n }, (_, i) => `forbid (principal, action, resource) when { ${condition(i)} };`).join('\n')}`, ...options });
      const { out: o, ms } = clocked(() => engine.process(ev));
      ok &&= o.recorded && ms < 2000 && (ALLOWED(o) || o.decision?.code === 'step-budget');
      out.push(`${what} x ${n}: ${verdict(o)} in ${ms.toFixed(0)} ms`);
    };
    for (const n of [200, 20_000, 100_000]) show('`principal.level`', n, (i) => `principal.level == ${i + 2}`, ask(id, 'x'));
    for (const n of [200, 20_000]) show('`principal has`', n, () => '!(principal has level)', ask(id, 'x'));
    for (const n of [200, 20_000]) show('`principal in`', n, (i) => `principal in App::Group::"g${i}"`, ask(id, 'x'));
    let calls = 0;
    const providers = { declarations: { availableProviders: { 'Risk::Ok': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'bool' } } } }, implementations: { 'Risk::Ok': { evaluate: () => { calls++; return true; } } } } as unknown as NonNullable<Options['providers']>;
    show('a provider asked about a string of 1,000,000 characters', 5000, () => 'Risk::Ok(context.input.s) == false', ask('m', 's'.repeat(1_000_000)), { providers });
    ok &&= calls === 1;
    return { ok, now: `${out.join('; ')} (an entity's uid is built once a decision for each object that names it, and charged for by its length; an argument is read through once a decision, and the provider was called ${calls} time). Every other way to read a long value: test/long-values.test.ts` };
  },
});

const dist = join(import.meta.dirname, '../../dist');
const build: Finding = {
  id: 'G-15',
  needs: 'build',
  observed: 'the test-only switches (`UNVALIDATED`, `unsafeSetTestHooks`) shipped in dist/ and worked when imported by file path',
  async replay() {
    const load = async (file: string) => await import(pathToFileURL(join(dist, file)).href) as Record<string, unknown>;
    const unvalidated = await load('internal/unvalidated.js'), hooks = await load('internal/test-hooks.js'), main = await load('index.js'), store = await load('postgres-store.js');
    const exported = [...Object.keys(unvalidated), ...Object.keys(hooks)].sort();
    const BuiltEngine = main['Engine'] as typeof Engine;
    // A policy set the validator rejects (an undeclared action), with everything a caller could pass to ask for no validation.
    const bad = 'permit (principal, action == Action::"nope", resource);';
    let loaded = 0;
    for (const extra of [{}, { validate: false }, { unvalidated: true }, { UNVALIDATED: true }, ...Object.values(unvalidated).map((v) => ({ validate: v, unvalidated: v }))]) {
      try { new BuiltEngine({ policies: bad, schema: 'entity U; action a appliesTo { principal: [U], resource: [U] };', ...extra } as Options); loaded++; } catch { /* refused, as it should be */ }
    }
    const setter = 'unsafeSetTestHooks' in hooks || 'unsafeSetTestHooks' in store || 'UNVALIDATED' in unvalidated;
    return { ok: !setter && loaded === 0 && exported.join() === 'testHooks,validationIsOff', now: `dist/internal exports only ${exported.join(' and ')} (inert stubs: no hook setter, no key that turns validation off); ${loaded} invalid policy sets loaded through the built engine` };
  },
};

async function postgres(): Promise<Finding[]> {
  const { attach, cleanup, fresh, newPool, sleep, wrapPool } = await import('../postgres/helpers.ts');
  const { encodeEvent } = await import('../../src/postgres.ts');
  const admin = newPool(2);
  const rows = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows as Record<string, string | null>[];
  const count = async (table: string) => Number((await rows(`SELECT count(*)::text AS n FROM public."${table}"`))[0]!['n']);
  const keyOf = (who: string) => `[{"entity":["Ops::Agent","${who}"]}]`;

// ---------------------------------------------------------------- the third pass
memory.push({
  id: 'G-41',
  observed: 'reading an entity cost time in proportion to the length of its id, and one to three steps: with a principal id of 300,000 characters, 20,000 policies `principal.level == <i>` took 22.8 s to an ALLOW, and 100,000 took 112.7 s before the step budget ended them; `has` and `in` the same; and (a lead, not run) a provider call read its arguments through each time evaluation reached it',
  replay() {
    const schema = 'namespace App { entity Group; entity User in [Group] { level: Long }; entity Doc; action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { s: String } } }; }';
    // The default event schema without its pin: a pinned field is part of the partition key, whose length has a bound of its own.
    const eventSchema = 'decision event <A>::request { ...inputs(A), callerPrincipal: principalType(A), callerResource: resourceType(A), requestId: String }';
    const ask = (who: string, s: string): Event => {
      const ev = parseTraceLine(`@5 scope(principal: App::User::"${who}", resource: App::Doc::"d") request_context(input: { s: "${s}" }) App::Action::"Read"::request(input: { s: "${s}" }, callerPrincipal: App::User::"${who}", callerResource: App::Doc::"d", requestId: "r")`);
      ev.entities.set(`App::User::${JSON.stringify(who)}`, { attrs: new Map([['level', long(1n)]]), parents: [] });
      return ev;
    };
    const id = 'u'.repeat(300_000), out: string[] = [];
    let ok = true;
    const show = (what: string, n: number, condition: (i: number) => string, ev: Event, options: Partial<Options> = {}): void => {
      const engine = new Engine({ schema, eventSchema, policies: `permit (principal, action, resource);\n${Array.from({ length: n }, (_, i) => `forbid (principal, action, resource) when { ${condition(i)} };`).join('\n')}`, ...options });
      const { out: o, ms } = clocked(() => engine.process(ev));
      ok &&= o.recorded && ms < 2000 && (ALLOWED(o) || o.decision?.code === 'step-budget');
      out.push(`${what} x ${n}: ${verdict(o)} in ${ms.toFixed(0)} ms`);
    };
    for (const n of [200, 20_000, 100_000]) show('`principal.level`', n, (i) => `principal.level == ${i + 2}`, ask(id, 'x'));
    for (const n of [200, 20_000]) show('`principal has`', n, () => '!(principal has level)', ask(id, 'x'));
    for (const n of [200, 20_000]) show('`principal in`', n, (i) => `principal in App::Group::"g${i}"`, ask(id, 'x'));
    let calls = 0;
    const providers = { declarations: { availableProviders: { 'Risk::Ok': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'bool' } } } }, implementations: { 'Risk::Ok': { evaluate: () => { calls++; return true; } } } } as unknown as NonNullable<Options['providers']>;
    show('a provider asked about a string of 1,000,000 characters', 5000, () => 'Risk::Ok(context.input.s) == false', ask('m', 's'.repeat(1_000_000)), { providers });
    ok &&= calls === 1;
    return { ok, now: `${out.join('; ')} (an entity's uid is built once a decision for each object that names it, and charged for by its length; an argument is read through once a decision, and the provider was called ${calls} time). Every other way to read a long value: test/long-values.test.ts` };
  },
});
  const options = { ...base, policies: threshold(100) };
  return [
    {
      id: 'G-02',
      observed: "PostgresEngine.process admitted a's request, then stored and decided whatever the object held when its turn came: a's request was ALLOWed as b's and filed under a's key",
      async replay() {
        // The reviewer's policy: only b may pay.
        const { engine, prefix } = await fresh({ ...base, policies: 'permit (principal == Ops::Agent::"b", action, resource);' });
        const ev = pay(0, 'a', 1);
        const first = engine.process(ev);
        ev.principal = { type: 'Ops::Agent', id: 'b' };
        ev.logged.set('callerPrincipal', { k: 'entity', type: 'Ops::Agent', id: 'b' });
        const second = engine.process(ev);
        const [a, b] = await Promise.all([first, second]);
        const stored = await rows(`SELECT k.key, e.event, e.decision FROM public."${prefix}events" e JOIN public."${prefix}keys" k USING (key_id) ORDER BY k.key`);
        const underA = stored.filter((r) => r['key'] === keyOf('a'));
        const ok = !ALLOWED(a) && ALLOWED(b) && underA.length === 1 && underA[0]!['event'] === encodeEvent(pay(0, 'a', 1)) && /"allowed":false/.test(underA[0]!['decision']!);
        return { ok, now: `a's request: ${verdict(a)}; b's request: ${verdict(b)}; key a holds ${underA.length} event, the one that was admitted (a's own), with its deny` };
      },
    },
    {
      id: 'G-06',
      observed: 'a retry with an idempotency key returned the stored `allowed: true` after the policies changed, and for as long as the event was kept',
      async replay() {
        const { engine, prefix, hooks } = await fresh({ ...base, policies: threshold(1) });
        let now = 1000;
        hooks.now = () => now;
        const replay = (e = engine) => e.process(pay(0, 'a', 1), { idempotencyKey: 'req-1' });
        const first = await replay();
        now = 1200;
        const fresh1 = await replay();
        const changed = await replay(attach({ ...base, policies: 'forbid (principal, action, resource);' }, prefix, { now: () => now }));
        now = 1301;
        const old = await replay();
        const events = await count(`${prefix}events`);
        const ok = ALLOWED(first) && ALLOWED(fresh1) && fresh1.replayed === true && !ALLOWED(changed) && changed.decision?.code === 'stale-replay' && !ALLOWED(old) && old.decision?.code === 'stale-replay' && events === 1;
        return { ok, now: `first call ${verdict(first)}; the same engine 200 s later: ${verdict(fresh1)} (replayed); an engine with other policies: ${verdict(changed)}; after 301 s (maxReplayAgeSeconds is 300): ${verdict(old)}; ${events} event stored, nothing decided again` };
      },
    },
    {
      id: 'G-08 (Postgres)',
      observed: '1 MB events on one key were all loaded by every decision on it, until the heap was exhausted',
      async replay() {
        const size = estimateBytes(pay(0, 'a', 1));
        const { engine, prefix } = await fresh({ ...options, maxWindowBytes: 10 * size + 5, onHistoryGap: 'report' });
        const big = await engine.process(pay(0, 'a', 1, 'x'.repeat(2 * 1024 * 1024)));
        for (let i = 0; i < 10; i++) await engine.process(pay(0, 'a', 1));
        const full = await engine.process(pay(0, 'a', 1));
        const other = await engine.process(pay(0, 'b', 1));
        // With the key's counter wiped, the window query still stops at the bound, in the database.
        await admin.query(`UPDATE public."${prefix}keys" SET bytes = 0, live = 0 WHERE key = $1`, [keyOf('a')]);
        let returned = -1;
        const spied = wrapPool(newPool(1), (text, _values, run) => (/OVER \(ORDER BY seq\)/.test(text) ? run().then((r) => { returned = r.rows.length; return r; }) : undefined));
        const small = attach({ ...options, maxWindowBytes: 4 * size + 5, onHistoryGap: 'report' }, prefix, {}, { pool: spied.pool });
        const refused = await small.process(pay(0, 'a', 1));
        const ok = !big.recorded && !ALLOWED(big) && !full.recorded && !ALLOWED(full) && ALLOWED(other) && !refused.recorded && returned === 4;
        return { ok, now: `a 2 MiB event: ${verdict(big)} before a connection is used (${big.reason}); the key at its byte bound: ${verdict(full)}; another key: ${verdict(other)}; with the counter wiped, the window query returned ${returned} of the key's 10 rows and the request was denied` };
      },
    },
    {
      id: 'G-16',
      observed: 'the store binding was read by the statement that waits for the key lock, on a snapshot from before the wait: a call queued behind a re-bind wrote under the old definition',
      async replay() {
        const { engine, prefix, hooks } = await fresh(options);
        hooks.hash = () => 777_001n;
        await engine.process(pay(0, 'a', 1));
        const spied = wrapPool(newPool(2));
        const second = attach(options, prefix, { hash: () => 777_001n }, { pool: spied.pool });
        const holder = await admin.connect();
        let o: PostgresOutcome;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(777001::bigint)');
          const waiting = second.process(pay(0, 'a', 1));
          for (let i = 0; i < 400 && !spied.log.some((q) => /pg_advisory_xact_lock/.test(q.text)); i++) await sleep(5);
          await sleep(100);
          await holder.query(`UPDATE public."${prefix}meta" SET fingerprint = 'someone-else'`);
          await holder.query('COMMIT');
          o = await waiting;
        } finally {
          holder.release();
        }
        const events = await count(`${prefix}events`);
        const lock = spied.log.find((q) => /pg_advisory_xact_lock/.test(q.text))?.text;
        return { ok: !o.recorded && !ALLOWED(o) && events === 1 && lock === 'SELECT pg_advisory_xact_lock($1::bigint)', now: `the call that waited behind the re-bind is refused (${o.reason}); ${events} event in the store, the one from before; the lock statement reads nothing else` };
      },
    },
    {
      id: 'G-17',
      observed: 'after the database clock ran a day ahead and came back, the key stamped meanwhile stood still for a day and nothing said so',
      async replay() {
        const skews: number[] = [];
        const { engine, hooks } = await fresh({ ...base, policies: threshold(1) }, { onClockSkew: (s) => { skews.push(s.aheadSeconds); } });
        let now = 10_000;
        hooks.now = () => now;
        await engine.process(pay(0, 'a', 1));
        now = 10_000 + 86_400;
        const ahead = await engine.process(pay(0, 'a', 1));
        now = 10_030;
        const frozen = await engine.process(pay(0, 'a', 1));
        const other = await engine.process(pay(0, 'b', 1));
        const ok = ahead.ts === 96_400 && frozen.ts === 96_400 && frozen.clockAheadSeconds === 86_370 && skews.join() === '86370' && other.ts === 10_030 && other.clockAheadSeconds === undefined;
        return { ok, now: `the clamp stands (the key's next stamp is still ${frozen.ts}); the outcome carries clockAheadSeconds=${frozen.clockAheadSeconds} and onClockSkew was called (${skews.join()} s ahead); a key not stamped during the excursion is on the database's time (${other.ts})` };
      },
    },
    {
      id: 'G-04 (Postgres)',
      observed: '(owner decision after the review) a refused history-only event must lock its key in the store, for every engine on it',
      async replay() {
        const { engine, prefix } = await fresh({ ...guarded });
        const lost = await engine.process(malformed(0, 'a'));
        const other = attach({ ...guarded }, prefix);
        const denied = await other.process(pay(0, 'a', 1));
        const b = await other.process(pay(0, 'b', 1));
        const cleared = await other.acknowledgeGap(keyOf('a'));
        const after = await engine.process(pay(0, 'a', 1));
        const ok = !lost.recorded && lost.gap?.key === keyOf('a') && denied.decision?.code === 'history-gap' && ALLOWED(b) && cleared?.count === 1 && ALLOWED(after);
        return { ok, now: `the refused response opens a gap in the key's row; a second engine on its own pool answers ${verdict(denied)} on that key and ${verdict(b)} on another; after acknowledgeGap the key is decided again: ${verdict(after)}` };
      },
    },
    {
      id: 'G-24/G-25',
      observed: 'PostgresEngine.process rejected when a failure threw a value String() cannot convert, and returned `recorded: false` after a confirmed COMMIT when release() threw',
      async replay() {
        const inner = newPool(2);
        let mode: 'ok' | 'connect' | 'release' = 'ok';
        const pool = {
          async connect() {
            if (mode === 'connect') throw Object.create(null);
            const client = await inner.connect();
            return {
              query: (text: string, values?: unknown[]) => client.query(text, values),
              release(destroy?: boolean | Error) { client.release(destroy); if (mode === 'release') throw new Error('Release called on client which has already been released to the pool'); },
            };
          },
        };
        const { engine, prefix } = await fresh({ ...options, onHistoryGap: 'report' }, { pool });
        mode = 'connect';
        let rejected = '';
        const unprintable = await engine.process(pay(0, 'a', 1)).catch((err: unknown) => { rejected = typeof err; return undefined; });
        mode = 'release';
        const committed = await engine.process(pay(0, 'a', 1));
        mode = 'ok';
        const events = await count(`${prefix}events`);
        const ok = rejected === '' && unprintable?.recorded === false && !ALLOWED(unprintable) && committed.recorded && ALLOWED(committed) && events === 1;
        return { ok, now: `an unprintable thrown value is ${rejected ? 'a rejected promise' : `a refusal (${unprintable?.reason})`}; release() throwing after COMMIT: recorded=${committed.recorded}, ${verdict(committed)}, ${events} event in the store` };
      },
    },
    {
      id: 'G-27',
      observed: 'a response refused while its key was busy (lockTimeoutMs = 200, a provider holding the key for 600 ms) or the pool was exhausted left no gap: `gapError`, `open gaps: []`, and the following Pay was allowed=true, where the in-memory engine denies',
      async replay() {
        // A. The key is held for 700 ms by a decision in progress; lockTimeoutMs is 200.
        const a = await fresh({ ...guarded }, { lockTimeoutMs: 200 });
        let release!: () => void;
        const held = new Promise<void>((r) => { release = r; });
        let first = true;
        a.hooks.at = async (point) => { if (point === 'stamped' && first) { first = false; await held; } };
        const busy = a.engine.process(pay(0, 'a', 1, 'inv1'));
        await sleep(100);
        const response = a.engine.process(approved(0, 'a', 'inv1'));
        setTimeout(release, 700);
        const lostA = await response;
        await busy;
        const payA = await a.engine.process(pay(0, 'a', 1, 'inv1'));
        // B. No connection is to be had when the response arrives.
        const inner = newPool(4);
        let down = false;
        const pool = { connect: () => (down ? Promise.reject(new Error('timeout exceeded when trying to connect')) : inner.connect()) };
        const b = await fresh({ ...guarded }, { pool });
        const other = attach({ ...guarded }, b.prefix);
        down = true;
        const lostB = await b.engine.process(approved(0, 'a', 'inv1'));
        const during = await b.engine.process(pay(0, 'a', 1, 'inv1'));
        down = false;
        const payB = await b.engine.process(pay(0, 'a', 1, 'inv1'));
        const elsewhere = await other.process(pay(0, 'a', 1, 'inv1'));
        const reported = await b.engine.close();
        const ok = !lostA.recorded && lostA.gap?.count === 1 && payA.decision?.code === 'history-gap'
          && !lostB.recorded && lostB.gapError?.pending === true && during.decision?.code === 'history-gap' && payB.recorded && payB.decision?.code === 'history-gap'
          && elsewhere.decision?.code === 'history-gap' && reported.length === 0;
        return { ok, now: `A: the gap waits ten times lockTimeoutMs for the key and is recorded (gap count ${lostA.gap?.count}); the Pay afterwards: ${verdict(payA)}. `
          + `B: gapError.pending=${lostB.gapError?.pending}, the engine keeps the gap: a Pay while the pool is still down is ${verdict(during)}, the next one writes the gap in its own transaction and is ${verdict(payB)}, and a second engine then answers ${verdict(elsewhere)}; close() reports ${reported.length} still pending` };
      },
    },
    {
      id: 'G-31',
      observed: 'the Postgres byte limits counted encoded text: an event of 49,900 longs (998,357 bytes of text, 1,597,398 by the estimate) was `recorded=false` in Engine and `recorded=true allowed=true` in PostgresEngine',
      async replay() {
        // An event whose stored text is under the limit and whose size is over it, and one under both.
        const big = pay(0, 'a', 1, 'x'.repeat(1000)), small = pay(0, 'a', 1, 'x'.repeat(100));
        const limits = { ...options, maxEventBytes: 4000, onHistoryGap: 'report' as const };
        const { engine, prefix } = await fresh(limits);
        const memory = new Engine(limits);
        const inMemory = [memory.process(big), memory.process(small)], inPostgres = [await engine.process(big), await engine.process(small)];
        const sizes = await rows(`SELECT size::text AS size, octet_length(event)::text AS text FROM public."${prefix}events"`);
        const same = inMemory.every((m, i) => m.recorded === inPostgres[i]!.recorded && m.reason === inPostgres[i]!.reason);
        const ok = same && !inPostgres[0]!.recorded && inPostgres[1]!.recorded && encodeEvent(big).length < 4000 && estimateBytes(big) > 4000 && sizes.length === 1 && Number(sizes[0]!['size']) === estimateBytes(small);
        return { ok, now: `an event of ${encodeEvent(big).length} bytes of text and ${estimateBytes(big)} by the estimate, with maxEventBytes 4000: Engine recorded=${inMemory[0]!.recorded}, PostgresEngine recorded=${inPostgres[0]!.recorded} (${inPostgres[0]!.reason}); a smaller one is recorded by both, and its row carries size ${sizes[0]?.['size']} (its text is ${sizes[0]?.['text']} bytes)` };
      },
    },
    {
      id: 'G-32 (Postgres)',
      observed: 'the same for the Postgres store: `keys` rows that hold only a gap, and no gap for a malformed history event when all history is one key',
      async replay() {
        const { engine, prefix, hooks } = await fresh({ ...guarded, eventSchema: unpinned() });
        let now = 1000;
        hooks.now = () => now;
        const lost = await engine.process({ ...approved(0, 'a'), kind: 'mystery' });
        const denied = await attach({ ...guarded, eventSchema: unpinned() }, prefix, { now: () => now }).process(pay(0, 'b', 1));
        const before = await count(`${prefix}keys`);
        now = 1000 + 7201;
        const pruned = await engine.prune({ dropEmptyKeys: true });
        const left = await rows(`SELECT key FROM public."${prefix}keys" WHERE live = 0`);
        const ok = lost.gap?.key === '[]' && denied.decision?.code === 'history-gap' && before === 1 && left.length === 0 && (await engine.gaps()).length === 0;
        return { ok, now: `an event of an undeclared kind, with no pins: gap on ${lost.gap?.key}, and another engine answers ${verdict(denied)} to another principal; past the horizon, prune clears the gap and drops ${pruned.keys} key row, leaving ${left.length} rows that hold nothing` };
      },
    },
    {
      id: 'G-30 (Postgres)',
      observed: 'with `Object.prototype.indexAt` or `Object.prototype.sum` set after the engines were built, three payments in a row where the policy allows one were ALLOWed by the Postgres engine with its window cache (the window a store hands over had no own `indexAt`; an index specification had no own `sum`)',
      async replay() {
        const limited = { ...base, policies: threshold(1) };
        const proto = Object.prototype as Record<string, unknown>;
        const wrong: string[] = [];
        const tries: [string, unknown][] = [['indexAt', 'x'], ['indexAt', {}], ['indexAt', NaN], ['indexAt', 7], ['sum', true], ['sum', 1], ['sum', 'x']];
        for (const [name, value] of tries) {
          for (const cache of [true, false]) {
            const { engine } = await fresh(limited, cache ? {} : { cache: false });
            const allowed: boolean[] = [];
            proto[name] = value;
            try { for (let i = 0; i < 3; i++) allowed.push(ALLOWED(await engine.process(pay(0, 'a', 1)))); } finally { delete proto[name]; }
            if (allowed.join() !== 'true,false,false') wrong.push(`${name} = ${String(value)}, cache ${cache ? 'on' : 'off'}: ${allowed.map((a) => (a ? 'ALLOW' : 'DENY')).join(' ')}`);
          }
        }
        return { ok: wrong.length === 0, now: wrong.length ? `still steered: ${wrong.join('; ')}` : `with each of ${tries.length} values of the two names on Object.prototype, cache on and off: ALLOW DENY DENY, as without them. test/postgres/security-round2.pgtest.ts probes every name the source mentions through the store` };
      },
    },
    {
      id: 'G-39 (Postgres)',
      observed: '`maxReplayAgeSeconds: Infinity` was accepted, so a stored allow was replayed at any age; the hash that binds a replay to its policies did not cover the providers, so a replay was `allowed` where a fresh call under a changed provider is denied',
      async replay() {
        const { PostgresEngine } = await import('../../src/postgres.ts');
        const refusedValues = [Infinity, NaN, 0, -1].filter((bad) => { try { new PostgresEngine(options, { pool: admin, prefix: 'unused_', maxReplayAgeSeconds: bad }); return false; } catch { return true; } });
        const declarations = { availableProviders: { 'Risk::Check': { argumentTypes: [{ paramType: 'string' }], outputType: { paramType: 'record', fields: { ok: { paramType: 'bool' } }, required: ['ok'] } } } };
        const checked = (version: string | undefined, ok: boolean) => ({
          policies: 'permit (principal, action == Ops::Action::"Pay", resource) when { Risk::Check(context.input.invoice).ok };', schema, eventSchema: pinned(),
          providers: { declarations, implementations: { 'Risk::Check': () => ({ ok }) }, ...(version === undefined ? {} : { version }) },
        });
        const { engine, prefix } = await fresh(checked('v1', true));
        const first = await engine.process(pay(0, 'a', 1), { idempotencyKey: 'k' });
        const same = await attach(checked('v1', true), prefix).process(pay(0, 'a', 1), { idempotencyKey: 'k' });
        const changed = await attach(checked('v2', false), prefix).process(pay(0, 'a', 1), { idempotencyKey: 'k' });
        const unversioned = await attach(checked(undefined, false), prefix).process(pay(0, 'a', 1), { idempotencyKey: 'k' });
        const ok = refusedValues.length === 4 && ALLOWED(first) && ALLOWED(same) && same.replayed === true && changed.decision?.code === 'stale-replay' && unversioned.decision?.code === 'stale-replay';
        return { ok, now: `maxReplayAgeSeconds ${refusedValues.map(String).join(', ')} are refused when the engine is built (a positive, finite number of seconds). The hash now covers the names of the providers implemented, their evaluation mode and \`providers.version\`: the same version replays the allow (${verdict(same)}); another version, or none, is ${verdict(changed)} / ${verdict(unversioned)}. The code behind a provider name is the caller's to version (docs/providers.md)` };
      },
    },
    {
      id: 'G-40 (Postgres)',
      observed: 'one refused response with a principal id of 1,400,000 non-Latin characters, on a healthy database with traffic on the engine, left the store-wide gap in the database in 5 of 5 trials: every key on every engine denied',
      async replay() {
        const limited = { ...base, policies: threshold(1000) };
        const { engine, prefix } = await fresh(limited);
        const other = attach(limited, prefix);
        let stop = false;
        const traffic = ['p1', 'p2', 'p3', 'p4'].map(async (who) => { while (!stop) await engine.process(pay(0, who, 1)); });
        const giants = [];
        for (let i = 0; i < 5; i++) giants.push(await engine.process(approved(0, '\u4e2d'.repeat(1_400_000))));
        stop = true;
        await Promise.all(traffic);
        const bob = await other.process(pay(0, 'bob', 1));
        const left = (await other.gaps()).length + engine.pendingGaps().length;
        const ok = giants.every((o) => !o.recorded && !o.storeWideGap && !o.gapError) && left === 0 && ALLOWED(bob);
        return { ok, now: `all 5 are refused (${giants[0]!.reason}), ${left} gaps are open or pending, and bob on another engine is ${verdict(bob)}` };
      },
    },
    {
      id: 'G-42 (Postgres)',
      observed: 'many gaps, the store-wide one among them, were cleared one key a call',
      async replay() {
        const inner = newPool(4);
        let down = false;
        const pool = { connect: () => (down ? Promise.reject(new Error('unreachable')) : inner.connect()) };
        const limited = { ...base, policies: threshold(1000), eventSchema: pinned('') };
        const { engine, prefix } = await fresh(limited, { pool, maxPendingGaps: 20 });
        const other = attach(limited, prefix);
        for (let i = 0; i < 30; i++) await engine.process(malformed(0, `m${i}`));
        const own = await other.process(pay(0, 'bob', 1));
        down = true;
        let last, n = 0;
        do { last = await engine.process(malformed(0, `d${n++}`)); } while (!last.storeWideGap && n < 100);
        down = false;
        const denied = await engine.process(pay(0, 'bob', 1));
        const cleared = await engine.acknowledgeGaps();
        const after = await other.process(pay(0, 'bob', 1));
        const left = (await other.gaps()).length + engine.pendingGaps().length;
        const ok = ALLOWED(own) && n === 21 && denied.storeWideGap === true && denied.decision?.code === 'history-gap' && cleared >= 51 && left === 0 && ALLOWED(after);
        return { ok, now: `30 keys with a gap leave bob ${verdict(own)}; with the database unreachable and maxPendingGaps 20, event ${n} is the first marked storeWideGap, and bob is then ${verdict(denied)}, marked too; one acknowledgeGaps() clears ${cleared}, leaves ${left}, and bob on another engine is ${verdict(after)}` };
      },
    },
    {
      id: 'G-46 (Postgres)',
      observed: 'the same through PostgresEngine: a resource id of 16,777,217 characters left no gap',
      async replay() {
        const { engine, prefix } = await fresh(guarded);
        const other = attach(guarded, prefix);
        const wrong: string[] = [];
        let i = 0;
        for (const { name, make, clock } of ATTRIBUTED) {
          if (clock) continue;
          const who = `w${i++}`;
          const o = await engine.process(make(approved(0, who)) as Event);
          const write = await other.process(pay(0, who, 1));
          if (o.recorded || o.gap?.key !== keyOf(who) || write.decision?.code !== 'history-gap') wrong.push(`${name}: ${verdict(write)}`);
        }
        return { ok: wrong.length === 0, now: wrong.length ? `still wrong: ${wrong.join('; ')}` : `each of ${i} ways leaves the gap in the database, and another engine denies the Pay after it` };
      },
    },
    { id: 'cleanup', observed: '', async replay() { await cleanup(); await admin.end().catch(() => undefined); return { ok: true, now: '' }; } },
  ];
}

const all: Finding[] = [...memory, ...secondPass];
const notRun: string[] = [];
if (existsSync(join(dist, 'internal/test-hooks.js'))) all.push(build);
else notRun.push(`${build.id}: NOT RUN (there is no dist/: run \`npm run build\` first). The reviewer observed: ${build.observed}`);
let finish: Finding | undefined;
if (process.env['DOGWOOD_PG_URL']) {
  const store = await postgres();
  finish = store.pop();
  all.push(...store);
} else {
  for (const id of ['G-02', 'G-06', 'G-08 (Postgres)', 'G-16', 'G-17', 'G-04 (Postgres)', 'G-24/G-25', 'G-27', 'G-31', 'G-32 (Postgres)', 'G-30 (Postgres)', 'G-39 (Postgres)', 'G-40 (Postgres)', 'G-42 (Postgres)', 'G-46 (Postgres)']) notRun.push(`${id}: NOT RUN (DOGWOOD_PG_URL is not set: start a cluster with \`scripts/pg-test-cluster.sh start\`)`);
}

let stillOpen = 0, byDesign = 0;
try {
  for (const f of all) {
    let r: Result;
    try { r = await f.replay(); } catch (err) { r = { ok: false, now: `the replay itself failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}` }; }
    if (!r.ok) stillOpen++;
    else if (r.byDesign) byDesign++;
    console.log(`${f.id}: ${!r.ok ? 'NOT FIXED' : r.byDesign ? 'BY DESIGN (recorded against the reference)' : 'FIXED'}. The reviewer observed: ${f.observed}. Now: ${r.now}.`);
  }
} finally {
  await finish?.replay();
}
for (const line of notRun) console.log(line);
console.log(`\n${all.length + notRun.length} replays: ${all.length - stillOpen - byDesign} show the fixed behaviour, ${byDesign} recorded as a difference by design, ${stillOpen} not fixed, ${notRun.length} not run`);
process.exitCode = stillOpen > 0 ? 1 : notRun.length > 0 ? 2 : 0;
