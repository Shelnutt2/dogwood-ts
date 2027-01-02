/** Compares the reference's outcome with ours and classifies the pair. */
import type { Outcome, Verdict } from './case.ts';

export type Class =
  | 'agree'
  | 'verdict-disagree'
  | 'accept-reject-disagree'
  /** dogwood-ts threw something that is not a DogwoodError. Always a bug. */
  | 'ours-crash'
  | 'reference-error'
  /** The reference could not parse the generated trace: the generator's fault, not a finding. */
  | 'generator-invalid'
  /** A difference that is documented and deliberate (see docs/testing.md); never counted as agreement. */
  | 'known-difference';

export interface Comparison {
  class: Class;
  detail: string;
  /** Which documented difference, for `known-difference`. */
  known?: string;
  /** Both sides loaded the policy set and replayed the trace. */
  bothAccept: boolean;
  bothReject: boolean;
  /** Reference verdict counts, when it accepted. */
  allows: number;
  denies: number;
  /** Decisions where the reference reported an evaluation error. */
  erroring: number;
  /**
   * Decisions that this engine's defaults deny for an open history gap and that it decides as the
   * reference does under `onHistoryGap: 'report'`. Counted, and the only way the default pass may differ.
   */
  gapDenials: number;
  /**
   * Decisions that this engine's default step budget denies and that it decides as the reference does with
   * the budget raised. The reference has no budget: each is a finding to report, and is never agreement.
   */
  budgetDenials: number;
}

export interface CompareOptions {
  /** Count the documented known differences as disagreements. */
  strict: boolean;
}

/**
 * The one documented verdict difference: a decision this engine denies with the code
 * `unordered-history`, whatever the reference decides. It takes a trace whose timestamps go
 * backwards, an event schema that pins a field on every kind (so history is per key) and a
 * policy using `previous` or `since`; such a denial anywhere else is a disagreement. Every
 * other decision of the trace must still agree. See docs/testing.md.
 */
export const UNORDERED_HISTORY = 'unordered-history: backwards timestamps + a pin on every kind + previous/since (this engine denies)';
const unordered = (v: Verdict): boolean => v.code === 'unordered-history' && !v.allow && v.rules.length === 0;

const base = (ref: Outcome): Pick<Comparison, 'bothAccept' | 'bothReject' | 'allows' | 'denies' | 'erroring' | 'gapDenials' | 'budgetDenials'> => ({
  gapDenials: 0,
  budgetDenials: 0,
  bothAccept: false,
  bothReject: false,
  allows: ref.kind === 'accept' ? ref.verdicts.filter((v) => v.allow).length : 0,
  denies: ref.kind === 'accept' ? ref.verdicts.filter((v) => !v.allow).length : 0,
  erroring: ref.kind === 'accept' ? ref.verdicts.filter((v) => v.errors.length > 0).length : 0,
});

const show = (v: Verdict | undefined): string =>
  v ? `@${v.timestamp} ${v.allow ? 'ALLOW' : 'DENY'} rules=[${v.rules.join(',')}]${v.errors.length ? ` errors=${JSON.stringify(v.errors).slice(0, 200)}` : ''}` : '(no verdict)';

/** The first difference between two verdict streams, or null. Decisions of ours that `skip` picks are not compared. */
export function firstDifference(ref: Verdict[], ours: Verdict[], skip: (v: Verdict) => boolean = () => false): string | null {
  const n = Math.max(ref.length, ours.length);
  for (let i = 0; i < n; i++) {
    const a = ref[i], b = ours[i];
    if (!a || !b) return `decision ${i}: reference ${show(a)}; ours ${show(b)} (reference has ${ref.length} decisions, ours ${ours.length})`;
    if (skip(b)) continue;
    const same = String(a.timestamp) === String(b.timestamp) && a.allow === b.allow
      && a.rules.join(',') === b.rules.join(',') && (a.errors.length > 0) === (b.errors.length > 0);
    if (!same) return `decision ${i}: reference ${show(a)}; ours ${show(b)}`;
  }
  return null;
}

/** What `dogwood-ops`'s `fail_closed` (the bindings' rule) makes of the CLI's verdicts: any error is a deny by no rule. */
export const failClosed = (verdicts: Verdict[]): Verdict[] =>
  verdicts.map((v) => (v.errors.length ? { ...v, allow: false, rules: [] } : v));

/**
 * What this engine's defaults may change, and nothing else: a decision denied with the code
 * `history-gap` where the pass under `onHistoryGap: 'report'` decided it, and one denied with the
 * code `step-budget` where the pass with the budget raised decided it. Returns the number of each,
 * or the first difference of any other kind.
 */
export function gapDifference(report: Verdict[], strict: Verdict[]): { denials: number; budget: number } | { diff: string } {
  if (report.length !== strict.length) return { diff: `${report.length} decisions under onHistoryGap 'report', ${strict.length} under the default` };
  let denials = 0, budget = 0;
  for (let i = 0; i < report.length; i++) {
    const a = report[i]!, b = strict[i]!;
    if (b.code === 'history-gap' && !b.allow && a.code !== 'history-gap') { denials++; continue; }
    if (b.code === 'step-budget' && !b.allow && a.code !== 'step-budget') { budget++; continue; }
    const same = String(a.timestamp) === String(b.timestamp) && a.allow === b.allow && a.rules.join(',') === b.rules.join(',') && (a.errors.length > 0) === (b.errors.length > 0);
    if (!same) return { diff: `decision ${i}: under onHistoryGap 'report' ${show(a)}; under the default ${show(b)}${b.code ? ` code=${b.code}` : ''}` };
  }
  return { denials, budget };
}

