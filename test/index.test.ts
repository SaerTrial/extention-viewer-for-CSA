// The headless analysis (src/analysis.ts) and the project's call graph index
// (src/projectIndex.ts), with the real clang, like pipeline.test.ts.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import { FILE_RUN, analyze, dumpText, type Analysis, type AnalysisContext, type AnalysisRequest } from '../src/analysis';
import { ClangRunner, type FileOptions } from '../src/clangRunner';
import { arity, buildProjectIndex, parseExtdefOutput, parseUnitRun, readProjectIndex, ProjectIndex, type CallTarget, type UnitIndex } from '../src/projectIndex';
import { checkToolchain, type ToolchainReport } from '../src/toolchain';
import { checkerPresets, clangIdentity, forgetClangIdentities, eachParallel, entryFunction, firstError, loadReports, parsePlist, plistReports, runKey, saveReports, summarizeStore, tuReports, tuResultOf, upToDate, type TuResult } from '../src/tuReports';
import { analyzerValue, crashReport, functionInProgress, progressAtEnd, runFailure } from '../src/runFailure';
import { cleanValues, compareScope, reportDiff, describeRow, keepComparison, loadComparisons, planCompare, sampleFiles, MAX_KEPT } from '../src/scopeCompare';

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
    // A file: call graph, function list, and the whole TU with the checkers (its reports); no exploded graph.
    assert.equal(a.egraph, undefined);
    assert.ok(a.slow);
    assert.deepEqual(Object.keys(a.runs).sort(), ['debug.DumpCallGraph', 'function list', FILE_RUN].sort());
    assert.ok(a.reports.some((r) => r.checker === 'unix.Malloc' && r.function === 'process' && r.entry === 'process'), JSON.stringify(a.reports));
    const fn = a.functions[0];
    const b = await analyze(context(), request('leak.c', fn));
    assert.ok(b);
    assert.ok(b.stats.length > 0, 'debug.Stats');
  });

  it('analyzes a function without its exploded graph when it is off', async () => {
    const a = await analyze(context(), request('leak.c', 'process', { egraph: false }));
    assert.ok(a);
    assert.equal(a.egraph, undefined);
    assert.equal(a.egraphOff, true);
    assert.equal(a.egraphUnavailable, undefined, 'off is not a failure');
    assert.ok(a.reports.some((r) => r.checker === 'unix.Malloc'), 'the reports are still there');
    assert.ok(a.stats.length > 0, 'and debug.Stats');
    assert.ok(a.egraphRun && !a.egraphRun.args.some((x) => x.startsWith('-analyzer-dump-egraph')), a.egraphRun?.args.join(' '));
  });

  it('stops clang and gives nothing when aborted', async () => {
    const abort = new AbortController();
    const pending = analyze(context(), request('sample.c', 'compute', { signal: abort.signal }));
    abort.abort();
    assert.equal(await pending, undefined);
  });
});

