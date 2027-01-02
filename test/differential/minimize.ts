/** Shrinks a disagreeing case while it keeps disagreeing in the same way. */
import type { Case } from './case.ts';

/** Does this (smaller) case still show the disagreement being minimized? */
export type StillFails = (c: Case) => Promise<boolean>;

/** The `when`/`unless` clauses of one policy statement, as [start, end) spans. */
export function clauseSpans(statement: string): [number, number][] {
  const spans: [number, number][] = [];
  let depth = 0, i = 0, open = -1;
  const word = /[A-Za-z_][A-Za-z0-9_]*/y;
  while (i < statement.length) {
    const c = statement[i]!;
    if (c === '"') {
      i++;
      while (i < statement.length && statement[i] !== '"') i += statement[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c === '/' && statement[i + 1] === '/') {
      while (i < statement.length && statement[i] !== '\n' && statement[i] !== '\r') i++;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0 && c === '}' && open >= 0) { spans.push([open, i + 1]); open = -1; }
    } else if (depth === 0 && /[A-Za-z_]/.test(c)) {
      word.lastIndex = i;
      const w = word.exec(statement)![0];
      if ((w === 'when' || w === 'unless') && open < 0) open = i;
      i += w.length;
      continue;
    }
    i++;
  }
  return spans;
}

/** Remove list items greedily: halves first, then smaller chunks, then single items. */
async function shrinkList<T>(items: T[], accept: (next: T[]) => Promise<boolean>, budget: { left: number }): Promise<T[]> {
  let cur = items;
  for (let size = Math.max(1, Math.floor(cur.length / 2)); size >= 1; size = Math.floor(size / 2)) {
    let i = cur.length - size;
    while (i >= 0 && budget.left > 0) {
      const next = [...cur.slice(0, i), ...cur.slice(i + size)];
      budget.left--;
      if (next.length < cur.length && (await accept(next))) cur = next;
      i -= size;
    }
    if (size === 1) break;
  }
  return cur;
}

/**
 * Greedy reduction: drop whole statements, then trace lines, then individual
 * `when`/`unless` clauses, then the macro library override. Each candidate
 * costs one run of both implementations; `maxSteps` bounds the total.
 */
export async function minimize(c: Case, stillFails: StillFails, maxSteps = 400): Promise<Case> {
  const budget = { left: maxSteps };
  let cur = c;
  for (let round = 0; round < 2 && budget.left > 0; round++) {
    const before = JSON.stringify(cur);
    cur = { ...cur, trace: await shrinkList(cur.trace, (trace) => stillFails({ ...cur, trace }), budget) };
    cur = { ...cur, statements: await shrinkList(cur.statements, (statements) => stillFails({ ...cur, statements }), budget) };
    for (let s = 0; s < cur.statements.length && budget.left > 0; s++) {
      for (;;) {
        const text = cur.statements[s]!;
        let shrunk = false;
        for (const [a, b] of clauseSpans(text).reverse()) {
          if (budget.left-- <= 0) break;
          const next = { ...cur, statements: cur.statements.map((x, k) => (k === s ? text.slice(0, a) + text.slice(b) : x)) };
          if (await stillFails(next)) { cur = next; shrunk = true; break; }
        }
        if (!shrunk) break;
      }
    }
    if (cur.macros !== undefined && budget.left-- > 0) {
      const { macros: _dropped, ...rest } = cur;
      if (await stillFails(rest)) cur = rest;
    }
    if (JSON.stringify(cur) === before) break;
  }
  return cur;
}
