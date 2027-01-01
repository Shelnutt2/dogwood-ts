/**
 * Provider behaviour the corpus does not pin down, checked against the
 * reference implementation: output type checks, what an argument arrives as,
 * output methods, and that every call runs for every decision.
 *
 * The cases below are this repository's own. What the reference prints for
 * each was recorded with its CLI into fixtures/provider-reference.json:
 *
 *   node test/provider-differential.ts            compare with the recording; exit 1 on a difference
 *   node test/provider-differential.ts --record <path to the reference `dogwood` binary>
 *
 * Recording runs the reference on these cases (its Rhai sandbox runs the
 * scripts below); comparing runs them in the test harness's interpreter.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, parseTrace } from '../src/index.ts';
import { unvalidated } from '../src/internal/unvalidated.ts';
import { corpusProviders } from './rhai-providers.ts';

export interface Case {
  name: string;
  policies: string;
  /** `providers.json`, with each provider's Rhai script inline. */
  providers: object;
  trace: string[];
  /** The reference's CLI replays without validating; a case that would not validate says so. */
  skipValidation?: boolean;
  /** The policy schema, when the shared one will not do. */
  schema?: string;
  /**
   * Set on a case where this implementation deliberately does not do what the
   * reference does: what it prints instead. The reference's output is still
   * recorded, and the two must differ in exactly this way.
   */
  differsByDesign?: string;
}

const SCHEMA = `
namespace App {
  entity User = { id?: String, team?: String, level?: Long, home?: { city: String } };
  entity Doc;
  type Input = { document: String, note?: String, n?: Long, flag?: Bool, tags?: Set<String>, owner?: User, nested?: { a: { b: String } } };
  action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: Input } };
  action "Ping" appliesTo { principal: [User], resource: [Doc], context: { input: { seq: Long } } };
}`;

/** One request line. `input` is the text of the input record; `entities` the text of an `entities(…)` list. */
const request = (ts: number, input: string, { action = 'Read', who = 'alice', entities = '' } = {}): string =>
  `@${ts} scope(principal: App::User::${JSON.stringify(who)}, resource: App::Doc::"d1") ${entities ? `entities(${entities}) ` : ''}request_context(input: ${input}) ` +
  `App::Action::"${action}"::request(input: ${input}, callerPrincipal: App::User::${JSON.stringify(who)}, callerResource: App::Doc::"d1", requestId: "r${ts}")`;
const documents = (...docs: string[]): string[] => docs.map((d, i) => request(i * 10, `{ document: ${JSON.stringify(d)} }`));
const rhai = (script: string) => ({ kind: 'rhai', script });
const string = { paramType: 'string' }, integer = { paramType: 'integer' }, bool = { paramType: 'bool' }, decimalType = { paramType: 'decimal' };
const record = (fields: Record<string, object>, required = Object.keys(fields)) => ({ paramType: 'record', fields, required });
const set = (items: object) => ({ paramType: 'set', items });
const READ = 'principal, action == App::Action::"Read", resource';
/** One `permit` per candidate, so the rules that fire say which value the provider saw. */
const oneOf = (call: string, candidates: string[]): string => candidates.map((c) => `permit (${READ}) when { ${call} == ${c} };`).join('\n');

