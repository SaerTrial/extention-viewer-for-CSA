// Presses "Compare" and "Use the Z3 solver" of the Exploded graph tab through the real extension, with no VS Code
// and no browser: out/src/extension.js runs against a stand-in vscode module, and what it posts to the panel is read.
// usage: REPO=clone CSA_CLANG=clang CSA_EXTDEF=extdef OUT=full.json node z3solve.js WORKSPACE FILE:FN,FN... FILE:FN,FN...
const Module = require('module');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const repo = process.env.REPO || process.cwd();
const [root, ...groups] = process.argv.slice(2);
const any = () => new Proxy(function () {}, { get: (t, k) => (typeof k === 'symbol' || k === 'then' ? undefined : any()), apply: () => any(), construct: () => any() });
const rest = (o) => new Proxy(o, { get: (t, k) => (k in t ? t[k] : any()) });
const cfg = { clangPath: process.env.CSA_CLANG || 'clang', extdefMappingPath: process.env.CSA_EXTDEF || 'clang-extdef-mapping' };
const posted = [];
const notices = [];
let toExtension = null;
let current = '';
const commands = {};
const Uri = { file: (p) => ({ fsPath: p, scheme: 'file', path: p, toString: () => 'file://' + p }), parse: (s) => ({ fsPath: s, toString: () => s }), joinPath: (u, ...p) => Uri.file(path.join(u.fsPath, ...p)) };
const editor = () => ({ document: { uri: Uri.file(current), fileName: current, languageId: current.endsWith('.cpp') ? 'cpp' : 'c', getText: () => fs.readFileSync(current, 'utf8') }, selection: { active: { line: 0, character: 0 } }, viewColumn: 1 });
const folder = { uri: Uri.file(root), name: 'p', index: 0 };
const windowApi = {
  createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }),
  showErrorMessage: async (m) => { notices.push('error: ' + m); },
  showWarningMessage: async (m) => { notices.push('warn: ' + m); },
  showInformationMessage: async () => undefined,
  showQuickPick: async (items) => items[0],
  withProgress: async (o, task) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }),
  createWebviewPanel: () => ({
    webview: { html: '', cspSource: 'x', asWebviewUri: (u) => u, postMessage: (m) => { posted.push(m); return Promise.resolve(true); }, onDidReceiveMessage: (fn) => { toExtension = fn; return { dispose() {} }; } },
    reveal() {}, visible: false, viewColumn: undefined, onDidDispose: () => ({ dispose() {} }), dispose() {},
  }),
  get activeTextEditor() { return editor(); },
  get visibleTextEditors() { return [editor()]; },
};
const vscode = rest({
  window: rest(windowApi),
  workspace: rest({
    workspaceFolders: [folder],
    getWorkspaceFolder: () => folder,
    getConfiguration: () => ({ get: (k, d) => (k in cfg ? cfg[k] : d), update: async (k, v) => { cfg[k] = v; }, inspect: () => undefined }),
    openTextDocument: async (u) => ({ uri: u }),
    findFiles: async () => [],
  }),
  Uri,
  env: { remoteName: undefined },
  RelativePattern: class { constructor(b, p) { this.base = b; this.pattern = p; } },
  Position: class P { constructor(l, c) { this.line = l; this.character = c; } translate(dl = 0, dc = 0) { return new P(this.line + dl, this.character + dc); } with(l = this.line, c = this.character) { return new P(l, c); } },
  Range: class { constructor(a, b) { this.start = a; this.end = b; } },
  Selection: class { constructor(a, b) { this.start = a; this.end = b; this.anchor = a; this.active = b; } },
  Diagnostic: class { constructor(range, message, severity) { this.range = range; this.message = message; this.severity = severity; } },
  ViewColumn: { One: 1, Beside: -2 },
  ProgressLocation: { Window: 10, Notification: 15 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  languages: { createDiagnosticCollection: () => ({ set() {}, clear() {}, delete() {}, dispose() {} }) },
  commands: { registerCommand: (n, f) => ((commands[n] = f), { dispose() {} }), executeCommand: async () => undefined },
});
const load = Module._load;
Module._load = function (req, ...more) { return req === 'vscode' ? vscode : load.call(this, req, ...more); };
const ext = require(path.join(repo, 'out/src/extension.js'));
const store = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => { m.set(k, v); } }; };
ext.activate({ subscriptions: [], workspaceState: store(), globalState: store(), extensionUri: Uri.file(repo), extensionPath: repo });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NL = String.fromCharCode(10);
// Send a message as the page would, and wait for the extension's answer of one type (2 minutes at most).
const ask = async (msg, type, ok = () => true) => {
  const before = posted.length;
  toExtension(msg);
  for (let i = 0; i !== 1200 && !posted.slice(before).some((m) => m.type === type && ok(m)); i++) await sleep(100);
  return posted.slice(before);
};
const model = () => [...posted].reverse().find((m) => m.type === 'model').model;
const whole = (m) => !m.model.pending;
const list = (cs) => (cs === undefined ? '-' : cs.length ? cs.map((c) => c.symbol + ' :: ' + c.value).join(' | ') : '(none)');
const two = (r, f) => f(r.runs.range) + '/' + f(r.runs.z3);
// A comparison as text, without what differs from run to run (times, ids of the dump).
const head = (r) => `shown=${r.shown} nodes=${two(r, (x) => x.nodes)} exploded=${two(r, (x) => x.exploded)} own=${two(r, (x) => x.own)} reports=${two(r, (x) => x.reports.length)} only=${two(r, (x) => '[' + x.ownReports.join('; ') + ']')}`
  + ` limits=${two(r, (x) => '[' + x.limits.join(',') + ']')} errors=${two(r, (x) => (x.error ? 'yes' : 'no'))} timed=${two(r, (x) => typeof x.ms === 'number')} ambiguous=${r.ambiguous} slow=${r.slow} marked=${r.own.length}`;
