/**
 * The request environments a policy is type checked in, and how one check
 * stands for every environment it cannot tell apart.
 *
 * Cedar checks a policy once in each request environment of the schema: each
 * action, times the principal types it applies to, times its resource types.
 * Under a schema of a thousand actions that is a thousand checks of every
 * policy, nearly all of which end at `action == …` in the scope. Checked that
 * way (`OneEnv`, which is the definition and what a policy with a finding is
 * always checked by) load time is rules times actions.
 *
 * What makes sharing sound is that a check has one way only to learn anything
 * about its environment: the `EnvReader` it is given. Each of its methods is a
 * question, and the check is a deterministic function of the policy, the
 * schema and the answers. So two environments that give the same answer to
 * every question a check asks are checked by the same steps, to the same
 * type, with the same number of findings, and read the same parts of the
 * schema's hierarchies.
 *
 * `ClassReader` runs the check on one environment of a set and, at each
 * question, divides the set by the answer (`EnvSet.split`): the check goes on
 * with the environments that answer as its own does, and the others are put
 * aside to be checked in turn, each part from its own first environment. When
 * a check ends, every environment left in its set has given its answers, so
 * its result is theirs. Nothing is assumed about which questions matter: the
 * key of a class is exactly the questions the check asked, in order, with the
 * answers it got, and a question that is not asked (the context of an action
 * the scope has already excluded) divides nothing.
 *
 * A division is computed from the answers of every environment in the set, by
 * the function that answers the check itself, and is kept for the policies
 * that ask the same question of the same set. Those answers are where the
 * schema's action hierarchy is followed, so its members are found for exactly
 * the nodes they are found for when every environment is checked, and the
 * hierarchy budget (`MAX_HIERARCHY_STEPS`) is spent the same.
 *
 * Two things are not shared. A finding names its action, so the text differs
 * within a class: a policy with any finding, in any class, is checked again
 * in every environment, in Cedar's order, and only that pass reports. And a
 * run that does not retrace the run that put its set aside (which determinism
 * rules out) is not trusted: the policy is checked in every environment.
 */
import { actionUid, isActionType, type ActionInfo, type Attr, type CedarSchema, type Ty } from './cedar-schema.ts';

/** An entity literal of a policy. `uid` is `actionUid(type, id)`: the key of the action it names, if it names one. */
export interface EntityLiteral { type: string; id: string; uid: string }

/** The actions whose context the reference's lowering adds a rule's leaves to, by uid: one set for each of its two passes. */
export interface Grafted { temporal: ReadonlySet<string>; provider: ReadonlySet<string> }

/** What `EnvReader.actionIn` answers. */
export type ActionIn =
  /** The subject is of no action type: the types decide. */
  | 'not-actions'
  /** No target is of an action type. */
  | 'no-action-target'
  /** A target is an action the schema does not declare. */
  | 'undeclared-target'
  /** The subject is one of the action targets, or a member of one. */
  | 'in'
  /** It is none of them, and a member of none. */
  | 'not-in';

/**
 * Everything a check reads of its request environment. A check may learn
 * about the environment in no other way: that is what lets one check stand
 * for a class (see the head of this file).
 */
export interface EnvReader {
  principal(): string;
  resource(): string;
  actionType(): string;
  /** The context type of the action, whole. */
  context(): Ty;
  /** The attribute `name` as the action's context declares it, when it does. */
  contextAttr(name: string): Attr | undefined;
  /** Is the action the one an entity literal with this `uid` names? */
  actionIs(uid: string): boolean;
  /**
   * `subject in targets` where every operand is an entity literal or `action`
   * (written `null`), decided from the schema's action hierarchy as Cedar
   * decides it.
   */
  actionIn(subject: EntityLiteral | null, targets: readonly (EntityLiteral | null)[]): ActionIn;
  /** Does the reference's lowering add the rule's leaves of this pass to the action's context? */
  grafted(pass: 'temporal' | 'provider'): boolean;
  /** The action, to name it in a finding. Asked for nothing else. */
  named(): { type: string; id: string };
}

/** The answer of an environment to a question, as the key of its part of a division. */
type Answer = string | number | boolean;

