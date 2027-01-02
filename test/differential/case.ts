/** One differential test case: everything both implementations are given. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Case {
  id: string;
  /** Complete top-level statements of the policy file (`permit ...;`, `forbid ...;`, `def ...;`), in order. */
  statements: string[];
  schema: string;
  /** Omitted: both sides use their built-in (pinned) request/response/error schema. */
  eventSchema?: string;
  /** Omitted: both sides use their built-in macro library. */
  macros?: string;
  /** One event per entry (a `.log` line without its newline). */
  trace: string[];
  /** What the generator put in, for coverage accounting. */
  features: string[];
  /** Cases that need something the comparison cannot drive; counted, never silently dropped. */
  todo?: string;
}

export const policyText = (c: Case): string => c.statements.join('\n');
export const traceText = (c: Case): string => c.trace.map((l) => l + '\n').join('');

export interface CaseFiles { dir: string; policy: string; schema: string; eventSchema?: string; macros?: string; trace: string }

/**
 * How the harnesses create a file: for the user who runs them and nobody else. The directory is
 * the caller's to choose, and a caller with no better place makes one with `mkdtempSync` (a name
 * nobody can predict, mode 0700), never a fixed name under the shared temporary directory.
 */
export const PRIVATE_FILE = { mode: 0o600 } as const;

/** The file's text, or undefined where there is no such file. One read: nothing is checked first and used after. */
export function readIfPresent(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); }
  catch (e) { if ((e as { code?: unknown } | null)?.code === 'ENOENT') return undefined; throw e; }
}

/** Write the case's inputs into `dir` (created if needed) and return their paths. */
export function writeCase(c: Case, dir: string): CaseFiles {
  mkdirSync(dir, { recursive: true });
  const files: CaseFiles = { dir, policy: join(dir, 'policy.dw'), schema: join(dir, 'schema.cedarschema'), trace: join(dir, 'trace.log') };
  writeFileSync(files.policy, policyText(c), PRIVATE_FILE);
  writeFileSync(files.schema, c.schema, PRIVATE_FILE);
  writeFileSync(files.trace, traceText(c), PRIVATE_FILE);
  if (c.eventSchema !== undefined) { files.eventSchema = join(dir, 'event.dwschema'); writeFileSync(files.eventSchema, c.eventSchema, PRIVATE_FILE); }
  if (c.macros !== undefined) { files.macros = join(dir, 'macros.dw'); writeFileSync(files.macros, c.macros, PRIVATE_FILE); }
  return files;
}

/** One decision, in the shape both sides are reduced to before comparing. */
export interface Verdict {
  /** 0-based position of the event in the trace. */
  position?: number;
  timestamp: number | string;
  allow: boolean;
  /** Indexes of the determining policies, ascending. */
  rules: number[];
  errors: string[];
  /** Ours only: the engine's own reason for a deny (`history-gap`, `step-budget`, ...), when it gave one. */
  code?: string;
}

export interface Rejected { position: number; reason: string }

export type Outcome =
  /** The policy set (or a schema) was refused. `stage` says by what. */
  | { kind: 'reject'; stage: 'fatal' | 'validation'; codes: string[]; messages: string[] }
  /** The trace itself could not be parsed. */
  | { kind: 'trace-error'; message: string }
  | {
      kind: 'accept'; verdicts: Verdict[]; rejected: Rejected[];
      /** Ours only: facts about the case that a documented difference is conditioned on. */
      notes?: { nonMonotone: boolean; partitioned: boolean; positional: boolean; scopeTerms: boolean };
    }
  /** The implementation itself failed: timeout, crash, unparseable output. */
  | { kind: 'error'; message: string };