describe('reports of a whole TU', () => {
  let dir: string;
  let tuRunner: ClangRunner;
  const src = [
    '#include <stdlib.h>',
    'static int deref(int *p) { return *p; }',
    'int top(void) { int *q = 0; return deref(q); }',
    'int divide(int x) { return x / 0; }',
    'int quiet(int x) { return x + 1; }',
    '',
  ].join('\n');
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-tu-test-'));
    fs.writeFileSync(path.join(dir, 'tu.c'), src);
    fs.writeFileSync(path.join(dir, 'compile_commands.json'), JSON.stringify([{ directory: dir, file: 'tu.c', arguments: ['cc', '-c', 'tu.c'] }]));
    tuRunner = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: path.join(dir, 'compile_commands.json'), workspaceRoots: [dir], timeoutMs: 60_000 });
  });
  after(() => {
    tuRunner.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('names the function of each report and the one its analysis starts in', async () => {
    const r = await tuRunner.analyzeTu(path.join(dir, 'tu.c'), NO_OPTIONS, ['debug.Stats']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.plist, /<plist/);
    assert.ok(r.args.includes('-analyzer-output=plist-multi-file'), r.args.join(' '));
    const reports = tuReports(r.stderr, r.plist);
    const deref = reports.find((x) => x.checker === 'core.NullDereference');
    assert.ok(deref, JSON.stringify(reports));
    // The bug is in deref, inlined into top: the analysis to open starts in top.
    assert.equal(deref.function, 'deref');
    assert.equal(deref.entry, 'top');
    assert.equal(deref.line, 2);
    assert.ok(deref.path.some((n) => /Calling 'deref'/.test(n.message)), 'the path, from the plist');
    assert.ok(deref.ranges?.length, 'the ranges, from the text');
    const div = reports.find((x) => x.checker === 'core.DivideZero');
    assert.equal(div?.entry, 'divide');
    assert.ok(!reports.some((x) => x.checker === 'debug.Stats'), 'debug.Stats is not a report');
    // Without a plist: the text warnings.
    assert.equal(tuReports(r.stderr, undefined).length, reports.length);
  });

  it('the whole-TU analysis has the reports and a stat per function', async () => {
    const a = await analyze(
      { runner: tuRunner, root: dir, checkerNames: async () => [] },
      { file: path.join(dir, 'tu.c'), fileOptions: NO_OPTIONS, pathCheckers: { base: ['core'], extra: ['debug.Stats'] }, trim: false, toolchain: Promise.resolve(toolchain) },
    );
    assert.ok(a && !a.pending);
    assert.deepEqual(a.reports.map((x) => x.entry).sort(), ['divide', 'top']);
    assert.ok(a.stats.length >= 3, a.stats.map((s) => s.function).join(', '));
  });

  it('reads a plist: dicts, arrays, entities, booleans', () => {
    assert.deepEqual(
      parsePlist('<?xml version="1.0"?><!DOCTYPE plist><plist version="1.0"><dict><key>a</key><string>x &amp; &apos;y&apos;</string><key>n</key><integer>3</integer><key>t</key><true/><key>l</key><array><real>1.5</real><dict/></array><!-- c --></dict></plist>'),
      { a: "x & 'y'", n: 3, t: true, l: [1.5, {}] },
    );
    assert.deepEqual(plistReports('<plist><dict><key>files</key><array/></dict></plist>'), []);
    assert.equal(entryFunction([{ depth: 0, message: "Calling 'g'" }, { depth: 1, message: "Entered call from 'f'" }], 'g'), 'f');
    assert.equal(entryFunction([{ depth: 0, message: 'x' }], 'g'), 'g');
  });

  it('keeps the results per file, and says what is up to date', () => {
    const store = loadReports(dir);
    assert.deepEqual(store, { version: 1, files: {} });
    const key = runKey({ clang: 'clang', checkers: ['core', 'unix'], options: {} });
    assert.equal(key, runKey({ clang: 'clang', checkers: ['unix', 'core'], options: {} }), 'the order of the checkers does not matter');
    assert.notEqual(key, runKey({ clang: 'clang', checkers: ['core'], options: {} }));
    // The same path to another clang (Homebrew's opt/llvm link after an upgrade) is another key.
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-clang-id-'));
    try {
      fs.writeFileSync(path.join(d, 'clang-19'), 'nineteen');
      fs.writeFileSync(path.join(d, 'clang-23'), 'twenty-three, a larger binary');
      const link = path.join(d, 'clang');
      fs.symlinkSync(path.join(d, 'clang-19'), link);
      const before = runKey({ clang: link, checkers: ['core'], options: {} });
      assert.match(clangIdentity(link), /clang-19:8:/);
      fs.unlinkSync(link);
      fs.symlinkSync(path.join(d, 'clang-23'), link);
      forgetClangIdentities();
      assert.notEqual(runKey({ clang: link, checkers: ['core'], options: {} }), before, 'a run of the old clang is not up to date');
      assert.equal(clangIdentity(path.join(d, 'missing')), path.join(d, 'missing'));
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
      forgetClangIdentities();
    }
    const res: TuResult = { analyzedAt: 1, mtimeMs: 5, key, checkers: ['core'], timeMs: 10, code: 0, reports: [{ checker: 'core.X', severity: 'warning', message: 'm', file: 'a.c', line: 1, column: 1, path: [] }], cwd: dir };
    store.files['a.c'] = res;
    store.files['b.c'] = { ...res, error: 'boom', reports: [] };
    saveReports(dir, store);
    assert.deepEqual(loadReports(dir), store);
    assert.ok(upToDate(res, 5, key));
    assert.ok(!upToDate(res, 6, key), 'the source changed');
    assert.ok(!upToDate(res, 5, 'other'), 'other checkers or options');
    assert.ok(!upToDate(store.files['b.c'], 5, key), 'a failed run is done again');
    assert.deepEqual(summarizeStore(store), { files: 2, analyzed: 1, failed: 1, reports: 1, byChecker: [['core.X', 1]] });
  });

  it('runs a list of files a few at a time, and stops when aborted', async () => {
    let running = 0;
    let most = 0;
    const done: number[] = [];
    await eachParallel([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      done.push(n);
      running--;
    });
    assert.equal(most, 3);
    assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);
    const abort = new AbortController();
    const seen: number[] = [];
    await eachParallel([1, 2, 3, 4], 1, async (n) => {
      seen.push(n);
      if (n === 2) abort.abort();
    }, abort.signal);
    assert.deepEqual(seen, [1, 2]);
  });

  it('fits the checker presets to the checkers of this clang', async () => {
    const all = ['core.NullDereference', 'core.DivideZero', 'unix.Malloc', 'deadcode.DeadStores', 'security.insecureAPI.gets', 'security.insecureAPI.strcpy', 'security.ArrayBound', 'alpha.security.ArrayBoundV2', 'optin.taint.GenericTaint', 'debug.Stats', 'apiModeling.Errno'];
    const p = Object.fromEntries(checkerPresets(all).map((x) => [x.id, x.checkers]));
    assert.deepEqual(p.default, ['core', 'apiModeling', 'unix', 'deadcode', 'security.insecureAPI.gets']);
    assert.ok(p.security.includes('security.ArrayBound') && p.security.includes('alpha.security') && p.security.includes('optin.taint'), p.security.join(', '));
    assert.ok(!p.security.includes('security.insecureAPI.strcpy'), 'not the checkers that flag every strcpy');
    assert.deepEqual(p.everything, ['alpha', 'core', 'deadcode', 'optin', 'security', 'unix']);
    // With this clang's own list every preset is runnable.
    const help = await runner.checkerHelp();
    const names = [help.stable, help.alpha].join('\n').split('\n').map((l) => l.match(/^  ([a-zA-Z][\w.]+)/)?.[1]).filter((x): x is string => !!x);
    for (const preset of checkerPresets(names)) {
      assert.ok(preset.checkers.length > 0, preset.id);
      const res = await tuRunner.analyzeTu(path.join(dir, 'tu.c'), { ...NO_OPTIONS, checkers: preset.checkers });
      assert.equal(res.code, 0, `${preset.id}: ${res.stderr.slice(0, 500)}`);
      assert.ok(tuReports(res.stderr, res.plist).some((x) => x.checker === 'core.DivideZero'), preset.id);
    }
  });
});

