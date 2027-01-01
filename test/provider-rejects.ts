/**
 * For each must-reject case of the Dogwood corpus that concerns information
 * providers: the reason this implementation rejects it, next to the
 * reference's diagnostic (the case's `expected_error.txt`).
 *
 * Usage: node test/provider-rejects.ts <path to dogwood repo> [--summary]
 * Prints the table (with --summary, only the rows that differ) and a summary
 * line; exits 1 if a case is accepted or rejected for another reason.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../src/index.ts';
import { corpusProviders } from './rhai-providers.ts';

export interface Row { name: string; expected: string[]; ours: string; same: boolean }

/**
 * Both texts with what cannot agree taken off: the reference prints a JSON
 * error's position and the policy a Cedar finding is in; this implementation
 * names the provider whose value a Cedar type rule is applied to.
 */
const normal = (line: string): string => line
  .replace(/ at line \d+ column \d+$/, '')
  .replace(/^for policy `[^`]*`[:,] /, '')
  .replace(/^provider `[^`]*`: (?=unexpected type: |the types |entity `|unrecognized entity type )/, '')
  .trim();

export function providerRejects(repo: string): Row[] {
  const tests = join(repo, 'dogwood-language/tests');
  const root = join(tests, 'expected_failures/corpus');
  const read = (p: string) => readFileSync(p, 'utf8');
  const eventSchema = read(join(tests, 'fixtures/request_response.dwschema'));
  const shared = read(join(tests, 'passing/temporal_only/shared_schema.cedarschema'));
  const rows: Row[] = [];
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    // Provider-related: the case ships provider declarations, or is named for providers.
    if (!existsSync(join(dir, 'providers.json')) && !/provider|guardrail/.test(name)) continue;
    const policies = readdirSync(dir).filter((f) => /^policy_.*\.dw$/.test(f)).sort().map((f) => read(join(dir, f))).join('\n');
    const json = existsSync(join(dir, 'providers.json')) ? read(join(dir, 'providers.json')) : undefined;
    const expected = existsSync(join(dir, 'expected_error.txt')) ? read(join(dir, 'expected_error.txt')).split('\n').map((l) => l.trim()).filter(Boolean) : [];
    let ours = '(accepted)';
    try {
      new Engine({
        policies,
        schema: existsSync(join(dir, 'schema.cedarschema')) ? read(join(dir, 'schema.cedarschema')) : shared,
        eventSchema: existsSync(join(dir, 'event.dwschema')) ? read(join(dir, 'event.dwschema')) : eventSchema,
        ...(json === undefined ? {} : { providers: { declarations: json, implementations: corpusProviders(dir, json, true).implementations } }),
      });
    } catch (e) { ours = (e as Error).message; }
    // Every line of ours must be one of the reference's diagnostics for the case.
    const want = new Set(expected.map(normal));
    const same = ours !== '(accepted)' && ours.split('\n').every((l) => want.has(normal(l)));
    rows.push({ name, expected, ours, same });
  }
  return rows;
}

if (process.argv[1]?.endsWith('provider-rejects.ts')) {
  const repo = process.argv[2] ?? process.env['DOGWOOD_REPO'];
  if (!repo) throw new Error('pass the path to a dogwood checkout');
  const rows = providerRejects(repo);
  const summary = process.argv.includes('--summary');
  for (const r of rows) {
    if (summary && r.same) continue;
    console.log(`${r.same ? 'same     ' : 'DIFFERENT'} ${r.name}`);
    console.log(`    reference: ${r.expected.join('\n               ')}`);
    console.log(`    ours:      ${r.ours.split('\n').join('\n               ')}`);
  }
  const different = rows.filter((r) => !r.same);
  console.log(`provider must-reject reasons: ${rows.length - different.length} of ${rows.length} are the reference's diagnostic, ${different.length} differ`);
  if (different.length) process.exitCode = 1;
}
