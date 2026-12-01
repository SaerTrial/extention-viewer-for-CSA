// The dependence graph in the panel: edge labels, the backward slice, and the
// dot of the whole graph or of one slice. The data comes from src/dataDeps.ts.
// A plain script: the webview loads it before main.js, the tests require it.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.csaDeps = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** More than this is not drawn at once: the layout takes too long and nobody can read it. */
  const MAX_NODES = 150;
  const MAX_EDGES = 500;
  const WIDTH = 56;

  /**
   * What an edge carries: `x` (the variable), or part of it: `x[]`, `x.f`,
   * `p->f`, `*p`; `x()`: a call that may write x; `[&x]`: a lambda that
   * captures x by reference.
   */
  function label(e) {
    const v = e.var || '';
    switch (e.via) {
      case 'element':
        return v + '[]' + (e.part ? '.' + e.part : '');
      case 'field':
        return (e.deref ? '*' : '') + v + '.' + (e.part || '…');
      case 'pointee':
        return e.part ? v + '->' + e.part : '*' + v;
      case 'call':
        return v + (e.part ? (e.deref ? '->' : '.') + e.part : '') + '()';
      case 'capture':
        return '[&' + v + ']';
      default:
        return v;
    }
  }

  /** Lookups over the nodes and edges of a DataDeps. */
  function index(deps) {
    const byId = new Map(deps.nodes.map((n) => [n.id, n]));
    const into = new Map();
    const outOf = new Map();
    for (const e of deps.edges) {
      if (!into.has(e.to)) into.set(e.to, []);
      into.get(e.to).push(e);
      if (!outOf.has(e.from)) outOf.set(e.from, []);
      outOf.get(e.from).push(e);
    }
    const conditions = new Map();
    for (const n of deps.nodes) {
      if (n.kind === 'condition' && n.block !== undefined) {
        if (!conditions.has(n.block)) conditions.set(n.block, []);
        conditions.get(n.block).push(n.id);
      }
    }
    return { byId, into, outOf, conditions };
  }

  /**
   * The backward slice of a statement: the statements its values come from
   * (data dependencies, followed back) and, with `control` (block -> the
   * blocks it is control dependent on), the conditions that decide whether
   * those statements run. Returns id -> 'start' | 'data' | 'control'.
   */
  function slice(deps, from, control) {
    const ix = index(deps);
    const why = new Map([[from, 'start']]);
    const queue = [from];
    while (queue.length) {
      const id = queue.shift();
      for (const e of ix.into.get(id) || []) {
        if (!why.has(e.from)) {
          why.set(e.from, 'data');
          queue.push(e.from);
        }
      }
      const n = ix.byId.get(id);
      const on = control && n && n.block !== undefined ? control[n.block] || [] : [];
      for (const c of on) {
        for (const cond of ix.conditions.get(c) || []) {
          if (!why.has(cond)) {
            why.set(cond, 'control');
            queue.push(cond);
          }
        }
      }
    }
    return why;
  }

  /** What is drawn: every node, or those in `only`; with `control`, an edge per condition and block it decides. */
  function parts(deps, opts) {
    const only = opts.only;
    const nodes = only ? deps.nodes.filter((n) => only.has(n.id)) : deps.nodes;
    const ids = new Set(nodes.map((n) => n.id));
    // One edge per pair of statements, naming every variable it carries.
    const pairs = new Map();
    for (const e of deps.edges) {
      if (!ids.has(e.from) || !ids.has(e.to)) continue;
      const key = e.from + '>' + e.to;
      if (!pairs.has(key)) pairs.set(key, { from: e.from, to: e.to, labels: [], uninit: false });
      const p = pairs.get(key);
      if (e.var !== undefined && !p.labels.includes(label(e))) p.labels.push(label(e));
      if (e.uninit) p.uninit = true;
    }
    const ctrl = [];
    if (opts.control) {
      const ix = index(deps);
      const first = new Map();
      for (const n of nodes) {
        if (n.block !== undefined && !first.has(n.block)) first.set(n.block, n.id);
      }
      for (const [block, head] of first) {
        for (const c of opts.control[block] || []) {
          if (c === block) continue; // a loop decides its own condition
          for (const cond of ix.conditions.get(c) || []) {
            if (ids.has(cond)) ctrl.push({ from: cond, to: head, block });
          }
        }
      }
    }
    return { nodes, pairs: [...pairs.values()], ctrl };
  }

  /** Whether the graph (or the slice `only`) is small enough to draw. */
  function drawable(deps, opts) {
    const p = parts(deps, opts || {});
    return p.nodes.length <= MAX_NODES && p.pairs.length + p.ctrl.length <= MAX_EDGES;
  }

  const q = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const clip = (s) => (s.length > WIDTH ? s.slice(0, WIDTH - 1) + '…' : s);
  /** The dot name of a node; its svg id is `dd-<id>`. */
  const dotName = (id) => 'n_' + id.replace(/[^A-Za-z0-9]/g, '_');

  /**
   * opts.only: draw these nodes (a slice). opts.control: block -> blocks it is
   * control dependent on, drawn dashed from the condition to the block.
   * opts.blocks: block id -> label. opts.title: the graph's caption.
   */
  function dot(deps, opts) {
    opts = opts || {};
    const p = parts(deps, opts);
    const font = 'fontname="Courier",fontsize=10';
    const out = ['digraph DataDeps {'];
    out.push(`  graph [compound=true,ranksep=0.5,labelloc=t,${font}${opts.title ? ',label=' + q(opts.title) : ''}];`);
    out.push(`  node [shape=box,style=filled,fillcolor=white,${font}];`);
    out.push('  edge [fontname="Courier",fontsize=9];');
    const groups = new Map();
    for (const n of p.nodes) {
      const g = n.block !== undefined ? 'B' + n.block : n.kind === 'param' ? 'parameters' : 'outside';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(n);
    }
    for (const [g, nodes] of groups) {
      const name = (opts.blocks && opts.blocks[g.slice(1)]) || (g === 'outside' ? 'from outside the function' : g);
      out.push(`  subgraph ${q('cluster_' + g)} {`);
      out.push(`    label=${q(name)}; style=rounded; color="#b8b8b8"; fontcolor="#666666";`);
      for (const n of nodes) {
        const fill = n.kind === 'condition' ? ',fillcolor="#fff4c2"' : n.kind === 'param' || n.kind === 'outside' ? ',fillcolor="#e8eef8"' : '';
        const dead = n.unreachable ? ',style="filled,dashed",fillcolor="#ececec",fontcolor="#777777"' : '';
        out.push(`    ${dotName(n.id)} [id=${q('dd-' + n.id)},label=${q(clip(n.text))}${fill}${dead}];`);
      }
      // A block's statements in their order, top to bottom.
      if (g[0] === 'B' && nodes.length > 1) out.push(`    ${nodes.map((n) => dotName(n.id)).join(' -> ')} [style=invis];`);
      out.push('  }');
    }
    for (const e of p.pairs) {
      const attrs = e.labels.length
        ? `label=${q(e.labels.join(', '))}` + (e.uninit ? ',color="#b27700",fontcolor="#b27700"' : '')
        : 'style=dotted,arrowhead=empty'; // the value of an operand, not a variable
      out.push(`  ${dotName(e.from)} -> ${dotName(e.to)} [${attrs}];`);
    }
    for (const e of p.ctrl) {
      out.push(`  ${dotName(e.from)} -> ${dotName(e.to)} [style=dashed,color="#8a8a8a",arrowhead=odot,lhead=${q('cluster_B' + e.block)}];`);
    }
    out.push('}');
    return out.join('\n');
  }

  return { label, index, slice, drawable, dot, dotName, MAX_NODES, MAX_EDGES };
});
