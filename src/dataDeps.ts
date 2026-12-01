// Data dependencies of a function: which statements a statement's values come
// from. clang dumps control dependencies (debug.DumpControlDependencies) but
// not these, so they are derived here as reaching definitions over the CFG:
//   IN[B] = ∪ OUT[P] for P in pred(B)        OUT[B] = gen[B] ∪ (IN[B] − kill[B])
// at statement granularity, from the writes and reads liveness.ts takes out of
// the CFG dump. Data and control dependencies together are the program
// dependence graph; a backward walk over it from a statement is its slice
// (media/deps.js draws the graph and walks it).
//
// What is followed: parameters and local variables, by name. A write to the
// whole variable replaces its earlier definitions. A write to one element or
// field, through the pointer the variable holds, or by a call that gets the
// variable, adds a definition; fields are told apart by name (`p->a` does not
// reach a read of `p->b`), elements are not. A reference bound in the function
// stands for the variable it is bound to. Not followed: writes through another
// pointer to the same object (`aliased` names where one is made), globals, and
// fields of `this`.

import { parseParams, type LivenessFacts, type StmtFacts, type Write } from './liveness';
import type { CfgFunction } from './parsers';

export interface DepNode {
  /** `B4.2`: the block and the last CFG element of the statement. `P.n`: a parameter. `O.x`: a variable from outside the function. */
  id: string;
  block?: number;
  elem?: number;
  text: string;
  /** 'param': set at function entry. 'outside': not declared in this function (a lambda capture). */
  kind?: 'param' | 'outside' | 'condition' | 'part';
  /** The variables it reads. */
  use: string[];
  writes: Write[];
  /** Variables this statement makes an alias of: `&x`, `p = arr`, `[&x]`. */
  addr?: string[];
  /** No path from the entry gets to its block (`if (0)`, code after a return): nothing reaches it. */
  unreachable?: boolean;
}

export interface DepEdge {
  /** The definition. */
  from: string;
  /** The statement that reads it. */
  to: string;
  /** The variable, or unset: `from` is an operand of `to` evaluated in another block (`?:`, `&&`, `||`). */
  var?: string;
  /** How the definition writes the variable when not as a whole (see Write). */
  via?: Write['via'];
  part?: string;
  deref?: boolean;
  /** `to` reads a value the variable may not have: declared without one, and nothing written into it (or into the field read) since. */
  uninit?: boolean;
}

export interface DataDeps {
  nodes: DepNode[];
  edges: DepEdge[];
  /** Variable -> the first statement that makes an alias of it: writes through the alias are not followed. */
  aliased: Record<string, string>;
}

interface Def {
  node: string;
  write: Write;
  /** A declaration without a value that something was written into since. */
  filled?: boolean;
}