const place = (p) => {
  const pt = p.point;
  const what = [pt.kind, pt.stmt_point_kind, pt.pretty && JSON.stringify(pt.pretty), pt.tag && 'tag=' + JSON.stringify(pt.tag), pt.term_kind && 'term=' + pt.term_kind,
    pt.case && 'case=' + JSON.stringify(pt.case), pt.value !== undefined && pt.kind === 'Edge' ? 'value=' + pt.value : null, pt.location && 'line=' + pt.location.line].filter(Boolean).join(' ');
  return `by=${p.by} head=${p.head}${p.headId ? '+id' : ''} at=${p.at || '-'}${p.atId ? '+id' : ''} nodes=${p.nodes} reports=${p.reports}${p.decided ? ' decided' : ''}${p.unsure ? ' unsure' : ''} :: ${what}`;
};
const detail = (p) => [`    has: ${list(p.has)}`, `    asked: ${p.asked ? list([p.asked]) : '-'}`, `    adds: ${list(p.adds)}`];
const optionsOf = (file) => {
  try {
    const all = JSON.parse(fs.readFileSync(path.join(root, '.vscode', 'csa-inspector.json'), 'utf8'));
    const mine = (all.files || {})[path.relative(root, file).split(path.sep).join('/')] || {};
    return JSON.stringify(mine.cc1Args || []);
  } catch (e) {
    return 'no file';
  }
};

