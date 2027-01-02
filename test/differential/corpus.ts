/**
 * Loads the shipped Dogwood corpora as differential cases. Corpus files are
 * third-party data: they are read, never executed.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readIfPresent as opt, type Case } from './case.ts';

const read = (p: string): string => readFileSync(p, 'utf8');
/** The directories in `p`, sorted; none where there is no `p`. */
const dirs = (p: string): string[] => {
  try { return readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); }
  catch (e) { if ((e as { code?: unknown } | null)?.code === 'ENOENT') return []; throw e; }
};

/**
 * Split a policy file into its top-level statements (each ends at a `;`
 * outside every bracket, string and comment). Text that is not a complete
 * statement stays attached to what precedes it, so joining the parts with
 * newlines gives back a file with the same tokens.
 */
export function splitStatements(source: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0, i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === '"') {
      i++;
      while (i < source.length && source[i] !== '"') i += source[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) {
      out.push(source.slice(start, i + 1).trim());
      start = i + 1;
    }
    i++;
  }
  const rest = source.slice(start);
  // A trailing fragment with real tokens in it (an unterminated statement) is kept; pure comments and whitespace are dropped.
  if (rest.replace(/\/\/[^\n\r]*/g, '').trim()) out.push(rest.trim());
  return out;
}

export const traceLines = (log: string): string[] => log.replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

export interface CorpusCase extends Case { corpus: string; name: string }

/**
 * Every (policy set, trace) pair of the shipped corpora. Cases that need
 * information providers carry `todo: 'providers'`.
 */
export function loadCorpus(repo: string): CorpusCase[] {
  const tests = join(repo, 'dogwood-language/tests');
  const unpinned = read(join(tests, 'fixtures/request_response.dwschema'));
  const shared = read(join(tests, 'passing/temporal_only/shared_schema.cedarschema'));
  const out: CorpusCase[] = [];

  const numbered = (corpus: string, root: string) => {
    for (const name of dirs(root)) {
      const dir = join(root, name);
      const files = readdirSync(dir).sort();
      const statements = files.filter((f) => /^policy_.*\.dw$/.test(f)).flatMap((f) => splitStatements(read(join(dir, f))));
      const traces = files.filter((f) => /^trace_.*\.log$/.test(f));
      const macros = opt(join(dir, 'macros.dw'));
      const providers = files.includes('providers.json');
      for (const t of traces.length ? traces : [null]) {
        out.push({
          id: `${corpus}/${name}${t ? '/' + t : ''}`,
          corpus, name, statements,
          schema: opt(join(dir, 'schema.cedarschema')) ?? shared,
          eventSchema: opt(join(dir, 'event.dwschema')) ?? unpinned,
          ...(macros !== undefined ? { macros } : {}),
          trace: t ? traceLines(read(join(dir, t))) : [],
          features: [`corpus:${corpus}`],
          ...(providers ? { todo: 'providers' } : {}),
        });
      }
    }
  };
  for (const corpus of ['temporal_only', 'mixed', 'macros', 'provider_only']) numbered(corpus, join(tests, 'passing', corpus, 'corpus'));
  numbered('expected_failures', join(tests, 'expected_failures/corpus'));

  const examples = join(repo, 'dogwood-docs/examples');
  for (const name of dirs(examples)) {
    const dir = join(examples, name);
    const policy = opt(join(dir, 'policy.dw')), schema = opt(join(dir, 'schema.cedarschema'));
    if (policy === undefined || schema === undefined) continue;
    const files = readdirSync(dir).sort();
    const es = files.find((f) => f.endsWith('.dwschema'));
    const macros = opt(join(dir, 'macros.dw'));
    const log = opt(join(dir, 'trace.log'));
    out.push({
      id: `examples/${name}`,
      corpus: 'examples', name,
      statements: splitStatements(policy),
      schema,
      ...(es ? { eventSchema: read(join(dir, es)) } : {}),
      ...(macros !== undefined ? { macros } : {}),
      trace: log ? traceLines(log) : [],
      features: ['corpus:examples'],
      ...(files.includes('providers.json') ? { todo: 'providers' } : {}),
    });
  }
  return out;
}
