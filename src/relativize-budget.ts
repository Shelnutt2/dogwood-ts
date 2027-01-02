/**
 * The node budget of temporal leaves, as the reference spends it.
 *
 * The reference adds the event schema's pins to every predicate of a leaf
 * (`event_schema/pin.rs`) and refuses a leaf that is then larger than the
 * budget (`api.rs`, `lower_entry`). Under a universal symmetric pin it goes on
 * to rewrite every leaf to its key-local form (`event_schema/relativize.rs`),
 * charging each node the rewrite creates to one budget for the whole policy
 * text, and refuses the set when the budget runs out (`api.rs`, `merge`).
 *
 * This implementation evaluates the authored leaf over a history partitioned
 * by the pinned key, so it builds none of that. To refuse the same policy
 * sets, this file counts what the reference would have built: the same sizes
 * and the same charges, constructor by constructor, with no tree.
 */
import type { Cond, Expr, Policy, Term } from './ast.ts';
import { DogwoodError } from './lexer.ts';
import { MAX_NODES, conditionSize, termSize } from './node-size.ts';
import type { EventSchema, Pin, Schema } from './schema.ts';
import { uid } from './values.ts';
import { hasOwn } from './own.ts';

/** The names bound around a node, innermost first, and whether each is a `Timepoint`. */
type Scope = { name: string; timepoint: boolean; outer: Scope } | null;
type Pred = Extract<Cond, { c: 'pred' }>;
type Cmp = Extract<Cond, { c: 'cmp' }>;

const ORDERS = new Set(['<', '<=', '>', '>=']);
const symmetric = (p: Pin): boolean => p.ref.root === 'context' || p.ref.path.length === 0;
/** A text that two pins share exactly when they pin one path to one part of the request. */
const pinKey = (p: Pin): string => JSON.stringify([p.ref.root, p.path, p.ref.path]);

const bind = (names: { name: string; type: string }[], scope: Scope): Scope => {
  for (const b of names) scope = { name: b.name, timepoint: b.type === 'Timepoint', outer: scope };
  return scope;
};
const timepoint = (t: Term, scope: Scope): boolean => {
  if (t.t !== 'var') return false;
  for (let s = scope; s; s = s.outer) if (s.name === t.name) return s.timepoint;
  return false;
};
/**
 * `unorder_timepoints` (`extension/temporal/timepoints.rs`): whether a comparison orders
 * timepoints or computes with one. The reference replaces such a comparison by `0 == 1`
 * before it counts or rewrites the leaf.
 */
function unordered(c: Cmp, scope: Scope): boolean {
  if (ORDERS.has(c.op) && (timepoint(c.l, scope) || timepoint(c.r, scope))) return true;
  const sums: Term[] = [c.l, c.r];
  for (let t = sums.pop(); t; t = sums.pop()) {
    if (t.t !== 'arith') continue;
    if (timepoint(t.l, scope) || timepoint(t.r, scope)) return true;
    sums.push(t.l, t.r);
  }
  return false;
}
/**
 * `implies_mine`: whether a condition can only hold at an event of the request's own key,
 * which is when a predicate is reached through `&&` and `exists` alone.
 */
function mine(c: Cond): boolean {
  const todo: Cond[] = [c];
  for (let x = todo.pop(); x; x = todo.pop()) {
    if (x.c === 'pred') return true;
    if (x.c === 'and') todo.push(x.l, x.r);
    else if (x.c === 'exists') todo.push(x.body);
  }
  return false;
}

/** What the temporal leaves of one policy text cost the reference; each number stops at `MAX_NODES + 1`. */
export interface LeafCosts {
  /** The largest leaf once every predicate has the pins of its event (`lower_entry`'s check). */
  pinned: number;
  /** What cloning or rewriting the leaves charges to the one budget of the text (`merge`). */
  charged: number;
}

/**
 * The costs of the temporal leaves of a policy text. The reference derives one
 * event per action of the Cedar schema and declared kind.
 */
