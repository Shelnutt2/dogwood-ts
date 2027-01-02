import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Engine, parseTrace } from '../src/index.ts';
import { CASES, compare, recorded } from './reference-differential.ts';

test('the reference and this implementation decide the recorded fail-closed and name-resolution cases alike', () => {
  const want = recorded();
  assert.deepEqual(Object.keys(want.outputs).sort(), CASES.map((c) => c.name).sort(), 'the recording has exactly the cases (re-record with DOGWOOD_BIN and --record)');
  const byDesign: string[] = [];
  for (const c of CASES) {
    const r = compare(c, want.outputs[c.name]);
    if (c.differsByDesign === undefined) assert.equal(r.ours, r.reference, c.name);
    else {
      // A deliberate difference is held to both sides: what the reference printed, and what we print instead.
      assert.equal(r.verdict, 'by design', `${c.name}: reference printed\n${r.reference}\nours\n${r.ours}`);
      byDesign.push(c.name);
    }
  }
  // The `unordered:` group is a key whose own timestamps go backwards, which only `monotonicTime: false` takes.
  const unordered = byDesign.filter((name) => name.startsWith('unordered: '));
  assert.deepEqual(byDesign.filter((name) => !name.startsWith('unordered: ')), [
    'names: where the built-in of that name is then not accepted',
    'time: a response stamped one second behind its own key\'s last event',
    'trace: ts 2^53',
    'trace: ts 2^53+1',
    'unreadable: a response that logs unreadable text is refused',
  ]);
  // There the two differ only for `previous` and `since`, only where every kind is pinned (so the pin is
  // the partition key), and never on a trace in time order: 52 of the group's 180 cases.
  assert.equal(CASES.filter((c) => c.name.startsWith('unordered: ')).length, 180);
  assert.equal(unordered.length, 52);
  for (const name of unordered) {
    assert.match(name, /^unordered: (previous|since), (principal pin|resource pin|principal and resource pins|context pin): /, name);
    assert.doesNotMatch(name, /in order/, name);
  }
  // Under the defaults none of it arises. An event stamped behind its key's last is refused (a deny, and it
  // is not in history, so what follows it is no longer the reference's trace); a trace with no such event
  // is decided as the reference decides it, out of order across keys or not.
  let whole = 0, refusing = 0;
  for (const c of CASES.filter((x) => x.name.startsWith('unordered: '))) {
    const engine = new Engine({ policies: c.policies, schema: c.schema, ...(c.eventSchema === undefined ? {} : { eventSchema: c.eventSchema }) });
    const reference = [...want.outputs[c.name]!.matchAll(/\(time point \d+\): (ALLOW|DENY)/g)].map((m) => m[1]);
    const events = parseTrace(c.trace.join('\n'));
    assert.equal(reference.length, events.length, c.name);
    let refused = false;
    events.forEach((ev, n) => {
      if (refused) return;
      const o = engine.process(ev);
      if (o.recorded) return assert.equal(o.decision!.allowed ? 'ALLOW' : 'DENY', reference[n], `${c.name}: event at ${ev.ts}`);
      refused = true;
      assert.equal(o.decision!.allowed, false);
      assert.match(o.reason!, /timestamp went backwards/, c.name);
    });
    if (refused) refusing++; else whole++;
    if (c.differsByDesign) assert.ok(refused, `${c.name}: differs from the reference only on a trace the defaults refuse`);
  }
  assert.deepEqual([whole, refusing], [54, 126]);
});

const schema = `
namespace App {
  entity User = { team?: String };
  entity Doc;
  action "Read", "Write" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String } } };
}`;
const policies = `permit (principal, action, resource);
forbid (principal, action == App::Action::"Write", resource) when temporal { formerly within 1h App::Action::"Read"::request{} };`;
const line = (ts: number, action: string, extra = '', context = 'input: { document: "d" }') =>
  `@${ts} scope(principal: App::User::"alice", resource: App::Doc::"d1") ${extra} request_context(${context}) App::Action::"${action}"::request(input: { document: "d" }, callerPrincipal: App::User::"alice", callerResource: App::Doc::"d1", requestId: "r${ts}")`;
const event = (text: string) => parseTrace(text)[0]!;

test('supplied entities that do not conform deny the decision, and the attempt stays in history', () => {
  const engine = new Engine({ policies, schema });
  const bad = engine.process(event(line(0, 'Read', 'entities(App::User::"alice": { team: 5 })')));
  assert.deepEqual(bad, { recorded: true, decision: { allowed: false, rules: [], errors: ['entity conformance: entity does not conform to the schema'] } });
  // The Read was attempted, so the forbid on a later Write applies.
  assert.deepEqual(engine.process(event(line(10, 'Write'))).decision, { allowed: false, rules: [1], errors: [] });
});

test('a request that does not conform to the action schema denies, and the attempt stays in history', () => {
  const engine = new Engine({ policies, schema });
  const bad = engine.process(event(line(0, 'Read', '', 'input: { document: "d" }, extra: 1')));
  assert.equal(bad.recorded, true);
  assert.deepEqual(bad.decision?.errors, ['nonconforming request: the context of `App::Action::"Read"` has the attribute `extra`, which its type `{ input: { document: String } }` does not declare']);
  assert.equal(engine.process(event(line(10, 'Write'))).decision?.allowed, false);
});

test('a decision event that does not conform to the event schema denies and is not recorded', () => {
  const engine = new Engine({ policies, schema });
  const bad = engine.process(event(line(0, 'Read').replace('input: { document: "d" }, caller', 'input: { document: 5 }, caller')));
  assert.equal(bad.recorded, false);
  assert.deepEqual(bad.decision, { allowed: false, rules: [], errors: ['nonconforming decision event: field input.document has the wrong type'] });
  assert.equal(engine.process(event(line(10, 'Write'))).decision?.allowed, true);
});

test('an entity map built by hand is held to the same checks', () => {
  const engine = new Engine({ policies, schema });
  const ev = event(line(0, 'Read'));
  ev.entities.set('not a uid', { attrs: new Map(), parents: [] });
  assert.deepEqual(engine.process(ev).decision?.errors, ['entity conformance: entity does not conform to the schema']);
  const cyclic = event(line(1, 'Read'));
  cyclic.entities.set('App::Doc::"a"', { attrs: new Map(), parents: [{ type: 'App::Doc', id: 'a' }] });
  assert.equal(engine.process(cyclic).decision?.allowed, false);
});
