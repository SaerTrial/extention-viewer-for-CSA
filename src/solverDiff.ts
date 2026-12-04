// What the range solver and Z3 as the solver explore differently: the two
// exploded graphs of one function, lined up.
//
// With -analyzer-constraints=z3 the state keeps the path condition as SMT
// formulas (SMTConstraintManager.h). Every assume() adds its condition to the
// set and asks Z3 whether the whole set can hold; a side Z3 has no values for,
// or no answer for within its 15 s, is not explored. The range solver keeps one
// range per symbol and cannot relate two expressions, so it goes on where Z3
// stops.
//
// Lining the graphs up. Node ids and states differ between the runs, and so can
// the nodes inside a block: a checker that assumes what the range solver already
// knows adds a formula to Z3's state, and with it a node the range run does not
// have; a condition Z3 can fold to a constant is assumed by the range solver
// only; two paths that meet again for one solver stay apart for the other. What
// both runs have wherever both go are the block edges and the calls. So:
//   1. the boxes of a dump are unfolded into nodes (a box is a chain of them);
//   2. the landmarks of a graph are its block edges, call entries and exits, its
//      root and the nodes where a path ends;
//   3. from the roots, pairs of landmarks are followed: the landmarks that come
//      after a pair are matched by program point. Several states at one point
//      are told apart by the rest of their state and by the checker nodes on
//      the way to them, then matched in order;
//   4. a node is explored by both solvers when it lies between a matched
//      landmark and a matched landmark after it. The other nodes are one
//      solver's only;
//   5. a cut is the first such node on a path.
// States that cannot be told apart are all matched with each other, so the
// result errs on the side of "both explore it"; `ambiguous` counts those places,
// and a cut found behind one is `unsure`.
import type { EGraph, ProgramPoint } from './parsers';

export type Solver = 'range' | 'z3';

/** One entry of a state's constraints. */
export interface Constraint {
  /**
   * What is constrained, as the analyzer prints it. Range solver: a symbol,
   * `reg_$1<int x>`. Z3: the condition that was assumed, `(reg_$1<int x>) > 10`
   * (or the symbol, for a range a checker assumed).
   */
  symbol: string;
  /** Range solver: its ranges, `{ [11, 19] }`. Z3: the formula, `(bvsgt reg_$1 #x0000000a)`. */
  value: string;
}

export interface SolverCut {
  /** The solver that goes on here. The other one does not. */
  by: Solver;
  /** The first node only `by` explores, and the node before it, which both explore: node ids of `by`'s graph. */
  head: number;
  parent: number;
  /** The node of the dump (a box of the drawing: a chain of nodes with one state) that `head` is in. */
  box: string;
  /** In the other solver's graph: the node its paths part at (the state before this side would be assumed), and its node of the dump. */
  at?: number;
  atBox?: string;
  /** The program point of `head`. */
  point: ProgramPoint;
  /**
   * What only `by` explores from here on: nodes, the nodes of the dump they are
   * in, and how many of the nodes carry a report. Unset in a graph too large to
   * count.
   */
  nodes?: number;
  boxes?: number;
  reports?: number;
  /** What `by`'s own state gains at `head`, in its own terms. */
  adds?: Constraint[];
  /** The other solver's constraints at `at`. For a side Z3 rules out: Z3's path condition there. */
  has?: Constraint[];
  /**
   * For a side Z3 rules out: the formula this side adds to `has`, which is what
   * Z3 was asked. Known when the other side of the branch (or another case of
   * the switch) is in Z3's graph: it carries the opposite.
   */
  asked?: Constraint;
  /** For a side Z3 does not take: Z3's run makes no assumption at this branch at all, its path condition leaves the condition one value. */
  decided?: boolean;
  /** States before this cut could not be told apart: the paths may part earlier, and `at`, `has` and `asked` are left out. */
  unsure?: boolean;
}

export interface SolverDiff {
  /** Exploded nodes of each graph (not boxes: the same nodes are boxed differently by each solver). */
  nodes: Record<Solver, number>;
  /** The nodes only that solver explores, by node id, and the nodes of the dump that have one. */
  only: Record<Solver, number[]>;
  onlyBoxes: Record<Solver, string[]>;
  cuts: SolverCut[];
  /** Places where several states at one program point could not be told apart, and were all taken as matched. */
  ambiguous: number;
}

