/**
 * No read in `src/` may be answered by a prototype (security review G-14 and
 * G-30; the rules are at the top of `src/own.ts`). This is the static half:
 * with the TypeScript type checker, every property read in the source is
 * looked at, and one that an object might not have as its own is refused:
 *
 * - a read of an optional member (`x?: T`), or of a member that some member
 *   of a union type lacks, directly or by destructuring;
 * - `key in object` and `for (key in object)`;
 * - a read with a computed key (`table[name]`) or through an index signature.
 *
 * What the engine builds has every member of its type (`x: T | undefined`);
 * what it receives is read with `own`, `hasOwn`, `member` or `ownCopy` from
 * `src/own.ts`, the one file these rules do not apply to. The two exceptions
 * are listed below, each with its reason. `test/pollution.test.ts` is the
 * dynamic half.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type TS from 'typescript';

const ts = createRequire(import.meta.url)('typescript') as typeof TS;
const ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * A comment `// prototype-read: <why>` on the line of a read, or the line
 * above it, lets that read ask the prototype chain. Each use is counted here,
 * so that adding one changes this file.
 */
const MARKED = new Map([
  // A promise's `then` is its class's: the test for "is this a promise" has to ask the chain, as `await` does.
  ['src/providers.ts', 1],
]);
/**
 * Files in which a row of a query result is read by column name. A row is the
 * driver's object, and every column a statement selects is an own property of
 * it, so a column read is never answered by a prototype; the statements are
 * fixed text in the same file. Only reads of an object whose type is the bare
 * `Record<string, unknown>` are let through, and only by a literal name.
 */
const ROW_READS = new Set(['src/postgres-store.ts']);

export interface Finding { at: string; why: string; text: string }