const lowerBound = (list: readonly number[], x: number): number => {
  let a = 0, b = list.length;
  while (a < b) {
    const m = (a + b) >>> 1;
    if (list[m]! < x) a = m + 1; else b = m;
  }
  return a;
};
const includes = (sorted: readonly number[], x: number): boolean => sorted[lowerBound(sorted, x)] === x;
/** Two ascending lists with no element in common, as one. */
function merge(a: readonly number[], b: readonly number[]): number[] {
  const out: number[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) out.push(a[i]! < b[j]! ? a[i++]! : b[j++]!);
  while (i < a.length) out.push(a[i++]!);
  while (j < b.length) out.push(b[j++]!);
  return out;
}

/**
 * A set of environments, by index, with its divisions.
 *
 * It is either a list, ascending, or a larger set (`base`, which is a list)
 * `without` a few of its members. The second form is what `action == A`
 * leaves of the set it is asked of: every environment but those of one
 * action. It is made, and divided again, without its members being counted
 * out, which is what keeps a policy scoped to one action, or one that
 * leaves a few actions out, from costing anything for the other actions of
 * the schema.
 */
export class EnvSet {
  readonly size: number;
  private list: number[] | undefined;
  private base: EnvSet | undefined;
  private without: readonly number[] | undefined;
  /** Question -> answer -> the members that give it. */
  private readonly splits = new Map<string, Map<Answer, EnvSet>>();

  private constructor(size: number, list: number[] | undefined, base: EnvSet | undefined, without: readonly number[] | undefined) {
    this.size = size;
    this.list = list;
    this.base = base;
    this.without = without;
  }
  static of(list: number[]): EnvSet { return new EnvSet(list.length, list, undefined, undefined); }
  /** `base` less `without` (ascending, every one of them in `base`, and not all of it). */
  private static except(base: EnvSet, without: readonly number[]): EnvSet {
    // The base of such a set is a list: one that is itself a set less some members is counted out first.
    base.members();
    return new EnvSet(base.size - without.length, undefined, base, without);
  }

  /** The first member. The set is not empty. */
  get first(): number {
    if (this.list) return this.list[0]!;
    const base = this.base!.list!, without = this.without!;
    let i = 0;
    while (i < without.length && base[i] === without[i]) i++;
    return base[i]!;
  }
  /** Every member, ascending. */
  members(): readonly number[] {
    if (this.list) return this.list;
    const without = this.without!;
    const out: number[] = [];
    let j = 0;
    for (const x of this.base!.list!) {
      if (j < without.length && without[j] === x) j++; else out.push(x);
    }
    this.list = out;
    this.base = this.without = undefined;
    return out;
  }

  /**
   * The division of the set by the answer each member gives. A set whose
   * members all give one answer is its own only part.
   *
   * `answerOf` is called for every member. When the question reads nothing
   * but the environment it is asked of (`pure`: every question but the one
   * that follows the action hierarchy), a set that is a larger one less a
   * few members takes the larger one's division and the answers of those
   * few, and is not counted out.
   */
  split(key: string, answerOf: (env: number) => Answer, pure: boolean): Map<Answer, EnvSet> {
    let parts = this.splits.get(key);
    if (parts) return parts;
    parts = new Map();
    if (pure && !this.list) {
      const base = this.base!;
      const gone = new Map<Answer, number[]>();
      for (const env of this.without!) {
        const answer = answerOf(env);
        const list = gone.get(answer);
        if (list) list.push(env); else gone.set(answer, [env]);
      }
      for (const [answer, part] of base.split(key, answerOf, true)) {
        const less = gone.get(answer);
        // A part of the base that loses nothing is a part of this set as it is; one that is the whole base is this set.
        if (!less) parts.set(answer, part);
        else if (less.length < part.size) parts.set(answer, part === base ? this : EnvSet.except(part, less));
      }
    } else {
      const lists = new Map<Answer, number[]>();
      for (const env of this.members()) {
        const answer = answerOf(env);
        const list = lists.get(answer);
        if (list) list.push(env); else lists.set(answer, [env]);
      }
      if (lists.size === 1) for (const answer of lists.keys()) parts.set(answer, this);
      else for (const [answer, list] of lists) parts.set(answer, EnvSet.of(list));
    }
    this.splits.set(key, parts);
    return parts;
  }

