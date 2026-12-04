// A replay of clang's Z3 crosscheck on the exploded graph dump.
//
// With crosscheck-with-z3=true clang explores as it always does, with the range
// solver. Z3 only sees a path when a report is built (BugReporter.cpp,
// findValidReport; Z3CrosscheckVisitor.cpp):
//   1. BugPathGetter takes the shortest path to the report's error node: a BFS
//      from the root numbers the nodes, and from the error node the path always
//      steps to the predecessor with the lowest number;
//   2. after the ordinary visitors, Z3CrosscheckVisitor walks that path from the
//      error node back to the root. At each node it copies the range of every
//      symbol it does not have yet, so the range nearest to the error node wins
//      (the error node's own ranges are added last, and overwrite);
//   3. at the root the collected ranges go to Z3 as one query. sat keeps the
//      report. unsat, or no answer, drops it, and the next report of the same
//      bug is tried. A query over the time or rlimit budget drops them all.
// The dump has every node's state, so 1 and 2 are replayed here. 3 is clang's
// own: the verdict comes from running it with and without the crosscheck.
//
// Where the replay can differ from clang:
//   - between paths of equal length. clang numbers a copy of the graph trimmed
//     to the reports of one bug, and the dump does not keep that copy's order of
//     successors. Lengths are the same, so only ties can go the other way;
//   - in an equivalence class. clang sends the range of one member; the dump
//     prints the range on every member, and all of them are kept here.
import type { EGraph, EGraphNode, ProgramPoint } from './parsers';

export interface RangeEntry {
  symbol: string;
  /** As clang prints it: `{ [1, 1] }`, `{ [-4, 2], [4, 2147483647] }`. */
  range: string;
}

export interface KeptRange extends RangeEntry {
  /** The node the visitor takes it from: the nearest to the report with a range for the symbol. */
  at: string;
  /** The earliest node of the path since which the symbol has had this range. */
  since: string;
  /** The other symbols of its equivalence class at `at`: clang sends one range for all of them. */
  equal?: string[];
  /** The range the symbol had before `since`, and the nearest node with it: met later on the walk, and skipped. */
  older?: { range: string; at: string };
}

export interface CrosscheckWalk {
  /** The bug path: report node first, root last. */
  path: string[];
  /**
   * The nodes on the path, the report's and the root included (a box of the dump
   * stands for several). VisitNode runs on two fewer: the report node's ranges
   * are added at the end, in finalizeVisitor, and the root is not visited.
   */
  nodes: number;
  /** What the query gets: one range per symbol, in the order the walk keeps them. */
  kept: KeptRange[];
}

export interface BugPathOrder {
  /** BFS number of each program point of a node, in dump order of the points. */
  numbers: Map<string, number[]>;
  /** For a node with predecessors: the one a bug path takes. */
  pred: Map<string, string>;
}

/** The ranges of a program state, as the dump lists them. */
export function stateRanges(state: unknown): RangeEntry[] {
  const list = (state as { constraints?: unknown } | null | undefined)?.constraints;
  if (!Array.isArray(list)) {
    return [];
  }
  return list
    .filter((c): c is { symbol: unknown; range: unknown } => !!c && typeof c === 'object')
    .filter((c) => typeof c.symbol === 'string' && typeof c.range === 'string')
    .map((c) => ({ symbol: c.symbol as string, range: c.range as string }));
}

/** Whether two states list the same ranges in the same order, without reading them: as the dump has them. */
function sameConstraints(a: unknown, b: unknown): boolean {
  const x = (a as { constraints?: unknown } | null | undefined)?.constraints;
  const y = (b as { constraints?: unknown } | null | undefined)?.constraints;
  if (!Array.isArray(x) || !Array.isArray(y)) {
    return (Array.isArray(x) ? x.length : 0) === (Array.isArray(y) ? y.length : 0);
  }
  if (x.length !== y.length) {
    return false;
  }
  for (let i = 0; i < x.length; i++) {
    const p = x[i] as { symbol?: unknown; range?: unknown } | null;
    const q = y[i] as { symbol?: unknown; range?: unknown } | null;
    if (p !== q && (!p || !q || typeof p !== 'object' || typeof q !== 'object' || p.symbol !== q.symbol || p.range !== q.range)) {
      return false;
    }
  }
  return true;
}

/** The equivalence classes of a state with more than one member. */
function equivalenceClasses(state: unknown): string[][] {
  const list = (state as { equivalence_classes?: unknown } | null | undefined)?.equivalence_classes;
  return Array.isArray(list) ? list.filter((c): c is string[] => Array.isArray(c) && c.every((s) => typeof s === 'string')) : [];
}

