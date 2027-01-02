/**
 * Finds the policies whose scope can match a request, so that a decision over
 * a large policy set does not look at every policy.
 *
 * It is a filter in front of the scope check in `authorize`, never instead of
 * it: every policy it returns still has its whole scope checked, and it
 * returns every policy that check could pass (more is allowed, fewer is not).
 * Policies come back in policy order, which is what keeps `Decision.rules`
 * and the order of errors as they are without it.
 *
 * Policies are filed under what their action scope names (`action == A`
 * under A, `action in G` under G, no constraint under "any") and, below
 * that, under what their principal and resource scopes require (an exact
 * entity, an entity type, or nothing). A request for action A looks under A,
 * under every group A is in, and under "any".
 */
import { own } from './own.ts';
import type { EntityScope, Policy } from './ast.ts';
import type { Schema } from './schema.ts';
import type { Event } from './trace.ts';
import { uid } from './values.ts';

/** principal requirement, then resource requirement: the policies, ascending. */
type Filed = Map<string, Map<string, number[]>>;

const ANY = '*';
/** The filing key of one entity. Not its uid: quoting the id of a request's principal reads it far more slowly than this does. */
const exactly = (e: { type: string; id: string }): string => `=${e.type.length}:${e.type}${e.id}`;
/** What a scope requires of an entity, as a filing key. */
function requirement(c: EntityScope): string {
  if (c.target && c.op === '==') return exactly(c.target);
  if (c.is) return `T${c.is}`;
  return ANY;
}

export class PolicyIndex {
  private total: number;
  private any: Filed = new Map();
  /** `action == A`, by A. */
  private exact = new Map<string, Filed>();
  /** `action in G`, by G. */
  private groups = new Map<string, Filed>();
  /** Each declared action's own uid and every group it is in, or null when that cannot be known from the schema alone. */
  private ancestors = new Map<string, string[] | null>();
  private schema: Schema;

  constructor(policies: readonly Policy[], schema: Schema) {
    this.total = policies.length;
    this.schema = schema;
    const file = (into: Filed, p: Policy, i: number): void => {
      const pk = requirement(p.principal), rk = requirement(p.resource);
      let byResource = into.get(pk);
      if (!byResource) into.set(pk, (byResource = new Map()));
      const list = byResource.get(rk);
      // A policy naming the same action twice is filed once.
      if (!list) byResource.set(rk, [i]); else if (list[list.length - 1] !== i) list.push(i);
    };
    const under = (map: Map<string, Filed>, key: string): Filed => {
      let f = map.get(key);
      if (!f) map.set(key, (f = new Map()));
      return f;
    };
    policies.forEach((p, i) => {
      if (p.action.op === 'any') file(this.any, p, i);
      else for (const t of p.action.targets) file(under(p.action.op === '==' ? this.exact : this.groups, uid(t)), p, i);
    });
  }

  /** How the policies are filed, for the plan report. */
  get shape(): { total: number; byAction: number; anyAction: number } {
    let any = 0;
    for (const m of this.any.values()) for (const l of m.values()) any += l.length;
    return { total: this.total, byAction: this.total - any, anyAction: any };
  }

  /**
   * `action` and everything it is a member of, following the schema's action
   * hierarchy exactly as the scope check does. Null when the walk reaches
   * something the schema does not declare as an action: its parents would
   * then come from the request's entities, which only the full check reads.
   */
  private closure(action: string): string[] | null {
    const known = this.ancestors.get(action);
    if (known !== undefined) return known;
    const seen = new Set<string>();
    const todo = [action];
    let out: string[] | null = [];
    while (todo.length) {
      const x = todo.pop()!;
      if (seen.has(x)) continue;
      seen.add(x);
      const decl = this.schema.actions.get(x);
      if (!decl) { out = null; break; }
      out.push(x);
      todo.push(...decl.parents);
    }
    this.ancestors.set(action, out);
    return out;
  }

  /**
   * The policies whose scope may match `ev`, in policy order, or null when
   * every policy has to be checked.
   */
  candidates(ev: Event): number[] | null {
    const p = own(ev, 'principal'), r = own(ev, 'resource');
    // Without both, the scope check itself is what fails, per policy: leave it to run on all of them.
    if (!p || !r) return null;
    const action = uid({ type: ev.ns, id: ev.action });
    const groups = this.closure(action);
    if (!groups) return null;
    const pks = [exactly(p), `T${p.type}`, ANY], rks = [exactly(r), `T${r.type}`, ANY];
    const lists: number[][] = [];
    const take = (f: Filed | undefined): void => {
      if (!f) return;
      for (const pk of pks) {
        const byResource = f.get(pk);
        if (!byResource) continue;
        for (const rk of rks) { const l = byResource.get(rk); if (l) lists.push(l); }
      }
    };
    take(this.any);
    take(this.exact.get(action));
    for (const g of groups) take(this.groups.get(g));
    if (lists.length === 0) return [];
    if (lists.length === 1) return lists[0]!;
    // A policy can be filed under two groups the action is in; each list is ascending.
    const all: number[] = [];
    for (const l of lists) for (const i of l) all.push(i);
    all.sort((a, b) => a - b);
    let n = 0;
    for (let k = 0; k < all.length; k++) if (k === 0 || all[k] !== all[k - 1]) all[n++] = all[k]!;
    all.length = n;
    return all;
  }
}