export const CASES: Case[] = [
  {
    name: 'output_record_shape',
    policies: `permit (${READ}) when { P::Shape(context.input.document).n > 0 };`,
    providers: { availableProviders: { 'P::Shape': {
      argumentTypes: [string], outputType: record({ n: integer, s: string }, ['n']),
      implementation: rhai(`fn evaluate(d) {
        if d == "zero" { return #{ n: 0, s: "x" }; }
        if d == "bare" { return "HIGH"; }
        if d == "missing" { return #{ s: "x" }; }
        if d == "extra" { return #{ n: 1, z: 2 }; }
        if d == "wrong" { return #{ n: "1" }; }
        if d == "unit_optional" { return #{ n: 1, s: () }; }
        if d == "unit_required" { return #{ n: () }; }
        if d == "unit" { return (); }
        if d == "array" { return [1]; }
        if d == "bool" { return #{ n: true }; }
        if d == "nested" { return #{ n: 1, s: #{ a: 1 } }; }
        if d == "decimal" { return #{ n: parse_decimal("1.0") }; }
        #{ n: 1 }
      }`),
    } } },
    trace: documents('ok', 'zero', 'bare', 'missing', 'extra', 'wrong', 'unit_optional', 'unit_required', 'unit', 'array', 'bool', 'nested', 'decimal'),
  },
  {
    name: 'output_scalars',
    policies: [
      `permit (${READ}) when { P::Int(context.input.document) == 7 };`,
      `permit (${READ}) when { P::Str(context.input.document) == "seven" };`,
      `permit (${READ}) when { P::Flag(context.input.document) };`,
      `permit (${READ}) when { P::Dec(context.input.document).greaterThan(decimal("0.5")) };`,
    ].join('\n'),
    providers: { availableProviders: {
      'P::Int': { argumentTypes: [string], outputType: integer, implementation: rhai('fn evaluate(d) { if d == "int" { return 7; } if d == "int_as_string" { return "7"; } 0 }') },
      'P::Str': { argumentTypes: [string], outputType: string, implementation: rhai('fn evaluate(d) { if d == "str" { return "seven"; } if d == "str_as_int" { return 7; } "" }') },
      'P::Flag': { argumentTypes: [string], outputType: bool, implementation: rhai('fn evaluate(d) { if d == "flag" { return true; } if d == "flag_as_string" { return "true"; } false }') },
      'P::Dec': { argumentTypes: [string], outputType: decimalType, implementation: rhai(`fn evaluate(d) {
        if d == "dec" { return parse_decimal("0.75"); }
        if d == "dec_four_digits" { return parse_decimal("0.5001"); }
        if d == "dec_negative" { return parse_decimal("-0.75"); }
        if d == "dec_as_string" { return "0.75"; }
        if d == "dec_as_int" { return 1; }
        parse_decimal("0.0")
      }`) },
    } },
    trace: documents('none', 'int', 'int_as_string', 'str', 'str_as_int', 'flag', 'flag_as_string', 'dec', 'dec_four_digits', 'dec_negative', 'dec_as_string', 'dec_as_int'),
  },
  {
    name: 'output_sets',
    policies: `permit (${READ}) when { P::Tags(context.input.document).tags.contains("a") };\npermit (${READ}) when { P::Tags(context.input.document).tags.isEmpty() };`,
    providers: { availableProviders: { 'P::Tags': {
      argumentTypes: [string], outputType: record({ tags: set(string) }),
      implementation: rhai(`fn evaluate(d) {
        if d == "empty" { return #{ tags: [] }; }
        if d == "other" { return #{ tags: ["b", "c"] }; }
        if d == "mixed" { return #{ tags: ["a", 1] }; }
        if d == "not_a_set" { return #{ tags: "a" }; }
        if d == "set_of_sets" { return #{ tags: [["a"]] }; }
        if d == "duplicates" { return #{ tags: ["a", "a"] }; }
        #{ tags: ["a", "b"] }
      }`),
    } } },
    trace: documents('ok', 'empty', 'other', 'mixed', 'not_a_set', 'set_of_sets', 'duplicates'),
  },
  {
    name: 'output_enums',
    policies: [
      `permit (${READ}) when { P::Grade(context.input.document).level == P::Level::"HIGH" };`,
      `permit (${READ}) when { P::Grade(context.input.document).level in [P::Level::"LOW", P::Level::"MID"] };`,
      `permit (${READ}) when { P::Grades(context.input.document).levels.contains(P::Level::"HIGH") };`,
    ].join('\n'),
    providers: {
      entityTypes: { 'P::Level': { enum: ['LOW', 'MID', 'HIGH'] } },
      availableProviders: {
        'P::Grade': { argumentTypes: [string], outputType: record({ level: { paramType: 'entity', entityType: 'P::Level' }, note: string }, ['level']),
          implementation: rhai(`fn evaluate(d) {
            if d == "high" { return #{ level: "HIGH" }; }
            if d == "not_a_member" { return #{ level: "SEVERE" }; }
            if d == "wrong_case" { return #{ level: "high" }; }
            if d == "level_is_int" { return #{ level: 2 }; }
            if d == "level_is_unit" { return #{ level: () }; }
            if d == "level_missing" { return #{ note: "x" }; }
            if d == "not_a_record" { return "HIGH"; }
            if d == "note_is_int" { return #{ level: "LOW", note: 3 }; }
            #{ level: "LOW" }
          }`) },
        'P::Grades': { argumentTypes: [string], outputType: record({ levels: set({ paramType: 'entity', entityType: 'P::Level' }) }),
          implementation: rhai(`fn evaluate(d) {
            if d == "levels_bad_member" { return #{ levels: ["LOW", "NOPE"] }; }
            if d == "levels_not_a_set" { return #{ levels: "LOW" }; }
            if d == "levels_high" { return #{ levels: ["LOW", "HIGH"] }; }
            #{ levels: [] }
          }`) },
      },
    },
    trace: documents('low', 'high', 'not_a_member', 'wrong_case', 'level_is_int', 'level_is_unit', 'level_missing', 'not_a_record', 'note_is_int', 'levels_bad_member', 'levels_not_a_set', 'levels_high'),
  },
  {
    // The failing call sits behind a condition that is false, in a policy for another action.
    name: 'every_call_runs_for_every_decision',
    policies: [
      'permit (principal, action, resource);',
      'forbid (principal, action == App::Action::"Ping", resource) when { context.input.seq < 0 && P::Check(context.input.document).ok };',
    ].join('\n'),
    providers: { availableProviders: { 'P::Check': {
      argumentTypes: [string], outputType: record({ ok: bool }),
      implementation: rhai(`fn evaluate(d) {
        if type_of(d) == "()" { return #{ ok: false }; }
        if d == "nonconforming" { return #{ ok: "yes" }; }
        if d == "error" { let a = []; return a[3]; }
        #{ ok: false }
      }`),
    } } },
    trace: [...documents('fine', 'nonconforming', 'error'), request(30, '{ seq: 1 }', { action: 'Ping' })],
    skipValidation: true,
  },
  {
    name: 'arguments_as_received',
    policies: [
      oneOf('P::Kind(context.input.note).kind', ['"()"', '"string"']),
      oneOf('P::Kind(context.input.n).kind', ['"()"', '"i64"']),
      oneOf('P::Kind(context.input.flag).kind', ['"()"', '"bool"']),
      oneOf('P::Kind(context.input.tags).kind', ['"()"', '"array"']),
      oneOf('P::Kind(context.input.nested).kind', ['"()"', '"map"']),
      oneOf('P::Kind(context.input.nested.a.b).kind', ['"()"', '"string"']),
      oneOf('P::Kind(principal.team).kind', ['"()"', '"string"']),
      oneOf('P::Kind(principal.home.city).kind', ['"()"', '"string"']),
      oneOf('P::Kind(principal.id).kind', ['"()"', '"string"']),
      oneOf('P::Kind(decimal("0.5")).kind', ['"decimal"', '"string"']),
      oneOf('P::Kind(5).kind', ['"i64"']),
      oneOf('P::Kind(true).kind', ['"bool"']),
      oneOf('P::Kind([context.input.note, "x"]).kind', ['"array"']),
    ].join('\n'),
    providers: { availableProviders: { 'P::Kind': { argumentTypes: [string], outputType: record({ kind: string }), implementation: rhai('fn evaluate(x) { #{ kind: type_of(x) } }') } } },
    trace: [
      request(0, '{ document: "bare" }'),
      request(10, '{ document: "full", note: "n", n: 3, flag: false, tags: ["t"], nested: { a: { b: "deep" } } }', { entities: 'App::User::"alice": { team: "eng", home: { city: "Oslo" } }' }),
      request(20, '{ document: "id" }', { entities: 'App::User::"alice": { id: "alice" }' }),
      request(30, '{ seq: 1 }', { action: 'Ping' }),
    ],
    skipValidation: true,
  },
  {
    name: 'entity_arguments',
    policies: [
      oneOf('P::Text(principal).text', ['"alice"', '"App::User::\\"alice\\""', '"App::User::\\"o\'brien\\""', '"App::User::\\"o\\\\\'brien\\""', '"App::User::\\"a\\\\\\"b\\""', '"App::User::\\"a\\"b\\""']),
      oneOf('P::Text(context.input.owner).text', ['"bob"', '"App::User::\\"bob\\""', '"none"']),
      oneOf('P::Text([principal, resource]).text', ['"App::User::\\"alice\\"|App::Doc::\\"d1\\""']),
    ].join('\n'),
    providers: { availableProviders: { 'P::Text': { argumentTypes: [string], outputType: record({ text: string }),
      implementation: rhai(`fn evaluate(x) {
        if type_of(x) == "()" { return #{ text: "none" }; }
        if type_of(x) == "array" { return #{ text: x[0] + "|" + x[1] }; }
        #{ text: x }
      }`) } } },
    trace: [
      request(0, '{ document: "d" }'),
      request(10, '{ document: "d", owner: App::User::"bob" }'),
      request(20, '{ document: "d" }', { who: "o'brien" }),
      request(30, '{ document: "d" }', { who: 'a"b' }),
    ],
    skipValidation: true,
  },
  {
    name: 'set_arguments',
    policies: [
      oneOf('P::Count([context.input.document, "x", context.input.note]).n', ['2', '3']),
      oneOf('P::Count(context.input.tags).n', ['0', '1', '2', '-1']),
      oneOf('P::Count([]).n', ['0']),
      oneOf('P::Units([context.input.document, context.input.note]).n', ['0', '1']),
    ].join('\n'),
    providers: { availableProviders: {
      'P::Count': { argumentTypes: [set(string)], outputType: record({ n: integer }), implementation: rhai('fn evaluate(xs) { if type_of(xs) == "()" { return #{ n: -1 }; } #{ n: xs.len() } }') },
      'P::Units': { argumentTypes: [set(string)], outputType: record({ n: integer }),
        implementation: rhai('fn evaluate(xs) { let n = 0; for x in xs { if type_of(x) == "()" { n += 1; } } #{ n: n } }') },
    } },
    trace: [
      request(0, '{ document: "d" }'),
      request(10, '{ document: "d", note: "n", tags: ["a", "b"] }'),
      request(20, '{ document: "d", tags: [] }'),
    ],
    skipValidation: true,
  },
  {
    name: 'output_methods',
    policies: [
      `permit (${READ}) when { P::Risk(context.input.document).above(decimal("0.5")) };`,
      `permit (${READ}) when { P::Risk(context.input.document).label().name == "high" };`,
      `permit (${READ}) when { P::Risk(context.input.document).doubled().doubled().score.greaterThan(decimal("1.5")) };`,
      `permit (${READ}) when { P::Risk(context.input.document).grade() == P::Level::"HIGH" };`,
    ].join('\n'),
    providers: {
      entityTypes: { 'P::Level': { enum: ['LOW', 'HIGH'] } },
      availableProviders: { 'P::Risk': {
        argumentTypes: [string], outputType: record({ score: decimalType }),
        availableMethods: {
          above: { argumentTypes: [decimalType], outputType: bool },
          label: { argumentTypes: [], outputType: record({ name: string }) },
          doubled: { argumentTypes: [], outputType: record({ score: decimalType }) },
          grade: { argumentTypes: [], outputType: { paramType: 'entity', entityType: 'P::Level' } },
        },
        implementation: rhai(`fn evaluate(d) {
          if d == "high" { return #{ score: parse_decimal("0.9") }; }
          if d == "mid" { return #{ score: parse_decimal("0.5") }; }
          if d == "stage_is_string" { return "oops"; }
          if d == "stage_has_extra" { return #{ score: parse_decimal("0.9"), extra: 1 }; }
          if d == "label_wrong" { return #{ score: parse_decimal("0.1234") }; }
          if d == "grade_bad" { return #{ score: parse_decimal("0.7777") }; }
          #{ score: parse_decimal("0.1") }
        }
        fn above(o, t) { if type_of(o) != "map" { return false; } o.score > t }
        fn label(o) {
          if type_of(o) != "map" { return #{ name: "none" }; }
          if o.score == parse_decimal("0.1234") { return #{ name: 5 }; }
          if o.score > parse_decimal("0.5") { #{ name: "high" } } else { #{ name: "low" } }
        }
        fn doubled(o) { if type_of(o) != "map" { return #{ score: parse_decimal("0.0") }; } #{ score: o.score + o.score } }
        fn grade(o) {
          if type_of(o) != "map" { return "LOW"; }
          if o.score == parse_decimal("0.7777") { return "MEDIUM"; }
          if o.score > parse_decimal("0.5") { "HIGH" } else { "LOW" }
        }`),
      } },
    },
    trace: documents('low', 'mid', 'high', 'stage_is_string', 'stage_has_extra', 'label_wrong', 'grade_bad'),
  },
  {
    // docs/providers.md, difference 4. Both implementations accept this policy set; the verdicts differ.
    // The reference reads the top-level `note` when `input.note` is missing (rule 1); its specification,
    // and this implementation, read nothing (rule 0). `REFERENCE_CONTEXT_FALLBACK` in src/providers.ts
    // switches this side: with it on, this case matches the reference and `differsByDesign` goes.
    name: 'absent_context_path_with_same_named_top_level_attribute',
    schema: `namespace App { entity User; entity Doc;
      action "Read" appliesTo { principal: [User], resource: [Doc], context: { input: { document: String, note?: String }, note: String } }; }`,
    policies: oneOf('P::Kind(context.input.note).kind', ['"()"', '"string"']),
    providers: { availableProviders: { 'P::Kind': { argumentTypes: [string], outputType: record({ kind: string }), implementation: rhai('fn evaluate(x) { #{ kind: type_of(x) } }') } } },
    trace: [
      '@0 scope(principal: App::User::"alice", resource: App::Doc::"d1") request_context(input: { document: "d" }, note: "top") ' +
        'App::Action::"Read"::request(input: { document: "d" }, note: "top", callerPrincipal: App::User::"alice", callerResource: App::Doc::"d1", requestId: "r0")',
      '@10 scope(principal: App::User::"alice", resource: App::Doc::"d1") request_context(input: { document: "d", note: "inner" }, note: "top") ' +
        'App::Action::"Read"::request(input: { document: "d", note: "inner" }, note: "top", callerPrincipal: App::User::"alice", callerResource: App::Doc::"d1", requestId: "r10")',
    ],
    differsByDesign: '@0 (time point 0): ALLOW  [rules: 0]\n@10 (time point 1): ALLOW  [rules: 1]',
  },
];

