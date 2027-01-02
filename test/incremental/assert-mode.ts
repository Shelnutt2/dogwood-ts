/**
 * Run by incremental.test.ts, once in assert mode (test/assert-incremental.ts
 * loaded first) and once without: one decision from an index that is wrong in a way the evaluator
 * cannot see (it is the index of a history in which the approval was for
 * another invoice; the same kinds of events at the same positions). Prints
 * the outcome.
 */
import { Engine, MemoryStore, type HistoryStore } from '../../src/index.ts';
import type { KeyIndex } from '../../src/history-index.ts';
import { approved, base, pay } from '../store-fixtures.ts';

const inner = new MemoryStore();
const store: HistoryStore = {
  record: (request) => inner.record({
    ...request,
    decide: request.decide && ((window, ev) => {
      const events = window.events.slice(window.start).map((e) => (e.action === 'Approve' ? approved(e.ts, 'a', 'another-invoice') : e));
      const index = window.index && (window.index as KeyIndex).indexer.build(events);
      return request.decide!(index ? { ...window, index } : window, ev);
    }),
  }),
};
const engine = new Engine({ ...base, store });
engine.process(approved(0, 'a'));
console.log(JSON.stringify(engine.process(pay(1, 'a', 1))));
