// Turn parsed analyzer dumps into Graphviz dot source for the webview.

import {
  CallGraphEdge,
  CfgFunction,
  EGraph,
  LivenessEntry,
  TreePairs,
  summarizePoint,
} from './parsers';

const FONT = 'fontname="Menlo,Consolas,monospace",fontsize=10';

/** Escape text for use inside an HTML-like Graphviz label. */
function h(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\]/g, '&#93;')
    .replace(/\[/g, '&#91;');
}

function q(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

export interface CfgOverlay {
  liveVars?: LivenessEntry[];
  liveExprs?: LivenessEntry[];
}

/** CFG as one HTML-table node per block, with optional liveness rows. */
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
  const liveE = new Map<number, string[]>();
  for (const e of overlay.liveExprs ?? []) {
    liveE.set(e.block, e.items.map((i) => i.name));
  }
  for (const b of fn.blocks) {
    const color = b.isEntry ? '#d8f5d0' : b.isExit ? '#f5d8d8' : '#e8eef8';
    const rows: string[] = [];
    rows.push(`<TR><TD BGCOLOR="${color}"><B>${h(b.label)}</B></TD></TR>`);
    for (const s of b.stmts) {
      rows.push(`<TR><TD ALIGN="LEFT">${h(s)}</TD></TR>`);
    }
    if (b.terminator) {
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#fff3c4">T: ${h(b.terminator)}</TD></TR>`);
    }
    const lv = live.get(b.id);
    if (lv && lv.length) {
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#e3f6f5"><I>live vars: ${h(lv.join(', '))}</I></TD></TR>`);
    }
    const le = liveE.get(b.id);
    if (le && le.length) {
      rows.push(`<TR><TD ALIGN="LEFT" BGCOLOR="#f0e8f8"><I>live exprs: ${h(le.join(' ; '))}</I></TD></TR>`);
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
      out.push(`  B${b.id} -> B${s}[id="cfg-e${b.id}-${s}"${lbl}];`);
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
 * Call graph of a TU. `analyzable` are the analyzer's function names; call graph
 * nodes with no matching body in this TU (declared elsewhere) are drawn dashed.
 */
export function callGraphToDot(nodes: string[], edges: CallGraphEdge[], focus?: string, analyzable?: string[]): string {
  const bases = new Set((analyzable ?? []).map((f) => f.replace(/\(.*$/, '')));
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
    if (focus && n === focus) {
      attrs.push('fillcolor="#ffe08a"');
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

/** A compact exploded graph: one line per program point, colored sinks/reports. */
export function egraphToDot(g: EGraph, maxPointsPerNode = 4): string {
  const out: string[] = [];
  out.push('digraph ExplodedGraph {');
  out.push(`  node [shape=box,style=filled,fillcolor="#f4f6fa",${FONT}];`);
  for (const n of g.nodes) {
    const pts = n.points.slice(0, maxPointsPerNode).map(summarizePoint);
    if (n.points.length > maxPointsPerNode) {
      pts.push(`… +${n.points.length - maxPointsPerNode} more`);
    }
    const nodeIds = n.points.map((p) => p.node_id).filter((x) => x !== undefined);
    const head = `#${nodeIds[0] ?? '?'}${nodeIds.length > 1 ? '-' + nodeIds[nodeIds.length - 1] : ''}  state ${n.stateId ?? '?'}`;
    const label = [head, ...pts].join('\\l') + '\\l';
    let fill = '#f4f6fa';
    if (n.hasReport) {
      fill = '#ffb3b3';
    } else if (n.isSink) {
      fill = '#c9c9c9';
    }
    out.push(`  ${n.id} [id="eg-${n.id}",label=${q(label).replace(/\\\\l/g, '\\l')},fillcolor="${fill}"];`);
  }
  for (const [a, b] of g.edges) {
    out.push(`  ${a} -> ${b};`);
  }
  out.push('}');
  return out.join('\n');
}
