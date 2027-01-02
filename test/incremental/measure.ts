/**
 * Measures incremental evaluation against rescanning. Self-contained: no
 * dependencies, and nothing here is a pass/fail test (the numbers are for
 * reading; equivalence.ts is what checks verdicts).
 *
 *   node --expose-gc test/incremental/measure.ts --quick     about two minutes; up to 100,000 events on a key
 *   node --expose-gc test/incremental/measure.ts             adds 1,000,000 events on a key and 100,000 through Postgres
 *   ... --only memory,rules,keys,budget,postgres,writers     some sections only
 *
 * The Postgres section runs when DOGWOOD_PG_URL is set (scripts/pg-test-cluster.sh
 * start, which turns fsync off: the numbers are not those of a durable server).
 *
 * What the runs change from the defaults, and why:
 * - The limits on one key and on the in-memory store are raised to hold the
 *   history being measured: `historyLimit` (default 100,000 events per key),
 *   `maxWindowBytes` (default 64 MiB per key; about 100,000 of these events),
 *   and `MemoryStore`'s `maxEvents` and `maxBytes` (1,000,000 events, 1 GiB).
 *   The Postgres rows up to 10,000 events change nothing but `historyLimit`.
 * - The rescanning engine gets a step budget large enough to finish: under the
 *   default (500,000 steps) a rescan of a large window is denied, which is
 *   the point of the budget but not what this measures. The incremental
 *   engine always runs under the default budget.
 */
import { cpus, loadavg, totalmem } from 'node:os';
import { DEFAULT_STEP_BUDGET } from '../../src/budget.ts';
import { DEFAULT_EVENT_SCHEMA, Engine, MemoryStore, parseTraceLine, type Event, type Options, type Outcome, type Value } from '../../src/index.ts';
import { entity, long } from '../../src/values.ts';

const argv = process.argv.slice(2);
const quick = argv.includes('--quick');
const only = argv.includes('--only') ? new Set(argv[argv.indexOf('--only') + 1]!.split(',')) : undefined;
const wanted = (section: string) => !only || only.has(section);
const gc = (globalThis as { gc?: () => void }).gc;
const heap = (): number => { gc?.(); gc?.(); return process.memoryUsage().heapUsed; };

// --- the typical rule set: the common shapes, over one partition key --------------------------------

const ACTIONS = ['Pay', 'Approve', 'Grant', 'Revoke', 'Read'];
const schema = `namespace App { entity User; entity Doc;
 action ${ACTIONS.map((a) => `"${a}"`).join(', ')} appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String, amount: Long } } }; }`;
const A = (name: string) => `App::Action::"${name}"`;
const SHAPES: [name: string, policy: string][] = [
  ['separation of duty (formerly)', `forbid (principal, action == ${A('Pay')}, resource) when temporal { formerly within 24h ${A('Approve')}::request{ input.doc: context.input.doc, callerPrincipal: principal } };`],
  ['rate cap (count_within)', `forbid (principal, action == ${A('Pay')}, resource) when temporal { count_within(1h, ${A('Pay')}::request{ input.doc: context.input.doc }) > 1000000 };`],
  ['spend cap (sum_within)', `forbid (principal, action == ${A('Pay')}, resource) when temporal { sum_within(x, 24h, ${A('Pay')}::request{ input.amount: x }) > 1000000000000 };`],
  ['not revoked since granted (since)', `forbid (principal, action == ${A('Pay')}, resource) unless temporal { !${A('Revoke')}::request{ input.doc: context.input.doc } since within 24h ${A('Grant')}::request{ input.doc: context.input.doc } };`],
];
const PERMIT = 'permit (principal, action, resource);';
/** No bound on the in-memory store as a whole: what is measured is larger than its defaults allow. */
const UNBOUNDED = { maxEvents: Infinity, maxBytes: Infinity };
const typical = [PERMIT, ...SHAPES.map(([, p]) => p)].join('\n');
const DOCS = 1000;
/** History is spread evenly over a day, and a day is what is kept: each new event then pushes out about one old one. */
const SPAN = 24 * 3600;
const eventSchema = `max_horizon = 24h\n${DEFAULT_EVENT_SCHEMA}`;

