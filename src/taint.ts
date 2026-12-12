// Taint in an exploded graph: where a value becomes tainted, which call passes it
// on, where it reaches a report, and where a call does not carry it.
//
// What clang's dump gives:
//   - the taint checker prints its taint map into the program state: under
//     "checker_messages", the line "Tainted symbols:" and one "<symbol> : <kind>"
//     per tainted symbol. A node whose list differs from its predecessor's is a
//     step of the checker: a source, a propagation rule or a filter;
//   - each state's environment (the values of the expressions alive at the node)
//     and store (the values bound to memory regions).
// What it does not give: why the checker tainted a value. Its transitions carry a
// NoteTag, which the dump prints as "Note Tag" with no text, and a report prints
// "Taint originated here" only for its own path. Nor does it list what counts as
// tainted without being in the map: the checker takes a value for tainted when a
// symbol in it is (arithmetic on it, a pointer into it, a value derived from it).
// So the steps are tied together here by looking for the tainted symbols in the
// values: in a call's arguments (a propagation takes them, a source has none), in
// what a report's statement uses (a sink), and around a call that was not inlined
// (its result is a new symbol, and memory it could write to holds new values:
// taint that stops there).
//
// None of this asks which checker it is. The map is the one clang keeps for every
// checker that uses its taint API (Taint.h: addTaint, isTainted), so a checker of
// the user's own that taints a value or reports on one gives steps like clang's:
//   - the map has to be printed: by clang's taint checker when it is in the run,
//     or by a checker that calls taint::printTaint() in its printState();
//   - a transition is the checker's whose tag is on its node. clang's own taint
//     checker tags its transitions with a NoteTag, which names no checker;
//   - a report is a sink when it says taint (isTaintReport()), or when what it
//     highlights holds a tainted value: clang prints a warning's ranges with
//     -fdiagnostics-print-source-range-info, and a report without a range of its
//     own highlights its statement. So "Null pointer dereference" at `p->f = n`
//     with a tainted `n` is no sink (it highlights `p`), and a checker's
//     "Query built from a request" at `exec_query(p)` with a tainted `p` is one.
import { CONSERVATIVE_TAG, type EGraphCalls, type EGraphFrame, type SourceLoc } from './egraphCalls';
import type { BugReport, DiagnosticRange, EGraph, EGraphNode, ProgramPoint } from './parsers';

export type TaintStepKind = 'source' | 'propagation' | 'filter' | 'sink' | 'stop';

export interface TaintValue {
  /** The symbol as the checker lists it; for a stop, the new value. Empty when the dump names none. */
  symbol: string;
  /** Where it is, in the words of clang's notes: "return value", "2nd argument". */
  where?: string;
  /** What holds it: `cmd` once a return value is stored there; for a sink, the operand. */
  name?: string;
}

export interface TaintStep {
  id: number;
  kind: TaintStepKind;
  /** Exploded graph nodes of the step: one per path (and loop iteration) that reaches the statement. */
  nodes: string[];
  /** The step's program point: its index in the points of the first node. */
  point?: number;
  /** node_id of the first: roughly the exploration order. */
  order: number;
  location?: SourceLoc;
  /** The statement, as clang prints it. Empty when the taint changed where no statement is (`at`). */
  stmt: string;
  /** Its class: CallExpr, CXXConstructExpr, ArraySubscriptExpr… */
  stmtKind?: string;
  /**
   * Where the taint changed, when that is not a statement: "entry" (a checker's
   * checkBeginFunction, on the edge into the function's first block), "exit"
   * (checkEndFunction), or else the kind of the program point as clang prints it.
   */
  at?: string;
  /** The inlined call the statement is in, when it is not in the function the graph starts in. */
  call?: string;
  /** The steps whose tainted values this one takes. None for a source. */
  from: number[];
  /** source, propagation: what became tainted. filter: what no longer is. sink: the tainted operands. stop: what is a new value after the call. */
  values: TaintValue[];
  /**
   * sink: who reported. Another step: the checker whose transition it is, when
   * its tag is on the node (not for clang's own taint checker: see above).
   */
  checker?: string;
  /** sink: the warning. */
  message?: string;
  /** stop: the call site (EGraphCallSite.key); the reason it was not inlined is under that key. */
  site?: string;
  /** How far below a source the step is. */
  depth: number;
}

export interface TaintModel {
  /** The checker that prints the taint map. */
  checker: string;
  /** Every checker that takes part: the one that prints the map, those a step names. */
  checkers: string[];
  /** Every source followed by the steps that take its values, each under the step it takes them from. */
  steps: TaintStep[];
  /** The reporting part of the taint checker, when this clang has one and the run leaves it off (taintReporterOff()). */
  reporterOff?: string;
}

