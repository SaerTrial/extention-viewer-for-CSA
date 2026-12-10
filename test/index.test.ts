// The headless analysis (src/analysis.ts) and the project's call graph index
// (src/projectIndex.ts), with the real clang, like pipeline.test.ts.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import { analyze, dumpText, type Analysis, type AnalysisContext, type AnalysisRequest } from '../src/analysis';
import { ClangRunner, type FileOptions } from '../src/clangRunner';
import { arity, buildProjectIndex, parseExtdefOutput, parseUnitRun, readProjectIndex, ProjectIndex, type CallTarget, type UnitIndex } from '../src/projectIndex';
import { checkToolchain, type ToolchainReport } from '../src/toolchain';

const CLANG = process.env.CSA_CLANG || 'clang';
const EXTDEF = process.env.CSA_EXTDEF || 'clang-extdef-mapping';
const root = path.resolve(__dirname, '..', '..');
const fixtures = path.join(root, 'test', 'fixtures', 'src');
const indexDir = path.join(root, 'test', 'fixtures', 'index');
const NO_OPTIONS: FileOptions = { analyzerConfig: {}, cc1Args: [], extraArgs: [] };
let work: string;
let runner: ClangRunner;
let toolchain: ToolchainReport;

function hasExtdef(): boolean {
  return !spawnSync(EXTDEF, ['--version']).error;
}

before(async () => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-index-test-'));
  const cc = path.join(work, 'compile_commands.json');
  execFileSync('node', [path.join(root, 'test', 'fixtures', 'make-compile-commands.js'), cc]);
  runner = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core', 'debug.ExprInspection'], compileCommands: cc, workspaceRoots: [work], timeoutMs: 60_000 });
  toolchain = await checkToolchain(CLANG, EXTDEF);
});

after(() => {
  runner.dispose();
  fs.rmSync(work, { recursive: true, force: true });
});

const context = (): AnalysisContext => ({ runner, root: fixtures, checkerNames: async () => [] });
const request = (file: string, fn: string | undefined, more: Partial<AnalysisRequest> = {}): AnalysisRequest => ({
  file: path.join(fixtures, file),
  fn,
  fileOptions: NO_OPTIONS,
  pathCheckers: { base: ['core', 'debug.ExprInspection'], extra: ['debug.Stats'] },
  trim: false,
  toolchain: Promise.resolve(toolchain),
  ...more,
});

describe('analysis without the panel', () => {
  it("gives a function's views, then its exploded graph", async (t: TestContext) => {
    const partials: Analysis[] = [];
    const runs: string[] = [];
    const a = await analyze(context(), request('sample.c', 'compute', { onPartial: (p) => void partials.push(p), onRun: (name) => runs.push(name) }));
    assert.ok(a);
    assert.equal(a.pending, false);
    assert.ok(a.functions.includes('compute') && a.functions.includes('helper'), a.functions.join(', '));
    assert.ok(a.cfg && a.cfg.blocks.length > 2, 'a CFG');
    assert.ok(a.facts, 'liveness facts');
    assert.ok(a.trees.some((x) => /dominance/i.test(x.title)), a.trees.map((x) => x.title).join(' / '));
    assert.ok(a.callGraph.edges.some((e) => e.caller === 'compute' && e.callee === 'helper'));
    assert.equal(a.callGraph.focus, 'compute');
    assert.deepEqual(Object.keys(a.runs).sort(), [...runs].sort(), 'every run is reported as it ends');
    assert.ok(runs.includes('exploded graph + path checkers'));
    // The quick runs came back first: a partial analysis without the graph.
    if (partials.length) {
      assert.equal(partials[0].pending, true);
      assert.equal(partials[0].egraph, undefined);
      assert.equal(partials[0].reports.length, 0);
    }
    if (!a.egraph) {
      assert.ok(a.egraphUnavailable, 'says why there is no graph');
      t.skip(a.egraphUnavailable);
      return;
    }
    assert.ok(a.egraph.graph && a.egraph.nodeCount > 3);
    assert.ok(a.egraph.calls && a.egraph.calls.frames.length >= 1);
    assert.equal(a.egraph.dotPath, undefined, 'the dump is gone unless kept');
    assert.ok(a.egraphRun && a.slow === a.egraphRun);
  });

  it('keeps the dump when asked, for the caller to remove', async (t: TestContext) => {
    const a = await analyze(context(), request('sample.c', 'compute', { keepDot: true }));
    if (!a?.egraph) {
      t.skip('no exploded graph from this clang');
      return;
    }
    assert.ok(a.egraph.dotPath && fs.existsSync(a.egraph.dotPath));
    fs.rmSync(a.egraph.dotPath);
  });

  it('gives the reports and statistics of the path-sensitive run', async () => {
    const a = await analyze(context(), request('leak.c', undefined));
    assert.ok(a);
    // A file: call graph and function list, no exploded graph run.
    assert.equal(a.egraph, undefined);
    assert.equal(a.slow, undefined);
    assert.deepEqual(Object.keys(a.runs).sort(), ['debug.DumpCallGraph', 'function list']);
    const fn = a.functions[0];
    const b = await analyze(context(), request('leak.c', fn));
    assert.ok(b);
    assert.ok(b.stats.length > 0, 'debug.Stats');
  });

  it('stops clang and gives nothing when aborted', async () => {
    const abort = new AbortController();
    const pending = analyze(context(), request('sample.c', 'compute', { signal: abort.signal }));
    abort.abort();
    assert.equal(await pending, undefined);
  });
});

