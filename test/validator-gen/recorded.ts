/** The recording of the reference's verdicts on generated cases, and how it is packed. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { GenCase } from './gen.ts';

export const RECORDED = join(import.meta.dirname, '../fixtures/validator-gen-reference.json');
export interface Recorded { note: string; seed: number; cases: number; digest: string; accepted: string }

/** A digest of the generated inputs: the recording is only valid for the generator that produced exactly these. */
export function digest(cases: GenCase[]): string {
  const h = createHash('sha256');
  for (const c of cases) h.update(JSON.stringify([c.schema, c.policies, c.eventSchema ?? null, c.macros ?? null]));
  return h.digest('hex');
}
export const packBits = (bits: boolean[]): string => bits.map((b) => (b ? '1' : '0')).join('').replace(/.{100}/g, '$&\n').trim().split('\n').join(' ');
export const unpackBits = (text: string): boolean[] => [...text.replace(/\s+/g, '')].map((c) => c === '1');
