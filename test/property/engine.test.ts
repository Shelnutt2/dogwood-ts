/**
 * Property tests: statements that must hold for every policy set and trace,
 * checked on the cases the differential generator produces (test/differential/gen.ts),
 * with a fixed seed so a failure reproduces. No reference implementation is
 * needed here; each property compares this engine with itself.
 *
 *   PROPERTY_CASES=2000 PROPERTY_SEED=7 node --test test/property/engine.test.ts
 *
 * The default (150 generated cases) takes a couple of seconds. There is no
 * "parse, print, parse again" property because the package has no printer.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_EVENT_SCHEMA, DogwoodError, Engine, parseTrace, type Decision, type Event, type Options, type Outcome } from '../../src/index.ts';
import { parseEventSchema } from '../../src/schema.ts';
import type { Case } from '../differential/case.ts';
import { generateCase } from '../differential/gen.ts';
import { engineOptions, isMonotone } from '../differential/ours.ts';
import { Rng } from '../differential/prng.ts';

const CASES = Number(process.env['PROPERTY_CASES'] ?? 150);
const SEED = process.env['PROPERTY_SEED'] ?? '1';

interface Loaded { c: Case; options: Options; events: Event[] }

/** The generated cases this engine loads, with a trace in time order (the default engine refuses anything else). */
const loaded: Loaded[] = [];
let generated = 0;
for (let i = 0; i < CASES; i++) {
  const c = generateCase(`property-${SEED}`, i);
  generated++;
  let events: Event[];
  const options = engineOptions(c, { onPolicyError: 'deny' });
  try {
    new Engine(options);
    events = parseTrace(c.trace.join('\n'));
  } catch (e) {
    if (e instanceof DogwoodError) continue;
    throw e;
  }
  if (!isMonotone(events) || !events.length) continue;
  loaded.push({ c, options, events });
}

const run = (options: Options, events: readonly Event[]): Outcome[] => {
  const e = new Engine(options);
  return events.map((ev) => e.process(ev));
};
const decisions = (out: Outcome[]): (Decision | undefined)[] => out.map((o) => o.decision);
const show = (l: Loaded) => `${l.c.id}\n${l.c.statements.join('\n')}`;
const kindsOf = (l: Loaded) => parseEventSchema(l.c.eventSchema ?? DEFAULT_EVENT_SCHEMA);

test('the generator gives the properties something to chew on', () => {
  assert.equal(generated, CASES);
  assert.ok(loaded.length >= CASES * 0.4, `only ${loaded.length} of ${CASES} generated cases load and have a trace in time order`);
  let allows = 0, denies = 0;
  for (const l of loaded) for (const d of decisions(run(l.options, l.events))) { if (d?.allowed) allows++; else if (d) denies++; }
  assert.ok(allows > CASES / 4 && denies > CASES / 4, `${allows} ALLOW and ${denies} DENY decisions: too one-sided to prove much`);
});

test('determinism: the same events give the same outcomes, every time', () => {
  for (const l of loaded) {
    const first = run(l.options, l.events);
    assert.deepEqual(run(l.options, l.events), first, show(l));
    // And from a fresh parse of the same text: nothing depends on object identity.
    assert.deepEqual(run({ ...l.options }, parseTrace(l.c.trace.join('\n'))), first, show(l));
  }
});

test('an erroring policy denies by default, and changes nothing else', () => {
  // `skip` is Cedar's rule (an erroring policy is ignored). The default must be: same decision when nothing
  // errored, and a deny determined by no rule when anything did.
  let erroring = 0;
  for (const l of loaded) {
    const strict = decisions(run(l.options, l.events));
    const lenient = decisions(run({ ...l.options, onPolicyError: 'skip' }, l.events));
    strict.forEach((d, i) => {
      const s = lenient[i];
      assert.equal(d === undefined, s === undefined, show(l));
      if (!d || !s) return;
      if (s.errors.length) {
        erroring++;
        assert.equal(d.allowed, false, `event ${i} of ${show(l)}`);
        assert.deepEqual(d.rules, [], `event ${i} of ${show(l)}`);
        assert.ok(d.errors.length > 0);
      } else assert.deepEqual(d, s, `event ${i} of ${show(l)}`);
    });
  }
  if (CASES >= 150) assert.ok(erroring > 0, 'no generated decision had an evaluation error');
});

