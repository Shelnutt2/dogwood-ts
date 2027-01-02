/**
 * The shape of the validator audit: every load-time diagnostic the reference
 * can raise (a `Diagnostic` row), and the hand-written policy sets that show
 * this package raises the corresponding one (`Case`s, in the format of
 * `test/typecheck-cases.ts`). `docs/validator-audit.md` is rendered from
 * these rows and the recorded reference verdicts.
 */
import type { Case } from '../typecheck-cases.ts';
export type { Case };

export type Stage =
  | 'lexer'
  | 'parser'
  | 'macro expansion'
  | 'event schema'
  | 'Cedar schema'
  | 'temporal parse'
  | 'temporal check'
  | 'temporal validity'
  | 'providers'
  | 'lowering'
  | 'Cedar type checking'
  | 'limits';

export type Status =
  /** Both refuse the triggering case for this reason, and did before the audit. */
  | 'match'
  /** A gap the audit closed; `note` says what was wrong. */
  | 'fixed'
  /** A deliberate difference, with the reason in `note` and in the README. */
  | 'by design'
  /** No input reaches it; `note` is the argument. */
  | 'unreachable'
  /** A difference that remains; `note` says why and who owns it. */
  | 'open'
  /** Audit in progress: a difference found and not yet resolved. Must not remain. */
  | 'gap';

export interface Diagnostic {
  /** Stable within the audit, e.g. `parser-017`. */
  id: string;
  stage: Stage;
  /** Where the reference raises it: a path from the reference checkout's root, with the line, e.g. `dogwood-language/src/parser/mod.rs:1234`. */
  ref: string;
  /** What the rule refuses, in one line. */
  meaning: string;
  /** The reference's message as its source formats it (placeholders in braces). */
  message: string;
  status: Status;
  /** Required unless the status is `match`. */
  note?: string;
  /** `<family>: <case name>` of the smallest set that triggers it in the reference. Required when reachable. */
  reject?: string;
  /** `<family>: <case name>` of the nearest neighbour the reference accepts. Required when reachable. */
  accept?: string;
  /** For a limit: the number the reference enforces. */
  limit?: number;
  /**
   * Set on a row that records no reference diagnostic but the converse: a
   * construct the reference accepts (`ref` is what admits it) that this
   * package refused before the audit. Only an `accept` case is required.
   */
  overStrict?: true;
}

/** What one stage file exports. */
export interface StageFile {
  DIAGNOSTICS: Diagnostic[];
  /** Cases by family; a family name is unique across all stage files and `typecheck-cases.ts`. */
  CASES: Record<string, Case[]>;
}