  /**
   * The division by a question that the environments `lo` up to `hi`
   * answer `true` and every other `false`, in time that does not depend on
   * how many members answer `false`.
   */
  splitRange(key: string, lo: number, hi: number): Map<Answer, EnvSet> {
    let parts = this.splits.get(key);
    if (parts) return parts;
    const base = this.list ? this : this.base!;
    const from = base.list!;
    const without = this.list ? undefined : this.without!;
    const inside: number[] = [];
    for (let i = lowerBound(from, lo); i < from.length && from[i]! < hi; i++) {
      if (!without || !includes(without, from[i]!)) inside.push(from[i]!);
    }
    parts = new Map();
    if (inside.length === 0) parts.set(false, this);
    else if (inside.length === this.size) parts.set(true, this);
    else {
      parts.set(true, EnvSet.of(inside));
      parts.set(false, EnvSet.except(base, without ? merge(without, inside) : inside));
    }
    this.splits.set(key, parts);
    return parts;
  }
}

/** A set of environments yet to be checked, and the questions of the check that put it aside, which its own check must retrace. */
export interface Pending {
  set: EnvSet;
  /** The questions and answers of that check: the first `prefix` of them are read. */
  keys: readonly string[];
  answers: readonly Answer[];
  /** How many questions that check had asked when it put the set aside. */
  prefix: number;
  /** What this set answers to the last of them, which is not what that check's own environment answered. */
  answer: Answer | undefined;
}

/** The request environments of one schema, for one policy set. */
export class EnvSpace {
  readonly schema: CedarSchema;
  /** The actions the lowering adds the provider values to: one set for the whole policy set. */
  readonly provider: ReadonlySet<string>;
  /** Per environment, in the order Cedar checks them: each action, times its principal types, times its resource types. */
  readonly action: ActionInfo[] = [];
  readonly principal: string[] = [];
  readonly resource: string[] = [];
  /** Per environment, `actionUid(type, id)` of its action: what an entity literal that names it has as `uid`. */
  readonly key: string[] = [];
  /** The schema's actions of each action type, in the schema's order. */
  readonly actionsOfType = new Map<string, ActionInfo[]>();
  /** Key -> the environments of the action with that key, first and one past the last; null when two actions have the key. */
  private readonly ranges = new Map<string, readonly [number, number] | null>();
  private readonly all: EnvSet;
  private readonly typeIds = new WeakMap<Ty, number>();
  private readonly shapes = new Map<string, number>();
  private readonly setIds = new Map<ReadonlySet<string>, number>();

  readonly principalOf = (env: number): Answer => this.principal[env]!;
  readonly resourceOf = (env: number): Answer => this.resource[env]!;
  readonly actionTypeOf = (env: number): Answer => this.action[env]!.type;
  readonly contextOf = (env: number): Answer => this.typeId(this.action[env]!.context);

  constructor(schema: CedarSchema, provider: ReadonlySet<string>) {
    this.schema = schema;
    this.provider = provider;
    for (const action of schema.actions.values()) {
      const ofType = this.actionsOfType.get(action.type);
      if (ofType) ofType.push(action); else this.actionsOfType.set(action.type, [action]);
      const key = actionUid(action.type, action.id);
      const lo = this.action.length;
      for (const principal of action.principals) {
        for (const resource of action.resources) {
          this.action.push(action);
          this.principal.push(principal);
          this.resource.push(resource);
          this.key.push(key);
        }
      }
      this.ranges.set(key, this.ranges.has(key) ? null : [lo, this.action.length]);
    }
    this.all = EnvSet.of(this.action.map((_, env) => env));
  }

  /** How many environments there are. */
  get size(): number { return this.action.length; }
  /** Every environment, as the one set a policy's checks start from; nothing when there is none. */
  start(): Pending[] {
    return this.all.size ? [{ set: this.all, keys: [], answers: [], prefix: 0, answer: undefined }] : [];
  }
  /** The environments of the action with this key; null when two actions have it, undefined when none has. */
  range(key: string): readonly [number, number] | null | undefined { return this.ranges.get(key); }

