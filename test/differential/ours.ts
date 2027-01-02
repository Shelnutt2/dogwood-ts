/** Runs dogwood-ts on a case, in process, and reduces the result to the shared `Outcome` shape. */
import { DEFAULT_EVENT_SCHEMA, DogwoodError, Engine, parseTrace, type Options } from '../../src/index.ts';
import { parseEventSchema } from '../../src/schema.ts';
import type { Event } from '../../src/trace.ts';
import { policyText, traceText, type Case, type Outcome, type Rejected, type Verdict } from './case.ts';

export interface OursOptions {
  /** `skip` compares like for like with the reference CLI (Cedar's rule); `deny` is this engine's default. */
  onPolicyError: 'skip' | 'deny';
  /** Force `monotonicTime` (default: on when the trace's timestamps never go backwards, else off, as the CLI accepts any order). */
  monotonicTime?: boolean;
  stepBudget?: number;
  /** `report` (default here) is the reference's behaviour; `deny` is this engine's default. */
  onHistoryGap?: 'report' | 'deny';
  /** Leave `historyLimit` and `stepBudget` at the engine's defaults, instead of raising them out of the way. */
  defaultLimits?: boolean;
}

/** Limits raised so the comparison is about semantics, not about this engine's caps. */
const HISTORY_LIMIT = 1_000_000;
const STEP_BUDGET = 50_000_000;

export function engineOptions(c: Case, o: OursOptions): Options {
  return {
    policies: policyText(c),
    schema: c.schema,
    ...(c.eventSchema !== undefined ? { eventSchema: c.eventSchema } : {}),
    ...(c.macros !== undefined ? { macros: c.macros } : {}),
    onPolicyError: o.onPolicyError,
    ...(o.defaultLimits ? {} : { historyLimit: HISTORY_LIMIT, stepBudget: o.stepBudget ?? STEP_BUDGET }),
    // The reference reports a refused history-only event and carries on; this engine's default locks the key.
    onHistoryGap: o.onHistoryGap ?? 'report',
  };
}

export const isMonotone = (events: Event[]): boolean => events.every((e, i) => i === 0 || e.ts >= events[i - 1]!.ts);

/** An exception that is not a DogwoodError is a bug in this engine, and is reported as `error`. */
const failure = (stage: string, e: unknown): Outcome =>
  ({ kind: 'error', message: `${stage}: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}` });

export function oursOutcome(c: Case, o: OursOptions): Outcome {
  let options: Options;
  try {
    options = engineOptions(c, o);
    new Engine(options);
  } catch (e) {
    if (e instanceof DogwoodError) return { kind: 'reject', stage: 'validation', codes: [], messages: [e.message] };
    return failure('load', e);
  }
  let events: Event[];
  try { events = parseTrace(traceText(c)); } catch (e) {
    if (e instanceof DogwoodError) return { kind: 'trace-error', message: e.message };
    return failure('trace', e);
  }
  try {
    const engine = new Engine({ ...options, monotonicTime: o.monotonicTime ?? isMonotone(events) });
    const verdicts: Verdict[] = [];
    const rejected: Rejected[] = [];
    const kinds = parseEventSchema(c.eventSchema ?? DEFAULT_EVENT_SCHEMA).kinds;
    events.forEach((ev, position) => {
      const out = engine.process(ev);
      // Deliberate difference: an event of an undeclared kind gets a deny decision here (fail closed);
      // the reference reports it as a rejected event with no verdict. Compared as a rejection.
      if (!kinds.has(ev.kind)) {
        if (out.recorded || out.decision?.allowed !== false) throw new Error('an event of an undeclared kind was recorded or allowed');
        rejected.push({ position, reason: out.reason ?? '' });
      } else if (out.decision) {
        verdicts.push({ position, timestamp: String(ev.ts), allow: out.decision.allowed, rules: [...out.decision.rules].sort((a, b) => a - b), errors: out.decision.errors,
          ...(out.decision.code !== undefined ? { code: out.decision.code } : {}) });
      } else if (!out.recorded) rejected.push({ position, reason: out.reason ?? '' });
    });
    const bare = `${policyText(c)}\n${c.macros ?? ''}`.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    const notes = {
      // A policy reads an attribute of the request's principal or resource (`principal.dept`).
      scopeTerms: /\b(principal|resource)\s*\.\s*[A-Za-z_]/.test(bare),
      nonMonotone: !isMonotone(events),
      // The engine keeps one history per key when every event kind shares a pin (a private field: read for this note only).
      partitioned: ((engine as unknown as { partition: unknown[] }).partition ?? []).length > 0,
      positional: /\b(previous|since)\b/.test(bare),
    };
    return { kind: 'accept', verdicts, rejected, notes };
  } catch (e) {
    return failure('replay', e);
  }
}