describe('a whole-TU run that ends early', () => {
  let dir: string;
  // What clang prints of FFmpeg's af_afftdn.c before it is stopped: a header called error.h is no error.
  const progress = [
    'ANALYZE (Syntax): ./libavutil/error.h av_make_error_string : 0.1 ms',
    'ANALYZE (Syntax): libavfilter/af_afftdn.c filter_channel : 0.4 ms',
    'ANALYZE (Path,  Inline_Regular): libavfilter/af_afftdn.c init : 12.0 ms',
    'ANALYZE (Path,  Inline_Regular): libavfilter/af_afftdn.c filter_channel',
  ].join('\n');
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-tu-stop-'));
  });
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A clang that prints `progress` and then does `then` (a shell command). */
  function standIn(name: string, then: string): ClangRunner {
    const clang = path.join(dir, name);
    fs.writeFileSync(clang, `#!/bin/sh\nprintf '%s' '${progress}' >&2\n${then}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'slow.c'), 'int f(void) { return 0; }\n');
    return new ClangRunner({ clangPath: clang, extraArgs: [], pathCheckers: ['core'], workspaceRoots: [dir], timeoutMs: 60_000, tuTimeoutMs: 1000 });
  }

  it('does not take a progress line for an error', () => {
    const f = runFailure({ stderr: progress + '\n', code: 1 });
    assert.deepEqual(f, { kind: 'exit', message: 'clang exited with code 1 while analyzing filter_channel', fn: 'filter_channel' });
    assert.equal(firstError(progress, 1), 'clang exited with code 1 while analyzing filter_channel');
    assert.equal(firstError(progress + ' : 5.0 ms\n', 0), undefined, 'a run that ended well');
    assert.equal(functionInProgress(progress + ' : 5.0 ms\n'), undefined, 'every function it started is done');
    // A CTU load in the middle of a function's line: the time still comes, on a line of its own.
    assert.equal(functionInProgress(progress + 'CTU loaded AST file: /p/ast/libavutil/mem.c.ast\n : 5.0 ms\n'), undefined);
    assert.equal(functionInProgress(progress.replace(/ : [\d.]+ ms/g, '')), undefined, 'a clang that prints no times does not tell');
    // Errors clang prints still come first: with a location, then without one.
    assert.deepEqual(runFailure({ stderr: progress + "\nlibavfilter/af_afftdn.c:3:5: error: use of undeclared identifier 'x'\n", code: 1 }), {
      kind: 'compile',
      message: "use of undeclared identifier 'x'",
    });
    assert.deepEqual(runFailure({ stderr: "clang: error: unknown argument: '-mfoo'\n", code: 1 }), { kind: 'error', message: "unknown argument: '-mfoo'" });
    assert.deepEqual(runFailure({ stderr: 'Could not start clang at "/no/clang". Set csaInspector.clangPath.\n', code: 1 }), {
      kind: 'error',
      message: 'Could not start clang at "/no/clang". Set csaInspector.clangPath',
    });
    assert.equal(runFailure({ stderr: progress, code: 1, signal: 'SIGKILL' })?.message, 'clang was killed by SIGKILL while analyzing filter_channel: the system may have run out of memory');
    assert.equal(
      runFailure({ stderr: progress, code: 1, timedOut: { ms: 120_000, setting: 'csaInspector.timeoutSeconds' }, args: ['clang', '-Xclang', '-analyzer-constraints=z3'] })?.message,
      'clang did not finish within 120 s (csaInspector.timeoutSeconds): it was still analyzing filter_channel, which had taken about 120 s of it. Z3 is the solver of this file (-analyzer-constraints in Options), which is many times slower than the range solver',
    );
  });

  it('says how long the function clang was on had run, and which budget let it run', () => {
    // The syntax pass names every function first; the path pass then stays on process_command.
    const stuck = [
      'ANALYZE (Syntax): libavfilter/af_afftdn.c filter_channel : 0.4 ms',
      'ANALYZE (Syntax): libavfilter/af_afftdn.c process_command : 0.1 ms',
      'ANALYZE (Path,  Inline_Regular): libavfilter/af_afftdn.c config_input : 41500.0 ms',
      'ANALYZE (Path,  Inline_Regular): libavfilter/af_afftdn.c process_command',
    ].join('\n');
    assert.deepEqual(progressAtEnd(stuck), { open: 'process_command', doneMs: 41500.5 });
    // The flags of the panel's run, as clang gets them through the driver.
    const xc = (...a: string[]) => a.flatMap((x) => ['-Xclang', x]);
    const args = [
      'clang', '--analyze', ...xc('-analyzer-config', 'experimental-enable-naive-ctu-analysis=true', '-analyzer-config', 'ctu-dir=/p/.csa-ctu'),
      ...xc('-analyzer-config', 'max-nodes=0', '-analyzer-max-loop', '20'), 'af_afftdn.c',
    ];
    assert.equal(analyzerValue(args, 'max-nodes'), '0');
    assert.equal(analyzerValue(args, '-analyzer-max-loop'), '20');
    assert.equal(analyzerValue(args, 'experimental-enable-naive-ctu-analysis'), 'true');
    assert.equal(analyzerValue(args, 'mode'), undefined);
    // A list after one -analyzer-config, the last use, and a flag with its value after "=".
    assert.equal(analyzerValue([...xc('-analyzer-config', 'mode=shallow,max-nodes=10'), ...xc('-analyzer-config', 'max-nodes=20')], 'max-nodes'), '20');
    assert.equal(analyzerValue(xc('-analyzer-constraints=z3'), '-analyzer-constraints'), 'z3');
    assert.equal(analyzerValue(['-DMAX_NODES=0', 'max-nodes=0'], 'max-nodes'), undefined, 'only after -analyzer-config');

    const limit = { ms: 600_000, setting: 'csaInspector.tuTimeoutSeconds' };
    const f = runFailure({ stderr: stuck, code: null, signal: 'SIGTERM', timedOut: limit, args });
    assert.deepEqual(f, {
      kind: 'timeout',
      message:
        'clang did not finish within 600 s (csaInspector.tuTimeoutSeconds): it was still analyzing process_command, which had taken about 558 s of it. ' +
        'max-nodes is 0, so there is no limit on the paths clang explores in a function (the default is 225000); -analyzer-max-loop is 20 (default 4); ' +
        'CTU is on, so clang also explores the functions it imports from other files',
      fn: 'process_command',
      noNodeLimit: true,
    });
    // Out of memory: the same budget made the graph big.
    const killed = runFailure({ stderr: stuck, code: null, signal: 'SIGKILL', args });
    assert.equal(killed?.kind, 'killed');
    assert.equal(killed?.noNodeLimit, true);
    assert.match(killed?.message ?? '', /^clang was killed by SIGKILL while analyzing process_command: the system may have run out of memory\. max-nodes is 0, /);
    // A crash without a report says nothing of the budget.
    assert.equal(runFailure({ stderr: stuck, code: null, signal: 'SIGSEGV', args })?.noNodeLimit, undefined);
    // A raised limit is named with its default (shallow mode has a lower one); the defaults are not named.
    assert.match(runFailure({ stderr: stuck, code: null, timedOut: limit, args: xc('-analyzer-config', 'max-nodes=2000000') })?.message ?? '', /\. max-nodes is 2000000 \(default 225000\)$/);
    assert.match(runFailure({ stderr: stuck, code: null, timedOut: limit, args: xc('-analyzer-config', 'mode=shallow,max-nodes=100000') })?.message ?? '', /\. max-nodes is 100000 \(default 75000\)$/);
    const plain = runFailure({ stderr: stuck, code: null, timedOut: limit, args: xc('-analyzer-config', 'max-nodes=225000', '-analyzer-max-loop', '4') });
    assert.equal(plain?.message, 'clang did not finish within 600 s (csaInspector.tuTimeoutSeconds): it was still analyzing process_command, which had taken about 558 s of it');
    assert.equal(plain?.noNodeLimit, undefined);
  });

  it('names the function and the statement of a crash', async () => {
    const src = ['void clang_analyzer_crash(void);', 'static int g(int x) { if (x > 3) clang_analyzer_crash(); return x; }', 'int f(int x) { return g(x + 1); }', 'int h(int y) { return y * 2; }', ''].join('\n');
    fs.writeFileSync(path.join(dir, 'crash.c'), src);
    const r = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], workspaceRoots: [dir], timeoutMs: 60_000 });
    try {
      // No reproducer files in the temp directory: the stack dump is all this needs.
      const res = await r.analyzeTu(path.join(dir, 'crash.c'), { ...NO_OPTIONS, extraArgs: ['-fno-crash-diagnostics'] }, ['debug.ExprInspection']);
      assert.notEqual(res.code, 0);
      assert.equal(res.signal, undefined, 'clang caught its crash');
      assert.deepEqual(crashReport(res.stderr), { entry: 'f', inner: 'g', at: 'crash.c:2:34', ctu: false });
      const t = tuResultOf({ file: path.join(dir, 'crash.c'), run: res, reports: tuReports(res.stderr, res.plist), checkers: ['core'], key: 'k', timeMs: 1 });
      assert.equal(t.error, 'clang crashed while analyzing f (in g, at crash.c:2:34)');
    } finally {
      r.dispose();
    }
  });

  it('stops a whole TU at its own time limit and says where clang was', async (t) => {
    if (process.platform === 'win32') {
      t.skip('needs a shell script as clang');
      return;
    }
    const r = standIn('slow-clang', 'exec sleep 30');
    try {
      const started = Date.now();
      const res = await r.analyzeTu(path.join(dir, 'slow.c'), { ...NO_OPTIONS, cc1Args: ['-analyzer-constraints=z3'] });
      assert.ok(Date.now() - started < 15_000, 'stopped at the limit, not at the end of the sleep');
      assert.deepEqual(res.timedOut, { ms: 1000, setting: 'csaInspector.tuTimeoutSeconds' });
      assert.equal(res.signal, 'SIGTERM');
      assert.equal(res.aborted, undefined);
      const tu = tuResultOf({ file: path.join(dir, 'slow.c'), run: res, reports: [], checkers: ['core'], key: 'k', timeMs: 1000 });
      assert.equal(
        tu.error,
        'clang did not finish within 1 s (csaInspector.tuTimeoutSeconds): it was still analyzing filter_channel, which had taken about 1 s of it. Z3 is the solver of this file (-analyzer-constraints in Options), which is many times slower than the range solver',
      );
      // A run of one function keeps the limit of csaInspector.timeoutSeconds.
      const one = new ClangRunner({ ...r.config, timeoutMs: 1000, tuTimeoutMs: 600_000 });
      try {
        const fn = await one.runExplodedGraph(path.join(dir, 'slow.c'), 'f', false, NO_OPTIONS, [], undefined, false);
        assert.deepEqual(fn.timedOut, { ms: 1000, setting: 'csaInspector.timeoutSeconds' });
      } finally {
        one.dispose();
      }
    } finally {
      r.dispose();
    }
  });

  it('tells a kill by a signal from an exit code', async (t) => {
    if (process.platform === 'win32') {
      t.skip('needs a shell script as clang');
      return;
    }
    for (const [sig, why] of [
      ['KILL', 'the system may have run out of memory'],
      ['SEGV', 'it crashed without a crash report, as a stack overflow does'],
    ]) {
      const r = standIn(`killed-${sig}`, `kill -${sig} $$`);
      try {
        const res = await r.analyzeTu(path.join(dir, 'slow.c'), NO_OPTIONS);
        assert.equal(res.signal, `SIG${sig}`);
        assert.equal(res.timedOut, undefined);
        assert.equal(runFailure(res)?.message, `clang was killed by SIG${sig} while analyzing filter_channel: ${why}`);
      } finally {
        r.dispose();
      }
    }
    const exit = standIn('exit-3', 'exit 3');
    try {
      const res = await exit.analyzeTu(path.join(dir, 'slow.c'), NO_OPTIONS);
      assert.equal(res.signal, undefined);
      assert.equal(firstError(res.stderr, res.code), 'clang exited with code 3 while analyzing filter_channel');
    } finally {
      exit.dispose();
    }
  });
});

describe('compare strategies on a TU and on the project', () => {
  let dir: string;
  let r: ClangRunner;
  // With the default -analyzer-max-loop 4 the loop drops the path before the division by zero.
  const loop = [
    'int eight(void) {',
    '  int sum = 0;',
    '  for (int i = 0; i < 8; ++i)',
    '    sum += i;',
    '  return 100 / (sum - 28);',
    '}',
    'int quiet(int x) { return x + 1; }',
    '',
  ].join('\n');
  const plain = 'int divide(int x) { return x / 0; }\n';
  const at = (f: string) => path.join(dir, f);
  let runs: string[];
  const runTu = async (file: string, value: string | undefined) => {
    runs.push(`${path.basename(file)}:${value ?? 'base'}`);
    const fo = value === undefined ? NO_OPTIONS : { ...NO_OPTIONS, analyzerConfig: { '-analyzer-max-loop': value } };
    const t0 = Date.now();
    const res = await r.analyzeTu(file, fo, ['debug.Stats']);
    const reports = tuReports(res.stderr, res.plist);
    return tuResultOf({ file, run: res, reports, checkers: ['core'], key: value ?? 'base', timeMs: Date.now() - t0 });
  };
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-cmp-test-'));
    fs.writeFileSync(at('loop.c'), loop);
    fs.writeFileSync(at('plain.c'), plain);
    fs.writeFileSync(
      at('compile_commands.json'),
      JSON.stringify(['loop.c', 'plain.c'].map((f) => ({ directory: dir, file: f, arguments: ['cc', '-c', f] }))),
    );
    r = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: at('compile_commands.json'), workspaceRoots: [dir], timeoutMs: 60_000 });
  });
  after(() => {
    r.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lines up a whole TU per value against its baseline', async () => {
    runs = [];
    const res = await compareScope({
      scope: 'tu',
      option: '-analyzer-max-loop',
      values: ['4', '9', ' 9 '],
      files: [at('loop.c')],
      root: dir,
      effective: () => '4',
      savedBaseline: () => undefined,
      runTu,
      jobs: 2,
    });
    // 4 is what the file runs with: the baseline, not a run of its own.
    assert.deepEqual(runs.sort(), ['loop.c:9', 'loop.c:base']);
    assert.equal(res.file, 'loop.c');
    assert.deepEqual(res.rows.map((x) => [x.value, x.baseline]), [['4', true], ['9', false]]);
    const [base, nine] = res.rows;
    assert.equal(base.reports, 0);
    assert.equal(base.functions, 2);
    assert.equal(base.budgetHit, 1, 'the loop is cut short');
    assert.equal(nine.reports, 1);
    assert.equal(nine.addedCount, 1);
    assert.equal(nine.added[0].checker, 'core.DivideZero');
    assert.equal(nine.added[0].file, 'loop.c');
    assert.equal(nine.added[0].line, 5);
    assert.equal(nine.added[0].function, 'eight');
    assert.deepEqual(nine.noLongerCut, ['loop.c: eight (block visit limit)']);
    assert.equal(nine.budgetHit, 0);
    assert.ok(base.totalBlocks! > 0 && nine.unreachableBlocks! <= base.unreachableBlocks!, `${base.unreachableBlocks} → ${nine.unreachableBlocks}`);
    assert.equal(res.runs, 2);
    assert.match(describeRow(nine), /^9: 1 report\(s\) \(\+1 −0\), 0 cut short \(\+0 −1\)/);
  });

  it('compares the project, reuses saved baselines, and lists the TUs that differ', async () => {
    runs = [];
    const files = [at('loop.c'), at('plain.c')];
    const saved = new Map<string, TuResult>();
    const first = await compareScope({
      scope: 'project',
      option: '-analyzer-max-loop',
      values: ['9'],
      files,
      root: dir,
      effective: () => '4',
      savedBaseline: () => undefined,
      onBaseline: (f, x) => saved.set(f, x),
      runTu,
      jobs: 4,
    });
    assert.equal(first.runs, 4);
    assert.equal(saved.size, 2, 'the baselines that ran are handed back to be saved');
    assert.deepEqual(first.files.sort(), ['loop.c', 'plain.c']);
    assert.equal(first.rows[0].reports, 1, 'the division in plain.c');
    assert.equal(first.rows[1].reports, 2);
    // Only loop.c changes; plain.c reports the same either way.
    assert.deepEqual(first.diffs.map((d) => [d.tu, d.baseline.reports, d.values[0].reports, d.values[0].added]), [['loop.c', 0, 1, 1]]);

    // The plan before a run: saved baselines cost nothing, a value a file already has neither.
    const plan = planCompare({ option: '-analyzer-max-loop', values: ['9', '4'], files, effective: () => '4', savedBaseline: (f) => saved.get(f), jobs: 2 });
    assert.deepEqual([plan.baselineRuns, plan.valueRuns, plan.runs], [0, 2, 2]);
    assert.ok(plan.estimateMs !== undefined);

    runs = [];
    const second = await compareScope({
      scope: 'project',
      option: '-analyzer-max-loop',
      values: ['9'],
      files,
      root: dir,
      effective: (f) => (f.endsWith('plain.c') ? '9' : '4'),
      savedBaseline: (f) => saved.get(f),
      runTu,
      jobs: 4,
    });
    // plain.c runs with 9 already: its baseline is its row for 9.
    assert.deepEqual(runs, ['loop.c:9']);
    assert.equal(second.baselineSaved, 2);
    assert.equal(second.rows[0].value, 'saved', 'the files run with different values');
    assert.equal(second.rows[1].reused, 1);
    assert.equal(second.rows[1].addedCount, 1);
  });

  it('counts a TU without functions as none analyzed, not unknown', async () => {
    fs.writeFileSync(at('decl.c'), 'int only_declared(int);\n');
    const x = await runTu(at('decl.c'), undefined);
    assert.equal(x.error, undefined);
    assert.deepEqual([x.functions, x.budgetHit, x.blocks], [0, [], { total: 0, unreachable: 0 }]);
  });

  it('says which limit cuts a function short, and when that changes', async () => {
    const tu = (cutBy: Record<string, 'loop' | 'nodes' | 'both'>): TuResult => ({
      analyzedAt: 0, mtimeMs: 0, key: '', checkers: [], timeMs: 1, code: 0, reports: [], cwd: dir,
      functions: 3, budgetHit: Object.keys(cutBy), cutBy, blocks: { total: 30, unreachable: 3 },
    });
    const runs: Record<string, TuResult> = { base: tu({ a: 'loop', b: 'loop' }), '8': tu({ a: 'nodes', b: 'loop', c: 'nodes' }) };
    const res = await compareScope({
      scope: 'tu', option: '-analyzer-max-loop', values: ['8'], files: [at('loop.c')], root: dir,
      effective: () => '4', savedBaseline: () => undefined, runTu: async (_f, v) => runs[v ?? 'base'], jobs: 1,
    });
    const eight = res.rows[1];
    assert.deepEqual(eight.newlyCut, ['loop.c: c (node budget)']);
    assert.deepEqual(eight.cutChanged, ['loop.c: a: block visit limit → node budget']);
    assert.equal(res.diffs.length, 1);
  });

  it('keeps what cut each function short in a TU run', async () => {
    const x = await runTu(at('loop.c'), undefined);
    assert.deepEqual(x.cutBy, { eight: 'loop' });
  });

  it('lines up only the TUs done with every value when stopped', async () => {
    const abort = new AbortController();
    runs = [];
    const res = await compareScope({
      scope: 'project',
      option: '-analyzer-max-loop',
      values: ['9'],
      files: [at('loop.c'), at('plain.c')],
      root: dir,
      effective: () => '4',
      savedBaseline: () => undefined,
      runTu: async (f, v) => {
        const x = await runTu(f, v);
        abort.abort();
        return x;
      },
      jobs: 1,
      signal: abort.signal,
    });
    assert.equal(res.stopped, true);
    assert.deepEqual(res.files, []);
    assert.equal(res.planned, 2);
  });

  it('keeps the last comparisons', async () => {
    const res = await compareScope({ scope: 'tu', option: 'x', values: [], files: [], root: dir, effective: () => undefined, savedBaseline: () => undefined, runTu, jobs: 1 });
    for (let i = 0; i < MAX_KEPT + 2; i++) {
      keepComparison(dir, { ...res, option: `o${i}` });
    }
    const kept = loadComparisons(dir).comparisons;
    assert.equal(kept.length, MAX_KEPT);
    assert.equal(kept[0].option, `o${MAX_KEPT + 1}`, 'newest first');
  });

  it('diffs reports as multisets, so the counts add up', () => {
    const rep = (line: number, column = 1) => ({ checker: 'c', file: 'a.c', line, column, message: 'm', severity: 'warning' as const, path: [] });
    const d = reportDiff([rep(1), rep(1), rep(2)], [rep(1), rep(1), rep(1), rep(3), rep(2, 5)]);
    assert.deepEqual(d.added.map((x) => `${x.line}:${x.column}`), ['1:1', '3:1', '2:5']);
    assert.deepEqual(d.removed.map((x) => `${x.line}:${x.column}`), ['2:1']);
  });

  it('samples TUs evenly and cleans values', () => {
    const files = Array.from({ length: 10 }, (_, i) => `d${i}/f.c`);
    assert.deepEqual(sampleFiles(files, 3), ['d1/f.c', 'd5/f.c', 'd8/f.c']);
    assert.equal(sampleFiles(files, 20).length, 10);
    assert.deepEqual(sampleFiles(files, 0), []);
    assert.deepEqual(cleanValues([' a', 'a', '', 'b ']), ['a', 'b']);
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
