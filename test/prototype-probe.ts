/**
 * What test/pollution.test.ts and test/postgres/pollution.pgtest.ts share: the
 * property names the source mentions, and a probe that reports every read of
 * one of them that a prototype answered.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/** Every property name that occurs in the source, from its syntax tree. */
export function sourcePropertyNames(): string[] {
  const found = new Set<string>();
  const name = (n: import('typescript').Node | undefined): void => {
    if (n && (ts.isIdentifier(n) || ts.isStringLiteralLike(n))) found.add(n.text);
  };
  for (const file of readdirSync(SRC, { recursive: true }) as string[]) {
    if (!file.endsWith('.ts')) continue;
    const source = ts.createSourceFile(file, readFileSync(`${SRC}${file}`, 'utf8'), ts.ScriptTarget.ESNext, true);
    const visit = (n: import('typescript').Node): void => {
      if (ts.isPropertyAccessExpression(n)) name(n.name);
      else if (ts.isElementAccessExpression(n)) name(n.argumentExpression);
      else if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n) || ts.isPropertySignature(n) || ts.isPropertyDeclaration(n) || ts.isMethodSignature(n)) name(n.name);
      else if (ts.isBindingElement(n)) name(n.propertyName ?? n.name);
      else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword) name(n.left);
      else if (ts.isCallExpression(n) && /^(own|Object\.hasOwn)$/.test(n.expression.getText(source))) name(n.arguments[1]);
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  return [...found].filter((n) => /^[A-Za-z_$][\w$]*$/.test(n)).sort();
}

/** Array indexes, as property names: a read past the end of an array, or of `[-1]`, asks the prototype too. */
export const INDEXES = ['-1', ...Array.from({ length: 41 }, (_, i) => String(i))];

/**
 * Run `f` with every one of those names an accessor on `Object.prototype`, and return every read that
 * the accessor answered, by the line of `src/` that made it. A read of a name that no object on the way
 * answers calls the getter, whatever would have been done with the value; the getter answers `undefined`,
 * as an absent property does, so nothing else in the process behaves differently (the database driver
 * included). An assignment through the accessor makes the own property it would have made without it.
 * `except`: names to leave alone, for a caller whose other code cannot run with them there.
 */
export async function probing(f: () => unknown, except: readonly string[] = []): Promise<{ names: number; asked: Map<string, number> }> {
  const names = [...sourcePropertyNames(), ...INDEXES].filter((n) => n !== 'then' && !except.includes(n) && !Object.hasOwn(Object.prototype, n));
  const asked = new Map<string, number>();
  let busy = false;
  const here = fileURLToPath(new URL('../', import.meta.url));
  const note = (name: string): void => {
    if (busy) return;
    busy = true;
    try {
      // Who asked: the nearest frame that is a file (a built-in such as JSON.stringify asks on behalf of its caller).
      // Only reads made by the source count: the test runner, the database driver and the tests make their own.
      const frame = new Error().stack!.split('\n').slice(3).find((l) => /\(?(file:\/\/)?\/[^)]*:\d+:\d+\)?$/.test(l) && !l.includes('node:'));
      if (frame !== undefined && frame.includes(`${here}src/`)) {
        const at = `${name} at ${frame.slice(frame.indexOf(`${here}src/`) + here.length).replace(/:\d+\)?$/, '')}`;
        asked.set(at, (asked.get(at) ?? 0) + 1);
      }
    } finally { busy = false; }
  };
  for (const name of names) {
    // Descriptors with no prototype: `get`, `set`, `value` and `writable` are among the names being probed.
    Object.defineProperty(Object.prototype, name, {
      __proto__: null,
      configurable: true,
      get() { note(name); return undefined; },
      set(value: unknown) { Object.defineProperty(this, name, { __proto__: null, value, writable: true, enumerable: true, configurable: true } as PropertyDescriptor); },
    } as PropertyDescriptor);
  }
  try { await f(); } finally { for (const name of names) delete (Object.prototype as Record<string, unknown>)[name]; }
  return { names: names.length, asked };
}