/** A compile_commands.json for the index fixtures, in a directory of its own. */
function indexDb(dir: string, files = fs.readdirSync(indexDir).filter((f) => /\.(c|cpp)$/.test(f))): string {
  const db = path.join(dir, 'compile_commands.json');
  fs.writeFileSync(
    db,
    JSON.stringify(
      files.map((f) => ({ directory: indexDir, file: f, arguments: [f.endsWith('.cpp') ? 'c++' : 'cc', f.endsWith('.cpp') ? '-std=c++17' : '-std=c11', '-c', f, '-o', `${f}.o`] })),
      null,
      1,
    ),
  );
  return db;
}

describe('project call graph index', () => {
  let dir: string;
  let index: ProjectIndex;
  let idxRunner: ClangRunner;
  const at = (f: string) => path.join(indexDir, f);
  const defOf = (t: CallTarget) => (t.kind === 'defined' ? `${path.basename(t.def.file)}:${t.def.analyzerName}` : t.kind);

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-index-'));
    const db = indexDb(dir);
    idxRunner = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: db, workspaceRoots: [indexDir], timeoutMs: 60_000 });
    const r = await buildProjectIndex({ runner: idxRunner, compileCommands: db, extdefMapping: EXTDEF, cacheDir: path.join(dir, 'cache'), jobs: 4 });
    index = r.index;
    assert.equal(r.built, 5);
    assert.equal(r.cached, 0);
  });

  after(() => {
    idxRunner.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("joins every file's call graph and the functions it defines", () => {
    assert.equal(index.units.length, 5);
    assert.ok(index.units.every((u) => !u.error), index.units.map((u) => u.error).filter(Boolean).join('\n'));
    const a = index.unit(at('a.c'))!;
    assert.deepEqual(a.functions.map((f) => f.analyzerName).sort(), ['helper', 'run_a', 'twice']);
    assert.equal(a.functions.find((f) => f.name === 'twice')!.file, at('shared.h'));
    assert.ok(a.edges.some((e) => e.caller === 'run_a' && e.callee === 'util'));
    assert.ok(!a.edges.some((e) => e.caller === '< root >'));
    // A function of a header is one function, whichever files include it.
    const twice = index.definitions('twice');
    assert.equal(twice.length, 1);
    assert.deepEqual(twice[0].units.map((u) => path.basename(u)).sort(), ['a.c', 'b.c']);
    assert.equal(index.unit(at('over1.cpp'))!.cxx, true);
    assert.deepEqual(index.definitions('m::over').map((f) => f.analyzerName).sort(), ['m::over(int)', 'm::over(int, int)']);
    assert.deepEqual(index.definitions('m::over(int, int)').map((f) => path.basename(f.file)), ['over2.cpp']);
  });

  it('binds a call to its own file first: a static function, a header function', () => {
    assert.equal(defOf(index.resolveCall(at('a.c'), 'helper')), 'a.c:helper');
    assert.equal(defOf(index.resolveCall(at('b.c'), 'helper')), 'b.c:helper');
    const t = index.resolveCall(at('b.c'), 'twice');
    assert.equal(defOf(t), 'shared.h:twice');
    assert.equal(t.kind === 'defined' && t.how, 'same-unit');
  });

  it('finds the definition in another file', () => {
    const t = index.resolveCall(at('a.c'), 'util');
    assert.equal(defOf(t), 'b.c:util');
    assert.equal(t.kind === 'defined' && t.how, 'other-unit');
  });

  it('says when a name is defined in two programs, and lists them', () => {
    const t = index.resolveCall(at('a.c'), 'dup');
    assert.equal(t.kind, 'ambiguous');
    if (t.kind === 'ambiguous') {
      assert.deepEqual(t.candidates.map((c) => path.basename(c.file)).sort(), ['b.c', 'tool.c']);
      assert.match(t.why, /defined in 2 files/);
    }
    // tool.c has its own.
    assert.equal(defOf(index.resolveCall(at('tool.c'), 'dup')), 'tool.c:dup');
  });

  it('has no body for a library function, or for a function only static elsewhere', (t: TestContext) => {
    const lib = index.resolveCall(at('a.c'), 'getenv');
    assert.equal(lib.kind, 'external');
    assert.match(lib.kind === 'external' ? lib.why : '', /no definition in the project/);
    if (!hasExtdef()) {
      t.skip(`no ${EXTDEF}: static functions are not told apart`);
      return;
    }
    const hidden = index.resolveCall(at('tool.c'), 'hidden');
    assert.equal(hidden.kind, 'external');
    assert.match(hidden.kind === 'external' ? hidden.why : '', /only static definitions in other files \(b\.c\)/);
    assert.equal(index.definitions('hidden')[0].linkage, 'internal');
    assert.equal(index.definitions('util')[0].linkage, 'external');
    assert.equal(index.definitions('util')[0].usr, 'c:@F@util');
  });

  it('lists C++ overloads in other files, and tells them apart by the number of arguments', () => {
    const t = index.resolveCall(at('over1.cpp'), 'm::over');
    assert.equal(t.kind, 'ambiguous');
    assert.match(t.kind === 'ambiguous' ? t.why : '', /overloaded/);
    assert.equal(defOf(index.resolveCall(at('over1.cpp'), 'm::over', { args: 1 })), 'over1.cpp:m::over(int)');
    const two = index.resolveCall(at('over1.cpp'), 'm::over', { args: 2 });
    assert.equal(defOf(two), 'over2.cpp:m::over(int, int)');
    assert.equal(two.kind === 'defined' && two.how, 'other-unit');
  });

  it('gives the callers and callees of a function across files', () => {
    const util = index.definitions('util')[0];
    assert.deepEqual(index.callers(util).map((c) => `${path.basename(c.unit)}:${c.caller}`), ['a.c:run_a']);
    const runA = index.definitions('run_a')[0];
    const callees = Object.fromEntries(index.callees(runA).map((c) => [c.callee, defOf(c.target)]));
    assert.deepEqual(callees, { getenv: 'external', helper: 'a.c:helper', twice: 'shared.h:twice', util: 'b.c:util', dup: 'ambiguous' });
    // An ambiguous call counts as a possible caller of each candidate.
    const toolDup = index.definitions('dup').find((d) => d.file === at('tool.c'))!;
    assert.deepEqual(index.callers(toolDup).map((c) => `${path.basename(c.unit)}:${c.caller}:${c.target.kind}`).sort(), ['a.c:run_a:ambiguous', 'tool.c:main:defined']);
    const s = index.summary();
    assert.equal(s.units, 5);
    // a.c → util (and without clang-extdef-mapping tool.c → the static hidden() of b.c); dup and m::over are ambiguous without the call's arguments.
    assert.deepEqual([s.crossFile, s.ambiguous], [hasExtdef() ? 1 : 2, 2], JSON.stringify(s));
  });

  it('runs clang again only for the files that changed', async () => {
    const db = indexDb(dir);
    const cache = path.join(dir, 'cache');
    const again = await buildProjectIndex({ runner: idxRunner, compileCommands: db, extdefMapping: EXTDEF, cacheDir: cache, jobs: 2 });
    assert.equal(again.built, 0);
    assert.equal(again.cached, 5);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(at('tool.c'), later, later);
    try {
      const one = await buildProjectIndex({ runner: idxRunner, compileCommands: db, extdefMapping: EXTDEF, cacheDir: cache, jobs: 2 });
      assert.equal(one.built, 1);
      assert.equal(defOf(one.index.resolveCall(at('tool.c'), 'dup')), 'tool.c:dup');
    } finally {
      const now = new Date();
      fs.utimesSync(at('tool.c'), now, now);
    }
    // A file the database no longer has leaves the index.
    const fewer = indexDb(dir, ['a.c', 'b.c']);
    const r = await buildProjectIndex({ runner: idxRunner, compileCommands: fewer, extdefMapping: EXTDEF, cacheDir: cache, jobs: 2 });
    assert.equal(r.index.units.length, 2);
    assert.equal(readProjectIndex(cache)!.units.length, 2);
    assert.equal(defOf(r.index.resolveCall(at('a.c'), 'dup')), 'b.c:dup');
  });

  it('says when clang-extdef-mapping is missing, and keeps going without linkage', async () => {
    const db = indexDb(dir);
    const r = await buildProjectIndex({ runner: idxRunner, compileCommands: db, extdefMapping: '/nonexistent/clang-extdef-mapping', cacheDir: path.join(dir, 'no-extdef'), jobs: 4 });
    assert.match(r.extdefProblem ?? '', /not found/);
    assert.ok(r.index.units.every((u) => u.external === undefined));
    // Without linkage, a static function in another file is a candidate too.
    const hidden = r.index.resolveCall(at('tool.c'), 'hidden');
    assert.equal(defOf(hidden), 'b.c:hidden');
    assert.equal(defOf(r.index.resolveCall(at('a.c'), 'helper')), 'a.c:helper', 'its own file still comes first');
  });
});

