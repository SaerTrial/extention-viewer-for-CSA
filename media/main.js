// CSA Inspector webview. Renders dot with Graphviz (wasm, loaded in panel.ts)
// and makes every graph interactive: pan/zoom, click to inspect, double-click
// to drill down, links back to source.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  const S = {
    model: null,
    tab: 'callgraph',
    cfgLiveness: true,
    treeIdx: 0,
    selected: {}, // per-tab selection
    egFilter: '',
    optScope: 'file',
    optFilter: '',
    optDraft: null,
  };

  const TABS = [
    ['callgraph', 'Call graph'],
    ['cfg', 'CFG'],
    ['liveness', 'Liveness'],
    ['dominators', 'Dominators'],
    ['egraph', 'Exploded graph'],
    ['diagnostics', 'Diagnostics'],
    ['options', 'Options'],
    ['raw', 'Raw'],
  ];

  // ---------- helpers ----------
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'class') e.className = v;
      else if (k === 'html') e.innerHTML = v;
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      e.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return e;
  }
  /** Like Element.append, but flattens arrays and skips null/false like el(). */
  function add(parent, ...kids) {
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      parent.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return parent;
  }
  const post = (m) => vscode.postMessage(m);
  const btn = (label, onclick, cls, title) => el('button', { class: cls, onclick, title }, label);
  const link = (label, onclick) => el('span', { class: 'link', onclick }, label);
  function reveal(loc) {
    if (loc) post({ type: 'reveal', file: loc.file, line: loc.line, column: loc.column });
  }

  let gvPromise = null;
  function graphviz() {
    if (!gvPromise) {
      gvPromise = new Promise((resolve, reject) => {
        const t0 = Date.now();
        (function wait() {
          if (window.__graphvizPromise) window.__graphvizPromise.then(resolve, reject);
          else if (Date.now() - t0 > 10000) reject(new Error('Graphviz failed to load'));
          else setTimeout(wait, 50);
        })();
      });
    }
    return gvPromise;
  }

  // ---------- generic interactive graph ----------
  /**
   * Render dot into a pannable/zoomable view.
   * opts.onClick(id, g), opts.onDblClick(id, g): id is the dot `id` attribute of the node.
   */
  function graphView(dot, opts) {
    opts = opts || {};
    const wrap = el('div', { class: 'graph-wrap' }, el('div', { class: 'loading note' }, 'Laying out graph…'));
    const view = { wrap, svg: null, scale: 1, x: 10, y: 10 };
    const apply = () => {
      if (view.svg) view.svg.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.scale})`;
    };
    /** whole=true fits the entire graph; otherwise fit the width and keep text readable. */
    view.fit = (whole) => {
      if (!view.svg) return;
      const w = wrap.clientWidth || 600, h = wrap.clientHeight || 400;
      const sw = view.svg.width.baseVal.value || 1, sh = view.svg.height.baseVal.value || 1;
      view.scale = whole ? Math.min(1.5, Math.min(w / sw, h / sh) * 0.95) : Math.max(0.6, Math.min(1.2, (w / sw) * 0.95));
      view.x = Math.max(10, (w - sw * view.scale) / 2);
      view.y = whole ? Math.max(10, (h - sh * view.scale) / 2) : 10;
      apply();
    };
    view.focus = (g) => {
      if (!g || !view.svg) return;
      // Graphviz wraps everything in a translated <g>; use screen coords instead.
      const w = wrap.clientWidth, h = wrap.clientHeight;
      const r = g.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
      view.x += w / 2 - (r.left - wr.left + r.width / 2);
      view.y += h / 2 - (r.top - wr.top + r.height / 2);
      apply();
    };
    view.node = (id) => (view.svg ? view.svg.querySelector(`g.node[id="${CSS.escape(id)}"]`) : null);
    view.nodes = () => (view.svg ? [...view.svg.querySelectorAll('g.node')] : []);
    view.edges = () => (view.svg ? [...view.svg.querySelectorAll('g.edge')] : []);
    /** Edge endpoints from the <title> Graphviz writes ("a->b"). */
    view.edgeEnds = (e) => {
      const t = e.querySelector('title');
      const parts = (t ? t.textContent : '').split('->');
      return parts.length === 2 ? parts.map((s) => s.trim()) : [null, null];
    };
    view.nodeTitle = (g) => {
      const t = g.querySelector('title');
      return t ? t.textContent : '';
    };

    graphviz()
      .then((gv) => {
        const svgText = gv.dot(dot);
        wrap.innerHTML = '';
        const holder = document.createElement('div');
        holder.innerHTML = svgText;
        view.svg = holder.querySelector('svg');
        // Drop Graphviz's tooltips (<title>) visually but keep them for lookups.
        view.svg.removeAttribute('viewBox');
        wrap.append(view.svg);
        wrap.append(
          el('div', { class: 'graph-tools' },
            btn('+', () => { view.scale *= 1.25; apply(); }, '', 'Zoom in'),
            btn('−', () => { view.scale /= 1.25; apply(); }, '', 'Zoom out'),
            btn('Fit', () => view.fit(true), '', 'Fit whole graph'),
            btn('1:1', () => { view.scale = 1; apply(); }, '', 'Actual size'),
          ),
        );
        requestAnimationFrame(() => {
          view.fit();
          if (opts.onReady) opts.onReady(view);
        });
        view.svg.addEventListener('click', (ev) => {
          const g = ev.target.closest('g.node');
          if (g && opts.onClick) opts.onClick(g.id, g, view);
        });
        view.svg.addEventListener('dblclick', (ev) => {
          const g = ev.target.closest('g.node');
          if (g && opts.onDblClick) opts.onDblClick(g.id, g, view);
        });
      })
      .catch((e) => {
        wrap.innerHTML = '';
        wrap.append(el('pre', { class: 'warn' }, 'Could not render graph: ' + (e && e.message ? e.message : e)), el('pre', {}, dot.slice(0, 20000)));
      });

    // Pan / zoom.
    let drag = null;
    wrap.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || ev.target.closest('.graph-tools')) return;
      drag = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false };
      wrap.classList.add('dragging');
    });
    window.addEventListener('mousemove', (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      view.x = drag.vx + dx;
      view.y = drag.vy + dy;
      apply();
    });
    window.addEventListener('mouseup', () => {
      if (drag && drag.moved) {
        // Swallow the click that ends a drag.
        const stop = (e) => { e.stopPropagation(); wrap.removeEventListener('click', stop, true); };
        wrap.addEventListener('click', stop, true);
        setTimeout(() => wrap.removeEventListener('click', stop, true), 0);
      }
      drag = null;
      wrap.classList.remove('dragging');
    });
    wrap.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const r = wrap.getBoundingClientRect();
      const mx = ev.clientX - r.left, my = ev.clientY - r.top;
      const f = ev.deltaY < 0 ? 1.15 : 1 / 1.15;
      view.x = mx - (mx - view.x) * f;
      view.y = my - (my - view.y) * f;
      view.scale *= f;
      apply();
    }, { passive: false });
    return view;
  }

  /** Select a node and highlight its incident edges (dim the rest when `dim`). */
  function highlight(view, id, dim) {
    const target = view.node(id);
    view.nodes().forEach((g) => g.classList.remove('selected', 'dim'));
    view.edges().forEach((e) => e.classList.remove('hl', 'dim'));
    if (!target) return;
    target.classList.add('selected');
    const title = view.nodeTitle(target);
    const near = new Set([title]);
    view.edges().forEach((e) => {
      const [a, b] = view.edgeEnds(e);
      if (a === title || b === title) {
        e.classList.add('hl');
        near.add(a);
        near.add(b);
      } else if (dim) e.classList.add('dim');
    });
    if (dim) view.nodes().forEach((g) => { if (!near.has(view.nodeTitle(g))) g.classList.add('dim'); });
  }

  const shortLoc = (loc) => (loc ? loc.replace(/^.*[\\/]/, '') : '');

  // ---------- JSON tree for program states ----------
  function jsonTree(v, key, open) {
    const label = key !== undefined ? el('span', { class: 'k' }, JSON.stringify(key) + ': ') : null;
    if (v === null || typeof v !== 'object') {
      const cls = typeof v === 'string' ? 's' : 'n';
      return el('div', { class: 'leaf' }, label, el('span', { class: cls }, JSON.stringify(v)));
    }
    const entries = Array.isArray(v) ? v.map((x, i) => [i, x]) : Object.entries(v);
    const summary = Array.isArray(v) ? `[${entries.length}]` : `{${entries.length}}`;
    const d = el('details', { open: open ? true : undefined }, el('summary', {}, label, summary));
    d.addEventListener('toggle', function once() {
      if (d.open && !d.dataset.filled) {
        d.dataset.filled = '1';
        for (const [k, x] of entries) d.append(jsonTree(x, Array.isArray(v) ? undefined : k, false));
      }
    });
    if (open) {
      d.dataset.filled = '1';
      for (const [k, x] of entries) d.append(jsonTree(x, Array.isArray(v) ? undefined : k, false));
    }
    return d;
  }

  // ---------- layout ----------
  function render() {
    const m = S.model;
    app.innerHTML = '';
    if (!m) {
      app.append(el('div', { class: 'empty' }, 'Run "CSA Inspector: Inspect Function at Cursor" or "CSA Inspector: Show Call Graph of File".'));
      return;
    }
    const header = el('header', {},
      el('div', { class: 'title', title: m.file }, m.fileName, m.functionName ? [' :: ', el('span', { class: 'fn' }, m.functionName)] : ' (translation unit)'),
    );
    const back = btn('← Back', () => post({ type: 'back' }), '', 'Go back to the previous function');
    back.disabled = !m.canGoBack;
    header.append(
      back,
      btn('TU call graph', () => post({ type: 'tuView' }), '', 'Show this translation unit without a selected function'),
      btn('Pick function…', () => post({ type: 'pickFunction' })),
      btn('Open TU…', () => post({ type: 'openFromCompileDb' }), '', 'Pick a translation unit from compile_commands.json'),
      btn('↻ Re-run', () => post({ type: 'refresh' }), 'primary'),
    );
    const counts = {
      diagnostics: m.diagnostics.filter((d) => d.severity !== 'note').length,
      egraph: m.egraph ? m.egraph.nodeCount : 0,
      callgraph: m.functions.length,
    };
    const nav = el('nav', { class: 'tabs' },
      TABS.map(([id, label]) =>
        el('button', { class: S.tab === id ? 'active' : '', onclick: () => { S.tab = id; render(); } },
          label, counts[id] ? el('span', { class: 'count' }, `(${counts[id]})`) : null),
      ),
    );
    const main = el('main', {});
    const needsFn = ['cfg', 'liveness', 'dominators', 'egraph', 'diagnostics'];
    if (!m.functionName && needsFn.includes(S.tab)) {
      main.append(el('div', { class: 'pane' },
        el('p', { class: 'note' }, 'No function selected. Double-click a function in the call graph, or pick one:'),
        functionList(m),
      ));
    } else {
      const fn = { callgraph: tabCallGraph, cfg: tabCfg, liveness: tabLiveness, dominators: tabDominators, egraph: tabEGraph, diagnostics: tabDiagnostics, options: tabOptions, raw: tabRaw }[S.tab];
      main.append(fn(m));
    }
    app.append(header, nav, main);
  }

  function functionList(m) {
    return el('ul', { class: 'plain mono' },
      m.functions.map((f) => el('li', {}, link(f, () => post({ type: 'drill', name: f, functions: m.functions, tab: S.tab === 'callgraph' ? 'cfg' : S.tab })))),
    );
  }

  // ---------- Call graph ----------
  function tabCallGraph(m) {
    const side = el('div', { class: 'side' });
    const showInfo = (name) => {
      side.innerHTML = '';
      if (!name) {
        add(side, 
          el('h3', {}, 'Call graph'),
          el('p', { class: 'note' }, 'Click a function to see its callers and callees. Double-click to open its CFG. Dashed nodes have no body in this TU.'),
          el('h4', {}, 'Functions with a body in this TU'),
          functionList(m),
        );
        return;
      }
      const callers = [...new Set(m.callGraph.edges.filter((e) => e.callee === name).map((e) => e.caller))];
      const callees = [...new Set(m.callGraph.edges.filter((e) => e.caller === name).map((e) => e.callee))];
      const bodies = m.functions.filter((f) => f.replace(/\(.*$/, '') === name);
      const drill = (tab) => post({ type: 'drill', name, functions: m.functions, tab });
      add(side, 
        el('h3', { class: 'mono' }, name),
        bodies.length
          ? el('div', { class: 'actions' },
              btn('CFG', () => drill('cfg'), 'primary'),
              btn('Exploded graph', () => drill('egraph')),
              btn('Liveness', () => drill('liveness')),
              btn('Dominators', () => drill('dominators')),
              btn('Go to source', () => post({ type: 'gotoFunction', name })),
            )
          : el('div', {},
              el('p', { class: 'note' }, 'No body in this translation unit (declared only), so it has no CFG here.'),
              el('div', { class: 'actions' }, btn('Go to source', () => post({ type: 'gotoFunction', name }))),
            ),
        bodies.length > 1 ? [el('h4', {}, 'Overloads'), el('ul', { class: 'plain mono' }, bodies.map((b) => el('li', {}, link(b, () => post({ type: 'drill', name: b, functions: m.functions, tab: 'cfg' })))))] : null,
        el('h4', {}, `Callers (${callers.length})`),
        el('ul', { class: 'plain mono' }, callers.map((c) => el('li', {}, link(c, () => select(c))))),
        el('h4', {}, `Callees (${callees.length})`),
        el('ul', { class: 'plain mono' }, callees.map((c) => el('li', {}, link(c, () => select(c))))),
      );
    };
    const view = graphView(m.callGraph.dot, {
      onClick: (id) => select(id.replace(/^cg-/, '')),
      onDblClick: (id) => {
        const name = id.replace(/^cg-/, '');
        if (name !== '< root >') post({ type: 'drill', name, functions: m.functions, tab: 'cfg' });
      },
      onReady: () => {
        const sel = S.selected.callgraph || (m.functionName ? m.functionName.replace(/\(.*$/, '') : null);
        if (sel) select(sel, true);
      },
    });
    function select(name, focus) {
      S.selected.callgraph = name;
      highlight(view, 'cg-' + name, true);
      if (focus) view.focus(view.node('cg-' + name));
      showInfo(name);
    }
    showInfo(null);
    return el('div', { class: 'split' }, view.wrap, side);
  }

  // ---------- CFG ----------
  function blockInfo(m, id) {
    const b = m.cfg.blocks.find((x) => x.id === id);
    if (!b) return null;
    const lv = m.liveness.vars.find((e) => e.block === id);
    const le = m.liveness.exprs.find((e) => e.block === id);
    const rel = (title) => {
      const t = m.trees.find((x) => x.title.toLowerCase().startsWith(title));
      if (!t) return null;
      const p = t.pairs.find(([a]) => a === id);
      return p ? p[1] : null;
    };
    const ctrl = m.trees.find((x) => /control dep/i.test(x.title));
    return {
      b,
      liveVars: lv ? lv.items : [],
      liveExprs: le ? le.items : [],
      idom: rel('immediate dominance'),
      ipdom: rel('immediate post dominance'),
      controlDeps: ctrl ? ctrl.pairs.filter(([a]) => a === id).map(([, d]) => d) : [],
    };
  }

  function tabCfg(m) {
    if (!m.cfg) return el('div', { class: 'pane' }, el('p', { class: 'warn' }, 'No CFG was produced. See the Raw tab.'));
    const side = el('div', { class: 'side' });
    const blockLink = (n) => link('B' + n, () => select(n, true));
    const showInfo = (id) => {
      side.innerHTML = '';
      const info = id === undefined ? null : blockInfo(m, id);
      if (!info) {
        add(side, el('h3', { class: 'mono' }, m.cfg.signature), el('p', { class: 'note' }, 'Click a block for its statements, liveness, dominators and control dependencies.'));
        return;
      }
      const { b } = info;
      add(side, 
        el('h3', {}, b.label),
        el('h4', {}, 'Predecessors'), el('div', { class: 'mono' }, b.preds.length ? b.preds.map((p) => [blockLink(p), ' ']) : '—'),
        el('h4', {}, 'Successors'), el('div', { class: 'mono' }, b.succs.length ? b.succs.map((s) => [s === null ? 'NULL' : blockLink(s), ' ']) : '—'),
        b.terminator ? [el('h4', {}, 'Terminator'), el('pre', {}, b.terminator)] : null,
        el('h4', {}, `Elements (${b.stmts.length})`), el('pre', {}, b.stmts.join('\n') || '—'),
        el('h4', {}, 'Live variables at exit'), el('div', { class: 'mono' }, info.liveVars.length ? info.liveVars.map((v) => el('div', {}, v.name, v.loc ? el('span', { class: 'note', title: v.loc }, ' ' + shortLoc(v.loc)) : null)) : '—'),
        el('h4', {}, 'Live expressions at exit'), el('pre', {}, info.liveExprs.map((v) => v.name).join('\n') || '—'),
        el('h4', {}, 'Immediate dominator'), el('div', { class: 'mono' }, info.idom === null ? '—' : info.idom === id ? '(root)' : blockLink(info.idom)),
        el('h4', {}, 'Immediate post-dominator'), el('div', { class: 'mono' }, info.ipdom === null ? '—' : info.ipdom === id ? '(root)' : blockLink(info.ipdom)),
        el('h4', {}, 'Control dependent on'), el('div', { class: 'mono' }, info.controlDeps.length ? info.controlDeps.map((d) => [blockLink(d), ' ']) : '—'),
      );
    };
    const toolbar = el('div', { class: 'subtabs' },
      el('label', {}, el('input', { type: 'checkbox', checked: S.cfgLiveness || undefined, onchange: (e) => { S.cfgLiveness = e.target.checked; render(); } }), ' show liveness in blocks'),
    );
    const view = graphView(S.cfgLiveness ? m.cfg.dotWithLiveness : m.cfg.dot, {
      onClick: (id) => select(Number(id.replace(/^cfg-B/, ''))),
      onReady: () => { if (S.selected.cfg !== undefined) select(S.selected.cfg, true); },
    });
    function select(n, focus) {
      S.selected.cfg = n;
      highlight(view, 'cfg-B' + n, false);
      if (focus) view.focus(view.node('cfg-B' + n));
      showInfo(n);
    }
    showInfo(S.selected.cfg);
    return el('div', { class: 'split' }, el('div', { class: 'col' }, toolbar, view.wrap), side);
  }

  // ---------- Liveness ----------
  function tabLiveness(m) {
    const rows = (list) => list.map((e) =>
      el('tr', {},
        el('td', { class: 'mono' }, link('B' + e.block, () => { S.selected.cfg = e.block; S.tab = 'cfg'; render(); })),
        el('td', { class: 'mono' }, e.items.length ? e.items.map((i) => el('div', {}, i.name, i.loc ? el('span', { class: 'note', title: i.loc }, '  ' + shortLoc(i.loc)) : null)) : '—'),
      ));
    return el('div', { class: 'pane' },
      el('h3', {}, 'Live variables at block exit (debug.DumpLiveVars)'),
      el('table', {}, el('tr', {}, el('th', {}, 'Block'), el('th', {}, 'Variables')), rows(m.liveness.vars)),
      el('h3', {}, 'Live expressions at block exit (debug.DumpLiveExprs)'),
      el('table', {}, el('tr', {}, el('th', {}, 'Block'), el('th', {}, 'Expressions')), rows(m.liveness.exprs)),
    );
  }

  // ---------- Dominators ----------
  function tabDominators(m) {
    if (!m.trees.length) return el('div', { class: 'pane' }, el('p', { class: 'warn' }, 'No dominator output. See the Raw tab.'));
    S.treeIdx = Math.min(S.treeIdx, m.trees.length - 1);
    const t = m.trees[S.treeIdx];
    const sub = el('div', { class: 'subtabs' },
      m.trees.map((x, i) => el('button', { class: i === S.treeIdx ? 'active' : '', onclick: () => { S.treeIdx = i; render(); } },
        /post dom/i.test(x.title) ? 'Post-dominators' : /control/i.test(x.title) ? 'Control dependencies' : 'Dominators')),
    );
    const side = el('div', { class: 'side' });
    const view = graphView(t.dot, {
      onClick: (id) => {
        const n = Number(id.replace(/^tree-B/, ''));
        highlight(view, id, false);
        side.innerHTML = '';
        const info = m.cfg ? blockInfo(m, n) : null;
        add(side, 
          el('h3', {}, 'B' + n),
          el('div', { class: 'actions' }, btn('Show in CFG', () => { S.selected.cfg = n; S.tab = 'cfg'; render(); }, 'primary')),
          info ? [el('h4', {}, 'Elements'), el('pre', {}, info.b.stmts.join('\n') || '—'), info.b.terminator ? el('pre', {}, 'T: ' + info.b.terminator) : null] : null,
        );
      },
    });
    add(side, el('p', { class: 'note' }, t.title), el('p', { class: 'note' }, 'Edges go from the (post-)dominator to the block it immediately (post-)dominates. Control dependency edges are dashed. Click a block for details.'));
    return el('div', { class: 'split' }, el('div', { class: 'col' }, sub, view.wrap), side);
  }

  // ---------- Exploded graph ----------
  function tabEGraph(m) {
    const eg = m.egraph;
    if (!eg) return el('div', { class: 'pane' }, el('p', { class: 'warn' }, 'No exploded graph was written (the function may not have been analyzed path-sensitively). See the Raw tab.'));
    const byId = new Map(eg.nodes.map((n) => [n.id, n]));
    const preds = new Map();
    for (const [a, b] of eg.edges) {
      if (!preds.has(b)) preds.set(b, []);
      preds.get(b).push(a);
    }
    const succs = new Map();
    for (const [a, b] of eg.edges) {
      if (!succs.has(a)) succs.set(a, []);
      succs.get(a).push(b);
    }
    const side = el('div', { class: 'side' });
    let view = null;
    const label = (n) => {
      const ids = n.points.map((p) => p.node_id).filter((x) => x !== undefined);
      return `#${ids[0] ?? '?'}  state ${n.stateId ?? '?'}`;
    };
    const pathToRoot = (id) => {
      const out = [];
      const seen = new Set();
      let cur = id;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        out.push(cur);
        cur = (preds.get(cur) || [])[0];
      }
      return out;
    };
    const showNode = (id) => {
      S.selected.egraph = id;
      side.innerHTML = '';
      const n = byId.get(id);
      if (!n) {
        add(side, el('p', { class: 'note' }, `${eg.nodeCount} nodes. Click a node for its program points and program state. Red = has a bug report, grey = sink.`));
        return;
      }
      if (view) {
        highlight(view, 'eg-' + id, false);
      }
      const nav = (ids, title) => [el('h4', {}, title), el('div', { class: 'mono' }, ids.length ? ids.map((x) => [link(label(byId.get(x) || { points: [] }), () => select(x, true)), el('br')]) : '—')];
      add(side, 
        el('h3', {}, label(n), n.hasReport ? [' ', el('span', { class: 'badge' }, 'report')] : null, n.isSink ? [' ', el('span', { class: 'badge' }, 'sink')] : null),
        el('div', { class: 'actions' },
          btn('Path from root', () => {
            if (!view) return;
            view.nodes().forEach((g) => g.classList.remove('onpath'));
            for (const x of pathToRoot(id)) { const g = view.node('eg-' + x); if (g) g.classList.add('onpath'); }
          }),
          btn('Open raw .dot', () => post({ type: 'openEGraphDot', path: eg.dotPath })),
        ),
        nav(preds.get(id) || [], 'Predecessors'),
        nav(succs.get(id) || [], 'Successors'),
        el('h4', {}, `Program points (${n.points.length})`),
        el('ul', { class: 'plain mono' }, n.points.map((p) =>
          el('li', {},
            el('b', {}, p.kind), p.stmt_point_kind ? ' ' + p.stmt_point_kind : '', p.stmt_kind ? ' ' + p.stmt_kind : '',
            p.kind === 'Edge' ? ` B${p.src_id} → B${p.dst_id}` : '', p.kind === 'BlockEntrance' ? ` B${p.block_id}` : '',
            p.pretty ? el('div', { class: 'note' }, String(p.pretty)) : null,
            p.location ? el('div', {}, link(`${shortLoc(p.location.file)}:${p.location.line}:${p.location.column}`, () => reveal(p.location))) : null,
            p.tag ? el('div', { class: 'note' }, 'tag: ' + p.tag) : null,
          ))),
        el('h4', {}, 'Program state'),
        n.raw ? el('pre', {}, n.raw) : el('div', { class: 'json-tree' }, jsonTree(n.state, undefined, true)),
      );
      table.querySelectorAll('tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === id));
    };
    function select(id, focus) {
      showNode(id);
      if (focus && view) view.focus(view.node('eg-' + id));
      const n = byId.get(id);
      const loc = n && [...n.points].reverse().find((p) => p.location);
      if (loc && focus) reveal(loc.location);
    }

    const filterInput = el('input', { type: 'text', placeholder: 'Filter nodes: id, state id, statement text, kind…', value: S.egFilter });
    const table = el('table', { class: 'mono' });
    const fillTable = () => {
      const f = S.egFilter.toLowerCase();
      table.innerHTML = '';
      let shown = 0;
      for (const n of eg.nodes) {
        const text = label(n) + ' ' + n.points.map((p) => `${p.kind} ${p.stmt_point_kind || ''} ${p.stmt_kind || ''} ${p.pretty || ''}`).join(' ');
        if (f && !text.toLowerCase().includes(f)) continue;
        if (++shown > 500) {
          table.append(el('tr', {}, el('td', { class: 'note' }, 'More than 500 matches; refine the filter.')));
          break;
        }
        const last = n.points[n.points.length - 1] || {};
        table.append(el('tr', { 'data-id': n.id, class: S.selected.egraph === n.id ? 'sel' : '', onclick: () => select(n.id, true) },
          el('td', {}, label(n), n.hasReport ? ' ⚠' : '', n.isSink ? ' ⊥' : ''),
          el('td', {}, `${last.kind || ''} ${last.stmt_point_kind || ''} ${last.pretty ? String(last.pretty).slice(0, 60) : ''}`),
        ));
      }
    };
    filterInput.addEventListener('input', () => { S.egFilter = filterInput.value; fillTable(); });
    fillTable();
    const listBox = el('div', {}, el('div', { class: 'toolbar', style: 'padding:4px 8px;margin:0;border-top:1px solid var(--border)' }, filterInput), el('div', { class: 'eg-list' }, table));

    let graphArea;
    if (eg.tooLarge) {
      graphArea = el('div', { class: 'pane' },
        el('p', { class: 'warn' }, `The exploded graph has ${eg.nodeCount} nodes, more than csaInspector.maxExplodedGraphNodes. Use the node list below, enable csaInspector.trimExplodedGraph, or lower max-nodes in Options.`),
        btn('Open raw .dot', () => post({ type: 'openEGraphDot', path: eg.dotPath })));
    } else {
      view = graphView(eg.dot, {
        onClick: (id) => select(id.replace(/^eg-/, ''), false),
        onDblClick: (id) => select(id.replace(/^eg-/, ''), true),
        onReady: () => { if (S.selected.egraph) showNode(S.selected.egraph); },
      });
      graphArea = view.wrap;
    }
    showNode(S.selected.egraph);
    return el('div', { class: 'split' }, el('div', { class: 'col' }, graphArea, listBox), side);
  }

  // ---------- Diagnostics ----------
  function tabDiagnostics(m) {
    const list = m.diagnostics;
    return el('div', { class: 'pane' },
      el('p', { class: 'note' }, 'Warnings from the path-sensitive run (including debug.ExprInspection: clang_analyzer_eval / clang_analyzer_dump / …). They also appear in the Problems view.'),
      list.length
        ? el('table', {}, el('tr', {}, el('th', {}, 'Location'), el('th', {}, 'Message'), el('th', {}, 'Checker')),
            list.map((d) => el('tr', {},
              el('td', { class: 'mono' }, link(`${d.file}:${d.line}:${d.column}`, () => reveal(d))),
              el('td', { class: 'mono' }, d.severity === 'note' ? el('span', { class: 'note' }, 'note: ' + d.message) : d.message),
              el('td', { class: 'mono note' }, d.checker || ''))))
        : el('p', {}, 'No diagnostics.'),
    );
  }

  // ---------- Options ----------
  function tabOptions(m) {
    const o = m.options;
    if (!S.optDraft || S.optDraft.scope !== S.optScope || S.optDraft.key !== o.fileKey) {
      const src = S.optScope === 'defaults' ? o.defaults : o.file;
      S.optDraft = {
        scope: S.optScope,
        key: o.fileKey,
        analyzerConfig: Object.assign({}, src.analyzerConfig || {}),
        extraArgs: (src.extraArgs || []).join('\n'),
        cc1Args: (src.cc1Args || []).join('\n'),
        checkers: (src.checkers || []).join('\n'),
      };
    }
    const d = S.optDraft;
    const inherited = S.optScope === 'file' ? (o.defaults.analyzerConfig || {}) : {};
    const byName = new Map(o.available.map((a) => [a.name, a]));
    const input = (a) => {
      const val = d.analyzerConfig[a.name] ?? '';
      const ph = inherited[a.name] !== undefined ? `project: ${inherited[a.name]}` : a.defaultValue !== undefined ? `default: ${a.defaultValue}` : '';
      if (a.type === 'bool') {
        const sel = el('select', { onchange: (e) => { d.analyzerConfig[a.name] = e.target.value; } },
          el('option', { value: '' }, ph ? `(${ph})` : '(default)'),
          el('option', { value: 'true', selected: val === 'true' || undefined }, 'true'),
          el('option', { value: 'false', selected: val === 'false' || undefined }, 'false'));
        return sel;
      }
      return el('input', { type: 'text', value: val, placeholder: ph, oninput: (e) => { d.analyzerConfig[a.name] = e.target.value; } });
    };
    const row = (a) => el('tr', { class: 'opt-row' + (d.analyzerConfig[a.name] ? ' set' : '') },
      el('td', { class: 'mono' }, a.name, el('div', { class: 'opt-desc' }, `(${a.type}) ${a.description}`)),
      el('td', { style: 'width:40%' }, input(a)));

    const featured = o.featured.map((n) => byName.get(n)).filter(Boolean);
    const allBox = el('tbody');
    const fillAll = () => {
      allBox.innerHTML = '';
      const f = S.optFilter.toLowerCase();
      for (const a of o.available) {
        if (o.featured.includes(a.name)) continue;
        if (f && !(a.name + ' ' + a.description).toLowerCase().includes(f)) continue;
        allBox.append(row(a));
      }
    };
    fillAll();
    const filter = el('input', { type: 'text', placeholder: 'Filter all analyzer-config options…', value: S.optFilter, oninput: (e) => { S.optFilter = e.target.value; fillAll(); } });
    const lines = (s) => s.split(/\n/).map((x) => x.trim()).filter(Boolean);
    const save = (rerun) => post({
      type: 'saveOptions', scope: S.optScope, rerun,
      set: { analyzerConfig: d.analyzerConfig, extraArgs: lines(d.extraArgs), cc1Args: lines(d.cc1Args), checkers: lines(d.checkers) },
    });
    const eff = o.effective;
    const effFlags = Object.entries(eff.analyzerConfig).filter(([, v]) => String(v).trim()).map(([k, v]) => `-analyzer-config ${k}=${v}`);

    return el('div', { class: 'pane' },
      el('div', { class: 'toolbar' },
        el('b', {}, 'Scope:'),
        el('select', { onchange: (e) => { S.optScope = e.target.value; S.optDraft = null; render(); } },
          el('option', { value: 'file', selected: S.optScope === 'file' || undefined }, `This file (${o.fileKey || m.fileName})`),
          el('option', { value: 'defaults', selected: S.optScope === 'defaults' || undefined }, 'Project defaults')),
        btn('Save & re-run', () => save(true), 'primary'),
        btn('Save', () => save(false)),
        btn('Edit JSON', () => post({ type: 'openOptionsJson' })),
      ),
      o.workspaceRoot ? null : el('p', { class: 'warn' }, 'Open a folder to save options (they are stored in .vscode/csa-inspector.json).'),
      el('p', { class: 'note' },
        'compile_commands.json: ', o.compileCommands ? el('code', {}, o.compileCommands) : el('span', { class: 'warn' }, 'not found'),
        ' — this file ', o.fromCompileDb ? 'uses its compile command.' : el('span', { class: 'warn' }, 'is not in it; analyzed with no extra flags.')),
      el('h3', {}, 'Effective analyzer flags for this file'),
      el('pre', {}, [...effFlags, ...eff.cc1Args.map((x) => '-Xclang ' + x), ...eff.extraArgs].join('\n') || '(none: clang defaults)'),
      el('h3', {}, 'Common options (inlining, budget, CTU)'),
      el('table', {}, featured.map(row)),
      el('div', { class: 'toolbar', style: 'margin-top:8px' },
        btn('Build CTU index from compile_commands.json', () => post({ type: 'buildCtu' })),
        el('span', { class: 'note' }, 'Dumps an AST per TU and runs clang-extdef-mapping, then turns on naive CTU with ctu-dir in the project defaults.')),
      el('h3', {}, 'Checkers for the path-sensitive run'),
      el('p', { class: 'note' }, `One per line. Empty = csaInspector.pathSensitiveCheckers (${o.pathCheckers.join(', ')}).`),
      el('textarea', { oninput: (e) => { d.checkers = e.target.value; } }, d.checkers),
      el('h3', {}, 'Extra driver flags'),
      el('p', { class: 'note' }, 'One per line, e.g. -DDEBUG or -std=c++20. Added after the compile_commands.json flags.'),
      el('textarea', { oninput: (e) => { d.extraArgs = e.target.value; } }, d.extraArgs),
      el('h3', {}, 'Extra -cc1 flags'),
      el('p', { class: 'note' }, 'One per line, each passed through -Xclang, e.g. -analyzer-max-loop then 8 on the next line, or -analyzer-inline-max-stack-depth=3.'),
      el('textarea', { oninput: (e) => { d.cc1Args = e.target.value; } }, d.cc1Args),
      el('h3', {}, `All analyzer-config options (${o.available.length}, from this clang)`),
      filter,
      el('table', {}, allBox),
    );
  }

  // ---------- Raw ----------
  function tabRaw(m) {
    return el('div', { class: 'pane' },
      m.raw.map((r) => el('details', {},
        el('summary', {}, el('b', {}, r.name), ` (exit ${r.exitCode})`),
        el('pre', { class: 'note' }, r.command),
        el('pre', {}, r.output || '(no output)'))));
  }

  // ---------- messages ----------
  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (msg.type === 'loading') {
      app.querySelectorAll('.loading-banner').forEach((x) => x.remove());
      app.prepend(el('div', { class: 'loading-banner note', style: 'padding:4px 8px' }, msg.text));
    } else if (msg.type === 'model') {
      const prev = S.model;
      const sameFn = prev && prev.file === msg.model.file && prev.functionName === msg.model.functionName;
      if (!sameFn) {
        S.selected = {};
        S.optDraft = null;
      }
      S.model = msg.model;
      if (msg.model.initialTab) S.tab = msg.model.initialTab;
      render();
    } else if (msg.type === 'options') {
      if (S.model) {
        S.model.options = msg.options;
        S.optDraft = null;
        if (S.tab === 'options') render();
      }
    } else if (msg.type === 'tab') {
      S.tab = msg.tab;
      render();
    }
  });
  render();
  post({ type: 'ready' });
})();