test('forbid always wins: adding a forbid never allows more, and an unconditional forbid denies everything', () => {
  for (const l of loaded) {
    const before = decisions(run(l.options, l.events));
    const all = decisions(run({ ...l.options, policies: `${l.options.policies}\nforbid (principal, action, resource);` }, l.events));
    all.forEach((d, i) => { if (d) assert.equal(d.allowed, false, `event ${i} of ${show(l)}`); });
    // Every permit turned into a forbid of the same condition, one at a time, in both error modes.
    l.c.statements.forEach((statement, k) => {
      if (!/^\s*(@[^\n]*\n|\/\/[^\n]*\n|\s)*permit\b/.test(statement)) return;
      const flipped = [...l.c.statements, statement.replace(/\bpermit\b/, 'forbid')].join('\n');
      for (const onPolicyError of ['deny', 'skip'] as const) {
        const base = onPolicyError === 'deny' ? before : decisions(run({ ...l.options, onPolicyError }, l.events));
        const after = decisions(run({ ...l.options, onPolicyError, policies: flipped }, l.events));
        after.forEach((d, i) => {
          if (!d) return;
          assert.ok(!d.allowed || base[i]?.allowed, `statement ${k} as a forbid allowed event ${i} (${onPolicyError}) of ${show(l)}`);
          // Wherever the permit was a reason to allow, its forbid twin must now deny.
          if (base[i]?.allowed && base[i]!.rules.includes(policyIndex(l.c, k))) assert.equal(d.allowed, false, `statement ${k} of ${show(l)}`);
        });
      }
    });
  }
});
/** The index of statement `k` among the policies (macro definitions are statements but not policies). */
const policyIndex = (c: Case, k: number): number => c.statements.slice(0, k).filter((s) => !/^\s*(\/\/[^\n]*\n|\s)*def\b/.test(s)).length;

test('adding a permit never denies more, when erroring policies are skipped', () => {
  for (const l of loaded) {
    const options: Options = { ...l.options, onPolicyError: 'skip' };
    const before = decisions(run(options, l.events));
    const after = decisions(run({ ...options, policies: `${l.options.policies}\npermit (principal, action, resource);` }, l.events));
    after.forEach((d, i) => {
      if (!d) return;
      assert.ok(d.allowed || !before[i]?.allowed, `event ${i} of ${show(l)}`);
      // The only thing that can still deny is a forbid.
      if (!d.allowed && !d.errors.length) assert.ok(d.rules.length > 0, `event ${i} of ${show(l)} is denied by no rule`);
    });
  }
});

test('events for other partition keys never change a key\'s decisions', () => {
  // With the built-in event schema every kind pins `callerPrincipal`, so history is kept per principal.
  let keys = 0, mixed = 0;
  for (const l of loaded) {
    if (l.c.eventSchema !== undefined) continue;
    const key = (ev: Event): string | undefined => { const v = ev.logged.get('callerPrincipal'); return typeof v === 'object' && v.k === 'entity' ? `${v.type}::${v.id}` : undefined; };
    const full = run(l.options, l.events);
    const seen = new Set(l.events.map(key).filter((k): k is string => k !== undefined));
    if (seen.size > 1) mixed++;
    for (const k of seen) {
      keys++;
      const mine = l.events.map((ev, i) => ({ ev, i })).filter(({ ev }) => key(ev) === k);
      const alone = run(l.options, mine.map((m) => m.ev));
      alone.forEach((o, j) => assert.deepEqual(o, full[mine[j]!.i], `key ${k}, event ${mine[j]!.i} of ${show(l)}`));
    }
  }
  if (CASES >= 150) assert.ok(mixed > 0 && keys > mixed, `${mixed} traces with more than one key`);
});