const CONSTRAINTS = '-analyzer-constraints';

/** The solver a list of -cc1 flags asks for (the last -analyzer-constraints wins; none: the range solver). */
export function solverOf(cc1Args: string[]): Solver {
  let value = 'range';
  cc1Args.forEach((a, i) => {
    if (a.startsWith(CONSTRAINTS + '=')) {
      value = a.slice(CONSTRAINTS.length + 1);
    } else if (a === CONSTRAINTS && i + 1 < cc1Args.length) {
      value = cc1Args[i + 1];
    }
  });
  // "z3" up to clang 22, "unsupported-z3" from clang 23.
  return /z3$/.test(value.trim()) ? 'z3' : 'range';
}

/** The flags without any -analyzer-constraints, then with `value` if one is given. */
export function withSolver(cc1Args: string[], value?: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < cc1Args.length; i++) {
    if (cc1Args[i] === CONSTRAINTS) {
      i++;
    } else if (!cc1Args[i].startsWith(CONSTRAINTS + '=')) {
      out.push(cc1Args[i]);
    }
  }
  return value ? [...out, `${CONSTRAINTS}=${value}`] : out;
}

/** The constraints of a state as the dump lists them: ranges in a range solver's run, formulas in a Z3 solver's. */
export function stateConstraints(state: unknown): Constraint[] {
  const list = (state as { constraints?: unknown } | null | undefined)?.constraints;
  if (!Array.isArray(list)) {
    return [];
  }
  return list
    .filter((c): c is { symbol: string; range: string } => !!c && typeof c === 'object' && typeof c.symbol === 'string' && typeof c.range === 'string')
    .map((c) => ({ symbol: c.symbol, value: c.range.replace(/\s+/g, ' ').trim() }));
}

/** The constraints of `next` that `prev` does not have. */
function gained(prev: unknown, next: unknown): Constraint[] {
  const had = new Set(stateConstraints(prev).map((c) => c.symbol + '\0' + c.value));
  return stateConstraints(next).filter((c) => !had.has(c.symbol + '\0' + c.value));
}

/** The opposite of a formula: `(not F)`, or F for `(not F)`. */
export function negateFormula(formula: string): string {
  const f = formula.trim();
  const m = /^\(not\s+([\s\S]+)\)$/.exec(f);
  if (m && oneTerm(m[1].trim())) {
    return m[1].trim();
  }
  return `(not ${f})`;
}

/** Whether `s` is one s-expression (or one atom), not several side by side. */
function oneTerm(s: string): boolean {
  if (!s.startsWith('(')) {
    return !/[\s()]/.test(s);
  }
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') {
      depth++;
    } else if (s[i] === ')' && --depth === 0) {
      return i === s.length - 1;
    }
  }
  return false;
}

/** A program point without what differs from run to run: its node, the statement's address, and what the solver's verdict put on it. */
function pointKey(p: ProgramPoint): string {
  const o: Record<string, unknown> = {};
  for (const k of Object.keys(p)) {
    if (k !== 'node_id' && k !== 'pointer' && k !== 'stmt_id' && k !== 'is_sink' && k !== 'has_report') {
      o[k] = p[k];
    }
  }
  return JSON.stringify(o);
}

const LANDMARK_KINDS = new Set(['Edge', 'CallEnter', 'CallExitBegin', 'CallExitEnd']);

/** An exploded graph node by node: a box of the dump is a chain, and all of its nodes have the box's state. */
interface Flat {
  g: EGraph;
  n: number;
  /** Per node: its box (index in g.nodes), its point in the box, clang's node id, its program point's key. */
  box: Int32Array;
  pt: Int32Array;
  id: Int32Array;
  key: Int32Array;
  /** 1: a landmark. */
  mark: Uint8Array;
  /** 1: a node a checker made (its tag is not the engine's). */
  tagged: Uint8Array;
  succ: number[][];
  pred: number[][];
  roots: number[];
}