/** Check the files under `ROOT + dir` (all of them, or the one named). */
export function prototypeReads(dir = 'src/', only?: string): { findings: Finding[]; marked: Map<string, number>; reads: number } {
  const config = ts.getParsedCommandLineOfConfigFile(`${ROOT}tsconfig.postgres.json`, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  })!;
  // Every file of `src/`: the core and the Postgres entry.
  const files = only ? [`${ROOT}${dir}${only}`] : ts.sys.readDirectory(`${ROOT}${dir}`, ['.ts']);
  const program = ts.createProgram(files, config.options);
  const checker = program.getTypeChecker();
  const findings: Finding[] = [];
  const marked = new Map<string, number>();
  let reads = 0;

  const parts = (t: TS.Type): TS.Type[] => (t.isUnion() ? t.types.flatMap(parts) : [t]);
  const fromLibrary = (d: TS.Declaration | undefined): boolean => d !== undefined && program.isSourceFileDefaultLibrary(d.getSourceFile());
  /** Why an object of type `t` might not have `name` as its own, or null. */
  const absent = (t: TS.Type, name: string): string | null => {
    for (const part of parts(t)) {
      if (part.flags & ts.TypeFlags.Any) return 'the object is `any`';
      if (part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) continue;
      const apparent = checker.getApparentType(part);
      const property = checker.getPropertyOfType(apparent, name);
      if (!property) return checker.getIndexInfoOfType(apparent, ts.IndexKind.String) ? 'read through an index signature' : 'a member of the union does not have it';
      const declaration = property.declarations?.[0];
      // What the language's own types declare (a method of Map, `length` of an array) is not ours to check.
      if (fromLibrary(declaration)) continue;
      if (property.flags & ts.SymbolFlags.Optional) {
        // A class field is assigned in the constructor, optional or not.
        if (declaration && ts.isPropertyDeclaration(declaration) && ts.isClassLike(declaration.parent)) continue;
        return 'the member is optional';
      }
    }
    return null;
  };
  const isRow = (t: TS.Type): boolean => {
    const apparent = checker.getApparentType(t);
    return checker.getPropertiesOfType(apparent).length === 0 && checker.getIndexInfoOfType(apparent, ts.IndexKind.String) !== undefined;
  };

  for (const source of program.getSourceFiles()) {
    const file = relative(ROOT, source.fileName);
    if (source.isDeclarationFile || !file.startsWith(dir) || file === 'src/own.ts') continue;
    const lines = source.text.split('\n');
    const report = (node: TS.Node, why: string): void => {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      if (/\/\/ prototype-read: \S/.test(lines[line]!) || /^\s*\/\/ prototype-read: \S/.test(lines[line - 1] ?? '')) {
        marked.set(file, (marked.get(file) ?? 0) + 1);
        return;
      }
      findings.push({ at: `${file}:${line + 1}`, why, text: node.getText(source).replace(/\s+/g, ' ').slice(0, 80) });
    };
    const isWrite = (node: TS.Node): boolean =>
      ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    const visit = (node: TS.Node): void => {
      if (ts.isPropertyAccessExpression(node) && !ts.isPrivateIdentifier(node.name)) {
        reads++;
        if (!isWrite(node)) {
          const why = absent(checker.getTypeAtLocation(node.expression), node.name.text);
          if (why) report(node, why);
        }
      } else if (ts.isElementAccessExpression(node) && !isWrite(node)) {
        reads++;
        const object = checker.getTypeAtLocation(node.expression);
        const key = node.argumentExpression;
        const keys = parts(checker.getTypeAtLocation(key));
        if (keys.every((k) => k.isStringLiteral())) {
          // One of a few literal names: a read of each.
          for (const k of keys) {
            const why = absent(object, (k as TS.StringLiteralType).value);
            if (why && !(ROW_READS.has(file) && ts.isStringLiteralLike(key) && isRow(object))) { report(node, why); break; }
          }
        } else {
          // An index into an array, a typed array or a string is not a property name anyone could have set.
          const indexed = parts(object).every((p) => {
            const apparent = checker.getApparentType(p);
            return Boolean(p.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) || checker.isArrayLikeType(apparent) || /^(Uint|Int|Float|BigInt|BigUint)\d+(Clamped)?Array$/.test(apparent.symbol?.name ?? '');
          });
          const numeric = keys.every((k) => Boolean(k.flags & ts.TypeFlags.NumberLike));
          if (!(indexed && numeric)) report(node, 'read with a computed key');
        }
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword) {
        report(node, '`in` asks the prototype chain');
      } else if (ts.isForInStatement(node)) {
        report(node, '`for...in` walks the prototype chain');
      } else if (ts.isObjectBindingPattern(node)) {
        const object = checker.getTypeAtLocation(node);
        for (const element of node.elements) {
          const name = element.propertyName ?? element.name;
          if (!ts.isIdentifier(name)) { if (!element.dotDotDotToken) report(element, 'destructured with a computed key'); continue; }
          if (element.dotDotDotToken) continue;
          reads++;
          const why = absent(object, name.text);
          if (why) report(element, `destructured: ${why}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { findings, marked, reads };
}

test('no read in src/ can be answered by a prototype (static check of every property read)', () => {
  const { findings, marked, reads } = prototypeReads();
  assert.deepEqual(findings.map((f) => `${f.at}: ${f.why}: ${f.text}`), []);
  assert.deepEqual([...marked].sort(), [...MARKED].sort(), 'the reads marked `prototype-read:` are the ones listed in this test');
  // The check looked at the source: thousands of reads, not none.
  assert.ok(reads > 5000, `${reads} reads checked`);
});

test('the static check refuses each kind of read a prototype could answer, and only those', () => {
  const file = 'own-reads-cases.ts';
  const { findings, marked } = prototypeReads('test/fixtures/', file);
  const lines = readFileSync(`${ROOT}test/fixtures/${file}`, 'utf8').split('\n');
  const expected = lines.flatMap((line, i) => (/\/\/ BAD$/.test(line) ? [i + 1] : []));
  assert.ok(expected.length >= 9);
  assert.deepEqual([...new Set(findings.map((f) => Number(f.at.split(':')[1])))].sort((a, b) => a - b), expected, JSON.stringify(findings, null, 1));
  assert.deepEqual([...marked], [[`test/fixtures/${file}`, 1]]);
});