const TAINT_HEADER = 'Tainted symbols:';
const CALL_KIND = /^(CallExpr|CXXMemberCallExpr|CXXOperatorCallExpr|UserDefinedLiteral|CXXConstructExpr|CXXTemporaryObjectExpr|ObjCMessageExpr)$/;
const CTOR_KIND = /^(CXXConstructExpr|CXXTemporaryObjectExpr)$/;
const IDENT = /^[A-Za-z_]\w*$/;

interface EnvExpr {
  stmt_id?: number;
  kind?: string;
  pretty?: string | null;
  value?: string | null;
}
interface EnvFrame {
  lctx_id?: number;
  items?: EnvExpr[] | null;
}
interface Binding {
  kind?: string;
  offset?: number;
  value?: string | null;
}
interface Cluster {
  cluster?: string;
  items?: Binding[] | null;
}
interface State {
  environment?: { items?: EnvFrame[] | null } | null;
  store?: { items?: Cluster[] | null } | null;
  checker_messages?: { checker?: string; messages?: string[] | null }[] | null;
}

/** The taint map a state prints: the checker's name and its symbols, without their kind. */
export function taintedSymbols(state: unknown): { checker: string; symbols: string[] } | undefined {
  for (const e of (state as State | null)?.checker_messages ?? []) {
    const lines = e.messages ?? [];
    if (lines[0] !== TAINT_HEADER) {
      continue;
    }
    const symbols = lines
      .slice(1)
      .map((l) => /^(.*\S)\s+:\s+\d+$/.exec(l)?.[1] ?? l.trim())
      .filter(Boolean);
    return { checker: e.checker ?? '', symbols };
  }
  return undefined;
}

/**
 * The index of `c` in `s` outside (), [], {} and string or character literals; -1 if none.
 * With `angles`, outside <> too: for a symbol's or a region's name, not for an expression.
 */
function topLevelIndex(s: string, c: string, from = 0, angles = false): number {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      for (i++; i < s.length && s[i] !== ch; i++) {
        if (s[i] === '\\') {
          i++;
        }
      }
    } else if (depth === 0 && s.startsWith(c, i)) {
      return i;
    } else if ('([{'.includes(ch) || (angles && ch === '<')) {
      depth++;
    } else if (')]}'.includes(ch) || (angles && ch === '>')) {
      depth--;
    }
  }
  return -1;
}

/** A call as clang prints it, in two: `obj.f(a, g(b, c), "x, y")` → callee "obj.f", args ["a", "g(b, c)", "\"x, y\""]. */
function splitCall(text: string): { callee: string; args: string[] } | undefined {
  const t = text.trim();
  if (!t.endsWith(')')) {
    return undefined;
  }
  // The "(" that the last ")" closes.
  let depth = 0;
  let open = -1;
  for (let i = t.length - 1; i >= 0 && open < 0; i--) {
    const c = t[i];
    if (c === '"' || c === "'") {
      let j = i - 1;
      while (j >= 0 && (t[j] !== c || t[j - 1] === '\\')) {
        j--;
      }
      i = j;
    } else if (')]}'.includes(c)) {
      depth++;
    } else if ('([{'.includes(c)) {
      depth--;
      if (depth === 0) {
        open = i;
      }
    }
  }
  if (open < 0 || t[open] !== '(') {
    return undefined;
  }
  const inner = t.slice(open + 1, -1);
  const args: string[] = [];
  let start = 0;
  for (;;) {
    const comma = topLevelIndex(inner, ',', start);
    const arg = inner.slice(start, comma < 0 ? undefined : comma).trim();
    if (arg || comma >= 0) {
      args.push(arg);
    }
    if (comma < 0) {
      return { callee: t.slice(0, open).trim(), args };
    }
    start = comma + 1;
  }
}

/**
 * The argument expressions of a call as clang prints it: `f(a, g(b, c), "x, y")`
 * → ["a", "g(b, c)", "\"x, y\""]. Undefined when the text has no argument list
 * (an operator call, a constructor written without parentheses).
 */
export function callArguments(text: string): string[] | undefined {
  return splitCall(text)?.args;
}