/**
 * BugPathGetter's numbering, on the nodes behind the dump's boxes. A box is a
 * node and the nodes after it that changed nothing (clang folds them into one
 * record), so it stands for a chain as long as its program points: paths are
 * compared by nodes, as clang does, not by boxes.
 */
export function bugPathOrder(g: EGraph): BugPathOrder {
  const succs = new Map<string, string[]>();
  const preds = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, k: string, v: string) => {
    const list = m.get(k);
    if (list) {
      list.push(v);
    } else {
      m.set(k, [v]);
    }
  };
  for (const [a, b] of g.edges) {
    add(succs, a, b);
    add(preds, b, a);
  }
  const size = new Map(g.nodes.map((n) => [n.id, Math.max(1, n.points.length)]));
  const numbers = new Map<string, number[]>();
  const queue: [string, number][] = g.nodes.filter((n) => !preds.has(n.id)).map((n) => [n.id, 0]);
  let number = 0;
  for (let head = 0; head < queue.length; head++) {
    const [id, i] = queue[head];
    // clang counts every node it takes off the queue, also one it has numbered already.
    const mine = number++;
    const had = numbers.get(id);
    if (i === 0 && had) {
      continue;
    }
    if (had) {
      had.push(mine);
    } else {
      numbers.set(id, [mine]);
    }
    if (i + 1 < (size.get(id) ?? 1)) {
      queue.push([id, i + 1]);
    } else {
      for (const s of succs.get(id) ?? []) {
        queue.push([s, 0]);
      }
    }
  }
  const last = (id: string) => numbers.get(id)?.at(-1) ?? Infinity;
  const pred = new Map<string, string>();
  for (const [id, ps] of preds) {
    // std::min_element: the first of the lowest.
    pred.set(id, ps.reduce((best, p) => (last(p) < last(best) ? p : best)));
  }
  return { numbers, pred };
}

/** The bug path of a node: itself, then the predecessors a report's path takes, down to the root. */
export function bugPath(order: BugPathOrder, id: string): string[] {
  const path: string[] = [];
  const seen = new Set<string>();
  for (let cur: string | undefined = id; cur !== undefined && !seen.has(cur); cur = order.pred.get(cur)) {
    seen.add(cur);
    path.push(cur);
  }
  return path;
}

/** The index of the program point that carries the report (the last one marked, as in reportOwners). */
function reportPoint(n: EGraphNode): number {
  const i = n.points.map((p) => !!p.has_report).lastIndexOf(true);
  return i < 0 ? n.points.length - 1 : i;
}

/** A list of ranges with its symbols and ranges as numbers, in the order of the dump and by symbol. */
interface RangeList {
  symbols: Int32Array;
  ranges: Int32Array;
  /** Positions in the list, ordered by symbol number. */
  bySymbol: Int32Array;
}

/** What differs between the ranges of two states: a symbol's range in each (-1: it has none there). */
interface Change {
  symbol: number;
  near: number;
  far: number;
  /** Where the far state lists it; -1 if it does not. */
  farPos: number;
}

/**
 * What the walks of one graph share. A graph can have hundreds of report nodes
 * behind paths of thousands of nodes, and most nodes of a path have the ranges
 * of the node before them. So a path is followed by node number, every distinct
 * list of ranges is read once, with its symbols and ranges as numbers, and a
 * walk only looks at what changes between one state and the next.
 */
class Replay {
  private readonly ids: string[];
  private readonly index = new Map<string, number>();
  /** The node a bug path takes from each node; -1 at a root. */
  private readonly pred: Int32Array;
  /** The nodes behind each box. */
  private readonly size: Int32Array;
  /** Which list of ranges each state has (an index into `lists`); -1 until it is read. */
  private readonly key: Int32Array;
  private readonly keyOfText = new Map<string, number>();
  private readonly lists: RangeList[] = [];
  private readonly symbolNumber = new Map<string, number>();
  private readonly symbols: string[] = [];
  private readonly rangeNumber = new Map<string, number>();
  private readonly ranges: string[] = [];
  private readonly changes = new Map<number, Change[]>();
  /** The walk that last passed each node: ends a path that comes round (a graph cut off from its root). */
  private readonly passed: Int32Array;
  /** Per symbol: the walk that last kept it, and where in that walk's list while it still has the kept range (-1 after). */
  private keptIn = new Int32Array(0);
  private open = new Int32Array(0);
  private walks = 0;

  constructor(private readonly g: EGraph, order: BugPathOrder) {
    this.ids = g.nodes.map((n) => n.id);
    this.ids.forEach((id, i) => this.index.set(id, i));
    this.pred = Int32Array.from(this.ids, (id) => {
      const p = order.pred.get(id);
      return (p === undefined ? undefined : this.index.get(p)) ?? -1;
    });
    this.size = Int32Array.from(g.nodes, (n) => Math.max(1, n.points.length));
    this.key = new Int32Array(this.ids.length).fill(-1);
    this.passed = new Int32Array(this.ids.length);
  }

