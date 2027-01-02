// Copied into an empty project by scripts/pack-check.mjs and type-checked with
// `tsc --strict` against the declarations shipped in the tarball. It is never
// run. It must not import anything except `dogwood-ts`.
import { CedarEvaluationError, DEFAULT_EVENT_SCHEMA, DEFAULT_HISTORY_LIMIT, DEFAULT_MAX_BYTES, DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_EVENTS, DEFAULT_MAX_PENDING_BYTES, DEFAULT_MAX_WINDOW_BYTES, DogwoodError, Engine, EngineLimitError, MAX_GAP_CAUSE_LENGTH, MAX_KEY_LENGTH, MAX_TRACE_LINE_LENGTH, MemoryStore, STORE_WIDE, decimal, entity, estimateBytes, long, parseTrace, parseTraceLine } from 'dogwood-ts';
import type { Decision, EntityUid, Event, GapFilter, HistoryGap, LimitCode, MemoryPruneOptions, MemoryStoreOptions, Options, Outcome, PruneResult, Value } from 'dogwood-ts';
import type { ProviderCallInfo, ProviderData, ProviderDecimal, ProviderFunction, ProviderImplementation, ProviderMethod, ProviderOptions } from 'dogwood-ts';

const options: Options = { policies: '', schema: '', eventSchema: DEFAULT_EVENT_SCHEMA };
const engine: Engine = new Engine(options);
const event: Event = parseTraceLine('');
const events: Event[] = parseTrace('');
const outcome: Outcome = await engine.process(event);
const decision: Decision | undefined = outcome.decision;
const allowed: boolean = decision?.allowed === true;
const principal: EntityUid | undefined = event.principal;
const values: Value[] = [entity('Ops::Agent', 'a'), long(1n)];
const error: Error = new DogwoodError('x');

// Information providers: the whole interface is usable from the shipped declarations.
const score: ProviderDecimal = decimal('0.25');
const evaluate: ProviderFunction = async (args: readonly ProviderData[], info: ProviderCallInfo) => {
  const signal: AbortSignal = info.signal;
  return { score, first: args[0] ?? null, aborted: signal.aborted, budget: BigInt(info.timeoutMs) };
};
const above: ProviderMethod = (input, args) => input !== null && args.length === 1;
const implementation: ProviderImplementation = { evaluate, methods: { above }, timeoutMs: 500 };
const providers: ProviderOptions = { declarations: { availableProviders: {} }, implementations: { 'Risk::Score': implementation }, timeoutMs: 2000, evaluation: 'all' };
const withProviders: Options = { ...options, providers };
const later: Promise<Outcome> = new Engine(withProviders).processAsync(event);
const warnings: readonly string[] = engine.warnings;
// @ts-expect-error -- a provider cannot return a Date: only plain data crosses the boundary.
const wrong: ProviderFunction = () => new Date();

// Limits, refusals and history gaps.
const caps: MemoryStoreOptions = { maxEvents: DEFAULT_MAX_EVENTS, maxBytes: DEFAULT_MAX_BYTES };
const refusals: string[] = [];
const bounded: Options = {
  ...options,
  store: new MemoryStore(caps),
  historyLimit: DEFAULT_HISTORY_LIMIT, maxEventBytes: DEFAULT_MAX_EVENT_BYTES, maxWindowBytes: DEFAULT_MAX_WINDOW_BYTES,
  maxPendingPerKey: 1000, maxPending: 10_000, maxPendingBytes: DEFAULT_MAX_PENDING_BYTES,
  onHistoryGap: 'deny',
  onRefused: (refused: Event, reason: string, result: Outcome): void => { refusals.push(`${refused.kind}: ${reason}${result.gap ? ` (gap on ${result.gap.key})` : ''}`); },
};
const guarded: Engine = new Engine(bounded);
const code: LimitCode | undefined = decision?.code;
const gapDenied: boolean = code === 'history-gap';
const opened: HistoryGap | undefined = outcome.gap;
const unrecorded: { key: string; cause: string; error: string; pending?: true; held?: true } | undefined = outcome.gapError;
const everyKey: boolean = opened?.storeWide === true && opened.key === STORE_WIDE && (opened.at === undefined || opened.cause.length <= MAX_GAP_CAUSE_LENGTH + 3);
const longestLine: number = MAX_TRACE_LINE_LENGTH;
const key: string | undefined = guarded.keyOf(event);
const open: HistoryGap[] = guarded.gaps();
const one: HistoryGap | null = guarded.gap(key ?? '');
const cleared: HistoryGap | null = guarded.acknowledgeGap(key ?? '');
const byCause: GapFilter = { cause: 'field ' };
const sameOne: HistoryGap | null = one && guarded.acknowledgeGap(one.key, one);
const sameOnes: number = guarded.acknowledgeGaps({ seen: open });
const lostKey: string | undefined = outcome.lostKey;
const several: number = guarded.acknowledgeGaps(byCause) + guarded.acknowledgeGaps();
// @ts-expect-error -- a filter names a cause or the gaps seen: one that names nothing would read as every gap.
const nothing: GapFilter = {};
const alarming: boolean = outcome.storeWideGap === true || outcome.storeFull === true;
const clearsAt: number | undefined = cleared?.clearsAt;
const sweep: MemoryPruneOptions = { dropEmptyKeys: true };
const pruned: PruneResult = guarded.prune(0, sweep);
const lockedOut: number = pruned.gapOnlyKeys ?? 0;
const longKey: boolean = (key ?? '').length > MAX_KEY_LENGTH;
const size: number = estimateBytes(event);
const limit: Error = new EngineLimitError('step-budget', 'x');
const skippable: Error = new CedarEvaluationError('x');
// @ts-expect-error -- a gap is denied or reported; there is no third setting.
const ignoring: Options = { ...options, onHistoryGap: 'ignore' };
// @ts-expect-error -- a Long is built from a bigint.
const narrow: Value = long(1);

// @ts-expect-error -- `policies` must be a string; the declarations are strict enough to say so.
const bad: Options = { policies: 1, schema: '' };

export { alarming, allowed, bad, clearsAt, error, events, everyKey, lockedOut, longKey, longestLine, lostKey, sameOne, sameOnes, gapDenied, ignoring, later, limit, narrow, nothing, one, open, opened, principal, pruned, several, size, skippable, unrecorded, values, warnings, wrong };