/** "Element{buf,0 S64b,char}" → "buf", "s.f" → "s": the region a store cluster is named after. */
export function baseRegion(region: string): string {
  let r = region.trim();
  for (;;) {
    const wrapped = /^(Element|Base|Derived)\{/.exec(r);
    if (wrapped && r.endsWith('}')) {
      const inner = r.slice(wrapped[0].length, -1);
      const comma = topLevelIndex(inner, ',', 0, true);
      r = comma < 0 ? inner : inner.slice(0, comma);
      continue;
    }
    const dot = topLevelIndex(r, '.', 0, true);
    if (dot > 0) {
      r = r.slice(0, dot);
      continue;
    }
    return r;
  }
}

/** `derived_$7{conj_$4{…},Element{buf,0 S64b,char}}` → its parent symbol and the region it was read from. */
function derivedParts(symbol: string): [string, string] | undefined {
  if (!/^derived_\$\d+\{/.test(symbol) || !symbol.endsWith('}')) {
    return undefined;
  }
  const inner = symbol.slice(symbol.indexOf('{') + 1, -1);
  const comma = topLevelIndex(inner, ',', 0, true);
  return comma < 0 ? undefined : [inner.slice(0, comma).trim(), inner.slice(comma + 1).trim()];
}

/** The region in a symbol's name: `derived_$7{…,Region}` was read from it, `reg_$1<int n>` is its first value. */
export function symbolRegion(symbol: string): string | undefined {
  const derived = derivedParts(symbol);
  if (derived) {
    return derived[1];
  }
  if (/^reg_\$\d+</.test(symbol) && symbol.endsWith('>')) {
    // "<type region>": the type may have spaces, the region has none outside its brackets.
    const inner = symbol.slice(symbol.indexOf('<') + 1, -1);
    let at = -1;
    for (let i = topLevelIndex(inner, ' ', 0, true); i >= 0; i = topLevelIndex(inner, ' ', i + 1, true)) {
      at = i;
    }
    return at < 0 ? undefined : inner.slice(at + 1);
  }
  return undefined;
}

/** The parts of a value in which a tainted symbol does not taint it: the region of a derived symbol, a metadata or extent symbol's region. */
function inertRanges(value: string): [number, number][] {
  const out: [number, number][] = [];
  const re = /\b(derived|meta|extent)_\$\d+\{/g;
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < value.length && close < 0; i++) {
      if (value[i] === '{') {
        depth++;
      } else if (value[i] === '}' && --depth === 0) {
        close = i;
      }
    }
    if (close < 0) {
      continue;
    }
    if (m[1] === 'derived') {
      const comma = topLevelIndex(value.slice(open + 1, close), ',', 0, true);
      if (comma >= 0) {
        out.push([open + 1 + comma, close]);
      }
    } else {
      out.push([open, close]);
    }
  }
  return out;
}

/**
 * The tainted symbols a value carries, the way the checker asks (taint::isTainted):
 * any symbol in the value, the symbol of a region it points into, the parent of a
 * derived symbol. Not the region a derived symbol was read from, and nothing in a
 * metadata or extent symbol (a string's length, a buffer's size).
 */
export function carried(value: string | null | undefined, set: readonly string[]): string[] {
  if (!value || !set.length) {
    return [];
  }
  let inert: [number, number][] | undefined;
  return set.filter((t) => {
    for (let i = value.indexOf(t); i >= 0; i = value.indexOf(t, i + 1)) {
      inert = inert ?? (/(derived|meta|extent)_\$/.test(value) ? inertRanges(value) : []);
      const end = i + t.length;
      if (!inert.some(([a, b]) => a <= i && end <= b)) {
        return true;
      }
    }
    return false;
  });
}

/** Whether `part` is in `text` as an expression of its own: not inside a longer name or number. */
function hasToken(text: string, part: string): boolean {
  const word = (c: string | undefined) => c !== undefined && /\w/.test(c);
  for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + 1)) {
    const end = i + part.length;
    if (!(word(text[i - 1]) && word(part[0])) && !(word(text[end]) && word(part[part.length - 1]))) {
      return true;
    }
  }
  return false;
}

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`;

/** A report on tainted data: by the taint checkers, or one that says so in its message or its notes. */
export function isTaintReport(r: BugReport): boolean {
  if (r.checker === 'debug.TaintTest') {
    return false; // marks every tainted expression: a view of the taint, not a sink
  }
  return /taint/i.test(r.checker ?? '') || /taint|untrusted data/i.test(r.message) || r.path.some((n) => /^Taint (originated|propagated)/.test(n.message));
}

/**
 * Since clang 19 the taint checker is two: TaintPropagation tracks the taint, and
 * GenericTaint, which depends on it, reports (alpha.security.taint.*, later
 * optin.taint.*). With only the tracking part in the run the taint map is there
 * and the checker never reports a sink. The reporting checker's name when this
 * clang has one (`available`: every checker name) and the run (`enabled`:
 * checkers and packages) leaves it off, while the map is the tracking part's
 * (`printer`: TaintModel.checker).
 */
export function taintReporterOff(available: string[], enabled: string[], printer?: string): string | undefined {
  // The map of another checker (one that only prints it) says nothing about clang's: its tracking part may be off too.
  if (printer !== undefined && !/(^|\.)taint\.TaintPropagation$/.test(printer)) {
    return undefined;
  }
  const reporter = available.find((n) => /(^|\.)taint\.GenericTaint$/.test(n));
  if (!reporter || enabled.some((e) => e === reporter || reporter.startsWith(e + '.'))) {
    return undefined;
  }
  return reporter;
}

export interface TaintContext {
  /** The warnings clang printed for each report node (reportWarnings()). */
  warnings?: Record<string, BugReport[]>;
  /**
   * Whether the callee of a call site (EGraphCallSite.key) has a body the analyzer
   * could have gone into: in another file, or past an inlining limit. A call that
   * takes a tainted value, was not inlined and leaves nothing behind in this
   * function is a step only then (not every printf).
   */
  hasBody?: (site: string) => boolean;
}

/**
 * The taint steps of an exploded graph, or undefined when no state lists a
 * tainted symbol (the taint checker is off, or nothing was tainted).
 */
export function taintFlows(
  g: EGraph,
  calls: Pick<EGraphCalls, 'sites'> & Partial<Pick<EGraphCalls, 'frames' | 'nodeFrame'>>,
  ctx: TaintContext = {},
): TaintModel | undefined {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const pred = new Map<string, string>();
  const succs = new Map<string, string[]>();
  for (const [a, b] of g.edges) {
    if (!pred.has(b)) {
      pred.set(b, a);
    }
    succs.set(a, [...(succs.get(a) ?? []), b]);
  }
  let checker: string | undefined;
  const sets = new Map<string, string[]>();
  const tainted = (id: string | undefined): string[] => {
    if (id === undefined) {
      return [];
    }
    let s = sets.get(id);
    if (!s) {
      const t = taintedSymbols(byId.get(id)?.state);
      checker = checker ?? (t?.symbols.length ? t.checker : undefined);
      s = t?.symbols ?? [];
      sets.set(id, s);
    }
    return s;
  };
  const orderOf = (n: EGraphNode) => n.points.find((p) => p.node_id !== undefined)?.node_id ?? 0;
  const nodes = [...g.nodes].sort((a, b) => orderOf(a) - orderOf(b));
  if (!nodes.some((n) => tainted(n.id).length)) {
    return undefined;
  }

  const state = (id: string | undefined) => (id === undefined ? undefined : (byId.get(id)?.state as State | null | undefined)) ?? undefined;
  /** The expressions alive in the node's own frame. */
  const exprs = (s: State | undefined): EnvExpr[] => s?.environment?.items?.[0]?.items ?? [];
  const clusters = (s: State | undefined): Cluster[] => s?.store?.items ?? [];

  // Frames: a statement of an inlined function is a step per call site that leads to it, not per loop iteration.
  const frames = calls.frames ?? [];
  const frameOf = (id: string) => frames[calls.nodeFrame?.[id] ?? 0];
  const chainKey = (id: string): string => {
    const parts: string[] = [];
    for (let f: EGraphFrame | undefined = frameOf(id), i = 0; f && f.id !== 0 && i < 64; f = f.parent === undefined ? undefined : frames[f.parent], i++) {
      parts.push(`${f.call?.loc ? `${f.call.loc.line}:${f.call.loc.column}` : ''}${f.call?.text ?? ''}`);
    }
    return parts.join('<');
  };
  const enclosingCall = (id: string): string | undefined => {
    const f = frameOf(id);
    if (!f || f.id === 0) {
      return undefined;
    }
    const plain = f.call !== undefined && CALL_KIND.test(f.call.kind) && !CTOR_KIND.test(f.call.kind);
    return (plain ? f.call?.text || f.callee : f.callee || f.call?.text) || undefined;
  };

  /** The tainted symbols a memory cluster holds: bound in it, or read from what is bound in it. */
  const held = (c: Cluster, set: readonly string[]): string[] => {
    const out = new Set<string>();
    for (const b of c.items ?? []) {
      carried(b.value, set).forEach((t) => out.add(t));
      for (const t of set) {
        const d = derivedParts(t);
        if (d && d[0] === b.value && baseRegion(d[1]) === c.cluster) {
          out.add(t);
        }
      }
    }
    return [...out];
  };
  /** The tainted symbols a pointer value points to. */
  const pointee = (value: string | null | undefined, s: State | undefined, set: readonly string[]): string[] => {
    if (!value?.startsWith('&') || !set.length) {
      return [];
    }
    const base = baseRegion(value.slice(1));
    const c = clusters(s).find((x) => x.cluster === base);
    const out = new Set(c ? held(c, set) : []);
    if (!c?.items?.some((b) => b.kind === 'Default')) {
      // Memory nothing was written to still has its first value, a symbol named after it.
      for (const t of set) {
        const r = /^reg_\$/.test(t) ? symbolRegion(t) : undefined;
        if (r !== undefined && baseRegion(r) === base) {
          out.add(t);
        }
      }
    }
    return [...out];
  };

  const isStmt = (p: ProgramPoint) => p.kind === 'Statement' && p.stmt_id !== undefined;
  /** The statement a node is about: its call, or else its first statement. */
  const firstStmt = (n: EGraphNode): ProgramPoint | undefined => n.points.find((p) => isStmt(p) && CALL_KIND.test(String(p.stmt_kind))) ?? n.points.find(isStmt);
  /**
   * The point that changed the state of a node: its first one (clang's dump folds
   * the points that follow with the same state into the node). Not a statement
   * when a checker changed the state on function entry or exit: the node then goes
   * on with the first statements of the body, which have nothing to do with it.
   */
  const changePoint = (n: EGraphNode): { stmt?: ProgramPoint; at?: string } => {
    const first = n.points[0];
    if (!first || isStmt(first)) {
      return { stmt: first ?? firstStmt(n) };
    }
    if (first.kind === 'Edge' && !first.terminator) {
      return { at: 'entry' };
    }
    return { at: first.kind === 'FunctionExit' ? 'exit' : first.kind };
  };
  /** The checker a point is tagged by: not the engine, and not "Note Tag", which names no checker. */
  const taggedBy = (p: ProgramPoint | undefined): string | undefined => {
    const owner = String(p?.tag ?? '').split(' : ')[0];
    return !owner || owner === 'ExprEngine' || owner === 'Note Tag' ? undefined : owner;
  };
  /** Where each statement starts. A state lists its expressions without a location; the points that evaluated them have it. */
  const startOf = new Map<number, SourceLoc>();
  for (const n of g.nodes) {
    for (const p of n.points) {
      if (typeof p.stmt_id === 'number' && p.location && !startOf.has(p.stmt_id)) {
        startOf.set(p.stmt_id, p.location);
      }
    }
  }
  const within = (id: number, r: DiagnosticRange): boolean => {
    const at = startOf.get(id);
    return at !== undefined && (at.line > r.line || (at.line === r.line && at.column >= r.column)) && (at.line < r.endLine || (at.line === r.endLine && at.column < r.endColumn));
  };
  /** The node before the statement was evaluated: the nearest one above with a PreStmt point of it. */
  const before = (id: string, stmtId: number): string => {
    let at: string | undefined = id;
    // Far enough for the body of an inlined call that a rule covers too.
    for (let i = 0; at !== undefined && i < 5000; i++) {
      const n = byId.get(at);
      if (n?.points.some((p) => p.stmt_id === stmtId && /^PreStmt/.test(String(p.stmt_point_kind)))) {
        // A change at a PreStmt node itself (stdin, a filter) is judged by the state above it.
        return at === id ? (pred.get(at) ?? at) : at;
      }
      at = pred.get(at);
    }
    return pred.get(id) ?? id;
  };

  interface Operand {
    /** 1 for the first argument; none for a call's callee or object, and for an operand of another statement. */
    index?: number;
    text: string;
    /** Its values in the state: of the expression, and of the expressions it wraps that print the same. */
    values: string[];
    /** The expressions the values are of (stmt_id). */
    ids: number[];
  }
  /**
   * What a statement takes: a call's arguments and the object it is called on;
   * of another statement, the expressions alive in the state that are part of
   * its text and of no other such expression.
   */
  const operands = (kind: string, text: string, stmtId: number, s: State | undefined): Operand[] => {
    const alive = exprs(s).filter((e) => e.stmt_id !== stmtId && e.pretty && e.value);
    const take = (t: string, index?: number): Operand => {
      const es = alive.filter((e) => e.pretty === t);
      return { index, text: t, values: es.map((e) => e.value!), ids: es.map((e) => e.stmt_id).filter((x): x is number => typeof x === 'number') };
    };
    const parts = (whole: string): Operand[] => {
      const found = [...new Set(alive.map((e) => e.pretty!).filter((p) => hasToken(whole, p)))];
      return found.filter((p) => !found.some((q) => q !== p && hasToken(q, p))).map((p) => take(p));
    };
    const call = CALL_KIND.test(kind) && !CTOR_KIND.test(kind) ? splitCall(text) : undefined;
    if (!call) {
      return parts(text);
    }
    return [
      ...call.args.map((a, i): Operand => {
        const o = take(a, i + 1);
        if (!o.values.length) {
          const inner = parts(a);
          o.values = inner.flatMap((x) => x.values);
          o.ids = inner.flatMap((x) => x.ids);
        }
        return o;
      }),
      ...parts(call.callee),
    ];
  };
  /** The tainted symbols a statement takes in a state: in its operands' values, and for a call in what they point to. */
  const inputs = (kind: string, text: string, stmtId: number, at: string): string[] => {
    const s = state(at);
    const set = tainted(at);
    if (!set.length) {
      return [];
    }
    const out = new Set<string>();
    const call = CALL_KIND.test(kind);
    for (const o of operands(kind, text, stmtId, s)) {
      for (const v of o.values) {
        carried(v, set).forEach((t) => out.add(t));
        if (call) {
          pointee(v, s, set).forEach((t) => out.add(t));
        }
      }
    }
    return [...out];
  };
  /** What a new value is stored in on the way down from a node, within the function. */
  const storedIn = (id: string, symbol: string): string | undefined => {
    const home = calls.nodeFrame?.[id];
    let at: string | undefined = id;
    for (let i = 0; at !== undefined && i < 60; i++) {
      if (calls.nodeFrame?.[at] !== home) {
        return undefined;
      }
      for (const c of clusters(state(at))) {
        if (!c.cluster || !(c.items ?? []).some((b) => b.kind === 'Direct' && (b.value ?? '').includes(symbol))) {
          continue;
        }
        // An assignment says what it stores to: `r.len = atoi(r.raw)`.
        for (const p of byId.get(at)?.points ?? []) {
          const eq = isStmt(p) && p.stmt_kind === 'BinaryOperator' ? topLevelIndex(String(p.pretty ?? ''), ' = ') : -1;
          if (eq > 0) {
            return String(p.pretty).slice(0, eq).trim();
          }
        }
        return IDENT.test(c.cluster) ? c.cluster : undefined;
      }
      at = succs.get(at)?.[0];
    }
    return undefined;
  };
  /** A tainted value by what holds it, or by the region its symbol is named after: `reg_$1<const char * req>` is the first value of `req`. */
  const held0 = (symbol: string, s: State | undefined): TaintValue => {
    const holder = clusters(s).find((c) => c.cluster && IDENT.test(c.cluster) && held(c, [symbol]).length)?.cluster;
    const region = symbolRegion(symbol);
    return { symbol, name: holder ?? (region === undefined ? undefined : baseRegion(region)) };
  };
  /** A value the checker tainted, in source terms: the call's return value, or the argument that is it or points to it. */
  const describe = (symbol: string, id: string, kind: string, text: string, stmtId: number): TaintValue => {
    const s = state(id);
    const own = exprs(s).find((e) => e.stmt_id === stmtId)?.value;
    if (carried(own, [symbol]).length) {
      return { symbol, where: 'return value', name: storedIn(id, symbol) };
    }
    const call = CALL_KIND.test(kind);
    for (const o of operands(kind, text, stmtId, s)) {
      if (o.values.some((v) => carried(v, [symbol]).length || (call && pointee(v, s, [symbol]).length))) {
        return o.index === undefined ? { symbol, name: o.text } : { symbol, where: `${ordinal(o.index)} argument` };
      }
    }
    return held0(symbol, s);
  };

  const steps: TaintStep[] = [];
  const byKey = new Map<string, TaintStep>();
  const owner = new Map<string, number>(); // tainted symbol → the step that tainted it
  const changed = new Set<string>(); // nodes where the taint map grew
  const add = (key: string, n: EGraphNode, point: ProgramPoint | undefined, make: () => Pick<TaintStep, 'kind'> & Partial<TaintStep>): TaintStep => {
    let step = byKey.get(key);
    if (!step) {
      const k = point ? n.points.indexOf(point) : -1;
      step = {
        id: steps.length,
        nodes: [],
        ...(k >= 0 ? { point: k } : {}),
        order: orderOf(n),
        location: point?.location ?? [...n.points].reverse().find((x) => x.location)?.location ?? undefined,
        stmt: String(point?.pretty ?? ''),
        stmtKind: point?.stmt_kind === undefined ? undefined : String(point.stmt_kind),
        call: enclosingCall(n.id),
        from: [],
        values: [],
        depth: 0,
        ...make(),
      };
      steps.push(step);
      byKey.set(key, step);
    }
    if (!step.nodes.includes(n.id)) {
      step.nodes.push(n.id);
    }
    return step;
  };
  const owners = (symbols: Iterable<string>) => [...new Set([...symbols].map((t) => owner.get(t)).filter((x): x is number => x !== undefined))];
  /** Add to a step what another path or loop iteration found for it; only steps made before it are above it. */
  const merge = (step: TaintStep, from: number[], values: TaintValue[]) => {
    step.from = [...new Set([...step.from, ...from.filter((f) => f < step.id)])].sort((a, b) => a - b);
    for (const v of values) {
      if (!step.values.some((x) => x.where === v.where && x.name === v.name)) {
        step.values.push(v);
      }
    }
  };

  // Sources, propagations and filters: where the taint map changes.
  for (const n of nodes) {
    const p = pred.get(n.id);
    const now = tainted(n.id);
    const was = tainted(p);
    if (now.length === was.length && now.every((t, i) => t === was[i])) {
      continue;
    }
    const added = now.filter((t) => !was.includes(t));
    const { stmt: point, at } = changePoint(n);
    // A symbol dropped where dead symbols are purged is cleanup, not a rule.
    const removed = /PurgeDeadSymbols/.test(String(n.points[0]?.stmt_point_kind)) ? [] : was.filter((t) => !now.includes(t));
    if (!added.length && !removed.length) {
      continue;
    }
    const text = String(point?.pretty ?? '');
    const kind = String(point?.stmt_kind ?? '');
    const stmtId = point?.stmt_id as number | undefined;
    // Before the call (stdin is taken for tainted when it is passed) and after it (a rule's targets) are two steps.
    const pre = point !== undefined && /^PreStmt/.test(String(point.stmt_point_kind));
    const key = `${chainKey(n.id)}|${at === undefined ? String(stmtId) : `@${at}`}${pre ? '<' : ''}`;
    const who = { at, checker: taggedBy(n.points[0]) };
    if (added.length) {
      changed.add(n.id);
      const took = stmtId === undefined ? [] : inputs(kind, text, stmtId, before(n.id, stmtId));
      const step = add(`+${key}`, n, point, () => ({ kind: 'source', ...who }));
      merge(
        step,
        owners(took),
        added.map((t) => (stmtId === undefined ? held0(t, state(n.id)) : describe(t, n.id, kind, text, stmtId))),
      );
      step.kind = step.from.length ? 'propagation' : 'source';
      added.forEach((t) => owner.has(t) || owner.set(t, step.id));
    }
    if (removed.length) {
      const step = add(`-${key}`, n, point, () => ({ kind: 'filter', ...who }));
      merge(
        step,
        owners(removed),
        removed.map((t) => (stmtId === undefined || p === undefined ? held0(t, state(p)) : describe(t, p, kind, text, stmtId))),
      );
    }
  }

  /** The step nearest above a node: what a sink falls back to when its operands name no tainted symbol. */
  const stepAbove = (id: string): number[] => {
    const at = new Map<string, number>();
    for (const s of steps) {
      if (s.kind === 'source' || s.kind === 'propagation') {
        s.nodes.forEach((x) => at.set(x, s.id));
      }
    }
    for (let x: string | undefined = id, i = 0; x !== undefined && i < 100000; x = pred.get(x), i++) {
      const hit = at.get(x);
      if (hit !== undefined) {
        return [hit];
      }
    }
    return [];
  };

  // Sinks: reports on tainted data.
  for (const n of nodes) {
    if (!n.hasReport) {
      continue;
    }
    const all = ctx.warnings?.[n.id] ?? [];
    const point = [...n.points].reverse().find((p) => p.has_report) ?? n.points[n.points.length - 1];
    const tag = String(point?.tag ?? '').split(' : ')[0];
    const stmt = point && isStmt(point) ? point : firstStmt(n);
    const text = String(stmt?.pretty ?? '');
    const kind = String(stmt?.stmt_kind ?? '');
    const stmtId = stmt?.stmt_id as number | undefined;
    const set = tainted(n.id);
    const s = state(n.id);
    const call = CALL_KIND.test(kind);
    // What the statement takes that is tainted.
    const hits: { o: Operand; symbols: string[] }[] = [];
    for (const o of stmtId === undefined ? [] : operands(kind, text, stmtId, s)) {
      const symbols = [...new Set(o.values.flatMap((v) => [...carried(v, set), ...(call ? pointee(v, s, set) : [])]))];
      if (symbols.length) {
        hits.push({ o, symbols });
      }
    }
    // A report that highlights one of them is on tainted data, whoever made it and whatever it says.
    const pointedAt = (r: BugReport) => (/^debug\./.test(r.checker ?? '') || !r.ranges ? [] : hits.filter((h) => h.o.ids.some((id) => r.ranges!.some((range) => within(id, range)))));
    const pointing = all.filter((r) => pointedAt(r).length);
    // One that says taint is too: the first, when its ranges settle nothing.
    const saying = pointing.some(isTaintReport) ? [] : all.filter(isTaintReport).slice(0, 1);
    const reports: (BugReport | undefined)[] = [...pointing, ...saying];
    if (!reports.length) {
      // No warning of its own (clang prints one of several alike): the node still names the taint checker.
      if (!/taint/i.test(tag) || tag === 'debug.TaintTest') {
        continue;
      }
      reports.push(undefined);
    }
    for (const report of reports) {
      const mine = report ? pointedAt(report) : [];
      const took = new Set<string>();
      const values: TaintValue[] = [];
      for (const h of mine.length ? mine : hits) {
        h.symbols.forEach((t) => took.add(t));
        values.push(h.o.index === undefined ? { symbol: h.symbols[0], name: h.o.text } : { symbol: h.symbols[0], where: `${ordinal(h.o.index)} argument` });
      }
      const from = owners(took);
      const step = add(`!${chainKey(n.id)}|${String(stmtId)}:${report?.checker ?? tag}:${report?.message ?? ''}`, n, stmt, () => ({
        kind: 'sink',
        checker: report?.checker ?? tag,
        message: report?.message,
      }));
      merge(step, from.length ? from : stepAbove(n.id), values);
    }
  }

  /** Whether a call's result goes anywhere: into another expression's value or a binding, within the next nodes. */
  const usedBelow = (id: string, symbol: string, stmtId: number): boolean => {
    const seen = new Set<string>();
    let frontier = succs.get(id) ?? [];
    for (let depth = 0; depth < 60 && frontier.length; depth++) {
      const next: string[] = [];
      for (const x of frontier) {
        if (seen.has(x)) {
          continue;
        }
        seen.add(x);
        const s = state(x);
        if (exprs(s).some((e) => e.stmt_id !== stmtId && (e.value ?? '').includes(symbol)) || clusters(s).some((c) => (c.items ?? []).some((b) => (b.value ?? '').includes(symbol)))) {
          return true;
        }
        next.push(...(succs.get(x) ?? []));
      }
      frontier = next.slice(0, 64);
    }
    return false;
  };

  // Stops: a call that was not inlined, and that no rule of the checker covers.
  for (const site of calls.sites) {
    for (const id of site.opaque) {
      const n = byId.get(id);
      const point = n?.points.find((p) => p.tag === CONSERVATIVE_TAG && p.stmt_id !== undefined);
      if (!n || !point) {
        continue;
      }
      const stmtId = point.stmt_id as number;
      const kind = String(point.stmt_kind ?? '');
      const text = String(point.pretty ?? '');
      const pre = before(id, stmtId);
      const set0 = tainted(pre);
      if (!set0.length) {
        continue;
      }
      // The checkers' turn after the call: the nodes below that are still about this statement.
      const after = [id];
      for (let x = succs.get(id)?.[0], i = 0; x !== undefined && i < 20; x = succs.get(x)?.[0], i++) {
        if (!byId.get(x)?.points.some((p) => p.stmt_id === stmtId && p.stmt_point_kind === 'PostStmt')) {
          break;
        }
        after.push(x);
      }
      if (after.some((x) => changed.has(x))) {
        continue; // a rule of the taint checker passed it on
      }
      const last = after[after.length - 1];
      const s0 = state(pre);
      const s1 = state(last);
      const set1 = tainted(last);
      const took = inputs(kind, text, stmtId, pre);
      const ops = operands(kind, text, stmtId, s0);
      const values: TaintValue[] = [];
      const gone = new Set<string>();
      if (took.length) {
        const result = exprs(s1).find((e) => e.stmt_id === stmtId)?.value ?? undefined;
        if (CTOR_KIND.test(kind)) {
          // The object it made has values of its own.
          const object = /^lazyCompoundVal\{[^,]*,(.*)\}$/.exec(result ?? '')?.[1];
          values.push({ symbol: '', where: 'constructed object', name: object !== undefined && IDENT.test(object) ? object : undefined });
        } else if (result && /_\$\d+/.test(result) && !carried(result, set1).length) {
          // What it returned is a new symbol. A result nothing uses is no loss.
          const symbol = /^&SymRegion\{(.*)\}$/.exec(result)?.[1] ?? result;
          const name = storedIn(last, symbol);
          if (name !== undefined || usedBelow(last, symbol, stmtId)) {
            values.push({ symbol, where: 'return value', name });
          }
        }
      }
      // Memory that held a tainted value and has a new one after the call: what an argument points to, a global.
      for (const c of clusters(s0)) {
        const had = c.cluster ? held(c, set0) : [];
        if (!had.length) {
          continue;
        }
        const now = clusters(s1).find((x) => x.cluster === c.cluster);
        if (now && held(now, set1).length) {
          continue;
        }
        had.forEach((t) => gone.add(t));
        const arg = ops.find((o) => o.index !== undefined && o.values.some((v) => v.startsWith('&') && baseRegion(v.slice(1)) === c.cluster));
        const bound = now?.items?.[0]?.value ?? '';
        values.push(arg ? { symbol: bound, where: `${ordinal(arg.index!)} argument` } : { symbol: bound, name: c.cluster });
      }
      if (!values.length && !(took.length && ctx.hasBody?.(site.key))) {
        continue;
      }
      const step = add(`x${chainKey(id)}|${stmtId}`, n, point, () => ({ kind: 'stop', site: site.key }));
      merge(step, owners([...took, ...gone]), values);
    }
  }

  // The tree: each step under the deepest step it takes a value from.
  const parent = new Map<number, number>();
  const depth = new Map<number, number>();
  for (const s of steps) {
    let best: number | undefined;
    for (const f of s.from) {
      if (best === undefined || (depth.get(f) ?? 0) > (depth.get(best) ?? 0)) {
        best = f;
      }
    }
    if (best !== undefined) {
      parent.set(s.id, best);
    }
    depth.set(s.id, best === undefined ? 0 : (depth.get(best) ?? 0) + 1);
    s.depth = depth.get(s.id)!;
  }
  const children = new Map<number, TaintStep[]>();
  for (const s of steps) {
    const p = parent.get(s.id);
    if (p !== undefined) {
      children.set(p, [...(children.get(p) ?? []), s]);
    }
  }
  const ordered: TaintStep[] = [];
  const place = (s: TaintStep) => {
    ordered.push(s);
    [...(children.get(s.id) ?? [])].sort((a, b) => a.order - b.order).forEach(place);
  };
  steps
    .filter((s) => !parent.has(s.id))
    .sort((a, b) => a.order - b.order)
    .forEach(place);
  const taking = [...new Set([checker ?? '', ...ordered.map((x) => x.checker ?? '')])].filter(Boolean);
  return { checker: checker ?? '', checkers: taking, steps: ordered };
}