/** What the engine prints for a case, in the reference CLI's layout. */
export function ours(c: Case): { output: string; unsupported: string[] } {
  const json = JSON.stringify(c.providers);
  const corpus = corpusProviders('/nonexistent', json);
  const build = () => new Engine({
    policies: c.policies, schema: c.schema ?? SCHEMA,
    providers: { declarations: json, implementations: corpus.implementations },
  });
  const engine = c.skipValidation ? unvalidated(build) : build();
  const lines: string[] = [];
  parseTrace(c.trace.join('\n')).forEach((ev, i) => {
    const d = engine.process(ev).decision;
    if (!d) return;
    lines.push(`@${ev.ts} (time point ${i}): ${d.allowed ? 'ALLOW' : 'DENY'}${d.rules.length ? `  [rules: ${d.rules.join(', ')}]` : ''}`);
    for (const e of d.errors) lines.push(`    error: ${e}`);
  });
  return { output: lines.join('\n'), unsupported: corpus.unsupported };
}

/**
 * What is compared. The reference lists the determining rules in no fixed
 * order, so they are sorted. A script's own error text is Rhai's in the
 * reference and the harness interpreter's here; only that the call failed,
 * and whose it was, is compared.
 */
const sortRules = (line: string): string =>
  line.trimEnd().replace(/\[rules: ([\d, ]+)\]$/, (_, list: string) => `[rules: ${list.split(', ').map(Number).sort((a, b) => a - b).join(', ')}]`);