  /**
   * A number that two types share exactly when they are the same type written
   * out: the same kinds, names and flags, and for a record the same
   * attributes in the same order. Everything the checker does with a type
   * depends on that much of it and no more (it never compares types by
   * identity except as a shortcut to an answer their structure gives), so a
   * check cannot tell two contexts with one number apart. A type shared by
   * several declarations is numbered once.
   */
  typeId(t: Ty): number {
    const known = this.typeIds.get(t);
    if (known !== undefined) return known;
    let shape: string;
    switch (t.k) {
      case 'bool': shape = t.v === undefined ? 'b' : t.v ? 'bt' : 'bf'; break;
      case 'entity': shape = `e${t.name}`; break;
      case 'ext': shape = `x${t.name}`; break;
      case 'set': shape = t.of === undefined ? 's' : `s${this.typeId(t.of)}`; break;
      case 'record': {
        // A name is quoted, so each attribute ends where the next one's quote begins.
        shape = t.open ? 'R' : 'r';
        for (const [name, a] of t.attrs) shape += `${JSON.stringify(name)}${a.required ? '!' : '?'}${this.typeId(a.ty)}`;
        break;
      }
      default: shape = `p${t.k}`;
    }
    let id = this.shapes.get(shape);
    if (id === undefined) this.shapes.set(shape, (id = this.shapes.size));
    this.typeIds.set(t, id);
    return id;
  }
  /** A number for a set of action uids, by identity: the same number is the same set. */
  setId(set: ReadonlySet<string>): number {
    let id = this.setIds.get(set);
    if (id === undefined) this.setIds.set(set, (id = this.setIds.size));
    return id;
  }

  contextAttr(env: number, name: string): Attr | undefined {
    const context = this.action[env]!.context;
    return context.k === 'record' ? context.attrs.get(name) : undefined;
  }
  /** `contextAttr` as an answer: whether it is there and required, and its type. */
  attrAnswer(a: Attr | undefined): Answer { return a === undefined ? '-' : `${a.required ? '!' : '?'}${this.typeId(a.ty)}`; }

  /**
   * `EnvReader.actionIn` for one environment (`env` is not read when no
   * operand is `action`). This is where a check follows the action
   * hierarchy: target by target, stopping at the first the subject is or is
   * in, so the members of a target are found only when an environment gets
   * as far as asking for them.
   */
  actionIn(env: number, subject: EntityLiteral | null, targets: readonly (EntityLiteral | null)[]): ActionIn {
    if (!isActionType(subject === null ? this.action[env]!.type : subject.type)) return 'not-actions';
    const actions: (ActionInfo | undefined)[] = [];
    for (const t of targets) {
      if (isActionType(t === null ? this.action[env]!.type : t.type)) actions.push(this.schema.actions.get(t === null ? this.key[env]! : t.uid));
    }
    if (!actions.length) return 'no-action-target';
    for (const a of actions) if (!a) return 'undeclared-target';
    const me = subject === null ? this.key[env]! : subject.uid;
    for (const a of actions) if (a!.uid === me || a!.descendants.has(me)) return 'in';
    return 'not-in';
  }
}

/** One environment, read directly: the check of a policy as Cedar defines it. */
export class OneEnv implements EnvReader {
  env = 0;
  private readonly space: EnvSpace;
  private readonly graft: Grafted;
  constructor(space: EnvSpace, graft: Grafted) { this.space = space; this.graft = graft; }

  principal(): string { return this.space.principal[this.env]!; }
  resource(): string { return this.space.resource[this.env]!; }
  actionType(): string { return this.space.action[this.env]!.type; }
  context(): Ty { return this.space.action[this.env]!.context; }
  contextAttr(name: string): Attr | undefined { return this.space.contextAttr(this.env, name); }
  actionIs(uid: string): boolean { return this.space.key[this.env] === uid; }
  actionIn(subject: EntityLiteral | null, targets: readonly (EntityLiteral | null)[]): ActionIn { return this.space.actionIn(this.env, subject, targets); }
  grafted(pass: 'temporal' | 'provider'): boolean { return (pass === 'temporal' ? this.graft.temporal : this.graft.provider).has(this.space.action[this.env]!.uid); }
  named(): { type: string; id: string } { return this.space.action[this.env]!; }
}

/**
 * The first environment of a set, read for all of it: every answer is the
 * one `OneEnv` gives for that environment, and narrows the set to the
 * members that give the same. See the head of this file.
 */
export class ClassReader implements EnvReader {
  /**
   * The check does not stand for its set: it asked for its action's name
   * (which only a finding does), or it did not ask what the check that put
   * the set aside had asked, with the answers that check recorded.
   */
  unshared = false;
  private readonly space: EnvSpace;
  private readonly graft: Grafted;
  private readonly from: Pending;
  private readonly work: Pending[];
  private readonly env: number;
  private set: EnvSet;
  private readonly keys: string[] = [];
  private readonly answers: Answer[] = [];