/**
 * Three runs of this engine against one of the reference:
 *
 * - `ours`: `onPolicyError: 'skip'` (Cedar's rule, which is what the CLI reports) and
 *   `onHistoryGap: 'report'` (the reference's behaviour): equal to the reference's verdicts as printed;
 * - `oursDefault`: `onPolicyError` at its default, still `onHistoryGap: 'report'`: equal to the
 *   reference's verdicts after its own fail-closed rule;
 * - `oursStrict`: every default, the limits included: may differ from `oursDefault` only by `history-gap`
 *   denials, which are by design, and by `step-budget` denials, which are counted as findings.
 */
export function compare(ref: Outcome, ours: Outcome, oursDefault: Outcome | null, o: CompareOptions, oursStrict: Outcome | null = null): Comparison {
  const b = base(ref);
  if (ours.kind === 'error') return { ...b, class: 'ours-crash', detail: ours.message };
  if (oursDefault?.kind === 'error') return { ...b, class: 'ours-crash', detail: `default mode: ${oursDefault.message}` };
  if (oursStrict?.kind === 'error') return { ...b, class: 'ours-crash', detail: `with every default: ${oursStrict.message}` };
  if (ref.kind === 'error') return { ...b, class: 'reference-error', detail: ref.message };
  if (ref.kind === 'trace-error') {
    // The reference validated the policy set and then could not read the trace. Only a trace this engine
    // refuses too is the generator's fault; reading a line the reference refuses would be leniency, and
    // refusing a policy set the reference validated is a disagreement like any other.
    if (ours.kind === 'trace-error') return { ...b, class: 'generator-invalid', detail: `reference cannot parse the trace: ${ref.message} (ours rejects it too)` };
    if (ours.kind === 'reject') return { ...b, class: 'accept-reject-disagree', detail: `reference validates the policy set (then cannot parse the trace: ${ref.message}); ours rejects: ${ours.messages[0] ?? ''}` };
    return { ...b, class: 'accept-reject-disagree', detail: `reference cannot parse the trace: ${ref.message}; ours reads it` };
  }
  if (ref.kind === 'reject') {
    const why = `reference rejects (${ref.stage}${ref.codes.length ? ' ' + [...new Set(ref.codes)].join(',') : ''}): ${ref.messages.find((_m, i) => ref.codes[i] !== 'cedar') ?? ref.messages[0] ?? ''}`;
    if (ours.kind === 'reject') return { ...b, bothReject: true, class: 'agree', detail: `both reject. ${why}; ours: ${ours.messages[0] ?? ''}` };
    return { ...b, class: 'accept-reject-disagree', detail: `${why}; ours loads it` };
  }
  if (ours.kind === 'reject') {
    return { ...b, class: 'accept-reject-disagree', detail: `reference accepts; ours rejects: ${ours.messages[0] ?? ''}` };
  }
  if (ours.kind === 'trace-error') {
    return { ...b, class: 'accept-reject-disagree', detail: `reference parses the trace; ours does not: ${ours.message}` };
  }

  const notes = ours.notes;
  const excused = !o.strict && notes?.nonMonotone && notes.partitioned && notes.positional ? unordered : undefined;
  let diff = firstDifference(ref.verdicts, ours.verdicts, excused);
  if (!diff) {
    const a = ref.rejected.map((r) => r.position).join(','), c = ours.rejected.map((r) => r.position).join(',');
    if (a !== c) diff = `rejected history events: reference positions [${a}] (${ref.rejected[0]?.reason ?? ''}); ours [${c}] (${ours.rejected[0]?.reason ?? ''})`;
  }
  if (!diff && oursDefault) {
    if (oursDefault.kind !== 'accept') diff = `default mode: ours ${oursDefault.kind}`;
    else {
      const d = firstDifference(failClosed(ref.verdicts), oursDefault.verdicts, excused);
      if (d) diff = `default (fail-closed) mode: ${d}`;
    }
  }
  let gapDenials = 0, budgetDenials = 0;
  if (!diff && oursStrict) {
    const basis = oursDefault ?? ours;
    if (oursStrict.kind !== 'accept' || basis.kind !== 'accept') diff = `with every default: ours ${oursStrict.kind}`;
    else {
      const g = gapDifference(basis.verdicts, oursStrict.verdicts);
      if ('diff' in g) diff = `with every default (onHistoryGap 'deny'): ${g.diff}`;
      else { gapDenials = g.denials; budgetDenials = g.budget; }
    }
  }
  if (diff) return { ...b, bothAccept: true, class: 'verdict-disagree', detail: diff };
  const denials = excused ? ours.verdicts.filter(excused).length : 0;
  if (denials) return { ...b, gapDenials, budgetDenials, bothAccept: true, class: 'known-difference', known: UNORDERED_HISTORY, detail: `${denials} of ${ours.verdicts.length} decisions denied here as unordered, the rest agree` };
  const defaults = `${gapDenials ? ` (${gapDenials} of them denied for a history gap under this engine's defaults)` : ''}${budgetDenials ? ` (${budgetDenials} of them denied by the default step budget)` : ''}`;
  return { ...b, gapDenials, budgetDenials, bothAccept: true, class: 'agree', detail: `${ref.verdicts.length} decisions agree${defaults}` };
}
