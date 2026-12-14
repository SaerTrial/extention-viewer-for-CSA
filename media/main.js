// CSA Inspector webview. Renders dot with Graphviz (wasm, loaded in panel.ts)
// and makes every graph interactive: pan/zoom, click to inspect, double-click
// to drill down, links back to source.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  // The extension's build stamps, from the page's HTML: as this window loaded the
  // extension, and as its files were when the panel opened. Missing: the code
  // running is older than this page.
  const HOST = window.__csaHost;
  const STALE_HOST = !HOST || HOST.started !== HOST.disk;

  const S = {
    model: null,
    tab: 'callgraph',
    cfgLiveness: true,
    lvOpen: {}, // Liveness tab: blocks showing per-statement facts
    treeIdx: 0,
    depsControl: true, // Data dependencies: draw control dependencies, and follow them in a slice
    depsFilter: '',
    selected: {}, // per-tab selection
    opening: null, // call graph: the function a click is opening { name, tab? }
    egFilter: '',
    optScope: 'file',
    optFilter: '',
    optDraft: null,
    focusActor: '', // checker highlighted in the exploded graph
    egOnlyFocus: false,
    egList: 'nodes', // the list under the graph: 'nodes' or 'calls'
    egCallFilter: 'all', // calls list: all, inlined, opaque (not inlined), ctu
    egPathFor: null, // node whose path from the root stays highlighted
    egWalk: null, // the Z3 crosscheck being walked: { report, at } (node ids)
    z3: { results: {}, running: {} }, // "Check with Z3" per report node
    z3Refresh: null, // set by the exploded graph tab: redraws the walk when a result arrives
    // Exploded graph, "Constraint solver": the range solver and Z3 as the solver compared on the function on screen.
    // open: the comparison is on (its panel when no node is selected, its marks in the graph); sel: the place chosen.
    solver: { open: false, running: null, result: null, error: null, sel: -1, toFocus: false },
    solverRefresh: null, // set by the exploded graph tab: redraws the panel and the marks
    egFocusPending: false,
    egCycle: {},
    report: { idx: 0, step: -1 }, // selected report and path step
    msgOpen: new Set(), // long checker messages shown whole (foldedMsg), by place and text
    actorSel: null,
    debugSel: null,
    debugResults: {},
    debugRunning: null,
    traceFilter: '',
    configDump: null,
    busy: null, // a run in progress: { text, step, since, percent?, optimistic? }
    checkerDraft: null,
    checkerSearch: '',
    checkerOpen: false, // the list of checkers under the field
    checkerFold: {}, // its packages: open or folded
    checkerScroll: 0,
    // Panel sizes in px per tab ("egraph:side", "egraph:list"; 0 = hidden) and
    // "<tab>:graphOnly". Saved by the extension, so they survive reloads.
    layout: {},
    layoutLoaded: false,
    // Options tab, "Compare values": option, chosen values, progress and result.
    // scope: 'function' | 'tu' | 'project'; sresult, srun: the last whole-TU or project comparison and the one running.
    cmp: { option: '', values: null, text: null, running: false, done: 0, total: 0, result: null, error: null, scope: 'function', srun: null, sresult: null, serror: null },
    // Set by the graph tab on screen: redraws its note badges and side panel when the notes change.
    notesRefresh: null,
    // The panel shows the Inspector (the tabs) or the Agent.
    mode: 'inspector',
    // Agent mode: what the extension sent (agentCommands.ts), the step on the right, the question being typed.
    agent: { state: null, sel: null, draft: '', scope: null, search: '', confirmDelete: null },
  };

  const TABS = [
    ['callgraph', 'Call graph'],
    ['cfg', 'CFG'],
    ['liveness', 'Liveness'],
    ['dominators', 'Dominators'],
    ['egraph', 'Exploded graph'],
    ['reports', 'Reports'],
    ['checkers', 'Checkers'],
    ['debug', 'Debug checkers'],
    ['notes', 'Notes'],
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
  /** A legend, one term per line: rows of [term, what it means]; a string starts a group. */
  const legend = (rows) => el('div', { class: 'legend' }, rows.map((r) => (typeof r === 'string' ? el('h4', {}, r) : [r[0], el('span', {}, r[1])])));
  /** A term of a legend: text as the graph writes it; a line as the graph draws it ('solid', 'dotted', 'dashed', 'orange'), named. */
  const lgCode = (...terms) => el('span', { class: 'lg-key' }, terms.map((t) => el('code', {}, t)));
  const lgLine = (cls, word) => el('span', { class: 'lg-key' }, el('i', { class: 'lg-line ' + cls }), el('b', {}, word));
  /** A term of a legend: a fill as the graph paints it ('report', 'sink', 'inlined', 'opaque', 'ctu'), named. */
  const lgBox = (cls, word) => el('span', { class: 'lg-key' }, el('i', { class: 'lg-box ' + cls }), el('b', {}, word));
  const post = (m) => {
    // Opening a function or re-running starts clang: say so at once, before the extension answers.
    if ((m.type === 'drill' || m.type === 'refresh') && !S.busy) {
      S.busy = { text: m.type === 'drill' ? m.name : (S.model && (S.model.functionName || S.model.fileName)) || '', step: 'starting clang', since: Date.now(), optimistic: true };
      paintBusy();
      // No run followed (an overload picker was dismissed): take the bar away again.
      setTimeout(() => { if (S.busy && S.busy.optimistic) { S.busy = null; paintBusy(); } }, 4000);
    }
    vscode.postMessage(m);
  };
  const btn = (label, onclick, cls, title) => el('button', { class: cls, onclick, title }, label);
  // An option with its value, as clang takes it: a cc1 flag in the option list ("-analyzer-max-loop") has the value after a space.
  const optSet = (name, value) => (name.startsWith('-') ? `${name} ${value}` : `${name}=${value}`);
  const link = (label, onclick) => el('span', { class: 'link', onclick }, label);
  // A checker message longer than this (optin.performance.Padding lists every field of the struct) is folded.
  const MSG_FOLD_WORDS = 40;
  const MSG_FOLD_CHARS = 300;
  /**
   * A checker message: whole when short, else its first sentence (or its first
   * words) with "more", which shows the rest in place. where: the place it is
   * shown ('table', 'side'...), so each place opens on its own; open stays
   * across re-renders.
   */
  function foldedMsg(text, where) {
    const t = String(text || '');
    const words = t.split(/\s+/).filter(Boolean);
    if (words.length <= MSG_FOLD_WORDS && t.length <= MSG_FOLD_CHARS) return t;
    const first = (t.match(/^.*?[.!?](?=\s|$)/) || [''])[0];
    const head = first && first.split(/\s+/).length <= MSG_FOLD_WORDS / 2 && first.length < t.length ? first : words.slice(0, MSG_FOLD_WORDS / 2).join(' ') + '…';
    const key = where + '\n' + t;
    const span = el('span', { class: 'msg-fold' });
    const paint = () => {
      span.innerHTML = '';
      const open = S.msgOpen.has(key);
      add(span, open ? t : head, ' ', el('span', {
        class: 'link msg-more',
        title: open ? 'Fold the message to its first sentence' : 'Show the whole message (' + words.length + ' words)',
        onclick: (e) => { e.stopPropagation(); if (open) S.msgOpen.delete(key); else S.msgOpen.add(key); paint(); },
        ondblclick: (e) => e.stopPropagation(),
      }, open ? 'less' : 'more'));
    };
    paint();
    return span;
  }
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

  // Layouts of the last graphs shown: coming back to a tab, or drawing a graph
  // again with new facts, does not lay it out again.
  const layouts = new Map();
  function layoutOf(gv, dot) {
    let svg = layouts.get(dot);
    if (svg === undefined) {
      svg = gv.dot(dot);
    } else {
      layouts.delete(dot); // most recent last
    }
    layouts.set(dot, svg);
    let size = 0;
    for (const v of layouts.values()) size += v.length;
    while (layouts.size > 8 || (size > 40e6 && layouts.size > 1)) {
      const oldest = layouts.keys().next().value;
      size -= layouts.get(oldest).length;
      layouts.delete(oldest);
    }
    return svg;
  }

  // ---------- generic interactive graph ----------
  /**
   * Render dot into a pannable/zoomable view.
   * opts.onClick(id, g), opts.onDblClick(id, g): id is the dot `id` attribute of the node.
   */
  function graphView(dot, opts) {
    opts = opts || {};
    const wrap = el('div', { class: 'graph-wrap' },
      el('div', { class: 'loading note' }, el('div', { class: 'busy-track' }, el('div', { class: 'busy-fill' })), 'Laying out the graph…'));
    const view = { wrap, dot, svg: null, scale: 1, x: 10, y: 10 };
    S.liveView = view;
    const apply = () => {
      if (view.svg) view.svg.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.scale})`;
    };
    /** whole=true fits the entire graph; otherwise fit the width and keep text readable. */
    view.fit = (whole) => {
      if (!view.svg) return;
      // Fitted while hidden (the side pane had the whole tab): fit again once it shows.
      view.blind = !wrap.clientWidth ? { whole } : null;
      const w = wrap.clientWidth || 600, h = wrap.clientHeight || 400;
      const sw = view.svg.width.baseVal.value || 1, sh = view.svg.height.baseVal.value || 1;
      view.scale = whole ? Math.min(1.5, Math.min(w / sw, h / sh) * 0.95) : Math.max(0.6, Math.min(1.2, (w / sw) * 0.95));
      view.x = Math.max(10, (w - sw * view.scale) / 2);
      view.y = whole ? Math.max(10, (h - sh * view.scale) / 2) : 10;
      apply();
    };
    /** Fit again when the last fit was blind; force: the wrap changed size, show the whole graph in it. */
    wrap.refit = (force) => { if (force) view.fit(true); else if (view.blind) view.fit(view.blind.whole); };
    view.focus = (g) => {
      if (!g || !view.svg || view.keepPlace === true) return;
      // Graphviz wraps everything in a translated <g>; use screen coords instead.
      const w = wrap.clientWidth, h = wrap.clientHeight;
      const r = g.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
      // The same graph, another function: stay put when its node is in view.
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (view.keepPlace === 'soft' && cx > wr.left && cx < wr.right && cy > wr.top && cy < wr.bottom) return;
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
      // Layout holds the page for as long as it takes: let "Laying out the graph…" show first.
      .then((gv) => (layouts.has(dot) ? gv : new Promise((resolve) => requestAnimationFrame(() => setTimeout(() => resolve(gv), 0)))))
      .then((gv) => {
        const svgText = layoutOf(gv, dot);
        wrap.innerHTML = '';
        const holder = document.createElement('div');
        holder.innerHTML = svgText;
        view.svg = holder.querySelector('svg');
        // Drop Graphviz's tooltips (<title>) visually but keep them for lookups.
        view.svg.removeAttribute('viewBox');
        wrap.append(view.svg);
        const tools = el('div', { class: 'graph-tools' },
          btn('+', () => { view.scale *= 1.25; apply(); }, '', 'Zoom in'),
          btn('−', () => { view.scale /= 1.25; apply(); }, '', 'Zoom out'),
          btn('Fit', () => view.fit(true), '', 'Fit whole graph'),
          btn('1:1', () => { view.scale = 1; apply(); }, '', 'Actual size'),
        );
        if (opts.layoutKey) {
          // Hide the side panel (and the node list) to give the graph the whole tab.
          const key = opts.layoutKey + ':graphOnly';
          const only = btn('⤢', () => {
            S.layout[key] = !S.layout[key];
            const split = wrap.closest('.split');
            if (split) {
              split.classList.toggle('graph-only', !!S.layout[key]);
              if (S.layout[key] && split.classList.contains('side-only')) {
                // One pane at a time: leave "side only" so the graph shows.
                S.layout[opts.layoutKey + ':sideOnly'] = false;
                split.classList.remove('side-only');
                if (split.refreshExpand) split.refreshExpand();
              }
            }
            only.classList.toggle('on', !!S.layout[key]);
            saveLayout();
          }, S.layout[key] ? 'on graph-only-btn' : 'graph-only-btn', 'Graph only: hide the side panel and lists (click again to show them)');
          tools.append(only);
        }
        wrap.append(tools);
        requestAnimationFrame(() => {
          const keep = S.restoreView && S.restoreView.dot === dot ? S.restoreView : null;
          S.restoreView = null;
          if (keep) {
            // The same graph drawn again with new facts: where the user left it, not re-centered.
            view.scale = keep.scale; view.x = keep.x; view.y = keep.y;
            apply();
            view.keepPlace = keep.soft ? 'soft' : true;
          } else {
            // In a side pane that has the whole tab (expandButton()) the graph has room: all of it shows.
            view.fit(!!wrap.closest('.side-only > .side'));
          }
          if (opts.onReady) opts.onReady(view);
          view.keepPlace = false;
        });
        view.svg.addEventListener('click', (ev) => {
          const g = ev.target.closest('g.node');
          if (g && opts.onClick) opts.onClick(g.id, g, view);
        });
        // A click on empty space (not on a node, not the end of a drag) takes the selection away.
        wrap.addEventListener('click', (ev) => {
          if (dragged || ev.target.closest('g.node') || ev.target.closest('.graph-tools')) return;
          if (opts.onBlank) opts.onBlank(view);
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

    // Pan / zoom. The window listeners exist only while a drag is on.
    let drag = null;
    // True from the end of a drag until its click has gone by.
    let dragged = false;
    const onMove = (ev) => {
      if (!drag) return;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      view.x = drag.vx + dx;
      view.y = drag.vy + dy;
      apply();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (drag && drag.moved) {
        dragged = true;
        setTimeout(() => { dragged = false; }, 0);
        // Swallow the click that ends a drag.
        const stop = (e) => { e.stopPropagation(); wrap.removeEventListener('click', stop, true); };
        wrap.addEventListener('click', stop, true);
        setTimeout(() => wrap.removeEventListener('click', stop, true), 0);
      }
      drag = null;
      wrap.classList.remove('dragging');
    };
    wrap.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || ev.target.closest('.graph-tools')) return;
      drag = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false };
      wrap.classList.add('dragging');
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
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

  // ---------- resizable panels ----------
  function saveLayout() {
    post({ type: 'saveLayout', layout: S.layout });
  }
  /**
   * A drag handle in front of `target`: the pane right of it (dir 'x') or below
   * it (dir 'y'). Dragging sets the pane's size, double-click hides or shows it.
   * Sizes are kept in S.layout[key] (px; 0 = hidden).
   */
  function splitter(dir, key, target, fallback) {
    const h = el('div', { class: 'splitter ' + dir, title: 'Drag to resize, double-click to hide or show' });
    const prop = dir === 'x' ? 'width' : 'height';
    const apply = () => {
      const v = S.layout[key];
      target.classList.toggle('collapsed', v === 0);
      h.classList.toggle('collapsed', v === 0);
      if (typeof v === 'number' && v > 0) {
        target.style[prop] = v + 'px';
        target.style[dir === 'x' ? 'maxWidth' : 'maxHeight'] = 'none';
      }
    };
    h.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const start = dir === 'x' ? e.clientX : e.clientY;
      const base = target.getBoundingClientRect()[prop];
      if (base >= 40) S.layout[key + ':last'] = Math.round(base);
      const box = h.parentElement.getBoundingClientRect()[prop];
      document.body.classList.add('resizing', 'resizing-' + dir);
      h.classList.add('active');
      let moved = false;
      const move = (ev) => {
        const d = (dir === 'x' ? ev.clientX : ev.clientY) - start;
        if (!moved && Math.abs(d) < 3) return;
        moved = true;
        const v = Math.max(0, Math.min(box - 120, Math.round(base - d)));
        S.layout[key] = v < 40 ? 0 : v;
        apply();
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        document.body.classList.remove('resizing', 'resizing-' + dir);
        h.classList.remove('active');
        if (moved) saveLayout();
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    h.addEventListener('dblclick', () => {
      if (S.layout[key] === 0) {
        S.layout[key] = S.layout[key + ':last'] || fallback;
      } else {
        const cur = target.getBoundingClientRect()[prop];
        if (cur >= 40) S.layout[key + ':last'] = Math.round(cur);
        S.layout[key] = 0;
      }
      apply();
      saveLayout();
    });
    apply();
    return h;
  }
  /** Content and a side panel with a drag handle between them; graph tabs can hide the side panel. */
  const ICON_EXPAND = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_COLLAPSE = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M13.5 6.5h-4v-4M9.5 6.5 14 2M2.5 9.5h4v4M6.5 9.5 2 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  /**
   * The button at the top right of `box`'s side pane (its child .side) that gives the pane
   * the whole of `box`, and brings the other columns back on a second click. Its state is
   * kept in S.layout[key], so it stays across re-renders and reloads. onToggle(on) runs on
   * each click, before the graphs are fitted again.
   */
  function expandButton(box, key, onToggle) {
    const b = el('button', { class: 'side-expand' });
    box.classList.add('has-expand');
    if (S.layout[key]) box.classList.add('side-only');
    const show = () => {
      const on = box.classList.contains('side-only');
      b.innerHTML = on ? ICON_COLLAPSE : ICON_EXPAND;
      b.title = on ? 'Restore the left pane' : 'Expand this pane to the full width';
      b.setAttribute('aria-label', b.title);
      b.classList.toggle('on', on);
    };
    b.addEventListener('click', () => {
      const on = !box.classList.contains('side-only');
      S.layout[key] = on;
      box.classList.toggle('side-only', on);
      if (onToggle) onToggle(on);
      show();
      // A graph in the side pane has a new width; one on the left may have been laid out while hidden.
      box.querySelectorAll('.graph-wrap').forEach((w) => w.refit && w.refit(!!w.closest('.side')));
      saveLayout();
    });
    box.refreshExpand = show;
    show();
    return b;
  }
  /**
   * Content and a side panel with a drag handle between them; graph tabs can hide the side
   * panel, and the side panel can take the whole tab (expandButton(), "<tab>:sideOnly").
   */
  function splitView(tab, left, side, isGraph) {
    const graphKey = tab + ':graphOnly';
    const split = el('div', { class: 'split' + (isGraph && S.layout[graphKey] && !S.layout[tab + ':sideOnly'] ? ' graph-only' : '') },
      left, splitter('x', tab + ':side', side, 340), side);
    split.append(expandButton(split, tab + ':sideOnly', (on) => {
      if (on && split.classList.contains('graph-only')) {
        // One pane at a time: "graph only" and "side only" exclude each other.
        S.layout[graphKey] = false;
        split.classList.remove('graph-only');
        const g = split.querySelector('.graph-only-btn');
        if (g) g.classList.remove('on');
      }
    }));
    return split;
  }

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
  // ---------- progress of a run ----------
  // One bar above everything while clang runs for the panel: what is running,
  // for how long, and Cancel. Its texts change in place, so the animation keeps going.
  const busySeconds = (b) => { const t = Math.floor((Date.now() - b.since) / 1000); return t >= 1 ? `${t} s` : ''; };
  function busyBar() {
    const b = S.busy;
    if (!b) return null;
    const fixed = typeof b.percent === 'number';
    return el('div', { class: 'busy' },
      el('div', { class: 'busy-track' + (fixed ? ' fixed' : '') }, el('div', { class: 'busy-fill', style: fixed ? `width:${b.percent}%` : undefined })),
      el('div', { class: 'busy-text' },
        el('b', { class: 'busy-what' }, b.text), el('span', { class: 'busy-step' }, b.step + (fixed ? ` ${b.percent}%` : '')),
        el('span', { class: 'busy-time note' }, busySeconds(b)),
        btn('Cancel', () => post({ type: 'cancel' }), 'busy-cancel', 'Stop clang. What is already shown stays.')));
  }
  function paintBusy() {
    const old = app.querySelector(':scope > .busy');
    const b = S.busy;
    if (!b) { if (old) old.remove(); return; }
    // Below everything: nothing above moves when a run starts or ends.
    if (!old) { app.append(busyBar()); return; }
    const fixed = typeof b.percent === 'number';
    old.querySelector('.busy-what').textContent = b.text;
    old.querySelector('.busy-step').textContent = b.step + (fixed ? ` ${b.percent}%` : '');
    old.querySelector('.busy-time').textContent = busySeconds(b);
    old.querySelector('.busy-track').classList.toggle('fixed', fixed);
    old.querySelector('.busy-fill').style.width = fixed ? b.percent + '%' : '';
  }
  setInterval(() => {
    if (!S.busy) return;
    const t = app.querySelector(':scope > .busy .busy-time');
    if (t) t.textContent = busySeconds(S.busy);
    // The tabs that wait for the exploded graph count the seconds too.
    const since = app.querySelector('.pending-since');
    if (since && S.model && S.model.pending) since.textContent = busySeconds(S.model.pending);
  }, 1000);

  /** The exploded graph, the reports and the checker timelines come from the path-sensitive run. */
  const NEEDS_PATHS = ['egraph', 'reports', 'checkers'];
  function pendingPane(m) {
    const p = m.pending;
    if (!m.functionName) {
      return el('div', { class: 'pane' }, p.cancelled
        ? [el('p', {}, 'The analysis of the TU was cancelled, so there are no reports. The call graph is complete.'), el('div', { class: 'toolbar' }, rerunButton())]
        : [el('p', {}, 'clang is analyzing every function of the TU with the checkers ', el('span', { class: 'pending-since note' }, busySeconds(p)), '. The reports show here when it is done; the call graph is ready.'),
          el('p', { class: 'note' }, 'Checkers: ', el('span', { class: 'mono' }, (m.pathCheckers || []).join(', ')), '. A large TU can take minutes. Change the checkers in the Checkers tab.'),
          el('div', { class: 'toolbar' }, btn('Cancel', () => post({ type: 'cancel' }), '', 'Stop clang. The call graph stays.'))]);
    }
    return el('div', { class: 'pane' }, p.cancelled
      ? [el('p', {}, 'The exploded-graph run was cancelled, so this tab is empty. The CFG, Liveness and Dominators tabs are complete.'),
        el('div', { class: 'toolbar' }, rerunButton())]
      : [el('p', {}, 'clang is still exploring paths ', el('span', { class: 'pending-since note' }, busySeconds(p)), '. This tab fills in when it is done. The CFG, Liveness and Dominators tabs are ready.',
          m.egraphOff ? ' The exploded graph is not generated (off by default), so this is the analysis with the checkers only.' : ''),
        el('div', { class: 'toolbar' }, btn('Cancel', () => post({ type: 'cancel' }), '', 'Stop clang. The tabs that are ready stay.'))]);
  }

  function tabsNav(m) {
    // The reports are what a user looks for first; the exploded graph's node count says little (and is often cut by the budget).
    const counts = {
      reports: (m.reports || []).length,
      callgraph: m.functions.length,
      checkers: m.egraph ? m.egraph.actors.length : 0,
      debug: m.catalog ? m.catalog.debug.filter((d) => d.inThisClang).length : 0,
      notes: (m.notes || []).length,
    };
    return el('nav', { class: 'tabs' },
      TABS.map(([id, label]) =>
        el('button', { class: S.tab === id ? 'active' : '', onclick: () => { S.tab = id; render(); } },
          label, m.pending && !m.pending.cancelled && (m.functionName ? NEEDS_PATHS.includes(id) : id === 'reports') ? el('span', { class: 'count running', title: m.functionName ? 'clang is still exploring paths' : 'clang is analyzing every function of the TU' }, '…')
            : counts[id] ? el('span', { class: 'count' }, `(${counts[id]})`) : null,
          id === 'egraph' && m.functionName && m.egraphOff ? el('span', { class: 'count', title: 'Exploded graph generation is off (csaInspector.generateExplodedGraph): the tab generates one on request' }, '(off)') : null,
          id === 'options' ? el('span', { id: 'tab-options-dot', class: 'dot', title: 'Unsaved changes', style: optionsDirty() ? '' : 'display:none' }, '●') : null),
      ),
    );
  }

  function render() {
    const m = S.model;
    if (S.mode === 'agent') {
      renderAgent();
      return;
    }
    // The Options tab is redrawn on every save and compare step: keep its place.
    const optionsPane = S.tab === 'options' ? app.querySelector('.pane.options') : null;
    const optionsTop = optionsPane ? optionsPane.scrollTop : 0;
    app.innerHTML = '';
    S.notesRefresh = null;
    if (!m) {
      add(app, el('header', { class: 'with-mode' }, el('div', { class: 'title' }, 'CSA Inspector'), modeToggle()), busyBar(),
        S.busy ? null : el('div', { class: 'empty' },
          el('p', {}, 'Start from the reports: analyze the file in the editor (every function, with its checkers), or every TU of compile_commands.json.'),
          el('div', { class: 'toolbar' },
            btn('Analyze this file (TU)', () => post({ type: 'analyzeFile' }), 'primary', 'CSA Inspector: Analyze This File (whole TU: reports)'),
            btn('Analyze project', () => post({ type: 'analyzeProject' }), '', 'CSA Inspector: Analyze Project: every TU, into the CSA Reports view of the Explorer')),
          el('p', { class: 'note' }, 'Or run "CSA Inspector: Inspect Function at Cursor" for one function, or ask the ', link('Agent', () => setMode('agent')), ' about your code.')));
      return;
    }
    const header = el('header', { class: 'with-mode' },
      el('div', { class: 'title', title: m.file }, m.fileName, m.functionName ? [' :: ', el('span', { class: 'fn', title: 'Go to source', onclick: () => post({ type: 'gotoFunction', name: m.functionName }) }, m.functionName)] : ' (translation unit)',
        m.functionIn ? el('span', { class: 'note', title: `Defined in ${m.functionIn}, analyzed as part of ${m.fileName} (-analyzer-opt-analyze-headers)` }, ' in ', link(shortLoc(m.functionIn), () => reveal({ file: m.functionIn, line: 1, column: 1 }))) : null),
      modeToggle(),
    );
    const st = (m.stats || []).find((x) => m.functionName && (x.function === m.functionName || x.function === m.functionName.replace(/\(.*$/, ''))) || (m.stats || [])[0];
    if (st && m.functionName) {
      const why = [
        !st.emptyWorkList ? 'node budget ran out (max-nodes)' : null,
        st.exhausted ? `block visit limit hit at ${st.sinkPoints.length} point${st.sinkPoints.length === 1 ? '' : 's'} (-analyzer-max-loop)` : null,
      ].filter(Boolean);
      const missed = unreachedBlocks(m);
      header.append(el('span', {
        class: 'badge clickable ' + (st.budgetHit ? 'bad' : 'good'),
        title: 'debug.Stats: ' + (st.budgetHit ? 'the analyzer stopped exploring some paths: ' + why.join('; ') + '. Unreachable counts then include blocks it never got to. Details in the Reports tab.' : 'every path was explored within budget.') +
          (missed.length ? ' Click for the blocks no path entered, in the CFG.' : ''),
        onclick: () => { S.tab = 'cfg'; if (missed.length) S.selected.cfg = missed[0]; render(); },
      }, `${st.totalBlocks} blocks · ${st.unreachableBlocks} not reached · ${st.budgetHit ? why.join(', ') : 'within budget'}`));
    }
    if (m.pending && m.functionName) {
      const what = m.egraphOff ? 'reports' : 'exploded graph';
      header.append(el('span', { class: 'badge ' + (m.pending.cancelled ? 'warn' : 'running'), title: (m.egraphOff ? 'The reports' : 'The exploded graph, the reports') + ' and debug.Stats come from the path-sensitive run' },
        m.pending.cancelled ? what + ': cancelled' : what + ': running…'));
    } else if (m.pending) {
      // A TU: clang analyzes every function with the checkers, for the reports.
      header.append(el('span', { class: 'badge ' + (m.pending.cancelled ? 'warn' : 'running'), title: 'clang analyzes every function of the TU with the checkers of the Checkers tab' },
        m.pending.cancelled ? 'TU analysis: cancelled' : 'analyzing the TU…'));
    }
    if (!m.functionName && !m.pending && m.tuFailure) {
      header.append(el('span', { class: 'badge clickable bad', title: 'The run of every function of this TU gave no reports: ' + m.tuFailure + '. Click for details.', onclick: () => { S.tab = 'reports'; render(); } },
        'TU analysis failed'));
    } else if (!m.functionName && !m.pending) {
      const n = (m.reports || []).length;
      header.append(el('span', { class: 'badge clickable ' + (n ? 'warn' : 'good'), title: 'Reports of every function of this TU, with the checkers of the Checkers tab. Click for the list.', onclick: () => { S.tab = 'reports'; render(); } },
        `${n} report${n === 1 ? '' : 's'} in ${m.functions.length} function${m.functions.length === 1 ? '' : 's'}`));
    }
    const dropped = droppedReports(m);
    if (dropped.length) {
      header.append(el('span', {
        class: 'badge warn clickable',
        title: 'The analyzer found ' + (dropped.length === 1 ? 'a bug' : 'bugs') + ' on a path, then printed no warning. ' + dropped[0][0].text + ' Click for the node.',
        onclick: () => gotoReportNode(m, dropped[0][0].node),
      }, `${dropped.length} report${dropped.length === 1 ? '' : 's'} not emitted`));
    }
    const tc = m.toolchain;
    if (tc && tc.problems.length) {
      const errors = tc.problems.filter((p) => p.level === 'error').length;
      header.append(el('span', {
        class: 'badge clickable ' + (errors ? 'bad' : 'warn'),
        title: tc.problems.map((p) => '• ' + p.text).join('\n') + '\n\nClick for the toolchain check in the Options tab.',
        onclick: () => { S.tab = 'options'; render(); },
      }, 'clang: ' + toolchainCount(tc)));
    }
    add(header,
      analyzeMenu([
        ['Pick function…', () => post({ type: 'pickFunction' }), 'Inspect one function of this file: call graph, CFG, liveness, exploded graph'],
        m.functionName ? ['Analyze TU', () => post({ type: 'openTu' }), 'Analyze every function of ' + m.fileName + ' with the checkers, and list the reports'] : null,
        [['Analyze project', m.projectScan ? el('span', { class: 'menu-note' }, scanShared(m.projectScan) + (m.projectScan.ownLists.length ? ` · ${m.projectScan.ownLists.length} with their own list` : '')) : null], () => post({ type: 'analyzeProject' }), 'Analyze every TU of compile_commands.json with each file\'s checkers' +
          (m.projectScan ? `: ${scanShared(m.projectScan)}${m.projectScan.ownLists.length ? `, ${m.projectScan.ownLists.length} file(s) with their own list` : ''}` : '') +
          '. The list is in the Checkers tab. The reports go to the CSA Reports view of the Explorer'],
        '-',
        ['Open TU…', () => post({ type: 'openFromCompileDb' }), 'Pick a translation unit from compile_commands.json: its reports first'],
      ]),
      rerunButton(),
    );
    const nav = tabsNav(m);
    const main = el('main', {});
    // A TU has its reports and its checkers; the views of one function need the function.
    const needsFn = ['cfg', 'liveness', 'dominators', 'egraph'];
    if (!m.functionName && needsFn.includes(S.tab)) {
      main.append(el('div', { class: 'pane' },
        el('p', { class: 'note' }, 'No function selected. Double-click a function in the call graph, or pick one:'),
        functionList(m),
      ));
    } else if (m.pending && NEEDS_PATHS.includes(S.tab) && (m.functionName || S.tab === 'reports')) {
      main.append(pendingPane(m));
    } else {
      const fn = { callgraph: tabCallGraph, cfg: tabCfg, liveness: tabLiveness, dominators: tabDominators, egraph: tabEGraph, reports: tabReports, checkers: tabCheckers, debug: tabDebug, notes: tabNotes, options: tabOptions, raw: tabRaw }[S.tab] || tabCallGraph;
      main.append(fn(m));
    }
    const alerts = (m.alerts || []).map((a) => el('div', { class: 'alert ' + a.level },
      el('span', {}, a.text),
      a.line ? [' ', link('Go to the error', () => reveal(a)), ' ·'] : null,
      a.action === 'buildCtu' ? [' ', link(a.actionLabel || 'Build CTU index', () => post({ type: 'buildCtu' })), ' ·'] : null,
      a.action === 'options' ? [' ', link(a.actionLabel || (a.filter ? `Open ${a.filter}` : 'Open Options'), () => openOptions(m, a.filter)), ' ·'] : null,
      a.action === 'timeLimit' ? [' ', link('Change the time limit', () => openOptions(m, 'timeoutSeconds')), ' ·'] : null,
      a.action === 'fixCheckers' ? [' ', link(a.actionLabel || 'Remove from the checker list', () => post({ type: 'fixCheckers', remove: a.checkerFix.remove, add: a.checkerFix.add })), ' ·'] : null,
      ' ', link('Raw output', () => { S.tab = 'raw'; render(); })));
    // The page is newer than the extension code this window runs: clicks that code doesn't know are dropped.
    const stale = STALE_HOST ? el('div', { class: 'alert warning' },
      el('span', {}, 'CSA Inspector was updated while this window was open, and the window still runs the old version: parts of this panel do not respond. '),
      link('Reload window', () => post({ type: 'reloadWindow' })), ' (or run "Developer: Reload Window")') : null;
    add(app, stale, header, ...alerts, changesView(m), nav, main, busyBar());
    if (optionsTop) {
      const pane = app.querySelector('.pane.options');
      if (pane) pane.scrollTop = optionsTop;
    }
  }

  // A path as read from the workspace folder (zlib/new_compile_commands.json), or as is when it is elsewhere.
  function inRoot(root, p) {
    const r = root ? root.replace(/[\\/]+$/, '') : '';
    return r && p.length > r.length + 1 && p.startsWith(r) && /[\\/]/.test(p[r.length]) ? p.slice(r.length + 1) : p;
  }

  // After a re-run of the same function: which options changed and what that did.
  function changesView(m) {
    const c = m.changes;
    if (!c || S.changesDismissed === c) return null;
    const val = (v) => (v === undefined ? 'default' : v);
    const opts = c.options.map((o) => el('code', {}, optSet(o.name, val(o.after)), el('span', { class: 'note' }, ` (was ${val(o.before)})`)));
    return el('div', { class: 'alert info changes' },
      el('button', { class: 'close', title: 'Dismiss', onclick: () => { S.changesDismissed = c; render(); } }, '×'),
      el('div', {}, el('b', {}, `Re-ran ${c.functionName}`), ' ',
        c.using ? ['with ', el('code', {}, c.using), opts.length ? ', ' : '.'] : null,
        opts.length ? [c.using ? '' : 'with ', opts.map((x, i) => [i ? ', ' : '', x]), '.'] : c.using ? null : 'with the same options.'),
      // A run that stopped early has no result: nothing to set against the last run.
      c.stopped
        ? el('div', {}, el('b', {}, 'No result to compare: '), 'this run stopped before the end (the reason is above), and clang writes its reports only at the end.')
        : c.results.length
        ? el('div', {}, el('b', {}, 'Changed: '), c.results.join(' · '), '.')
        : el('div', {}, el('b', {}, 'Same result: '), c.summary, '.', c.hint ? [' ', el('span', { class: 'hint' }, c.hint)] : null));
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
          el('p', { class: 'note' }, 'Click a function to open it: the tabs show its views. Double-click goes to its CFG. Dashed nodes have no body in this TU: double-click one to open it in the file of the project that has it.'),
          el('h4', {}, 'Functions with a body in this TU'),
          functionList(m),
        );
        return;
      }
      const callers = [...new Set(m.callGraph.edges.filter((e) => e.callee === name).map((e) => e.caller))];
      const callees = [...new Set(m.callGraph.edges.filter((e) => e.caller === name).map((e) => e.callee))];
      const bodies = m.functions.filter((f) => f.replace(/\(.*$/, '') === name);
      const isRoot = name === '< root >';
      add(side, 
        // The name goes to the source.
        el('h3', { class: 'mono' }, isRoot ? name : el('span', { class: 'link', title: 'Go to source', onclick: () => post({ type: 'gotoFunction', name }) }, name)),
        bodies.length || isRoot ? null : el('p', { class: 'note' }, 'No body in this translation unit (declared only). Double-click it to open it in the file of the project that has it (the project call graph index).'),
        notesSection('callgraph', name),
        bodies.length > 1 ? [el('h4', {}, 'Overloads'), el('ul', { class: 'plain mono' }, bodies.map((b) => el('li', {}, link(b, () => post({ type: 'drill', name: b, functions: m.functions, tab: 'cfg' })))))] : null,
        el('h4', {}, `Callers (${callers.length})`),
        el('ul', { class: 'plain mono' }, callers.map((c) => el('li', {}, link(c, () => pick(c))))),
        el('h4', {}, `Callees (${callees.length})`),
        el('ul', { class: 'plain mono' }, callees.map((c) => el('li', {}, link(c, () => pick(c))))),
      );
    };
    // Library internals (what std::vector's constructor calls, …) are left out unless asked for.
    const all = !!(S.cgAll && m.callGraph.dotAll);
    const view = graphView(all ? m.callGraph.dotAll : m.callGraph.dot, {
      layoutKey: 'callgraph',
      onClick: (id) => {
        const name = id.replace(/^cg-/, '');
        select(name);
        open(name);
      },
      onDblClick: (id) => {
        const name = id.replace(/^cg-/, '');
        const body = onlyBody(name);
        if (body && body === m.functionName) {
          S.tab = 'cfg';
          render();
        } else if (body && S.opening && S.opening.name === body) {
          // Its first click is opening it: show the CFG when it arrives.
          S.opening.tab = 'cfg';
        } else if (name !== '< root >') {
          post({ type: 'drill', name, functions: m.functions, tab: 'cfg' });
        }
      },
      // '' = the selection was cleared: the open function is not selected again on the next draw.
      onBlank: () => { S.selected.callgraph = ''; highlight(view, '', true); showInfo(null); },
      onReady: () => {
        markNotes(view, 'callgraph');
        const current = m.functionName ? m.functionName.replace(/\(.*$/, '') : null;
        const g = current && view.node('cg-' + current);
        if (g) g.classList.add('current');
        const sel = S.selected.callgraph === '' ? null : S.selected.callgraph || current;
        if (sel) select(sel, true);
      },
    });
    /** The function's body in this TU, when it has exactly one (overloads are picked in the side panel). */
    const onlyBody = (name) => {
      const bodies = m.functions.filter((f) => f.replace(/\(.*$/, '') === name);
      return bodies.length === 1 ? bodies[0] : null;
    };
    // A click opens the function: the header and the tabs become its own, the call graph stays.
    function open(name) {
      const body = onlyBody(name);
      // (the second click of a double-click finds it opening already)
      if (!body || body === m.functionName || (S.busy && S.opening && S.opening.name === body)) return;
      S.opening = { name: body };
      post({ type: 'drill', name: body, functions: m.functions, tab: 'callgraph' });
    }
    function select(name, focus) {
      S.selected.callgraph = name;
      highlight(view, 'cg-' + name, true);
      if (focus) view.focus(view.node('cg-' + name));
      showInfo(name);
    }
    // From the callers and callees lists: a function that is not drawn is a library internal, so draw those too.
    function pick(name) {
      if (!all && m.callGraph.dotAll && !view.node('cg-' + name)) {
        S.selected.callgraph = name;
        S.cgAll = true;
        render();
      } else {
        select(name, true);
      }
      open(name);
    }
    S.notesRefresh = () => { markNotes(view, 'callgraph'); showInfo(S.selected.callgraph || null); };
    showInfo(null);
    const toolbar = m.callGraph.hidden
      ? el('div', { class: 'subtabs' },
          el('label', { title: 'Also draw the functions that only library code calls. On a file that includes the C++ standard library that is hundreds of nodes.' },
            el('input', { type: 'checkbox', checked: all || undefined, onchange: (e) => { S.cgAll = e.target.checked; render(); } }),
            ` library internals (${m.callGraph.hidden} functions)`))
      : null;
    return splitView('callgraph', toolbar ? el('div', { class: 'col' }, toolbar, view.wrap) : view.wrap, side, true);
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
    const facts = m.liveness.facts ? m.liveness.facts.blocks.find((f) => f.block === id) : null;
    return {
      b,
      facts,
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
    // What the exploded graph says about each block: entered or not, and the paths that end in it.
    const cov = m.egraph && m.egraph.coverage;
    const missed = unreachedBlocks(m);
    const ends = (m.egraph && m.egraph.ends) || {};
    const endsIn = {};
    for (const [node, e] of Object.entries(ends)) if (e.block !== undefined) (endsIn[e.block] = endsIn[e.block] || []).push(node);
    const nodeLinks = (ids) => ids.slice(0, 4).map((n) => [' ', link(ids.length > 1 ? `node ${ids.indexOf(n) + 1}` : 'node', () => gotoEGraphNode(n, true))]);
    const coverageInfo = (id) => {
      const gap = cov && cov.gaps[id];
      const here = endsIn[id] || [];
      const labels = [...new Set(here.map((n) => ends[n].label))];
      return [
        gap ? el('div', { class: 'eg-why' }, el('b', {}, 'No path entered it. '), gap.text,
          gap.from && gap.from.length ? [' See ', gap.from.map((b) => [blockLink(b), ' '])] : null,
          gap.nodes ? ['·', nodeLinks(gap.nodes)] : null) : null,
        here.length ? el('div', { class: here.some((n) => !ends[n].info) ? 'eg-why' : 'note' },
          `${here.length} path${here.length === 1 ? ' ends' : 's end'} here: ${labels.join(', ')}.`, nodeLinks(here),
          here.length === 1 && !ends[here[0]].info ? el('div', {}, ends[here[0]].text, fixButtons(ends[here[0]].fixes, 'cfg')) : null) : null,
      ];
    };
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
        coverageInfo(id),
        notesSection('cfg', id),
        el('h4', {}, 'Predecessors'), el('div', { class: 'mono' }, b.preds.length ? b.preds.map((p) => [blockLink(p), ' ']) : '—'),
        el('h4', {}, 'Successors'), el('div', { class: 'mono' }, b.succs.length ? b.succs.map((s) => [s === null ? 'NULL' : blockLink(s), ' ']) : '—'),
        b.terminator ? [el('h4', {}, 'Terminator'), el('pre', {}, b.terminator)] : null,
        el('h4', {}, `Elements (${b.stmts.length})`), el('pre', {}, b.stmts.join('\n') || '—'),
        info.facts
          ? [el('h4', {}, 'Live variables'), liveFlow(info.facts, info.liveVars, true)]
          : [el('h4', {}, 'Live variables at exit'), el('div', { class: 'mono' }, info.liveVars.length ? info.liveVars.map((v) => el('div', {}, v.name, v.loc ? el('span', { class: 'note', title: v.loc }, ' ' + shortLoc(v.loc)) : null)) : '—')],
        el('h4', {}, 'Live expressions at exit'), el('div', { class: 'mono' }, info.liveExprs.length ? info.liveExprs.map((v) => el('div', { title: v.dump }, v.name)) : '—'),
        el('h4', {}, 'Immediate dominator'), el('div', { class: 'mono' }, info.idom === null ? '—' : info.idom === id ? '(root)' : blockLink(info.idom)),
        el('h4', {}, 'Immediate post-dominator'), el('div', { class: 'mono' }, info.ipdom === null ? '—' : info.ipdom === id ? '(root)' : blockLink(info.ipdom)),
        el('h4', {}, 'Control dependent on'), el('div', { class: 'mono' }, info.controlDeps.length ? info.controlDeps.map((d) => [blockLink(d), ' ']) : '—'),
      );
    };
    let nextMissed = -1;
    const toolbar = el('div', { class: 'subtabs' },
      el('label', {}, el('input', { type: 'checkbox', checked: S.cfgLiveness || undefined, onchange: (e) => { S.cfgLiveness = e.target.checked; render(); } }), ' show liveness in blocks'),
      missed.length ? el('span', {
        class: 'badge warn clickable',
        title: 'Blocks no path of the exploded graph entered (dashed). Click to go through them: each says what kept the analysis out.',
        onclick: () => { nextMissed = (nextMissed + 1) % missed.length; select(missed[nextMissed], true); },
      }, `${missed.length} block${missed.length === 1 ? '' : 's'} not reached`) : null,
      cov && !missed.length ? el('span', { class: 'badge good', title: 'Some path of the exploded graph entered every block' }, 'every block reached') : null,
      m.egraph && !cov && m.egraph.trimmed ? el('span', { class: 'note', title: 'The graph only has the paths to reports (-trim-egraph)' }, 'coverage unknown: trimmed graph') : null,
    );
    const view = graphView(S.cfgLiveness ? m.cfg.dotWithLiveness : m.cfg.dot, {
      layoutKey: 'cfg',
      onClick: (id) => select(Number(id.replace(/^cfg-B/, ''))),
      onBlank: () => { S.selected.cfg = undefined; highlight(view, '', false); showInfo(undefined); },
      onReady: () => {
        markNotes(view, 'cfg');
        for (const id of missed) { const g = view.node('cfg-B' + id); if (g) g.classList.add('unreached'); }
        for (const id of Object.keys(endsIn)) {
          const g = view.node('cfg-B' + id);
          if (g && endsIn[id].some((n) => !ends[n].info)) g.classList.add('cut');
        }
        if (S.selected.cfg !== undefined) select(S.selected.cfg, true);
      },
    });
    function select(n, focus) {
      S.selected.cfg = n;
      highlight(view, 'cfg-B' + n, false);
      if (focus) view.focus(view.node('cfg-B' + n));
      showInfo(n);
    }
    S.notesRefresh = () => { markNotes(view, 'cfg'); showInfo(S.selected.cfg); };
    showInfo(S.selected.cfg);
    return splitView('cfg', el('div', { class: 'col' }, toolbar, view.wrap), side, true);
  }

  // ---------- Liveness ----------
  const varSet = (vars) => (vars.length ? vars.join(', ') : '∅');

  /**
   * A block's statements with the live set between them, Tai-e style: IN on top,
   * OUT at the bottom. `clangOut` (name + declaration) titles the OUT line.
   */
  function liveFlow(f, clangOut, withSummary) {
    const set = (vars, tag, title) => el('div', { class: 'lv-set', title },
      vars.length ? '{' + vars.join(', ') + '}' : '∅', tag ? el('span', { class: 'lv-tag' }, tag) : null);
    const outTitle = (clangOut || []).map((v) => v.name + (v.loc ? '  ' + shortLoc(v.loc) : '')).join('\n') || undefined;
    const wrap = el('div', { class: 'lv-flow mono' },
      withSummary && (f.use.length || f.def.length) ? el('div', { class: 'lv-sum' },
        f.use.length ? el('span', { class: 'lv-use' }, 'use ' + f.use.join(', ')) : null,
        f.def.length ? el('span', { class: 'lv-def' }, 'def ' + f.def.join(', ')) : null) : null);
    if (!f.stmts.length) {
      add(wrap, set(f.out, 'IN = OUT', outTitle));
    } else {
      add(wrap, set(f.in, 'IN'));
      f.stmts.forEach((st, i) => {
        const last = i === f.stmts.length - 1;
        add(wrap,
          el('div', { class: 'lv-stmt' + (st.kind ? ' ' + st.kind : ''), title: st.of ? 'part of: ' + st.of : st.kind === 'condition' ? 'branch condition' : undefined },
            el('span', { class: 'lv-idx' }, st.from === st.to ? String(st.from) : st.from + '–' + st.to),
            el('span', { class: 'lv-text' }, st.text, st.kind === 'part' ? el('span', { class: 'lv-tag' }, '⋯') : null),
            st.use.length ? el('span', { class: 'lv-use' }, 'use ' + st.use.join(', ')) : null,
            st.def.length ? el('span', { class: 'lv-def' }, 'def ' + st.def.join(', ')) : null),
          set(st.out, last ? 'OUT' : null, last ? outTitle : undefined));
      });
    }
    if (f.mismatch) {
      const derived = f.out.filter((v) => !f.mismatch.missing.includes(v)).concat(f.mismatch.extra);
      add(wrap, el('div', { class: 'warn', title: "clang's OUT differs from the union of the successors' IN derived here" }, '⚠ ∪ IN[succ] = ', derived.length ? '{' + derived.join(', ') + '}' : '∅'));
    }
    return wrap;
  }

  function tabLiveness(m) {
    const rows = (list) => list.map((e) =>
      el('tr', {},
        el('td', { class: 'mono' }, link('B' + e.block, () => { S.selected.cfg = e.block; S.tab = 'cfg'; render(); })),
        el('td', { class: 'mono' }, e.items.length ? e.items.map((i) => el('div', { title: i.dump }, i.name, i.loc ? el('span', { class: 'note', title: i.loc }, '  ' + shortLoc(i.loc)) : null)) : '—'),
      ));
    const liveExprs = m.liveness.exprs.filter((e) => e.items.length);
    const exprs = [
      el('h3', {}, 'Live expressions at block exit (debug.DumpLiveExprs)'),
      liveExprs.length
        ? el('table', {}, el('tr', {}, el('th', {}, 'Block'), el('th', {}, 'Expressions')), rows(liveExprs))
        : el('p', { class: 'note' }, 'None.'),
    ];
    const F = m.liveness.facts;
    if (!F) {
      return el('div', { class: 'pane' },
        el('h3', {}, 'Live variables at block exit (debug.DumpLiveVars)'),
        el('table', {}, el('tr', {}, el('th', {}, 'Block'), el('th', {}, 'Variables')), rows(m.liveness.vars)),
        exprs);
    }
    const label = (id) => { const b = m.cfg && m.cfg.blocks.find((x) => x.id === id); return b ? b.label : 'B' + id; };
    const clangOut = (id) => { const e = m.liveness.vars.find((x) => x.block === id); return e ? e.items : []; };
    const table = el('table', { class: 'lv-table' },
      el('tr', {}, el('th', {}, 'Block'), el('th', {}, 'IN'), el('th', {}, 'use'), el('th', {}, 'def'), el('th', {}, 'OUT')));
    for (const f of F.blocks) {
      const open = !!S.lvOpen[f.block];
      const toggle = () => { S.lvOpen[f.block] = !open; render(); };
      add(table, el('tr', { class: 'lv-row' + (open ? ' open' : ''), onclick: toggle },
        el('td', { class: 'mono' }, el('span', { class: 'lv-caret' }, open ? '▾' : '▸'), ' ',
          link(label(f.block), (e) => { e.stopPropagation(); S.selected.cfg = f.block; S.tab = 'cfg'; render(); })),
        el('td', { class: 'mono' }, varSet(f.in)),
        el('td', { class: 'mono lv-use' }, f.use.join(', ')),
        el('td', { class: 'mono lv-def' }, f.def.join(', ')),
        el('td', { class: 'mono', title: clangOut(f.block).map((v) => v.name + (v.loc ? '  ' + shortLoc(v.loc) : '')).join('\n') || undefined },
          varSet(f.out), f.mismatch ? el('span', { class: 'warn', title: "clang's OUT ≠ ∪ IN[succ] derived here" }, ' ⚠') : null)));
      if (open) add(table, el('tr', { class: 'lv-detail' }, el('td', { colspan: 5 }, liveFlow(f, clangOut(f.block)))));
    }
    return el('div', { class: 'pane' },
      el('h3', {}, 'Live variables'),
      el('p', { class: 'note' },
        'OUT[B] = ∪ IN[S], S ∈ succ(B) · IN[B] = use[B] ∪ (OUT[B] − def[B]) · ',
        F.outFrom === 'clang' ? 'OUT from debug.DumpLiveVars; IN, use, def from the CFG' : 'no debug.DumpLiveVars output: OUT also derived from the CFG'),
      F.mismatches ? el('p', { class: 'warn' }, `⚠ ${F.mismatches} block${F.mismatches === 1 ? '' : 's'}: clang's OUT ≠ ∪ IN[succ] derived here`) : null,
      table,
      exprs);
  }

  // ---------- Dominators ----------
  function tabDominators(m) {
    const deps = m.dataDeps && window.csaDeps ? m.dataDeps : null;
    const count = m.trees.length + (deps ? 1 : 0);
    if (!count) return el('div', { class: 'pane' }, el('p', { class: 'warn' }, 'No dominator output. See the Raw tab.'));
    S.treeIdx = Math.min(S.treeIdx, count - 1);
    const pick = (i, label) => el('button', { class: i === S.treeIdx ? 'active' : '', onclick: () => { S.treeIdx = i; render(); } }, label);
    const sub = el('div', { class: 'subtabs' },
      m.trees.map((x, i) => pick(i, /post dom/i.test(x.title) ? 'Post-dominators' : /control/i.test(x.title) ? 'Control dependencies' : 'Dominators')),
      deps ? pick(m.trees.length, 'Data dependencies') : null,
    );
    if (deps && S.treeIdx === m.trees.length) return dataDeps(m, sub);
    const t = m.trees[S.treeIdx];
    const side = el('div', { class: 'side' });
    const view = graphView(t.dot, {
      layoutKey: 'dominators',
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
      onBlank: () => { highlight(view, '', false); showLegend(); },
    });
    const showLegend = () => {
      side.innerHTML = '';
      add(side,
        el('h3', { class: 'mono' }, m.cfg ? m.cfg.signature : m.functionName),
        el('p', { class: 'note' }, 'Click a block for its elements.'),
        t.incomplete ? el('p', { class: 'warn' }, 'clang crashed while printing this tree: it is incomplete. See the Raw tab.') : null,
        treeLegend(/post dom/i.test(t.title) ? 'post' : /control/i.test(t.title) ? 'control' : 'dom'));
    };
    showLegend();
    return splitView('dominators', el('div', { class: 'col' }, sub, view.wrap), side, true);
  }
  /** What an edge of a dominator tree, or of the control dependencies, says. */
  function treeLegend(kind) {
    const T = {
      dom: {
        edge: ['solid', "A is B's immediate dominator"],
        terms: [
          ['Dominates', 'every path from ENTRY to B goes through A'],
          ['Immediate', 'the closest dominator of B'],
          ['Above B', 'all the dominators of B'],
        ],
        from: 'debug.DumpDominators',
      },
      post: {
        edge: ['solid', "A is B's immediate post-dominator"],
        terms: [
          ['Post-dominates', 'every path from B to EXIT goes through A'],
          ['Immediate', 'the closest post-dominator of B'],
          ['Above B', 'all the post-dominators of B'],
        ],
        from: 'debug.DumpPostDominators',
      },
      control: {
        edge: ['dashed', 'B is control dependent on A'],
        terms: [
          ['Dependent', "A's terminator decides whether B runs"],
          ['Indirect', 'drawn too: what decides A also decides B'],
          ['Not drawn', "blocks without one, and a loop condition's dependency on itself"],
        ],
        from: 'debug.DumpControlDependencies',
      },
    }[kind];
    return [
      legend(['Edges', [lgLine(T.edge[0], 'A → B'), T.edge[1]], 'Terms', ...T.terms.map(([term, text]) => [el('b', {}, term), text])]),
      el('p', { class: 'note' }, 'From ', el('code', {}, T.from), '.'),
    ];
  }

  // Data dependencies: a statement per node, an edge from each definition of a
  // variable to the statements that read it. A click shows the backward slice.
  function dataDeps(m, sub) {
    const D = window.csaDeps;
    const d = m.dataDeps;
    const ix = D.index(d);
    const blocks = {};
    for (const b of m.cfg ? m.cfg.blocks : []) blocks[b.id] = b.label;
    const control = S.depsControl ? d.control : null;
    const chosen = () => (S.selected.deps && ix.byId.has(S.selected.deps) ? S.selected.deps : null);
    // A function with too many dependencies to draw shows one slice at a time.
    const whole = D.drawable(d, { control });
    const slice = chosen() ? D.slice(d, chosen(), control) : null;
    const sliceOnly = !whole && slice ? new Set(slice.keys()) : null;
    const drawn = whole || (sliceOnly && D.drawable(d, { control, only: sliceOnly }));
    const place = (n) => (n.block !== undefined ? 'B' + n.block : n.kind === 'param' ? 'param' : 'outside');
    const side = el('div', { class: 'side' });
    let view = null;

    const select = (id, center) => {
      S.selected.deps = id;
      if (!whole) return render();
      mark();
      showInfo();
      if (center && view) view.focus(view.node('dd-' + id));
    };
    // One line of a list: [what it carries] where, the statement, [a mark].
    const row = (id, lead, tail) => {
      const n = ix.byId.get(id);
      return [
        lead === undefined ? null : el('span', { class: 'mono dep-var' }, lead),
        el('span', { class: 'note' }, place(n)),
        el('span', { class: 'link mono', title: n.text, onclick: () => select(id, true) }, n.text),
        el('span', {}, tail),
      ];
    };
    const rows = (items, lead) => (items.length ? el('div', { class: 'dep-rows' + (lead ? ' lead' : '') }, items) : el('div', { class: 'note' }, '—'));
    const mark = () => {
      if (!view) return;
      const id = chosen();
      const inSlice = whole && id ? new Set([...D.slice(d, id, control).keys()].map(D.dotName)) : null;
      view.nodes().forEach((g) => {
        g.classList.toggle('selected', g.id === 'dd-' + id);
        g.classList.toggle('dim', !!inSlice && !inSlice.has(view.nodeTitle(g)));
      });
      view.edges().forEach((e) => {
        const [from, to] = view.edgeEnds(e);
        e.classList.toggle('dim', !!inSlice && !(inSlice.has(from) && inSlice.has(to)));
      });
    };
    const showInfo = () => {
      side.innerHTML = '';
      const id = chosen();
      if (!id) {
        // What an edge says, then what is followed.
        const code = lgCode, line = lgLine;
        add(side,
          el('h3', { class: 'mono' }, m.cfg ? m.cfg.signature : m.functionName),
          el('p', { class: 'note' }, 'Click a statement for its backward slice.'),
          legend([
            'Edges',
            [line('solid', 'A → B'), 'B reads what A defines'],
            [code('x'), 'the whole variable'],
            [code('x[]', 'x.f', 'p->f', '*p'), 'part of x'],
            [code('x()'), 'a call may write x'],
            [code('[&x]'), 'a lambda may write x'],
            [line('dotted', 'Dotted'), 'an operand from another block'],
            [line('dashed', 'Dashed'), 'control dependency'],
            [line('orange', 'Orange'), 'no value written yet'],
            'Limits',
            [el('b', {}, 'Followed'), 'parameters and locals, by name'],
            [el('b', {}, 'Not followed'), ['writes through another pointer, globals, fields of ', el('code', {}, 'this')]],
          ]));
        return;
      }
      const n = ix.byId.get(id);
      const into = ix.into.get(id) || [];
      const out = ix.outOf.get(id) || [];
      const sl = D.slice(d, id, control);
      const cautions = n.use.filter((v) => d.aliased[v] && d.aliased[v] !== id);
      add(side,
        el('h3', { class: 'mono dep-text' }, n.text),
        el('div', { class: 'note' }, n.block !== undefined ? blocks[n.block] || 'B' + n.block : n.kind === 'param' ? 'Parameter: its value at entry' : 'Not declared in this function',
          n.kind === 'condition' ? ' · condition' : n.kind === 'part' ? ' · part of a statement that ends in another block' : ''),
        n.block !== undefined ? el('div', { class: 'actions' }, btn('Show in CFG', () => { S.selected.cfg = n.block; S.tab = 'cfg'; render(); }, 'primary')) : null,
        n.unreachable ? el('div', { class: 'eg-why' }, 'No path from the entry gets to this block.') : null,
        el('h4', {}, `Reads (${into.length})`),
        rows(into.map((e) => row(e.from, e.var === undefined ? 'value' : D.label(e),
          e.uninit ? el('span', { class: 'warn', title: 'Declared without a value, and nothing written into it on some path to here' }, 'no value yet') : null)), true),
        cautions.map((v) => el('div', { class: 'eg-why' }, el('span', { class: 'mono' }, v), ' has an alias: writes through it are not followed.', rows([row(d.aliased[v])]))),
        el('h4', {}, `Read by (${out.length})`),
        rows(out.map((e) => row(e.to, e.var === undefined ? 'value' : D.label(e))), true),
        el('h4', {}, `Backward slice (${sl.size - 1})`),
        rows(d.nodes.filter((x) => x.id !== id && sl.has(x.id)).map((x) => row(x.id, undefined, sl.get(x.id) === 'control' ? el('span', { class: 'badge', title: 'Decides whether a statement of the slice runs' }, 'control') : null))),
      );
    };
    // Every statement, to pick one from.
    const statements = () => {
      const list = el('div', { class: 'dep-list' });
      const fill = () => {
        list.innerHTML = '';
        const f = (S.depsFilter || '').toLowerCase();
        let last = null;
        for (const n of d.nodes) {
          if (f && !n.text.toLowerCase().includes(f)) continue;
          const at = n.block !== undefined ? blocks[n.block] || 'B' + n.block : n.kind === 'param' ? 'Parameters' : 'From outside the function';
          if (at !== last) add(list, el('h4', {}, at));
          last = at;
          add(list, el('div', {}, el('span', { class: 'link mono', onclick: () => select(n.id) }, n.text)));
        }
      };
      fill();
      return [el('input', { type: 'text', placeholder: 'Filter statements…', value: S.depsFilter || '', oninput: (e) => { S.depsFilter = e.target.value; fill(); } }), list];
    };

    add(sub,
      el('label', { title: 'Draw them, and let a slice follow them' },
        el('input', { type: 'checkbox', checked: S.depsControl || undefined, onchange: (e) => { S.depsControl = e.target.checked; render(); } }), ' control dependencies'),
      sliceOnly ? btn('All statements', () => { S.selected.deps = null; render(); }) : null);
    showInfo();
    let main;
    if (drawn) {
      const dot = D.dot(d, {
        control, blocks, only: sliceOnly || undefined,
        title: (sliceOnly ? 'Backward slice of ' + chosen() : 'Data dependencies') + (m.cfg ? ' — ' + m.cfg.signature : ''),
      });
      view = graphView(dot, {
        layoutKey: 'dominators',
        onClick: (id) => select(id.replace(/^dd-/, '')),
        // In a function too big to draw whole, the drawn slice stays: "All statements" leaves it.
        onBlank: () => { if (whole && chosen()) select(null); },
        onReady: () => { mark(); const g = chosen() && view.node('dd-' + chosen()); if (g && !sliceOnly) view.focus(g); },
      });
      main = view.wrap;
    } else {
      main = el('div', { class: 'pane' },
        el('p', { class: 'note' }, slice
          ? `The slice has ${slice.size} statements: too many to draw. They are listed on the right.`
          : `${d.nodes.length} statements and ${d.edges.length} dependencies: too many to draw at once. Pick a statement to draw its slice.`),
        statements());
    }
    return splitView('dominators', el('div', { class: 'col' }, sub, main), side, !!drawn);
  }

  // ---------- Exploded graph ----------
  function tabEGraph(m) {
    const eg = m.egraph;
    if (!eg && m.egraphOff) {
      const n = (m.reports || []).length;
      return el('div', { class: 'pane' },
        el('h3', {}, 'Exploded graph generation is off'),
        el('p', {}, 'The function was analyzed with its checkers, but clang wrote no exploded graph: on a large function the dump is slow and huge, or cut short by the node budget (max-nodes). ',
          n ? [link(`${n} report${n === 1 ? '' : 's'}`, () => { S.tab = 'reports'; render(); }), ' and '] : 'The reports and ', 'debug.Stats are in; the CFG, Liveness and Dominators tabs need no graph.'),
        el('div', { class: 'toolbar' },
          btn('Generate for this function', () => post({ type: 'egraphOnce' }), 'primary', 'Re-run this function with -analyzer-dump-egraph. Its re-runs keep the graph until another function is opened.'),
          btn('Always generate', () => post({ type: 'setEgraphDefault', value: true }), '', 'Turn csaInspector.generateExplodedGraph on: every function opened gets its exploded graph')),
        el('p', { class: 'note' }, 'Without the graph, the checker timelines (Checkers tab), taint steps, block coverage, calls not inlined and the Z3 tools are not available.'));
    }
    if (!eg) return el('div', { class: 'pane' }, el('p', { class: 'warn' }, m.egraphUnavailable || 'No exploded graph was written (the function may not have been analyzed path-sensitively). See the Raw tab.'));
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
    const label = egLabel;
    const actor = eg.actors.find((a) => a.name === S.focusActor);
    const focusTag = new Set(actor ? actor.events.filter((e) => e.kind === 'tag').map((e) => e.nodeId) : []);
    const focusState = new Set(actor ? actor.events.filter((e) => e.kind === 'state').map((e) => e.nodeId) : []);
    // Only the reports of the focus checker are red: with many checkers on, every report in red is noise.
    const reportBy = eg.reportBy || {};
    const focusReport = new Set(S.focusActor ? Object.keys(reportBy).filter((id) => reportBy[id].includes(S.focusActor)) : []);
    const focused = !!actor || focusReport.size > 0;
    const applyFocus = () => {
      if (!view) return;
      view.nodes().forEach((g) => {
        const id = g.id.replace(/^eg-/, '');
        g.classList.toggle('focus', focusTag.has(id));
        g.classList.toggle('focus-state', focusState.has(id));
        g.classList.toggle('report', focusReport.has(id));
      });
    };
    // In a node's label the statement's own text is bold: "PostStmt CXXNewExpr: new Square".
    const boldCode = () => {
      if (!view || !view.svg) return;
      const tspan = (text, bold) => {
        const t = document.createElementNS('http://www.w3.org/2000/svg', 'tspan');
        if (bold) t.setAttribute('font-weight', 'bold');
        t.textContent = text;
        return t;
      };
      view.nodes().forEach((g) => {
        const n = byId.get(g.id.replace(/^eg-/, ''));
        const lines = n ? g.querySelectorAll('text') : [];
        // Line 0 is "#id  state", then one line per program point.
        for (let i = 1; i < lines.length; i++) {
          const p = n.points[i - 1];
          const t = lines[i];
          const at = t.textContent.indexOf(': ');
          if (!p || p.kind !== 'Statement' || t.childElementCount || at < 0 || at + 2 >= t.textContent.length) continue;
          const text = t.textContent;
          t.textContent = '';
          t.append(tspan(text.slice(0, at + 2)), tspan(text.slice(at + 2), true));
        }
      });
    };
    // The replay of clang's Z3 crosscheck (src/z3walk.ts): the predecessor a bug path takes, and what the visitor keeps per report.
    const cc = eg.crosscheck || { pred: {}, walks: {}, bugs: [] };
    // The report nodes clang tries for one bug, shortest path first: only bugs with several are listed.
    const bugOf = new Map();
    for (const b of cc.bugs || []) for (const id of b) bugOf.set(id, b);
    const walkOf = () => (S.egWalk && cc.walks[S.egWalk.report] ? S.egWalk : null);
    const markPath = (id) => {
      if (!view) return;
      const w = walkOf();
      const keeps = new Set(w && w.report === id ? cc.walks[id].kept.map((k) => k.at) : []);
      view.nodes().forEach((g) => g.classList.remove('onpath', 'z3-keep', 'z3-ahead'));
      for (const x of pathToRoot(id)) {
        const g = view.node('eg-' + x);
        if (g) g.classList.add('onpath');
        if (g && keeps.has(x)) g.classList.add('z3-keep');
      }
    };
    // The path a report takes: the shortest, as clang's BugPathGetter picks it.
    const pathToRoot = (id) => {
      const out = [];
      const seen = new Set();
      let cur = id;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        out.push(cur);
        cur = cc.pred[cur] || (preds.get(cur) || [])[0];
      }
      return out;
    };
    const frames = eg.frames || [];
    const frameOf = (id) => frames[(eg.nodeFrame || {})[id] || 0];
    const locLink = (loc) => (loc ? link(`${shortLoc(loc.file)}:${loc.line}:${loc.column}`, (e) => { e.stopPropagation(); reveal(loc); }) : null);
    const ctuBadge = (f) => (f && f.foreign ? el('span', { class: 'badge ctu', title: 'Imported from another translation unit by CTU' }, 'CTU') : null);
    // Why a call was not inlined, with the options that change it (set for this file, then re-run).
    const reasons = eg.reasons || {};
    const reasonView = (r) => callReasonView(r, 'egraph');
    const opaqueSite = {};
    for (const c of eg.sites || []) for (const id of c.opaque) opaqueSite[id] = c;
    // For the node after a call that was evaluated without inlining: which call, and why.
    const notInlinedSection = (n) => {
      const c = opaqueSite[n.id];
      const r = c && reasons[c.key];
      if (!c) return null;
      return [
        el('h4', {}, 'Call not inlined'),
        el('div', { class: 'mono' }, (r && r.callee) || c.text || egCallKind(c.kind)),
        r ? el('div', { class: r.info ? 'note' : 'eg-why' }, reasonView(r)) : null,
      ];
    };
    // Why the path stops at a sink, and a report clang printed no warning for.
    const pathEnds = eg.ends || {};
    const droppedAt = {};
    for (const d of eg.dropped || []) droppedAt[d.node] = d;
    const endSection = (n) => {
      const e = pathEnds[n.id];
      const d = droppedAt[n.id];
      return [
        d ? [el('h4', {}, 'Report not emitted'), el('div', { class: 'eg-why' }, d.text, fixButtons(d.fixes, 'egraph'))] : null,
        e && !(d && e.kind === 'report') ? [
          el('h4', {}, 'Path ends here'),
          el('div', { class: e.info ? 'note' : 'eg-why' }, e.text, fixButtons(e.fixes, 'egraph'),
            e.block !== undefined && m.cfg ? [' ', link(`B${e.block} in the CFG`, () => { S.selected.cfg = e.block; S.tab = 'cfg'; render(); })] : null)] : null,
      ];
    };
    // The call stack of a node: the inspected function, then each inlined call down to the node's frame.
    const stackSection = (n) => {
      if (frames.length < 2) return null;
      const stack = [];
      for (let f = frameOf(n.id); f; f = f.parent === undefined ? null : frames[f.parent]) stack.unshift(f);
      return [
        el('h4', {}, 'Call stack'),
        el('ul', { class: 'plain mono eg-stack' }, stack.map((f, i) =>
          el('li', { style: `padding-left:${i * 10}px` },
            i ? '↳ ' : '',
            f.enters.length ? link(egFrameName(f), () => select(f.enters[0], true)) : egFrameName(f),
            ' ', ctuBadge(f),
            f.call && f.call.loc ? el('div', { class: 'note' }, 'called at ', locLink(f.call.loc)) : null,
            i && f.body ? el('div', { class: 'note' }, 'body at ', locLink(f.body)) : null))),
      ];
    };
    const showNode = (id) => {
      S.selected.egraph = id;
      side.innerHTML = '';
      const n = byId.get(id);
      if (!n) {
        if (view && view.svg) highlight(view, '', false);
        table.querySelectorAll('tr.sel').forEach((tr) => tr.classList.remove('sel'));
        if (S.solver.open) return showSolver();
        add(side,
          el('p', { class: 'note' }, `${eg.nodeCount} nodes. Click a node for its program points and program state.`),
          legend([
            'Nodes',
            [lgBox('sink', 'Grey'), 'sink: the path ends'],
            [lgBox('inlined', 'Green'), 'inside an inlined call'],
            [lgBox('opaque', 'Amber'), 'a call that was not inlined'],
            'Focus checker',
            [lgBox('report', 'Red'), 'its bug report'],
            [lgBox('focus', 'Blue border'), 'its transition (●)'],
            [lgBox('focus-state', 'Purple'), 'its state changed (◆)'],
            ...(frames.length > 1 ? [
              'Boxes',
              [lgBox('frame', 'Green'), 'one inlined call, its callee on top'],
              [lgBox('frame deeper', 'Darker'), 'a call made inside that call'],
              frames.some((f) => f.foreign) ? [lgBox('ctu', 'Orange border'), 'inlined from another file by CTU'] : null,
            ] : []),
          ].filter(Boolean)));
        return;
      }
      if (view) {
        highlight(view, 'eg-' + id, false);
      }
      const nav = (ids, title) => [el('h4', {}, title), el('div', { class: 'mono' }, ids.length ? ids.map((x) => [link(label(byId.get(x) || { points: [] }), () => select(x, true)), el('br')]) : '—')];
      add(side, 
        el('h3', {}, label(n), n.hasReport ? [' ', el('span', { class: 'badge' }, ['report', (reportBy[id] || [])[0]].filter(Boolean).join(': '))] : null, n.isSink ? [' ', el('span', { class: 'badge' }, 'sink')] : null,
          solverOwn().has(id) ? [' ', el('span', { class: 'badge sv', title: `The ${SOLVER[other]} does not explore this node` }, `${SOLVER[shown]} only`)] : null),
        el('div', { class: 'actions' },
          btn('Path from root', () => { S.egPathFor = id; markPath(id); }),
          cc.walks[id] ? btn('Z3 crosscheck', () => startWalk(id), '', 'Replay clang\'s Z3 crosscheck of this report: back to the root keeping ranges, then one query') : null),
        solverSection(id),
        notesSection('egraph', id),
        endSection(n),
        notInlinedSection(n),
        stackSection(n),
        nav(preds.get(id) || [], 'Predecessors'),
        nav(succs.get(id) || [], 'Successors'),
        el('h4', {}, `Program points (${n.points.length})`),
        el('ul', { class: 'plain mono' }, n.points.map((p) =>
          el('li', {},
            p.kind, p.stmt_point_kind ? ' ' + p.stmt_point_kind : '', p.stmt_kind ? ' ' + p.stmt_kind : '',
            p.kind === 'Edge' ? ` B${p.src_id} → B${p.dst_id}` : '', p.kind === 'BlockEntrance' ? ` B${p.block_id}` : '',
            p.pretty ? el('div', {}, el('b', {}, String(p.pretty))) : null,
            p.location ? el('div', {}, link(`${shortLoc(p.location.file)}:${p.location.line}:${p.location.column}`, () => reveal(p.location))) : null,
            p.tag ? el('div', { class: 'note' }, 'tag: ' + p.tag) : null,
          ))),
        stateOwners(n).length ? [el('h4', {}, 'Checker state'), stateOwners(n).map((cm) => el('div', { class: 'mono' },
          link(cm.checker, () => { S.tab = 'checkers'; S.actorSel = cm.checker; render(); }),
          el('pre', {}, (cm.messages || []).filter(Boolean).join('\n'))))] : null,
        pathCondition(n),
        el('h4', {}, 'Program state'),
        n.raw
          ? [el('p', { class: 'note' }, 'This state is not valid JSON (clang writes some names without escaping them), so it is shown as written.'), el('pre', {}, n.raw)]
          : el('div', { class: 'json-tree' }, jsonTree(n.state, undefined, true)),
      );
      table.querySelectorAll('tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === id));
    };
    // The Z3 crosscheck of a report, replayed: the side panel while S.egWalk is set.
    const num = (id) => egLabel(byId.get(id) || { points: [] }).split('  ')[0];
    // "true" or "false" at a node the engine made by assuming a comparison that way (eagerly-assume).
    const eagerly = (p) => (/Eagerly Assume (True|False)/.exec(p.tag || '') || ['', ''])[1].toLowerCase();
    // The source text of a program point: a statement, or the condition a branch edge leaves by (with the side taken).
    const pointCode = (p) => {
      const text = p.pretty || (p.kind === 'Edge' && p.terminator) || '';
      // Where a range comes from: the engine splits the state at a comparison (eagerly-assume), or at the branch.
      const assumed = eagerly(p);
      // The case a switch leaves by: one value, a range of them (case 1 ... 5), or default.
      const sw = p.kind === 'Edge' && p.term_kind === 'SwitchStmt' ? p.case : null;
      const side = assumed ? ` assumed ${assumed}` : p.kind === 'Edge' && typeof p.value === 'boolean' ? ` is ${p.value}`
        : sw && typeof sw === 'object' ? ` case ${sw.lhs}${sw.rhs === null || sw.rhs === undefined ? '' : ' ... ' + sw.rhs}` : sw ? ` ${sw}` : '';
      return text ? [el('b', {}, String(text).replace(/\s+/g, ' ').slice(0, 60)), side] : null;
    };
    const pointText = (p) => [
      p.kind === 'Statement' ? p.stmt_point_kind || 'Stmt' : p.kind,
      p.kind === 'Edge' ? ` B${p.src_id} → B${p.dst_id}` : '', p.kind === 'BlockEntrance' ? ` B${p.block_id}` : '',
      pointCode(p) ? [' ', pointCode(p)] : null];
    const startWalk = (id) => {
      S.egWalk = { report: id, at: id };
      S.egPathFor = id;
      markPath(id);
      showWalk();
    };
    const leaveWalk = () => {
      S.egWalk = null;
      if (view) view.nodes().forEach((g) => g.classList.remove('z3-keep', 'z3-ahead'));
    };
    const showWalk = () => {
      const w = walkOf();
      const data = cc.walks[w.report];
      const path = pathToRoot(w.report);
      const index = new Map(path.map((x, i) => [x, i]));
      const at = index.has(w.at) ? w.at : w.report;
      const pos = index.get(at);
      const root = path[path.length - 1];
      const keptBy = new Map(data.kept.map((k) => [k.symbol, k]));
      const keptAt = new Set(data.kept.map((k) => k.at));
      const olderAt = new Set(data.kept.filter((k) => k.older).map((k) => k.older.at));
      // Where the walk has something to say: the report node, each node a range is kept at, where an older range is first skipped, the root.
      const stops = [...new Set([w.report, ...path.filter((x) => keptAt.has(x) || olderAt.has(x)), root])];
      const go = (id) => {
        S.egWalk = { report: w.report, at: id };
        showWalk();
        if (view) view.focus(view.node('eg-' + id));
      };
      const before = stops.filter((x) => index.get(x) < pos).pop();
      const after = stops.find((x) => index.get(x) > pos);
      const n = byId.get(at);
      const here = (n && n.state && Array.isArray(n.state.constraints) ? n.state.constraints : []).filter((r) => r && typeof r.symbol === 'string');
      const sym = (r) => el('div', { class: 'sym mono' }, r.symbol, r.equal ? el('span', { class: 'how' }, ' = ' + r.equal.join(' = ')) : null);
      const rangeRow = (r) => {
        const k = keptBy.get(r.symbol);
        const mine = k && k.at === at;
        return el('div', { class: 'z3-range' }, sym(mine ? k : r),
          el('div', {}, el('span', { class: 'mono' }, r.range), ' ',
            mine ? [el('span', { class: 'badge z3-kept' }, 'kept'), k.since !== at ? [' ', el('span', { class: 'how' }, 'since ', link(num(k.since), () => go(k.since)))] : null]
              : k ? el('span', { class: 'how' }, k.range === r.range ? 'already kept at ' : 'skipped: ', link(num(k.at), () => go(k.at)), k.range === r.range ? '' : [' has ', el('span', { class: 'mono' }, k.range)])
                : null));
      };
      const count = (k, word) => (k ? `${word} ${k} range${k === 1 ? '' : 's'}` : null);
      const stopText = (x) => {
        const kept = data.kept.filter((k) => k.at === x).length;
        const skipped = data.kept.filter((k) => k.older && k.older.at === x).length;
        return [x === w.report ? 'report node' : x === root ? 'root' : null, count(kept, 'keeps'), count(skipped, 'skips'),
          !kept && !skipped && x !== root ? 'nothing to keep' : null, x === root ? 'one query' : null].filter(Boolean).join(' · ');
      };
      // A node's first program point is where its state was made (the others changed nothing); of the report node, the report's.
      const pointOf = (x) => {
        const node = byId.get(x);
        return node ? (x === w.report && [...node.points].reverse().find((q) => q.has_report)) || node.points[0] : null;
      };
      const p = pointOf(at);
      const code = (x) => {
        const q = x === root ? null : pointOf(x);
        return q && pointCode(q) ? el('div', { class: 'z3-code' }, pointCode(q)) : null;
      };
      const tried = bugOf.get(w.report) || [w.report];
      const total = data.kept.length;
      const got = new Set(data.kept.filter((k) => index.get(k.at) <= pos));
      const ranges = (k) => `${k} range${k === 1 ? '' : 's'}`;
      S.selected.egraph = at;
      side.innerHTML = '';
      add(side,
        el('h3', {}, 'Z3 crosscheck of ', num(w.report), ' ', el('span', { class: 'badge' }, (reportBy[w.report] || [])[0] || 'report')),
        el('div', { class: 'actions' },
          btn('◀ Prev step', () => before && go(before), '', 'Toward the report node'),
          btn('Next step ▶', () => after && go(after), 'primary', 'Toward the root'),
          btn('Close', () => { leaveWalk(); select(w.report, true); }, '', 'Back to the report node')),
        el('p', { class: 'note' }, 'clang\'s visitor walks from the report node back to the root, keeps the first range it meets for each symbol, and asks Z3 once.'),
        legend([
          'Walk',
          [lgBox('onpath', 'Red border'), `the bug path, ${data.nodes} nodes back to the root`],
          [lgBox('z3-ahead', 'Dashed'), 'not visited yet'],
          [lgBox('z3-keep', 'Teal border'), 'a range is kept there'],
        ]),
        tried.length > 1 ? el('p', { class: 'note' }, `Report node ${tried.indexOf(w.report) + 1} of ${tried.length} for this bug. clang tries the shortest path first and stops at the first one Z3 accepts.`) : null,
        el('ol', { class: 'steps mono' }, stops.map((x) => el('li', { class: x === at ? 'cur' : '', onclick: () => go(x) }, num(x), '  ', stopText(x), code(x)))),
        el('h4', {}, 'At ', el('span', { class: 'link', title: 'Open this node: its program points and program state', onclick: () => { leaveWalk(); select(at, true); } }, num(at))),
        p ? el('div', { class: 'mono z3-point' }, pointText(p)) : null,
        here.length ? here.map(rangeRow) : el('p', { class: 'note' }, at === root && pos > 0 ? 'No ranges at the root.' : 'No ranges in this state.'),
        // The query grows as the walk goes back: what is kept further on is still to come.
        el('h4', {}, at === root || !total ? `Query (${ranges(total)}${total > 1 ? ', all must hold' : ''})` : `Query so far (${got.size} of ${ranges(total)})`),
        total
          ? data.kept.map((k) => el('div', { class: 'z3-range' + (got.has(k) ? '' : ' later') }, sym(k), el('div', {}, el('span', { class: 'mono' }, k.range), ' ',
            el('span', { class: 'how' }, got.has(k) ? 'from ' : 'further back, at ', link(num(k.at), () => go(k.at))))))
          : el('p', { class: 'note' }, 'No ranges on the path: the query is empty, and satisfiable.'),
        el('h4', {}, 'Verdict'),
        verdictView(w.report, tried.length),
      );
      if (view) {
        // The part of the path the walk has not come to yet is dashed.
        path.forEach((x, i) => { const g = view.node('eg-' + x); if (g) g.classList.toggle('z3-ahead', i > pos); });
        highlight(view, 'eg-' + at, false);
      }
      table.querySelectorAll('tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === at));
    };
    // What clang's Z3 says about the report: asked of clang, by running the function without and with the crosscheck.
    const verdictView = (id, candidates) => {
      const res = S.z3.results[id];
      const noZ3 = m.toolchain && m.toolchain.z3 === false;
      const ask = btn(res ? 'Check again' : 'Check with Z3', () => { S.z3.running[id] = true; showWalk(); post({ type: 'z3check', node: id }); }, res ? '' : 'primary',
        'Analyze this function again without and with crosscheck-with-z3, and compare the warnings');
      if (S.z3.running[id]) return el('div', {}, el('span', { class: 'badge running' }, 'clang is running'));
      if (!res) {
        return noZ3
          ? el('p', { class: 'note' }, 'This clang was built without Z3, so it has no verdict. The walk is what a clang with Z3 would send.')
          : el('div', { class: 'actions' }, ask);
      }
      const on = m.options && m.options.effective && m.options.effective.analyzerConfig && m.options.effective.analyzerConfig['crosscheck-with-z3'] === 'true';
      const lim = res.limits;
      const VERDICT = {
        sat: ['Satisfiable', 'Z3 keeps the report.'],
        unsat: ['Not satisfiable', 'The ranges cannot hold together: the path is infeasible' + (on ? ', and clang dropped the report.' : '. With crosscheck-with-z3=true clang drops the report.')],
        budget: ['Out of budget', 'Z3 had no answer within the limits: ' + (on ? 'clang dropped the report without a proof.' : 'with crosscheck-with-z3=true clang drops the report without a proof.')],
        'dropped-before': ['Not reached', 'There is no warning without Z3 either: a report visitor dropped it before the crosscheck.'],
        'no-z3': ['No Z3', 'This clang was built without Z3 (LLVM_ENABLE_Z3_SOLVER).'],
        failed: ['No verdict', ((res.runs || []).find((r) => r.error) || {}).error || 'clang failed'],
      }[res.verdict] || [res.verdict, ''];
      const RUN = { range: 'range solver only', z3: 'Z3 crosscheck', lifted: 'Z3, limits lifted' };
      const LIFTED = { 'crosscheck-with-z3-timeout-threshold': '15000', 'crosscheck-with-z3-rlimit-threshold': '0', 'crosscheck-with-z3-eqclass-timeout-threshold': '0' };
      const runTitle = (r) => r.name === 'z3' && lim ? `${lim.timeout} ms per query, rlimit ${lim.rlimit}, ${lim.eqclass} ms per bug (0: no limit)`
        : r.name === 'lifted' ? '15 s per query, no rlimit, no limit per bug' : 'crosscheck-with-z3=false';
      return [
        el('div', { class: 'z3-verdict ' + res.verdict }, VERDICT[0]),
        el('div', { class: res.verdict === 'sat' ? 'note' : 'eg-why' }, VERDICT[1]),
        res.verdict === 'sat' && candidates > 1 ? el('p', { class: 'note' }, `${candidates} report nodes share this warning: Z3 accepted at least one of them.`) : null,
        el('table', { class: 'z3-runs mono' }, (res.runs || []).map((r) => el('tr', { title: runTitle(r) },
          el('td', {}, RUN[r.name] || r.name),
          el('td', { class: r.warning ? '' : 'how' }, r.error ? (r.error === 'no-z3' ? 'no Z3 in this clang' : 'failed') : r.warning ? 'warning' : 'no warning'),
          el('td', { class: 'how' }, r.reused ? 'this run' : '')))),
        el('div', { class: 'actions' }, ask,
          res.verdict === 'unsat' && !on ? fixButtons([[{ option: 'crosscheck-with-z3', value: 'true' }]], 'egraph') : null,
          res.verdict === 'budget' && on ? btn('Lift the limits', () => post({ type: 'setFileOptions', options: LIFTED, tab: 'egraph' }), 'small',
            'Set ' + Object.entries(LIFTED).map(([o, v]) => `${o}=${v}`).join(', ') + ' for this file and re-run (the defaults of clang 20)') : null),
      ];
    };
    // The range solver and Z3 as the solver on this function (src/solverCompare.ts). While S.solver.open the side
    // panel is the comparison when no node is selected, and the graph marks what only this graph's solver explores.
    const shown = eg.solver === 'z3' ? 'z3' : 'range';
    const other = shown === 'z3' ? 'range' : 'z3';
    const SOLVER = { range: 'range solver', z3: 'Z3 solver' };
    // The flag as this clang takes it: "z3" up to clang 22, "unsupported-z3" from clang 23.
    const z3Flag = '-analyzer-constraints=' + ((m.toolchain && m.toolchain.z3Solver) || 'z3');
    const solverResult = () => (S.solver.open ? S.solver.result : null);
    const solverOwn = () => new Set((solverResult() || { own: [] }).own);
    // A place where the two part, as a node of this graph: the first node only this graph's solver has, or the node the other one goes on from.
    const partHere = (p) => (p.by === shown ? { name: p.head, id: p.headId } : { name: p.at, id: p.atId });
    const markSolver = () => {
      if (!view) return;
      const r = solverResult();
      const own = solverOwn();
      const firsts = new Set(r ? r.parts.map((p) => partHere(p).id).filter(Boolean) : []);
      view.nodes().forEach((g) => {
        const id = g.id.replace(/^eg-/, '');
        g.classList.toggle('sv-own', own.has(id));
        g.classList.toggle('sv-first', firsts.has(id));
      });
      view.edges().forEach((e) => e.classList.toggle('sv-own', own.has(view.edgeEnds(e)[1])));
    };
    const constraintRows = (list) => list.map((c) => el('div', { class: 'z3-range' }, el('div', { class: 'sym mono' }, c.symbol), el('div', { class: 'mono' }, c.value)));
    // The assumption a place is made by, as the heading over the formula it adds, and what Z3 leaves out with it.
    const assumption = (pt) => {
      const value = eagerly(pt) || (pt.kind === 'Edge' && typeof pt.value === 'boolean' ? String(pt.value) : '');
      if (value) return [`Assuming it ${value} adds`, 'branch'];
      return pt.kind === 'Edge' && pt.term_kind === 'SwitchStmt' ? ['This case adds', 'case'] : ['This assumption adds', 'branch'];
    };
    // Why a place is one solver's only: what the other one holds there, what it was asked, and what this one adds.
    const partDetails = (p) => {
      if (p.unsure) return el('p', { class: 'note' }, 'States before this node could not be told apart, so where the two runs part is not known.');
      const z3Stops = p.by === 'range';
      const noAnswer = S.solver.result && S.solver.result.slow;
      const [adds, what] = assumption(p.point);
      return [
        p.has ? [
          el('h4', {}, z3Stops ? 'Z3\'s path condition' : 'The range solver\'s ranges'),
          p.has.length ? constraintRows(p.has) : el('p', { class: 'note' }, z3Stops ? 'Empty: nothing was assumed before.' : 'None.')] : null,
        p.asked ? [
          el('h4', {}, adds),
          constraintRows([p.asked]),
          el('p', { class: 'sv-answer' }, el('span', { class: 'badge bad' }, noAnswer ? 'unsat, or no answer in 15 s' : 'unsat'),
            p.has && p.has.length ? ' together with the path condition' : ' on its own', `: Z3 does not explore this ${what}.`)] : null,
        p.decided ? el('p', { class: 'note' }, 'Z3 assumes nothing here: its path condition leaves this condition one value.') : null,
        z3Stops && !p.asked && !p.decided && p.has ? el('p', { class: 'note' }, 'Z3 has no such state: what the range solver adds here cannot hold with its path condition' + (noAnswer ? ', or Z3 had no answer in 15 s.' : '.')) : null,
        p.adds && p.adds.length ? [el('h4', {}, `The ${SOLVER[p.by]} adds`), constraintRows(p.adds)] : null,
      ];
    };
    const partTitle = (p) => (p.by === 'range' ? 'Infeasible for Z3' : 'Infeasible for the range solver');
    // In a node's own view, in Z3's graph: the formulas of its state, and which of them this node added.
    const pathCondition = (n) => {
      if (shown !== 'z3' || n.raw) return null;
      const of = (x) => (x && x.state && Array.isArray(x.state.constraints) ? x.state.constraints : []).filter((c) => c && typeof c.symbol === 'string' && typeof c.range === 'string');
      const mine = of(n);
      const before = preds.get(n.id) || [];
      // After a single predecessor: what is not in its state was assumed on the way here.
      const had = before.length === 1 ? new Set(of(byId.get(before[0])).map((c) => c.symbol + '\0' + c.range)) : null;
      return [
        el('h4', {}, `Path condition (${mine.length})`),
        mine.length
          ? mine.map((c) => el('div', { class: 'z3-range' },
              el('div', { class: 'sym mono' }, c.symbol, had && !had.has(c.symbol + '\0' + c.range) ? [' ', el('span', { class: 'badge z3-kept' }, 'added here')] : null),
              el('div', { class: 'mono' }, c.range.replace(/\s+/g, ' '))))
          : el('p', { class: 'note' }, 'Empty: nothing is assumed yet.'),
      ];
    };
    // In a node's own view: what the comparison says of it.
    const solverSection = (id) => {
      const r = solverResult();
      return (r ? r.parts : []).filter((p) => partHere(p).id === id).map((p) => [
        el('h4', {}, p.by === shown ? partTitle(p) : `The ${SOLVER[p.by]} takes one more branch from here`),
        el('div', { class: 'mono z3-point' }, pointText(p.point)),
        partDetails(p)]);
    };
    const showSolver = () => {
      const sv = S.solver;
      const r = sv.result;
      const noZ3 = m.toolchain && m.toolchain.z3 === false;
      const cant = noZ3 ? 'This clang was built without Z3 (LLVM_ENABLE_Z3_SOLVER), so it has no Z3 solver.'
        : eg.trimmed ? ['Only the paths to reports are on screen. Turn off ', el('b', {}, 'only paths to reports'), ' to compare the whole graphs.'] : null;
      const compare = () => { sv.running = other; sv.error = null; post({ type: 'compareSolvers' }); showSolver(); };
      const swap = () => post({ type: 'setSolver', solver: other, compare: !!r });
      const close = () => {
        if (sv.running) post({ type: 'cancelSolvers' });
        sv.open = false;
        solverBtn.classList.remove('active');
        markSolver();
        showNode(null);
      };
      const go = (i) => {
        sv.sel = i;
        sv.toFocus = true;
        showSolver();
      };
      const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
      const time = (ms) => (ms === undefined || ms === null ? '?' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);
      const col = (s) => el('th', {}, s === 'z3' ? 'Z3 solver' : 'Range solver', s === shown ? el('div', { class: 'how' }, 'this graph') : null);
      const row = (name, f, title) => el('tr', { title }, el('td', {}, name), el('td', {}, f(r.runs.range)), el('td', {}, f(r.runs.z3)));
      const places = (by) => {
        const list = r.parts.map((p, i) => [p, i]).filter(([p]) => p.by === by);
        if (!list.length) return null;
        return [
          el('h4', {}, `${partTitle(list[0][0])} (${list.length})`),
          el('ol', { class: 'steps mono sv-parts' }, list.map(([p, i]) => el('li', { class: i === sv.sel ? 'cur' : '', onclick: () => go(i) },
            partHere(p).name || '?', '  ', pointCode(p.point) || p.point.kind,
            el('div', { class: 'how' }, [p.point.location ? `line ${p.point.location.line}` : null, p.nodes !== undefined ? count(p.nodes, 'node') : null,
              p.reports ? count(p.reports, 'report node') : null].filter(Boolean).join(' · '))))),
        ];
      };
      // Same paths, other counts: the states differ, so the nodes are merged and grouped differently.
      const sameNote = (x) => {
        const a = x.runs.range;
        const b = x.runs.z3;
        if (b.exploded > a.exploded) return ' Z3 has more exploded nodes on them. An assumption that changes no range still adds a formula to its state: that can make a node of its own, and can keep two paths apart that meet again for the range solver.';
        if (a.exploded > b.exploded) return ' The range solver has more exploded nodes on them: its state changes where Z3\'s does not.';
        if (a.nodes !== b.nodes) return ' The exploded nodes are the same too. They are grouped differently: a node of the graph is a chain of them with one state, and the two solvers\' states change in other places.';
        return '';
      };
      const sel = r && r.parts[sv.sel];
      const here = sel ? partHere(sel) : null;
      S.selected.egraph = null;
      side.innerHTML = '';
      add(side,
        el('h3', {}, 'Constraint solver'),
        legend([
          [el('b', {}, 'Range solver'), 'one range per symbol, so it cannot relate two expressions'],
          [el('b', {}, 'Z3 solver'), ['the path condition as formulas, and a question to Z3 at every assumption (', el('code', {}, z3Flag), ')']],
        ]),
        r ? null : el('p', { class: 'note' }, 'This graph: ', el('b', {}, SOLVER[shown]), '.'),
        cant ? el('p', { class: 'note' }, cant) : null,
        el('div', { class: 'actions' },
          sv.running
            ? [el('span', { class: 'badge running' }, `clang is running with the ${SOLVER[sv.running]}`), btn('Cancel', () => post({ type: 'cancelSolvers' }))]
            : [
                cant ? null : btn(r ? 'Compare again' : 'Compare', compare, r ? '' : 'primary', `Explore ${m.functionName || 'this function'} once more, with the ${SOLVER[other]}, and line up the two graphs`),
                noZ3 ? null : btn(`Use the ${SOLVER[other]}`, swap, '', shown === 'z3'
                  ? 'Set the range solver for this file and re-run: the graph and its states are then the range solver\'s'
                  : `Add ${z3Flag} to this file's -cc1 flags and re-run: the graph and its states are then Z3's`),
              ],
          btn('Close', close, '', 'Take the marks off the graph')),
        sv.error ? el('p', { class: 'warn' }, sv.error) : null,
        r ? [
          el('table', { class: 'sv-table' },
            el('tr', {}, el('th', {}), col('range'), col('z3')),
            row('Nodes', (x) => x.nodes, 'Nodes of the graph, as this tab counts and draws them'),
            row('Not explored by the other', (x) => x.own, 'Nodes only this solver explores: dashed in its graph'),
            row('Exploded nodes', (x) => x.exploded, 'Program points: a node is a chain of exploded nodes with one state'),
            row('Reports', (x) => x.reports.length, 'Warnings clang printed'),
            r.runs.range.limits.length || r.runs.z3.limits.length ? row('Budget', (x) => (x.limits.length ? el('span', { class: 'warn' }, 'hit ' + x.limits.join(', ')) : 'within')) : null,
            row('Exploration', (x) => time(x.ms), 'Path exploration time, as clang measures it')),
          ['range', 'z3'].map((s) => (r.runs[s].ownReports.length
            ? el('div', { class: 'sv-reports' }, `Only with the ${SOLVER[s]}:`, r.runs[s].ownReports.map((t) => el('div', { class: 'mono' }, t))) : null)),
          r.runs.range.limits.length || r.runs.z3.limits.length ? el('p', { class: 'note' }, 'A run that stops at its budget stops elsewhere with the other solver: part of the difference is that.') : null,
          r.slow ? el('p', { class: 'note' }, 'Z3\'s run took 15 s or more. A question Z3 does not answer in 15 s counts as unsatisfiable.') : null,
          r.ambiguous ? el('p', { class: 'note' }, `${count(r.ambiguous, 'place')} where states could not be told apart: more may differ there.`) : null,
          r.parts.length
            ? [
                view ? legend([
                  'Graph',
                  r.own.length ? [lgBox('sv-own', 'Dashed'), `only the ${SOLVER[shown]} explores it`] : null,
                  [lgBox('sv-first', 'Thick border'), r.parts.some((p) => p.by === shown) ? `start of a branch only the ${SOLVER[shown]} explores` : `the ${SOLVER[other]} takes one more branch from here`],
                ].filter(Boolean)) : null,
                places('range'), places('z3'),
              ]
            : el('p', { class: 'note' }, 'Both solvers explore the same paths.', sameNote(r)),
          sel ? [
            el('h4', {}, 'At ', here.id ? el('span', { class: 'link', title: 'Open this node: its program points and program state', onclick: () => select(here.id, true) }, here.name) : here.name || '?'),
            el('div', { class: 'mono z3-point' }, pointText(sel.point)),
            partDetails(sel)] : null,
        ] : null,
      );
      if (view && view.svg) {
        highlight(view, here && here.id ? 'eg-' + here.id : '', false);
        if (sv.toFocus && here && here.id) view.focus(view.node('eg-' + here.id));
        sv.toFocus = false;
      }
      table.querySelectorAll('tr').forEach((tr) => tr.classList.toggle('sel', !!here && tr.dataset.id === here.id));
    };
    // The walk when one is on, else the node (with none selected: the comparison of the solvers when it is on, else the legend).
    const showCurrent = () => (walkOf() ? showWalk() : showNode(S.selected.egraph));
    // focus: center the node in the graph; toSource: also show its statement in the editor.
    function select(id, focus, toSource) {
      const w = walkOf();
      if (w && id && pathToRoot(w.report).includes(id)) {
        S.egWalk = { report: w.report, at: id };
        showWalk();
      } else {
        if (w) leaveWalk();
        showNode(id);
      }
      if (focus && view) view.focus(view.node('eg-' + id));
      const n = byId.get(id);
      const loc = n && [...n.points].reverse().find((p) => p.location);
      if (loc && toSource) reveal(loc.location);
    }

    const sites = eg.sites || [];
    const showCalls = S.egList === 'calls' && sites.length > 0;
    const filterInput = el('input', { type: 'text', placeholder: showCalls ? 'Filter calls: callee, expression, file…' : 'Filter nodes: id, state id, statement text, kind…', value: S.egFilter });
    const table = el('table', { class: 'mono' });
    const fillNodes = () => {
      const f = S.egFilter.toLowerCase();
      const noted = notedIds('egraph');
      table.innerHTML = '';
      let shown = 0;
      for (const n of eg.nodes) {
        const text = label(n) + ' ' + n.points.map((p) => `${p.kind} ${p.stmt_point_kind || ''} ${p.stmt_kind || ''} ${p.pretty || ''} ${p.tag || ''}`).join(' ');
        if (f && !text.toLowerCase().includes(f)) continue;
        if (focused && S.egOnlyFocus && !focusTag.has(n.id) && !focusState.has(n.id) && !focusReport.has(n.id)) continue;
        if (++shown > 500) {
          table.append(el('tr', {}, el('td', { class: 'note' }, 'More than 500 matches; refine the filter.')));
          break;
        }
        const last = n.points[n.points.length - 1] || {};
        table.append(el('tr', { 'data-id': n.id, class: S.selected.egraph === n.id ? 'sel' : '', onclick: () => select(n.id, true) },
          el('td', {}, label(n), n.hasReport ? ' ⚠' : '', n.isSink ? ' ⊥' : '', focusTag.has(n.id) ? ' ●' : '', focusState.has(n.id) ? ' ◆' : '', noted.has(n.id) ? el('span', { class: 'note-mark', title: 'Has notes' }, ' ✎') : null),
          el('td', {}, `${last.kind || ''} ${last.stmt_point_kind || ''} `, last.pretty ? el('b', {}, String(last.pretty).slice(0, 60)) : null),
        ));
      }
    };
    // Each click on a chip goes to its next node: an inlined call's CallEnter, or the node after a call that was not inlined.
    const cycle = S.egCycle;
    const chip = (key, cls, text, title, ids, go) => el('span', {
      class: 'badge clickable ' + cls, title,
      onclick: (e) => { e.stopPropagation(); cycle[key] = ((cycle[key] ?? -1) + 1) % ids.length; (go || ((id) => select(id, true)))(ids[cycle[key]]); },
    }, ids.length > 1 ? `${text} ×${ids.length}` : text);
    const fillCalls = () => {
      const f = S.egFilter.toLowerCase();
      table.innerHTML = '';
      let shown = 0;
      for (const c of sites) {
        const into = c.inlined.map((i) => frames[i]).filter(Boolean);
        const enters = into.flatMap((fr) => fr.enters.slice(0, 1));
        const ctu = into.some((fr) => fr.foreign);
        if (S.egCallFilter === 'inlined' && !into.length) continue;
        if (S.egCallFilter === 'opaque' && !c.opaque.length) continue;
        if (S.egCallFilter === 'ctu' && !ctu) continue;
        const why = reasons[c.key];
        if (S.egCallFilter === 'gaps' && !(why && !why.info)) continue;
        const name = (why && why.callee) || egCallName(c, into[0]);
        const body = into[0] && into[0].body;
        const text = `${name} ${c.text} ${c.kind} ${c.loc ? c.loc.file : ''} ${body ? body.file : ''} ${why ? why.text : ''}`;
        if (f && !text.toLowerCase().includes(f)) continue;
        shown++;
        const first = enters[0] || c.opaque[0] || c.modeled[0];
        table.append(el('tr', { onclick: () => first && select(first, true) },
          el('td', {},
            enters.length ? chip(c.key + 'i', 'good', 'inlined', 'Inlined: its body is explored inside this graph. Click for its CallEnter node.', enters) : null,
            enters.length && c.opaque.length ? ' ' : '',
            c.opaque.length ? chip(c.key + 'o', 'warn', 'not inlined', 'Evaluated conservatively: the result is a fresh symbol, and what the call could reach is invalidated. Click for the node.', c.opaque) : null,
            c.modeled.length ? chip(c.key + 'm', 'cov-none', 'modeled', 'Neither inlined nor conservative: a checker or the engine itself evaluated it. Click for the node.', c.modeled) : null),
          el('td', {}, el('b', {}, name), ' ', ctuBadge(into[0]), el('span', { class: 'note' }, '  ' + egCallKind(c.kind))),
          el('td', { class: 'note' }, 'in ', egFrameName(frames[c.caller] || frames[0] || {}), c.loc ? [' at ', locLink(c.loc)] : null),
          el('td', { class: why && !why.info ? 'eg-why' : 'note' }, why ? reasonView(why) : body ? ['body ', locLink(body)] : ''),
        ));
      }
      if (!shown) table.append(el('tr', {}, el('td', { class: 'note' }, 'No calls match.')));
    };
    const fillTable = showCalls ? fillCalls : fillNodes;
    filterInput.addEventListener('input', () => { S.egFilter = filterInput.value; fillTable(); });
    fillTable();
    const onlyFocus = el('label', { style: 'white-space:nowrap', title: 'List only the nodes where the focus checker reported, acted or changed its state' },
      el('input', { type: 'checkbox', checked: S.egOnlyFocus || undefined, disabled: !focused || undefined, onchange: (e) => { S.egOnlyFocus = e.target.checked; fillTable(); } }), ' only focused');
    const nInlined = sites.filter((c) => c.inlined.length).length;
    const nOpaque = sites.filter((c) => c.opaque.length).length;
    const nCtu = frames.filter((fr) => fr.foreign).length;
    const nGaps = sites.filter((c) => reasons[c.key] && !reasons[c.key].info).length;
    const callFilter = el('select', { title: 'Which calls to list', onchange: (e) => { S.egCallFilter = e.target.value; fillTable(); } },
      [['all', `all (${sites.length})`], ['inlined', `inlined (${nInlined})`], ['opaque', `not inlined (${nOpaque})`], ['gaps', `never inlined (${nGaps})`], ['ctu', `from another file, CTU (${nCtu})`]]
        .map(([v, t]) => el('option', { value: v, selected: S.egCallFilter === v || undefined }, t)));
    const listMode = (mode, text, title) => el('button', { class: (showCalls ? 'calls' : 'nodes') === mode ? 'active' : '', title, onclick: () => { S.egList = mode; S.egFilter = ''; render(); } }, text);
    const listTabs = sites.length
      ? el('span', { class: 'eg-listtabs' },
          listMode('nodes', 'Nodes', 'Every node of the graph'),
          listMode('calls', `Calls (${sites.length})`, `${nInlined} inlined${nCtu ? ` (${nCtu} from another file by CTU)` : ''}, ${nOpaque} not inlined`))
      : null;
    const listBox = el('div', { class: 'eg-listbox' },
      el('div', { class: 'toolbar', style: 'padding:4px 8px;margin:0;flex-wrap:nowrap' }, listTabs, filterInput, showCalls ? callFilter : onlyFocus),
      el('div', { class: 'eg-list' + (showCalls ? ' calls' : '') }, table));
    // Every report node, the focus checker's first. Going to one makes its checker the focus, so it is red.
    const reportNodes = eg.nodes.filter((n) => n.hasReport).sort((a, b) => focusReport.has(b.id) - focusReport.has(a.id));
    const reportText = (n) => {
      const p = [...n.points].reverse().find((x) => x.has_report) || n.points[n.points.length - 1] || {};
      const loc = (p.location || ([...n.points].reverse().find((x) => x.location) || {}).location);
      return [label(n), (reportBy[n.id] || [])[0] || '', p.pretty ? String(p.pretty).replace(/\s+/g, ' ').slice(0, 40) : '', loc ? `${shortLoc(loc.file)}:${loc.line}` : ''].filter(Boolean).join('  ·  ');
    };
    const toReport = (id, withPath = true) => {
      if (focusOnReport(m, id)) return gotoEGraphNode(id, withPath);
      select(id, true);
      if (withPath) {
        S.egPathFor = id;
        markPath(id);
      }
    };
    const reportPicker = el('select', {
      class: 'eg-reports', title: 'Go to a node that has a bug report, make its checker the focus checker and highlight its path from the root',
      onchange: (e) => {
        const id = e.target.value;
        e.target.value = '';
        if (id) toReport(id);
      },
    }, el('option', { value: '' }, `Report nodes (${reportNodes.length})`), reportNodes.map((n) => el('option', { value: n.id }, reportText(n) + (droppedAt[n.id] ? '  ·  not emitted' : ''))));
    // The focus list: checkers with reports first. One that only reports (unix.Malloc, whose modeling part makes the nodes) has no ● or ◆.
    const reportCount = {};
    for (const names of Object.values(reportBy)) for (const name of names) reportCount[name] = (reportCount[name] || 0) + 1;
    const focusOptions = [...new Set([...eg.actors.map((a) => a.name), ...Object.keys(reportCount)])]
      .map((name, i) => ({ name, i, reports: reportCount[name] || 0, actor: eg.actors.find((a) => a.name === name) }))
      .sort((a, b) => b.reports - a.reports || a.i - b.i);
    const focusText = (o) => `${o.name} (${[o.reports ? `${o.reports}⚠` : '', o.actor ? `${o.actor.taggedNodes}● ${o.actor.stateChanges}◆` : ''].filter(Boolean).join(' ')})`;
    // Paths the analyzer gave up on: a loop bound, a throw, a statement it does not model.
    const cut = Object.keys(pathEnds).filter((id) => !pathEnds[id].info);
    const cutLabels = [...new Set(cut.map((id) => pathEnds[id].label))];
    const lost = droppedReports(m);
    const solverBtn = btn('Constraint solver', () => {
      S.solver.open = true;
      solverBtn.classList.add('active');
      if (walkOf()) leaveWalk();
      markSolver();
      showNode(null);
    }, S.solver.open ? 'active' : '', `Compare the range solver with Z3 as the solver (${z3Flag}) on this function`);
    const toolbar = el('div', { class: 'subtabs' },
      el('label', { title: 'Color the nodes where this checker reported a bug (⚠, red), made a transition (●, blue) or changed its own state (◆, purple)' }, 'Focus checker ',
        el('select', { onchange: (e) => { S.focusActor = e.target.value; render(); } },
          el('option', { value: '' }, '(none)'),
          focusOptions.map((o) => el('option', { value: o.name, selected: o.name === S.focusActor || undefined }, focusText(o))))),
      el('label', { title: 'Re-run with -trim-egraph: keep only the paths that lead to bug reports' },
        el('input', { type: 'checkbox', checked: eg.trimmed || undefined, onchange: (e) => post({ type: 'setTrim', value: e.target.checked }) }), ' only paths to reports'),
      m.egraphDefault ? el('label', { title: 'csaInspector.generateExplodedGraph is on: every function opened gets its exploded graph. Untick to generate one only when asked.' },
        el('input', { type: 'checkbox', checked: true, onchange: () => post({ type: 'setEgraphDefault', value: false }) }), ' generate for every function') : null,
      reportNodes.length ? reportPicker : null,
      nGaps ? el('span', { class: 'badge warn clickable', title: 'Calls the analyzer never inlined in this graph: their results are unknown values. Click for the list, with the reason and the option that changes it.',
        onclick: () => { S.egList = 'calls'; S.egCallFilter = 'gaps'; S.egFilter = ''; render(); } }, `${nGaps} call${nGaps === 1 ? '' : 's'} not inlined`) : null,
      cut.length ? chip('cut', 'warn', cut.length === 1 ? 'path cut short' : 'paths cut short',
        `Paths the analyzer gave up on: ${cutLabels.join(', ')}. Click to go through their last nodes.`, cut) : null,
      lost.length ? chip('lost', 'warn', lost.length === 1 ? 'report not emitted' : 'reports not emitted',
        'Found on a path, but clang printed no warning. Click for the node and the reason.', lost.map((g) => g[0].node), (id) => toReport(id, false)) : null,
      eg.unloadedBytes ? null : solverBtn,
      shown === 'z3' ? el('span', { class: 'badge set', title: `This run had ${z3Flag}: every assumption was a question to Z3, and the states list formulas where the range solver has ranges` }, 'explored with Z3') : null,
    );

    let graphArea;
    const lowerBudget = eg.drawLimit ? btn(`Re-run with max-nodes=${eg.drawLimit}`, () => post({ type: 'setFileOption', option: 'max-nodes', value: String(eg.drawLimit) }), 'primary') : null;
    if (eg.unloadedBytes) {
      graphArea = el('div', { class: 'pane' },
        el('p', { class: 'warn' }, `The exploded graph has ${eg.nodeCount.toLocaleString()} nodes (${(eg.unloadedBytes / 2 ** 20).toFixed(0)} MB of dot), too many to load. Lower the node budget for this file, or keep only paths to reports.`),
        el('div', { class: 'toolbar' }, lowerBudget));
    } else if (eg.tooLarge) {
      graphArea = el('div', { class: 'pane' },
        el('p', { class: 'warn' }, `The exploded graph has ${eg.nodeCount} nodes, more than csaInspector.maxExplodedGraphNodes. Use the node list below, keep only paths to reports, or lower max-nodes.`),
        el('div', { class: 'toolbar' }, lowerBudget));
    } else {
      view = graphView(eg.dot, {
        layoutKey: 'egraph',
        onClick: (id) => select(id.replace(/^eg-/, ''), false),
        onDblClick: (id) => select(id.replace(/^eg-/, ''), true, true),
        // The selection goes, and with it the path drawn to it.
        onBlank: () => {
          if (!S.selected.egraph && !S.egPathFor && !S.egWalk) return;
          S.egPathFor = null;
          S.egWalk = null;
          view.nodes().forEach((g) => g.classList.remove('onpath', 'z3-keep', 'z3-ahead'));
          showNode(null);
        },
        onReady: () => {
          applyFocus();
          boldCode();
          markNotes(view, 'egraph');
          markSolver();
          if (S.egPathFor) markPath(S.egPathFor);
          if (walkOf() || S.selected.egraph || S.solver.open) showCurrent();
          const target = S.egFocusPending && (S.selected.egraph || S.egPathFor);
          if (target) view.focus(view.node('eg-' + target));
          S.egFocusPending = false;
        },
      });
      graphArea = view.wrap;
    }
    S.notesRefresh = () => { markNotes(view, 'egraph'); fillTable(); showCurrent(); };
    S.z3Refresh = () => { if (walkOf()) showWalk(); };
    S.solverRefresh = () => { markSolver(); if (!walkOf()) showCurrent(); };
    showCurrent();
    if (eg.unloadedBytes) {
      return el('div', { class: 'col' }, toolbar, graphArea);
    }
    const listHandle = splitter('y', 'egraph:list', listBox, Math.round(window.innerHeight * 0.3));
    return splitView('egraph', el('div', { class: 'col' }, toolbar, graphArea, listHandle, listBox), side, !eg.tooLarge);
  }

  // ---------- shared helpers for checker views ----------
  // A frame's function: the name clang's stack gives it, or what its call says.
  function egFrameName(f) {
    if (f.callee) return f.callee;
    const c = f.call;
    if (!c) return '(call)';
    if (c.kind === 'destructor' || c.kind === 'implicit call') return c.text;
    if (/Construct|TemporaryObject|InheritedCtor/.test(c.kind)) return '(constructor)';
    return c.text || '(call)';
  }
  const CALL_KINDS = { CallExpr: 'call', CXXMemberCallExpr: 'method call', CXXOperatorCallExpr: 'operator call', CXXConstructExpr: 'constructor', CXXTemporaryObjectExpr: 'constructor', CXXInheritedCtorInitExpr: 'constructor', CXXNewExpr: 'operator new', CXXDeleteExpr: 'operator delete', ObjCMessageExpr: 'message' };
  const egCallKind = (k) => CALL_KINDS[k] || k;
  // What a call site is called in the list: the callee when a frame names it, else the expression.
  function egCallName(c, frame) {
    const ctor = /Construct|TemporaryObject|InheritedCtor/.test(c.kind);
    if (frame && frame.callee) return ctor ? `${frame.callee}(${c.text})` : frame.callee;
    // No frame and no reason names the class: in brackets, not a function of that name.
    if (ctor) return c.text ? `(constructor) ${c.text}` : '(constructor)';
    return c.text || egCallKind(c.kind);
  }
  function egLabel(n) {
    const ids = n.points.map((p) => p.node_id).filter((x) => x !== undefined);
    return `#${ids[0] ?? '?'}  state ${n.stateId ?? '?'}`;
  }
  function stateOwners(n) {
    const cm = n && n.state && n.state.checker_messages;
    return Array.isArray(cm) ? cm : [];
  }
  /** The exploded-graph node that emitted a report: has_report and the same source line. */
  function findReportNode(m, r) {
    if (!m.egraph) return null;
    const base = (f) => (f || '').replace(/^.*[\\/]/, '');
    const hit = (n, strict) => n.points.some((p) => p.has_report && p.location && p.location.line === r.line && (!strict || base(p.location.file) === base(r.file)));
    const cands = m.egraph.nodes.filter((n) => n.hasReport);
    return cands.find((n) => hit(n, true)) || cands.find((n) => hit(n, false)) ||
      cands.find((n) => n.points.some((p) => p.location && p.location.line === r.line)) || null;
  }
  /** Blocks of the inspected function no path of the exploded graph entered, entry side first. */
  function unreachedBlocks(m) {
    const cov = m.cfg && m.egraph && m.egraph.coverage;
    if (!cov) return [];
    const reached = new Set(cov.reached);
    return m.cfg.blocks.map((b) => b.id).filter((id) => !reached.has(id)).sort((a, b) => b - a);
  }
  /** Reports clang printed no warning for, one group per bug (several nodes can carry the same one). */
  function droppedReports(m) {
    const groups = new Map();
    for (const d of (m.egraph && m.egraph.dropped) || []) {
      const key = `${d.checker}@${d.loc ? `${d.loc.file}:${d.loc.line}:${d.loc.column}` : d.node}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(d);
    }
    return [...groups.values()];
  }
  /** Buttons for analyzer options to try: each list is one choice, set for this file, then the run repeats. */
  function fixButtons(fixes, tab) {
    return (fixes || []).map((opts) => btn('Set ' + opts.map((o) => optSet(o.option, o.value.length > 28 ? '…' + o.value.slice(-26) : o.value)).join(', '),
      (e) => { e.stopPropagation(); post({ type: 'setFileOptions', options: Object.fromEntries(opts.map((o) => [o.option, o.value])), tab }); },
      'small', 'Set for this file and re-run'));
  }
  // Why a call was not inlined, with the options that change it: set for this file, then re-run and come back to `tab`.
  function callReasonView(r, tab) {
    const at = (loc) => link(locText(loc), (e) => { e.stopPropagation(); reveal(loc); });
    return [r.text, (r.links || []).map((l) => [' ', at(l)]), ' ',
      r.fixes && r.fixes.length ? fixButtons([r.fixes], tab) : null,
      r.action === 'buildCtu' ? btn('Build CTU index', (e) => { e.stopPropagation(); post({ type: 'buildCtu' }); }, 'small') : null];
  }
  function gotoEGraphNode(id, withPath) {
    S.selected.egraph = id;
    S.egPathFor = withPath ? id : null;
    S.egFocusPending = true;
    S.tab = 'egraph';
    render();
  }
  /** Make the checker of a report node the focus checker, so that the node is red. True when the focus changed. */
  function focusOnReport(m, id, prefer) {
    const by = ((m.egraph && m.egraph.reportBy) || {})[id] || [];
    if (!by.length || by.includes(S.focusActor)) return false;
    S.focusActor = prefer && by.includes(prefer) ? prefer : by[0];
    return true;
  }
  function gotoReportNode(m, id, prefer) {
    focusOnReport(m, id, prefer);
    gotoEGraphNode(id, true);
  }
  const locText = (l) => `${shortLoc(l.file)}:${l.line}:${l.column}`;

  // ---------- Reports ----------
  function tabReports(m) {
    const reports = m.reports || [];
    const side = el('div', { class: 'side' });
    const list = el('div', { class: 'pane' });
    const st = m.stats || [];
    const tu = !m.functionName;
    S.report.idx = Math.min(S.report.idx, Math.max(0, reports.length - 1));
    // The function a TU report is opened in: where its analysis starts (a callee inlined into it is not analyzed alone).
    const openFn = (r) => post({ type: 'drill', name: r.entry || r.function, functions: m.functions, tab: 'reports', focusReport: { line: r.line, column: r.column, checker: r.checker } });
    const fnOf = (r) => r.entry && r.function && r.entry !== r.function ? `${r.function} ← ${r.entry}` : r.entry || r.function || '';

    const showReport = () => {
      side.innerHTML = '';
      const r = reports[S.report.idx];
      if (!r) {
        add(side, el('p', { class: 'note' }, tu && m.tuFailure ? 'Nothing to show: the run of this TU failed (left).' :
          'No reports for this function. Enable checkers in the Checkers tab, or add clang_analyzer_* calls (Debug checkers tab → debug.ExprInspection).'));
        return;
      }
      const node = tu ? null : findReportNode(m, r);
      const step = (i) => {
        S.report.step = i;
        const n = r.path[i];
        if (n) reveal(n);
        showReport();
      };
      add(side,
        el('h3', { class: 'msg' }, foldedMsg(r.message, 'side')),
        el('div', { class: 'note mono' }, r.checker || r.severity, ' · ', link(locText(r), () => reveal(r))),
        tu && (r.entry || r.function) ? el('p', { class: 'note' }, 'In ', el('b', { class: 'mono' }, r.function || r.entry),
          r.entry && r.entry !== r.function ? [', inlined into ', el('b', { class: 'mono' }, r.entry), ', where the analysis of this path starts'] : null, '.') : null,
        el('div', { class: 'actions' },
          tu && (r.entry || r.function) ? btn('Inspect ' + (r.entry || r.function), () => openFn(r), 'primary', 'Open the function in the Inspector: its CFG, liveness, dominators and this report (exploded graph on request)') : null,
          btn('◀ Prev step', () => step(Math.max(0, S.report.step - 1)), '', 'Previous step of the bug path (moves the editor)'),
          btn('Next step ▶', () => step(Math.min(r.path.length - 1, S.report.step + 1)), tu ? '' : 'primary', 'Next step of the bug path (moves the editor)'),
          tu ? null : node ? btn('Show in exploded graph', () => gotoReportNode(m, node.id, r.checker), '', 'Select the node that emitted this report and highlight a path to it from the root') :
            el('span', { class: 'note', title: m.egraphOff ? 'The exploded graph is not generated (Exploded graph tab: Generate for this function)' : 'No node with has_report on this line (graph trimmed, too large, or report not path-sensitive)' }, m.egraphOff ? 'no exploded graph' : 'no report node found'),
        ),
        el('h4', {}, r.path.length ? `Bug path (${r.path.length} steps)` : 'No path notes'),
        el('ol', { class: 'steps mono' }, r.path.map((n, i) =>
          el('li', { class: i === S.report.step ? 'cur' : '', onclick: () => step(i) },
            el('span', { class: 'link' }, locText(n)), ' ', foldedMsg(n.message, 'step')))),
      );
    };

    const byChecker = new Map();
    for (const r of reports) byChecker.set(r.checker || r.severity, (byChecker.get(r.checker || r.severity) || 0) + 1);
    add(list,
      tu
        ? el('p', { class: 'note' }, 'Reports of every function of this TU, from one run with the checkers of the ', link('Checkers tab', () => { S.tab = 'checkers'; render(); }),
            ' (no exploded graph). Pick a report, then ', el('b', {}, 'Inspect'), ' its function for the CFG, liveness and the rest. They are also in the Problems view and in the CSA Reports view of the Explorer.')
        : el('p', { class: 'note' }, 'Reports from the path-sensitive run, each with the path the analyzer took to it. They are also in the Problems view, with the path as related information.'),
      byChecker.size ? el('div', { class: 'toolbar' }, [...byChecker].map(([k, v]) => el('span', { class: 'badge' }, `${k}: ${v}`))) : null,
      reports.length
        ? el('table', { class: 'reports' },
            el('tr', {}, el('th', {}, 'Location'), tu ? el('th', {}, 'Function') : null, el('th', {}, 'Message'), el('th', {}, 'Checker'), el('th', {}, 'Steps'), tu ? el('th', {}, '') : null),
            reports.map((r, i) => el('tr', { class: i === S.report.idx ? 'sel' : '', onclick: () => { S.report = { idx: i, step: -1 }; render(); }, ondblclick: tu && (r.entry || r.function) ? () => openFn(r) : undefined },
              el('td', { class: 'mono' }, locText(r)),
              tu ? el('td', { class: 'mono', title: r.entry && r.entry !== r.function ? `The bug is in ${r.function}; the analysis that found it starts in ${r.entry}` : '' }, fnOf(r)) : null,
              el('td', { class: 'mono' }, foldedMsg(r.message, 'table')),
              el('td', { class: 'mono note' }, r.checker || ''),
              el('td', { class: 'mono note' }, String(r.path.length)),
              tu ? el('td', {}, r.entry || r.function ? btn('Inspect', (e) => { e.stopPropagation(); openFn(r); }, 'small', 'Open ' + (r.entry || r.function) + ' in the Inspector') : null) : null)))
        : tu && m.tuFailure
          ? el('p', { class: 'eg-why' }, 'No reports: the run of this TU failed. ', el('b', {}, m.tuFailure), '. ', link('Raw output', () => { S.tab = 'raw'; render(); }))
          : el('p', {}, tu ? ['No reports in this TU with these checkers. Try a preset in the ', link('Checkers tab', () => { S.tab = 'checkers'; render(); }), '.'] : 'No reports.'),
      droppedReports(m).length ? [el('h3', {}, `Found but not emitted (${droppedReports(m).length})`),
        el('p', { class: 'note' }, 'A node of the exploded graph carries the report, but clang printed no warning for it.'),
        el('table', { class: 'reports' },
          el('tr', {}, el('th', {}, 'Location'), el('th', {}, 'Checker'), el('th', {}, 'Why')),
          droppedReports(m).map(([d]) => el('tr', { onclick: () => gotoReportNode(m, d.node) },
            el('td', { class: 'mono' }, d.loc ? link(locText(d.loc), (e) => { e.stopPropagation(); reveal(d.loc); }) : '—'),
            el('td', { class: 'mono note' }, d.checker || ''),
            el('td', { class: 'eg-why' }, d.text, fixButtons(d.fixes, 'reports')))))] : null,
      // Of a TU only the functions the analyzer gave up on: the rest were explored within budget.
      (tu ? st.filter((x) => x.budgetHit) : st).length ? [el('h3', {}, tu ? `Functions cut short by the budget (${st.filter((x) => x.budgetHit).length} of the ${st.length} analyzed on their own, debug.Stats)` : 'Analysis statistics (debug.Stats)'),
        tu ? budgetNote(m, st.filter((x) => x.budgetHit)) : null,
        el('table', {}, el('tr', {}, el('th', {}, 'Function'), el('th', {}, 'CFG blocks'), el('th', {}, 'Not reached'), el('th', {}, 'Budget'), el('th', {}, 'Gave up at')),
          // Of a TU, the functions with code never reached first: theirs is the coverage that is missing.
          (tu ? st.filter((x) => x.budgetHit).map((x, i) => [x, i]).sort(([a, i], [b, j]) => b.unreachableBlocks - a.unreachableBlocks || i - j).map(([x]) => x) : st).map((x) => el('tr', {},
            el('td', { class: 'mono' }, tu ? link(x.function, () => post({ type: 'drill', name: x.function, functions: m.functions, tab: 'cfg' })) : x.function), el('td', {}, String(x.totalBlocks)),
            el('td', { class: x.unreachableBlocks ? 'warn' : '' }, String(x.unreachableBlocks)),
            // A limit hit while every block was reached costs paths, not code: no warning colour for it.
            el('td', { class: x.budgetHit ? (x.unreachableBlocks || !tu ? 'warn' : 'note') : '', title: budgetTitle(x) },
              [!x.emptyWorkList ? 'max-nodes ran out' : null, x.exhausted ? 'block visit limit' : null].filter(Boolean).join(', ') || 'ok'),
            el('td', { class: 'mono' }, x.sinkPoints.length ? x.sinkPoints.map((p) => [link(locText(p), () => reveal(p)), ' ']) : '—'))))] : null,
      (m.printStates || []).length ? [el('h3', {}, `clang_analyzer_printState() output (${m.printStates.length})`),
        m.printStates.map((ps, i) => el('div', { class: 'json-tree' }, el('div', { class: 'note' }, `call #${i + 1}`), jsonTree(ps, undefined, i === 0)))] : null,
    );
    showReport();
    return splitView('reports', list, side, false);
  }

  // What a budget limit did to a function (debug.Stats), for the Budget cell.
  function budgetTitle(x) {
    return [
      !x.emptyWorkList ? 'max-nodes ran out: the exploded graph reached its node limit with paths still to explore.' : null,
      x.exhausted ? 'Block visit limit: a path entered a block more than -analyzer-max-loop times (another pass around a loop) and was dropped there.' : null,
      x.budgetHit ? (x.unreachableBlocks ? `${x.unreachableBlocks} of the ${x.totalBlocks} blocks were never reached: a bug there goes unreported.` : 'Every block was reached: the limit only cut paths, such as more passes around a loop.') : null,
    ].filter(Boolean).join('\n');
  }

  // Over the functions of a TU that a budget cut short: which of them lost code, and what gets clang to it.
  function budgetNote(m, cut) {
    const lost = cut.filter((x) => x.unreachableBlocks > 0).sort((a, b) => b.unreachableBlocks - a.unreachableBlocks);
    const eff = (m.options && m.options.effective && m.options.effective.analyzerConfig) || {};
    const widened = eff['widen-loops'] === 'true';
    const maxLoop = Number(eff['-analyzer-max-loop'] || 4);
    const reachedAll = cut.length - lost.length;
    const all = 'the limit only cut paths through them, such as more passes around a loop, so their reports stand';
    if (!lost.length) {
      return el('p', { class: 'note' }, `Each of these reached every one of its blocks (Not reached is 0): ${all}.`);
    }
    const named = lost.slice(0, 3).map((x, i) => `${x.function} (${x.unreachableBlocks} of ${x.totalBlocks}${i ? '' : ' blocks'})`).join(', ') + (lost.length > 3 ? `, and ${lost.length - 3} more` : '');
    return [
      el('p', { class: 'note' },
        `${lost.length === 1 ? 'One function never reached part of its code' : `${lost.length} functions never reached part of their code`}, so a bug there can go unreported: ${named}.`,
        reachedAll ? ` The other ${reachedAll} reached every block: ${all}.` : ''),
      el('p', { class: 'note' }, widened
        ? 'widen-loops is on: raise max-nodes in Options to reach more of them.'
        : [`widen-loops lets clang go past a loop instead of dropping the path there, which also saves the nodes that more passes would take. ${maxLoop > 4 ? `clang widens a loop once it reaches -analyzer-max-loop passes, so it saves more at the default of 4 than at ${maxLoop}. ` : ''}It can add a few false positives, since what the loop changes becomes unknown. `,
          link('Open widen-loops', () => openOptions(m, 'widen-loops'))]),
    ];
  }

  // ---------- Checkers ----------
  /** The package a checker is listed under: core, unix, alpha.core, debug. */
  function checkerPackage(name) {
    const p = name.split('.');
    return p[0] === 'alpha' && p.length > 2 ? 'alpha.' + p[1] : p[0];
  }
  /** The entry of the run that turns a checker (or a package) on: itself, or a package it is in. */
  const checkerVia = (draft, name) => draft.find((e) => e === name || name.startsWith(e + '.'));

  /**
   * Every checker this clang has, to browse and tick: a list that opens under the
   * field, one folding group per package, each checker with clang's one-line
   * description. A tick changes `draft` in place and calls `changed`. `noWhole`
   * are the packages that can't be added as a whole (debug: some of its checkers
   * must never run).
   */
  function checkerPicker(all, draft, noWhole, changed) {
    const groups = new Map();
    for (const c of all) {
      const pkg = checkerPackage(c.name);
      if (!groups.has(pkg)) groups.set(pkg, []);
      groups.get(pkg).push(c);
    }
    // Stable packages, then alpha, then the packages of developer checkers only (debug, apiModeling).
    const rank = ([pkg, cs]) => (cs.every((c) => c.group === 'developer') ? 2 : pkg.startsWith('alpha') ? 1 : 0);
    const ordered = [...groups].sort((x, y) => rank(x) - rank(y) || x[0].localeCompare(y[0]));

    const heads = [];
    const sync = () => {
      for (const h of heads) {
        let on = 0;
        for (const r of h.rows) {
          const via = checkerVia(draft, r.c.name);
          const fixed = !!via && (via !== r.c.name || via === 'debug.Stats');
          if (via) on++;
          r.box.checked = !!via;
          r.box.disabled = fixed;
          r.row.classList.toggle('fixed', fixed);
          r.row.title = !fixed ? r.c.description
            : via === 'debug.Stats' ? 'Added automatically; turn off with csaInspector.collectStats'
              : `On with the package ${via}. Remove ${via} to pick its checkers one by one.`;
        }
        h.count.textContent = on ? `${on} of ${h.rows.length} on` : String(h.rows.length);
        h.count.classList.toggle('on', on > 0);
        if (h.box) {
          const via = checkerVia(draft, h.pkg);
          h.box.checked = !!via;
          h.box.indeterminate = !via && on > 0;
          h.box.disabled = !!via && via !== h.pkg;
        }
      }
    };
    const set = (name, on) => {
      const i = draft.indexOf(name);
      if (on && i < 0) draft.push(name);
      if (!on && i >= 0) draft.splice(i, 1);
    };
    const tick = (name, on) => { set(name, on); sync(); changed(); };
    const tickPackage = (pkg, on) => {
      // The package turns all of its checkers on: the ones ticked one by one go.
      for (let i = draft.length - 1; i >= 0; i--) {
        if (draft[i] === pkg || draft[i].startsWith(pkg + '.')) draft.splice(i, 1);
      }
      tick(pkg, on);
    };

    const none = el('div', { class: 'note ck-none', hidden: true }, 'No checker matches. Enter adds it as typed.');
    const list = el('div', { class: 'ck-list', hidden: !S.checkerOpen, onscroll: (e) => { S.checkerScroll = e.currentTarget.scrollTop; } },
      ordered.map(([pkg, cs]) => {
        const developerOnly = cs.every((c) => c.group === 'developer');
        const h = { pkg, rows: [], count: el('span', { class: 'ck-count' }) };
        h.box = noWhole.has(pkg) ? null : el('input', {
          type: 'checkbox', title: `The whole package: -analyzer-checker=${pkg}`,
          onchange: (e) => tickPackage(pkg, e.currentTarget.checked),
        });
        h.details = el('details', {
          ontoggle: (e) => { if (!S.checkerSearch.trim()) S.checkerFold[pkg] = e.currentTarget.open; },
        }, el('summary', {}, h.box, el('span', { class: 'mono' }, pkg), h.count),
          cs.map((c) => {
            const box = el('input', { type: 'checkbox', onchange: (e) => tick(c.name, e.currentTarget.checked) });
            const row = el('label', { class: 'ck-row' }, box, el('span', { class: 'mono' }, c.name),
              c.group === 'developer' && !developerOnly ? el('span', { class: 'badge' }, 'developer') : null,
              el('span', { class: 'ck-desc' }, c.description));
            h.rows.push({ c, box, row });
            return row;
          }));
        // Open at first: the packages with a checker ticked one by one.
        if (S.checkerFold[pkg] === undefined) S.checkerFold[pkg] = cs.some((c) => c.name !== 'debug.Stats' && draft.includes(c.name));
        heads.push(h);
        return h.details;
      }), none);

    const filter = () => {
      const q = S.checkerSearch.toLowerCase().trim();
      let shown = 0;
      for (const h of heads) {
        let n = 0;
        for (const r of h.rows) {
          const hit = !q || (r.c.name + ' ' + r.c.description).toLowerCase().includes(q);
          r.row.hidden = !hit;
          if (hit) n++;
        }
        shown += n;
        h.details.hidden = !n;
        // While filtering, every package with a match is open; otherwise as it was left.
        h.details.open = q ? n > 0 : !!S.checkerFold[h.pkg];
      }
      none.hidden = shown > 0;
      return shown;
    };

    const caret = btn('', () => open(!S.checkerOpen), 'ck-caret', 'Show or hide the list of checkers');
    function open(on) {
      S.checkerOpen = on;
      list.hidden = !on;
      caret.textContent = on ? 'Hide list ▴' : 'Browse ▾';
    }
    const search = el('input', {
      type: 'text', spellcheck: false, value: S.checkerSearch,
      placeholder: `Add checkers: browse the list, or type to filter (${all.length} in this clang)…`,
      onfocus: () => open(true),
      onclick: () => open(true),
      oninput: (e) => { S.checkerSearch = e.currentTarget.value; open(true); filter(); },
      onkeydown: (e) => {
        if (e.key === 'Escape') { open(false); return; }
        const q = e.currentTarget.value.trim();
        if (e.key !== 'Enter' || !q) return;
        const hits = heads.flatMap((h) => h.rows).filter((r) => !r.row.hidden);
        const exact = all.some((c) => c.name === q);
        const isPackage = !exact && all.some((c) => c.name.startsWith(q + '.'));
        if (isPackage && [...noWhole].some((p) => p === q || p.startsWith(q + '.'))) return;
        // A full name or a package as typed, the only match, or a name this clang's list doesn't have (a plugin's).
        const name = exact || isPackage || !hits.length ? q : hits.length === 1 ? hits[0].c.name : undefined;
        if (!name) return;
        if (isPackage) tickPackage(name, true); else tick(name, true);
        S.checkerSearch = e.currentTarget.value = '';
        filter();
      },
    });
    open(!!S.checkerOpen);
    filter();
    sync();
    // After a re-render the list is where it was.
    setTimeout(() => { list.scrollTop = S.checkerScroll || 0; }, 0);
    return { node: el('div', { class: 'ck-pick' }, el('div', { class: 'ck-field' }, search, caret), list), sync };
  }

  function tabCheckers(m) {
    const neverRun = new Set(((m.catalog && m.catalog.debug) || []).filter((d) => d.coverage === 'replaced' || d.coverage === 'none').map((d) => d.name));
    const all = ((m.catalog && m.catalog.all) || []).filter((c) => !neverRun.has(c.name));
    if (!S.checkerDraft) S.checkerDraft = [...m.pathCheckers];
    const draft = S.checkerDraft;
    // Chips and buttons are repainted in place when a tick changes the draft:
    // the list under the field is not rebuilt, so it keeps its scroll position.
    const chips = el('div', { class: 'chips' });
    const actions = el('div', { class: 'toolbar', style: 'margin-top:6px' });
    const presetBar = el('div', { class: 'toolbar presets' });
    const picker = checkerPicker(all, draft, new Set([...neverRun].map(checkerPackage)), () => paint());
    const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
    // A preset replaces the checkers one click: the debug ones already there stay (debug.Stats, debug.ExprInspection).
    const applyPreset = (p) => {
      const keep = draft.filter((c) => c.startsWith('debug.'));
      draft.splice(0, draft.length, ...p.checkers, ...keep.filter((c) => !p.checkers.includes(c)));
      picker.sync();
      paint();
    };
    function paint() {
      const changed = JSON.stringify(draft) !== JSON.stringify(m.pathCheckers);
      const presets = (m.catalog && m.catalog.presets) || [];
      presetBar.innerHTML = '';
      add(presetBar, presets.length ? el('span', { class: 'note' }, 'Presets:') : null,
        presets.map((p) => btn(p.label, () => applyPreset(p), sameSet(draft.filter((c) => !c.startsWith('debug.')), p.checkers) ? 'small on' : 'small', p.description + '\n\n' + p.checkers.join(', '))));
      chips.innerHTML = '';
      add(chips, draft.map((c) =>
        el('span', { class: 'chip mono' }, c, c === 'debug.Stats'
          ? el('span', { class: 'note', title: 'Added automatically; turn off with csaInspector.collectStats' }, ' auto')
          : el('span', { class: 'x', title: 'Remove', onclick: () => { draft.splice(draft.indexOf(c), 1); picker.sync(); paint(); } }, '×'))));
      actions.innerHTML = '';
      const list = draft.filter((c) => c !== 'debug.Stats');
      add(actions,
        btn('Save for this file & re-run', () => { post({ type: 'setPathCheckers', checkers: list, tab: m.functionName ? 'checkers' : 'reports' }); S.checkerDraft = null; }, changed ? 'primary' : ''),
        btn('Save for the project & re-run', () => { post({ type: 'setPathCheckers', checkers: list, scope: 'defaults', tab: m.functionName ? 'checkers' : 'reports' }); S.checkerDraft = null; }, '',
          'Every file without a list of its own uses these checkers (the project defaults in .vscode/csa-inspector.json): a project run, the TU view, each function. This file\'s own list goes.'),
        btn('Reset to default', () => { post({ type: 'setPathCheckers', checkers: [], tab: 'checkers' }); S.checkerDraft = null; }, '', 'Drop this file\'s list: the project defaults, else csaInspector.pathSensitiveCheckers'),
        // A preset or a tick is a draft: nothing runs with it, a project scan included, until it is saved.
        changed ? el('p', { class: 'warn unsaved-checkers' }, 'Not saved: this file and Analyze project still run with the saved list (', String(m.pathCheckers.filter((c) => c !== 'debug.Stats').length), ' checkers). Save to use this one.') : null);
    }
    paint();

    const actors = m.egraph ? m.egraph.actors : [];
    if (!S.actorSel && actors.length) S.actorSel = actors[0].name;
    const actor = actors.find((a) => a.name === S.actorSel);
    const reportsOf = (name) => (m.reports || []).filter((r) => r.checker === name);

    const timeline = el('div', { class: 'side wide' });
    if (actor) {
      const reps = reportsOf(actor.name);
      add(timeline,
        el('h3', { class: 'mono' }, actor.name),
        el('p', { class: 'note' }, `${actor.taggedNodes} ● · ${actor.stateChanges} ◆ · ${reps.length} report${reps.length === 1 ? '' : 's'}`),
        el('div', { class: 'actions' }, btn('Focus in exploded graph', () => { S.focusActor = actor.name; S.tab = 'egraph'; render(); }, 'primary')),
        reps.length ? [el('h4', {}, 'Reports'), reps.map((r) => el('div', { class: 'mono' }, link(locText(r), () => { S.report = { idx: m.reports.indexOf(r), step: -1 }; S.tab = 'reports'; render(); }), ' ', foldedMsg(r.message, 'fn')))] : null,
        takesPartInTaint(m, actor.name) ? [taintSection(m), taintRulesSection(m)] : null,
        el('h4', {}, `Timeline (${actor.events.length})`),
        el('ol', { class: 'timeline mono' }, actor.events.slice(0, 400).map((e) =>
          el('li', { class: e.kind },
            el('span', { class: 'link', onclick: () => gotoEGraphNode(e.nodeId, true) }, (e.kind === 'tag' ? '● ' : '◆ ') + '#' + e.order),
            e.location ? [' ', link(locText(e.location), () => reveal(e.location))] : null,
            ' ', e.detail,
            e.kind === 'state' ? diffView(e.before || [], e.after || []) : null))),
        actor.events.length > 400 ? el('p', { class: 'note' }, `${actor.events.length - 400} more events not shown.`) : null,
      );
    } else {
      add(timeline, el('p', { class: 'note' }, !m.functionName ? 'A TU has no exploded graph: the timeline of each checker is on a function, with its exploded graph.'
          : m.egraph ? 'No checker left a trace in this exploded graph.'
            : m.egraphOff ? ['The exploded graph is not generated, so there is no timeline. ', link('Generate it for this function', () => post({ type: 'egraphOnce' })), '.']
              : (m.egraphUnavailable || 'No exploded graph for this function.')),
        m.pathCheckers.some((c) => /taint/i.test(c)) || (m.taintRules && m.taintRules.applied) ? taintRulesSection(m) : null);
    }

    const left = el('div', { class: 'pane narrow' },
      el('h3', {}, m.functionName ? 'Checkers in the path-sensitive run' : 'Checkers of the TU run'),
      el('p', { class: 'note' }, 'clang\'s default checkers (core, unix, deadcode, …) always run too.'),
      presetBar,
      el('p', { class: 'note' }, 'A preset only fills the list below. Save for this file: this file uses it. Save for the project: every file without a list of its own uses it, in Analyze project too.'),
      chips,
      picker.node,
      actions,
      projectScanSection(m),
      m.functionName ? null : el('p', { class: 'note' }, 'What each checker did, step by step, needs a function and its exploded graph: open one from the Reports tab.'),
      m.functionName ? el('h3', {}, 'What each checker did') : null,
      m.functionName ? el('p', { class: 'note' }, '● tagged transitions · ◆ changes to its checker_messages') : null,
      !m.functionName ? null : actors.length ? el('table', {},
        el('tr', {}, el('th', {}, 'Checker'), el('th', {}, '●'), el('th', {}, '◆'), el('th', {}, 'Reports')),
        actors.map((a) => el('tr', { class: a.name === S.actorSel ? 'sel' : '', onclick: () => { S.actorSel = a.name; render(); } },
          el('td', { class: 'mono' }, a.name), el('td', {}, String(a.taggedNodes)), el('td', {}, String(a.stateChanges)), el('td', {}, String(reportsOf(a.name).length))))) : el('p', { class: 'note' }, '—'),
    );
    return splitView('checkers', left, timeline, false);
  }

  const SCAN_FROM = { file: 'its own list', project: 'the project defaults', setting: 'the csaInspector.pathSensitiveCheckers setting' };
  /** One line for the shared list of a project run: "the project defaults (14 checkers)". */
  function scanShared(ps) {
    return `${ps.shared.from === 'project' ? 'the project defaults' : 'the checkers setting'} (${ps.shared.checkers.length} checker${ps.shared.checkers.length === 1 ? '' : 's'})`;
  }
  /**
   * What Analyze project runs, under the Checkers tab: the checkers of this file
   * and where they come from, the list every other file shares, and the files
   * with a list of their own. Lists are folded behind their count.
   */
  function projectScanSection(m) {
    const ps = m.projectScan;
    if (!ps) return null;
    const own = ps.ownLists;
    const sharedWhat = ps.shared.from === 'project' ? 'the project defaults' : 'csaInspector.pathSensitiveCheckers (no project defaults saved)';
    return el('div', { class: 'scan-checkers' },
      el('h4', {}, 'In a project scan (Analyze project)'),
      el('p', { class: 'note' }, 'This file runs with ', el('b', {}, SCAN_FROM[ps.from]), ps.from === 'file' ? ' (Reset to default drops it).' : '.'),
      el('p', { class: 'note' }, own.length ? 'Every other file without a list of its own: ' : 'Every file: ', sharedWhat, '.'),
      checkerList(ps.shared.checkers, ps.shared.from === 'project' ? 'the project defaults' : 'the setting'),
      own.length ? el('details', { class: 'note ag-checkers' }, el('summary', { title: own.join('\n') }, `${own.length} file${own.length === 1 ? ' has its' : 's have their'} own list`),
        el('p', { class: 'mono' }, own.join(', '))) : null,
      ps.extra.length ? el('p', { class: 'note' }, 'Added to every run: ', el('span', { class: 'mono' }, ps.extra.join(', ')), '.') : null);
  }

  // A taint checker by its name, or any checker a taint step names: one that taints a value, one that reports on one.
  function takesPartInTaint(m, name) {
    const t = m.egraph && m.egraph.taint;
    return /taint/i.test(name) || !!(t && (t.checkers || []).includes(name));
  }

  // The taint steps as a tree: each step under the step whose tainted value it takes.
  const TAINT_KINDS = {
    source: ['source', 'The checker tainted a value here and took no tainted value for it.'],
    propagation: ['propagation', 'A rule of the checker: the call took a tainted value, and what is listed is tainted after it.'],
    filter: ['filter', 'A rule of the checker: what is listed is no longer tainted.'],
    sink: ['sink', 'A report on tainted data: it says so, or what it highlights holds a tainted value.'],
    stop: ['not propagated', 'The call took a tainted value, was not inlined, and no rule of a checker covers it. What is listed is a new value after it.'],
  };
  function taintSection(m) {
    const eg = m.egraph;
    const t = eg && eg.taint;
    if (!t || !t.steps.length) return null;
    const byId = new Map(t.steps.map((s) => [s.id, s]));
    const orderOf = new Map(eg.nodes.map((n) => [n.id, (n.points.find((p) => p.node_id !== undefined) || {}).node_id]));
    const value = (v) => [v.where || '', v.where && v.name ? ' → ' : '', v.name ? el('b', {}, v.name) : null];
    // A sink's message says what is tainted (index, size); only a call's argument is named.
    const values = (s) => s.values.filter((v) => s.kind !== 'sink' || v.where).map((v, i) => el('span', { title: v.symbol || undefined }, i ? ', ' : ' ', value(s.kind === 'sink' ? { where: v.where } : v)));
    const text = (s, r) => {
      if (!/Construct|TemporaryObject/.test(s.stmtKind || '')) return s.stmt;
      // clang prints a constructor call as its arguments.
      return r && r.callee ? `${r.callee}(${s.stmt})` : `(constructor) ${s.stmt}`;
    };
    // Where a checker changed the taint without a statement: analyzer words, not source text.
    const TAINT_AT = { entry: 'function entry', exit: 'function exit' };
    const what = (s, r) => (s.at ? (TAINT_AT[s.at] || s.at) : el('b', {}, text(s, r)));
    return [
      el('h4', {}, 'Taint propagation'),
      // clang 19 and newer: the part that tracks the taint is on without the part that reports.
      t.reporterOff ? el('p', { class: 'eg-why' }, el('span', { class: 'mono' }, t.reporterOff), ' is not in the run: the taint is tracked, and the taint checker reports no sink.',
        btn('Add to the run for this file', () => { post({ type: 'setPathCheckers', checkers: [...m.pathCheckers.filter((c) => c !== 'debug.Stats'), t.reporterOff], tab: 'checkers' }); S.checkerDraft = null; }, 'small')) : null,
      el('ol', { class: 'taint mono' }, t.steps.map((s) => {
        const [word, title] = TAINT_KINDS[s.kind] || [s.kind, ''];
        const r = s.site ? (eg.reasons || {})[s.site] : null;
        const report = s.kind === 'sink' ? (m.reports || []).findIndex((x) => x.checker === s.checker && x.message === s.message && (!s.location || x.line === s.location.line)) : -1;
        // Under the deepest step it takes from; the others are named.
        const also = s.from.filter((f) => byId.has(f)).sort((a, b) => byId.get(b).depth - byId.get(a).depth || a - b).slice(1);
        return el('li', { style: `padding-left:${s.depth * 16}px` },
          s.depth ? '↳ ' : '',
          el('span', { class: 'badge taint-' + s.kind, title }, word), ' ',
          what(s, r),
          values(s),
          s.call ? [' in ', el('b', {}, s.call)] : null,
          el('span', { class: 'taint-at' },
            s.location ? [' ', link(locText(s.location), () => reveal(s.location))] : null,
            s.nodes.slice(0, 3).map((id) => [' ', link('#' + (orderOf.get(id) ?? '?'), () => gotoEGraphNode(id, true))]),
            s.nodes.length > 3 ? ` +${s.nodes.length - 3}` : ''),
          // The lines under a step start where its badge does.
          el('div', { class: s.depth ? 'taint-more' : '' },
            also.length ? el('div', { class: 'note' }, 'also from ', also.map((f, i) => [i ? ', ' : '', byId.get(f).at ? what(byId.get(f)) : el('b', {}, byId.get(f).stmt)])) : null,
            s.kind === 'sink' ? el('div', {}, s.checker, s.message ? ': ' : '',
              report >= 0 ? link(s.message, () => { S.report = { idx: report, step: -1 }; S.tab = 'reports'; render(); }) : s.message || '')
              // The checker whose transition it is, when the node names it (clang's own taint checker does not).
              : s.checker ? el('div', {}, s.checker) : null,
            r ? el('div', { class: r.info ? 'note' : 'eg-why' }, callReasonView(r, 'checkers')) : null,
            s.kind === 'stop' && m.taintRules ? el('div', { class: 'toolbar taint-fix' },
              btn('Rule: carry the taint through', () => addTaintRule(m, ruleForCall(s, r, 'propagation')), 'small', 'Add a propagation rule for this call to the taint rules below; save to re-run with it'),
              btn('Rule: report it as a sink', () => addTaintRule(m, ruleForCall(s, r, 'sink')), 'small', 'Add a sink rule: a tainted argument of this call is reported')) : null));
      })),
    ];
  }

  // ---------- Taint rules (the taint checker's Config YAML) ----------
  const RULE_KINDS = {
    source: ['source', 'What the call returns or writes is tainted, whatever it takes (a propagation without SrcArgs).'],
    propagation: ['propagation', 'When an argument under "from" is tainted, what is under "to" is tainted after the call.'],
    filter: ['sanitizer', 'A filter: as the call starts, the arguments under "to" and what they point to are no longer tainted. Arguments only: the call has no return value yet.'],
    sink: ['sink', 'As the call starts, a tainted value in an argument under "to" is reported.'],
  };
  const argList = (xs) => (xs || []).join(', ');
  function parseArgs(text) {
    const parts = String(text).split(/[\s,]+/).filter(Boolean);
    const out = parts.map((p) => (/^ret(urn)?$/i.test(p) ? -1 : Number(p)));
    return out.every((n) => Number.isInteger(n)) ? out : null;
  }
  const qualified = (r) => (r.scope ? r.scope.replace(/::$/, '') + '::' : '') + r.name;
  function unqualify(text) {
    const t = String(text).replace(/\s+/g, '').replace(/\(.*$/, '');
    const i = t.lastIndexOf('::');
    if (i < 0) return { name: t, scope: undefined };
    return { name: t.slice(i + 2), scope: t.slice(0, i).replace(/^::/, '') || undefined };
  }
  // The arguments of a call as clang prints it: top-level commas only.
  function callArgCount(stmt) {
    const open = stmt.indexOf('(');
    if (open < 0 || !stmt.endsWith(')')) return 0;
    const body = stmt.slice(open + 1, -1);
    if (!body.trim()) return 0;
    let depth = 0, n = 1, q = null;
    for (const c of body) {
      if (q) { if (c === q) q = null; continue; }
      if (c === '"' || c === "'") q = c;
      else if ('([{<'.includes(c)) depth++;
      else if (')]}>'.includes(c)) depth--;
      else if (c === ',' && depth === 0) n++;
    }
    return n;
  }
  // A rule for a call the taint stopped at: every argument as the source of the taint, and what the step names as new values.
  function ruleForCall(s, r, kind) {
    const callee = (r && r.callee) || (s.stmt.match(/^([\w:~]+)\s*\(/) || [])[1] || s.stmt;
    const n = callArgCount(s.stmt);
    const all = Array.from({ length: n }, (_, i) => i);
    const { name, scope } = unqualify(callee);
    if (kind === 'sink') return { kind, name, scope, args: all.length ? all : [0] };
    const to = [...new Set(s.values.map((v) => {
      const w = v.where || '';
      if (/return/.test(w)) return -1;
      const k = /^(\d+)\w*\s+argument/.exec(w);
      return k ? Number(k[1]) - 1 : null;
    }).filter((x) => x !== null))];
    return { kind, name, scope, srcArgs: all.length ? all : [0], dstArgs: to.length ? to : [-1] };
  }
  function taintDraft(m) {
    const key = JSON.stringify([m.taintRules.path, m.taintRules.rules]);
    if (S.taintDraftKey !== key) {
      S.taintDraftKey = key;
      S.taintDraft = m.taintRules.rules.map((r) => Object.assign({}, r));
    }
    return S.taintDraft;
  }
  function addTaintRule(m, rule) {
    const d = taintDraft(m);
    if (!d.some((x) => JSON.stringify(x) === JSON.stringify(rule))) d.push(rule);
    S.taintRulesOpen = true;
    render();
    setTimeout(() => { const t = document.querySelector('.taint-rules'); if (t) t.scrollIntoView({ block: 'nearest' }); }, 0);
  }
  function ruleProblem(r) {
    if (!/^[A-Za-z_~][\w~]*$|^operator\S+$/.test(r.name.trim())) return 'not a function name';
    if ((r.kind === 'source' || r.kind === 'propagation') && !(r.dstArgs || []).length && r.variadicType !== 'Dst') return 'nothing under "to"';
    if (r.kind === 'propagation' && !(r.srcArgs || []).length && r.variadicType !== 'Src') return 'nothing under "from"';
    if ((r.kind === 'filter' || r.kind === 'sink') && !(r.args || []).length) return 'no arguments';
    // clang applies both as the call starts: -1 names a value that is not there yet, and it says nothing.
    if (r.kind === 'filter' && (r.args || []).includes(-1)) return 'a sanitizer clears arguments as the call starts, before there is a return value, so -1 does nothing: clear the argument the result is computed from instead (0 is the first)';
    if (r.kind === 'sink' && (r.args || []).includes(-1)) return 'a sink checks arguments as the call starts, before there is a return value, so -1 never reports';
    return null;
  }
  function taintRulesSection(m) {
    const tr = m.taintRules;
    if (!tr) return null;
    const draft = taintDraft(m);
    const box = el('div', { class: 'taint-rules' });
    const changed = () => JSON.stringify(draft.filter((r) => r.name.trim())) !== JSON.stringify(tr.rules);
    function paint() {
      box.innerHTML = '';
      const saveTitle = `Write ${tr.shownPath} and have the taint checker of this file read it (${tr.option})`;
      const save = btn('Save rules & re-run', () => {
        const kept = draft.filter((r) => r.name.trim());
        if (kept.some(ruleProblem)) return;
        post({ type: 'saveTaintRules', rules: kept, apply: true });
      }, changed() || !tr.applied ? 'primary' : '', saveTitle);
      const discard = btn('Discard changes', () => { S.taintDraftKey = null; render(); }, '');
      // What is wrong with each named row: a ⚠ on the row and a line under the table, kept up to date while typing.
      const warns = [];
      const problemsBox = el('div');
      showProblems = () => {
        for (const [r, w] of warns) {
          const p = r.name.trim() ? ruleProblem(r) : null;
          w.textContent = p ? ' ⚠' : '';
          w.title = p || '';
        }
        const problems = draft.filter((r) => r.name.trim()).map((r) => [r, ruleProblem(r)]).filter(([, p]) => p);
        problemsBox.innerHTML = '';
        add(problemsBox, problems.map(([r, p]) => el('p', { class: 'warn' }, el('span', { class: 'mono' }, qualified(r)), ': ', p)));
        save.disabled = problems.length > 0;
        save.title = problems.length ? 'Fix the rules marked ⚠ first' : saveTitle;
      };
      const row = (r, i) => {
        const [word, title] = RULE_KINDS[r.kind];
        const field = (key, placeholder, tip) => el('input', {
          type: 'text', class: 'mono args', spellcheck: false, placeholder, title: tip,
          value: argList(r[key]),
          oninput: (e) => { const v = parseArgs(e.currentTarget.value); e.currentTarget.classList.toggle('bad', !v); if (v) { r[key] = v; sync(); } },
        });
        const warn = el('span', { class: 'warn' });
        warns.push([r, warn]);
        return el('tr', {},
          el('td', {}, el('select', { title, class: 'badge taint-' + (r.kind === 'filter' ? 'filter' : r.kind), onchange: (e) => {
            const k = e.currentTarget.value;
            const to = r.kind === 'filter' || r.kind === 'sink' ? r.args : r.dstArgs;
            const from = r.srcArgs;
            draft[i] = Object.assign({ kind: k, name: r.name, scope: r.scope },
              k === 'propagation' ? { srcArgs: from && from.length ? from : [0], dstArgs: to && to.length ? to : [-1] }
                : k === 'source' ? { dstArgs: to && to.length ? to : [-1] } : { args: to && to.length ? to.filter((x) => x >= 0) : [0] });
            paint();
          } }, Object.entries(RULE_KINDS).map(([k, [w]]) => el('option', { value: k, selected: k === r.kind }, w)))),
          el('td', {}, el('input', { type: 'text', class: 'mono fn', spellcheck: false, placeholder: 'function, or ns::function', value: qualified(r), title: 'The function the rule is for; a qualifier goes to Scope',
            oninput: (e) => { Object.assign(r, unqualify(e.currentTarget.value)); if (!r.scope) delete r.scope; sync(); } })),
          el('td', {}, r.kind === 'propagation' ? field('srcArgs', '0', 'Arguments whose taint the call takes, from 0') : el('span', { class: 'note' }, '—')),
          el('td', {}, field(r.kind === 'filter' || r.kind === 'sink' ? 'args' : 'dstArgs', r.kind === 'filter' || r.kind === 'sink' ? '0' : '-1',
            r.kind === 'sink' ? 'Arguments checked as the call starts, from 0; reported when tainted'
              : r.kind === 'filter' ? 'Arguments cleared as the call starts, from 0. Not -1: the call has no return value yet'
                : 'What is tainted after the call: -1 is the return value, 0 the first argument'),
            r.variadicType && r.variadicType !== 'None' ? el('span', { class: 'note', title: 'Kept as it is in the YAML' }, ` +variadic ${r.variadicType}${r.variadicIndex !== undefined ? ' from ' + r.variadicIndex : ''}`) : null),
          el('td', {}, el('span', { class: 'x', title: 'Remove', onclick: () => { draft.splice(i, 1); paint(); } }, '×'), warn));
      };
      const blank = (kind) => {
        draft.push(kind === 'propagation' ? { kind, name: '', srcArgs: [0], dstArgs: [-1] } : kind === 'source' ? { kind, name: '', dstArgs: [-1] } : { kind, name: '', args: [0] });
        paint();
        const ins = box.querySelectorAll('input.fn');
        if (ins.length) ins[ins.length - 1].focus();
      };
      // The last row adds a rule: pick its kind, and a blank row of that kind takes its place.
      const adder = el('tr', { class: 'taint-rule-add' },
        el('td', {}, el('select', { class: 'badge', title: 'Add a rule of this kind', onchange: (e) => { const k = e.currentTarget.value; if (k) blank(k); } },
          el('option', { value: '', selected: true }, '+ Add rule…'),
          Object.entries(RULE_KINDS).map(([k, [w, tip]]) => el('option', { value: k, title: tip }, w)))),
        el('td', { colspan: 4, class: 'note' }, draft.length ? '' : 'No rules yet: pick a kind, or use the buttons on a "not propagated" step above.'));
      add(box,
        el('h4', {}, `Taint rules (${tr.rules.length})`),
        el('p', { class: 'note' },
          el('span', { class: 'mono link', title: tr.path, onclick: () => post({ type: 'openTaintRules' }) }, tr.shownPath), ' · ',
          tr.applied ? [el('span', { class: 'badge good' }, 'in the run'), tr.appliedBy === 'defaults' ? ' (from the project defaults)' : ' for this file']
            : [el('span', { class: 'badge' }, 'not in the run'), tr.exists ? ' for this file' : ''],
          ' · ', el('span', { class: 'mono' }, tr.option)),
        tr.staleOption ? el('p', { class: 'eg-why' }, 'The rules are set under ', el('span', { class: 'mono' }, tr.staleOption), ', a name this clang does not have. Saving moves them to ', el('span', { class: 'mono' }, tr.option), '.') : null,
        tr.error ? el('p', { class: 'warn' }, 'Could not read the rules: ', tr.error, ' ', btn('Open YAML', () => post({ type: 'openTaintRules' }), 'small')) : null,
        el('table', { class: 'taint-rule-table' },
          el('tr', {}, el('th', {}, 'Kind'), el('th', {}, 'Function'), el('th', { title: 'Arguments whose taint a propagation takes' }, 'From'), el('th', { title: 'Tainted after the call (source, propagation), cleared as the call starts (sanitizer), or checked as it starts (sink)' }, 'To'), el('th', {}, '')),
          draft.map(row),
          adder),
        problemsBox,
        el('p', { class: 'note' }, 'Arguments count from 0. -1 (or "ret") is the return value, for sources and propagations: a sanitizer or a sink acts as the call starts, on its arguments. These come on top of the checker\'s built-in rules.'),
        el('div', { class: 'toolbar', style: 'margin-top:6px' },
          save,
          discard,
          tr.applied && tr.appliedBy === 'file' ? btn('Stop using for this file', () => post({ type: 'useTaintRules', on: false }), '', 'Leave the rules file as it is; run without it') : null,
          btn('Open YAML', () => post({ type: 'openTaintRules' }), '', 'Edit the file itself')));
      sync = () => { save.className = changed() || !tr.applied ? 'primary' : ''; discard.hidden = !changed(); showProblems(); };
      sync();
    }
    let sync = () => {};
    let showProblems = () => {};
    paint();
    return box;
  }

  function diffView(before, after) {
    const b = new Set(before), a = new Set(after);
    const lines = [
      ...before.filter((x) => !a.has(x)).map((x) => el('div', { class: 'del' }, '- ' + x)),
      ...after.filter((x) => !b.has(x)).map((x) => el('div', { class: 'add' }, '+ ' + x)),
    ];
    return lines.length ? el('div', { class: 'diff' }, lines) : null;
  }

  // ---------- Debug checkers ----------
  const COVERAGE_LABEL = { view: 'built-in view', replaced: 'replaced by a view', trace: 'trace', path: 'run with path checkers', options: 'Options tab', none: 'never run' };
  function tabDebug(m) {
    const cat = (m.catalog && m.catalog.debug) || [];
    if (!S.debugSel && cat.length) S.debugSel = cat.find((d) => d.coverage === 'trace' && d.inThisClang)?.name || cat[0].name;
    const d = cat.find((x) => x.name === S.debugSel);
    const inRun = new Set(m.pathCheckers);
    const side = el('div', { class: 'side wide' });
    if (d) {
      const res = S.debugResults[d.name];
      const canRun = d.inThisClang && (d.coverage === 'trace' || d.coverage === 'path');
      add(side,
        el('h3', { class: 'mono' }, d.name),
        el('p', {}, d.summary),
        d.description ? el('p', { class: 'note' }, 'clang: ', d.description) : null,
        !d.inThisClang ? el('p', { class: 'warn' }, 'Your clang does not have this checker.') : null,
        el('div', { class: 'actions' },
          d.tab && d.tab !== 'reports' ? btn('Open ' + (TABS.find(([id]) => id === d.tab) || [, d.tab])[1], () => { S.tab = d.tab; render(); }, 'primary') : null,
          canRun ? btn(S.debugRunning === d.name ? 'Running…' : (d.coverage === 'trace' ? 'Run trace on ' : 'Run once on ') + (m.functionName || 'this file'), () => post({ type: 'runDebugChecker', checker: d.name }), d.tab ? '' : 'primary') : null,
          d.coverage === 'path' && d.inThisClang && !inRun.has(d.name) ? btn('Add to the run for this file', () => post({ type: 'setPathCheckers', checkers: [...m.pathCheckers.filter((c) => c !== 'debug.Stats'), d.name], tab: 'reports' }), '', 'Keep it in the exploded-graph run; its reports go to the Reports tab') : null,
          d.coverage === 'path' && inRun.has(d.name) ? el('span', { class: 'badge good' }, 'in the run') : null,
          d.name === 'debug.ExprInspection' ? btn('Copy clang_analyzer_* declarations', () => post({ type: 'copyExprInspectionSnippet' })) : null,
        ),
        canRun && !m.functionName ? el('p', { class: 'note' }, 'Pick a function first; traces run on one function.') : null,
        res ? debugResultView(d, res) : null,
      );
    }
    const table = el('table', {},
      el('tr', {}, el('th', {}, 'Checker'), el('th', {}, 'How it is shown')),
      cat.map((x) => el('tr', { class: (x.name === S.debugSel ? 'sel ' : '') + (x.inThisClang ? '' : 'missing'), onclick: () => { S.debugSel = x.name; render(); } },
        el('td', { class: 'mono' }, x.name, inRun.has(x.name) ? ' ✓' : ''),
        el('td', {}, el('span', { class: 'badge cov-' + x.coverage }, COVERAGE_LABEL[x.coverage] || x.coverage)))));
    const left = el('div', { class: 'pane narrow' },
      el('p', { class: 'note' }, `All debug checkers of your clang (${cat.filter((x) => x.inThisClang).length}), and how each one is shown here. ✓ = in the exploded-graph run for this file.`),
      table);
    return splitView('debug', left, side, false);
  }

  function debugResultView(d, res) {
    const out = [el('h4', {}, `Result for ${res.functionName || 'the file'} (exit ${res.exitCode})`)];
    if (res.trace) {
      const filter = el('input', { type: 'text', placeholder: 'Filter lines…', value: S.traceFilter });
      const box = el('div', { class: 'trace mono' });
      const fill = () => {
        box.innerHTML = '';
        const f = S.traceFilter.toLowerCase();
        let n = 0;
        for (const t of res.trace) {
          if (f && !t.text.toLowerCase().includes(f)) continue;
          if (++n > 3000) { add(box, el('div', { class: 'note' }, 'More lines not shown; filter to narrow down.')); break; }
          add(box, el('div', { style: `padding-left:${t.depth * 8}px`, class: t.text.startsWith('Returning ') ? 'ret' : /^--(BEGIN|END) FUNCTION--/.test(t.text) ? 'fnmark' : '' },
            t.line ? [link('line ' + t.line, () => reveal({ file: '', line: t.line, column: 1 })), ' '] : null, t.text));
        }
        if (!n) add(box, el('div', { class: 'note' }, 'No output.'));
      };
      filter.addEventListener('input', () => { S.traceFilter = filter.value; fill(); });
      fill();
      out.push(el('div', { class: 'note' }, `${res.trace.length} lines`), filter, box);
    }
    if (res.reports.length) {
      out.push(el('h4', {}, `${res.reports.length} reports`), el('ul', { class: 'plain mono' }, res.reports.slice(0, 500).map((r) =>
        el('li', {}, link(locText(r), () => reveal(r)), ' ', foldedMsg(r.message, 'list')))));
    } else if (!res.trace) {
      out.push(el('p', { class: 'note' }, 'No reports from this checker.'));
    }
    out.push(el('details', {}, el('summary', {}, 'Command and raw output'), el('pre', { class: 'note' }, res.command), el('pre', {}, res.output)));
    return out;
  }

  // ---------- Options ----------
  // Edits in the Options tab live in S.optDraft until they are saved to
  // .vscode/csa-inspector.json; only saved options reach clang.
  const optLines = (s) => s.split(/\n/).map((x) => x.trim()).filter(Boolean);
  function optSnapshot(set) {
    const cfg = Object.entries(set.analyzerConfig || {})
      .map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v !== '').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const list = (a) => (a || []).map((x) => String(x).trim()).filter(Boolean);
    return JSON.stringify([cfg, list(set.extraArgs), list(set.cc1Args), list(set.checkers)]);
  }
  function draftSet(d) {
    return liftFlags({ analyzerConfig: d.analyzerConfig, extraArgs: optLines(d.extraArgs), cc1Args: optLines(d.cc1Args), checkers: optLines(d.checkers) });
  }
  // A cc1 flag that the list has as an option ("-analyzer-max-loop"), typed under
  // "Extra -cc1 flags": it is that option, unless its row has a value. The saved
  // options come back the same way (liftFlagOptions in src/options.ts).
  function liftFlags(set) {
    const names = ((S.model && S.model.options && S.model.options.available) || []).map((a) => a.name).filter((n) => n.startsWith('-'));
    const typed = {};
    const rest = [];
    const args = set.cc1Args;
    for (let i = 0; i < args.length; i++) {
      const name = names.find((n) => args[i].startsWith(n + '=') || (args[i] === n && i + 1 < args.length));
      if (!name) rest.push(args[i]);
      else typed[name] = args[i] === name ? args[++i] : args[i].slice(name.length + 1);
    }
    if (rest.length === args.length) return set;
    const cfg = Object.assign({}, set.analyzerConfig);
    for (const [n, v] of Object.entries(typed)) if (!String(cfg[n] ?? '').trim()) cfg[n] = v;
    return Object.assign({}, set, { analyzerConfig: cfg, cc1Args: rest });
  }
  function optionsDirty() {
    const d = S.optDraft;
    return !!d && optSnapshot(draftSet(d)) !== d.saved;
  }
  // New saved options arrived (save, re-run, CTU build, JSON edited by hand): drop
  // a draft that is now saved or was clean, keep one with edits still unsaved.
  function syncDraft(o) {
    const d = S.optDraft;
    if (!d) return;
    if (d.key !== o.fileKey) { S.optDraft = null; return; }
    const snap = optSnapshot(d.scope === 'defaults' ? o.defaults : o.file);
    const cur = optSnapshot(draftSet(d));
    if (cur === snap || cur === d.saved) S.optDraft = null;
    else d.saved = snap;
  }
  function saveDraft(rerun) {
    const d = S.optDraft;
    if (d) post({ type: 'saveOptions', scope: d.scope, rerun, set: draftSet(d) });
  }
  /**
   * "Analyze ▾": one button for the ways to start a run, so the header keeps one
   * row. items: [label, onclick, title], null (left out) or '-' (a separator).
   * Arrow keys move, Enter picks, Escape or a click elsewhere closes.
   */
  function analyzeMenu(items) {
    const wrap = el('span', { class: 'menu-wrap' });
    const list = el('div', { class: 'menu', role: 'menu', hidden: true });
    const toggle = el('button', { class: 'menu-btn', title: 'Pick a function, analyze this TU or the project, or open another TU', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, 'Analyze ▾');
    const entries = () => [...list.querySelectorAll('button')];
    const outside = (e) => { if (!wrap.contains(e.target)) close(); };
    function close(focus) {
      if (list.hidden) return;
      list.hidden = true;
      toggle.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', outside, true);
      if (focus) toggle.focus();
    }
    function open(first) {
      list.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      document.addEventListener('mousedown', outside, true);
      if (first) entries()[0].focus();
    }
    for (const it of items) {
      if (!it) continue;
      if (it === '-') { list.append(el('div', { class: 'menu-sep', role: 'separator' })); continue; }
      const [label, onclick, title] = it;
      list.append(el('button', { role: 'menuitem', title, onclick: () => { close(); onclick(); } }, label));
    }
    toggle.onclick = () => (list.hidden ? open(false) : close());
    toggle.onkeydown = (e) => { if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(true); } };
    list.onkeydown = (e) => {
      const all = entries();
      const i = all.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); close(true); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); all[(i + 1) % all.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); all[(i - 1 + all.length) % all.length].focus(); }
      else if (e.key === 'Tab') close();
    };
    return add(wrap, toggle, list);
  }
  function rerunButton() {
    const b = btn('↻ Re-run', () => (optionsDirty() ? saveDraft(true) : post({ type: 'refresh' })), 'primary');
    b.id = 'rerun';
    return b;
  }
  // Called after every edit: updates the marks without re-rendering (keeps focus).
  function refreshDirty() {
    const dirty = optionsDirty();
    const b = document.getElementById('rerun');
    if (b) {
      b.textContent = dirty ? '↻ Save options & re-run' : '↻ Re-run';
      b.title = dirty ? 'The Options tab has unsaved changes: save them, then re-run' : 'Run the analyzer again with the saved options';
    }
    for (const id of ['tab-options-dot', 'opt-unsaved']) {
      const n = document.getElementById(id);
      if (n) n.style.display = dirty ? '' : 'none';
    }
  }

  // ---------- Options: sections that fold ----------
  // Open or folded is kept with the panel sizes (S.layout), so it survives
  // re-renders and reloads.
  const foldKey = (id) => 'options:fold:' + id;
  /**
   * A section under a bold header. opts.open: open until the user folds it;
   * opts.forced (a filter is on): shown open, and a click saves nothing.
   */
  function fold(id, title, meta, body, opts) {
    opts = opts || {};
    const saved = S.layout[foldKey(id)];
    return el('details', { class: 'fold' + (opts.cls ? ' ' + opts.cls : ''), id: opts.id, open: opts.forced || (saved === undefined ? !!opts.open : !!saved) || undefined },
      el('summary', { onclick: (e) => {
        if (opts.forced) return;
        S.layout[foldKey(id)] = !e.currentTarget.parentElement.open;
        saveLayout();
      } }, el('span', { class: 'fold-title' }, title), meta),
      el('div', { class: 'fold-body' }, body));
  }
  /** `Value: "a", "b".` closing a description: the dropdown lists the same values. */
  const VALUE_LIST = /\s*\bValues?:\s*(?:"[^"]*"\s*,?\s*)+\.?\s*$/;
  /** An option's description: three lines at most (CSS); a click shows the rest. */
  function optDesc(text) {
    const mark = (t) => {
      const cut = t.classList.contains('all') || t.scrollHeight > t.clientHeight + 1;
      t.classList.toggle('cut', cut);
      t.title = !cut ? '' : t.classList.contains('all') ? 'Click to shorten' : 'Click for the whole text';
      return cut;
    };
    return el('div', {
      class: 'opt-desc',
      onmouseenter: (e) => mark(e.currentTarget),
      onclick: (e) => {
        const t = e.currentTarget;
        if (!mark(t) || String(window.getSelection())) return;
        t.classList.toggle('all');
        mark(t);
      },
    }, text);
  }

  // The Options tab, on the options that match `filter`: in the scope that sets that option
  // (this file or the project defaults), unless the form has edits to keep.
  function openOptions(m, filter) {
    S.tab = 'options';
    if (filter) {
      S.optFilter = filter;
      const o = m.options;
      const setIn = (set) => !!(set && set.analyzerConfig && String(set.analyzerConfig[filter] ?? '').trim() !== '');
      const scope = o && (setIn(o.file) ? 'file' : setIn(o.defaults) ? 'defaults' : null);
      if (scope && scope !== S.optScope && !optionsDirty()) {
        S.optScope = scope;
        S.optDraft = null;
      }
    }
    render();
  }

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
        saved: optSnapshot(src),
      };
    }
    const d = S.optDraft;
    const inherited = S.optScope === 'file' ? (o.defaults.analyzerConfig || {}) : {};
    // Checker options (unix.Malloc:Optimistic, ...) are not in -analyzer-config-help;
    // debug.ConfigDumper lists them, so they become editable once it has run.
    const dumped = S.configDump ? S.configDump.values : {};
    const available = [
      ...o.available,
      ...Object.keys(dumped).filter((k) => k.includes(':') && !o.available.some((a) => a.name === k))
        .map((k) => ({ name: k, type: 'checker option', description: 'From debug.ConfigDumper; not in this clang\'s option help.', defaultValue: dumped[k] })),
    ];
    const byName = new Map(available.map((a) => [a.name, a]));
    const isSet = (a) => String(d.analyzerConfig[a.name] ?? '').trim() !== '';
    // After an edit: the row's mark and the sections' counts, without re-rendering (keeps focus).
    const edited = (a, e) => {
      d.analyzerConfig[a.name] = e.target.value;
      const tr = e.target.closest('tr');
      if (tr) tr.classList.toggle('set', isSet(a));
      for (const sec of sections) if (sec.refresh) sec.refresh();
      refreshDirty();
    };
    const input = (a) => {
      const val = d.analyzerConfig[a.name] ?? '';
      const ph = inherited[a.name] !== undefined ? `project: ${inherited[a.name]}` : a.defaultValue !== undefined && a.defaultValue !== '' ? `default: ${a.defaultValue}` : '';
      const choices = a.type === 'bool' ? ['true', 'false'] : a.values;
      if (choices && choices.length) {
        const known = val === '' || choices.includes(val);
        return el('select', { onchange: (e) => edited(a, e) },
          el('option', { value: '' }, ph ? `(${ph})` : '(default)'),
          choices.map((c) => el('option', { value: c, selected: val === c || undefined }, c)),
          known ? null : el('option', { value: val, selected: true }, val));
      }
      return el('input', { type: 'text', value: val, placeholder: ph, oninput: (e) => edited(a, e) });
    };
    const cmpBtn = (a) => {
      const b = btn('⇄', () => {
        S.cmp = Object.assign(S.cmp, { option: a.name, values: null, text: null, error: null });
        S.layout[foldKey('compare')] = true;
        render();
        const sec = document.getElementById('cmp');
        if (sec) sec.scrollIntoView({ block: 'start' });
      }, 'icon', S.cmp.scope === 'function' ? (m.functionName ? `Compare values of ${a.name} on ${m.functionName}` : 'Open a function to compare values') : `Compare values of ${a.name} on ${S.cmp.scope === 'tu' ? 'the whole TU' : 'the project'}`);
      b.disabled = S.cmp.scope === 'function' && !m.functionName;
      return b;
    };
    const row = (a) => {
      const text = a.values ? a.description.replace(VALUE_LIST, '') : a.description;
      // max-nodes 0 is no limit at all: a run can go on for hours, until it runs out of time or memory.
      const value = String(d.analyzerConfig[a.name] ?? inherited[a.name] ?? '').trim();
      const noLimit = a.name === 'max-nodes' && /^0+$/.test(value);
      return el('tr', { class: 'opt-row' + (isSet(a) ? ' set' : '') },
        el('td', {},
          el('div', { class: 'opt-name' }, el('span', { class: 'mono' }, a.name),
            el('span', { class: 'opt-type' }, a.type + (a.developmentOnly ? ', development only' : '')),
            dumped[a.name] !== undefined ? el('span', { class: 'opt-eff', title: 'What clang used (debug.ConfigDumper)' }, `clang: ${dumped[a.name] === '' ? '""' : dumped[a.name]}`) : null),
          text ? optDesc(text) : null,
          noLimit ? el('div', { class: 'warn' }, '0 is no limit: clang explores every path of a function, so a run can go on until it hits the time limit or runs out of memory.') : null),
        el('td', { class: 'opt-ctl-cell' }, el('div', { class: 'opt-ctl' }, input(a), cmpBtn(a))));
    };
    // The time limits of a run: VS Code settings for every file, not options of this file. They sit
    // next to the budget options, which decide how long a run takes.
    const limits = o.timeLimits ? [
      { name: 'csaInspector.tuTimeoutSeconds', setting: 'tuTimeoutSeconds', value: o.timeLimits.tu, defaultValue: '600',
        description: 'Time limit of a whole-TU run, in seconds: the TU view, Analyze project and the agent\'s TU runs. clang writes the reports of a TU at the end, so a run stopped at the limit has none. 0: no limit.' },
      { name: 'csaInspector.timeoutSeconds', setting: 'timeoutSeconds', value: o.timeLimits.function, defaultValue: '120',
        description: 'Time limit of a run of one function, and of the quick runs of a file, in seconds. 0: no limit.' },
    ] : [];
    const limitRow = (a) => el('tr', { class: 'opt-row' + (String(a.value) !== a.defaultValue ? ' set' : '') },
      el('td', {},
        el('div', { class: 'opt-name' }, el('span', { class: 'mono' }, a.name), el('span', { class: 'opt-type' }, 'seconds, VS Code setting')),
        optDesc(a.description)),
      el('td', { class: 'opt-ctl-cell' }, el('div', { class: 'opt-ctl' },
        el('input', { type: 'number', min: '0', step: '1', value: String(a.value), placeholder: `default: ${a.defaultValue}`, title: 'Saved to VS Code settings when you leave the field or press Enter',
          onchange: (e) => post({ type: 'setTimeLimit', key: a.setting, value: e.target.value }) }))));

    // The usual knobs by topic, then the rest of what this clang lists.
    const featuredNames = new Set(o.featured);
    const isCheckerOption = (a) => !!a.checker || a.name.includes(':');
    const groups = (o.groups && o.groups.length ? o.groups : [{ title: 'Common options', names: o.featured }])
      .map((g) => ({ id: g.title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), title: g.title, opts: g.names.map((n) => byName.get(n)).filter(Boolean) }));
    const budget = groups.findIndex((sec) => sec.id === 'budget-and-exploration');
    groups.splice(budget >= 0 ? budget + 1 : groups.length, 0, { id: 'time-limits', title: 'Time limits', opts: limits, settings: true });
    const sections = [
      ...groups,
      { id: 'other-options', title: 'Other analyzer options', opts: available.filter((a) => !isCheckerOption(a) && !featuredNames.has(a.name)) },
      { id: 'checker-options', title: 'Checker options', opts: available.filter(isCheckerOption) },
    ].filter((sec) => sec.opts.length);
    const texts = [
      { id: 'checkers', title: 'Checkers for the path-sensitive run', key: 'checkers', note: `One per line. Empty = csaInspector.pathSensitiveCheckers (${o.pathCheckers.join(', ')}).` },
      { id: 'driver-flags', title: 'Extra driver flags', key: 'extraArgs', note: 'One per line, e.g. -DDEBUG or -std=c++20. Added after the compile_commands.json flags.' },
      { id: 'cc1-flags', title: 'Extra -cc1 flags', key: 'cc1Args', note: 'One per line, each passed through -Xclang, e.g. -analyzer-purge=block. -analyzer-max-loop and -analyzer-inline-max-stack-depth are in the list above.' },
    ];
    const setBadge = (values) => (values.length ? el('span', { class: 'badge set', title: values.join('\n') }, `${values.length} set`) : null);
    // In the file scope, values the file takes from the project defaults.
    const fromProject = (opts) => {
      const values = opts.filter((a) => inherited[a.name] !== undefined && !isSet(a)).map((a) => optSet(a.name, inherited[a.name]));
      return values.length ? el('span', { class: 'badge', title: values.join('\n') }, `${values.length} from project`) : null;
    };
    const list = el('div', { class: 'opt-list' });
    const foldLinks = el('span', { class: 'fold-links' });
    const fillList = () => {
      list.innerHTML = '';
      const f = S.optFilter.trim().toLowerCase();
      foldLinks.style.display = f ? 'none' : '';
      for (const sec of sections) {
        const shown = f ? sec.opts.filter((a) => (a.name + ' ' + a.description).toLowerCase().includes(f)) : sec.opts;
        sec.refresh = null;
        if (!shown.length) continue;
        const meta = el('span', { class: 'fold-meta' });
        sec.refresh = () => {
          meta.innerHTML = '';
          add(meta, sec.settings ? null : setBadge(sec.opts.filter(isSet).map((a) => optSet(a.name, d.analyzerConfig[a.name]))), sec.settings ? null : fromProject(sec.opts),
            el('span', { class: 'fold-count' }, f ? `${shown.length} of ${sec.opts.length}` : sec.opts.length));
        };
        sec.refresh();
        list.append(fold(sec.id, sec.title, meta, [
          !f && sec.opts.some((a) => a.name === 'ctu-dir') ? el('div', { class: 'toolbar' },
            btn('Build CTU index from compile_commands.json', () => post({ type: 'buildCtu' })),
            el('span', { class: 'note' }, 'Dumps an AST per TU and runs clang-extdef-mapping, then turns on naive CTU with ctu-dir in the project defaults.')) : null,
          sec.settings ? el('p', { class: 'note' }, 'VS Code settings, for every file: saved when you leave the field, used from the next run. ',
            link('Open in Settings', () => post({ type: 'openSettings', query: 'csaInspector timeoutSeconds' }))) : null,
          el('table', { class: 'opts' }, shown.map(sec.settings ? limitRow : row)),
        ], { forced: !!f }));
      }
      if (f) {
        if (!list.firstChild) list.append(el('p', { class: 'note' }, 'No option matches.'));
        return;
      }
      for (const t of texts) {
        const meta = el('span', { class: 'fold-meta' });
        const refresh = () => { meta.innerHTML = ''; add(meta, setBadge(optLines(d[t.key]))); };
        refresh();
        list.append(fold(t.id, t.title, meta, [
          el('p', { class: 'note' }, t.note),
          el('textarea', { oninput: (e) => { d[t.key] = e.target.value; refresh(); refreshDirty(); } }, d[t.key]),
        ]));
      }
    };
    const foldAll = (open) => {
      for (const sec of [...sections, ...texts]) S.layout[foldKey(sec.id)] = open;
      saveLayout();
      fillList();
    };
    add(foldLinks, link('Expand all', () => foldAll(true)), link('Collapse all', () => foldAll(false)));
    fillList();
    const eff = o.effective;
    const effFlags = [
      ...Object.entries(eff.analyzerConfig).filter(([, v]) => String(v).trim()).map(([k, v]) => (k.startsWith('-') ? `-Xclang ${k} -Xclang ${v}` : `-analyzer-config ${k}=${v}`)),
      ...eff.cc1Args.map((x) => '-Xclang ' + x),
      ...eff.extraArgs,
    ];

    return el('div', { class: 'pane options' },
      el('div', { class: 'toolbar' },
        el('b', {}, 'Scope:'),
        el('select', { onchange: (e) => {
          // Switching scope would drop the edits: keep them until saved or discarded.
          if (optionsDirty()) { e.target.value = S.optScope; return; }
          S.optScope = e.target.value; S.optDraft = null; render();
        } },
          el('option', { value: 'file', selected: S.optScope === 'file' || undefined }, `This file (${o.fileKey || m.fileName})`),
          el('option', { value: 'defaults', selected: S.optScope === 'defaults' || undefined }, 'Project defaults')),
        btn('Save & re-run', () => saveDraft(true), 'primary'),
        btn('Save', () => saveDraft(false)),
        btn('Edit JSON', () => post({ type: 'openOptionsJson' })),
        btn('Export setup…', () => post({ type: 'exportSetup', scope: d.scope, set: draftSet(d) }), '',
          S.optScope === 'file' ? 'Write this file\'s options, on top of the project defaults, to a file someone else can import' : 'Write the project defaults to a file someone else can import'),
        btn('Import setup…', () => post({ type: 'importSetup', scope: S.optScope }), '', 'Load a setup file into this form, for this file or the project defaults. clang uses it once you save.'),
      ),
      el('div', { id: 'opt-unsaved', class: 'unsaved', style: optionsDirty() ? '' : 'display:none' },
        el('span', {}, 'Unsaved changes. clang keeps using the saved options until you save them (Save or discard before switching scope).'),
        btn('Save & re-run', () => saveDraft(true), 'primary'),
        btn('Discard', () => { S.optDraft = null; render(); })),
      d.imported ? el('p', { class: 'note imported' },
        `Imported ${d.imported.name}`, d.imported.clang ? ` (made with ${d.imported.clang})` : '', `: ${d.imported.what}`,
        optionsDirty() ? '.' : ', the same as the saved ones.',
        d.imported.kept.length ? ` Kept this project's ${d.imported.kept.join(', ')}.` : '',
        d.imported.unknown.length ? el('span', { class: 'warn' }, ` Left out, not in this clang: ${d.imported.unknown.join(', ')}.`) : null) : null,
      o.workspaceRoot ? null : el('p', { class: 'warn' }, 'Open a folder to save options (they are stored in .vscode/csa-inspector.json).'),
      el('p', { class: 'note' },
        'compile_commands.json: ', o.compileCommands ? el('code', { title: o.compileCommands }, inRoot(o.workspaceRoot, o.compileCommands)) : el('span', { class: 'warn' }, 'not found, so this file is analyzed with no flags.'),
        ' ', el('span', { class: 'link', title: 'Use another compile_commands.json for this project', onclick: () => post({ type: 'importCompileDb' }) }, 'Import…'),
        o.compileCommands && !o.fromCompileDb ? el('span', { class: 'warn' }, ' This file is not in it: analyzed with no flags.') : null),
      (o.droppedFlags || []).length ? el('p', { class: 'note', title: (o.compiler ? `The command's compiler is ${o.compiler}. ` : '') + 'Left out by a rule in tools/compile-db/rules/ (for the compiler\'s toolchain, or every compiler), or because your clang rejects them. tools/compile-db/compiler_cmd_transformer.sh writes a compile_commands.json without them.' },
        'Left out: ', el('code', {}, o.droppedFlags.join(' '))) : null,
      (o.addedFlags || []).length ? el('p', { class: 'note', title: 'A rule\'s replacement, or the target of a cross compiler' }, 'Added: ', el('code', {}, o.addedFlags.join(' '))) : null,
      toolchainView(m.toolchain),
      fold('effective', 'Effective analyzer flags for this file', el('span', { class: 'fold-meta' }, el('span', { class: 'fold-count' }, effFlags.length)), [
        el('pre', {}, effFlags.join('\n') || '(none: clang defaults)'),
        el('div', { class: 'toolbar', style: 'margin-top:6px' },
          btn(S.configDump ? 'Reload config from clang' : 'Show the config clang actually uses (debug.ConfigDumper)', () => post({ type: 'configDump' })),
          S.configDump ? el('span', { class: 'note' }, `${Object.keys(dumped).length} values; checker options are now in the list below.`) : null),
        S.configDump ? el('details', {}, el('summary', {}, 'Effective -analyzer-config (bold = set by you)'),
          el('table', { class: 'mono' }, Object.entries(dumped).map(([k, v]) =>
            el('tr', { class: eff.analyzerConfig[k] !== undefined ? 'cfg-set' : undefined }, el('td', {}, k), el('td', {}, v))))) : null,
      ], { open: true }),
      compareSection(m, available, byName),
      el('div', { class: 'toolbar opt-find' },
        el('input', { type: 'text', placeholder: 'Filter options…', title: 'Analyzer and checker options, as this clang lists them (-analyzer-config-help, -analyzer-checker-option-help)', value: S.optFilter, oninput: (e) => { S.optFilter = e.target.value; fillList(); } }),
        foldLinks),
      list,
    );
  }

  // ---------- Options: compare values of one option ----------
  /** Values to try by default: the listed ones, both booleans, or some around a numeric default. */
  function suggestedValues(a) {
    if (!a) return [];
    if (a.values && a.values.length) return a.values.slice();
    if (a.type === 'bool') return ['true', 'false'];
    if (a.type === 'unsigned' || a.type === 'int') {
      const d = a.defaultValue || '';
      const mm = /^(\d+)$/.exec(d) || /(\d+) in deep mode/.exec(d);
      if (mm) {
        const n = Number(mm[1]);
        // Not 0 for a small default: -analyzer-max-loop 0 analyzes nothing.
        return [...new Set([Math.round(n / 10) || Math.min(n, 1), Math.round(n / 2), n, n * 2].filter((x) => x >= 0))].map(String);
      }
    }
    return [];
  }
  // The pseudo-option of src/scopeCompare.ts: its values are checker presets.
  const PRESET_OPTION = '@checker-preset';
  const SCOPES = [
    ['function', 'Function', 'One run of the function on screen per value, with its exploded graph: nodes, sinks, calls, reports, budget.'],
    ['tu', 'Whole TU', 'One whole-TU run (every function, no exploded graph) per value, against the TU with its saved options: reports added and removed, functions cut short, blocks reached, time.'],
    ['project', 'Project…', 'The same on TUs of compile_commands.json: you pick which (a folder, a sample across the project, every TU) and see how many clang runs that is before it starts. Saved, up-to-date TU runs are the baseline without a run.'],
  ];
  function compareSection(m, available, byName) {
    const c = S.cmp;
    const scope = c.scope || 'function';
    const presets = (m.catalog && m.catalog.presets) || [];
    const presetOpt = scope !== 'function' && presets.length
      ? { name: PRESET_OPTION, type: 'enum', values: presets.map((p) => p.id), labels: Object.fromEntries(presets.map((p) => [p.id, p.label])) } : null;
    const a = c.option === PRESET_OPTION ? presetOpt : byName.get(c.option);
    const choices = a ? (a.type === 'bool' ? ['true', 'false'] : a.values) : null;
    if (a && !c.values) c.values = a === presetOpt ? presets.map((p) => p.id) : suggestedValues(a);
    const fnName = m.functionName;
    const pick = el('select', { onchange: (e) => { S.cmp = Object.assign(S.cmp, { option: e.target.value, values: null, text: null, error: null, serror: null }); render(); } },
      el('option', { value: '' }, 'Choose an option…'),
      presetOpt ? el('optgroup', { label: 'Strategy' }, el('option', { value: PRESET_OPTION, selected: c.option === PRESET_OPTION || undefined }, 'Checker preset')) : null,
      (m.options.groups || []).map((g) => el('optgroup', { label: g.title },
        g.names.filter((n) => byName.has(n)).map((n) => el('option', { value: n, selected: n === c.option || undefined }, n)))),
      el('optgroup', { label: 'Other analyzer options' }, available.filter((x) => !x.checker && !x.name.includes(':') && !(m.options.featured || []).includes(x.name))
        .map((x) => el('option', { value: x.name, selected: x.name === c.option || undefined }, x.name))),
      el('optgroup', { label: 'Checker options' }, available.filter((x) => x.checker || x.name.includes(':'))
        .map((x) => el('option', { value: x.name, selected: x.name === c.option || undefined }, x.name))));
    let values = null;
    if (a && choices && choices.length) {
      values = el('span', { class: 'cmp-values' }, choices.map((v) => el('label', { title: a.labels ? (presets.find((p) => p.id === v) || {}).description || '' : '' },
        el('input', { type: 'checkbox', checked: c.values.includes(v) || undefined, onchange: (e) => {
          c.values = e.target.checked ? [...new Set([...c.values, v])] : c.values.filter((x) => x !== v);
          runBtn.disabled = !canRun();
        } }), ' ' + (a.labels ? a.labels[v] || v : v))));
    } else if (a) {
      values = el('input', { type: 'text', class: 'cmp-text', placeholder: 'Values, comma-separated', value: c.text ?? c.values.join(', '),
        oninput: (e) => { c.text = e.target.value; c.values = e.target.value.split(',').map((x) => x.trim()).filter(Boolean); runBtn.disabled = !canRun(); } });
    }
    const busy = c.running || !!c.srun;
    const ready = scope === 'function' ? !!fnName : scope === 'tu' ? !!m.file : true;
    const canRun = () => !!(ready && a && c.values && c.values.length && !busy);
    const target = scope === 'function' ? fnName : scope === 'tu' ? m.fileName : 'TUs of the project';
    const runLabel = c.running ? `Running ${c.done}/${c.total}…`
      : c.srun ? `Running ${c.srun.done}/${c.srun.total}…`
      : !ready ? 'Compare' : scope === 'project' ? 'Compare on the project…' : `Compare on ${target}`;
    const runBtn = btn(runLabel, () => {
      if (scope === 'function') {
        c.running = true; c.done = 0; c.total = c.values.length; c.error = null;
      } else {
        c.srun = { done: 0, total: 0, label: '' }; c.serror = null;
      }
      post({ type: 'compareOption', option: c.option, values: c.values, scope });
      render();
    }, 'primary', SCOPES.find((x) => x[0] === scope)[2]);
    runBtn.disabled = !canRun();
    const scopeBar = el('span', { class: 'cmp-scope' }, el('span', { class: 'note' }, 'Compare on:'),
      SCOPES.map(([id, label, title]) => {
        const b = btn(label, () => {
          c.scope = id;
          if (id === 'function' && c.option === PRESET_OPTION) Object.assign(c, { option: '', values: null });
          render();
        }, id === scope ? 'small on' : 'small', title);
        b.disabled = busy;
        return b;
      }));
    const why = scope === 'function' ? (fnName ? null : 'Open a function to compare: each value is one run of that function.')
      : scope === 'tu' ? `Each value is one run of every function of ${m.fileName}, without the exploded graph; the TU with its saved options is the baseline.`
      : 'Each value is one whole-TU run of each TU you pick next; you see how many clang runs that is before anything starts.';
    const sr = c.sresult;
    return fold('compare', 'Compare values', null, el('div', { class: 'cmp' },
      el('div', { class: 'toolbar' }, scopeBar),
      why ? el('p', { class: 'note' }, why) : null,
      el('div', { class: 'toolbar' }, pick, values, runBtn,
        c.srun ? btn('Stop', () => post({ type: 'stopCompare' }), 'small', 'Stop the comparison: the TUs done so far are lined up') : null),
      c.srun && c.srun.total ? el('p', { class: 'note' }, `${c.srun.label}: ${c.srun.done} of ${c.srun.total} runs`, c.srun.file ? ` · ${c.srun.file}` : '', c.srun.plan ? ` (${c.srun.plan})` : '') : null,
      scope === 'function' && c.error ? el('p', { class: 'warn' }, c.error) : null,
      scope !== 'function' && c.serror ? el('p', { class: 'warn' }, c.serror) : null,
      scope === 'function' && c.result ? compareTable(m, c.result) : null,
      scope !== 'function' && sr && (scope === sr.scope) ? scopeTable(m, sr) : null), { open: true, id: 'cmp' });
  }
  /** The checkers of a TU comparison, folded behind their count (a comparison kept before they were a list has them as one line). */
  function scopeCheckers(r) {
    const old = !r.checkers && r.checkersNote && r.checkersNote.includes(': ') ? r.checkersNote.slice(r.checkersNote.indexOf(': ') + 2).split(', ') : null;
    const list = r.checkers || old;
    return list && list.length ? checkerList(list, 'the TU\'s own') : null;
  }
  // A whole-TU or project comparison (src/scopeCompare.ts): a row per value, then the TUs that differ.
  function scopeTable(m, r) {
    const presets = (m.catalog && m.catalog.presets) || [];
    const name = r.option === PRESET_OPTION ? 'checker preset' : r.option;
    const show = (v) => (r.option === PRESET_OPTION ? ((presets.find((p) => p.id === v) || {}).label || v) : v);
    const base = r.rows[0];
    const pct = (x) => (x.totalBlocks ? `${Math.round((1000 * (x.totalBlocks - x.unreachableBlocks)) / x.totalBlocks) / 10}%` : '?');
    const secs = (ms) => (ms < 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);
    const delta = (v, b) => (v === undefined ? '?' : b === undefined || v === b ? String(v) : `${v} (${v > b ? '+' : '−'}${Math.abs(v - b)})`);
    const stale = r.scope === 'tu' && r.file && m.file && !m.file.endsWith(r.file);
    const where = r.scope === 'tu' ? (r.file || '') : `${r.files.length} TU${r.files.length === 1 ? '' : 's'}${r.planned > r.files.length ? ` of ${r.planned} planned` : ''}`;
    const sameAll = r.rows.slice(1).every((x) => !x.addedCount && !x.removedCount && !x.newlyCut.length && !x.noLongerCut.length && !(x.cutChanged || []).length && x.failed === base.failed);
    const reportLine = (x, sign, cls) => el('div', { class: cls + ' link', title: `${x.tu}${x.function ? ' · ' + x.function : ''}`,
      onclick: () => post({ type: 'openCompareTu', tu: x.tu, file: x.file, line: x.line, column: x.column }) },
      `${sign} ${x.checker ? '[' + x.checker + '] ' : ''}${x.label}`, r.scope === 'project' ? el('span', { class: 'note' }, ` · ${x.tu}`) : null);
    return el('div', {},
      el('p', { class: 'note' }, el('code', {}, name), ` on ${where}`, stale ? el('span', { class: 'warn' }, ' (another file; compare again for this one)') : null,
        r.scope === 'project' && r.option !== PRESET_OPTION ? " · each file's own checkers" : '',
        ` · ${r.runs} clang run${r.runs === 1 ? '' : 's'}${r.baselineSaved ? `, ${r.baselineSaved} baseline${r.baselineSaved === 1 ? '' : 's'} from the saved reports` : ''}, ${secs(r.wallMs)}`,
        r.stopped ? el('span', { class: 'warn' }, ' · stopped: only the TUs done with every value are lined up') : null),
      scopeCheckers(r),
      el('table', { class: 'cmp-table' },
        el('tr', {}, ['Value', 'TUs', 'Reports', 'Cut short', 'Blocks reached', 'Failed', 'clang time', ''].map((h) => el('th', {}, h))),
        r.rows.map((x) => el('tr', { class: x.baseline ? 'cur' : '' },
          el('td', { class: 'mono' }, show(x.value), x.baseline ? el('span', { class: 'badge', title: 'Each TU with its saved options' }, 'baseline') : null),
          el('td', { title: x.reused ? `${x.reused} TU(s) already use this value: their baseline counts` : '' }, String(x.files)),
          el('td', { title: x.baseline ? '' : `${x.addedCount} report(s) the baseline lacks, ${x.removedCount} of the baseline's gone` },
            String(x.reports), x.addedCount ? el('span', { class: 'add' }, ` +${x.addedCount}`) : null, x.removedCount ? el('span', { class: 'del' }, ` −${x.removedCount}`) : null),
          el('td', { class: x.budgetHit ? 'warn' : '', title: [...x.newlyCut.map((t) => '+ ' + t), ...x.noLongerCut.map((t) => '− ' + t)].join('\n') },
            x.budgetHit === undefined ? '?' : `${x.budgetHit} of ${x.functions}`,
            x.newlyCut.length ? el('span', { class: 'del' }, ` +${x.newlyCut.length}`) : null, x.noLongerCut.length ? el('span', { class: 'add' }, ` −${x.noLongerCut.length}`) : null),
          el('td', {}, pct(x)),
          el('td', { class: x.failed ? 'warn' : '' }, delta(x.failed, x.baseline ? undefined : base.failed)),
          el('td', {}, secs(x.timeMs)),
          el('td', {}, x.baseline ? null : r.scope === 'tu'
            ? btn('Use for this file', () => post({ type: 'useCompareValue', option: r.option, value: x.value, target: 'file' }), '', `Save ${r.option === PRESET_OPTION ? 'the ' + show(x.value) + ' checkers' : optSet(r.option, x.value)} for this file and re-run`)
            : btn('Use for the project', () => post({ type: 'useCompareValue', option: r.option, value: x.value, target: 'project' }), '', `Save ${r.option === PRESET_OPTION ? 'the ' + show(x.value) + ' checkers' : optSet(r.option, x.value)} in the project defaults (a file's own options still win)`))))),
      sameAll ? el('p', { class: 'note' }, 'Every value gives the same reports, budget hits and failures as the baseline on these TUs.') : null,
      r.rows.slice(1).some((x) => x.addedCount || x.removedCount)
        ? el('details', { open: r.scope === 'tu' || undefined }, el('summary', {}, 'Reports that differ from the baseline'),
            el('div', { class: 'plain mono' }, r.rows.slice(1).filter((x) => x.addedCount || x.removedCount).map((x) =>
              el('div', { class: 'cmp-diff' }, el('b', {}, show(x.value) + ': '),
                x.added.map((t) => reportLine(t, '+', 'add')), x.removed.map((t) => reportLine(t, '−', 'del')),
                x.added.length + x.removed.length < x.addedCount + x.removedCount ? el('div', { class: 'note' }, `… and ${x.addedCount + x.removedCount - x.added.length - x.removed.length} more`) : null))))
        : null,
      r.rows.slice(1).some((x) => x.newlyCut.length || x.noLongerCut.length || (x.cutChanged || []).length)
        ? el('details', {}, el('summary', {}, 'Functions the budget cuts short, against the baseline'),
            el('p', { class: 'note' }, 'A function is cut short when the block visit limit (-analyzer-max-loop: a block entered that many times on one path, as a loop does) or the node budget (max-nodes) stops its exploration. A higher loop limit lets paths go further around loops, so they use more nodes: a function can then run out of the node budget instead.'),
            el('div', { class: 'plain mono' }, r.rows.slice(1).filter((x) => x.newlyCut.length || x.noLongerCut.length || (x.cutChanged || []).length).map((x) =>
              el('div', { class: 'cmp-diff' }, el('b', {}, show(x.value) + ': '),
                x.newlyCut.map((t) => el('div', { class: 'del' }, '+ ' + t)), x.noLongerCut.map((t) => el('div', { class: 'add' }, '− ' + t)),
                (x.cutChanged || []).map((t) => el('div', { class: 'note' }, '~ ' + t))))))
        : null,
      r.scope === 'project' && r.diffs.length
        ? el('details', { open: true }, el('summary', {}, `TUs that differ (${r.diffs.length} of ${r.files.length})`),
            el('table', { class: 'cmp-table' },
              el('tr', {}, el('th', {}, 'TU'), el('th', {}, 'Baseline'), r.rows.slice(1).map((x) => el('th', {}, show(x.value)))),
              r.diffs.slice(0, 100).map((d) => el('tr', {},
                el('td', { class: 'mono' }, link(d.tu, () => post({ type: 'openCompareTu', tu: d.tu })), d.baseline.error ? el('span', { class: 'warn', title: d.baseline.error }, ' ⚠') : null),
                el('td', {}, String(d.baseline.reports)),
                d.values.map((v) => el('td', { class: v.same ? 'note' : '', title: v.error || '' },
                  v.error ? el('span', { class: 'warn' }, 'failed') : String(v.reports),
                  v.added ? el('span', { class: 'add' }, ` +${v.added}`) : null, v.removed ? el('span', { class: 'del' }, ` −${v.removed}`) : null,
                  v.budgetHit !== undefined && d.baseline.budgetHit !== undefined && v.budgetHit !== d.baseline.budgetHit
                    ? el('span', { class: 'note', title: 'functions cut short' }, ` ✂${v.budgetHit}`) : null))))),
            r.diffs.length > 100 ? el('p', { class: 'note' }, `… and ${r.diffs.length - 100} more TUs (all in .vscode/csa-inspector-compare.json)`) : null)
        : null,
    );
  }
  function compareTable(m, r) {
    const base = r.rows.find((x) => x.current);
    const delta = (v, b) => (v === undefined || v === null ? '?' : b === undefined || b === null || v === b ? String(v) : `${v} (${v > b ? '+' : '−'}${Math.abs(v - b)})`);
    const stale = r.functionName !== m.functionName || r.file !== m.file;
    return el('div', {},
      el('p', { class: 'note' }, el('code', {}, r.option), ` on ${r.functionName}`, stale ? el('span', { class: 'warn' }, ' (another function; compare again for this one)') : null,
        r.effective !== undefined ? ` · current value: ${r.effective === '' ? '""' : r.effective}` : ''),
      checkerList(r.checkers, 'path-sensitive, with debug.Stats'),
      r.noEgraph ? el('p', { class: 'note' }, 'No node counts: ' + r.noEgraph) : null,
      el('table', { class: 'cmp-table' },
        el('tr', {}, ['Value', 'Nodes', 'Sinks', 'Calls', 'Reports', 'Not reached', 'Budget', 'Time', ''].map((h) => el('th', {}, h))),
        r.rows.map((x) => el('tr', { class: x.current ? 'cur' : '' },
          el('td', { class: 'mono' }, x.value, x.current ? el('span', { class: 'badge' }, 'current') : null,
            x.error && x.nodes !== undefined ? el('span', { class: 'warn', title: x.error }, ' ⚠') : null),
          x.error && x.nodes === undefined
            ? el('td', { colspan: 7, class: 'warn' }, x.error)
            : [
                el('td', {}, delta(x.nodes, base && base.nodes)),
                el('td', {}, delta(x.sinks, base && base.sinks)),
                el('td', {}, delta(x.calls, base && base.calls)),
                el('td', { title: [...x.newReports.map((t) => '+ ' + t), ...x.goneReports.map((t) => '− ' + t)].join('\n') },
                  String(x.reports.length), x.newReports.length ? el('span', { class: 'add' }, ` +${x.newReports.length}`) : null,
                  x.goneReports.length ? el('span', { class: 'del' }, ` −${x.goneReports.length}`) : null),
                el('td', {}, x.totalBlocks !== undefined ? `${x.unreachableBlocks}/${x.totalBlocks}` : '?'),
                el('td', { class: x.limits && x.limits.length ? 'warn' : '' }, x.limits ? (x.limits.length ? x.limits.join(', ') : 'within') : '?'),
                el('td', {}, x.ms !== undefined ? `${x.ms} ms` : `${x.wallMs} ms (run)`),
              ],
          el('td', {}, x.current || (x.error && x.nodes === undefined) ? null : btn('Use for this file', () => post({ type: 'setFileOption', option: r.option, value: x.value }), '', `Save ${optSet(r.option, x.value)} for this file and re-run`)))),
      ),
      r.rows.some((x) => x.newReports.length || x.goneReports.length)
        ? el('details', {}, el('summary', {}, 'Reports that differ from the current value'),
            el('ul', { class: 'plain mono' }, r.rows.filter((x) => x.newReports.length || x.goneReports.length).map((x) =>
              el('li', {}, el('b', {}, x.value + ': '), x.newReports.map((t) => el('div', { class: 'add' }, '+ ' + t)), x.goneReports.map((t) => el('div', { class: 'del' }, '− ' + t))))))
        : null,
    );
  }

  function toolchainCount(tc) {
    const errors = tc.problems.filter((p) => p.level === 'error').length;
    const n = errors || tc.problems.length;
    return `${n} ${errors ? 'problem' : 'limitation'}${n === 1 ? '' : 's'}`;
  }

  // What the clang on this machine can do; it runs where the extension runs.
  function toolchainView(tc) {
    if (!tc) return null;
    // optional: something most clangs come without (Z3), so its absence is no fault.
    const mark = (ok, text, optional) => el('tr', {}, el('td', { class: ok ? 'ok' : optional ? 'opt' : 'no' }, ok ? '✓' : optional ? '–' : '✗'), el('td', {}, text));
    // The clang field: a path typed, browsed to, or one of the clangs found here.
    // The extension checks it and saves it in csaInspector.clangPath.
    const c = S.clang || {};
    // The section stays open afterwards: the result of the check is in it.
    const keepOpen = () => { S.layout[foldKey('toolchain')] = true; saveLayout(); };
    const use = (p) => { keepOpen(); S.clang = { busy: true, draft: p }; post({ type: 'setClang', path: p }); render(); };
    const input = el('input', {
      type: 'text', class: 'mono', spellcheck: false, value: c.draft !== undefined ? c.draft : tc.clangPath,
      placeholder: 'clang, or its LLVM folder: ~/Tools/LLVM-19.1.7-Linux-X64',
      oninput: (e) => { S.clang = Object.assign(S.clang || {}, { draft: e.target.value }); },
      onkeydown: (e) => { if (e.key === 'Enter') use(e.target.value); },
    });
    const why = new Map((tc.passedOver || []).map((o) => [o.clang, o.why]));
    const others = (tc.candidates || []).filter((o) => o.path !== tc.clangPath);
    const how = tc.setting ? `Set in csaInspector.clangPath, in ${tc.setting}.`
      : !tc.from ? '' : tc.found ? `Found ${tc.from === 'PATH' ? 'on PATH' : 'in ' + tc.from}.` : `Named by ${tc.from}.`;
    return fold('toolchain', `Toolchain on ${tc.host}`,
      tc.problems.length ? el('span', { class: 'warn' }, toolchainCount(tc)) : el('span', { class: 'fold-count' }, 'everything the views need'), [
        el('div', { class: 'toolbar clang-pick' },
          el('b', {}, 'clang'), input,
          c.busy ? el('span', { class: 'note' }, 'Checking…') : [
            btn('Use & check', () => use(input.value), 'primary', 'Check this clang (the binary, or the LLVM folder it is in) and use it from now on. The clang already in use is checked again.'),
            btn('Browse…', () => { keepOpen(); S.clang = Object.assign(S.clang || {}, { busy: true }); post({ type: 'browseClang' }); render(); }),
            tc.setting ? btn('Find automatically', () => use(''), '', 'Clear csaInspector.clangPath: take the most capable clang found on this machine') : null,
          ]),
        c.error ? el('p', { class: 'err' }, 'Not used: ', c.error) : null,
        el('p', { class: 'note' }, tc.clangVersion ? tc.clangVersion + '. ' : '', how),
        others.length ? el('p', { class: 'note' }, 'Also on this machine: ', others.map((o, i) => [i ? ' · ' : '',
          el('span', { class: 'link mono', title: `Check and use this clang (found ${o.from === 'PATH' ? 'on PATH' : 'in ' + o.from})`, onclick: () => use(o.path) }, o.path),
          why.has(o.path) ? ` (${why.get(o.path)})` : ''])) : null,
        tc.clangVersion ? el('table', {},
          mark(tc.canAnalyze, 'Runs the analyzer'),
          mark(tc.egraph, 'Dumps the exploded graph (Exploded graph tab, checker timelines)'),
          mark(tc.headers, 'Finds builtin and C library headers with no extra flags'),
          mark(tc.debugCheckers > 0, `Debug checkers: ${tc.debugCheckers}`),
          mark(tc.ctu, `clang-extdef-mapping for CTU: ${tc.ctu ? tc.extdefVersion || 'yes' : 'not found (' + tc.extdefMappingPath + ')'}`),
          mark(tc.z3, `Z3: ${tc.z3 ? `built in${tc.z3Solver && tc.z3Solver !== 'z3' ? ` (as the solver: -analyzer-constraints=${tc.z3Solver})` : ''}` : 'not built in (crosscheck-with-z3, "Check with Z3" and the Z3 solver need it)'}`, true)) : null,
        tc.problems.length ? el('ul', {}, tc.problems.map((p) => el('li', { class: p.level === 'error' ? 'err' : 'warn' }, p.text))) : null,
      ], { open: tc.problems.length > 0, cls: 'toolchain' });
  }

  // ---------- Notes ----------
  // Notes live in .vscode/csa-inspector-notes.json; the extension places each one
  // on the views on screen (status, `at`) and sends them in the model.
  const VIEW_NAME = { cfg: 'CFG', egraph: 'Exploded graph', callgraph: 'Call graph' };
  const NOTE_PREFIX = { cfg: 'cfg-B', egraph: 'eg-', callgraph: 'cg-' };
  const onScreen = (n) => n.at !== undefined && n.status !== 'missing' && n.status !== 'elsewhere';
  const allNotes = () => (S.model && S.model.notes) || [];
  const notesAt = (view, key) => allNotes().filter((n) => n.view === view && onScreen(n) && n.at === String(key));
  const notedIds = (view) => new Set(allNotes().filter((n) => n.view === view && onScreen(n)).map((n) => n.at));

  /** How a node is shown now: B5, #41, fill_buffer. */
  function placeOf(n) {
    if (n.view === 'cfg') return 'B' + n.at;
    if (n.view === 'egraph') {
      const node = S.model.egraph && S.model.egraph.nodes.find((x) => x.id === n.at);
      const pid = node && node.points.map((p) => p.node_id).find((x) => x !== undefined);
      return pid !== undefined ? '#' + pid : n.at;
    }
    return n.at;
  }

  /** A numbered badge on each node that has notes; its tooltip is the notes. */
  function markNotes(view, kind) {
    if (!view || !view.svg) return;
    view.svg.querySelectorAll('g.note-badge').forEach((b) => b.remove());
    const byNode = new Map();
    for (const n of allNotes()) {
      if (n.view !== kind || !onScreen(n)) continue;
      const id = NOTE_PREFIX[kind] + n.at;
      if (!byNode.has(id)) byNode.set(id, []);
      byNode.get(id).push(n);
    }
    const NS = 'http://www.w3.org/2000/svg';
    const svgEl = (tag, attrs) => {
      const e = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
      return e;
    };
    for (const [id, list] of byNode) {
      const g = view.node(id);
      if (!g) continue;
      const box = g.getBBox();
      const x = box.x + box.width - 2, y = box.y + 2;
      const badge = svgEl('g', { class: 'note-badge' });
      const tip = svgEl('title', {});
      tip.textContent = list.map((n) => n.text).join('\n\n');
      const label = svgEl('text', { x, y: y + 3.5, 'text-anchor': 'middle' });
      label.textContent = String(list.length);
      badge.append(tip, svgEl('circle', { cx: x, cy: y, r: 7.5 }), label);
      g.append(badge);
    }
  }

  const noteTime = (iso) => {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  };

  /** One note: text, time, status, edit and delete. `withPlace` adds where it is (Notes tab). */
  function noteItem(n, withPlace) {
    const item = el('div', { class: 'note-item' + (n.status === 'changed' || n.status === 'missing' ? ' stale' : '') });
    const oldId = (n.label.match(/^(#\d+|B\d+)/) || [n.label])[0];
    const status =
      n.status === 'moved' ? (withPlace ? `was ${oldId}` : `written on ${oldId}`) :
      n.status === 'changed' ? 'node changed since' :
      n.status === 'missing' ? 'not in this run' : null;
    const statusTitle =
      n.status === 'moved' ? `Same content, other id: written on ${n.label}, now ${placeOf(n)}.` :
      n.status === 'changed' ? `Written on ${n.label}; the node with this id has other content now.` :
      n.status === 'missing' ? `No ${VIEW_NAME[n.view]} node like ${n.label} in this run.` : undefined;
    // Where the note is now: for a node that moved, its new id with the old description.
    const place = n.status === 'moved' ? n.label.replace(/^(#\d+|B\d+)/, placeOf(n)) : n.label;
    const openTitle = n.status === 'elsewhere'
      ? `Open ${n.view === 'callgraph' ? n.file : n.function + ' in ' + n.file} (runs clang)`
      : `Show it in the ${VIEW_NAME[n.view] || n.view} tab`;
    const show = () => {
      item.innerHTML = '';
      let armed = null;
      const del = link('Delete', () => {
        if (armed) {
          clearTimeout(armed);
          post({ type: 'deleteNote', id: n.id });
          return;
        }
        del.textContent = 'Click again to delete';
        armed = setTimeout(() => { armed = null; del.textContent = 'Delete'; }, 3000);
      });
      add(item,
        withPlace ? el('div', { class: 'note-place' },
          el('span', { class: 'note-view' }, VIEW_NAME[n.view] || n.view), ' ',
          n.status === 'missing'
            ? el('span', { class: 'mono' }, place)
            : el('span', { class: 'link mono', title: openTitle, onclick: () => post({ type: 'openNote', id: n.id }) }, place)) : null,
        el('div', { class: 'note-text' }, n.text),
        el('div', { class: 'note-meta' },
          status ? el('span', { class: n.status === 'moved' ? '' : 'warn', title: statusTitle }, status) : null,
          el('span', { title: n.updated !== n.created ? 'Written ' + noteTime(n.created) + ', edited ' + noteTime(n.updated) : undefined }, noteTime(n.updated)),
          link('Edit', edit),
          del));
    };
    const edit = () => {
      item.innerHTML = '';
      const box = el('textarea', { class: 'note-input', rows: Math.min(8, Math.max(2, n.text.split('\n').length + 1)) });
      box.value = n.text;
      const save = () => post({ type: 'editNote', id: n.id, text: box.value });
      box.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
        if (e.key === 'Escape') { e.preventDefault(); show(); }
      });
      add(item, box, el('div', { class: 'actions' }, btn('Save', save, 'primary', 'Ctrl+Enter / Cmd+Enter. Saving an empty note deletes it.'), btn('Cancel', show)));
      box.focus();
    };
    show();
    return item;
  }

  /** The notes on one node and a box to add one, for a side panel. */
  function notesSection(view, key) {
    if (key === undefined || key === null) return null;
    const mine = notesAt(view, key);
    const input = el('textarea', { class: 'note-input', rows: 2, placeholder: 'Add a note on this node' });
    const submit = () => {
      if (!input.value.trim()) return;
      post({ type: 'addNote', view, key: String(key), text: input.value });
      // The panel is redrawn when the notes come back; re-enable if they don't.
      input.disabled = true;
      setTimeout(() => { input.disabled = false; }, 4000);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    });
    return el('div', { class: 'notes' },
      el('h4', {}, mine.length ? `Notes (${mine.length})` : 'Notes'),
      mine.map((n) => noteItem(n, false)),
      input,
      el('div', { class: 'actions' }, btn('Add note', submit, '', 'Ctrl+Enter / Cmd+Enter. Saved in .vscode/csa-inspector-notes.json')));
  }

  /** Select a note's node on its tab (the extension sends this, or puts it in the model). */
  function applyNoteFocus(tab, key) {
    S.tab = tab;
    if (key === undefined || key === null) return;
    if (tab === 'cfg') S.selected.cfg = Number(key);
    else if (tab === 'egraph') {
      S.selected.egraph = key;
      S.egFocusPending = true;
    } else S.selected.callgraph = key;
  }

  function tabNotes(m) {
    const notes = m.notes || [];
    const pane = el('div', { class: 'pane notes-pane' },
      el('div', { class: 'toolbar' },
        el('h3', { style: 'margin:0 auto 0 0' }, 'Notes'),
        btn('Open notes file', () => post({ type: 'openNotesJson' }), '', '.vscode/csa-inspector-notes.json: commit it to share notes')));
    if (!notes.length) {
      pane.append(el('p', { class: 'note' }, 'No notes yet. Select a CFG block, an exploded graph node or a function in the call graph, and add one in the side panel.'));
      return pane;
    }
    // One group per file and function; the function on screen first, then its file.
    const groups = new Map();
    for (const n of notes) {
      const fn = n.view === 'callgraph' ? '' : n.function || '';
      const k = n.file + '\n' + fn;
      if (!groups.has(k)) groups.set(k, { file: n.file, fn, notes: [] });
      groups.get(k).notes.push(n);
    }
    const here = (g) => g.notes.some((n) => n.status !== 'elsewhere');
    const rank = (g) => (here(g) ? (g.fn ? 0 : 1) : 2);
    const sorted = [...groups.values()].sort((a, b) => rank(a) - rank(b) || a.file.localeCompare(b.file) || a.fn.localeCompare(b.fn));
    for (const g of sorted) {
      g.notes.sort((a, b) => a.created.localeCompare(b.created));
      add(pane, el('div', { class: 'notes-group' },
        el('h4', {}, el('span', { class: 'mono' }, g.file), g.fn ? [' › ', el('span', { class: 'mono' }, g.fn)] : ' · call graph'),
        g.notes.map((n) => noteItem(n, true))));
    }
    return pane;
  }

  // ---------- Raw ----------
  function tabRaw(m) {
    return el('div', { class: 'pane' },
      m.raw.map((r) => el('details', {},
        el('summary', {}, el('b', {}, r.name), ` (exit ${r.exitCode})`),
        el('pre', { class: 'note' }, r.command),
        el('pre', {}, r.output || '(no output)'))));
  }

  // ---------- Agent mode ----------
  // A question about the code, answered by the model the user set up, from the
  // steps it takes (agentCommands.ts). Left: the sessions. Middle: the questions,
  // the step cards and the answers. Right: the step chosen, drawn.
  function modeToggle() {
    return el('div', { class: 'mode-toggle' },
      el('button', { class: S.mode === 'inspector' ? 'active' : '', onclick: () => setMode('inspector'), title: 'The analyzer views of a function' }, 'Inspector'),
      el('button', { class: S.mode === 'agent' ? 'active' : '', onclick: () => setMode('agent'), title: 'Ask about the code: the agent answers from the call graph and analyzer runs' }, 'Agent'));
  }
  function setMode(mode) {
    if (S.mode === mode) return;
    S.mode = mode;
    if (mode !== 'agent') closeSettings();
    if (mode === 'agent') post({ type: 'agentState' });
    render();
  }

  const agentSteps = (st) => (st ? [...(st.session ? st.session.turns.flatMap((t) => t.steps) : []), ...(st.running ? st.running.steps : [])] : []);
  const findStep = (st, n) => agentSteps(st).find((s) => s.n === n);
  /** The step drawn when none was clicked: the newest one while the agent works, else the first one the last answer cites. */
  function defaultStep(st) {
    if (!st) return undefined;
    if (st.running) return st.running.steps[st.running.steps.length - 1];
    const turns = st.session ? st.session.turns : [];
    const t = turns[turns.length - 1];
    if (!t || !t.steps.length) return undefined;
    return (t.citations.length && t.steps.find((s) => s.n === t.citations[0])) || t.steps[t.steps.length - 1];
  }
  const ms = (n) => (n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`);
  /** The number of the step on the right: the one clicked, else the default. */
  const shownN = () => (S.agent.sel !== null ? S.agent.sel : (defaultStep(S.agent.state) || {}).n);
  function markShown() {
    const n = shownN();
    app.querySelectorAll('.ag-step').forEach((c) => c.classList.toggle('selected', Number(c.getAttribute('data-step')) === n));
  }

  /** "src/taint_flow.c:49:10" or "49:10" (in `file`): a link that opens the place. */
  function locLink(loc, file) {
    const m = /^(?:(.*):)?(\d+):(\d+)$/.exec(loc || '');
    if (!m) return loc ? el('span', { class: 'mono' }, loc) : null;
    const f = m[1] || file;
    return el('span', { class: 'link mono', title: `Open ${f}:${m[2]}`, onclick: (e) => { e.stopPropagation(); post({ type: 'agentReveal', file: f, line: Number(m[2]), column: Number(m[3]) }); } }, loc);
  }
  const fileLink = (file, line) => (file ? el('span', { class: 'link mono', title: 'Open ' + file, onclick: (e) => { e.stopPropagation(); post({ type: 'agentReveal', file, line: line || 1 }); } }, file) : null);
  /** Opens a function in Inspector mode. */
  function inspectFn(file, fn) {
    S.mode = 'inspector';
    render();
    post({ type: 'agentInspect', file, fn });
  }

  // ----- The model's answer -----
  // Its Markdown, read by media/markdown.js, drawn with the page's own elements:
  // headings, lists, tables, code, quotes, and [step N] as links. Never HTML.
  function mdInline(pieces) {
    return pieces.map((p) => {
      if (typeof p === 'string') return p;
      switch (p.type) {
        case 'code': return el('code', {}, p.text);
        case 'strong': return el('strong', {}, mdInline(p.children));
        case 'em': return el('em', {}, mdInline(p.children));
        case 'del': return el('del', {}, mdInline(p.children));
        // http(s) and mailto only; VS Code opens them outside the panel.
        case 'link': return el('a', { href: p.href, title: p.href }, mdInline(p.children));
        case 'br': return el('br', {});
        case 'cite': return citation(p.steps);
        default: return null;
      }
    });
  }
  /** "[step 2]", "[steps 1, 3]", "[step 2-4]": each number a link to its step. */
  function citation(nums) {
    return el('span', { class: 'ag-cite' }, '[', nums.map((n, i) => [i ? ', ' : '', el('span', { class: 'link', title: 'Show step ' + n, onclick: () => selectStep(n) }, 'step ' + n)]), ']');
  }
  /** One block; in a tight list a paragraph is the item's text, without a gap around it. */
  function mdBlock(b, tight) {
    switch (b.type) {
      case 'paragraph': return tight ? mdInline(b.inline) : el('p', {}, mdInline(b.inline));
      case 'heading': return el('h' + b.level, {}, mdInline(b.inline));
      case 'code': return el('pre', { class: 'ag-code' }, b.text);
      case 'list':
        return el(b.ordered ? 'ol' : 'ul', { start: b.ordered && b.start !== 1 ? b.start : null },
          b.items.map((it) => el('li', {}, it.blocks.map((x) => mdBlock(x, b.tight)))));
      case 'quote': return el('blockquote', {}, b.blocks.map((x) => mdBlock(x)));
      case 'rule': return el('hr', {});
      case 'table': return mdTable(b);
      default: return null;
    }
  }
  /** A table scrolls sideways in its own box when it is wider than the conversation. */
  function mdTable(t) {
    const cls = (i) => [t.align[i] ? 'ag-' + t.align[i] : '', t.prose[i] ? 'ag-prose' : ''].join(' ').trim() || null;
    const cell = (tag, pieces, i) => el(tag, { class: cls(i) }, mdInline(pieces));
    return el('div', { class: 'ag-table' },
      el('table', {},
        el('thead', {}, el('tr', {}, t.head.map((c, i) => cell('th', c, i)))),
        t.rows.length ? el('tbody', {}, t.rows.map((r) => el('tr', {}, r.map((c, i) => cell('td', c, i))))) : null));
  }
  // A page from before markdown.js (the window runs an older extension) shows the text as it came.
  const mdBlocks = (text) => (window.csaMarkdown ? window.csaMarkdown.parse(text).map((b) => mdBlock(b)) : el('p', { class: 'ag-plain' }, text));

  function stepCard(s) {
    return el('div', { class: 'ag-step' + (shownN() === s.n ? ' selected' : '') + (s.ok ? '' : ' failed'), 'data-step': s.n, onclick: () => selectStep(s.n), title: 'Show this step on the right' },
      el('span', { class: 'ag-num' }, s.n),
      el('div', { class: 'ag-step-body' },
        el('div', { class: 'ag-step-head' }, el('b', {}, s.title), s.subtitle ? el('span', { class: 'mono ag-sub' }, s.subtitle) : null, el('span', { class: 'note ag-ms' }, ms(s.ms))),
        el('div', { class: 'ag-summary' }, s.ok ? s.summary : ['Failed: ', s.summary])));
  }
  function selectStep(n) {
    S.agent.sel = n;
    markShown();
    const pane = app.querySelector('.ag-evidence');
    if (pane) fillEvidence(pane, S.agent.state);
  }

  /** Under an answer: what it rests on, as links (the steps it cites, the warnings they found). */
  function evidenceLinks(t) {
    const links = [];
    for (const n of t.citations) {
      const s = t.steps.find((x) => x.n === n);
      if (!s) continue;
      links.push(el('span', { class: 'link', onclick: () => selectStep(n) }, `${s.title}, ${s.subtitle.split(' · ')[0]}`));
      const d = s.data;
      if (d && d.kind === 'run') for (const w of d.warnings.slice(0, 2)) links.push(el('span', {}, 'Warning, ', locLink(w.loc)));
      const tuReps = d && d.kind === 'tu' ? d.tu.reports : d && d.kind === 'reports' ? d.tus.flatMap((t) => t.reports) : [];
      // Two checkers can report the same place: one link for it.
      for (const loc of [...new Set(tuReps.map((w) => w.loc))].slice(0, 2)) links.push(el('span', {}, 'Report, ', locLink(loc)));
    }
    return links.length ? el('div', { class: 'ag-evidence-links note' }, 'Evidence: ', links.map((l, i) => [i ? ' · ' : '', l])) : null;
  }

  function turnView(t) {
    const tail = [
      t.citations.length ? `cites step${t.citations.length > 1 ? 's' : ''} ${t.citations.join(', ')}` : t.answer ? 'cites no step' : '',
      `${t.steps.length} step${t.steps.length === 1 ? '' : 's'}`,
      t.usage && t.usage.total ? `${t.usage.total} tokens` : '',
    ].filter(Boolean).join(' · ');
    return el('div', { class: 'ag-turn' },
      el('div', { class: 'ag-question' }, t.question),
      t.steps.map(stepCard),
      t.answer ? el('div', { class: 'ag-answer' }, mdBlocks(t.answer), evidenceLinks(t)) : null,
      t.stopped === 'max-steps' ? el('p', { class: 'note' }, 'The step limit was reached: the answer rests on the steps so far.') : null,
      t.stopped === 'aborted' ? el('p', { class: 'note' }, 'Stopped.') : null,
      t.stopped === 'error' ? el('div', { class: 'alert error' }, el('span', {}, 'No answer: ' + (t.error || 'the model API failed') + '. '), /\b40[13]\b/.test(t.error || '') ? link('Check the API key…', openSettings) : null) : null,
      el('div', { class: 'ag-meta note' }, tail));
  }
  function runningView(r) {
    return el('div', { class: 'ag-turn running' },
      el('div', { class: 'ag-question' }, r.question),
      el('div', { class: 'ag-live' }, r.steps.map(stepCard)),
      el('div', { class: 'ag-status' }, el('span', { class: 'ag-spinner' }), el('span', { class: 'ag-status-text' }, r.status)));
  }
  function setupCard(st) {
    return el('div', { class: 'ag-setup' },
      el('h3', {}, 'Connect a model'),
      el('p', {}, st.setup || 'The agent needs a model API.'),
      el('p', { class: 'note' }, 'Any OpenAI-compatible API works: OpenAI, DeepSeek, Kimi, or a server on this machine. The key stays in VS Code\'s secret storage and goes only to that API, with your question and what the tools find in your code.'),
      btn('Set up…', openSettings, 'primary', 'Base URL, API key and model'));
  }
  function introCard(st) {
    const sc = st.scope || {};
    const fn = sc.fn;
    const ex = fn
      ? [`Why does ${fn} get no warning?`, `Which calls in ${fn} are not inlined, and why?`, `Would CTU change what the analyzer finds in ${fn}?`]
      : sc.file
        ? [`What does the analyzer report in ${sc.fileName || 'this file'}, and where should I start?`, 'Which calls of this file go into other files?', 'Which functions did the analyzer give up on?']
        : ['Which reports in the project should I look at first?', 'Which files have the most reports?', 'Which calls go into other files?'];
    return el('div', { class: 'ag-intro' },
      el('p', {}, 'Ask about ', fn ? el('span', { class: 'mono' }, fn) : sc.file ? ['the whole TU of ', el('span', { class: 'mono' }, sc.fileName || sc.file)] : 'your project', '. The agent reads the reports you analyzed (a TU, or the project), looks at the project call graph, runs the analyzer and reads CFGs, and each thing it looks at is a step you can open. The answer cites the steps.'),
      el('div', { class: 'ag-examples' }, ex.map((q) => el('span', { class: 'ag-example', onclick: () => { S.agent.draft = q; const ta = app.querySelector('.ag-input'); if (ta) { ta.value = q; ta.focus(); } } }, q))));
  }

  /** The scopes the composer offers: the function and file the user is in, or the whole project. */
  function scopeChoices(st) {
    const sc = (st && st.scope) || {};
    const out = [];
    if (sc.fn) out.push(['function', `Function: ${sc.fn}`, { file: sc.file, fn: sc.fn }]);
    if (sc.file) out.push(['file', `Whole TU: ${sc.fileName || sc.file}`, { file: sc.file }]);
    out.push(['project', 'Project', {}]);
    return out;
  }
  const SEND_KEYS = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘Enter' : 'Ctrl+Enter';
  /** The models of the API in the settings: a pick makes it the model of the next question. The API and the key are in Settings. */
  function modelSelect(st) {
    if (!st || !st.configured) return btn('Set up…', openSettings, 'ag-model', 'Agent settings: the model API, its key and the model');
    const names = (st.models || []).includes(st.model) ? st.models : [st.model].concat(st.models || []);
    const sel = el('select', {
      class: 'ag-model', disabled: st.running ? true : undefined,
      title: st.running ? 'The agent is answering: the model can change after it' : `${st.model} at ${st.origin}${st.models ? '' : ' (the API has not listed its models)'}`,
      onchange: () => {
        if (sel.selectedOptions[0] && sel.selectedOptions[0].dataset.settings) {
          sel.value = st.model;
          openSettings();
        } else if (sel.value && sel.value !== st.model) {
          post({ type: 'agentSetModel', model: sel.value });
        }
      },
    },
    names.map((m) => el('option', { value: m, selected: m === st.model || undefined }, m)),
    el('option', { disabled: true }, '──────────'),
    el('option', { value: '', 'data-settings': '1' }, 'Settings…'));
    return sel;
  }
  function scopeSelect(st) {
    const choices = scopeChoices(st);
    // The narrowest scope, unless the user picked another that is still there.
    if (!S.agent.scope || !choices.some((c) => c[0] === S.agent.scope)) S.agent.scope = null;
    const pick = S.agent.scope || choices[0][0];
    return el('select', { class: 'ag-scope', title: 'What the question is about: the agent starts there', onchange: (e) => { S.agent.scope = e.target.value; } },
      choices.map(([v, label]) => el('option', { value: v, selected: v === pick || undefined }, label)));
  }
  function composer(st) {
    const running = !!(st && st.running);
    const ready = !!(st && st.configured);
    const ta = el('textarea', { class: 'ag-input', rows: 3, placeholder: `Ask about this function, its whole TU or the project (${SEND_KEYS} sends)`, disabled: !ready || undefined });
    ta.value = S.agent.draft;
    ta.addEventListener('input', () => { S.agent.draft = ta.value; });
    const send = () => {
      const q = ta.value.trim();
      if (!q || running || !ready) return;
      S.agent.draft = '';
      S.agent.sel = null;
      S.agent.toEnd = true;
      const now = scopeChoices(S.agent.state);
      const c = now.find((x) => x[0] === S.agent.scope) || now[0];
      post({ type: 'agentAsk', question: q, scope: c[2] });
    };
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
    });
    return el('div', { class: 'ag-composer' }, st && st.session && !st.session.continues && st.configured && !running ? el('p', { class: 'note ag-switch' }, `This session was asked of ${st.session.model}: a question now starts a new session with ${st.model}.`) : null,
      ta,
      el('div', { class: 'ag-controls' },
        el('span', { class: 'ag-ctl' }, el('label', { class: 'note' }, 'Model'), modelSelect(st)),
        el('span', { class: 'ag-ctl' }, el('label', { class: 'note' }, 'Scope'), scopeSelect(st)),
        el('span', { class: 'ag-ctl ag-send-ctl' },
          running
            ? btn('Stop', () => post({ type: 'agentStop' }), 'ag-send', 'Stop the model and the clang run in progress')
            : el('button', { class: 'primary ag-send', onclick: send, disabled: !ready || undefined, title: ready ? `Ask (${SEND_KEYS})` : 'Set up a model first' }, 'Send'))));
  }

  function sessionsList(st) {
    const q = S.agent.search.trim().toLowerCase();
    const all = st ? st.sessions : [];
    const list = all.filter((x) => !q || x.title.toLowerCase().includes(q) || (x.file || '').toLowerCase().includes(q) || (x.fn || '').toLowerCase().includes(q));
    const today = new Date().toDateString();
    const busy = !!(st && st.running);
    const meta = (x) => el('div', { class: 'note' }, [x.file || x.fn || 'project', `${x.steps} step${x.steps === 1 ? '' : 's'}`].join(' · '));
    const item = (x) => S.agent.confirmDelete === x.id
      ? el('div', { class: 'ag-session confirm' + (x.current ? ' current' : '') },
        el('div', { class: 'ag-session-title' }, x.title), meta(x),
        el('div', { class: 'ag-confirm' },
          el('span', {}, 'Delete this session?'),
          btn('Delete', () => { S.agent.confirmDelete = null; post({ type: 'agentDelete', id: x.id }); }, 'danger', 'Its file in .vscode/csa-agent/sessions goes too'),
          btn('Cancel', () => { S.agent.confirmDelete = null; repaintSessions(); })))
      : el('div', { class: 'ag-session' + (x.current ? ' current' : '') + (busy ? ' busy' : ''), title: busy ? 'The agent is answering: stop it to open another session' : x.title, onclick: () => { if (busy || x.current) return; S.agent.sel = null; post({ type: 'agentOpen', id: x.id }); } },
        busy && x.current ? null : el('button', { class: 'ag-del', title: 'Delete this session', onclick: (e) => { e.stopPropagation(); S.agent.confirmDelete = x.id; repaintSessions(); } }, '×'),
        el('div', { class: 'ag-session-title' }, x.title), meta(x));
    const todays = list.filter((x) => new Date(x.updated).toDateString() === today);
    const older = list.filter((x) => new Date(x.updated).toDateString() !== today);
    return el('div', { class: 'ag-session-list' },
      todays.length ? [el('h4', {}, 'Today'), todays.map(item)] : null,
      older.length ? [el('h4', {}, 'Earlier'), older.map(item)] : null,
      !list.length ? el('p', { class: 'note' }, q ? 'No session matches.' : 'No sessions yet. Each question you ask is kept here.') : null);
  }
  function repaintSessions() {
    const l = app.querySelector('.ag-session-list');
    if (l) l.replaceWith(sessionsList(S.agent.state));
  }
  function sessionsColumn(st) {
    const col = el('div', { class: 'ag-sessions' },
      el('button', { class: 'ag-new', disabled: (st && st.running) || undefined, title: 'The next question starts a new session', onclick: () => { S.agent.sel = null; post({ type: 'agentNew' }); } }, '+ New session'),
      el('input', { type: 'text', class: 'ag-search', placeholder: 'Search sessions', value: S.agent.search,
        oninput: (e) => { S.agent.search = e.target.value; repaintSessions(); } }),
      sessionsList(st));
    return col;
  }

  // ----- Agent settings: the model API, its key, the model, the limits -----
  // A dialog over Agent mode, outside #app, so that a state that comes in meanwhile keeps what is typed.
  // The key goes to the extension once, on Save (or to list the models of an API not saved yet); it never comes back.
  const PRESETS = [['OpenAI', 'https://api.openai.com/v1'], ['DeepSeek', 'https://api.deepseek.com'], ['Kimi', 'https://api.moonshot.ai/v1'], ['Local server', 'http://localhost:8080/v1']];
  let settingsBox = null;
  let modelsRequest = 0;
  const originOf = (url) => { try { const u = new URL(String(url).trim()); return /^https?:$/.test(u.protocol) ? u.origin : ''; } catch (e) { return ''; } };
  const isLocalUrl = (url) => { try { return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(String(url).trim()).hostname); } catch (e) { return false; } };
  function settingsKeys(e) {
    if (e.key === 'Escape' && settingsBox) { e.preventDefault(); e.stopPropagation(); closeSettings(); }
  }
  function closeSettings() {
    if (!settingsBox) return;
    settingsBox.root.remove();
    settingsBox = null;
    document.removeEventListener('keydown', settingsKeys, true);
  }
  function openSettings() {
    closeSettings();
    const st = S.agent.state;
    const cur = Object.assign({ baseUrl: '', model: '', hasKey: false, local: false, maxSteps: 8, maxTokens: 0, timeoutSeconds: 120 }, (st && st.settings) || {});
    const field = (type, value, attrs) => { const i = el('input', Object.assign({ type, class: 'ag-field', spellcheck: 'false', autocomplete: 'off' }, attrs || {})); i.value = value === undefined || value === null ? '' : String(value); return i; };
    const baseUrl = field('text', cur.baseUrl, { placeholder: 'https://api.deepseek.com', 'aria-label': 'Base URL' });
    const apiKey = field('password', '', { 'aria-label': 'API key' });
    const maxSteps = field('number', cur.maxSteps, { min: 1, max: 40, step: 1, class: 'ag-field ag-small' });
    const maxTokens = field('number', cur.maxTokens, { min: 0, step: 1000, class: 'ag-field ag-small' });
    const timeoutSeconds = field('number', cur.timeoutSeconds, { min: 10, max: 3600, step: 10, class: 'ag-field ag-small' });
    const keyHint = el('div', { class: 'note ag-hint' });
    const modelHint = el('div', { class: 'note ag-hint' });
    const modelBox = el('div', { class: 'ag-model-box' });
    const error = el('div', { class: 'alert error ag-set-error', hidden: true });
    const save = el('button', { class: 'primary' }, 'Save');
    // What is known of the key: for the origin of the saved base URL from the state, for another from the model list's answer.
    let known = { origin: originOf(cur.baseUrl), hasKey: cur.hasKey };
    let models = null;
    let typing = false;
    let modelCtl = null;
    const modelValue = () => (modelCtl ? (modelCtl.tagName === 'SELECT' ? (modelCtl.selectedOptions[0] && modelCtl.selectedOptions[0].dataset.other ? '' : modelCtl.value) : modelCtl.value).trim() : cur.model);
    const paintModel = (value) => {
      modelBox.innerHTML = '';
      if (models && models.length && !typing) {
        const names = !value || models.includes(value) ? models : [value].concat(models);
        modelCtl = el('select', { class: 'ag-field', 'aria-label': 'Model', onchange: () => { if (modelCtl.selectedOptions[0].dataset.other) { typing = true; paintModel(''); modelCtl.focus(); } } },
          value ? null : el('option', { value: '', disabled: true, selected: true }, 'Choose a model'),
          names.map((m) => el('option', { value: m, selected: m === value || undefined }, m)),
          el('option', { value: '', 'data-other': '1' }, 'Another model: type its name…'));
        modelBox.append(modelCtl);
      } else {
        modelCtl = field('text', value, { placeholder: 'The model, as the API names it', 'aria-label': 'Model' });
        modelBox.append(modelCtl);
        if (models && models.length) modelBox.append(link('Pick from the list', () => { typing = false; paintModel(modelValue()); }));
      }
    };
    const paintKey = () => {
      const origin = originOf(baseUrl.value);
      const local = isLocalUrl(baseUrl.value);
      const saved = !!origin && known.origin === origin && known.hasKey;
      apiKey.placeholder = saved ? 'A key is kept: leave this empty to keep it' : local ? 'Not needed for a server on this machine' : 'Paste the key';
      keyHint.innerHTML = '';
      add(keyHint, !origin ? null
        : saved ? ['A key for ', el('span', { class: 'mono' }, origin), ' is in VS Code\'s secret storage. ', origin === originOf(cur.baseUrl) ? link('Remove it', () => post({ type: 'agentRemoveKey' })) : null]
          : ['Kept in VS Code\'s secret storage, and sent only to ', el('span', { class: 'mono' }, origin), '.']);
    };
    const loadModels = () => {
      if (!originOf(baseUrl.value)) { modelHint.textContent = 'Type the base URL to list its models.'; return; }
      const id = ++modelsRequest;
      settingsBox.request = id;
      modelHint.textContent = `Listing the models of ${originOf(baseUrl.value)}…`;
      post({ type: 'agentModels', request: id, baseUrl: baseUrl.value.trim(), apiKey: apiKey.value.trim() || undefined });
    };
    baseUrl.addEventListener('input', paintKey);
    baseUrl.addEventListener('change', () => { models = null; typing = false; paintModel(modelValue()); loadModels(); });
    apiKey.addEventListener('change', () => { if (apiKey.value.trim()) loadModels(); });
    const presets = el('div', { class: 'ag-presets' }, PRESETS.map(([name, url]) => el('button', {
      class: originOf(cur.baseUrl) === originOf(url) ? 'on' : '', title: url,
      onclick: (e) => { baseUrl.value = url; e.currentTarget.parentElement.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget)); paintKey(); models = null; typing = false; paintModel(''); loadModels(); },
    }, name)));
    const submit = () => {
      error.hidden = true;
      save.disabled = true;
      save.textContent = 'Saving…';
      post({ type: 'agentSaveSettings', baseUrl: baseUrl.value.trim(), apiKey: apiKey.value.trim() || undefined, model: modelValue(), maxSteps: maxSteps.value, maxTokens: maxTokens.value, timeoutSeconds: timeoutSeconds.value });
    };
    save.addEventListener('click', submit);
    const row = (label, ...kids) => [el('label', {}, label), el('div', { class: 'ag-set-cell' }, kids)];
    const dialog = el('div', { class: 'ag-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Agent settings' },
      el('div', { class: 'ag-dialog-head' }, el('h3', {}, 'Agent settings'), el('button', { class: 'ag-x', title: 'Close (Esc)', onclick: closeSettings }, '×')),
      el('p', { class: 'note' }, 'Any OpenAI-compatible API with tool calls. Your questions, and what the tools find in your code (names, paths, CFGs), go to this API.'),
      el('div', { class: 'ag-set-grid' },
        row('Provider', presets),
        row('Base URL', baseUrl),
        row('API key', apiKey, keyHint),
        row('Model', el('div', { class: 'ag-model-row' }, modelBox, btn('Refresh', loadModels, '', 'List the models of this API again')), modelHint)),
      el('details', { class: 'ag-limits' }, el('summary', {}, 'Limits'),
        el('div', { class: 'ag-set-grid' },
          row('Max steps', maxSteps, el('span', { class: 'note' }, 'tool calls for one question before the model must answer')),
          row('Max tokens', maxTokens, el('span', { class: 'note' }, 'per request; 0: the API decides')),
          row('Timeout', timeoutSeconds, el('span', { class: 'note' }, 'seconds per request')))),
      error,
      el('div', { class: 'ag-dialog-foot' }, btn('Cancel', closeSettings), save));
    const root = el('div', { class: 'ag-dialog-back' }, dialog);
    settingsBox = {
      root, request: 0,
      onModels: (m) => {
        if (m.request !== settingsBox.request) return;
        known = { origin: originOf(baseUrl.value), hasKey: !!m.hasKey };
        paintKey();
        if (m.models) {
          models = m.models;
          modelHint.textContent = m.models.length ? `${m.models.length} model${m.models.length === 1 ? '' : 's'} at ${originOf(baseUrl.value)}.` : `${originOf(baseUrl.value)} lists no models: type the name.`;
        } else {
          models = null;
          modelHint.textContent = m.error || 'The models could not be listed: type the name.';
        }
        paintModel(modelValue());
      },
      onError: (text) => { error.textContent = text; error.hidden = false; save.disabled = false; save.textContent = 'Save'; },
      onState: (next) => {
        if (!next || !next.settings) return;
        cur.hasKey = next.settings.hasKey;
        if (originOf(next.settings.baseUrl) === known.origin) known = { origin: known.origin, hasKey: next.settings.hasKey };
        paintKey();
      },
    };
    document.body.append(root);
    document.addEventListener('keydown', settingsKeys, true);
    paintKey();
    paintModel(cur.model);
    if (cur.baseUrl) loadModels();
    (cur.baseUrl ? (cur.hasKey || cur.local ? modelCtl : apiKey) : baseUrl).focus();
  }

  // ----- the step on the right -----
  function graphPane(s, opts) {
    const box = el('div', { class: 'ag-ev-graph' });
    const view = graphView(s.dot, opts || {});
    box.append(view.wrap);
    return box;
  }
  function callGraphEvidence(s) {
    const d = s.data;
    const open = (id) => {
      const m = /^ag-cg-(in|out)-(\d+)$/.exec(id);
      if (id === 'ag-cg-fn') inspectFn(d.fn.file, d.fn.name);
      else if (m) {
        const c = (m[1] === 'in' ? d.callers : d.callees)[Number(m[2])];
        if (c && c.how !== 'no body' && c.how !== 'ambiguous') inspectFn(c.file || d.fn.file, c.name);
      }
    };
    const where = (c) => c.how === 'other-file' ? ['in ', fileLink(c.file)] : c.how === 'same-file' ? 'in this file' : c.how === 'ambiguous' ? `${(c.candidates || []).length} candidates: ${(c.candidates || []).join(', ')}` : 'no body in the project';
    return [
      graphPane(s, { onClick: (id, g, v) => highlight(v, id), onDblClick: open }),
      el('div', { class: 'ag-ev-body' },
        el('p', { class: 'note' }, 'Double-click a function with a body to open it in the Inspector.'),
        el('h4', {}, `Callees (${d.callees.length})`),
        d.callees.length ? el('table', {}, d.callees.map((c) => el('tr', {}, el('td', { class: 'mono' }, c.name), el('td', {}, where(c))))) : el('p', { class: 'note' }, 'None.'),
        el('h4', {}, `Callers (${d.callers.length})`),
        d.callers.length ? el('ul', { class: 'plain' }, d.callers.map((c) => el('li', {}, el('span', { class: 'mono' }, c.name), ' in ', fileLink(c.file)))) : el('p', { class: 'note' }, 'None in the project.'),
        legend([[lgBox('ag-lg-fn', 'Yellow'), 'the function'], [lgBox('ag-lg-other', 'Blue'), 'a body in another file'], [lgLine('dashed', 'Dashed'), 'no body in the project (a library)'], [lgBox('ag-lg-amb', 'Orange'), 'several candidates']])),
    ];
  }
  function crossCfgEvidence(s) {
    const d = s.data;
    return [
      graphPane(s, { onClick: (id, g, v) => highlight(v, id) }),
      el('div', { class: 'ag-ev-body' },
        el('p', {}, el('span', { class: 'mono' }, d.caller.name), ' in ', fileLink(d.caller.file), ' calls ', el('span', { class: 'mono' }, d.callee.name), ' in ', fileLink(d.callee.file),
          d.callBlocks.length ? ` from ${d.callBlocks.map((b) => 'B' + b).join(', ')}.` : '.'),
        el('div', { class: 'actions' }, btn('Open ' + d.caller.name.replace(/\(.*$/, ''), () => inspectFn(d.caller.file, d.caller.name), '', 'In the Inspector'), btn('Open ' + d.callee.name.replace(/\(.*$/, ''), () => inspectFn(d.callee.file, d.callee.name), '', 'In the Inspector')),
        legend([[lgLine('ag-blue', 'Blue'), 'the block with the call'], [lgLine('dashed ag-blue', 'Dashed'), 'call and return'], [lgBox('ag-lg-fn-box', 'Box'), 'one function']])),
    ];
  }
  /** A list of checkers, folded behind a count when it is long so it does not push what the step found down the pane. */
  function checkerList(list, what) {
    if (list.length <= 6) return el('p', { class: 'note' }, 'Checkers: ', list.join(', '));
    return el('details', { class: 'note ag-checkers' }, el('summary', { title: list.join(', ') }, `${list.length} checkers${what ? ', ' + what : ''}`), el('p', {}, list.join(', ')));
  }
  function runEvidence(s) {
    const d = s.data;
    const notes = (w) => w.path.length ? el('details', {}, el('summary', {}, `Path, ${w.path.length} notes`), el('ol', { class: 'ag-path' }, w.path.map((p) => el('li', {}, locLink(p.loc, d.file), ' ', foldedMsg(p.message, 'ag-step'))))) : null;
    return el('div', { class: 'ag-ev-body scroll' },
      el('p', {}, el('span', { class: 'mono' }, d.fn), ' in ', fileLink(d.file), ` · CTU ${d.ctu ? 'on' : 'off'}`),
      checkerList(d.checkers),
      el('div', { class: 'actions' }, btn('Open in the Inspector', () => inspectFn(d.file, d.fn), '', 'The exploded graph, reports and every view of this function, with the file\'s own options')),
      el('h4', {}, `Warnings (${d.warnings.length})`),
      d.warnings.length ? d.warnings.map((w) => el('div', { class: 'ag-warning' }, el('div', {}, locLink(w.loc), ' ', el('b', {}, foldedMsg(w.message, 'ag'))), w.checker ? el('div', { class: 'note' }, w.checker) : null, notes(w))) : el('p', { class: 'note' }, 'None.'),
      el('h4', {}, 'How far it got'),
      el('p', {}, d.nodes !== undefined ? `${d.nodes} exploded graph nodes` : 'No exploded graph', d.blocks ? ` · ${d.blocks.total - d.blocks.unreachable} of ${d.blocks.total} CFG blocks reached` : '', d.budgetHit ? ' · a budget ran out: some paths were not explored' : ' · every path within budget'),
      d.noGraph ? el('p', { class: 'note' }, `Not dumped: ${d.noGraph}. The calls not inlined and the taint steps come from it. Open in the Inspector, or ask for it, to have it anyway.`) : null,
      d.notInlined.length ? [el('h4', {}, `Calls not inlined (${d.notInlined.length})`),
        el('table', {}, d.notInlined.map((c) => el('tr', { class: c.info || c.library ? 'ag-quiet' : '' },
          el('td', { class: 'mono' }, c.call, c.loc ? el('div', {}, locLink(c.loc, d.file)) : null),
          el('td', {}, c.library && !c.bodyIn ? el('span', { class: 'note' }, 'No body in the project: a library function.') : [c.why || '', c.bodyIn ? el('div', {}, 'Its body is in ', fileLink(c.bodyIn), d.ctu ? '' : ': CTU would bring it in.') : null]))))] : null,
      d.inlinedFrom.length ? [el('h4', {}, 'Inlined from other files (CTU)'), el('ul', { class: 'plain' }, d.inlinedFrom.map((f) => el('li', {}, el('span', { class: 'mono' }, f.callee), ' from ', fileLink(f.file), el('span', { class: 'note' }, ` · ${f.nodes} nodes`))))] : null,
      d.taintRules ? el('p', { class: 'note' }, 'Taint rules: ', fileLink(d.taintRules.file), d.taintRules.error ? ` could not be read: ${d.taintRules.error}` : ` · ${d.taintRules.rules} rule${d.taintRules.rules === 1 ? '' : 's'}`) : null,
      d.taint.length ? [el('h4', {}, 'Taint, step by step'), el('ol', { class: 'ag-taint' }, d.taint.map((t) => el('li', {}, taintChip(t.kind), ' ', el('span', { class: 'mono' }, t.stmt), t.loc ? [' ', locLink(t.loc, d.file)] : null, t.values.length ? el('span', { class: 'note' }, (t.kind === 'stop' ? ' → untainted: ' : ' → ') + t.values.join(', ')) : null)))] : null);
  }
  /** A taint step's kind, in the words the rules use: a filter is a sanitizer; a stop is a call that does not carry the taint. */
  const TAINT_WORD = { source: 'source', propagation: 'propagation', filter: 'sanitizer', sink: 'sink', stop: 'not carried' };
  const taintChip = (kind) => el('span', { class: 'ag-tk ' + kind }, TAINT_WORD[kind] || kind);
  function taintGraphEvidence(s) {
    const d = s.data;
    const num = new Map(d.steps.map((t, i) => [t.id, i + 1]));
    const fnName = (i) => (d.functions[i] ? d.functions[i].name.replace(/\(.*$/, '') : '');
    let view = null;
    const list = el('ol', { class: 'ag-taint ag-tg-steps' });
    // A step in the list marks its node in the graph, and a node its step; the edges keep their colours: red is the taint.
    const pick = (id, center) => {
      list.querySelectorAll('li').forEach((li) => li.classList.toggle('selected', li.getAttribute('data-node') === id));
      if (!view) return;
      view.nodes().forEach((g) => g.classList.toggle('selected', g.id === id));
      if (id && center) view.focus(view.node(id));
    };
    d.steps.forEach((t, i) => {
      const id = 'ag-tg-s' + i;
      const li = el('li', { 'data-node': id, class: 'ag-pick', title: 'Show it in the graph' },
        taintChip(t.kind), ' ', el('span', { class: 'mono' }, t.stmt),
        t.fn >= 0 ? el('span', { class: 'note' }, ` in ${fnName(t.fn)}${t.block !== undefined ? ' B' + t.block : ''}`) : null,
        t.loc ? [' ', locLink(t.loc, d.file)] : null,
        t.from.length ? el('span', { class: 'note' }, ` · from ${t.from.map((x) => num.get(x) || '?').join(', ')}`) : null,
        t.values.length ? el('span', { class: 'note' }, (t.kind === 'stop' ? ' → untainted: ' : ' → ') + t.values.join(', ')) : null,
        t.message ? el('div', { class: 'ag-tg-msg' }, t.checker ? el('span', { class: 'note' }, t.checker + ': ') : null, foldedMsg(t.message, 'ag-tg')) : null,
        t.note ? el('div', { class: 'ag-tg-msg note' }, t.note) : null);
      li.addEventListener('click', () => pick(id, true));
      list.append(li);
    });
    const fns = d.functions.map((f, i) => el('li', {}, el('span', { class: 'mono' }, f.name.replace(/\(.*$/, '')), ' in ', fileLink(f.file),
      i ? el('span', { class: 'note' }, ` · inlined${f.foreign ? ' from another file (CTU)' : ''}${f.call ? ' at ' + f.call : ''}${f.onPath ? ' · the taint goes through it' : ''}`) : null));
    return [
      graphPane(s, { onClick: (id, g, v) => { view = v; pick(id); }, onBlank: (v) => { view = v; pick(null); }, onReady: (v) => { view = v; } }),
      el('div', { class: 'ag-ev-body' },
        el('p', {}, el('span', { class: 'mono' }, d.fn.replace(/\(.*$/, '')), ' in ', fileLink(d.file), ` · CTU ${d.ctu ? 'on' : 'off'}`,
          d.rules ? [' · rules ', fileLink(d.rules.file), d.rules.error ? el('span', { class: 'warn' }, ' (not read)') : ` (${d.rules.rules})`] : ' · no taint rules file'),
        el('div', { class: 'actions' }, btn('Open in the Inspector', () => inspectFn(d.file, d.fn), '', 'The CFG, the exploded graph, reports and every view of this function, with the file\'s own options')),
        el('h4', {}, d.steps.length ? `Taint steps (${d.steps.length})` : 'No taint steps'),
        d.steps.length ? list : el('p', { class: 'note' }, 'Nothing on the paths explored became tainted. A source rule starts taint at a call.'),
        d.warnings.length ? [el('h4', {}, `Warnings (${d.warnings.length})`), d.warnings.map((w) => el('div', { class: 'ag-warning' }, locLink(w.loc), ' ', el('b', {}, foldedMsg(w.message, 'ag')), w.checker ? el('div', { class: 'note' }, w.checker) : null))] : null,
        d.budgetHit ? el('p', { class: 'note' }, 'A budget ran out: some paths were not explored, and their taint is not here.') : null,
        el('h4', {}, `Functions (${d.functions.length})`), el('ul', { class: 'plain' }, fns),
        legend([[lgBox('ag-lg-source', 'Red'), 'source and sink'], [lgBox('ag-lg-prop', 'Orange'), 'propagation'], [lgBox('ag-lg-clean', 'Green'), 'sanitizer'], [lgBox('ag-lg-stop', 'Grey'), 'a call that does not carry the taint'],
          [lgLine('ag-red', 'Red line'), 'the taint, from step to step'], [lgBox('ag-lg-fn-box', 'Box'), 'a file (blue: another one); dashed, a function in it']])),
    ];
  }
  /** The rule as one line, the words the tool uses: "from [0] to [-1]". */
  const argsText = (xs) => (xs && xs.length ? xs.map((x) => (x === -1 ? 'return' : String(x))).join(', ') : '');
  function taintRuleEvidence(s) {
    const d = s.data;
    const same = (r) => r.kind === d.rule.kind && r.name === d.rule.name && (r.scope || '') === (d.rule.scope || '');
    const fromOf = (r) => (r.kind === 'propagation' ? argsText(r.srcArgs) : '');
    const toOf = (r) => (r.kind === 'source' || r.kind === 'propagation' ? argsText(r.dstArgs) : argsText(r.args));
    const name = (r) => (r.scope ? `${r.scope.replace(/::$/, '')}::${r.name}` : r.name);
    return el('div', { class: 'ag-ev-body scroll' },
      el('p', {}, d.change === 'unchanged' ? 'Already in ' : d.change === 'replaced' ? 'Replaced in ' : 'Added to ', fileLink(d.rulesFile), ': ',
        taintChip(d.rule.kind), ' ', el('span', { class: 'mono' }, name(d.rule)), '.'),
      el('p', { class: 'note' }, d.applied === 'now' ? [fileLink(d.file), '\'s taint checker reads this file from its next run: ', el('span', { class: 'mono' }, d.option), ' is set for it now.'] : [fileLink(d.file), '\'s taint checker reads this file (', el('span', { class: 'mono' }, d.option), ').']),
      d.others && d.inEffect ? el('div', { class: 'alert ' + (d.inEffect === d.rule.kind ? 'info' : 'warning') }, name(d.rule), ` has ${d.others.map((k) => 'a ' + (TAINT_WORD[k] || k) + ' rule').join(' and ')} too. The checker takes one rule per function (sanitizers first, then sinks, then propagations and sources): it goes by the ${TAINT_WORD[d.inEffect] || d.inEffect} rule${d.inEffect === d.rule.kind ? ', this one' : ', not this one'}.`) : null,
      el('div', { class: 'actions' }, btn('Open the rules file', () => post({ type: 'agentReveal', file: d.rulesFile, line: 1 }), '', 'The YAML in the editor; the Checkers tab of the Inspector edits it too')),
      el('h4', {}, `Rules (${d.rules.length})`),
      el('table', { class: 'ag-rules' },
        el('tr', {}, ['Kind', 'Function', 'From', 'To'].map((x) => el('th', {}, x))),
        d.rules.map((r) => el('tr', { class: same(r) ? 'ag-new' : '' }, el('td', {}, taintChip(r.kind)), el('td', { class: 'mono' }, name(r)), el('td', { class: 'mono' }, fromOf(r)), el('td', { class: 'mono' }, toOf(r))))),
      el('p', { class: 'note' }, 'Arguments count from 0; return is the return value. A sanitizer cleans, and a sink reports, the arguments under To.'));
  }
  function definitionEvidence(s) {
    const d = s.data;
    const t = d.target;
    return el('div', { class: 'ag-ev-body scroll' },
      el('p', {}, el('span', { class: 'mono' }, d.name), d.from ? [' called from ', fileLink(d.from)] : null),
      t.how === 'other-file' || t.how === 'same-file'
        ? [el('p', {}, 'Defined in ', fileLink(t.file), t.linkage ? `, with ${t.linkage} linkage` : '', t.how === 'same-file' ? ' (the caller\'s own file or a header it includes).' : '.'),
          el('div', { class: 'actions' }, btn('Open in the Inspector', () => inspectFn(t.file, t.name || d.name)))]
        : t.how === 'ambiguous'
          ? [el('p', {}, t.why || 'More than one candidate.'), el('ul', { class: 'plain' }, (t.candidates || []).map((c) => el('li', {}, link(c.name, () => inspectFn(c.file, c.name)), ' in ', fileLink(c.file))))]
          : el('p', {}, t.why || 'No body in the project.'));
  }
  function projectEvidence(s) {
    const d = s.data;
    const sm = d.summary;
    return el('div', { class: 'ag-ev-body scroll' },
      el('p', {}, `${sm.units} files · ${sm.functions} functions · ${sm.calls} calls`, sm.failed ? el('span', { class: 'warn' }, ` · clang could not index ${sm.failed}`) : null),
      el('h4', {}, `Calls into another file (${d.crossFile.length})`),
      d.crossFile.length ? el('table', {}, d.crossFile.map((c) => el('tr', {}, el('td', {}, fileLink(c.from)), el('td', { class: 'mono' }, `${c.caller} → ${c.callee}`), el('td', {}, fileLink(c.to))))) : el('p', { class: 'note' }, 'None.'),
      el('h4', {}, `Calls with several candidates (${d.ambiguous.length})`),
      d.ambiguous.length ? el('table', {}, d.ambiguous.map((c) => el('tr', {}, el('td', {}, fileLink(c.from)), el('td', { class: 'mono' }, `${c.caller} → ${c.callee}`), el('td', { class: 'note' }, c.why)))) : el('p', { class: 'note' }, 'None.'));
  }
  /** A report of a whole-TU run: where, what, the function it is in and the one its analysis started in (open that one: `tuFile` is the TU), its path. */
  function tuReportView(w, tuFile) {
    const file = (w.loc || '').replace(/:\d+:\d+$/, '');
    const fn = w.entry || w.function;
    return el('div', { class: 'ag-warning' },
      el('div', {}, locLink(w.loc), ' ', el('b', {}, foldedMsg(w.message, 'ag'))),
      el('div', { class: 'note' }, w.checker || 'warning',
        w.function ? [' · in ', el('span', { class: 'mono' }, w.function), w.entry ? [', analyzed from ', el('span', { class: 'mono' }, w.entry)] : null] : null,
        fn ? [' · ', link('Inspect ' + fn.replace(/\(.*$/, ''), () => inspectFn(tuFile, fn))] : null),
      w.path.length ? el('details', {}, el('summary', {}, `Path, ${w.path.length} notes`), el('ol', { class: 'ag-path' }, w.path.map((p) => el('li', {}, locLink(p.loc, file), ' ', p.message)))) : null);
  }
  const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const sameList = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
  /** The checkers most of these runs had: shown once, and a run with others shows its own. */
  function commonList(tus) {
    const n = new Map();
    for (const t of tus) { const k = t.checkers.slice().sort().join(','); n.set(k, { list: t.checkers, n: ((n.get(k) || {}).n || 0) + 1 }); }
    const top = [...n.values()].sort((a, b) => b.n - a.n)[0];
    return top ? top.list : null;
  }
  /** A whole-TU run: the file, what it found, when and how it ran (its checkers unless they are `common`), the functions a budget cut short. */
  function tuHeadView(t, common) {
    const cut = (t.budgetHit || []).length;
    return [
      el('h4', {}, fileLink(t.file), el('span', { class: 'note' }, t.error ? ' · failed' : ` · ${plural(t.total, 'report')}`)),
      el('p', { class: 'note' }, `Analyzed ${new Date(t.analyzedAt).toLocaleString()} in ${(t.ms / 1000).toFixed(1)} s`,
        common && sameList(t.checkers, common) ? '' : t.checkers.length > 6 ? el('span', { title: t.checkers.join(', ') }, ` · ${t.checkers.length} checkers`) : ` · ${t.checkers.join(', ')}`,
        t.functions !== undefined ? ` · ${plural(t.functions, 'function')}` : '',
        cut ? ` · ${cut} cut short by a budget` : ''),
      cut ? el('details', { class: 'note' }, el('summary', {}, 'Cut short by a budget: some of their paths were not explored'),
        t.budgetHit.map((f, i) => [i ? ', ' : '', link(f, () => inspectFn(t.file, f))])) : null,
      t.stale ? el('p', { class: 'warn' }, 'The file changed since this run: its reports may be out of date.') : null,
      t.error ? el('div', { class: 'alert warning' }, t.error) : null,
    ];
  }
  function reportsEvidence(s) {
    const d = s.data;
    const tt = d.totals;
    const f = d.filter || {};
    const asked = [f.file && `file ${f.file}`, f.checker && `checker ${f.checker}`, f.function && `function ${f.function}`].filter(Boolean).join(', ');
    const common = d.tus.length > 1 ? commonList(d.tus) : null;
    return el('div', { class: 'ag-ev-body scroll' },
      el('p', {}, `Saved whole-TU runs: ${plural(tt.files, 'file')} · ${plural(tt.reports, 'report')}`, tt.failed ? el('span', { class: 'warn' }, ` · ${tt.failed} failed`) : null, tt.stale ? el('span', { class: 'warn' }, ` · ${tt.stale} changed since`) : null),
      asked ? el('p', { class: 'note' }, 'Asked for ', asked) : null,
      d.byChecker.length ? el('p', { class: 'note' }, 'By checker: ', d.byChecker.map(([c, n], i) => [i ? ', ' : '', el('span', { class: 'mono' }, c), ` ${n}`])) : null,
      common ? checkerList(common, 'the same for every file below unless it says') : null,
      tt.files ? el('div', { class: 'actions' }, btn('Show in CSA Reports', () => post({ type: 'showReports' }), '', 'The CSA Reports view in the Explorer: every saved run, by file or by checker')) : null,
      d.tus.length ? d.tus.map((t) => [tuHeadView(t, common), t.reports.map((w) => tuReportView(w, t.file))])
        : el('p', { class: 'note' }, tt.files ? 'Nothing matches.' : 'No whole-TU run is saved yet: Analyze This File and Analyze Project keep one for each file they analyze.'),
      d.more ? el('p', { class: 'note' }, `${plural(d.more, 'more report')} not listed.`) : null,
      d.quiet ? el('p', { class: 'note' }, `${plural(d.quiet, 'other file')} without ${f.checker || f.function ? 'matching ' : ''}reports.`) : null);
  }
  function tuEvidence(s) {
    const d = s.data;
    const t = d.tu;
    return el('div', { class: 'ag-ev-body scroll' },
      tuHeadView(t),
      el('p', { class: 'note' }, d.saved ? 'Saved with the other whole-TU runs: the CSA Reports view shows it.' : `Not saved: it ran with other checkers than the file's own (${(d.own || []).join(', ')}).`),
      el('div', { class: 'actions' }, btn('Open the TU in the Inspector', () => inspectFn(t.file), '', 'Its reports, call graph and functions, with the file\'s own options')),
      el('h4', {}, `Reports (${t.reports.length})`),
      t.reports.length ? t.reports.map((w) => tuReportView(w, t.file)) : el('p', { class: 'note' }, t.error ? 'None: clang could not analyze the file.' : 'None.'));
  }
  // A comparison of analysis strategies the agent read (the comparisons tool): the table of the Options tab.
  function comparisonEvidence(s) {
    const d = s.data;
    return el('div', { class: 'ag-ev-body scroll cmp' },
      scopeTable(S.model || {}, d.comparison),
      d.others.length ? el('p', { class: 'note' }, 'Also saved: ', d.others.map((o) => `${o.option} on ${o.scope === 'tu' ? 'a TU' : 'the project'}`).join(', ')) : null);
  }
  function fillEvidence(pane, st) {
    pane.innerHTML = '';
    const s = S.agent.sel !== null ? findStep(st, S.agent.sel) : defaultStep(st);
    if (!s) {
      pane.append(el('div', { class: 'ag-ev-empty note' }, 'Each step the agent takes shows here: the call graph it read, the analyzer run, the CFGs. Click a step to see it.'));
      return;
    }
    const d = s.data;
    pane.append(el('div', { class: 'ag-ev-head' }, el('span', { class: 'ag-chip' }, 'Step ' + s.n), el('b', {}, s.title), el('span', { class: 'mono ag-sub' }, s.subtitle)));
    if (!s.ok || !d) {
      pane.append(el('div', { class: 'ag-ev-body' }, el('div', { class: 'alert warning' }, s.summary || 'The step gave nothing to show.'), el('p', { class: 'note' }, 'The model was told why, and could try again.')));
      return;
    }
    const body = { call_graph: callGraphEvidence, cross_cfg: crossCfgEvidence, run: runEvidence, definition: definitionEvidence, project: projectEvidence, taint_graph: taintGraphEvidence, taint_rule: taintRuleEvidence, reports: reportsEvidence, tu: tuEvidence, comparison: comparisonEvidence }[d.kind];
    if (body) add(pane, body(s));
  }

  /** The sessions column: as the user last set it, else shown when the panel is wide enough for three columns. */
  const showSessions = () => (typeof S.layout['agent:sessions'] === 'boolean' ? S.layout['agent:sessions'] : window.innerWidth >= 1000);
  function agentTitle(st) {
    const sc = st && st.scope;
    return el('div', { class: 'title', title: 'What a question is about: the function at the cursor, or the one the Inspector opened last' },
      sc && sc.fileName ? [sc.fileName, sc.fn ? [' :: ', el('span', { class: 'fn', title: 'Open in the Inspector', onclick: () => inspectFn(sc.file, sc.fn) }, sc.fn)] : el('span', { class: 'note' }, ' · whole TU')] : 'CSA Inspector');
  }
  /** The cursor moved to another function: the title and the Scope menu follow, and nothing else is redrawn. */
  function refreshScope() {
    const st = S.agent.state;
    const t = app.querySelector('header .title');
    if (t) t.replaceWith(agentTitle(st));
    const sel = app.querySelector('.ag-scope');
    if (sel) sel.replaceWith(scopeSelect(st));
    const intro = app.querySelector('.ag-intro');
    if (intro) intro.replaceWith(introCard(st));
  }

  function renderAgent() {
    const st = S.agent.state;
    // Keep the conversation where it was, or at its end when it was there.
    const old = app.querySelector('.ag-thread');
    const atEnd = !old || old.scrollTop + old.clientHeight >= old.scrollHeight - 30;
    const top = old ? old.scrollTop : 0;
    app.innerHTML = '';
    const header = el('header', { class: 'with-mode' },
      agentTitle(st),
      modeToggle(),
      btn('⚙\uFE0E Settings', openSettings, 'ag-settings-btn', st && st.configured ? `Agent settings: ${st.model} at ${st.origin}; the API, its key, the model and the limits` : 'Agent settings: the model API, its key and the model'),
      btn(showSessions() ? 'Hide sessions' : 'Show sessions', () => { S.layout['agent:sessions'] = !showSessions(); saveLayout(); render(); }, '', 'The list of sessions on the left'));
    const thread = el('div', { class: 'ag-thread' });
    if (!st) thread.append(el('p', { class: 'note' }, 'Loading…'));
    else {
      if (!st.configured) thread.append(setupCard(st));
      if (st.session) st.session.turns.forEach((t) => thread.append(turnView(t)));
      if (st.running) thread.append(runningView(st.running));
      if (st.configured && !st.running && !(st.session && st.session.turns.length)) thread.append(introCard(st));
      if (st.error) thread.append(el('div', { class: 'alert warning' }, el('span', {}, st.error), st.configured ? null : [' ', link('Set up…', openSettings)]));
    }
    const chat = el('div', { class: 'ag-chat' }, thread, composer(st));
    const evidence = el('div', { class: 'side ag-evidence' });
    fillEvidence(evidence, st);
    const body = el('main', { class: 'agent' + (showSessions() ? '' : ' no-sessions') },
      sessionsColumn(st), chat, splitter('x', 'agent:side', evidence, 520), evidence);
    // The step on the right can take the whole panel: the sessions and the conversation give way.
    body.append(expandButton(body, 'agent:sideOnly'));
    const stale = STALE_HOST ? el('div', { class: 'alert warning' },
      el('span', {}, 'CSA Inspector was updated while this window was open, and the window still runs the old version: parts of this panel do not respond. '),
      link('Reload window', () => post({ type: 'reloadWindow' }))) : null;
    add(app, stale, header, body);
    // A question just sent: its turn is at the end, and the conversation goes there.
    thread.scrollTop = atEnd || S.agent.toEnd ? thread.scrollHeight : top;
    if (st && st.running) S.agent.toEnd = false;
  }
  // The panel got narrower or wider: the sessions column follows, unless the user showed or hid it.
  let agentResize = 0;
  window.addEventListener('resize', () => {
    clearTimeout(agentResize);
    agentResize = setTimeout(() => {
      const main = S.mode === 'agent' && app.querySelector('main.agent');
      if (!main || main.classList.contains('no-sessions') === !showSessions()) return;
      main.classList.toggle('no-sessions', !showSessions());
      const b = [...app.querySelectorAll('header button')].find((x) => /sessions$/.test(x.textContent));
      if (b) b.textContent = showSessions() ? 'Hide sessions' : 'Show sessions';
    }, 100);
  });

  /** A step came in while the agent works: its card, and the right side follows it unless a step was clicked. */
  function agentStepArrived(step) {
    const st = S.agent.state;
    if (!st || !st.running) return;
    st.running.steps.push(step);
    if (S.mode !== 'agent') return;
    const live = app.querySelector('.ag-turn.running .ag-live');
    const thread = app.querySelector('.ag-thread');
    if (!live || !thread) { render(); return; }
    const atEnd = thread.scrollTop + thread.clientHeight >= thread.scrollHeight - 30;
    live.append(stepCard(step));
    if (atEnd) thread.scrollTop = thread.scrollHeight;
    if (S.agent.sel === null) {
      markShown();
      const pane = app.querySelector('.ag-evidence');
      if (pane) fillEvidence(pane, st);
    }
  }

  // ---------- messages ----------
  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (msg.type === 'mode') {
      S.mode = msg.mode === 'agent' ? 'agent' : 'inspector';
      if (S.mode !== 'agent') closeSettings();
      render();
      return;
    } else if (msg.type === 'agent') {
      const was = S.agent.state;
      S.agent.state = msg.state;
      if (!S.layoutLoaded) {
        S.layout = Object.assign({}, msg.state.layout || {}, S.layout);
        S.layoutLoaded = true;
      }
      if (settingsBox) settingsBox.onState(msg.state);
      if (S.agent.confirmDelete && !msg.state.sessions.some((x) => x.id === S.agent.confirmDelete)) S.agent.confirmDelete = null;
      // A question was answered: show what its answer cites, unless the user picked a step meanwhile.
      if (was && was.running && !msg.state.running && S.agent.sel !== null && !findStep(msg.state, S.agent.sel)) S.agent.sel = null;
      if (S.mode === 'agent') render();
      return;
    } else if (msg.type === 'agentModels') {
      if (settingsBox) settingsBox.onModels(msg);
      return;
    } else if (msg.type === 'agentSettingsSaved') {
      closeSettings();
      return;
    } else if (msg.type === 'agentSettingsError') {
      if (settingsBox) settingsBox.onError(msg.error);
      return;
    } else if (msg.type === 'agentScope') {
      if (!S.agent.state) return;
      S.agent.state.scope = msg.scope;
      if (S.mode === 'agent') refreshScope();
      return;
    } else if (msg.type === 'agentStep') {
      agentStepArrived(msg.step);
      return;
    } else if (msg.type === 'agentProgress') {
      if (S.agent.state && S.agent.state.running) S.agent.state.running.status = msg.text;
      const t = app.querySelector('.ag-status-text');
      if (t) t.textContent = msg.text;
      return;
    }
    if (msg.type === 'loading') {
      S.busy = { text: msg.text, step: msg.step || '', since: msg.since || Date.now(), percent: msg.percent };
      paintBusy();
    } else if (msg.type === 'cancelled') {
      // clang was stopped: what is on screen stays, and the tabs still waiting say so.
      S.busy = null;
      if (S.model && S.model.pending && !S.model.pending.cancelled) {
        S.model.pending.cancelled = true;
        render();
      } else {
        paintBusy();
      }
    } else if (msg.type === 'model') {
      const prev = S.model;
      const sameFn = prev && prev.file === msg.model.file && prev.functionName === msg.model.functionName;
      // The second model of one run: the exploded graph arrived for the views already on screen.
      const completes = !!(msg.model.completes && sameFn && prev.pending);
      if (!msg.model.pending) S.busy = null;
      if (!sameFn) {
        S.selected = {};
        S.depsFilter = '';
        S.optDraft = null;
        S.debugResults = {};
        S.report = { idx: 0, step: -1 };
        S.egPathFor = null;
      } else {
        syncDraft(msg.model.options);
      }
      if (!prev || prev.file !== msg.model.file) S.configDump = null;
      // Another run has other nodes: a walk and its verdicts belong to the graph they were made on.
      S.egWalk = null;
      S.z3 = { results: {}, running: {} };
      // So does a comparison of the solvers. Its panel stays for another run of the same function.
      S.solver = { open: S.solver.open && !!sameFn, running: null, result: null, error: null, sel: -1, toFocus: false };
      S.checkerDraft = null;
      S.model = msg.model;
      // An inspection was asked for (a command, Open in the Inspector): show it. Its second half leaves the mode alone.
      if (!completes) { S.mode = 'inspector'; closeSettings(); }
      // A completing model leaves the tab alone: the user may have moved on to another one.
      // A function opened from the call graph shows on the tab the user is on by now (a double-click: its CFG).
      const opened = !completes && S.opening && S.opening.name === msg.model.functionName ? S.opening : null;
      if (msg.model.initialTab && !completes && !opened) S.tab = msg.model.initialTab;
      if (opened && opened.tab) S.tab = opened.tab;
      if (!completes) S.opening = null;
      if (msg.model.focus && !completes) applyNoteFocus(msg.model.focus.tab, msg.model.focus.key);
      // Opened from a report of the TU: that report is the one selected, once the reports are in.
      const fr = msg.model.focusReport;
      if (fr && !msg.model.pending) {
        const reps = msg.model.reports || [];
        const i = [reps.findIndex((r) => r.line === fr.line && r.checker === fr.checker && (!fr.column || r.column === fr.column)), reps.findIndex((r) => r.line === fr.line && r.checker === fr.checker), reps.findIndex((r) => r.line === fr.line)].find((x) => x >= 0);
        if (i !== undefined) S.report = { idx: i, step: -1 };
      }
      if (!S.layoutLoaded) {
        S.layout = Object.assign({}, msg.model.layout || {}, S.layout);
        S.layoutLoaded = true;
      }
      if (completes) {
        // Redraw with the new facts (blocks not reached, counts), but keep the place: zoom, pan and scroll.
        const v = S.liveView;
        S.restoreView = v && v.svg && v.wrap.isConnected ? { dot: v.dot, scale: v.scale, x: v.x, y: v.y } : null;
        const scrolled = [...app.querySelectorAll('main .pane, main .side, main .eg-list')].map((e) => e.scrollTop);
        render();
        const now = [...app.querySelectorAll('main .pane, main .side, main .eg-list')];
        if (now.length === scrolled.length) now.forEach((e, i) => { e.scrollTop = scrolled[i]; });
      } else {
        // Another function of the file: its call graph is the same drawing, so it stays where it is
        // (opened from somewhere else than the graph, it moves when the function's node is out of view).
        const v = S.liveView;
        S.restoreView = v && v.svg && v.wrap.isConnected ? { dot: v.dot, scale: v.scale, x: v.x, y: v.y, soft: !opened } : null;
        render();
      }
    } else if (msg.type === 'taintRules') {
      // Agent mode changed the rules: the editor in the Checkers tab shows them.
      if (S.model) {
        S.model.taintRules = msg.taintRules;
        if (S.mode !== 'agent' && S.tab === 'checkers') render();
      }
    } else if (msg.type === 'options') {
      if (S.model) {
        S.model.options = msg.options;
        syncDraft(msg.options);
        if (S.tab === 'options') render();
        else refreshDirty();
      }
    } else if (msg.type === 'setupImported') {
      // Import setup…: the setup replaces the form of the chosen scope, unsaved.
      if (S.model) {
        const o = S.model.options;
        const set = msg.set || {};
        S.optScope = msg.scope === 'defaults' ? 'defaults' : 'file';
        S.optDraft = {
          scope: S.optScope,
          key: o.fileKey,
          analyzerConfig: Object.assign({}, set.analyzerConfig || {}),
          extraArgs: (set.extraArgs || []).join('\n'),
          cc1Args: (set.cc1Args || []).join('\n'),
          checkers: (set.checkers || []).join('\n'),
          saved: optSnapshot(S.optScope === 'defaults' ? o.defaults : o.file),
          imported: { name: msg.name, what: msg.what, clang: msg.clang, unknown: msg.unknown || [], kept: msg.kept || [] },
        };
        S.tab = 'options';
        render();
      }
    } else if (msg.type === 'toolchain') {
      if (S.model) {
        S.model.toolchain = msg.toolchain;
        S.clang = null; // checked: the field shows the clang in use again
        render();
      }
    } else if (msg.type === 'clangRejected') {
      // The clang typed can't run, or the file dialog was closed: nothing changed.
      S.clang = { draft: (S.clang || {}).draft, error: msg.text || null };
      if (S.tab === 'options') render();
    } else if (msg.type === 'tab') {
      S.tab = msg.tab;
      render();
    } else if (msg.type === 'debugRunning') {
      S.debugRunning = msg.checker;
      if (S.tab === 'debug') render();
    } else if (msg.type === 'debugResult') {
      S.debugRunning = null;
      S.debugResults[msg.result.checker] = msg.result;
      S.debugSel = msg.result.checker;
      S.traceFilter = '';
      if (S.tab === 'debug') render();
    } else if (msg.type === 'z3Running') {
      S.z3.running[msg.node] = true;
      if (S.tab === 'egraph' && S.z3Refresh) S.z3Refresh();
    } else if (msg.type === 'z3Result') {
      delete S.z3.running[msg.result.node];
      S.z3.results[msg.result.node] = msg.result;
      if (S.tab === 'egraph' && S.z3Refresh) S.z3Refresh();
    } else if (msg.type === 'solverRunning') {
      Object.assign(S.solver, { running: msg.solver, error: null });
      if (S.tab === 'egraph' && S.solverRefresh) S.solverRefresh();
    } else if (msg.type === 'solverResult') {
      // A comparison of the function that was on screen before: its result goes nowhere.
      if (msg.result && !(S.model && S.model.functionName === msg.result.functionName)) return;
      const first = msg.result && msg.result.parts.length ? 0 : -1;
      Object.assign(S.solver, { running: null, error: msg.error || null },
        msg.result ? { result: msg.result, sel: first, toFocus: first === 0 } : {});
      if (S.tab === 'egraph' && S.solverRefresh) S.solverRefresh();
    } else if (msg.type === 'compareProgress') {
      Object.assign(S.cmp, { running: msg.done < msg.total, done: msg.done, total: msg.total });
      if (S.tab === 'options') render();
    } else if (msg.type === 'scopeCompareProgress') {
      S.cmp.srun = Object.assign(S.cmp.srun || {}, { done: msg.done, total: msg.total, label: msg.label, file: msg.file || null }, msg.plan ? { plan: msg.plan } : {});
      if (S.tab === 'options') render();
    } else if (msg.type === 'scopeCompareResult') {
      Object.assign(S.cmp, { srun: null, sresult: msg.result || S.cmp.sresult, serror: msg.error || null });
      // The form shows what the result compared: a comparison the agent or another window ran included.
      if (msg.result) Object.assign(S.cmp, { scope: msg.result.scope, option: msg.result.option, values: msg.result.rows.filter((x) => !x.baseline).map((x) => x.value), text: null });
      if (S.tab === 'options') render();
    } else if (msg.type === 'compareResult') {
      Object.assign(S.cmp, { running: false, result: msg.result || S.cmp.result, error: msg.error || null });
      if (S.tab === 'options') render();
    } else if (msg.type === 'notes') {
      if (S.model) {
        S.model.notes = msg.notes || [];
        const nav = app.querySelector('nav.tabs');
        if (nav) nav.replaceWith(tabsNav(S.model));
        if (S.tab === 'notes') render();
        else if (S.notesRefresh) S.notesRefresh();
      }
    } else if (msg.type === 'focus') {
      if (S.model) {
        applyNoteFocus(msg.tab, msg.key);
        render();
      }
    } else if (msg.type === 'configDump') {
      S.configDump = { values: msg.values, exitCode: msg.exitCode };
      if (S.tab === 'options') render();
    }
  });
  render();
  post({ type: 'ready' });
})();