export function leafCosts(leaves: Cond[], schema: Schema, events: EventSchema): LeafCosts {
  const decls = [...events.kinds.values()];
  const derived = schema.actions.size * decls.length;
  // `universal_pins`: the symmetric pins of the first derived event that every derived event has.
  // Looked up, not compared pin by pin: a declaration may have as many pins as its text has room for.
  const keys = derived ? decls.map((d) => new Set(d.pins.map(pinKey))) : [];
  const universal = derived ? decls[0]!.pins.filter((p) => { const key = pinKey(p); return symmetric(p) && keys.every((d) => d.has(key)); }).length : 0;
  // `mu`: one predicate per derived event, each with the universal pins as its arguments, joined by `or`.
  const mu = derived * (1 + universal) + (derived - 1);
  /** `guard_mine`: a body that can hold at another key's event is conjoined with `mu`. */
  const guard = (body: Cond): number => (mine(body) ? 0 : mu + 1);
  /** The pins `inject_into_predicate` appends: those of the predicate's event; a predicate that names no derived event gets none. */
  const pins = (c: Pred): number => (schema.actions.has(uid({ type: c.ns, id: c.action })) ? events.kinds.get(c.kind)?.pins.length ?? 0 : 0);

  const OVER = MAX_NODES + 1;
  /** `inject_pins`, counted: the nodes of the leaf with its pins, before anything else touches it. */
  const pinnedSize = (leaf: Cond): number => {
    let n = conditionSize(leaf);
    const conds: Cond[] = [leaf];
    const terms: Term[] = [];
    for (;;) {
      const c = conds.pop();
      if (c) {
        switch (c.c) {
          case 'and': conds.push(c.l, c.r); break;
          case 'since': conds.push(c.left, c.right); break;
          case 'not': conds.push(c.e); break;
          case 'formerly':
          case 'previous':
          case 'exists': conds.push(c.body); break;
          case 'refine': conds.push(c.base); break;
          case 'pred': n += pins(c); break;
          case 'cmp': terms.push(c.l, c.r); break;
          default: break;
        }
        continue;
      }
      const t = terms.pop();
      if (!t) return Math.min(n, OVER);
      if (t.t === 'arith') terms.push(t.l, t.r);
      else if (t.t === 'count' || t.t === 'sum') conds.push(t.body);
    }
  };

  /**
   * One node of a leaf on its way through `unorder_timepoints` and then a clone (no universal
   * pin) or `Cx::rewrite`. What the reference builds for the node, its own nodes only, is
   * `size`; building it charges `size + extra`; and it is cloned with the anchors it stands
   * in, `copies` times in all, each clone charged in full.
   */
  type Item = { c: Cond; scope: Scope; copies: number } | { t: Term; scope: Scope; copies: number };
  let charged = 0;
  const charge = (leaf: Cond): void => {
    const todo: Item[] = [{ c: leaf, scope: null, copies: 0 }];
    for (let at = todo.pop(); at; at = todo.pop()) {
      const { scope, copies } = at;
      // A node is at least one node, so this many clones of it alone spend the budget.
      if (copies > MAX_NODES) { charged = OVER; return; }
      let size = 1;
      let extra = 0;
      if (hasOwn(at, 't')) {
        const t = at.t;
        if (t.t === 'arith') todo.push({ t: t.l, scope, copies }, { t: t.r, scope, copies });
        else if (t.t === 'count' || t.t === 'sum') {
          // An aggregation is a term holding an aggregation; its body is a condition like any other.
          size = 2;
          todo.push({ c: t.body, scope: bind(t.for, scope), copies });
        } else size = termSize(t);
      } else {
        const c = at.c;
        switch (c.c) {
          case 'and': todo.push({ c: c.l, scope, copies }, { c: c.r, scope, copies }); break;
          case 'not': todo.push({ c: c.e, scope, copies }); break;
          case 'exists': todo.push({ c: c.body, scope: bind([c.v], scope), copies }); break;
          case 'cmp':
            // `0 == 1` is a comparison of two terms.
            if (unordered(c, scope)) size = 3;
            else todo.push({ t: c.l, scope, copies }, { t: c.r, scope, copies });
            break;
          case 'formerly':
            if (universal) size = 1 + guard(c.body);
            todo.push({ c: c.body, scope, copies });
            break;
          case 'previous':
            if (universal) {
              // `rewrite_previous`: the anchor `formerly within w (body && tp(tj))` is built once and cloned once,
              // and both stand in the result: 31 nodes and `mu` around two bodies, each guarded.
              size = mu + 31 + 2 * guard(c.body);
              todo.push({ c: c.body, scope, copies: 2 * copies + 1 });
            } else todo.push({ c: c.body, scope, copies });
            break;
          case 'since': {
            if (!universal) { todo.push({ c: c.left, scope, copies }, { c: c.right, scope, copies }); break; }
            const g = guard(c.right);
            if (c.left.c === 'not' && mine(c.left.e)) {
              // The negated-left idiom stays a `since`: `!left since within w right`.
              size = 2 + g;
              todo.push({ c: c.left.e, scope, copies }, { c: c.right, scope, copies });
            } else {
              // `rewrite_since`: the anchor is built once and cloned three times, and only the clones stay
              // (58 nodes and `mu` twice around three guarded right sides and the left side); the anchor
              // that was built, its guard included, is charged and dropped.
              size = 2 * mu + 58 + 3 * g;
              extra = 3 + g;
              todo.push({ c: c.left, scope, copies }, { c: c.right, scope, copies: 3 * copies + 3 });
            }
            break;
          }
          case 'pred': size = conditionSize(c) + pins(c); break;
          case 'refine':
            // `Cx::refine`: the base rewritten, under a node that holds copies of the fields.
            size = conditionSize(c) - conditionSize(c.base);
            todo.push({ c: c.base, scope, copies });
            break;
          // A timepoint, and what macro expansion leaves none of (a call, a parameter): cloned.
          default: size = conditionSize(c); break;
        }
      }
      charged += size + extra + copies * size;
      if (charged > MAX_NODES) { charged = OVER; return; }
    }
  };

  let pinned = 0;
  for (const leaf of leaves) pinned = Math.max(pinned, pinnedSize(leaf));
  for (const leaf of leaves) {
    charge(leaf);
    if (charged > MAX_NODES) break;
  }
  return { pinned, charged };
}

