/**
 * Every hand-written validator case and every row of the audit, from the
 * stage files of this directory and `test/typecheck-cases.ts`.
 */
import { FAMILIES } from '../typecheck-cases.ts';
import type { Case as Run } from '../reference-validator.ts';
import type { Case, Diagnostic, StageFile } from './types.ts';
import * as syntax from './syntax.ts';
import * as macros from './macros.ts';
import * as temporalSyntax from './temporal-syntax.ts';
import * as temporalTypes from './temporal-types.ts';
import * as eventSchema from './event-schema.ts';
import * as cedarSchema from './cedar-schema.ts';
import * as lowering from './lowering.ts';
import * as providers from './providers.ts';

/** The stage files, in the order the audit lists them. */
export const STAGES: Record<string, StageFile> = {
  'syntax': syntax, 'macros': macros, 'event-schema': eventSchema, 'cedar-schema': cedarSchema,
  'temporal-syntax': temporalSyntax, 'temporal-types': temporalTypes, 'providers': providers, 'lowering': lowering,
};

export const DIAGNOSTICS: Diagnostic[] = Object.values(STAGES).flatMap((s) => s.DIAGNOSTICS);

/** Every family of hand-written cases: those of `typecheck-cases.ts`, then each stage file's. */
export const ALL_FAMILIES: Record<string, Case[]> = (() => {
  const out: Record<string, Case[]> = { ...FAMILIES };
  for (const [stage, file] of Object.entries(STAGES)) {
    for (const [family, cases] of Object.entries(file.CASES)) {
      if (family in out) throw new Error(`the case family "${family}" of ${stage}.ts is already defined`);
      out[family] = cases;
    }
  }
  return out;
})();

export interface HandWritten {
  /** `<family>: <case name>`: how a diagnostic row and the recording name the case. */
  id: string;
  family: string;
  /** A fragment of this package's diagnostic, or null when the set must load. */
  expected: string | null;
  run: Run;
}
/** Every hand-written case, as both validators are given it. */
export const HAND_WRITTEN: HandWritten[] = (() => {
  const out: HandWritten[] = [];
  const seen = new Set<string>();
  for (const [family, cases] of Object.entries(ALL_FAMILIES)) {
    for (const [name, schema, policies, expected, eventSchema, more] of cases) {
      const id = `${family}: ${name}`;
      if (seen.has(id)) throw new Error(`two hand-written cases are named "${id}"`);
      seen.add(id);
      out.push({ id, family, expected, run: { corpus: 'hand_written', name: id, schema, policies, expectAccept: expected === null,
        ...(eventSchema === undefined ? {} : { eventSchema }), ...(more?.macros === undefined ? {} : { macros: more.macros }), ...(more?.providers === undefined ? {} : { providersJson: more.providers }) } });
    }
  }
  return out;
})();