export const comparable = (output: string): string =>
  output.split('\n').map((l) => sortRules(l)
    .replace(/^(\s+error: provider `[^`]+`(?:: method `[^`]+`)?)(: script error calling `[^`]+`| failed): .*$/, '$1: (the script failed)')).join('\n');

const FIXTURE = join(import.meta.dirname, 'fixtures/provider-reference.json');
export const recorded = (): { reference: string; outputs: Record<string, string> } => JSON.parse(readFileSync(FIXTURE, 'utf8')) as { reference: string; outputs: Record<string, string> };

function record_(binary: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'dogwood-ts-providers-'));
  const outputs: Record<string, string> = {};
  try {
    for (const c of CASES) {
      const at = join(dir, c.name);
      mkdirSync(at);
      writeFileSync(join(at, 'schema.cedarschema'), c.schema ?? SCHEMA);
      writeFileSync(join(at, 'policy.dw'), c.policies);
      writeFileSync(join(at, 'providers.json'), JSON.stringify(c.providers));
      writeFileSync(join(at, 'trace.log'), `${c.trace.join('\n')}\n`);
      let out: string;
      try {
        out = execFileSync(binary, ['replay', '--policy-schema', join(at, 'schema.cedarschema'), '--providers', join(at, 'providers.json'), '--trace', join(at, 'trace.log'), join(at, 'policy.dw')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        const failed = e as { stdout?: string; stderr?: string };
        out = `${failed.stdout ?? ''}\nFAILED: ${failed.stderr ?? String(e)}`;
      }
      // Rules are sorted so that recording again gives the same file.
      outputs[c.name] = out.trimEnd().split('\n').map(sortRules).join('\n');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
  writeFileSync(FIXTURE, `${JSON.stringify({ reference: version, outputs }, null, 2)}\n`);
  console.log(`recorded ${CASES.length} cases from ${version}`);
}

/**
 * How a case stands against the recording: `same`, `by design` (it differs,
 * and in exactly the way the case says it must), or `different`.
 */
export function compare(c: Case, reference: string | undefined): { verdict: 'same' | 'by design' | 'different'; reference: string; ours: string; unsupported: string[] } {
  const got = ours(c);
  const want = comparable(reference ?? '(not recorded)'), mine = comparable(got.output);
  const verdict = got.unsupported.length ? 'different'
    : c.differsByDesign === undefined ? (mine === want ? 'same' : 'different')
      : mine === comparable(c.differsByDesign) && mine !== want && reference !== undefined ? 'by design' : 'different';
  return { verdict, reference: want, ours: mine, unsupported: got.unsupported };
}

if (process.argv[1]?.endsWith('provider-differential.ts')) {
  if (process.argv[2] === '--record') record_(process.argv[3] ?? (() => { throw new Error('--record needs the path to the reference binary'); })());
  const want = recorded().outputs;
  const count = { same: 0, 'by design': 0, different: 0 };
  for (const c of CASES) {
    const r = compare(c, want[c.name]);
    count[r.verdict]++;
    console.log(`${{ same: 'same     ', 'by design': 'BY DESIGN', different: 'DIFFERENT' }[r.verdict]} ${c.name}`);
    if (r.verdict === 'same') continue;
    for (const u of r.unsupported) console.log(`    not run: ${u}`);
    const a = r.reference.split('\n'), b = r.ours.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) console.log(`    reference: ${a[i] ?? ''}\n    ours:      ${b[i] ?? ''}`);
  }
  console.log(`provider differential: ${count.same} of ${CASES.length} cases match the reference, ${count['by design']} differ by design (docs/providers.md), ${count.different} differ unexpectedly`);
  if (count.different) process.exitCode = 1;
}