function flatten(g: EGraph, intern: (key: string) => number): Flat {
  const first = new Map<string, number>();
  const last = new Map<string, number>();
  let n = 0;
  for (const b of g.nodes) {
    first.set(b.id, n);
    n += Math.max(1, b.points.length);
    last.set(b.id, n - 1);
  }
  const f: Flat = {
    g,
    n,
    box: new Int32Array(n),
    pt: new Int32Array(n),
    id: new Int32Array(n).fill(-1),
    key: new Int32Array(n),
    mark: new Uint8Array(n),
    tagged: new Uint8Array(n),
    succ: Array.from({ length: n }, () => []),
    pred: Array.from({ length: n }, () => []),
    roots: [],
  };
  const link = (a: number, b: number) => {
    f.succ[a].push(b);
    f.pred[b].push(a);
  };
  g.nodes.forEach((b, bi) => {
    const at = first.get(b.id)!;
    const count = Math.max(1, b.points.length);
    for (let j = 0; j < count; j++) {
      const p = b.points[j];
      f.box[at + j] = bi;
      f.pt[at + j] = j;
      f.id[at + j] = typeof p?.node_id === 'number' ? p.node_id : -1;
      f.key[at + j] = intern(p ? pointKey(p) : '?');
      if (p && LANDMARK_KINDS.has(p.kind)) {
        f.mark[at + j] = 1;
      }
      if (p && typeof p.tag === 'string' && p.tag && !p.tag.startsWith('ExprEngine')) {
        f.tagged[at + j] = 1;
      }
      if (j > 0) {
        link(at + j - 1, at + j);
      }
    }
  });
  for (const [a, b] of g.edges) {
    const from = last.get(a);
    const to = first.get(b);
    if (from !== undefined && to !== undefined) {
      link(from, to);
    }
  }
  for (let i = 0; i < n; i++) {
    if (!f.pred[i].length) {
      f.roots.push(i);
      f.mark[i] = 1;
    }
    if (!f.succ[i].length) {
      f.mark[i] = 1;
    }
  }
  return f;
}

const pointOf = (f: Flat, x: number): ProgramPoint | undefined => f.g.nodes[f.box[x]].points[f.pt[x]];
const stateOf = (f: Flat, x: number): unknown => f.g.nodes[f.box[x]].state;

function push<K, V>(m: Map<K, V[]>, k: K, v: V) {
  const list = m.get(k);
  if (list) {
    list.push(v);
  } else {
    m.set(k, [v]);
  }
}

/** One graph's side of the lining up. */
class Side {
  /** Landmarks (and path ends) the other graph has too. */
  readonly matched: Uint8Array;
  /** Matched landmarks with a partner that is not one of several that could not be told apart. */
  readonly sure: Uint8Array;
  /** For a matched landmark: the matched landmarks after it. */
  readonly edges = new Map<number, Set<number>>();
  /** For a matched landmark: the nodes before its next landmarks where a path of the other graph ends. */
  readonly ends = new Map<number, Set<number>>();
  /** A matched landmark's partner in the other graph: the first sure one, else the first. */
  readonly partner = new Map<number, number>();
  private readonly after = new Map<number, number[]>();
  private readonly trails = new Map<number, string[]>();
  private readonly between = new Map<number, Set<number>>();
  private readonly prints = new Map<number, string>();

  constructor(readonly f: Flat) {
    this.matched = new Uint8Array(f.n);
    this.sure = new Uint8Array(f.n);
  }

  pairWith(x: number, y: number, sure: boolean) {
    this.matched[x] = 1;
    if (sure && !this.sure[x]) {
      this.sure[x] = 1;
      this.partner.set(x, y);
    } else if (!this.partner.has(x)) {
      this.partner.set(x, y);
    }
  }

  /** The landmarks that come after `x`, in the order the engine made the paths to them. */
  landmarksAfter(x: number): number[] {
    let out = this.after.get(x);
    if (out) {
      return out;
    }
    out = [];
    const trails: string[] = [];
    const { succ, mark, tagged, key } = this.f;
    const from = new Map<number, number>();
    // Pairs: a node, and the node it is reached from.
    const stack: number[] = [];
    const expand = (p: number) => {
      for (let i = succ[p].length - 1; i >= 0; i--) {
        stack.push(p, succ[p][i]);
      }
    };
    expand(x);
    while (stack.length) {
      const y = stack.pop()!;
      const p = stack.pop()!;
      if (from.has(y)) {
        continue;
      }
      from.set(y, p);
      if (!mark[y]) {
        expand(y);
        continue;
      }
      out.push(y);
      // The checker nodes on the way: what tells apart two states a checker split, when nothing else in them does.
      const trail: number[] = [];
      for (let q = p; q !== x; q = from.get(q)!) {
        if (tagged[q]) {
          trail.push(key[q]);
        }
      }
      trails.push(trail.reverse().join(','));
    }
    this.after.set(x, out);
    this.trails.set(x, trails);
    return out;
  }

