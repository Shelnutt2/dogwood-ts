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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Engine, MemoryStore, long, type Event, type Options, type Value } from '../../src/index.ts';
import type { PostgresOutcome } from '../../src/postgres.ts';
import { CASES, compare, recorded } from '../reference-differential.ts';
import { approve, approved, base, pay, pinned, schema, threshold } from '../store-fixtures.ts';

interface Result { ok: boolean; now: string }
interface Finding { id: string; observed: string; replay: () => Result | Promise<Result>; needs?: 'postgres' | 'build' }

const verdict = (o: { decision?: { allowed: boolean; rules: number[]; code?: string } }) =>
  (o.decision ? `${o.decision.allowed ? 'ALLOW' : 'DENY'} [rules: ${o.decision.rules.join(', ')}]${o.decision.code ? ` (${o.decision.code})` : ''}` : 'no decision');
const record = (v: Value | undefined) => (v as Extract<Value, { k: 'record' }>).fields;
const ALLOWED = (o: { decision?: { allowed: boolean } }) => o.decision?.allowed === true;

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

const memory: Finding[] = [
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
];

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
        const size = encodeEvent(pay(0, 'a', 1)).length;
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
    { id: 'cleanup', observed: '', async replay() { await cleanup(); await admin.end().catch(() => undefined); return { ok: true, now: '' }; } },
  ];
}

const all: Finding[] = [...memory];
const notRun: string[] = [];
if (existsSync(join(dist, 'internal/test-hooks.js'))) all.push(build);
else notRun.push(`${build.id}: NOT RUN (there is no dist/: run \`npm run build\` first). The reviewer observed: ${build.observed}`);
let finish: Finding | undefined;
if (process.env['DOGWOOD_PG_URL']) {
  const store = await postgres();
  finish = store.pop();
  all.push(...store);
} else {
  for (const id of ['G-02', 'G-06', 'G-08 (Postgres)', 'G-16', 'G-17', 'G-04 (Postgres)', 'G-24/G-25']) notRun.push(`${id}: NOT RUN (DOGWOOD_PG_URL is not set: start a cluster with \`scripts/pg-test-cluster.sh start\`)`);
}

let stillOpen = 0;
try {
  for (const f of all) {
    let r: Result;
    try { r = await f.replay(); } catch (err) { r = { ok: false, now: `the replay itself failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}` }; }
    if (!r.ok) stillOpen++;
    console.log(`${f.id}: ${r.ok ? 'FIXED' : 'NOT FIXED'}. The reviewer observed: ${f.observed}. Now: ${r.now}.`);
  }
} finally {
  await finish?.replay();
}
for (const line of notRun) console.log(line);
console.log(`\n${all.length + notRun.length} replays: ${all.length - stillOpen} show the fixed behaviour, ${stillOpen} not fixed, ${notRun.length} not run`);
process.exitCode = stillOpen > 0 ? 1 : notRun.length > 0 ? 2 : 0;