  private static number(of: Map<string, number>, texts: string[], text: string): number {
    let n = of.get(text);
    if (n === undefined) {
      n = texts.push(text) - 1;
      of.set(text, n);
    }
    return n;
  }

  private keyOf(node: number): number {
    let k = this.key[node];
    if (k < 0) {
      // Most states have the ranges of the state before them on the path: then there is nothing to read.
      const back = this.pred[node];
      if (back >= 0 && this.key[back] >= 0 && sameConstraints(this.g.nodes[node].state, this.g.nodes[back].state)) {
        return (this.key[node] = this.key[back]);
      }
      const list = stateRanges(this.g.nodes[node].state);
      const symbols = Int32Array.from(list, (r) => Replay.number(this.symbolNumber, this.symbols, r.symbol));
      const ranges = Int32Array.from(list, (r) => Replay.number(this.rangeNumber, this.ranges, r.range));
      const text = `${symbols.join()}|${ranges.join()}`;
      k = this.keyOfText.get(text) ?? -1;
      if (k < 0) {
        k = this.lists.push({ symbols, ranges, bySymbol: Int32Array.from(symbols.keys()).sort((a, b) => symbols[a] - symbols[b]) }) - 1;
        this.keyOfText.set(text, k);
      }
      this.key[node] = k;
    }
    return k;
  }

  /** What differs between two lists of ranges, in the order the far one lists it: the order a walk keeps ranges in. */
  private changed(near: number, far: number): Change[] {
    const pair = near * 0x4000000 + far;
    let out = this.changes.get(pair);
    if (!out) {
      out = [];
      const a = this.lists[near];
      const b = this.lists[far];
      for (let i = 0, j = 0; i < a.bySymbol.length || j < b.bySymbol.length; ) {
        const pa = i < a.bySymbol.length ? a.bySymbol[i] : -1;
        const pb = j < b.bySymbol.length ? b.bySymbol[j] : -1;
        const sa = pa < 0 ? Infinity : a.symbols[pa];
        const sb = pb < 0 ? Infinity : b.symbols[pb];
        if (sa === sb) {
          if (a.ranges[pa] !== b.ranges[pb]) {
            out.push({ symbol: sa, near: a.ranges[pa], far: b.ranges[pb], farPos: pb });
          }
          i++;
          j++;
        } else if (sa < sb) {
          out.push({ symbol: sa, near: a.ranges[pa], far: -1, farPos: -1 });
          i++;
        } else {
          out.push({ symbol: sb, near: -1, far: b.ranges[pb], farPos: pb });
          j++;
        }
      }
      out.sort((x, y) => x.farPos - y.farPos);
      this.changes.set(pair, out);
    }
    return out;
  }

  /** The walk from a report node: the path as node ids on request only (the panel follows `pred` itself). */
  walk(id: string): { path: () => string[]; nodes: number; kept: KeptRange[] } | undefined {
    const report = this.index.get(id);
    if (report === undefined) {
      return undefined;
    }
    const mine = ++this.walks;
    const path: number[] = [];
    for (let cur = report; cur >= 0 && this.passed[cur] !== mine; cur = this.pred[cur]) {
      this.passed[cur] = mine;
      path.push(cur);
    }
    const n = path.length;
    // From the root: a state is then compared with the one before it, which has been read.
    const keys = new Int32Array(n);
    for (let i = n - 1; i >= 0; i--) {
      keys[i] = this.keyOf(path[i]);
    }
    if (this.keptIn.length < this.symbols.length) {
      this.keptIn = new Int32Array(this.symbols.length * 2);
      this.open = new Int32Array(this.symbols.length * 2);
    }
    const root = n - 1;
    const rootOnly = this.pred[path[root]] < 0 && this.size[path[root]] <= 1;
    const lastVisited = root > 0 && rootOnly ? root - 1 : root;
    const kept: KeptRange[] = [];
    let classesAt = -1;
    let classes: string[][] = [];
    const keep = (symbol: number, range: number, at: number) => {
      if (classesAt !== at) {
        classes = equivalenceClasses(this.g.nodes[path[at]].state);
        classesAt = at;
      }
      const text = this.symbols[symbol];
      const equal = classes.find((c) => c.includes(text))?.filter((x) => x !== text);
      this.keptIn[symbol] = mine;
      this.open[symbol] = kept.length;
      // `since` is set where the range is seen to end; what is left has it since the root.
      kept.push({ symbol: text, range: this.ranges[range], at: this.ids[path[at]], since: '', ...(equal?.length ? { equal } : {}) });
    };
    // The report node's own ranges.
    const own = this.lists[keys[0]];
    for (let p = 0; p < own.symbols.length; p++) {
      keep(own.symbols[p], own.ranges[p], 0);
    }
    // Back along the path, where the ranges change.
    for (let j = 1; j < n; j++) {
      if (keys[j] === keys[j - 1]) {
        continue;
      }
      for (const c of this.changed(keys[j - 1], keys[j])) {
        const mineStill = this.keptIn[c.symbol] === mine;
        if (c.near >= 0 && mineStill && this.open[c.symbol] >= 0) {
          // A kept range ends here: further back the symbol has another one, or none.
          const k = kept[this.open[c.symbol]];
          k.since = this.ids[path[j - 1]];
          if (c.far >= 0) {
            k.older = { range: this.ranges[c.far], at: this.ids[path[j]] };
          }
          this.open[c.symbol] = -1;
        }
        // A symbol the walk has not met yet: its range here is the nearest to the report.
        if (c.far >= 0 && !mineStill && j <= lastVisited) {
          keep(c.symbol, c.far, j);
        }
      }
    }
    for (const k of kept) {
      k.since ||= this.ids[path[root]];
    }
    // The points of the report's box after the report are its successors, not on the path.
    let nodes = reportPoint(this.g.nodes[report]) + 1;
    for (let i = 1; i < n; i++) {
      nodes += this.size[path[i]];
    }
    return { path: () => path.map((x) => this.ids[x]), nodes, kept };
  }
}