  /** Per landmark of `landmarksAfter(x)`: the checker nodes between `x` and it. */
  trailsAfter(x: number): string[] {
    this.landmarksAfter(x);
    return this.trails.get(x)!;
  }

  /** The keys of the nodes between `x` and the landmarks after it. */
  keysAfter(x: number): Set<number> {
    let out = this.between.get(x);
    if (!out) {
      out = new Set(this.stretch(x).filter((y) => !this.f.mark[y]).map((y) => this.f.key[y]));
      this.between.set(x, out);
    }
    return out;
  }

  /** The nodes after `x` up to and including the next landmarks, nearest first. */
  stretch(x: number): number[] {
    const { succ, mark } = this.f;
    const out: number[] = [];
    const seen = new Set<number>();
    const queue = [...succ[x]];
    for (let h = 0; h < queue.length; h++) {
      const y = queue[h];
      if (seen.has(y)) {
        continue;
      }
      seen.add(y);
      out.push(y);
      if (!mark[y]) {
        queue.push(...succ[y]);
      }
    }
    return out;
  }

  /** What tells two states at one program point apart in both runs: the state without its constraints, and without the numbers a run gives out. */
  fingerprint(x: number): string {
    const b = this.f.box[x];
    let out = this.prints.get(b);
    if (out === undefined) {
      const st = stateOf(this.f, x);
      if (!st || typeof st !== 'object') {
        out = '';
      } else {
        const rest: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(st as Record<string, unknown>)) {
          if (k !== 'constraints' && k !== 'equivalence_classes' && k !== 'disequality_info') {
            rest[k] = v;
          }
        }
        out = JSON.stringify(rest)
          .replace(/\$\d+/g, '$')
          .replace(/0x[0-9a-fA-F]+/g, '0x')
          .replace(/"(stmt_id|lctx_id|init_id)":\s*\d+/g, '"$1":0');
      }
      this.prints.set(b, out);
    }
    return out;
  }

  /**
   * The nodes both solvers explore: matched landmarks, and what lies between one
   * and a matched one after it, or a node the other graph's path ends at.
   */
  common(): Uint8Array {
    const { n, succ, pred, mark } = this.f;
    const common = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      common[i] = this.matched[i];
    }
    const none = new Set<number>();
    for (const s of new Set([...this.edges.keys(), ...this.ends.keys()])) {
      const ts = this.edges.get(s) ?? none;
      const ends = this.ends.get(s) ?? none;
      const inside = new Set<number>();
      const queue = [...succ[s]];
      for (let h = 0; h < queue.length; h++) {
        const y = queue[h];
        if (mark[y] || inside.has(y)) {
          continue;
        }
        inside.add(y);
        queue.push(...succ[y]);
      }
      // Back from the matched landmarks and the ends: the nodes of this stretch that lead to one.
      const back: number[] = [];
      for (const y of inside) {
        if (ends.has(y) || succ[y].some((t) => mark[t] && ts.has(t))) {
          back.push(y);
        }
      }
      const ok = new Set(back);
      for (let h = 0; h < back.length; h++) {
        for (const p of pred[back[h]]) {
          if (inside.has(p) && !ok.has(p)) {
            ok.add(p);
            back.push(p);
          }
        }
      }
      for (const y of ok) {
        common[y] = 1;
      }
    }
    return common;
  }
}

/** A pair of landmarks, and whether it is one of several that could not be told apart. */
type Pair = [x: number, y: number, weak: boolean];

/**
 * Match two lists of landmarks by program point. Several states at one point
 * are told apart by a signature: the rest of their state, and the checker nodes
 * on the way to them (`ta`, `tb`: per landmark). The states of one signature
 * are matched in order, as the engine made them in the same order in both runs.
 * A signature only one side has is a state only that solver has, unless the
 * other side has unmatched states too: then those are matched with each other.
 * Where the numbers differ, all are matched with all, and the place counts as
 * ambiguous.
 */
