/**
 * A recording of the reference on generated cases, so that the comparison
 * runs where there is no reference binary (`npm test`, CI):
 *
 *   DOGWOOD_BIN=<reference binary> node test/differential/run.ts --seed 1 --cases 1000 --mode gen --record
 *
 * writes `test/fixtures/differential-reference.json`: for every generated
 * case, whether the reference refused the policy set, or every verdict it
 * gave (time point, ALLOW or DENY, determining policies, whether it reported
 * an evaluation error) and the history events it refused. The cases
 * themselves are not stored: the generator is deterministic, and a digest of
 * what it generated says when the recording no longer belongs to it.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { policyText, traceText, type Case, type Outcome } from './case.ts';

export const RECORDED = join(import.meta.dirname, '../fixtures/differential-reference.json');
/** The reference commit the recording was made at (CONTRIBUTING.md pins it). */
export const REFERENCE_COMMIT = '51a1647ba86f7d6235d7ec6a8dc417de015abbb6';

export interface Recorded {
  note: string;
  reference: string;
  seed: string;
  cases: number;
  /** SHA-256 over every generated case: policies, schemas, macro library and trace. */
  digest: string;
  /** One entry per case, in order: see `pack`. */
  outcomes: string[];
}

export function digest(cases: Case[]): string {
  const h = createHash('sha256');
  for (const c of cases) h.update(JSON.stringify([c.id, policyText(c), c.schema, c.eventSchema ?? null, c.macros ?? null, traceText(c)]));
  return h.digest('hex');
}

/**
 * `R`: the policy set is refused. `T`: the trace is not read. Otherwise the
 * verdicts, one word each, `<position>@<timestamp>` then `+` (ALLOW) or `-`
 * (DENY), the determining policies, and `!` where the reference reported an
 * evaluation error; after a `|`, the positions of the history events it refused.
 */
export function pack(o: Outcome): string {
  if (o.kind === 'reject') return 'R';
  if (o.kind === 'trace-error') return 'T';
  if (o.kind === 'error') throw new Error(`the reference gave no result, and that cannot be recorded: ${o.message}`);
  const verdicts = o.verdicts.map((v) => `${v.position ?? ''}@${v.timestamp}${v.allow ? '+' : '-'}${v.rules.join(',')}${v.errors.length ? '!' : ''}`).join(' ');
  return o.rejected.length ? `${verdicts}|${o.rejected.map((r) => r.position).join(',')}` : verdicts;
}

export function unpack(s: string): Outcome {
  if (s === 'R') return { kind: 'reject', stage: 'validation', codes: [], messages: ['(recorded)'] };
  if (s === 'T') return { kind: 'trace-error', message: '(recorded)' };
  const [verdicts = '', rejected = ''] = s.split('|');
  return {
    kind: 'accept',
    verdicts: verdicts.split(' ').filter(Boolean).map((word) => {
      const m = /^(\d*)@(-?\d+)([+-])([\d,]*)(!?)$/.exec(word);
      if (!m) throw new Error(`not a recorded verdict: ${word}`);
      return {
        ...(m[1] ? { position: Number(m[1]) } : {}), timestamp: m[2]!, allow: m[3] === '+',
        rules: m[4] ? m[4].split(',').map(Number) : [], errors: m[5] ? ['(recorded)'] : [],
      };
    }),
    rejected: rejected.split(',').filter(Boolean).map((p) => ({ position: Number(p), reason: '(recorded)' })),
  };
}
