/**
 * Renders `docs/validator-audit.md` from the audit rows, the recorded
 * reference verdicts and this package's own diagnostics, and checks that the
 * rows are well formed. The document is generated, never edited:
 * `node test/validator-recorded.ts --record` rewrites it, and the test suite
 * fails when it is out of date.
 */
import { ours, type Verdict } from '../reference-validator.ts';
import { DIAGNOSTICS, HAND_WRITTEN } from './index.ts';
import { KNOWN } from './known.ts';
import type { Diagnostic, Stage } from './types.ts';

/** What the reference did with each hand-written case: `test/fixtures/validator-reference.json`. */
export interface Recording {
  note: string;
  /** The reference commit the binary was built from. */
  reference: string;
  cases: Record<string, Verdict>;
}

export const STAGE_ORDER: Stage[] = ['lexer', 'parser', 'macro expansion', 'event schema', 'Cedar schema', 'temporal parse', 'temporal check', 'temporal validity', 'providers', 'lowering', 'Cedar type checking', 'limits'];

const byId = new Map(HAND_WRITTEN.map((h) => [h.id, h]));
const oursCache = new Map<string, Verdict>();
/** This package's verdict on a hand-written case. */
export function oursOn(id: string): Verdict {
  let v = oursCache.get(id);
  if (!v) { v = ours(byId.get(id)!.run); oursCache.set(id, v); }
  return v;
}

/** Everything wrong with the rows, given the recording. Empty when the audit is sound. */
export function auditProblems(recording: Recording): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  for (const d of DIAGNOSTICS) {
    const bad = (m: string) => out.push(`${d.id}: ${m}`);
    if (ids.has(d.id)) bad('the id is used twice');
    ids.add(d.id);
    if (!STAGE_ORDER.includes(d.stage)) bad(`unknown stage ${d.stage}`);
    if (d.status === 'gap') bad('the status is still `gap`');
    if (d.status !== 'match' && !d.note) bad(`a \`${d.status}\` row needs a note`);
    if (!/^[\w./~-]+(:\d+)?/.test(d.ref)) bad(`the reference location "${d.ref}" is not a path`);
    const reachable = d.status !== 'unreachable';
    if (reachable && d.stage !== 'limits' && (!d.accept || (!d.reject && !d.overStrict))) bad('a reachable diagnostic needs a case the reference refuses and a neighbour it accepts');
    for (const [role, id] of [['reject', d.reject], ['accept', d.accept]] as const) {
      if (id === undefined) continue;
      if (!byId.has(id)) { bad(`no hand-written case is named "${id}"`); continue; }
      const ref = recording.cases[id];
      if (!ref) { bad(`the case "${id}" has no recorded reference verdict`); continue; }
      if (ref.accepted !== (role === 'accept')) bad(`the reference ${ref.accepted ? 'accepts' : 'refuses'} its ${role} case "${id}"`);
      const us = oursOn(id);
      const agree = us.accepted === ref.accepted;
      if (!agree && KNOWN[id] === undefined) bad(`this package ${us.accepted ? 'accepts' : 'refuses'} the ${role} case "${id}", which test/validator-cases/known.ts does not list`);
      if ((d.status === 'match' || d.status === 'fixed') && !agree) bad(`the status is \`${d.status}\`, but this package ${us.accepted ? 'accepts' : 'refuses'} the ${role} case "${id}"`);
    }
  }
  const status = new Map(DIAGNOSTICS.map((d) => [d.id, d.status]));
  for (const [id, row] of Object.entries(KNOWN)) {
    const s = status.get(row);
    if (s === undefined) out.push(`known.ts: "${id}" is listed under ${row}, which is not a row`);
    else if (s !== 'by design' && s !== 'open') out.push(`known.ts: "${id}" is listed under ${row}, whose status is \`${s}\`; only a \`by design\` or \`open\` row explains a difference`);
  }
  return out;
}

/**
 * One table cell of GitHub-flavoured Markdown. The only character a cell
 * cannot hold as written is `|`, which the table parser reads back from `\|`.
 * A backslash stays as it is: the text is mostly code spans, where a backslash
 * is literal and doubling it would change what the reader sees.
 */