/** An event as the trace parser builds it, without parsing one. */
function event(ts: number, action: string, doc: string, amount: number, who = 'u'): Event {
  const input = (): Value => ({ k: 'record', fields: new Map<string, Value>([['doc', doc], ['amount', long(BigInt(amount))]]) });
  return {
    ts, ns: 'App::Action', action, kind: 'request',
    logged: new Map<string, Value>([['input', input()], ['callerPrincipal', entity('App::User', who)], ['callerResource', entity('App::Doc', 'd')], ['requestId', 'r'], ['sessionId', 's']]),
    context: new Map<string, Value>([['input', input()]]), entities: new Map(),
    principal: { type: 'App::User', id: who }, resource: { type: 'App::Doc', id: 'd' },
  };
}
{
  const parsed = parseTraceLine(`@5 scope(principal: App::User::"u", resource: App::Doc::"d") request_context(input: { doc: "x", amount: 3 }) App::Action::"Pay"::request(input: { doc: "x", amount: 3 }, callerPrincipal: App::User::"u", callerResource: App::Doc::"d", requestId: "r", sessionId: "s")`);
  const same = (a: unknown, b: unknown) => JSON.stringify(a, (_k, v) => (v instanceof Map ? [...v] : typeof v === 'bigint' ? `${v}n` : v)) === JSON.stringify(b, (_k, v) => (v instanceof Map ? [...v] : typeof v === 'bigint' ? `${v}n` : v));
  if (!same(parsed, event(5, 'Pay', 'x', 3))) throw new Error('the event builder does not build what the trace parser builds');
}
function rand(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/**
 * The i-th history event of n, all by one principal: the default event schema
 * pins the principal, so that is one partition key. Actions in rotation,
 * documents at random; approvals are for documents nobody pays for, so a
 * payment passes the separation-of-duty rule only after its whole window has
 * been considered.
 */
function history(r: () => number, i: number, n: number, who = 'u'): Event {
  const action = ['Grant', 'Pay', 'Read', 'Pay', 'Approve', 'Pay', 'Revoke', 'Pay'][i % 8]!;
  const doc = Math.floor(r() * DOCS) + (action === 'Approve' ? DOCS : 0);
  return event(Math.floor((i * SPAN) / Math.max(n, 1)), action, `doc${doc}`, 1 + Math.floor(r() * 50), who);
}

// --- statistics -----------------------------------------------------------------------------------------

interface Stats { n: number; p50: number; p99: number; max: number; perSecond: number }
function stats(ms: number[]): Stats {
  const s = [...ms].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return { n: s.length, p50: at(0.5), p99: at(0.99), max: s[s.length - 1]!, perSecond: 1000 / (s.reduce((a, b) => a + b, 0) / s.length) };
}
const f = (ms: number) => (ms >= 100 ? ms.toFixed(0) : ms >= 10 ? ms.toFixed(1) : ms >= 1 ? ms.toFixed(2) : ms.toFixed(3));
/** p50 / p99 / max of the median run, and how far the runs' p50 and p99 were apart. */
function show(runs: Stats[]): string {
  const by = (k: 'p50' | 'p99') => runs.map((r) => r[k]).sort((a, b) => a - b);
  const mid = [...runs].sort((a, b) => a.p50 - b.p50)[Math.floor(runs.length / 2)]!;
  const spread = (k: 'p50' | 'p99') => (runs.length > 1 ? ` (${f(by(k)[0]!)}-${f(by(k).at(-1)!)})` : '');
  return `p50 ${f(mid.p50)}${spread('p50')}  p99 ${f(mid.p99)}${spread('p99')}  max ${f(Math.max(...runs.map((r) => r.max)))} ms  ${mid.perSecond >= 10 ? Math.round(mid.perSecond).toLocaleString('en-US') : mid.perSecond.toFixed(1)}/s  [${runs.length} x ${mid.n}]`;
}
function time(count: number, run: (i: number) => Outcome): Stats {
  const ms: number[] = [];
  for (let i = 0; i < count; i++) {
    const t0 = performance.now();
    const o = run(i);
    ms.push(performance.now() - t0);
    if (!o.recorded || o.decision?.errors.length) throw new Error(`a measured decision failed: ${JSON.stringify(o)}`);
    if (o.decision?.allowed) allowed++;
    decided++;
  }
  return stats(ms);
}
/** How many of the decisions `time` has measured since the last call were allowed. */
let allowed = 0, decided = 0;
const mix = (): string => { const text = `${allowed} of ${decided} allowed`; allowed = decided = 0; return text; };
const line = (label: string, text: string) => console.log(`  ${label.padEnd(44)} ${text}`);
const RUNS = 3;
const ROOMY = 1e12;

// --- sections -------------------------------------------------------------------------------------------

function machine(): void {
  const c = cpus();
  console.log(`machine: ${c.length} x ${c[0]?.model ?? 'cpu'}, ${(totalmem() / 2 ** 30).toFixed(0)} GB RAM, Node ${process.version}; load average ${loadavg().map((x) => x.toFixed(1)).join(' ')} (shared machine: the runs' spread is printed)`);
  console.log(`mode: ${quick ? 'quick' : 'full'}; default step budget ${DEFAULT_STEP_BUDGET}; ${gc ? 'gc exposed' : 'run with --expose-gc for the memory figures'}`);
}

/**
 * One key holding `n` live events spread over the last 24 hours, which is
 * also `max_horizon`: every event appended evicts about one, so the key stays
 * at `n`. Decisions under all four shapes
 * together and under each alone.
 */
function memory(n: number): void {
  console.log(`\nin memory, ${n.toLocaleString('en-US')} live events on the key, max_horizon 24h (historyLimit raised to ${(n + 200_000).toLocaleString('en-US')}, maxWindowBytes and the store's limits lifted; rescan with stepBudget ${ROOMY})`);
  const limits = { historyLimit: n + 200_000, maxWindowBytes: Infinity };
  const base = heap();
  const store = new MemoryStore(UNBOUNDED);
  const loader = new Engine({ schema, eventSchema, policies: PERMIT, store, ...limits });
  const r = rand(n);
  const t0 = performance.now();
  for (let i = 0; i < n; i++) loader.process(history(r, i, n));
  const loaded = performance.now() - t0;
  const events = heap();
  // On a small key the heap figures are the engine's own size, not the events'.
  const sized = n >= 10_000;
  line('history loaded', `${(loaded / 1000).toFixed(1)} s (${((loaded * 1000) / n).toFixed(1)} us per event)${sized ? `; ${Math.round((events - base) / n)} bytes per retained event without indexes` : ''}`);
  // The history goes on as it began, so what the key holds stays the same mix; the payments are what is timed.
  let made = n;
  const payments = (engine: Engine, count: number): Stats => {
    const ms: number[] = [];
    while (ms.length < count) {
      const ev = history(r, made++, n);
      const t0 = performance.now();
      const o = engine.process(ev);
      const took = performance.now() - t0;
      if (!o.recorded || o.decision?.errors.length) throw new Error(`a measured decision failed: ${JSON.stringify(o)}`);
      if (ev.action !== 'Pay') continue;
      ms.push(took);
      if (o.decision?.allowed) allowed++;
      decided++;
    }
    return stats(ms);
  };
  // All four first: the key has no index yet, so what the heap grows by is this engine's indexes.
  const rows: [string, string][] = [['all four together', typical], ...SHAPES];
  for (const [name, policy] of rows) {
    const policies = policy === typical ? typical : `${PERMIT}\n${policy}`;
    const before = heap();
    const indexed = new Engine({ schema, eventSchema, policies, store, ...limits });
    const t1 = performance.now();
    indexed.process(history(r, made++, n));
    const build = performance.now() - t1;
    const indexBytes = heap() - before;
    const count = 2000;
    const runs = Array.from({ length: RUNS }, () => payments(indexed, count));
    line(name, `indexed   ${show(runs)}  ${mix()}`);
    const rescan = new Engine({ schema, eventSchema, policies, store, ...limits, incremental: false, stepBudget: ROOMY });
    // A rescan costs time in proportion to the key: sample fewer where each one is slow.
    const samples = Math.max(3, Math.min(500, Math.floor(200_000 / n)));
    line('', `rescan    ${show(Array.from({ length: n >= 100_000 ? 1 : RUNS }, () => payments(rescan, samples)))}  ${mix()}`);
    if (policy === typical) line('', `index built on first use in ${f(build)} ms${sized ? `; ${Math.round(indexBytes / n)} bytes per retained event for the indexes (${indexed.plan().indexes.length} of them)` : ''}`);
  }
  line('', `${store.size.toLocaleString('en-US')} events live at the end`);
}

/** Rule sets of growing size: load time, and a decision with and without the policy index. */
function rules(): void {
  console.log('\nrule sets (five rule shapes over 50 actions; 2,000 events on the key)');
  const actions = Array.from({ length: 50 }, (_, i) => `A${i}`);
  const cedar = `namespace App { entity Team; entity User in [Team]; entity Doc;
 action ${actions.map((a) => `"${a}"`).join(', ')} appliesTo { principal: [User], resource: [Doc], context: { input: { doc: String, amount: Long } } }; }`;
  const rule = (i: number): string => {
    const a = A(`A${(i * 7) % 50}`);
    switch (i % 5) {
      case 0: return `permit (principal, action == ${a}, resource) when temporal { count_within(1h, ${a}::request{ input.doc: context.input.doc }) <= ${1000 + i} };`;
      case 1: return `forbid (principal, action == ${a}, resource) when temporal { sum_within(x, 1h, ${a}::request{ input.amount: x }) > ${1_000_000_000 + i} };`;
      case 2: return `forbid (principal in App::Team::"t${i}", action == ${a}, resource) when { context.input.amount > ${i} };`;
      case 3: return `forbid (principal, action == ${a}, resource == App::Doc::"d${i}") when temporal { formerly within 2h ${a}::request{ input.doc: "never${i}" } };`;
      default: return `forbid (principal, action == ${a}, resource) when temporal { ${a}::request{ input.doc: "x${i}" } since within 30m ${a}::request{ input.doc: "y${i}" } };`;
    }
  };
  // The reference charges the key-local form of every temporal condition under a universal pin
  // (the default event schema has one) to one budget of 1,000,000 nodes for the whole policy
  // text, and so does this engine (src/relativize-budget.ts). These rules cost about 200 nodes
  // each, so 5,000 of them is the most that loads under the default event schema; the set of
  // 10,000 is measured under the same event schema without its pin, where nothing is rewritten,
  // and its refusal under the default one is shown.
  const unpinned = DEFAULT_EVENT_SCHEMA.replaceAll('pin callerPrincipal', 'callerPrincipal').replaceAll(' = principal,', ',');
  for (const [n, eventSchema] of [[10], [100], [1000], [5000], [10_000], [10_000, unpinned]] as [number, string?][]) {
    const policies = Array.from({ length: n }, (_, i) => rule(i)).join('\n');
    const options: Options = { schema: cedar, policies, ...(eventSchema === undefined ? {} : { eventSchema }) };
    const name = `${n.toLocaleString('en-US')} rules${eventSchema === undefined ? '' : ', no pin'}`;
    const loads: number[] = [];
    let engine!: Engine;
    const store = new MemoryStore();
    try {
      for (let k = 0; k < RUNS; k++) { const t0 = performance.now(); engine = new Engine({ ...options, ...(k === RUNS - 1 ? { store } : {}) }); loads.push(performance.now() - t0); }
    } catch (e) {
      line(name, `not loaded: ${(e as Error).message} (the reference validator refuses this set with the same message)`);
      continue;
    }
    loads.sort((a, b) => a - b);
    const full = new Engine({ ...options, store, incremental: false, stepBudget: ROOMY });
    const r = rand(n);
    const make = (i: number): Event => ({ ...event(Math.floor(i / 10), 'Pay', `doc${Math.floor(r() * 100)}`, 1), action: `A${Math.floor(r() * 50)}` });
    for (let i = 0; i < 2000; i++) engine.process(make(i));
    let i = 2000;
    const plan = engine.plan();
    line(name, `load ${f(loads[Math.floor(RUNS / 2)]!)} ms (${f(loads[0]!)}-${f(loads.at(-1)!)}); ${plan.summary.indexed}/${plan.summary.conditions} conditions indexed, ${plan.indexes.length} indexes, ${plan.policies.byAction} policies filed by action`);
    const timed = (e: Engine, count: number, runs = RUNS) => Array.from({ length: runs }, () => {
      const ms: number[] = [];
      for (let k = 0; k < count; k++) { const ev = make(i++); const t0 = performance.now(); e.process(ev); ms.push(performance.now() - t0); }
      return stats(ms);
    });
    line('', `indexed   ${show(timed(engine, 2000))}`);
    const few = n >= 5000 ? (quick ? 30 : 100) : n >= 1000 ? 200 : 500;
    line('', `rescan    ${show(timed(full, few, n >= 5000 ? 1 : RUNS))}   (every policy considered, windows rescanned)`);
  }
}

/** Many partition keys, a few events each. */
function keys(): void {
  const k = quick ? 20_000 : 200_000, each = 10;
  console.log(`\nmany keys: ${k.toLocaleString('en-US')} partition keys (one a principal), ${each} events each`);
  const r = rand(k);
  for (const incremental of [true, false]) {
    const base = heap();
    const engine = new Engine({ schema, policies: typical, store: new MemoryStore(UNBOUNDED), incremental });
    const t0 = performance.now();
    for (let i = 0; i < k * each; i++) engine.process(history(r, i, k * each, `u${i % k}`));
    const loaded = performance.now() - t0;
    const bytes = (heap() - base) / (k * each);
    let ts = SPAN;
    const runs = Array.from({ length: RUNS }, () => time(5000, (i) => engine.process(event(ts += i % 50 === 0 ? 1 : 0, 'Pay', `doc${Math.floor(r() * DOCS)}`, 1, `u${Math.floor(r() * k)}`))));
    line(incremental ? 'indexed' : 'rescan', `${show(runs)}; loading decided ${Math.round((k * each * 1000) / loaded).toLocaleString('en-US')} events/s; ${Math.round(bytes)} bytes per retained event`);
  }
}

/** The worst decisions: how long the default budget lets one run before it is denied. */
function budget(): void {
  console.log(`\nstep budget exhausted (default budget, ${DEFAULT_STEP_BUDGET} steps): time until the deny`);
  const nested = `${PERMIT}
forbid (principal, action == ${A('Pay')}, resource) when temporal { exists (d: String). formerly within 24h (${A('Read')}::request{ input.doc: d } && formerly within 24h (${A('Read')}::request{ input.doc: d } && formerly within 24h (${A('Read')}::request{ input.doc: d } && formerly within 1s ${A('Grant')}::request{ input.doc: d }))) };`;
  const unkeyed = `${PERMIT}
forbid (principal, action == ${A('Pay')}, resource) when temporal { exists (d: String). exists (e: String). formerly within 24h (${A('Read')}::request{ input.doc: d } && formerly within 24h (${A('Read')}::request{ input.doc: e } && d != e && formerly within 24h (${A('Read')}::request{ input.doc: d } && formerly within 1s ${A('Grant')}::request{ input.doc: e }))) };`;
  for (const [name, policies] of [['three nested windows, one document', nested], ['three nested windows, nothing to look up', unkeyed]] as const) {
    for (const incremental of [true, false]) {
      const ms: number[] = [];
      let errors = '';
      for (let k = 0; k < RUNS; k++) {
        const engine = new Engine({ schema, policies, incremental });
        for (let i = 0; i < 3000; i++) engine.process(event(i, 'Read', name.includes('one') ? 'same' : `d${i % 7}`, 1));
        const t0 = performance.now();
        const o = engine.process(event(3000, 'Pay', 'x', 1));
        ms.push(performance.now() - t0);
        errors = o.decision?.errors.join() ?? '';
        if (o.decision?.allowed !== false || !/budget exceeded$/.test(errors)) throw new Error(`expected a budget deny: ${JSON.stringify(o)}`);
      }
      ms.sort((a, b) => a - b);
      line(`${name}, ${incremental ? 'indexed' : 'rescan'}`, `denied in ${f(ms[1]!)} ms (${f(ms[0]!)}-${f(ms.at(-1)!)})`);
    }
  }
}

/** Through the Postgres store: one key of growing size, cache on and off; then concurrent writers over many keys. */
async function postgres(): Promise<void> {
  if (!process.env['DOGWOOD_PG_URL']) { console.log('\nPostgres: not measured (DOGWOOD_PG_URL is not set)'); return; }
  const { PostgresEngine } = await import('../../src/postgres.ts');
  const { cleanup, newPool, newPrefix } = await import('../postgres/helpers.ts');
  try {
    const sizes = !wanted('postgres') ? [] : quick ? [100, 1000, 10_000] : [100, 1000, 10_000, 100_000];
    if (sizes.length) console.log(`\nPostgres, one key (local test cluster, fsync off; historyLimit raised to 2,000,000, which only the 100,000 row needs; the cache at its defaults; no-cache engine with stepBudget ${ROOMY})`);
    if (sizes.length) console.log('  timestamps are the database clock, so every event stays live: each measured decision adds one to the key. Cache on and off run on stores of their own.');
    const options: Options = { schema, policies: typical, historyLimit: 2_000_000 };
    type Pg = InstanceType<typeof PostgresEngine>;
    /** Decisions on the one key until `count` are timed or `budgetMs` has gone by (at least 10). */
    const timed = async (engine: Pg, r: () => number, count: number, budgetMs = Infinity): Promise<Stats> => {
      const ms: number[] = [];
      const t0 = performance.now();
      for (let i = 0; i < count && (i < 10 || performance.now() - t0 < budgetMs); i++) {
        const t1 = performance.now();
        const o = await engine.process(event(0, 'Pay', `doc${Math.floor(r() * DOCS)}`, 1));
        ms.push(performance.now() - t1);
        if (!o.recorded || o.decision?.errors.length) throw new Error(`a measured decision failed: ${JSON.stringify(o)}`);
      }
      return stats(ms);
    };
    for (const n of sizes) {
      const r = rand(n);
      const per = Math.max(10, Math.min(500, Math.floor(n / 10)));
      const results: string[] = [];
      let rate = 0;
      for (const cache of [true, false]) {
        const pool = newPool(4), prefix = newPrefix();
        // Both stores are filled through a caching engine: it is the faster way in.
        const filler = new PostgresEngine(options, { pool, prefix });
        await filler.migrate();
        const t0 = performance.now();
        for (let i = 0; i < n; i++) await filler.process(history(r, i, n));
        rate = Math.max(rate, (n * 1000) / (performance.now() - t0));
        if (cache) {
          const runs: Stats[] = [];
          for (let k = 0; k < RUNS; k++) runs.push(await timed(filler, r, per));
          results.push(`cache on   ${show(runs)}`);
          // Another engine writes to the key: this engine's window is out of date, and its next decision reads the key again.
          await new PostgresEngine(options, { pool, prefix, cache: false }).process(event(0, 'Read', 'doc1', 1));
          const t2 = performance.now();
          await filler.process(event(0, 'Pay', 'doc1', 1));
          results.push(`cache on, the decision after another engine wrote to the key: ${f(performance.now() - t2)} ms (window read and indexed again); ${JSON.stringify(filler.store.cacheStats())}`);
        } else {
          const plain = new PostgresEngine({ ...options, stepBudget: ROOMY }, { pool, prefix, cache: false });
          const runs: Stats[] = [];
          for (let k = 0; k < RUNS; k++) runs.push(await timed(plain, r, per, 4000));
          results.splice(1, 0, `cache off  ${show(runs)}`);
        }
      }
      console.log(`  ${n.toLocaleString('en-US')} live events on the key at the start, ${n + RUNS * per} at the end (filled at ${Math.round(rate).toLocaleString('en-US')} events/s)`);
      for (const text of results) line('', text);
    }

    if (!wanted('writers')) return;
    const writers = 16, keyCount = 2000, perWriter = quick ? 400 : 2000, perKey = quick ? 10 : 50;
    console.log(`\nPostgres, ${writers} concurrent writers in one process over ${keyCount.toLocaleString('en-US')} keys (pool of ${writers}; ${perWriter} decisions each; ${perKey} events on a key at the start)`);
    // The default cache holds 200,000 events over all keys: a working set larger than that is also run with a cache that holds it.
    const working = keyCount * perKey + writers * perWriter;
    const variants: [string, false | undefined | { maxEvents: number; maxBytes: number }][] = [['cache on (default bounds)', undefined], ['cache off', false]];
    if (working > 200_000) variants.splice(1, 0, ['cache on, maxEvents 2,000,000', { maxEvents: 2_000_000, maxBytes: 2 ** 31 }]);
    for (const [name, cache] of variants) {
      const pool = newPool(writers), prefix = newPrefix();
      const engine = new PostgresEngine({ schema, policies: typical, historyLimit: 2_000_000 }, cache === undefined ? { pool, prefix } : { pool, prefix, cache });
      await engine.migrate();
      const r = rand(99);
      const fill = async (w: number): Promise<void> => { for (let i = w; i < keyCount * perKey; i += writers) await engine.process(history(r, i, keyCount * perKey, `u${i % keyCount}`)); };
      await Promise.all(Array.from({ length: writers }, (_, w) => fill(w)));
      const ms: number[] = [];
      const t0 = performance.now();
      await Promise.all(Array.from({ length: writers }, async () => {
        for (let i = 0; i < perWriter; i++) {
          const t1 = performance.now();
          const o = await engine.process(event(0, 'Pay', `doc${Math.floor(r() * DOCS)}`, 1, `u${Math.floor(r() * keyCount)}`));
          ms.push(performance.now() - t1);
          if (!o.recorded || o.decision?.errors.length) throw new Error(`a measured decision failed: ${JSON.stringify(o)}`);
        }
      }));
      const elapsed = performance.now() - t0;
      const s = stats(ms);
      line(name, `p50 ${f(s.p50)}  p99 ${f(s.p99)}  max ${f(s.max)} ms  ${Math.round((ms.length * 1000) / elapsed).toLocaleString('en-US')} decisions/s overall  [${ms.length}]${cache !== false ? `  ${JSON.stringify(engine.store.cacheStats())}` : ''}`);
    }
  } finally {
    await cleanup();
  }
}

const started = performance.now();
machine();
if (wanted('memory')) for (const n of quick ? [100, 10_000, 100_000] : [100, 10_000, 100_000, 1_000_000]) memory(n);
if (wanted('rules')) rules();
if (wanted('keys')) keys();
if (wanted('budget')) budget();
if (wanted('postgres') || wanted('writers')) await postgres();
console.log(`\ndone in ${((performance.now() - started) / 1000).toFixed(0)} s; load average now ${loadavg().map((x) => x.toFixed(1)).join(' ')}`);