/** Every temporal block of the policies, in source order. */
export function temporalLeaves(policies: Policy[]): Cond[] {
  const out: Cond[] = [];
  const stack: Expr[] = [];
  const all = (items: Expr[]): void => { for (let i = items.length - 1; i >= 0; i--) stack.push(items[i]!); };
  for (const p of policies) {
    for (let i = p.conditions.length - 1; i >= 0; i--) stack.push(p.conditions[i]!.expr);
    for (let e = stack.pop(); e; e = stack.pop()) {
      switch (e.t) {
        case 'temporal': out.push(e.cond); break;
        case 'or':
        case 'and':
        case 'bin': stack.push(e.r, e.l); break;
        case 'not':
        case 'neg':
        case 'attr':
        case 'has':
        case 'like': stack.push(e.e); break;
        case 'is': if (e.in) stack.push(e.in); stack.push(e.e); break;
        case 'if': stack.push(e.b, e.a, e.c); break;
        case 'set': all(e.items); break;
        case 'record': for (let i = e.fields.length - 1; i >= 0; i--) stack.push(e.fields[i]![1]); break;
        case 'method': all(e.args); stack.push(e.e); break;
        case 'call':
        case 'ext':
        case 'pcall': all(e.args); break;
        default: break;
      }
    }
  }
  return out;
}

/**
 * Refuse a policy set whose temporal leaves the reference's lowering refuses
 * for their size: a leaf above the budget once pinned, or leaves whose clones
 * or key-local rewrites together charge more than the budget.
 */
export function checkLeafBudgets(policies: Policy[], schema: Schema, events: EventSchema): void {
  const costs = leafCosts(temporalLeaves(policies), schema, events);
  if (costs.pinned > MAX_NODES || costs.charged > MAX_NODES) throw new DogwoodError(`lowering exceeds the node budget of ${MAX_NODES}`);
}