describe('project index parts', () => {
  it('reads the parameter count of an analyzer name', () => {
    assert.equal(arity('f'), undefined);
    assert.deepEqual(arity('f()'), { count: 0, variadic: false });
    assert.deepEqual(arity('f(void)'), { count: 0, variadic: false });
    assert.deepEqual(arity('ns::f(int, char *)'), { count: 2, variadic: false });
    assert.deepEqual(arity('f(int (*)(int, int), std::map<int, int>)'), { count: 2, variadic: false });
    assert.deepEqual(arity('log(const char *, ...)'), { count: 1, variadic: true });
    assert.deepEqual(arity('S::operator()(int)'), { count: 1, variadic: false });
  });

  it("reads a TU's run and clang-extdef-mapping's output", () => {
    const run = {
      cwd: '/p',
      code: 0,
      stdout: '',
      stderr:
        ' --- Call graph Dump --- \n  Function: < root > calls: f g \n  Function: f calls: g puts \n  Function: g calls: \n' +
        'ANALYZE (Syntax): src/a.c f : 0.0 ms\nANALYZE (Syntax): inc/h.h g : 0.0 ms\nANALYZE (Path,  Inline_Regular): src/a.c f',
    };
    const part = parseUnitRun(run, '/p/src/a.c');
    assert.deepEqual(part.functions, [
      { analyzerName: 'f', name: 'f', file: '/p/src/a.c' },
      { analyzerName: 'g', name: 'g', file: '/p/inc/h.h' },
    ]);
    assert.deepEqual(part.edges, [
      { caller: 'f', callee: 'g' },
      { caller: 'f', callee: 'puts' },
    ]);
    const broken = parseUnitRun({ ...run, code: 1, stderr: 'src/a.c:3:1: error: unknown type name \'foo\'\n' }, '/p/src/a.c');
    assert.match(broken.error ?? '', /a\.c:3: unknown type name/);
    const x = parseExtdefOutput('11:c:@F@row_of /p/src/table.c\n24:c:@N@geo@S@Rect@F@size#1 src/shapes.cpp\nnoise\n', '/p');
    assert.deepEqual(x.get('/p/src/table.c'), [{ usr: 'c:@F@row_of', name: 'row_of' }]);
    assert.deepEqual(x.get('/p/src/shapes.cpp'), [{ usr: 'c:@N@geo@S@Rect@F@size#1', name: 'geo::Rect::size' }]);
  });

  it('resolves from the parts alone', () => {
    const part = (unit: string, fns: string[], edges: [string, string][], external?: string[]): UnitIndex => ({
      unit,
      directory: '/p',
      key: '',
      cxx: false,
      functions: fns.map((f) => ({ analyzerName: f, name: f, file: unit })),
      edges: edges.map(([caller, callee]) => ({ caller, callee })),
      ...(external ? { external: external.map((n) => ({ usr: `c:@F@${n}`, name: n })) } : {}),
    });
    const ix = new ProjectIndex([part('/p/x.c', ['main', 'init'], [['main', 'init'], ['main', 'work']], ['main']), part('/p/y.c', ['work', 'init'], [['work', 'init']], ['work'])]);
    const init = ix.resolveCall('/p/y.c', 'init');
    assert.equal(init.kind === 'defined' && init.def.file, '/p/y.c');
    const work = ix.resolveCall('/p/x.c', 'work');
    assert.equal(work.kind === 'defined' && work.def.file, '/p/y.c');
    assert.equal(dumpText({ args: [], cwd: '/', stdout: 'a\nx.c:1:2: warning: w\nb', stderr: '', code: 0 }).trim(), 'a\nb');
  });
});