function matchLandmarks(a: Side, la: number[], ta: string[] | undefined, b: Side, lb: number[], tb: string[] | undefined): { pairs: Pair[]; ambiguous: boolean } {
  const pairs: Pair[] = [];
  let ambiguous = false;
  const byKeyA = new Map<number, number[]>();
  la.forEach((x, i) => push(byKeyA, a.f.key[x], i));
  const byKeyB = new Map<number, number[]>();
  lb.forEach((y, j) => push(byKeyB, b.f.key[y], j));
  const inOrder = (is: number[], js: number[]) => is.forEach((i, t) => pairs.push([la[i], lb[js[t]], false]));
  const allWithAll = (is: number[], js: number[]) => {
    is.forEach((i) => js.forEach((j) => pairs.push([la[i], lb[j], true])));
    ambiguous = true;
  };
  for (const [key, is] of byKeyA) {
    const js = byKeyB.get(key);
    if (!js) {
      continue;
    }
    if (is.length === 1 && js.length === 1) {
      pairs.push([la[is[0]], lb[js[0]], false]);
      continue;
    }
    const sigA = new Map<string, number[]>();
    is.forEach((i) => push(sigA, a.fingerprint(la[i]) + '\0' + (ta?.[i] ?? ''), i));
    const sigB = new Map<string, number[]>();
    js.forEach((j) => push(sigB, b.fingerprint(lb[j]) + '\0' + (tb?.[j] ?? ''), j));
    const restA: number[] = [];
    const restB: number[] = [];
    for (const [sig, xs] of sigA) {
      const ys = sigB.get(sig);
      if (!ys) {
        restA.push(...xs);
      } else if (xs.length === ys.length) {
        inOrder(xs, ys);
      } else {
        // One of these is the state the other solver lacks, and nothing says which.
        allWithAll(xs, ys);
      }
    }
    for (const [sig, ys] of sigB) {
      if (!sigA.has(sig)) {
        restB.push(...ys);
      }
    }
    if (restA.length && restB.length) {
      restA.sort((p, q) => p - q);
      restB.sort((p, q) => p - q);
      if (restA.length === restB.length) {
        inOrder(restA, restB);
      } else {
        allWithAll(restA, restB);
      }
    }
    // What is left on one side alone has no counterpart: a state only that solver has.
  }
  return { pairs, ambiguous };
}

const ASSUME_TAG = /Eagerly Assume (True|False)/;

/** Whether two program points are the two sides of one branch: an eagerly assumed comparison, or a condition's block edges. */
function otherSide(p: ProgramPoint, q: ProgramPoint): boolean {
  if (p.kind !== q.kind) {
    return false;
  }
  if (p.kind === 'Statement') {
    const tp = ASSUME_TAG.exec(String(p.tag ?? ''));
    const tq = ASSUME_TAG.exec(String(q.tag ?? ''));
    return (
      !!tp && !!tq && tp[1] !== tq[1] && p.stmt_kind === q.stmt_kind && p.pretty === q.pretty && JSON.stringify(p.location) === JSON.stringify(q.location)
    );
  }
  if (p.kind === 'Edge') {
    return (
      p.term_kind === 'Condition' &&
      q.term_kind === 'Condition' &&
      p.src_id === q.src_id &&
      p.terminator === q.terminator &&
      typeof p.value === 'boolean' &&
      typeof q.value === 'boolean' &&
      p.value !== q.value
    );
  }
  return false;
}

/** A branch with two sides, each an assumption. */
function twoSided(p: ProgramPoint): boolean {
  return (p.kind === 'Statement' && ASSUME_TAG.test(String(p.tag ?? ''))) || (p.kind === 'Edge' && p.term_kind === 'Condition');
}