const cell = (s: string) => {
  let out = '';
  for (const ch of s.replace(/\s+/g, ' ').trim()) out += ch === '|' ? '\\|' : ch;
  return out;
};
const code = (s: string) => (s ? `\`${cell(s).replace(/`/g, "'")}\`` : '');
const clip = (s: string, n = 260) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** Counts for one stage, or for all: the numbers the report gives. */
export function totals(rows: Diagnostic[]): Record<string, number> {
  const n = (f: (d: Diagnostic) => boolean) => rows.filter(f).length;
  return {
    found: rows.length,
    reachable: n((d) => d.status !== 'unreachable'),
    match: n((d) => d.status === 'match'),
    fixed: n((d) => d.status === 'fixed'),
    'by design': n((d) => d.status === 'by design'),
    unreachable: n((d) => d.status === 'unreachable'),
    open: n((d) => d.status === 'open'),
  };
}

/** The whole document. `preamble` is the hand-written part (`docs/validator-audit.head.md`). */
export function renderAudit(recording: Recording, preamble: string): string {
  const lines: string[] = [preamble.trimEnd(), ''];
  lines.push('## Totals', '', '| Stage | Diagnostics | Reachable | Matched before the audit | Fixed by the audit | By design | Unreachable | Open |', '|---|---|---|---|---|---|---|---|');
  const row = (name: string, rows: Diagnostic[]) => { const t = totals(rows); return `| ${name} | ${t['found']} | ${t['reachable']} | ${t['match']} | ${t['fixed']} | ${t['by design']} | ${t['unreachable']} | ${t['open']} |`; };
  for (const stage of STAGE_ORDER) lines.push(row(stage, DIAGNOSTICS.filter((d) => d.stage === stage)));
  lines.push(row('**all**', DIAGNOSTICS), '');
  const strict = DIAGNOSTICS.filter((d) => d.overStrict);
  const sites = new Set(DIAGNOSTICS.map((d) => d.ref.replace(/^.*?(dogwood-|~?\/?\.cargo)/, '$1')));
  lines.push(`The ${DIAGNOSTICS.length} rows name ${sites.size} distinct places in the reference (a place reached through two stages, or raised for two conditions, has a row for each). `
    + `Of these rows, ${strict.length} record the converse: a form the reference accepts that this package refused before the audit. `
    + `Hand-written cases: ${HAND_WRITTEN.length}, of which the reference accepts ${HAND_WRITTEN.filter((h) => recording.cases[h.id]?.accepted).length}.`, '');

  const byRow = new Map<string, string[]>();
  for (const [id, row] of Object.entries(KNOWN)) byRow.set(row, [...(byRow.get(row) ?? []), id]);
  lines.push('## Known differences', '', `On ${Object.keys(KNOWN).length} of the ${HAND_WRITTEN.length} hand-written cases this package gives another verdict than the reference. `
    + 'Each is listed in `test/validator-cases/known.ts` under the row that explains it; a difference on any other case fails the test suite.', '',
    '| Row | Status | Cases | Reference | This package |', '|---|---|---|---|---|');
  for (const [row, ids] of [...byRow].sort()) {
    const d = DIAGNOSTICS.find((x) => x.id === row);
    const ref = ids.filter((i) => recording.cases[i]?.accepted).length;
    lines.push(`| ${row} | ${d?.status ?? '?'} | ${ids.length} | accepts ${ref}, refuses ${ids.length - ref} | refuses ${ref}, accepts ${ids.length - ref} |`);
  }
  lines.push('');

  for (const stage of STAGE_ORDER) {
    const rows = DIAGNOSTICS.filter((d) => d.stage === stage);
    if (!rows.length) continue;
    lines.push(`## ${stage[0]!.toUpperCase()}${stage.slice(1)}`, '');
    lines.push('| Id | Reference | Meaning | Refused case / accepted neighbour | Reference says | This package says | Status |', '|---|---|---|---|---|---|---|');
    for (const d of rows) {
      const ref = d.reject ? recording.cases[d.reject] : undefined;
      const us = d.reject && byId.has(d.reject) ? oursOn(d.reject) : undefined;
      const refSays = ref && !ref.accepted ? code(clip(ref.messages[0] ?? '')) : code(clip(d.message));
      const usSays = us ? (us.accepted ? '(accepts)' : code(clip(us.messages[0] ?? ''))) : '';
      const cases = [d.reject ? `refused: ${cell(d.reject)}` : '', d.accept ? `accepted: ${cell(d.accept)}` : ''].filter(Boolean).join('<br>');
      const status = `${d.status}${d.limit === undefined ? '' : ` (limit ${d.limit})`}${d.note ? `: ${cell(d.note)}` : ''}`;
      lines.push(`| ${d.id} | \`${d.ref}\` | ${cell(d.meaning)} | ${cases} | ${refSays} | ${usSays} | ${status} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