describe('project index of the demo', () => {
  it("follows lookup_row's call to row_of into table.c", async (t: TestContext) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-demo-index-'));
    try {
      // setup.sh takes a path: the clang on PATH by its full name.
      const clang = CLANG.includes('/') ? path.resolve(CLANG) : spawnSync('bash', ['-c', 'command -v "$0"', CLANG], { encoding: 'utf8' }).stdout.trim();
      const setup = spawnSync('bash', [path.join(root, 'examples', 'demo', 'setup.sh'), '--clang', clang, path.join(dir, 'demo')], { encoding: 'utf8' });
      if (setup.status !== 0) {
        t.skip(`demo setup failed: ${setup.stderr.slice(0, 300)}`);
        return;
      }
      const demo = path.join(dir, 'demo');
      const db = path.join(demo, 'compile_commands.json');
      const r = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: db, workspaceRoots: [demo], timeoutMs: 60_000 });
      try {
        const { index } = await buildProjectIndex({ runner: r, compileCommands: db, extdefMapping: EXTDEF, cacheDir: path.join(dir, 'cache'), jobs: 8 });
        const tf = path.join(demo, 'src', 'taint_flow.c');
        const row = index.resolveCall(tf, 'row_of');
        assert.equal(row.kind, 'defined');
        if (row.kind === 'defined') {
          assert.equal(row.def.file, path.join(demo, 'src', 'table.c'));
          assert.equal(row.how, 'other-unit');
        }
        assert.equal(index.resolveCall(tf, 'getenv').kind, 'external');
        const scale = index.resolveCall(tf, 'scale');
        assert.equal(scale.kind === 'defined' && scale.how, 'same-unit');
        assert.ok(index.callers(index.definitions('row_of')[0]).some((c) => c.caller === 'lookup_row'));
      } finally {
        r.dispose();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