/** A case of a switch, as the dump has it on the block edge into the case: one value, or a range of them (`case 1 ... 5`). */
function switchCase(p: ProgramPoint): { lhs: string; rhs: string | null } | undefined {
  const c = p.kind === 'Edge' && p.term_kind === 'SwitchStmt' ? (p.case as { lhs?: unknown; rhs?: unknown } | string | null | undefined) : undefined;
  if (!c || typeof c !== 'object' || typeof c.lhs !== 'string' || !/^-?\d+$/.test(c.lhs)) {
    return undefined;
  }
  if (c.rhs !== null && c.rhs !== undefined && (typeof c.rhs !== 'string' || !/^-?\d+$/.test(c.rhs))) {
    return undefined;
  }
  return { lhs: c.lhs, rhs: typeof c.rhs === 'string' ? c.rhs : null };
}

/** Whether a bit-vector literal (`#x0000000a`, `#b101`) is the integer `n`, in two's complement at the literal's width. */
function literalIs(literal: string, n: string): boolean {
  const hex = literal.startsWith('#x');
  const bits = (literal.length - 2) * (hex ? 4 : 1);
  try {
    const v = BigInt(n);
    // A value the width has no room for is not this literal, whatever is left of it.
    if (v >= 1n << BigInt(bits) || v < -(1n << BigInt(bits - 1))) {
      return false;
    }
    return BigInt((hex ? '0x' : '0b') + literal.slice(2)) === BigInt.asUintN(bits, v);
  } catch {
    return false;
  }
}

const LITERAL = '(#x[0-9a-fA-F]+|#b[01]+)';
const NOT_EQUAL = new RegExp(`^\\(not \\(= (.+) ${LITERAL}\\)\\)$`);
const OUT_OF_RANGE = new RegExp(`^\\(or \\(bv([su])lt (.+) ${LITERAL}\\) \\(bv([su])gt (.+) ${LITERAL}\\)\\)$`);

/**
 * What Z3 is asked for a case of a switch, read off a formula one of the other
 * cases carries: the engine tries the cases one by one, and each case it leaves
 * adds "not this case" to the state the next ones start from
 * (SMTConv::getRangeExpr: `(not (= X v))`, or `(or (bvslt X lo) (bvsgt X hi))`
 * for a range of values).
 */
function caseFormula(c: { lhs: string; rhs: string | null }, left: Constraint): Constraint | undefined {
  if (c.rhs === null) {
    const m = NOT_EQUAL.exec(left.value);
    return m && literalIs(m[2], c.lhs) ? { symbol: left.symbol, value: `(= ${m[1]} ${m[2]})` } : undefined;
  }
  const m = OUT_OF_RANGE.exec(left.value);
  if (m && m[1] === m[4] && m[2] === m[5] && literalIs(m[3], c.lhs) && literalIs(m[6], c.rhs)) {
    return { symbol: left.symbol, value: `(and (bv${m[1]}ge ${m[2]} ${m[3]}) (bv${m[1]}le ${m[2]} ${m[6]}))` };
  }
  return undefined;
}

/** More pairs than this for the size of the graphs: the two runs are not the same function with another solver. */
const PAIR_FACTOR = 64;
/** Nodes counted behind the cuts of one graph before counting stops. */
const COUNT_BUDGET = 4_000_000;

/**
 * Line up the exploded graph of the range solver's run with that of Z3's run of
 * the same function, with the same checkers and options, both untrimmed.
 */
