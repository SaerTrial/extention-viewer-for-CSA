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
  /** Program points on the path: what the visitor visits, the report's own included. */
  visited: number;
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
  for (const [a, b] of g.edges) {
    succs.set(a, [...(succs.get(a) ?? []), b]);
    preds.set(b, [...(preds.get(b) ?? []), a]);
  }
  const size = new Map(g.nodes.map((n) => [n.id, Math.max(1, n.points.length)]));
  const numbers = new Map<string, number[]>();
  const queue: [string, number][] = g.nodes.filter((n) => !preds.has(n.id)).map((n) => [n.id, 0]);
  let number = 0;
  for (let head = 0; head < queue.length; head++) {
    const [id, i] = queue[head];
    // clang counts every node it takes off the queue, also one it has numbered already.
    const mine = number++;
    if (i === 0 && numbers.has(id)) {
      continue;
    }
    numbers.set(id, [...(numbers.get(id) ?? []), mine]);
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

/**
 * What Z3CrosscheckVisitor collects for the report at a node. Every program
 * point of a box has the box's state, so the walk goes box by box. The root
 * node itself is never visited (generateVisitorsDiagnostics stops there), which
 * only matters if the root has ranges: it then counts when its box holds more
 * nodes than the root.
 */
export function crosscheckWalk(g: EGraph, order: BugPathOrder, id: string): CrosscheckWalk | undefined {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const error = byId.get(id);
  if (!error) {
    return undefined;
  }
  const path = bugPath(order, id);
  const ranges = path.map((x) => stateRanges(byId.get(x)?.state));
  const root = path.length - 1;
  const rootOnly = !order.pred.has(path[root]) && (byId.get(path[root])?.points.length ?? 1) <= 1;
  const kept: KeptRange[] = [];
  const have = new Set<string>();
  for (let i = 0; i < path.length; i++) {
    if (i === root && i > 0 && rootOnly) {
      break;
    }
    for (const r of ranges[i]) {
      if (have.has(r.symbol)) {
        continue;
      }
      have.add(r.symbol);
      // Further back, as long as the symbol keeps this very range.
      let since = i;
      while (since + 1 < path.length && ranges[since + 1].some((x) => x.symbol === r.symbol && x.range === r.range)) {
        since++;
      }
      const equal = equivalenceClasses(byId.get(path[i])?.state)
        .find((c) => c.includes(r.symbol))
        ?.filter((s) => s !== r.symbol);
      const before = since + 1 < path.length ? ranges[since + 1].find((x) => x.symbol === r.symbol) : undefined;
      kept.push({
        ...r,
        at: path[i],
        since: path[since],
        ...(equal?.length ? { equal } : {}),
        ...(before ? { older: { range: before.range, at: path[since + 1] } } : {}),
      });
    }
  }
  // The points of the report's box after the report are its successors, not on the path.
  const visited = reportPoint(error) + 1 + path.slice(1).reduce((n, x) => n + Math.max(1, byId.get(x)?.points.length ?? 1), 0);
  return { path, visited, kept };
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
  walks: Record<string, { visited: number; kept: KeptRange[]; tried: string[] }>;
}

/**
 * The replay for every report node. `tried` are the report nodes clang takes for
 * the same bug (same checker, same place), in the order it tries them: the
 * shortest path first. A node whose report has no place stands alone.
 */
export function crosscheckModel(g: EGraph, reportBy: Record<string, string[]>): CrosscheckModel {
  const order = bugPathOrder(g);
  const reports = g.nodes.filter((n) => n.hasReport);
  const number = (n: EGraphNode) => order.numbers.get(n.id)?.[reportPoint(n)] ?? Infinity;
  const bug = (n: EGraphNode) => {
    const place = reportPlace(n);
    return place === undefined ? n.id : `${(reportBy[n.id] ?? [])[0] ?? ''}@${place}`;
  };
  const tried = new Map<string, EGraphNode[]>();
  for (const n of reports) {
    tried.set(bug(n), [...(tried.get(bug(n)) ?? []), n]);
  }
  for (const list of tried.values()) {
    list.sort((a, b) => number(a) - number(b));
  }
  const walks: CrosscheckModel['walks'] = {};
  for (const n of reports) {
    const w = crosscheckWalk(g, order, n.id);
    if (w) {
      walks[n.id] = { visited: w.visited, kept: w.kept, tried: (tried.get(bug(n)) ?? [n]).map((x) => x.id) };
    }
  }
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
  return { pred, walks };
}
