import type { Policy } from '../src/ast.ts';
/** Throws if a policy uses anything that needs macro expansion, history or an information provider. */
export function temporalFree(policies: Policy[]): void {
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (!x || typeof x !== 'object') return;
    const t = (x as { t?: string }).t;
    if (t === 'temporal' || t === 'call' || t === 'slot' || t === 'pcall') throw new Error(`unsupported: ${t}`);
    Object.values(x).forEach(walk);
  };
  walk(policies);
}