export function solverDiff(range: EGraph, z3: EGraph): SolverDiff {
  const keys = new Map<string, number>();
  const intern = (k: string) => {
    let v = keys.get(k);
    if (v === undefined) {
      v = keys.size;
      keys.set(k, v);
    }
    return v;
  };
  const R = new Side(flatten(range, intern));
  const Z = new Side(flatten(z3, intern));

  // A pair is followed once, and once more if it turns out to be a sure one after all.
  const WEAK = 1;
  const SURE = 2;
  const state = new Map<number, number>();
  const queue: number[] = [];
  const ambiguous = new Set<number>();
  const limit = PAIR_FACTOR * (R.f.n + Z.f.n) + 1024;
  const pair = (x: number, y: number, weak: boolean) => {
    const k = x * Z.f.n + y;
    const had = state.get(k);
    if (had === SURE || (had === WEAK && weak)) {
      return;
    }
    if (had === undefined && state.size >= limit) {
      throw new Error('the two exploded graphs are too different to line up');
    }
    state.set(k, weak ? WEAK : SURE);
    R.pairWith(x, y, !weak);
    Z.pairWith(y, x, !weak);
    queue.push(x, y, weak ? WEAK : SURE);
  };
  const add = (m: Map<number, Set<number>>, from: number, to: number) => {
    const set = m.get(from);
    if (set) {
      set.add(to);
    } else {
      m.set(from, new Set([to]));
    }
  };
  const edge = (s: Side, from: number, to: number) => add(s.edges, from, to);
  // A path that ends in `mine` at `leaf`, a landmark after `x`, where the other graph goes on after `y`:
  // both explore the node it ends at, in both graphs.
  const pathEnd = (mine: Side, x: number, leaf: number, other: Side, y: number) => {
    const key = mine.f.key[leaf];
    if (mine.f.succ[leaf].length || !other.keysAfter(y).has(key)) {
      return;
    }
    mine.matched[leaf] = 1;
    edge(mine, x, leaf);
    for (const w of other.stretch(y)) {
      if (!other.f.mark[w] && other.f.key[w] === key) {
        add(other.ends, y, w);
      }
    }
  };
  const roots = matchLandmarks(R, R.f.roots, undefined, Z, Z.f.roots, undefined);
  if (!roots.pairs.length) {
    throw new Error('the two exploded graphs do not start at the same program point');
  }
  for (const [x, y, weak] of roots.pairs) {
    pair(x, y, weak);
  }
  for (let h = 0; h < queue.length; h += 3) {
    const x = queue[h];
    const y = queue[h + 1];
    const weakHere = queue[h + 2] === WEAK;
    if (weakHere && state.get(x * Z.f.n + y) === SURE) {
      continue;
    }
    const ax = R.landmarksAfter(x);
    const ay = Z.landmarksAfter(y);
    const got = matchLandmarks(R, ax, R.trailsAfter(x), Z, ay, Z.trailsAfter(y));
    if (got.ambiguous) {
      ambiguous.add(x * Z.f.n + y);
    }
    const hitX = new Set<number>();
    const hitY = new Set<number>();
    for (const [u, v, weak] of got.pairs) {
      edge(R, x, u);
      edge(Z, y, v);
      hitX.add(u);
      hitY.add(v);
      pair(u, v, weak || weakHere);
    }
    for (const u of ax) {
      if (!hitX.has(u)) {
        pathEnd(R, x, u, Z, y);
      }
    }
    for (const v of ay) {
      if (!hitY.has(v)) {
        pathEnd(Z, y, v, R, x);
      }
    }
  }

  const commonR = R.common();
  const commonZ = Z.common();
  const only = (s: Side, common: Uint8Array) => {
    const out: number[] = [];
    for (let i = 0; i < s.f.n; i++) {
      if (!common[i] && s.f.id[i] >= 0) {
        out.push(s.f.id[i]);
      }
    }
    return out.sort((a, b) => a - b);
  };

  const onlyBoxes = (s: Side, common: Uint8Array) => {
    const out = new Set<string>();
    for (let i = 0; i < s.f.n; i++) {
      if (!common[i] && s.f.id[i] >= 0) {
        out.add(s.f.g.nodes[s.f.box[i]].id);
      }
    }
    return [...out];
  };

  const cuts = [...cutsOf('range', R, commonR, Z), ...cutsOf('z3', Z, commonZ, R)];
  return {
    nodes: { range: R.f.n, z3: Z.f.n },
    only: { range: only(R, commonR), z3: only(Z, commonZ) },
    onlyBoxes: { range: onlyBoxes(R, commonR), z3: onlyBoxes(Z, commonZ) },
    cuts,
    ambiguous: ambiguous.size,
  };
}