export function deriveDataDeps(fn: CfgFunction, facts: LivenessFacts): DataDeps {
  const blocks = new Map(fn.blocks.map((b) => [b.id, b]));
  const rows = new Map<number, StmtFacts[]>(facts.blocks.map((b) => [b.block, b.stmts]));
  const idOf = (block: number, s: StmtFacts) => `B${block}.${s.to}`;
  // Blocks are numbered against the flow: ENTRY has the highest id.
  const order = [...fn.blocks].sort((a, b) => b.id - a.id);

  const nodes = new Map<string, DepNode>();
  const aliased: Record<string, string> = {};
  for (const b of order) {
    for (const s of rows.get(b.id) ?? []) {
      const id = idOf(b.id, s);
      nodes.set(id, {
        id,
        block: b.id,
        elem: s.to,
        text: s.text,
        ...(s.kind ? { kind: s.kind } : {}),
        use: s.reads ?? s.use,
        writes: s.writes ?? [],
        ...(s.addr ? { addr: s.addr } : {}),
      });
      for (const v of s.addr ?? []) {
        aliased[v] ??= id;
      }
    }
  }

  // Parameters have their value at entry.
  const entry = fn.blocks.find((b) => b.isEntry);
  const atEntry = new Map<string, Def[]>();
  for (const p of parseParams(fn.signature)) {
    const id = `P.${p.name}`;
    nodes.set(id, { id, text: p.name, kind: 'param', use: [], writes: [{ name: p.name }] });
    atEntry.set(p.name, [{ node: id, write: { name: p.name } }]);
  }

  const succsOf = (id: number) => {
    const b = blocks.get(id)!;
    return b.succs.filter((s): s is number => s !== null && !(b.pruned ?? []).includes(s) && blocks.has(s));
  };
  const preds = new Map<number, number[]>(fn.blocks.map((b) => [b.id, []]));
  for (const b of fn.blocks) {
    for (const s of succsOf(b.id)) preds.get(s)!.push(b.id);
  }

  type State = Map<string, Def[]>;
  const same = (a: Def, b: Def) =>
    a.node === b.node &&
    a.write.via === b.write.via &&
    a.write.part === b.write.part &&
    !a.write.deref === !b.write.deref &&
    !a.write.uninit === !b.write.uninit &&
    !a.filled === !b.filled;
  const merge = (into: State, from: State): boolean => {
    let changed = false;
    for (const [v, defs] of from) {
      const have = into.get(v);
      if (!have) {
        into.set(v, [...defs]);
        changed = true;
        continue;
      }
      for (const d of defs) {
        if (!have.some((x) => same(x, d))) {
          have.push(d);
          changed = true;
        }
      }
    }
    return changed;
  };
  // Once something is written into a variable declared without a value (`a[i] = 1`,
  // `f(&x)`), its declaration still reaches, but not as "nothing written yet".
  const filledOf = new Map<Def, Def>();
  const fill = (d: Def): Def => {
    if (!d.write.uninit) return d;
    if (!filledOf.has(d)) filledOf.set(d, { node: d.node, write: { name: d.write.name }, filled: true });
    return filledOf.get(d)!;
  };
  const apply = (state: State, node: string, stmt: StmtFacts) => {
    for (const w of stmt.writes ?? []) {
      const def: Def = { node, write: w };
      if (w.via) {
        // part of the variable, or maybe: the earlier definitions still reach
        const have = (state.get(w.name) ?? []).map(w.deref ? (d) => d : fill);
        state.set(w.name, have.some((x) => same(x, def)) ? have : [...have, def]);
      } else {
        state.set(w.name, [def]);
      }
    }
  };
  const copy = (state: State): State => new Map([...state].map(([v, d]) => [v, d]));

  const inOf = new Map<number, State>(fn.blocks.map((b) => [b.id, new Map()]));
  const outOf = new Map<number, State>(fn.blocks.map((b) => [b.id, new Map()]));
  if (entry) {
    inOf.set(entry.id, new Map(atEntry));
  }
  for (let changed = true, rounds = 0; changed && rounds < 1000; rounds++) {
    changed = false;
    for (const b of order) {
      const state = inOf.get(b.id)!;
      for (const p of preds.get(b.id)!) {
        if (merge(state, outOf.get(p)!)) changed = true;
      }
      const out = copy(state);
      for (const s of rows.get(b.id) ?? []) {
        apply(out, idOf(b.id, s), s);
      }
      if (merge(outOf.get(b.id)!, out)) changed = true;
    }
  }

  // Blocks no path from ENTRY gets to (code after a return) have nothing reaching them.
  const reachable = new Set<number>();
  for (const work = entry ? [entry.id] : []; work.length; ) {
    const id = work.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    work.push(...succsOf(id));
  }

  const edges: DepEdge[] = [];
  const seen = new Map<string, DepEdge>();
  const edge = (e: DepEdge) => {
    const key = [e.from, e.to, e.var ?? '', e.via ?? '', e.part ?? '', e.deref ? '*' : ''].join('>');
    const have = seen.get(key);
    if (!have) {
      seen.set(key, e);
      edges.push(e);
    } else if (e.uninit) {
      have.uninit = true;
    }
  };
  const rowAt = (block: number, elem: number) => (rows.get(block) ?? []).find((s) => s.from <= elem && elem <= s.to);
  for (const b of order) {
    const state = copy(inOf.get(b.id)!);
    for (const s of rows.get(b.id) ?? []) {
      const id = idOf(b.id, s);
      for (const v of s.reads ?? s.use) {
        const all = state.get(v) ?? [];
        if (!all.length && reachable.has(b.id)) {
          // Read, and never written on the way here: it comes from outside the function.
          const outside = `O.${v}`;
          if (!nodes.has(outside)) {
            nodes.set(outside, { id: outside, text: v, kind: 'outside', use: [], writes: [{ name: v }] });
          }
          edge({ from: outside, to: id, var: v });
        }
        const fields = s.parts?.[v];
        const defs = all.filter(
          (d) =>
            // `p + 1` reads the pointer: a write to what it points to is not its definition
            (!d.write.deref || s.through?.includes(v)) &&
            // `p->a` does not read what `p->b = 1` wrote
            (!d.write.part || !fields || fields.includes(d.write.part)),
        );
        // `f(&x)` may fill x rather than read it
        const sure = !s.handed?.includes(v);
        const written = (field: string) => defs.some((d) => d.write.via && !d.write.deref && (!d.write.part || d.write.part === field));
        for (const d of defs) {
          const w = d.write;
          const uninit = sure && (w.uninit || (d.filled && !!fields && !fields.every(written)));
          edge({
            from: d.node,
            to: id,
            var: v,
            ...(w.via ? { via: w.via } : {}),
            ...(w.part ? { part: w.part } : {}),
            ...(w.deref ? { deref: true } : {}),
            ...(uninit ? { uninit: true } : {}),
          });
        }
      }
      for (const f of s.feeds ?? []) {
        const into = rowAt(f.block, f.elem);
        if (into) {
          edge({ from: id, to: idOf(f.block, into) });
        }
      }
      apply(state, id, s);
    }
  }

  // A part that reads nothing and gets nothing (a literal, a function's name) carries no dependency.
  let live = edges;
  for (let again = true; again; ) {
    const fed = new Set(live.map((e) => e.to));
    const empty = (id: string) => {
      const n = nodes.get(id);
      return n?.kind === 'part' && !n.use.length && !n.writes.length && !n.addr?.length && !fed.has(id);
    };
    const next = live.filter((e) => e.var !== undefined || !empty(e.from));
    again = next.length !== live.length;
    live = next;
  }
  // Statements that neither read nor write a variable (a literal, a marker) stay out.
  for (const n of nodes.values()) {
    if (n.block !== undefined && !reachable.has(n.block)) n.unreachable = true;
  }
  const linked = new Set(live.flatMap((e) => [e.from, e.to]));
  const kept = [...nodes.values()].filter((n) => linked.has(n.id) || n.writes.length || n.use.length || n.kind === 'condition');
  return { nodes: kept, edges: live, aliased };
}

/** Block -> the blocks whose condition decides whether it runs, from debug.DumpControlDependencies pairs (block, dependency). */
export function controlMap(pairs: [number, number][]): Record<number, number[]> {
  const out: Record<number, number[]> = {};
  for (const [block, on] of pairs) {
    const list = (out[block] ??= []);
    if (!list.includes(on)) list.push(on);
  }
  return out;
}