  /** `work` is where the sets this check excludes are put, to be checked in turn. */
  constructor(space: EnvSpace, graft: Grafted, from: Pending, work: Pending[]) {
    this.space = space;
    this.graft = graft;
    this.from = from;
    this.work = work;
    this.set = from.set;
    this.env = from.set.first;
  }

  /** Did the check get as far as the question its set was put aside at? One that ended sooner did not retrace its parent. */
  get retraced(): boolean { return this.keys.length >= this.from.prefix; }

  /**
   * Record a question. True while the check is retracing the one that put
   * its set aside: the set is already the members that answer so, and all
   * there is to do is see that the question and the answer are the recorded
   * ones.
   */
  private retracing(key: string, answer: Answer): boolean {
    const at = this.keys.length;
    this.keys.push(key);
    this.answers.push(answer);
    const from = this.from;
    if (at >= from.prefix) return false;
    if (from.keys[at] !== key || (at + 1 === from.prefix ? from.answer : from.answers[at]) !== answer) this.unshared = true;
    return true;
  }
  /** Go on with the part that answers as this environment does; the other parts wait, each to retrace the questions so far. */
  private keep(parts: Map<Answer, EnvSet>, answer: Answer): void {
    const mine = parts.get(answer);
    if (mine === undefined) { this.unshared = true; return; }
    if (parts.size > 1) {
      for (const [other, set] of parts) {
        if (set !== mine) this.work.push({ set, keys: this.keys, answers: this.answers, prefix: this.keys.length, answer: other });
      }
    }
    this.set = mine;
  }
  /** `pure`: `answerOf` reads nothing but the environment it is given (see `EnvSet.split`). */
  private ask(key: string, answer: Answer, answerOf: (env: number) => Answer, pure: boolean): void {
    if (!this.retracing(key, answer)) this.keep(this.set.split(key, answerOf, pure), answer);
  }

  principal(): string {
    const v = this.space.principal[this.env]!;
    this.ask('P', v, this.space.principalOf, true);
    return v;
  }
  resource(): string {
    const v = this.space.resource[this.env]!;
    this.ask('R', v, this.space.resourceOf, true);
    return v;
  }
  actionType(): string {
    const v = this.space.action[this.env]!.type;
    this.ask('T', v, this.space.actionTypeOf, true);
    return v;
  }
  context(): Ty {
    const v = this.space.action[this.env]!.context;
    this.ask('C', this.space.typeId(v), this.space.contextOf, true);
    return v;
  }
  contextAttr(name: string): Attr | undefined {
    const space = this.space;
    const v = space.contextAttr(this.env, name);
    this.ask(`A${name}`, space.attrAnswer(v), (env) => space.attrAnswer(space.contextAttr(env, name)), true);
    return v;
  }
  actionIs(uid: string): boolean {
    const space = this.space;
    const v = space.key[this.env] === uid;
    const key = `E${uid}`;
    if (this.retracing(key, v)) return v;
    const range = space.range(uid);
    // No action has the key: every environment answers no, and the set stays whole.
    if (range === undefined) return v;
    this.keep(range === null ? this.set.split(key, (env) => space.key[env] === uid, true) : this.set.splitRange(key, range[0], range[1]), v);
    return v;
  }
  actionIn(subject: EntityLiteral | null, targets: readonly (EntityLiteral | null)[]): ActionIn {
    const space = this.space;
    const v = space.actionIn(this.env, subject, targets);
    // Literals only: the environment is not read, and there is nothing to divide by.
    if (subject !== null && !targets.includes(null)) return v;
    const uids: (string | null)[] = [subject === null ? null : subject.uid];
    for (const t of targets) uids.push(t === null ? null : t.uid);
    // Not pure: answering follows the action hierarchy, so only the set's own members may be asked.
    this.ask(`I${JSON.stringify(uids)}`, v, (env) => space.actionIn(env, subject, targets), false);
    return v;
  }
  grafted(pass: 'temporal' | 'provider'): boolean {
    const space = this.space;
    const set = pass === 'temporal' ? this.graft.temporal : this.graft.provider;
    const v = set.has(space.action[this.env]!.uid);
    this.ask(`G${space.setId(set)}`, v, (env) => set.has(space.action[env]!.uid), true);
    return v;
  }
  named(): { type: string; id: string } {
    this.unshared = true;
    return this.space.action[this.env]!;
  }
}