(async () => {
  const lines = [];
  const quiet = [];
  const full = [];
  for (const group of groups) {
    const cut = group.lastIndexOf(':');
    current = path.resolve(root, group.slice(0, cut));
    await commands['csaInspector.showCallGraph']();
    toExtension({ type: 'ready' });
    // The model of this file, not of the one before.
    for (let i = 0; i !== 600 && !(posted.some((x) => x.type === 'model') && model().fileName === path.basename(current) && !model().functionName); i++) await sleep(100);
    for (const name of group.slice(cut + 1).split(',')) {
      const functions = model().functions;
      const fn = functions.find((f) => f === name || f.startsWith(name + '('));
      if (!fn) { lines.push(`${name}: not among the functions of ${path.basename(current)}`); continue; }
      const t0 = Date.now();
      await ask({ type: 'drill', name: fn, functions }, 'model', whole);
      let m = model();
      const tc = m.toolchain || {};
      lines.push(`${name}: opened ${m.functionName} solver=${m.egraph && m.egraph.solver} nodes=${m.egraph && m.egraph.nodeCount} walks=${m.egraph && m.egraph.crosscheck ? Object.keys(m.egraph.crosscheck.walks).length : '-'} z3=${tc.z3} name=${tc.z3Solver}`);
      // 1. Compare, on the range solver's graph.
      const t1 = Date.now();
      const a = await ask({ type: 'compareSolvers' }, 'solverResult');
      const ra = (a.find((x) => x.type === 'solverResult') || {});
      const t2 = Date.now();
      if (ra.result) {
        lines.push('  ' + head(ra.result));
        for (const p of ra.result.parts) lines.push('  ' + place(p), ...detail(p));
      } else lines.push(`  no result: ${ra.error || (ra.cancelled ? 'cancelled' : 'nothing came')}`);
      // 2. Use the Z3 solver: the flag is saved for the file, the function re-run, and the comparison made again.
      const b = await ask({ type: 'setSolver', solver: 'z3', compare: true }, 'solverResult');
      const rb = (b.find((x) => x.type === 'solverResult') || {});
      const t3 = Date.now();
      m = model();
      lines.push(`  after "Use the Z3 solver": solver=${m.egraph && m.egraph.solver} nodes=${m.egraph && m.egraph.nodeCount} walks=${m.egraph && m.egraph.crosscheck ? Object.keys(m.egraph.crosscheck.walks).length : '-'} reports=${m.reports.length} flags=${optionsOf(current)}`);
      if (rb.result) {
        lines.push('  ' + head(rb.result));
        for (const p of rb.result.parts) lines.push('  ' + place(p));
        // The same places from the other side: what they say must not depend on the graph on screen.
        const same = ra.result && JSON.stringify(ra.result.parts.map((p) => [p.by, p.has, p.asked, p.adds, p.decided, p.unsure, p.nodes, p.reports])) === JSON.stringify(rb.result.parts.map((p) => [p.by, p.has, p.asked, p.adds, p.decided, p.unsure, p.nodes, p.reports]));
        lines.push(`  same places and constraints from Z3's graph: ${same}`);
      } else lines.push(`  no result: ${rb.error || (rb.cancelled ? 'cancelled' : 'nothing came')}`);
      // 3. Back to the range solver.
      await ask({ type: 'setSolver', solver: 'range', compare: false }, 'model', (x) => whole(x) && x.model.egraph && x.model.egraph.solver === 'range');
      m = model();
      const t4 = Date.now();
      lines.push(`  after "Use the range solver": solver=${m.egraph && m.egraph.solver} nodes=${m.egraph && m.egraph.nodeCount} reports=${m.reports.length} flags=${optionsOf(current)}`);
      const ms = (r) => (r.result ? `${r.result.runs.range.ms}/${r.result.runs.z3.ms}` : '-');
      quiet.push(`${name}: exploration ms range/z3 ${ms(ra)}, then ${ms(rb)}; wall ms: open ${t1 - t0}, compare ${t2 - t1}, switch and compare ${t3 - t2}, back ${t4 - t3}; posted ${a.map((x) => x.type).join(',')} | ${b.map((x) => x.type).join(',')}`);
      full.push({ name, first: ra, second: rb, changes: m.changes });
    }
  }
  const text = lines.join(NL);
  console.log(text);
  console.log('sha256 of the lines above: ' + crypto.createHash('sha256').update(text).digest('hex'));
  console.log('--- not hashed ---');
  console.log(quiet.join(NL));
  if (notices.length) console.log('notices: ' + [...new Set(notices)].join(' || '));
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(full, null, 1));
  try { ext.deactivate && ext.deactivate(); } catch (e) {}
  process.exit(0);
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
