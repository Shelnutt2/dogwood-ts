/**
 * Regression fixtures: one small JSON file per distinct finding, under
 * test/fuzz/regressions/. A fixture holds either the literal `input` or, for
 * huge repeated inputs, a `recipe` (see families.ts) so that a 100,000-deep
 * input is a few hundred bytes on disk.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expand, type ExecTarget, type Recipe } from './families.ts';
import { hash32 } from './prng.ts';

export type FindingKind = 'crash' | 'swallowed' | 'sanity' | 'hang' | 'superlinear' | 'memory';

export interface Fixture {
  target: ExecTarget;
  kind: FindingKind;
  /** What was observed when the fixture was recorded (exception class, message, origin). */
  note: string;
  input?: string;
  recipe?: Recipe;
  /** For `superlinear`: the family is re-timed at n, 2n and 4n with `recipe.count` as n. */
  family?: string;
  /** The campaign's name for this finding; a later run that finds it again does not save it twice. */
  key?: string;
}

export const REGRESSIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'regressions');

export const fixtureInput = (f: Fixture): string => (f.recipe ? expand(f.recipe) : f.input ?? '');

export function fixtureName(f: Fixture, key: string): string {
  const slug = (f.family ?? key.split('|').slice(2).join('-')).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).toLowerCase();
  return `${f.target}-${f.kind}-${slug}-${hash32(key).toString(16).padStart(8, '0')}.json`;
}

/** Writes the fixture unless the directory already has one for the same finding. Returns its path and whether it is new. */
export function saveFixture(dir: string, f: Fixture, key: string): { path: string; created: boolean } {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fixtureName(f, key));
  const known = loadFixtures(dir).find((x) => x.fixture.key === key);
  if (known) return { path: join(dir, known.name), created: false };
  // `wx`: the file is created only if there is none, by the call that writes it. Nothing is checked beforehand.
  try { writeFileSync(path, JSON.stringify({ ...f, key }, null, 2) + '\n', { flag: 'wx' }); }
  catch (e) { if (errorCode(e) === 'EEXIST') return { path, created: false }; throw e; }
  return { path, created: true };
}

const errorCode = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

export function loadFixtures(dir: string = REGRESSIONS_DIR): { name: string; fixture: Fixture }[] {
  let names: string[];
  try { names = readdirSync(dir); } catch (e) { if (errorCode(e) === 'ENOENT') return []; throw e; }
  return names.filter((n) => n.endsWith('.json')).sort()
    .map((name) => ({ name, fixture: JSON.parse(readFileSync(join(dir, name), 'utf8')) as Fixture }));
}