test('history older than every window never changes a decision', () => {
  // The whole trace, replayed a second time a long while later: the first pass is out of reach of any
  // window (windows are capped by max_window, a day unless the schema says otherwise; nesting adds them up).
  const FAR = 4_000_000_000;
  let checked = 0;
  for (const l of loaded) {
    const last = l.events[l.events.length - 1]!.ts;
    if (!Number.isSafeInteger(last + 2 * FAR) || kindsOf(l).maxWindow * 40 > FAR) continue;
    // `tp` binds an event's position, and a policy may compare positions with constants: positions shift here.
    if (/\btp\s*\(/.test(`${l.options.policies}\n${l.c.macros ?? ''}`)) continue;
    checked++;
    const alone = run(l.options, l.events);
    const later = l.events.map((ev) => ({ ...ev, ts: ev.ts + last + FAR }));
    const both = run(l.options, [...l.events, ...later]);
    assert.deepEqual(both.slice(0, l.events.length), alone, show(l));
    assert.deepEqual(both.slice(l.events.length), alone, `second pass of ${show(l)}`);
  }
  assert.ok(checked >= loaded.length / 4, `only ${checked} of ${loaded.length} cases were usable`);
});

test('dropping history past max_horizon gives the same decisions as keeping it', () => {
  // Eviction happens only when time is monotonic; with `monotonicTime: false` everything is kept.
  // On a trace in time order the two settings may differ in nothing else.
  let declared = 0, evicting = 0;
  for (const l of loaded) {
    const horizon = kindsOf(l).maxHorizon;
    if (!horizon) continue;
    declared++;
    if (l.events.some((ev) => ev.ts - l.events[0]!.ts > horizon)) evicting++;
    assert.deepEqual(run(l.options, l.events), run({ ...l.options, monotonicTime: false }, l.events), show(l));
  }
  if (CASES >= 150) assert.ok(declared > 0 && evicting > 0, `${declared} cases declare max_horizon, ${evicting} have a trace longer than it`);
});

test('a rejected history-only event changes no decision when gaps are only reported, and by default denies what follows on its key and nothing else', () => {
  let inserted = 0, gapDenials = 0;
  for (const [n, l] of loaded.entries()) {
    const rng = new Rng(`property-${SEED}:reject:${n}`);
    const schema = kindsOf(l);
    const history = l.events.filter((ev) => schema.kinds.has(ev.kind) && !schema.kinds.get(ev.kind)!.decision);
    const source = history.length ? history : l.events;
    // Broken copies of real events: an undeclared field, a missing field, a field of the wrong type.
    const broken = (at: number): Event => {
      const ev = rng.pick(source);
      const logged = new Map(ev.logged);
      const fault = rng.int(3);
      if (fault === 0 || !logged.size) logged.set('no_such_field', 'x');
      else if (fault === 1) logged.delete(rng.pick([...logged.keys()]));
      else logged.set(rng.pick([...logged.keys()]), { k: 'set', items: [{ k: 'set', items: [true] }] });
      // A history-only kind, so that the engine has no decision to make about it.
      const kind = history.length ? ev.kind : [...schema.kinds].find(([, k]) => !k.decision)?.[0];
      return { ...ev, ...(kind ? { kind } : {}), logged, ts: l.events[Math.max(0, at - 1)]!.ts };
    };
    // Conformance does not depend on what came before, so a fresh engine says whether a candidate is rejected.
    // One that is accepted is ordinary history, and one that gets a decision is a request: neither belongs here.
    const probe = new Engine(l.options);
    const rejected = (ev: Event): boolean => { const o = probe.process(ev); return !o.recorded && !o.decision; };
    const withNoise: Event[] = [];
    const original: number[] = [];
    l.events.forEach((ev, i) => {
      if (rng.chance(0.5)) { const b = broken(i); if (rejected(b)) withNoise.push(b); }
      original.push(withNoise.length);
      withNoise.push(ev);
    });
    const clean = run(l.options, l.events);
    const noisy = run(l.options, withNoise);
    noisy.forEach((o, i) => { if (!original.includes(i)) assert.deepEqual({ recorded: o.recorded, decision: o.decision }, { recorded: false, decision: undefined }, show(l)); });
    inserted += withNoise.length - l.events.length;
    original.forEach((at, i) => assert.deepEqual(noisy[at], clean[i], `event ${i} of ${show(l)}`));
    // The default (`onHistoryGap: 'deny'`): the refused event opens a gap on its key, and every later decision
    // on that key is a deny that says so. A decision that is not such a deny is the one made without the gap.
    assert.equal(l.options.onHistoryGap, 'report');
    run({ ...l.options, onHistoryGap: 'deny' }, withNoise).forEach((o, i) => {
      if (o.decision?.code === 'history-gap') { assert.equal(o.decision.allowed, false, show(l)); gapDenials++; return; }
      assert.deepEqual(o.decision, noisy[i]!.decision, `event ${i} of ${show(l)}`);
    });
  }
  if (CASES >= 150) assert.ok(inserted > 50, `only ${inserted} rejected events were inserted`);
  if (CASES >= 150) assert.ok(gapDenials > 20, `only ${gapDenials} decisions were denied for a history gap`);
});

test('the history cap and the step budget fail closed', () => {
  let full_ = 0;
  for (const l of loaded.slice(0, 40)) {
    const full = run(l.options, l.events);
    // A cap of two events for each partition key. Until the cap first refuses an event the two runs have one
    // history and answer alike; from then on nothing is dropped to make room, so no decision is allowed
    // without its event entering history, and a key that is full records nothing more.
    const capped = run({ ...l.options, historyLimit: 2, monotonicTime: false }, l.events);
    let diverged = false;
    capped.forEach((o, i) => {
      if (!diverged && o.recorded === full[i]!.recorded) { assert.deepEqual(o, full[i], `event ${i} of ${show(l)}`); return; }
      if (!diverged) { assert.equal(o.recorded, false, `event ${i} of ${show(l)}`); assert.match(o.reason ?? '', /history is full/, `event ${i} of ${show(l)}`); full_ += 1; }
      diverged = true;
      if (o.decision?.allowed) assert.equal(o.recorded, true, `event ${i} of ${show(l)}: allowed, and not in history`);
      if (!o.recorded && o.decision) assert.equal(o.decision.allowed, false, `event ${i} of ${show(l)}`);
    });
    // A budget of one step: a decision either does not need the temporal engine (and is unchanged) or is a deny.
    run({ ...l.options, stepBudget: 1 }, l.events).forEach((o, i) => {
      if (!o.decision || !full[i]!.decision) return;
      if (o.decision.allowed) assert.equal(full[i]!.decision!.allowed, true, `event ${i} of ${show(l)}`);
    });
  }
  assert.ok(full_ > 0, 'no trace ever filled a key');
});