/** The first nodes only this side's solver explores, each with what lies behind it and where the other solver's paths part. */
function cutsOf(by: Solver, mine: Side, common: Uint8Array, other: Side): SolverCut[] {
  const { f } = mine;
  const cuts: SolverCut[] = [];
  let budget = COUNT_BUDGET;
  for (let h = 0; h < f.n; h++) {
    if (common[h] || f.id[h] < 0) {
      continue;
    }
    const parent = f.pred[h].find((p) => common[p]);
    const point = pointOf(f, h);
    if (parent === undefined || !point) {
      continue;
    }
    const cut: SolverCut = { by, head: f.id[h], parent: f.id[parent], box: f.g.nodes[f.box[h]].id, point: trimPoint(point) };
    if (budget > 0) {
      const seen = new Set<number>([h]);
      const queue = [h];
      const boxes = new Set<number>();
      let reports = 0;
      for (let q = 0; q < queue.length; q++) {
        const x = queue[q];
        boxes.add(f.box[x]);
        if (pointOf(f, x)?.has_report) {
          reports++;
        }
        for (const y of f.succ[x]) {
          if (!common[y] && !seen.has(y)) {
            seen.add(y);
            queue.push(y);
          }
        }
      }
      budget -= queue.length;
      cut.nodes = queue.length;
      cut.boxes = boxes.size;
      cut.reports = reports;
    }
    const adds = gained(stateOf(f, parent), stateOf(f, h));
    if (adds.length) {
      cut.adds = adds;
    }
    Object.assign(cut, partingOf(by, mine, h, parent, other));
    cuts.push(cut);
  }
  return cuts.sort((a, b) => a.head - b.head);
}

function trimPoint(p: ProgramPoint): ProgramPoint {
  const { pointer: _pointer, stmt_id: _stmt, ...rest } = p;
  return rest as ProgramPoint;
}

/**
 * Where the other solver's paths part from a cut at `head` (after `parent`), what
 * that solver holds there, and for a side Z3 rules out, what Z3 was asked.
 */
function partingOf(by: Solver, mine: Side, head: number, parent: number, other: Side): Pick<SolverCut, 'at' | 'atBox' | 'has' | 'asked' | 'decided' | 'unsure'> {
  const { f } = mine;
  const o = other.f;
  // The matched landmark before the cut, and its partner.
  let before: number | undefined;
  const seen = new Set<number>([parent]);
  const queue = [parent];
  for (let h = 0; h < queue.length; h++) {
    const x = queue[h];
    if (f.mark[x] && mine.partner.has(x)) {
      before = x;
      break;
    }
    if (f.mark[x]) {
      continue;
    }
    for (const p of f.pred[x]) {
      if (!seen.has(p)) {
        seen.add(p);
        queue.push(p);
      }
    }
  }
  const partner = before === undefined ? undefined : mine.partner.get(before);
  if (before === undefined || partner === undefined) {
    return {};
  }
  if (!mine.sure[before]) {
    return { unsure: true };
  }
  const stretch = other.stretch(partner);
  const hp = pointOf(f, head)!;
  const at = (x: number) => ({ at: o.id[x] >= 0 ? o.id[x] : undefined, atBox: o.g.nodes[o.box[x]].id, has: stateConstraints(stateOf(o, x)) });
  // The other side of the branch, in the other graph: its state has the opposite of what this side would add.
  const sibling = stretch.find((y) => {
    const q = pointOf(o, y);
    return !!q && otherSide(hp, q);
  });
  if (sibling !== undefined && o.pred[sibling].length) {
    const fork = o.pred[sibling][0];
    const added = by === 'range' ? gained(stateOf(o, fork), stateOf(o, sibling)) : [];
    return { ...at(fork), ...(added.length === 1 ? { asked: { symbol: added[0].symbol, value: negateFormula(added[0].value) } } : {}) };
  }
  // The other cases of the switch: each carries "not this case" for the cases the engine left before it.
  const c = switchCase(hp);
  if (c) {
    const cases = stretch.filter((y) => {
      const q = pointOf(o, y);
      return !!q && q.kind === 'Edge' && q.term_kind === 'SwitchStmt' && q.src_id === hp.src_id && o.pred[y].length > 0;
    });
    if (cases.length) {
      const fork = o.pred[cases[0]][0];
      let asked: Constraint | undefined;
      for (let i = 0; by === 'range' && !asked && i < cases.length; i++) {
        for (const left of gained(stateOf(o, fork), stateOf(o, cases[i]))) {
          asked = asked ?? caseFormula(c, left);
        }
      }
      return { ...at(fork), ...(asked ? { asked } : {}) };
    }
  }
  // No other side there: the node of the parent's program point, else the landmark before.
  const same = before === parent ? partner : stretch.find((y) => o.key[y] === f.key[parent]);
  return { ...at(same ?? partner), ...(by === 'range' && twoSided(hp) && same !== undefined ? { decided: true } : {}) };
}