/**
 * What Z3CrosscheckVisitor collects for the report at a node. Every program
 * point of a box has the box's state, so the walk goes box by box. The root
 * node itself is never visited (generateVisitorsDiagnostics stops there), which
 * only matters if the root has ranges: it then counts when its box holds more
 * nodes than the root.
 */
export function crosscheckWalk(g: EGraph, order: BugPathOrder, id: string): CrosscheckWalk | undefined {
  const w = new Replay(g, order).walk(id);
  return w && { path: w.path(), nodes: w.nodes, kept: w.kept };
}

/** Where a report is, for telling the reports of one bug together: the report point's place, or the last place before it. */
function reportPlace(n: EGraphNode): string | undefined {
  const i = reportPoint(n);
  const p: ProgramPoint | undefined = n.points[i];
  const loc = p?.location ?? [...n.points.slice(0, Math.max(0, i))].reverse().find((x) => x.location)?.location;
  return loc ? `${loc.file}:${loc.line}:${loc.column}` : undefined;
}

export interface CrosscheckModel {
  /** For the nodes with several predecessors: the one a bug path takes (the others have one or none). */
  pred: Record<string, string>;
  /** Per report node: what the visitor keeps. The path is `pred` followed from the node. */
  walks: Record<string, { nodes: number; kept: KeptRange[] }>;
  /** The report nodes clang takes for one bug, in the order it tries them. Only the bugs with several. */
  bugs: string[][];
}

/**
 * The replay for every report node. A bug is the report nodes with the same
 * checker at the same place, and clang tries them in the order of their bug
 * paths: the shortest first. A node whose report has no place stands alone.
 */
export function crosscheckModel(g: EGraph, reportBy: Record<string, string[]>): CrosscheckModel {
  const order = bugPathOrder(g);
  const replay = new Replay(g, order);
  const reports = g.nodes.filter((n) => n.hasReport);
  const walks: CrosscheckModel['walks'] = {};
  const sameBug = new Map<string, { id: string; number: number }[]>();
  for (const n of reports) {
    const w = replay.walk(n.id);
    if (w) {
      walks[n.id] = { nodes: w.nodes, kept: w.kept };
    }
    const place = reportPlace(n);
    if (place !== undefined) {
      const bug = `${(reportBy[n.id] ?? [])[0] ?? ''}@${place}`;
      const entry = { id: n.id, number: order.numbers.get(n.id)?.[reportPoint(n)] ?? Infinity };
      const list = sameBug.get(bug);
      if (list) {
        list.push(entry);
      } else {
        sameBug.set(bug, [entry]);
      }
    }
  }
  const bugs = [...sameBug.values()].filter((list) => list.length > 1).map((list) => list.sort((a, b) => a.number - b.number).map((x) => x.id));
  return { pred: bugPathPreds(g, order), walks, bugs };
}

/** The predecessor the bug path takes into each node that has several: what *Path from root* follows. */
export function bugPathPreds(g: EGraph, order: BugPathOrder = bugPathOrder(g)): Record<string, string> {
  const several = new Set<string>();
  const seen = new Set<string>();
  for (const [, b] of g.edges) {
    (seen.has(b) ? several : seen).add(b);
  }
  const pred: Record<string, string> = {};
  for (const id of several) {
    const p = order.pred.get(id);
    if (p !== undefined) {
      pred[id] = p;
    }
  }
  return pred;
}
