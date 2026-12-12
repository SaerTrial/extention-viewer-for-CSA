// Turn parsed analyzer dumps into Graphviz dot source for the webview.

import type { LivenessFacts } from './liveness';
import { EGraphCalls, EGraphFrame, frameName } from './egraphCalls';
import {
  CallGraphEdge,
  CfgFunction,
  EGraph,
  LivenessEntry,
  TreePairs,
  summarizePoint,
} from './parsers';

// Graphviz in the webview (wasm) has no fonts: it sizes boxes from built-in metrics,
// and only knows a few families. For "Menlo" or "monospace" it falls back to a
// proportional font and the boxes come out ~30% too narrow for monospace text.
// Courier's metrics are a fixed 0.6 em, like Menlo, Consolas and DejaVu Sans Mono,
// which main.css draws the text in.
export const FONT = 'fontname="Courier",fontsize=10';

/** Escape text for use inside an HTML-like Graphviz label. */
export function h(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\]/g, '&#93;')
    .replace(/\[/g, '&#91;');
}

/** A quoted dot string. */
export function q(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** Longest liveness line in a CFG block, so a long list can't stretch the whole graph. */
const BLOCK_WIDTH = 72;
/** Statements are the block's content: clip only pathological ones (huge literals, macro expansions). */
const STMT_WIDTH = 160;

function clip(s: string, width = BLOCK_WIDTH): string {
  return s.length > width ? s.slice(0, width - 1) + '…' : s;
}

/**
 * "label: a, b, c" as left-aligned lines of at most BLOCK_WIDTH characters, at most
 * `maxLines` of them; the rest is counted ("+3 more"). The side panel has the full list.
 */
export function wrappedList(label: string, items: string[], maxLines = 3): string {
  const lines: string[] = [];
  let line = label;
  let used = 0;
  for (const raw of items) {
    const item = clip(raw, 40);
    const fresh = line === label;
    if (!fresh && line.length + 2 + item.length > BLOCK_WIDTH) {
      if (lines.length + 1 === maxLines) {
        break;
      }
      lines.push(line + ',');
      line = item;
    } else {
      line += (fresh ? ' ' : ', ') + item;
    }
    used++;
  }
  if (used < items.length) {
    line += ` +${items.length - used} more`;
  }
  lines.push(line);
  return lines.map((l) => h(l) + '<BR ALIGN="LEFT"/>').join('');
}

export interface CfgOverlay {
  /** clang's live variables at block exit; used when `facts` is missing. */
  liveVars?: LivenessEntry[];
  liveExprs?: LivenessEntry[];
  facts?: LivenessFacts;
}

/** CFG as one HTML-table node per block, with optional liveness rows (IN on top, OUT below). */
export function cfgToDot(fn: CfgFunction, overlay: CfgOverlay = {}): string {
  const out: string[] = [];
  out.push('digraph CFG {');
  out.push(`  graph [label=${q(fn.signature)},labelloc=t,${FONT}];`);
  out.push(`  node [shape=plaintext,${FONT}];`);
  out.push(`  edge [${FONT}];`);
  const live = new Map<number, string[]>();
  for (const e of overlay.liveVars ?? []) {
    live.set(e.block, e.items.map((i) => i.name));
  }
  const facts = new Map((overlay.facts?.blocks ?? []).map((f) => [f.block, f]));
  const set = (vars: string[]) => (vars.length ? vars : ['∅']);
  const liveE = new Map<number, string[]>();
  for (const e of overlay.liveExprs ?? []) {
    liveE.set(e.block, e.items.map((i) => i.name));
  }
  for (const b of fn.blocks) {
    const color = b.isEntry ? '#d8f5d0' : b.isExit ? '#f5d8d8' : '#e8eef8';
    const rows: string[] = [];
    rows.push(`<TR><TD BGCOLOR="${color}"><B>${h(b.label)}</B></TD></TR>`);
    const f = facts.get(b.id);
    if (f && !b.isEntry && !b.isExit) {
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#e3f6f5"><I>${wrappedList('IN:', set(f.in))}</I></TD></TR>`);
    }
    for (const s of b.stmts) {
      rows.push(`<TR><TD ALIGN="LEFT">${h(clip(s, STMT_WIDTH))}</TD></TR>`);
    }
    if (b.terminator) {
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#fff3c4">T: ${h(clip(b.terminator, STMT_WIDTH))}</TD></TR>`);
    }
    if (f && !b.isExit) {
      const label = f.mismatch ? 'OUT ⚠:' : 'OUT:';
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#e3f6f5"><I>${wrappedList(label, set(f.out))}</I></TD></TR>`);
    } else if (!f && live.get(b.id)?.length) {
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#e3f6f5"><I>${wrappedList('OUT:', live.get(b.id)!)}</I></TD></TR>`);
    }
    const le = liveE.get(b.id);
    if (le && le.length) {
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#f0e8f8"><I>${wrappedList('OUT exprs:', le)}</I></TD></TR>`);
    }
    out.push(
      `  B${b.id} [id="cfg-B${b.id}",label=<<TABLE BORDER="0" CELLBORDER="1" CELLSPACING="0" CELLPADDING="3">${rows.join('')}</TABLE>>];`,
    );
  }
  for (const b of fn.blocks) {
    // For a two-way branch the analyzer lists the true successor first.
    const twoWay = b.terminator && b.succs.length === 2;
    b.succs.forEach((s, i) => {
      if (s === null) {
        return;
      }
      const lbl = twoWay ? `,label="${i === 0 ? 'T' : 'F'}"` : '';
      // An edge clang pruned as never taken, e.g. into the body of `if (0)`.
      const pruned = b.pruned?.includes(s) ? ',style=dashed,color="#999999",fontcolor="#999999"' : '';
      out.push(`  B${b.id} -> B${s}[id="cfg-e${b.id}-${s}"${lbl}${pruned}];`);
    });
  }
  out.push('}');
  return out.join('\n');
}

/** Dominator / post-dominator / control-dependency trees, as (child, parent) pairs. */
export function pairsToDot(tree: TreePairs, fn?: CfgFunction): string {
  const out: string[] = [];
  const isCtrlDep = /control dep/i.test(tree.title);
  out.push('digraph Tree {');
  out.push(`  graph [label=${q(tree.title + (fn ? ' — ' + fn.signature : ''))},labelloc=t,${FONT}];`);
  out.push(`  node [shape=box,style=rounded,${FONT}];`);
  const ids = new Set<number>();
  for (const [a, b] of tree.pairs) {
    ids.add(a);
    ids.add(b);
  }
  const blockLabel = new Map<number, string>();
  for (const b of fn?.blocks ?? []) {
    blockLabel.set(b.id, b.label);
  }
  for (const id of ids) {
    out.push(`  B${id} [id="tree-B${id}",label=${q(blockLabel.get(id) ?? 'B' + id)}];`);
  }
  for (const [a, b] of tree.pairs) {
    if (a === b) {
      continue; // root points to itself
    }
    // Dominator pairs are (node, idom): draw idom -> node so the root is on top.
    out.push(isCtrlDep ? `  B${b} -> B${a} [style=dashed];` : `  B${b} -> B${a};`);
  }
  out.push('}');
  return out.join('\n');
}

/**
 * The functions of a call graph that belong to the code under analysis: those
 * with a body in the file or its own headers (`analyzable`), and what they call
 * directly. The rest is the inside of libraries: what `std::vector<int>::vector`
 * calls, and what is only reachable from the root. A C++ file that includes
 * the standard library has hundreds of those.
 */
export function callGraphScope(nodes: string[], edges: CallGraphEdge[], analyzable: string[], focus?: string): Set<string> {
  const bases = new Set(analyzable.map((f) => f.replace(/\(.*$/, '')));
  const keep = new Set<string>(nodes.filter((n) => n === '< root >' || bases.has(n) || n === focus));
  for (const e of edges) {
    if (bases.has(e.caller) || (focus !== undefined && e.caller === focus)) {
      keep.add(e.callee);
    }
  }
  return keep;
}

/**
 * Call graph of a TU. `analyzable` are the analyzer's function names; call graph
 * nodes with no matching body in this TU (declared elsewhere) are drawn dashed.
 * With `scope` (callGraphScope), only those functions and the calls between them.
 * The function on screen is not marked here but by the webview (`.current`), so
 * every function of a TU gets the same dot, laid out once.
 */
export function callGraphToDot(nodes: string[], edges: CallGraphEdge[], focus?: string, analyzable?: string[], scope?: Set<string>): string {
  const bases = new Set((analyzable ?? []).map((f) => f.replace(/\(.*$/, '')));
  if (scope) {
    nodes = nodes.filter((n) => scope.has(n));
    // The root points at every function: keep it for the ones with a body here.
    edges = edges.filter((e) => scope.has(e.callee) && (e.caller === '< root >' ? bases.has(e.callee) : bases.has(e.caller) || e.caller === focus));
  }
  const out: string[] = [];
  out.push('digraph CallGraph {');
  out.push(`  rankdir=LR; node [shape=box,style="rounded,filled",fillcolor="#eef3fb",${FONT}];`);
  for (const n of [...new Set(nodes)]) {
    const isRoot = n === '< root >';
    const attrs = [`label=${q(n)}`, `id=${q('cg-' + n)}`];
    if (isRoot) {
      attrs.push('style="dashed"');
    } else if (analyzable && !bases.has(n)) {
      attrs.push('style="rounded,dashed"', 'fontcolor="#777777"');
    }
    out.push(`  ${q(n)} [${attrs.join(',')}];`);
  }
  const seen = new Set<string>();
  for (const e of edges) {
    const k = e.caller + '\u0000' + e.callee;
    if (seen.has(k)) {
      continue;
    }
    seen.add(k);
    const style = e.caller === '< root >' ? ' [style=dotted,color="#999999"]' : '';
    out.push(`  ${q(e.caller)} -> ${q(e.callee)}${style};`);
  }
  out.push('}');
  return out.join('\n');
}

/** "…/src/table.c" → "table.c". */
function baseName(file: string): string {
  return file.replace(/^.*[\\/]/, '');
}

/** The label of an inlined call's box: callee, where its body is, and whether CTU imported it. */
export function frameLabel(f: EGraphFrame): string {
  const name = clip(frameName(f), 64);
  const where = f.body ? `${baseName(f.body.file)}:${f.body.line}` : f.call?.loc ? `called at ${baseName(f.call.loc.file)}:${f.call.loc.line}` : '';
  return [name.endsWith(')') || /operator/.test(name) ? name : `${name}()`, where, f.foreign ? 'CTU' : ''].filter(Boolean).join('  ·  ');
}

/**
 * Fills of the exploded graph's nodes, strongest first. `inlined` and `opaque`
 * are the green and amber of the Calls list's tags, so a graph zoomed out still
 * shows where the analyzer went into a call and where it did not. A report is
 * not in here: the panel paints the reports of the focus checker red itself
 * (`.report` in main.css), so that changing the focus needs no new layout.
 */
export const EG_FILL = { sink: '#c9c9c9', opaque: '#ecd39b', inlined: '#b9d8bc', plain: '#f4f6fa' };
/** The boxes of inlined calls, by depth: a call inside a call is a shade darker. */
const EG_BOX = ['#ebf5ec', '#dfeee0', '#d3e7d5'];

/**
 * A compact exploded graph: one line per program point, sinks grey.
 * With `calls`, the nodes of each inlined call are green and sit in a box
 * (nested for nested calls), with an orange border when CTU imported the call
 * from another translation unit; a call that was not inlined is amber.
 */
export function egraphToDot(g: EGraph, maxPointsPerNode = 4, calls?: EGraphCalls): string {
  const out: string[] = [];
  out.push('digraph ExplodedGraph {');
  out.push(`  node [shape=box,style=filled,fillcolor="${EG_FILL.plain}",${FONT}];`);
  const opaque = new Set((calls?.sites ?? []).flatMap((c) => c.opaque));
  const lines = new Map<number, string[]>();
  for (const n of g.nodes) {
    const pts = n.points.slice(0, maxPointsPerNode).map(summarizePoint);
    if (n.points.length > maxPointsPerNode) {
      pts.push(`… +${n.points.length - maxPointsPerNode} more`);
    }
    const nodeIds = n.points.map((p) => p.node_id).filter((x) => x !== undefined);
    const head = `#${nodeIds[0] ?? '?'}${nodeIds.length > 1 ? '-' + nodeIds[nodeIds.length - 1] : ''}  state ${n.stateId ?? '?'}`;
    const label = [head, ...pts].join('\\l') + '\\l';
    const frame = calls?.nodeFrame[n.id] ?? 0;
    const fill = n.isSink ? EG_FILL.sink : opaque.has(n.id) ? EG_FILL.opaque : frame ? EG_FILL.inlined : EG_FILL.plain;
    if (!lines.has(frame)) {
      lines.set(frame, []);
    }
    lines.get(frame)!.push(`${n.id} [id="eg-${n.id}",label=${q(label).replace(/\\\\l/g, '\\l')},fillcolor="${fill}"];`);
  }
  const kids = new Map<number, number[]>();
  for (const f of calls?.frames ?? []) {
    if (f.parent !== undefined) {
      kids.set(f.parent, [...(kids.get(f.parent) ?? []), f.id]);
    }
  }
  const emit = (frame: number, indent: string, depth: number) => {
    for (const l of lines.get(frame) ?? []) {
      out.push(indent + l);
    }
    for (const k of kids.get(frame) ?? []) {
      const f = calls!.frames[k];
      out.push(`${indent}subgraph cluster_f${k} {`);
      out.push(
        `${indent}  id="egf-${k}"; label=${q(frameLabel(f))}; labeljust="l"; ${FONT.replace(',', '; ')}; style="rounded,filled"; ` +
          `fillcolor="${EG_BOX[Math.min(depth, EG_BOX.length - 1)]}"; ` +
          (f.foreign ? 'color="#d9822b"; penwidth=2;' : 'color="#2e7d32";'),
      );
      emit(k, indent + '  ', depth + 1);
      out.push(`${indent}}`);
    }
  };
  emit(0, '  ', 0);
  for (const [a, b] of g.edges) {
    out.push(`  ${a} -> ${b};`);
  }
  out.push('}');
  return out.join('\n');
}
