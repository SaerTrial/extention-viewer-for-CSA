// End-to-end checks of the non-VS Code parts: run the real clang, parse every
// dump, generate dot and lay it out with the same Graphviz wasm the webview uses.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import * as zlib from 'node:zlib';
import { execSync, spawnSync } from 'node:child_process';
import {
  ClangRunner,
  compileEntryCommand,
  compileFlagsFor,
  crossTarget,
  differentTarget,
  egraphRunOptions,
  filterCompileFlags,
  rejectedFlags,
  splitCommand,
  type CompileEntry,
} from '../src/clangRunner';
import { compileDbHeadline, mapCompileDb, mapPath, parseCompileDb, suggestPathMap, summarizeCompileDb } from '../src/compileDb';
import { installStamp, newerInstall, parseInstallDir, staleInstall } from '../src/install';
import { expandResponseFiles, matchesSrc, parseGccIncludeDirs, skipReason } from '../src/transform';
import { FlagRules, applyFlagRules, compileRuleSet, loadFlagRules, toolchainOf } from '../src/flagRules';
import { compareOptionValues } from '../src/compare';
import { CTU_STAMP, astLoadError, buildCtuIndex, ctuStaleness, isStaleAstMessage, parseCtuIndex, readCtuIndex, readCtuStamp, sampleCtuAst, sourcesNotInIndex, usrName, writeCtuStamp, type CtuIndex } from '../src/ctu';
import { checkerReplacements, ctuRunAlerts, leftOutAlert, staleCtuText, unknownCheckerText } from '../src/staleHints';
import { STALE_CTU, runFailure, slowSettings } from '../src/runFailure';
import { durationText, projectProgressText } from '../src/tuReports';
import { calleeText, compileMismatch, explainCalls, hasBodyElsewhere, isCxxUnit, nameParts, plainName, resolveCallee, type CallReason } from '../src/callGaps';
import { parseRulesYaml, ruleProblem, rulesToYaml, splitQualified, taintConfigOption, writeRulesFile, type TaintRule } from '../src/taintConfig';
import { constructorOf, ctuLoadedSources, egraphCalls, frameName, isCtuSource, type EGraphCalls } from '../src/egraphCalls';
import { LOOP_TAG, blockCoverage, droppedReports, explainSink, pathEnds, reportOwners, reportWarnings, systemHeaderTest, tagChecker } from '../src/pathEnds';
import { checkToolchain, llvmMajor, toolchainSummary, type ToolchainReport } from '../src/toolchain';
import { clangCandidates, clangIn, extdefFor, findClang, toolchainScore, type FindEnv } from '../src/findClang';
import { callGraphScope, callGraphToDot, cfgToDot, EG_FILL, egraphToDot, frameLabel, pairsToDot, wrappedList } from '../src/dot';
import {
  FEATURED_GROUPS,
  analyzerConfigFlags,
  isKnownChecker,
  loadsPlugin,
  replaceCheckers,
  splitCheckers,
  describeOptionSet,
  enumValues,
  effectiveOptions,
  fitSetup,
  flagOption,
  liftFlagOptions,
  loadOptions,
  lowerFlagOptions,
  makeSetup,
  mergeOptionSets,
  numericDefault,
  optionText,
  optionsPath,
  parseAnalyzerConfigHelp,
  parseSetup,
  saveOptions,
  checkerPlanText,
  checkersOf,
  projectCheckerPlan,
} from '../src/options';
import {
  DIAGNOSTIC_LINE,
  analysisTimeMs,
  analyzedFunctionFiles,
  checkerActivity,
  compileErrors,
  countExplodedGraph,
  countExplodedGraphFile,
  ctuImportErrors,
  ctuImportFailures,
  egraphDumpProblem,
  groupReports,
  parseAnalyzedFunctions,
  parseCallGraphDump,
  parseCfgDump,
  parseCheckerHelp,
  parseClangDiagnostics,
  parseConfigDump,
  parseExplodedGraphDot,
  parseLivenessDump,
  parsePairsDump,
  parsePrintStateDumps,
  parseStats,
  parseTrace,
  progressLines,
  splitCallGraphNames,
  unlocatedErrors,
  type BugReport,
} from '../src/parsers';
import { cfgHasLoop, diffRuns, summarizeRun, type RunSummary } from '../src/runDiff';
import { baseRegion, callArguments, carried, isTaintReport, symbolRegion, taintFlows, taintReporterOff, taintedSymbols, type TaintModel, type TaintStep } from '../src/taint';
import { deriveLiveness, parseDecl, parseParams } from '../src/liveness';
import { controlMap, deriveDataDeps, type DataDeps } from '../src/dataDeps';
import { bugPath, bugPathOrder, crosscheckModel, crosscheckWalk, stateRanges } from '../src/z3walk';
import { checkWithZ3, Z3_EQCLASS, Z3_LIFTED, Z3_RLIMIT, Z3_TIMEOUT, type Z3CheckInput } from '../src/z3verdict';
import { negateFormula, solverDiff, solverOf, stateConstraints, withSolver, type Solver, type SolverCut } from '../src/solverDiff';
import { ACTIVE_GROUP, PANEL_GROUP_KEY, panelGroup, rememberPanelGroup } from '../src/panelPlace';
import { compareSolverRuns, compareSolvers, NO_Z3_TEXT, type CompareSolversInput } from '../src/solverCompare';
import { cfgBlockFingerprint, egraphNodeFingerprint, loadNotes, newNote, notesPath, resolveNote, saveNotes, type NoteContext } from '../src/notes';

const CLANG = process.env.CSA_CLANG || 'clang';
const EXTDEF = process.env.CSA_EXTDEF || 'clang-extdef-mapping';
const root = path.resolve(__dirname, '..', '..');
const fixtures = path.join(root, 'test', 'fixtures', 'src');
let work: string;
let runner: ClangRunner;
let layout: (dot: string) => string;

function text(r: { stdout: string; stderr: string }) {
  return r.stdout + '\n' + r.stderr;
}

/** The exploded graph of a run, or skip the test when this clang can't dump one. */
function egraphOrSkip(t: TestContext, r: { dotPath: string; stderr: string }): string | undefined {
  if (fs.existsSync(r.dotPath)) {
    return fs.readFileSync(r.dotPath, 'utf8');
  }
  const why = egraphDumpProblem(r.stderr);
  assert.ok(why, `no exploded graph written:\n${r.stderr.slice(0, 2000)}`);
  t.skip(why);
  return undefined;
}

before(async () => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-test-'));
  const cc = path.join(work, 'compile_commands.json');
  execFileSync('node', [path.join(root, 'test', 'fixtures', 'make-compile-commands.js'), cc]);
  runner = new ClangRunner({
    clangPath: CLANG,
    extraArgs: [],
    pathCheckers: ['core', 'debug.ExprInspection'],
    compileCommands: cc,
    workspaceRoots: [work],
    timeoutMs: 60_000,
  });
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const dynImport = new Function('s', 'return import(s)') as (s: string) => Promise<any>;
  const { Graphviz } = await dynImport(path.join(root, 'node_modules/@hpcc-js/wasm-graphviz/dist/index.js'));
  const gv = await Graphviz.load();
  layout = (dot) => gv.dot(dot);
});

after(() => {
  runner.dispose();
  fs.rmSync(work, { recursive: true, force: true });
});

describe('compile_commands handling', () => {
  it('splits and filters a command', () => {
    const argv = splitCommand('cc -DA="x y" -I inc -c foo.c -o foo.o -MD -MF foo.d');
    assert.deepEqual(filterCompileFlags(argv, 'foo.c', '/p'), ['-DA=x y', '-I', 'inc']);
  });
  it('finds the entry for a fixture', () => {
    const r = compileFlagsFor(runner.config, path.join(fixtures, 'sample.c'));
    assert.equal(r.fromCompileDb, true);
    assert.ok(r.flags.includes('-DCSA_FIXTURE=1'));
  });
});

describe('C function views', () => {
  const file = () => path.join(fixtures, 'sample.c');

  it('lists analyzable functions', async () => {
    const fns = parseAnalyzedFunctions(text(await runner.listFunctions(file())));
    assert.deepEqual(fns.sort(), ['compute', 'deref', 'helper']);
  });

  it('takes a click anywhere inside a block', async () => {
    // Graphviz fills only the coloured rows of a block. An unfilled SVG shape takes a
    // click on its outline and nothing inside it, so the stylesheet has to say otherwise.
    const cfg = parseCfgDump(text(await runner.runDebugChecker(file(), 'debug.DumpCFG', 'compute')));
    const dom = parsePairsDump(text(await runner.runDebugChecker(file(), 'debug.DumpDominators', 'compute')));
    for (const svg of [layout(cfgToDot(cfg[0])), layout(pairsToDot(dom[0], cfg[0]))]) {
      const nodes = svg.split(/<g id="[^"]*" class="node">/).slice(1).map((n) => n.split('</g>')[0]);
      assert.ok(nodes.length > 2 && nodes.some((n) => /<(polygon|ellipse|path) fill="none"/.test(n)), 'the layout has no unfilled node shapes any more');
    }
    const css = fs.readFileSync(path.join(root, 'media', 'main.css'), 'utf8');
    const rule = /\.graph-wrap g\.node polygon, \.graph-wrap g\.node path, \.graph-wrap g\.node ellipse \{ pointer-events: all; \}/;
    assert.match(css, rule);
  });

  it('CFG + liveness + dominators for one function', async () => {
    const cfg = parseCfgDump(text(await runner.runDebugChecker(file(), 'debug.DumpCFG', 'compute')));
    assert.equal(cfg.length, 1);
    assert.match(cfg[0].signature, /compute/);
    const entry = cfg[0].blocks.find((b) => b.isEntry)!;
    assert.ok(entry && entry.succs.length === 1);
    assert.ok(cfg[0].blocks.some((b) => b.terminator?.startsWith('if')));
    assert.ok(cfg[0].blocks.some((b) => b.terminator?.startsWith('for')));

    const lv = parseLivenessDump(text(await runner.runDebugChecker(file(), 'debug.DumpLiveVars', 'compute')));
    assert.equal(lv.length, 1);
    assert.ok(lv[0].some((e) => e.items.some((i) => i.name === 'b')));

    const dom = parsePairsDump(text(await runner.runDebugChecker(file(), 'debug.DumpDominators', 'compute')));
    assert.equal(dom.length, 1);
    assert.equal(dom[0].pairs.length, cfg[0].blocks.length);

    for (const dot of [cfgToDot(cfg[0]), cfgToDot(cfg[0], { liveVars: lv[0] }), pairsToDot(dom[0], cfg[0])]) {
      assert.match(layout(dot), /<svg/);
    }
    assert.match(layout(cfgToDot(cfg[0])), /id="cfg(-|&#45;)B\d+"/);
  });

  it('exploded graph with program states and ExprInspection output', async (t) => {
    const r = await runner.runExplodedGraph(file(), 'compute', false);
    const diags = parseClangDiagnostics(r.stderr);
    assert.ok(diags.some((d) => d.checker === 'debug.ExprInspection' && /TRUE|FALSE/.test(d.message)));
    const dot = egraphOrSkip(t, r);
    if (!dot) return;
    const g = parseExplodedGraphDot(dot);
    assert.ok(g.nodes.length > 10);
    assert.ok(g.edges.length >= g.nodes.length - 1);
    assert.equal(g.nodes.filter((n) => n.raw).length, 0, 'every node label parses as JSON');
    assert.ok(g.nodes.some((n) => n.state && (n.state as any).store));
    assert.match(layout(egraphToDot(g)), /id="eg(-|&#45;)Node0x/);
  });

  it('call graph of the TU', async () => {
    const cg = parseCallGraphDump(text(await runner.runDebugChecker(file(), 'debug.DumpCallGraph')));
    assert.ok(cg.edges.some((e) => e.caller === 'compute' && e.callee === 'helper'));
    const fns = ['compute', 'helper', 'deref'];
    const svg = layout(callGraphToDot(cg.nodes, cg.edges, 'compute', fns));
    assert.match(svg, /id="cg(-|&#45;)compute"/);
    // One drawing whichever function is open: the webview marks the open one and keeps the graph's place.
    assert.equal(callGraphToDot(cg.nodes, cg.edges, 'helper', fns), callGraphToDot(cg.nodes, cg.edges, 'compute', fns));
  });
});

describe('C++', () => {
  it('uses qualified analyzer names and drills into overloads', async () => {
    const file = path.join(fixtures, 'shapes.cpp');
    const fns = parseAnalyzedFunctions(text(await runner.listFunctions(file)));
    assert.ok(fns.includes('geo::area(int)'));
    assert.ok(fns.includes('geo::Rect::size()'));
    const cfg = parseCfgDump(text(await runner.runDebugChecker(file, 'debug.DumpCFG', 'geo::Rect::size()')));
    assert.equal(cfg.length, 1);
    const cg = parseCallGraphDump(text(await runner.runDebugChecker(file, 'debug.DumpCallGraph')));
    assert.ok(cg.edges.some((e) => e.caller === 'main' && e.callee === 'geo::Rect::size'));
  });
});

describe('C++ headers and libraries', () => {
  const cxx = () => path.join(fixtures, 'cxx.cpp');

  it('lists the functions defined in a header, with the header', async () => {
    const out = text(await runner.listFunctions(cxx()));
    const files = analyzedFunctionFiles(out);
    assert.match(files['geo::Square::per_side(int)'] ?? '', /cxx\.h$/);
    assert.match(files['virtual_known()'] ?? '', /cxx\.cpp$/);
    assert.ok(parseAnalyzedFunctions(out).includes('geo::Square::per_side(int)'));
    assert.deepEqual(
      // path mode alone: a lambda or an implicit member, which no dump has a CFG for
      analyzedFunctionFiles('ANALYZE (Syntax): include/cxx.h geo::Shape::sides() : 0.0 ms\nANALYZE (Path,  Inline_Regular): cxx.cpp f(int)::(anonymous class)::operator()() : 0.2 ms\nnoise\n'),
      { 'geo::Shape::sides()': 'include/cxx.h' },
    );
  });

  it('lists the functions without analyzing them', async () => {
    // The list is asked for with every view: it must not wait for the analysis of the whole file.
    const leak = path.join(fixtures, 'leak.c');
    const lean = await runner.listFunctions(leak);
    const full = await runner.analyzeFile(leak);
    assert.ok(lean.args.includes('--analyzer-no-default-checks') && !lean.args.some((a) => a.startsWith('-analyzer-checker=')), lean.args.join(' '));
    assert.match(text(full), /warning: .*leak/i);
    assert.doesNotMatch(text(lean), /warning:/);
    for (const f of [leak, path.join(fixtures, 'sample.c'), cxx(), path.join(fixtures, 'shapes.cpp')]) {
      const quick = text(await runner.listFunctions(f));
      const analyzed = text(await runner.analyzeFile(f));
      assert.ok(parseAnalyzedFunctions(quick).length > 0, path.basename(f));
      assert.deepEqual(parseAnalyzedFunctions(quick), parseAnalyzedFunctions(analyzed), path.basename(f));
      assert.deepEqual(analyzedFunctionFiles(quick), analyzedFunctionFiles(analyzed), path.basename(f));
    }
    // Every listed function has a CFG to show: a lambda's call operator is not listed.
    const names = parseAnalyzedFunctions(text(await runner.listFunctions(cxx())));
    assert.ok(names.includes('lambda_capture(int)') && !names.some((n) => /operator\(\)/.test(n)), names.join(', '));
    // Without a checker, clang 18 prints the path-mode entries on one line, without their time.
    const rule = '===' + '-'.repeat(73) + '===';
    const out =
      'ANALYZE (Syntax): inc/r.h app::Reg::add(int) : 0.0 ms\n' +
      'ANALYZE (Syntax): a.cpp main(int, char **) : 0.0 ms\n' +
      'ANALYZE (Path,  Inline_Regular): a.cpp main(int, char **)ANALYZE (Path,  Inline_Regular): inc/r.h app::Reg::Reg()' +
      `ANALYZE (Path,  Inline_Regular): a.cpp main(int, char **)::(anonymous class)::operator()(int, int)${rule}\n` +
      '                                Analyzer timers\n';
    assert.deepEqual(parseAnalyzedFunctions(out), ['app::Reg::add(int)', 'main(int, char **)']);
    assert.deepEqual(analyzedFunctionFiles(out), { 'app::Reg::add(int)': 'inc/r.h', 'main(int, char **)': 'a.cpp' });
    // Older clangs print no time, and ipa=none prints no mode.
    assert.deepEqual(parseAnalyzedFunctions('ANALYZE (Syntax): a.c f\nANALYZE (Path,  Inline_Regular): a.c f\n'), ['f']);
    assert.deepEqual(parseAnalyzedFunctions('ANALYZE: sample.c helper : 0.0 ms\n : 0.2 ms\nANALYZE: sample.c compute : 0.1 ms\n'), ['helper', 'compute']);
    const noIpa = await runner.listFunctions(path.join(fixtures, 'sample.c'), { checkers: undefined, analyzerConfig: { ipa: 'none' }, cc1Args: [], extraArgs: [] });
    assert.deepEqual(parseAnalyzedFunctions(text(noIpa)).sort(), ['compute', 'deref', 'helper']);
  });

  it('draws the exploded graph of a function defined in a header', async (t) => {
    // Without -analyzer-opt-analyze-headers clang runs only syntax checks on it and writes no graph.
    const r = await runner.runExplodedGraph(cxx(), 'geo::Square::per_side(int)', false);
    assert.ok(r.args.includes('-analyzer-opt-analyze-headers'));
    const dot = egraphOrSkip(t, r);
    if (!dot) return;
    const g = parseExplodedGraphDot(dot);
    assert.ok(g.nodes.length > 5, `${g.nodes.length} nodes`);
    assert.ok(g.nodes.some((n) => n.points.some((p) => /total \/ side|total \/ this->side/.test(String(p.pretty ?? '')))));
    // A function of the file itself gets the same graph as without the flag: only that function runs.
    const own = await runner.runExplodedGraph(cxx(), 'virtual_known()', false);
    assert.equal(parseAnalyzedFunctions(text(own)).filter((f) => f !== 'virtual_known()').length, 0);
  });

  it('keeps library internals out of the call graph unless asked', () => {
    const edges = [
      { caller: '< root >', callee: 'use' },
      { caller: '< root >', callee: 'std::vector<int>::size' },
      { caller: '< root >', callee: 'std::_Vector_base<int>::_M_allocate' },
      { caller: '< root >', callee: 'std::__throw_bad_alloc' },
      { caller: 'use', callee: 'std::vector<int>::size' },
      { caller: 'use', callee: 'helper' },
      { caller: 'std::vector<int>::size', callee: 'std::_Vector_base<int>::_M_allocate' },
      { caller: 'std::_Vector_base<int>::_M_allocate', callee: 'std::__throw_bad_alloc' },
    ];
    const nodes = [...new Set(edges.flatMap((e) => [e.caller, e.callee]))];
    const scope = callGraphScope(nodes, edges, ['use(int)']);
    assert.deepEqual([...scope].sort(), ['< root >', 'helper', 'std::vector<int>::size', 'use']);
    const dot = callGraphToDot(nodes, edges, undefined, ['use(int)'], scope);
    assert.match(dot, /"use" -> "std::vector<int>::size"/);
    assert.match(dot, /"< root >" -> "use"/);
    assert.doesNotMatch(dot, /_M_allocate|__throw_bad_alloc|"< root >" -> "std::/);
    assert.match(callGraphToDot(nodes, edges, undefined, ['use(int)']), /_M_allocate/, 'everything without a scope');
    // The function on screen keeps its callees, whatever it is.
    const focused = callGraphScope(nodes, edges, ['use(int)'], 'std::vector<int>::size');
    assert.ok(focused.has('std::_Vector_base<int>::_M_allocate') && !focused.has('std::__throw_bad_alloc'));
    assert.match(layout(dot), /id="cg(-|&#45;)use"/);
  });
});

describe('analyzer options', () => {
  it('parses -analyzer-config-help', async () => {
    const opts = parseAnalyzerConfigHelp(await runner.configHelp());
    const ipa = opts.find((o) => o.name === 'ipa');
    assert.equal(ipa?.type, 'string');
    assert.ok(opts.find((o) => o.name === 'max-inlinable-size'));
    assert.equal(opts.find((o) => o.name === 'experimental-enable-naive-ctu-analysis')?.defaultValue, 'false');
  });

  it('reads the values an option takes, for dropdowns', async () => {
    const opts = parseAnalyzerConfigHelp(await runner.configHelp());
    const by = (n: string) => opts.find((o) => o.name === n);
    assert.deepEqual(by('ipa')?.values, ['none', 'basic-inlining', 'inlining', 'dynamic', 'dynamic-bifurcate']);
    assert.ok(by('exploration_strategy')?.values?.includes('dfs'));
    assert.deepEqual(by('ctu-phase1-inlining')?.values, ['none', 'small', 'all']);
    assert.deepEqual(by('mode')?.values, ['deep', 'shallow']);
    // clang 18 prints mode's type twice: "(string) (string) Controls ..."
    assert.match(by('mode')?.description ?? '', /^Controls/);
    assert.equal(by('prune-paths')?.type, 'bool');
    assert.equal(by('support-symbolic-integer-casts')?.type, 'bool');
    assert.equal(by('max-nodes')?.type, 'unsigned');
    assert.equal(numericDefault(by('max-nodes')!), 225000); // "75000 in shallow mode, 225000 in deep mode"
    assert.equal(by('ctu-import-threshold')?.defaultValue, '24'); // clang prints "24u"
    assert.ok(opts.every((o) => !o.checker));
    assert.deepEqual(enumValues('Value: "a", "b".'), ['a', 'b']);
    assert.deepEqual(enumValues('Values:\n "KnownsOnly", "All". (default: All)'), ['KnownsOnly', 'All']);
    assert.equal(enumValues('A path, e.g. "foo".'), undefined);
    // clang 19's cplusplus.Move:WarnOn
    assert.deepEqual(
      enumValues('With setting "KnownsOnly" warn only on objects with known move semantics. With setting "KnownsAndLocals" warn also on local variables. With setting "All" warn on any moved-from object.'),
      ['KnownsOnly', 'KnownsAndLocals', 'All'],
    );
    assert.equal(enumValues('With setting "x" it does y.'), undefined);
  });

  it('reads checker options with their types', async () => {
    const lists = await runner.checkerOptionHelp();
    const opts = lists.flatMap((t) => parseAnalyzerConfigHelp(t));
    assert.ok(opts.length >= 20, `found ${opts.length} checker options`);
    const by = (n: string) => opts.find((o) => o.name === n);
    assert.equal(by('unix.DynamicMemoryModeling:Optimistic')?.type, 'bool');
    assert.equal(by('unix.DynamicMemoryModeling:Optimistic')?.checker, 'unix.DynamicMemoryModeling');
    // alpha options start with "(Enable only for development!)" before the type
    assert.equal(by('alpha.clone.CloneChecker:MinimumCloneComplexity')?.type, 'int');
    assert.equal(by('alpha.clone.CloneChecker:MinimumCloneComplexity')?.developmentOnly, true);
    assert.deepEqual(by('cplusplus.Move:WarnOn')?.values, ['KnownsOnly', 'KnownsAndLocals', 'All']);
    assert.ok(opts.every((o) => o.checker && o.name.startsWith(o.checker + ':')));
  });

  it('merges per-file options over defaults and passes them to clang', async (t) => {
    const file = path.join(fixtures, 'sample.c');
    const eff = effectiveOptions(
      {
        defaults: { analyzerConfig: { ipa: 'inlining', 'max-nodes': '1000' } },
        files: { 'src/sample.c': { analyzerConfig: { ipa: 'none' } } },
      },
      path.join(root, 'test', 'fixtures'),
      file,
    );
    assert.deepEqual(eff.analyzerConfig, { ipa: 'none', 'max-nodes': '1000' });
    // ipa=none: helper() is not inlined, so the egraph never enters it.
    const r = await runner.runExplodedGraph(file, 'compute', false, eff);
    assert.ok(r.args.join(' ').includes('ipa=none'));
    const dot = egraphOrSkip(t, r);
    if (!dot) return;
    const g = parseExplodedGraphDot(dot);
    assert.ok(!g.nodes.some((n) => n.points.some((p) => p.kind === 'CallEnter')));
  });

  it('exports an option setup and reads one back', () => {
    // Empty values go, and ctu-dir stays behind: it names a directory of this project.
    const { setup, leftOut } = makeSetup(
      { analyzerConfig: { ipa: 'dynamic', 'max-nodes': ' ', 'ctu-dir': '/p/.csa-ctu' }, extraArgs: ['-DX'], cc1Args: [], checkers: [] },
      'clang version 19.1.7',
    );
    assert.deepEqual(setup, { csaInspectorSetup: 1, clang: 'clang version 19.1.7', options: { analyzerConfig: { ipa: 'dynamic' }, extraArgs: ['-DX'] } });
    assert.deepEqual(leftOut, ['ctu-dir']);
    assert.equal(describeOptionSet(setup.options), '1 option, 1 flag');
    assert.equal(describeOptionSet({ analyzerConfig: { a: '1', b: '2' }, checkers: ['core'], cc1Args: ['-x', '8'] }), '2 options, 2 flags, 1 checker');
    assert.deepEqual(parseSetup(JSON.stringify(setup)), { options: setup.options, clang: 'clang version 19.1.7' });

    // A project's .vscode/csa-inspector.json gives its defaults; values written as numbers or booleans are taken.
    assert.deepEqual(
      parseSetup(JSON.stringify({ compileCommands: 'x.json', defaults: { analyzerConfig: { 'max-nodes': 500, 'prune-paths': false } }, files: { 'a.c': { extraArgs: ['-DA'] } } })),
      { options: { analyzerConfig: { 'max-nodes': '500', 'prune-paths': 'false' } } },
    );
    // So does a bare option set.
    assert.deepEqual(parseSetup('{"checkers":["core"," unix.Malloc "]}'), { options: { checkers: ['core', 'unix.Malloc'] } });

    for (const [bad, why] of [
      ['{', /not JSON/],
      ['[]', /not a JSON object/],
      ['{"files":{"a.c":{}}}', /no project defaults/],
      ['{"options":[]}', /"options" is not an object/],
      ['{"options":{"analyzerConfig":{"ipa":["dynamic"]}}}', /value of "ipa"/],
      ['{"options":{"checkers":"core"}}', /"checkers" is not a list of strings/],
      ['{"options":{"analyzerConfig":{"ipa":""}}}', /sets no options/],
      ['{"name":"something else"}', /sets no options/],
    ] as const) {
      const r = parseSetup(bad);
      assert.ok('error' in r && why.test(r.error), `${bad}: ${JSON.stringify(r)}`);
    }
  });

  it('lists two cc1 flags as options and keeps them in cc1Args on disk', async () => {
    // clang has no -analyzer-config option for them.
    const names = parseAnalyzerConfigHelp(await runner.configHelp()).map((o) => o.name);
    assert.ok(!names.some((n) => /max-loop|max-stack-depth/.test(n)), 'clang lists one now: use that');
    assert.deepEqual([flagOption('-analyzer-max-loop')?.defaultValue, flagOption('-analyzer-inline-max-stack-depth')?.defaultValue], ['4', '5']);
    assert.equal(flagOption('max-nodes'), undefined);
    const featured = FEATURED_GROUPS.flatMap((g) => g.names);
    assert.ok(featured.includes('-analyzer-max-loop') && featured.includes('-analyzer-inline-max-stack-depth'));
    assert.deepEqual([optionText('max-nodes', '10'), optionText('-analyzer-max-loop', '8')], ['max-nodes=10', '-analyzer-max-loop 8']);

    // From a file: out of cc1Args, in either spelling; the last use wins, as in clang.
    assert.deepEqual(liftFlagOptions({ analyzerConfig: { ipa: 'none' }, cc1Args: ['-analyzer-purge=block', '-analyzer-max-loop', '8', '-analyzer-inline-max-stack-depth=3'] }), {
      analyzerConfig: { ipa: 'none', '-analyzer-max-loop': '8', '-analyzer-inline-max-stack-depth': '3' },
      cc1Args: ['-analyzer-purge=block'],
    });
    assert.deepEqual(liftFlagOptions({ cc1Args: ['-analyzer-max-loop', '8', '-analyzer-max-loop', '2'] }), { analyzerConfig: { '-analyzer-max-loop': '2' } });
    const plain = { analyzerConfig: { ipa: 'none' }, cc1Args: ['-analyzer-purge=block', '-analyzer-max-loop'] };
    assert.equal(liftFlagOptions(plain), plain, 'a flag with no value is left to clang');

    // Into a file: back at the end of cc1Args, in place of one typed there.
    assert.deepEqual(lowerFlagOptions({ analyzerConfig: { ipa: 'none', '-analyzer-max-loop': '8' }, cc1Args: ['-analyzer-max-loop', '2', '-analyzer-purge=block'] }), {
      analyzerConfig: { ipa: 'none' },
      cc1Args: ['-analyzer-purge=block', '-analyzer-max-loop', '8'],
    });
    assert.deepEqual(lowerFlagOptions({ analyzerConfig: { '-analyzer-inline-max-stack-depth': '10' } }), { cc1Args: ['-analyzer-inline-max-stack-depth', '10'] });
    assert.deepEqual(lowerFlagOptions({ analyzerConfig: { '-analyzer-max-loop': ' ' }, checkers: ['core'] }), { checkers: ['core'] });
    assert.equal(lowerFlagOptions(plain), plain);

    // The options file: a flag set in the list reads like one written by hand.
    const dir = fs.mkdtempSync(path.join(work, 'flagopts-'));
    saveOptions(dir, {
      defaults: { analyzerConfig: { ipa: 'dynamic', '-analyzer-max-loop': '8' } },
      files: { 'a.c': { analyzerConfig: { '-analyzer-max-loop': '11' }, cc1Args: ['-analyzer-purge=block'] }, 'b.c': { checkers: ['core'] } },
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(optionsPath(dir), 'utf8')), {
      defaults: { analyzerConfig: { ipa: 'dynamic' }, cc1Args: ['-analyzer-max-loop', '8'] },
      files: { 'a.c': { cc1Args: ['-analyzer-purge=block', '-analyzer-max-loop', '11'] }, 'b.c': { checkers: ['core'] } },
    });
    const loaded = loadOptions(dir);
    assert.deepEqual(loaded.files?.['a.c'], { analyzerConfig: { '-analyzer-max-loop': '11' }, cc1Args: ['-analyzer-purge=block'] });
    // The file's value replaces the project's, and clang gets each flag once.
    const a = effectiveOptions(loaded, dir, path.join(dir, 'a.c'));
    assert.deepEqual([a.analyzerConfig, a.cc1Args], [{ ipa: 'dynamic', '-analyzer-max-loop': '11' }, ['-analyzer-purge=block']]);
    assert.deepEqual(effectiveOptions(loaded, dir, path.join(dir, 'b.c')).analyzerConfig, { ipa: 'dynamic', '-analyzer-max-loop': '8' });
    assert.deepEqual(analyzerConfigFlags(a.analyzerConfig), ['-analyzer-config', 'ipa=dynamic', '-analyzer-max-loop', '11']);

    // A setup file has it in cc1Args too, so an older version of the extension can import it.
    const { setup } = makeSetup({ analyzerConfig: { ipa: 'none', '-analyzer-max-loop': '8' } });
    assert.deepEqual(setup.options, { analyzerConfig: { ipa: 'none' }, cc1Args: ['-analyzer-max-loop', '8'] });
    const back = parseSetup(JSON.stringify(setup));
    assert.ok(!('error' in back));
    assert.deepEqual(back.options, { analyzerConfig: { ipa: 'none', '-analyzer-max-loop': '8' } });
    // It is not one of clang's lists, and still not an unknown option.
    const fit = fitSetup(back.options, undefined, { options: names });
    assert.deepEqual([fit.unknownOptions, fit.set.analyzerConfig], [[], { ipa: 'none', '-analyzer-max-loop': '8' }]);

    // clang takes the flag with its value as the next argument.
    const r = await runner.run(path.join(fixtures, 'loops.c'), ['-analyzer-checker=core,debug.ExprInspection'], {
      analyzeFunction: 'sum_to_eight',
      fileOptions: mergeOptionSets({ analyzerConfig: { '-analyzer-max-loop': '9' } }),
    });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.args.join(' '), /-Xclang -analyzer-max-loop -Xclang 9\b/);
    assert.match(r.stderr, /loops\.c:9:\d+: warning: TRUE/);
  });

  it('fits an imported setup to this clang and this project', async (t) => {
    const help = await runner.checkerHelp();
    const known = {
      options: [await runner.configHelp(), ...(await runner.checkerOptionHelp())].flatMap((x) => parseAnalyzerConfigHelp(x)).map((o) => o.name),
      checkers: [help.stable, help.alpha, help.developer].flatMap((x) => parseCheckerHelp(x)).map((c) => c.name),
    };
    const theirs = {
      analyzerConfig: { ipa: 'none', 'some-future-option': '7', 'ctu-dir': '/their/project/.csa-ctu', 'unix.DynamicMemoryModeling:Optimistic': 'true' },
      cc1Args: ['-analyzer-max-loop', '8'],
      checkers: ['core', 'unix.Malloc', 'future.NewChecker'],
    };
    const fit = fitSetup(theirs, { analyzerConfig: { 'ctu-dir': '.csa-ctu', 'prune-paths': 'false' } }, known);
    // What this clang doesn't list is left out (clang stops on an unknown option or checker),
    // their ctu-dir is not taken, ours is kept, and the rest replaces what was set.
    assert.deepEqual(fit.unknownOptions, ['some-future-option']);
    assert.deepEqual(fit.unknownCheckers, ['future.NewChecker']);
    assert.deepEqual(fit.kept, ['ctu-dir']);
    assert.deepEqual(fit.set, {
      analyzerConfig: { ipa: 'none', 'unix.DynamicMemoryModeling:Optimistic': 'true', 'ctu-dir': '.csa-ctu' },
      cc1Args: ['-analyzer-max-loop', '8'],
      checkers: ['core', 'unix.Malloc'],
    });
    // Into a project with no ctu-dir of its own: none.
    assert.deepEqual(fitSetup(theirs, undefined, known).set.analyzerConfig, { ipa: 'none', 'unix.DynamicMemoryModeling:Optimistic': 'true' });
    // When clang's lists can't be read, nothing is judged unknown.
    const blind = fitSetup(theirs, undefined, { options: [], checkers: [] });
    assert.deepEqual([blind.unknownOptions, blind.unknownCheckers], [[], []]);
    assert.equal(blind.set.analyzerConfig?.['some-future-option'], '7');
    // Every checker unknown: the list goes, and the run falls back to the setting.
    assert.equal(fitSetup({ checkers: ['future.NewChecker'], analyzerConfig: { ipa: 'none' } }, undefined, known).set.checkers, undefined);

    // clang takes the fitted setup as it is, and stops on the one that wasn't fitted.
    const file = path.join(fixtures, 'sample.c');
    const mine = fitSetup(theirs, undefined, known).set;
    const ok = await runner.runExplodedGraph(file, 'compute', false, mergeOptionSets(mine));
    assert.equal(ok.code, 0, ok.stderr);
    assert.ok(ok.args.join(' ').includes('ipa=none') && ok.args.join(' ').includes('unix.Malloc'));
    const dot = egraphOrSkip(t, ok);
    if (dot) {
      assert.ok(!parseExplodedGraphDot(dot).nodes.some((n) => n.points.some((p) => p.kind === 'CallEnter')), 'ipa=none from the setup: no call is entered');
    }
    const raw = await runner.runExplodedGraph(file, 'compute', false, mergeOptionSets({ analyzerConfig: { 'some-future-option': '7' } }));
    assert.notEqual(raw.code, 0);
    assert.match(raw.stderr, /some-future-option/);
  });
});

/** llvm::DOT::EscapeString, which clang applies to every exploded graph label. */
function dotEscape(label: string): string {
  let out = '';
  for (let i = 0; i < label.length; i++) {
    const c = label[i];
    const next = label[i + 1];
    if (c === '\n') {
      out += '\\n';
    } else if (c === '\t') {
      out += '  ';
    } else if (c === '\\' && next === 'l') {
      out += c; // "\l" is left alone
    } else if (c === '\\' && (next === '|' || next === '{' || next === '}')) {
      out += next; // the backslash is dropped and the next character kept as is
      i++;
    } else if ('\\{}<>|"'.includes(c)) {
      out += '\\' + c;
    } else {
      out += c;
    }
  }
  return out;
}

/** A dot node line the way the analyzer writes it: JSON lines joined by \l, indented with &nbsp;. */
function egraphNodeLine(id: string, json: string): string {
  const label = json.replace(/\n( *)/g, (_m, sp: string) => '\\l' + '&nbsp;'.repeat(sp.length)) + '\\l';
  return `\t${id} [shape=record,label="{${dotEscape(label)}}"];`;
}

describe('exploded graph labels', () => {
  it('decode escaped strings back to the JSON clang wrote', () => {
    const value = {
      state_id: 3,
      program_points: [
        {
          kind: 'Statement',
          stmt_kind: 'StringLiteral',
          pretty: '"%d \\"%s\\"\\n"',
          location: { line: 7, column: 8, file: 'C:\\lib\\x.c' },
          node_id: 4,
          is_sink: 0,
          has_report: 0,
          tag: null,
        },
      ],
      program_state: {
        store: null,
        environment: { items: [{ pretty: '"a\\\\l"', value: '&Element{"a\\\\l",0 S64b,char}' }] },
        checker_messages: [{ checker: 'x', messages: ['a{b|c}<d> \\l | &amp;'] }],
      },
    };
    const dot = `digraph "Exploded Graph" {\n${egraphNodeLine('Node0x1', JSON.stringify(value, null, 2))}\n}\n`;
    const g = parseExplodedGraphDot(dot);
    assert.equal(g.nodes[0].raw, undefined);
    assert.equal(g.nodes[0].stateId, 3);
    assert.deepEqual(g.nodes[0].points, value.program_points);
    assert.deepEqual(g.nodes[0].state, value.program_state);
  });

  it('keep the program points when the program state is not valid JSON', () => {
    // A checker message printed with a raw quote, as some printState methods do.
    const json = '{ "state_id": 9,\n  "program_points": [\n    { "kind": "BlockEntrance", "block_id": 1, "node_id": 7, "is_sink": 0, "has_report": 1 }\n  ],\n' +
      '  "program_state": { "checker_messages": [ { "checker": "x", "messages": [ "region &"str"" ] } ] }\n}';
    const g = parseExplodedGraphDot(egraphNodeLine('Node0x2', json));
    const n = g.nodes[0];
    assert.equal(n.stateId, 9);
    assert.equal(n.points[0].node_id, 7);
    assert.equal(n.hasReport, true);
    assert.equal(n.state, null);
    assert.match(n.raw ?? '', /region &"str"/);
  });

  it('parse every node of a function that uses string literals', async (t) => {
    const r = await runner.runExplodedGraph(path.join(fixtures, 'strings.c'), 'show', false);
    const dot = egraphOrSkip(t, r);
    if (!dot) return;
    const g = parseExplodedGraphDot(dot);
    assert.ok(g.nodes.length > 5);
    assert.deepEqual(g.nodes.filter((n) => n.raw).map((n) => n.raw?.slice(0, 200)), []);
    const pretty = g.nodes.flatMap((n) => n.points).map((p) => String(p.pretty ?? ''));
    assert.ok(pretty.includes('"%d \\"%s\\"\\n\\t{|}<>"'), pretty.filter((p) => p.includes('%')).join('\n'));
    assert.ok(pretty.includes('"C:\\\\lib\\\\%s"'));
  });
});

describe('liveness', () => {
  it('shows live expressions as source text', async () => {
    const r = await runner.runDebugChecker(path.join(fixtures, 'liveness.c'), 'debug.DumpLiveExprs', 'pick');
    const live = parseLivenessDump(text(r));
    assert.equal(live.length, 1);
    const names = new Set(live[0].flatMap((e) => e.items.map((i) => i.name)));
    for (const want of ['a && g(b)', 'g(a + b)', 'g(a - b)']) {
      assert.ok(names.has(want), [...names].join(' | '));
    }
    const item = live[0].flatMap((e) => e.items).find((i) => i.name === 'a && g(b)');
    assert.match(item?.dump ?? '', /^BinaryOperator 0x[0-9a-f]+ 'int' '&&'/);
  });

  it('runs debug checker dumps without the default checkers', async () => {
    // unix.Malloc (a default checker) would report the leak in process() and
    // print its path into the dump.
    const r = await runner.runDebugChecker(path.join(fixtures, 'leak.c'), 'debug.DumpLiveVars', 'process');
    assert.ok(r.args.includes('--analyzer-no-default-checks'));
    assert.doesNotMatch(r.stderr, /warning:/);
    const live = parseLivenessDump(text(r));
    assert.ok(live[0].some((e) => e.items.some((i) => i.name === 'buf')));
  });

  it('ignores warnings and source excerpts mixed into a dump', () => {
    const dump = [
      '[ B0 (live variables at block exit) ]',
      '',
      '[ B2 (live variables at block exit) ]',
      ' argc <src/main.c:4:14>',
      ' argv <src/main.c:4:27>',
      '',
      'Every top-level function was skipped.',
      'In file included from src/main.c:1:',
      '/x/src/buffer.c:22:10: warning: Use of memory after it is freed [unix.Malloc]',
      '   22 |   return buf[0]; // use after free',
      '      |          ^',
      '[ B0 (live expressions at block exit) ]',
      '[ B1 (live expressions at block exit) ]',
      "ImplicitCastExpr 0x1 'int' <LValueToRValue>",
      "`-DeclRefExpr 0x2 'int' lvalue ParmVar 0x3 'b' 'int'",
      '    7 |   printf("%d\\n", fill_buffer(8, argc > 3));',
      '      |                   ^~~~~~~~',
    ].join('\n');
    const [vars, exprs] = parseLivenessDump(dump);
    assert.deepEqual(vars.map((e) => [e.block, e.items.map((i) => i.name)]), [[0, []], [2, ['argc', 'argv']]]);
    assert.deepEqual(exprs.map((e) => [e.block, e.items.map((i) => i.name)]), [[0, []], [1, ['b']]]);
  });

  it('keeps liveness rows in CFG blocks narrow', () => {
    const many = Array.from({ length: 40 }, (_, i) => `variable_number_${i}`);
    const lines = wrappedList('live vars:', many).split('<BR ALIGN="LEFT"/>').filter(Boolean);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((l) => l.length <= 72), lines.join('\n'));
    assert.match(lines[2], /\+\d+ more$/);
    assert.equal(wrappedList('live vars:', ['argc', 'argv']), 'live vars: argc, argv<BR ALIGN="LEFT"/>');
  });
});

describe('liveness IN/OUT', () => {
  /** CFG and clang's OUT for one function, as the panel gets them. */
  async function dumps(file: string, fn: string) {
    const [cfgRun, lvRun] = await Promise.all([
      runner.runDebugChecker(path.join(fixtures, file), 'debug.DumpCFG', fn),
      runner.runDebugChecker(path.join(fixtures, file), 'debug.DumpLiveVars', fn),
    ]);
    const cfg = parseCfgDump(text(cfgRun));
    const lv = parseLivenessDump(text(lvRun));
    assert.equal(cfg.length, 1, `${file} ${fn}: ${cfgRun.stderr.slice(0, 500)}`);
    assert.equal(lv.length, 1, `${file} ${fn}`);
    return { fn: cfg[0], out: lv[0] };
  }
  const block = (facts: ReturnType<typeof deriveLiveness>, id: number) => facts.blocks.find((b) => b.block === id)!;

  it("derives IN, use and def that add up to clang's OUT in every fixture function", async () => {
    const files = fs.readdirSync(fixtures).filter((f) => /\.(c|cpp)$/.test(f));
    let functions = 0;
    for (const file of files) {
      for (const fn of parseAnalyzedFunctions(text(await runner.listFunctions(path.join(fixtures, file))))) {
        const { fn: cfg, out } = await dumps(file, fn);
        const facts = deriveLiveness(cfg, out);
        assert.equal(facts.outFrom, 'clang');
        const bad = facts.blocks.filter((b) => b.mismatch).map((b) => `B${b.block} ${JSON.stringify(b.mismatch)}`);
        assert.deepEqual(bad, [], `${file} ${fn}`);
        // IN = use ∪ (OUT − def) for every block and statement, as displayed.
        for (const row of [...facts.blocks, ...facts.blocks.flatMap((b) => b.stmts)]) {
          const expect = new Set([...row.use, ...row.out.filter((v) => !row.def.includes(v))]);
          assert.deepEqual(new Set(row.in), expect, `${file} ${fn} ${JSON.stringify(row)}`);
        }
        // Without clang's dump the same OUT comes out of a fixpoint over the CFG.
        const derived = deriveLiveness(cfg, undefined);
        assert.equal(derived.outFrom, 'derived');
        for (const b of facts.blocks) {
          assert.deepEqual(block(derived, b.block).out, b.out, `${file} ${fn} B${b.block}`);
        }
        functions++;
      }
    }
    assert.ok(functions >= 15, `checked ${functions} functions`);
  });

  it('gives gen/kill use/def and per-statement facts', async () => {
    const { fn, out } = await dumps('sample.c', 'compute');
    const facts = deriveLiveness(fn, out);
    const sets = (id: number) => {
      const b = block(facts, id);
      return { in: b.in, use: b.use, def: b.def, out: b.out };
    };
    // compute: B8 `int b = 0; if (a > 3)`, B7 `b = helper(a)`, B6 `b = 1`,
    // B5 two calls reading b then `int i = 0`, B3 `b += i`, B1 `return b`.
    assert.deepEqual(sets(8), { in: ['a'], use: ['a'], def: ['b'], out: ['a'] });
    assert.deepEqual(sets(7), { in: ['a'], use: ['a'], def: ['b'], out: ['b'] });
    assert.deepEqual(sets(6), { in: [], use: [], def: ['b'], out: ['b'] });
    assert.deepEqual(sets(5), { in: ['b'], use: ['b'], def: ['i'], out: ['b', 'i'] });
    assert.deepEqual(sets(3), { in: ['b', 'i'], use: ['b', 'i'], def: ['b'], out: ['b', 'i'] }, '`b += i` reads and writes b');
    assert.deepEqual(sets(1), { in: ['b'], use: ['b'], def: [], out: [] });
    assert.deepEqual(facts.blocks.map((b) => b.block), [9, 8, 7, 6, 5, 4, 3, 2, 1, 0], 'ENTRY first, EXIT last');

    const b5 = block(facts, 5).stmts;
    assert.deepEqual(b5.map((st) => st.text), ['clang_analyzer_eval(b > 0)', 'clang_analyzer_dump(b)', 'int i = 0;']);
    assert.deepEqual(b5.map((st) => [st.in, st.out]), [[['b'], ['b']], [['b'], ['b']], [['b'], ['b', 'i']]]);
    const b8 = block(facts, 8).stmts;
    assert.deepEqual(b8.map((st) => [st.from, st.to, st.text, st.kind]), [[1, 2, 'int b = 0;', undefined], [3, 6, 'if (a > 3)', 'condition']]);
  });

  it('follows statements across blocks', async () => {
    const { fn, out } = await dumps('liveness.c', 'pick');
    const facts = deriveLiveness(fn, out);
    const parts = facts.blocks.flatMap((b) => b.stmts.filter((st) => st.kind === 'part').map((st) => [st.text, st.of]));
    assert.ok(parts.some(([t, of]) => t === 'g(a + b)' && of === 'int r = (a && g(b)) ? g(a + b) : g(a - b);'), JSON.stringify(parts));
    assert.ok(parts.some(([t, of]) => t === 'a' && of === 'return r + (b ? a : 2);'), JSON.stringify(parts));
  });

  it('models C++ destructors, references and operator=', async () => {
    const { fn, out } = await dumps('lifetimes.cpp', 'scoped(int, int &)');
    const facts = deriveLiveness(fn, out);
    assert.equal(facts.mismatches, 0);
    const stmts = facts.blocks.flatMap((b) => b.stmts);
    const st = (text: string) => stmts.find((x) => x.text === text)!;
    assert.deepEqual([st('b = a').use, st('b = a').def], [['a', 'b'], []], 'operator= is a call: it reads b and kills nothing');
    assert.deepEqual([st('r = 5').use, st('r = 5').def], [[], []], 'assigning through a reference kills nothing');
    assert.deepEqual(st('int &r = out;').def, ['r']);
    assert.deepEqual([st('b.~Guard()').use, st('a.~Guard()').use], [['b'], ['a']]);
    assert.deepEqual(st('a.~Guard()').in, ['a'], 'a stays live until its destructor');
  });

  it('skips pruned edges and keeps noreturn blocks', async () => {
    const { fn, out } = await dumps('cfgshapes.c', 'classify');
    const sw = fn.blocks.find((b) => b.terminator?.startsWith('switch'))!;
    assert.equal(sw.succs.length, 10, 'the successor list continues on a second line');
    const if0 = fn.blocks.find((b) => b.pruned?.length)!;
    assert.match(if0.terminator ?? '', /^if /);
    const facts = deriveLiveness(fn, out);
    assert.equal(facts.mismatches, 0);
    // x is read only behind `if (0)`: clang doesn't count that edge, and neither do we.
    assert.ok(!block(facts, if0.id).out.includes('x'));
    assert.match(cfgToDot(fn, { facts }), new RegExp(`B${if0.id} -> B${if0.pruned![0]}\\[[^\\]]*style=dashed`));

    const checked = await dumps('cfgshapes.c', 'checked');
    assert.ok(checked.fn.blocks.some((b) => b.label.endsWith('(NORETURN)') && b.stmts.length > 0));
    assert.ok(checked.fn.blocks.find((b) => b.isEntry)!.stmts.length === 0);
    assert.ok(checked.fn.blocks.some((b) => b.stmts.some((x) => /int twice = \(\{ .*\}\);$/.test(x))), 'multi-line element stays one element');
    assert.equal(deriveLiveness(checked.fn, checked.out).mismatches, 0);
  });

  it("flags blocks where clang's OUT disagrees", async () => {
    const { fn, out } = await dumps('sample.c', 'compute');
    // Pretend clang said b is live at the exit of B6's predecessor B8.
    const tampered = out.map((e) => (e.block === 8 ? { ...e, items: [...e.items, { name: 'b' }] } : e));
    const facts = deriveLiveness(fn, tampered);
    assert.deepEqual(block(facts, 8).mismatch, { extra: [], missing: ['b'] });
    assert.equal(facts.mismatches, 1);
  });

  it('draws IN on top of each block and OUT below', async () => {
    const { fn, out } = await dumps('sample.c', 'compute');
    const dot = cfgToDot(fn, { liveVars: out, facts: deriveLiveness(fn, out) });
    assert.match(dot, /IN: a<BR ALIGN="LEFT"\/>.*1: 0.*OUT: a<BR/);
    assert.match(dot, /IN: ∅/);
    assert.match(layout(dot), /<svg/);
  });

  it('reads declarations and parameters', () => {
    const name = (t: string) => parseDecl(t)?.name;
    assert.equal(name('int *p = maybe_null(c);'), 'p');
    assert.equal(name('Foo a(n);'), 'a');
    assert.equal(name('int (*fp)(const Foo &) = use;'), 'fp');
    assert.equal(name('int data[4] = {1, -2, 3, -4};'), 'data');
    assert.equal(name('typeof (*dict) *_tmp_op_ptr = &(*dict);'), '_tmp_op_ptr');
    assert.equal(name('int x __attribute__((aligned(8))) = 5;'), 'x');
    assert.equal(name('std::map<int, std::vector<int>> m = make();'), 'm');
    assert.equal(name('auto [x, y] = p;'), undefined);
    assert.deepEqual(parseDecl('auto &&__range1 = arr;'), { name: '__range1', isRef: true, global: false, hasInit: true, isConst: false });
    // const applies to the variable when no `*` follows it
    assert.deepEqual(['const int k = 1;', 'const char *s;', 'char *const p = b;', 'const Item &it;'].map((d) => parseDecl(d)!.isConst), [true, false, true, true]);
    assert.equal(parseDecl('static int calls = 0;')?.global, true);
    assert.deepEqual(parseParams('int obj(int n, int &out, void (*cb)(int), ...)').map((p) => [p.name, p.isRef]), [['n', false], ['out', true], ['cb', false]]);
    assert.deepEqual(parseParams('template<> int tsum<int>(int a, int b)').map((p) => p.name), ['a', 'b']);
    assert.deepEqual(parseParams('void f(void)'), []);
  });
});

describe('data dependencies', () => {
  // The part of the panel that walks and draws them: a plain script the webview loads.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const D = require(path.join(root, 'media', 'deps.js')) as {
    label(e: object): string;
    slice(d: DataDeps, from: string, control?: Record<number, number[]> | null): Map<string, 'start' | 'data' | 'control'>;
    drawable(d: DataDeps, opts?: object): boolean;
    dot(d: DataDeps, opts?: object): string;
    MAX_NODES: number;
  };
  /** The svg of a graph; Graphviz writes the `-` of an id as an entity. */
  const svg = (dot: string) => layout(dot).replace(/&#45;/g, '-');
  /** Data dependencies and control dependencies of one function, as the panel gets them. */
  async function deps(file: string, fn: string) {
    const at = path.join(fixtures, file);
    const [cfgRun, lvRun, cdRun] = await Promise.all([
      runner.runDebugChecker(at, 'debug.DumpCFG', fn),
      runner.runDebugChecker(at, 'debug.DumpLiveVars', fn),
      runner.runDebugChecker(at, 'debug.DumpControlDependencies', fn),
    ]);
    const cfg = parseCfgDump(text(cfgRun));
    assert.equal(cfg.length, 1, `${file} ${fn}: ${cfgRun.stderr.slice(0, 500)}`);
    const d = deriveDataDeps(cfg[0], deriveLiveness(cfg[0], parseLivenessDump(text(lvRun))[0]));
    const control = controlMap(parsePairsDump(text(cdRun)).find((t) => /control dep/i.test(t.title))?.pairs ?? []);
    const id = (stmt: string) => {
      const n = d.nodes.filter((x) => x.text === stmt);
      assert.equal(n.length, 1, `${fn}: one statement "${stmt}" among\n${d.nodes.map((x) => x.text).join('\n')}`);
      return n[0].id;
    };
    const textOf = (node: string) => d.nodes.find((x) => x.id === node)!.text;
    /** What a statement reads: "x <- definition", with "!" where it may have no value yet. */
    const reads = (stmt: string) =>
      d.edges
        .filter((e) => e.to === id(stmt))
        .map((e) => `${e.var === undefined ? '(value)' : D.label(e)}${e.uninit ? '!' : ''} <- ${textOf(e.from)}`)
        .sort();
    const slice = (stmt: string, withControl = true) => {
      const s = D.slice(d, id(stmt), withControl ? control : null);
      return { data: [...s].filter(([, w]) => w === 'data').map(([n]) => textOf(n)), control: [...s].filter(([, w]) => w === 'control').map(([n]) => textOf(n)) };
    };
    return { d, control, id, reads, slice, cfg: cfg[0] };
  }

  it('links each read to the definitions that reach it', async () => {
    const { d, reads, id } = await deps('deps.c', 'slice_me');
    assert.deepEqual(reads('return sum + last + unused;'), [
      'last <- last = pick',
      // no path through `if (flag)`'s false branch writes it
      'last! <- int last;',
      'sum <- int sum = 0;',
      'sum <- sum += data[i] * 2',
      'sum <- sum -= data[i]',
      'unused <- int unused = 7;',
    ]);
    // `sum += …` reads the sum of the last turn of the loop, from either branch, and itself.
    assert.deepEqual(reads('sum -= data[i]'), [
      'data <- data',
      'i <- ++i',
      'i <- int i = 0;',
      'sum <- int sum = 0;',
      'sum <- sum += data[i] * 2',
      'sum <- sum -= data[i]',
    ]);
    // One element written: the declaration still reaches, and may be all there is (n <= 0).
    assert.deepEqual(reads('buf[0]'), ['buf! <- int buf[4];', 'buf[] <- buf[i & 3] = sum']);
    // `buf[i & 3] = sum` reads no element of buf, `p.x = n` no field of p.
    assert.deepEqual(reads('buf[i & 3] = sum'), ['i <- ++i', 'i <- int i = 0;', 'sum <- sum += data[i] * 2', 'sum <- sum -= data[i]']);
    assert.deepEqual(reads('p.x = n'), ['n <- n']);
    assert.deepEqual(reads('p.x'), ['p <- struct pt p;', 'p.x <- p.x = n']);
    // The operands of `?:` are evaluated in other blocks.
    assert.deepEqual(reads('int pick = flag && n > 2 ? buf[0] : p.x;'), [
      '(value) <- buf[0]',
      '(value) <- flag && n > 2 ? … : …',
      '(value) <- flag && …',
      '(value) <- p.x',
    ]);
    // `*q = flag` writes `unused`, which is not followed: the panel names the alias.
    assert.deepEqual(d.aliased, { unused: id('int *q = &unused;') });
    assert.deepEqual(reads('*q = flag'), ['flag <- flag', 'q <- int *q = &unused;']);
    // Parameters are defined at entry.
    assert.deepEqual(d.nodes.filter((n) => n.kind === 'param').map((n) => n.id), ['P.data', 'P.n', 'P.flag']);
    assert.deepEqual(d.nodes.filter((n) => n.kind === 'outside'), []);
  });

  it('slices backward over data and control dependencies', async () => {
    const { slice, d, control, id } = await deps('deps.c', 'slice_me');
    const s = slice('return sum + last + unused;');
    // Conditions that decide whether a statement of the slice runs.
    assert.deepEqual(s.control.sort(), ['for (…; i < n; …)', 'if (data[i] > 0)', 'if (flag)']);
    for (const stmt of ['sum += data[i] * 2', 'last = pick', 'int pick = flag && n > 2 ? buf[0] : p.x;', 'buf[i & 3] = sum', 'p.x = n', '++i', 'data', 'n', 'flag']) {
      assert.ok(s.data.includes(stmt), `in the slice: ${stmt}`);
    }
    // Nothing the result reads comes from these (as far as names say: see `aliased`).
    for (const stmt of ['*q = flag', 'int *q = &unused;']) {
      assert.ok(![...s.data, ...s.control].includes(stmt), `not in the slice: ${stmt}`);
    }
    // Data only: the loop and the branches are out, and with them what only they read.
    const data = slice('buf[i & 3] = sum', false);
    assert.deepEqual(data.control, []);
    assert.deepEqual(data.data.sort(), ['++i', 'data', 'int i = 0;', 'int sum = 0;', 'sum += data[i] * 2', 'sum -= data[i]']);
    assert.ok(slice('buf[i & 3] = sum').data.includes('n'), 'with control dependencies, the loop bound is in');

    // The whole graph and one slice, drawn by the same Graphviz as the panel.
    const whole = svg(D.dot(d, { control, title: 'Data dependencies' }));
    assert.equal((whole.match(/class="node"/g) ?? []).length, d.nodes.length);
    assert.match(whole, /id="dd-P\.data"/);
    const only = new Set(D.slice(d, id('p.x = n'), control).keys());
    const part = svg(D.dot(d, { control, only }));
    assert.deepEqual((part.match(/id="dd-[^"]+"/g) ?? []).sort(), ['id="dd-P.n"', `id="dd-${id('p.x = n')}"`].sort());
  });

  it('tells a pointer from what it points to', async () => {
    const { d, reads, id } = await deps('deps.c', 'copy');
    const writes = (stmt: string) => d.nodes.find((n) => n.id === id(stmt))!.writes.map((w) => D.label({ var: w.name, ...w })).sort();
    assert.deepEqual(writes('*d++ = *s++'), ['*d', 'd', 's']);
    // `d - dst` and `*d = 0` use the pointer: what was written through it is not their input.
    assert.deepEqual(reads('return moved + (int)(d - dst);'), ['d <- *d++ = *s++', 'd <- char *d = dst;', 'dst <- dst', 'moved <- int moved = 0;', 'moved <- moved++']);
    assert.deepEqual(reads('*d = 0'), ['d <- *d++ = *s++', 'd <- char *d = dst;']);
    // `*s++` reads through s.
    assert.deepEqual(reads('*d++ = *s++'), ['d <- *d++ = *s++', 'd <- char *d = dst;', 's <- *d++ = *s++', 's <- const char *s = src;']);
  });

  it('takes a call with &x as a possible write, and fields by name', async () => {
    const { reads } = await deps('deps.c', 'outparam');
    // parse(text, &v) may fill v: handing it over is not a read without a value.
    assert.deepEqual(reads('if (!parse(text, &v))'), ['text <- text', 'v <- int v;']);
    assert.deepEqual(reads('return v + p.x + p.y + w;'), [
      // p.y is read, only p.x was written
      'p! <- struct pt p;',
      'p.x <- p.x = v',
      'v <- int v;',
      'v() <- if (!parse(text, &v))',
      'w! <- int w;',
    ]);
  });

  it('follows references, methods, lambda captures and range-for in C++', async () => {
    const refs = await deps('deps.cpp', 'refs(int, int &)');
    // `t` and `e` are other names for `total` and `it`.
    assert.deepEqual(refs.reads('out = total + it.count'), ['it <- Item it{1, 2};', 'it.count <- e.count = n', 'total <- t += n']);
    assert.deepEqual(refs.reads('t += n'), ['n <- n', 't <- int &t = total;', 'total <- int total = 0;']);
    assert.deepEqual(refs.reads('e.count = n'), ['e <- Item &e = it;', 'n <- n']);
    assert.deepEqual(refs.reads('return it.weight;'), ['it <- Item it{1, 2};']);
    assert.deepEqual(refs.d.aliased, {});

    const ranges = await deps('deps.cpp', 'ranges(int)');
    // The loop variable has the iterator's value, not none.
    assert.deepEqual(ranges.reads('sum += x'), ['sum <- int sum = 0;', 'sum <- sum += x', 'x <- int x;']);
    const y = ranges.d.nodes.find((n) => n.text === 'y = sum')!;
    assert.deepEqual(y.writes.map((w) => D.label({ var: w.name, ...w })), ['*__begin1']);
    // `int &y : arr` writes arr through the iterator: not followed, and said so.
    assert.deepEqual(Object.keys(ranges.d.aliased), ['arr']);
    assert.ok(!ranges.d.edges.some((e) => e.uninit), JSON.stringify(ranges.d.edges.filter((e) => e.uninit)));

    const objects = await deps('deps.cpp', 'objects(int)');
    // add() may write b, total() is const; [&calls] may write calls, [=] can't write seen.
    assert.deepEqual(objects.reads('int seen = b.total();'), ['b <- Bag b;', 'b() <- b.add(n)']);
    assert.deepEqual(objects.reads('return peek() + calls + b.total();'), [
      '[&calls] <- auto bump = [&calls](int by) { calls += by; };',
      'b <- Bag b;',
      'b() <- b.add(n)',
      'calls <- int calls = 0;',
      'peek <- auto peek = [=]() { return seen; };',
    ]);
    assert.deepEqual(Object.keys(objects.d.aliased), ['calls']);
  });

  it('gives every read of a local or parameter a definition, in every fixture function', async () => {
    const files = fs.readdirSync(fixtures).filter((f) => /\.(c|cpp)$/.test(f));
    let functions = 0;
    for (const file of files) {
      for (const fn of parseAnalyzedFunctions(text(await runner.listFunctions(path.join(fixtures, file))))) {
        const { d, control, cfg } = await deps(file, fn);
        const ids = new Set(d.nodes.map((n) => n.id));
        assert.equal(ids.size, d.nodes.length, `${file} ${fn}: node ids are unique`);
        for (const e of d.edges) {
          assert.ok(ids.has(e.from) && ids.has(e.to), `${file} ${fn}: ${JSON.stringify(e)}`);
        }
        assert.deepEqual(d.nodes.filter((n) => n.kind === 'outside').map((n) => n.text), [], `${file} ${fn}`);
        // (`if (0) r = x;` in classify: no path gets there, so nothing reaches it)
        for (const n of d.nodes.filter((x) => x.block !== undefined && !x.unreachable)) {
          const defined = new Set(d.edges.filter((e) => e.to === n.id).map((e) => e.var));
          assert.deepEqual(n.use.filter((v) => !defined.has(v)), [], `${file} ${fn}: ${n.text}`);
        }
        if (d.nodes.length) {
          assert.match(svg(D.dot(d, { control, title: cfg.signature })), /id="dd-/, `${file} ${fn}`);
        }
        functions++;
      }
    }
    assert.ok(functions >= 20, `checked ${functions} functions`);
    const dead = (await deps('cfgshapes.c', 'classify')).d.nodes.filter((n) => n.unreachable);
    assert.deepEqual(dead.map((n) => n.text), ['r = x']);
  });

  it('does not draw more than can be read', () => {
    const n = D.MAX_NODES + 1;
    const big: DataDeps = {
      nodes: Array.from({ length: n }, (_, i) => ({ id: `B1.${i + 1}`, block: 1, elem: i + 1, text: `x${i} = x${i - 1}`, use: [`x${i - 1}`], writes: [{ name: `x${i}` }] })),
      edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `B1.${i + 1}`, to: `B1.${i + 2}`, var: `x${i}` })),
      aliased: {},
    };
    assert.equal(D.drawable(big), false);
    // One statement's slice is: the three statements before B1.4, and itself.
    const only = new Set(D.slice(big, 'B1.4').keys());
    assert.deepEqual([...only].sort(), ['B1.1', 'B1.2', 'B1.3', 'B1.4']);
    assert.equal(D.drawable(big, { only }), true);
    assert.equal((D.dot(big, { only }).match(/id="dd-/g) ?? []).length, 4);
  });

  it('keeps what clang printed of a tree before it crashed', () => {
    const trees = parsePairsDump(
      ['Immediate dominance tree (Node#,IDom#):', '(1,2)', '(2,3)', 'PLEASE submit a bug report to https://github.com/llvm/llvm-project/issues/', 'Stack dump:', '0.\tProgram arguments: clang', '1.\t<eof> parser at end of file'].join('\n'),
    );
    assert.deepEqual(trees, [{ title: 'Immediate dominance tree (Node#,IDom#):', pairs: [[1, 2], [2, 3]], incomplete: true }]);
  });
});

describe('compare values of an option', () => {
  const fo = { analyzerConfig: {}, cc1Args: [], extraArgs: [] };

  it('runs a function once per value and lines the results up', async () => {
    const res = await compareOptionValues({
      runner,
      file: path.join(fixtures, 'loops.c'),
      functionName: 'sum_to_eight',
      fileOptions: fo,
      checkers: ['core', 'debug.ExprInspection'],
      option: 'unroll-loops',
      values: ['true', 'false'],
    });
    assert.equal(res.effective, 'false');
    assert.deepEqual(res.rows.map((r) => [r.value, r.current]), [['true', false], ['false', true]]);
    const [on, off] = res.rows;
    // Without unrolling the analyzer gives up on the loop: a sink, the eval never reached.
    assert.deepEqual(off.limits, ['max-loop']);
    assert.deepEqual(on.limits, []);
    assert.equal(off.reports.length, 0);
    assert.deepEqual(on.newReports, ['TRUE (loops.c:9)']);
    assert.ok(on.ms === undefined || on.ms >= 0);
    if (!res.noEgraph) {
      assert.ok(on.nodes! > off.nodes!, `${on.nodes} vs ${off.nodes}`);
      assert.equal(off.sinks, 1);
    }
  });

  it('compares values of a cc1 flag that the list has as an option', async () => {
    const res = await compareOptionValues({
      runner,
      file: path.join(fixtures, 'loops.c'),
      functionName: 'sum_to_eight',
      fileOptions: fo,
      checkers: ['core', 'debug.ExprInspection'],
      option: '-analyzer-max-loop',
      values: ['8', '9'],
    });
    // debug.ConfigDumper does not list a cc1 flag: the current value is clang's default.
    assert.equal(res.effective, '4');
    assert.deepEqual(res.rows.map((r) => [r.value, r.current, r.error]), [['4', true, undefined], ['8', false, undefined], ['9', false, undefined]]);
    const [four, eight, nine] = res.rows;
    // The loop head is entered 9 times: 4 and 8 drop the path there, 9 reaches the eval.
    assert.deepEqual([four.limits, eight.limits, nine.limits], [['max-loop'], ['max-loop'], []]);
    assert.deepEqual([four.reports.length, eight.reports.length], [0, 0]);
    assert.deepEqual(nine.newReports, ['TRUE (loops.c:9)']);
    if (!res.noEgraph) {
      assert.ok(four.nodes! < eight.nodes! && eight.nodes! < nine.nodes!, `${four.nodes}, ${eight.nodes}, ${nine.nodes}`);
    }
    // A value saved for the file is the current one.
    const set = await compareOptionValues({
      runner,
      file: path.join(fixtures, 'loops.c'),
      functionName: 'sum_to_eight',
      fileOptions: { ...fo, analyzerConfig: { '-analyzer-max-loop': '9' } },
      checkers: ['core', 'debug.ExprInspection'],
      option: '-analyzer-max-loop',
      values: ['4'],
    });
    assert.deepEqual(set.rows.map((r) => [r.value, r.current, r.reports.length]), [['9', true, 1], ['4', false, 0]]);
  });

  it('adds the current value and reports a value clang rejects', async () => {
    const res = await compareOptionValues({
      runner,
      file: path.join(fixtures, 'loops.c'),
      functionName: 'sum_to_eight',
      fileOptions: { ...fo, analyzerConfig: { 'max-nodes': '50000' } },
      checkers: ['core'],
      option: 'max-nodes',
      values: ['10', 'lots'],
    });
    assert.deepEqual(res.rows.map((r) => r.value), ['50000', '10', 'lots']);
    assert.ok(res.rows[0].current);
    assert.ok(res.rows[1].limits?.includes('max-nodes'));
    assert.match(res.rows[2].error ?? '', /max-nodes.*unsigned/);
  });

  it('counts exploded graph nodes like the full parser', async (t) => {
    const r = await runner.runExplodedGraph(path.join(fixtures, 'leak.c'), 'process', false, { ...fo, checkers: ['core', 'unix.Malloc'] });
    const dot = egraphOrSkip(t, r);
    if (!dot) return;
    const g = parseExplodedGraphDot(dot);
    const want = {
      nodes: g.nodes.length,
      sinks: g.nodes.filter((n) => n.isSink).length,
      calls: g.nodes.reduce((k, n) => k + n.points.filter((p) => p.kind === 'CallEnter').length, 0),
    };
    assert.deepEqual(countExplodedGraph(dot), want);
    // the same, streamed from the file (for dumps larger than a string can hold)
    assert.deepEqual(await countExplodedGraphFile(r.dotPath), want);

    // A long read says how far it is, and stops when the run is cancelled.
    const big = path.join(work, 'big.dot');
    const copies = Math.ceil(4000 / dot.split('\n').length);
    fs.writeFileSync(big, Array(copies).fill(dot.endsWith('\n') ? dot : dot + '\n').join(''));
    const size = fs.statSync(big).size;
    const seen: number[] = [];
    const all = await countExplodedGraphFile(big, {
      everyMs: 0,
      progress: (read, total) => {
        assert.equal(total, size);
        seen.push(read);
      },
    });
    assert.equal(all.nodes, want.nodes * copies);
    assert.ok(seen.length > 1 && seen.every((v, i) => v > 0 && v <= size && (i === 0 || v >= seen[i - 1])), JSON.stringify(seen));
    const stop = new AbortController();
    stop.abort();
    const part = await countExplodedGraphFile(big, { everyMs: 0, signal: stop.signal });
    assert.ok(part.nodes < all.nodes, `${part.nodes} of ${all.nodes} nodes counted after the stop`);
  });

  it('stops clang when the run is cancelled', async (t) => {
    if (process.platform === 'win32') {
      t.skip('needs a shell script as clang');
      return;
    }
    // A clang that never finishes listing functions, and says which process it is.
    const dir = fs.mkdtempSync(path.join(work, 'hang-'));
    const pidFile = path.join(dir, 'pid');
    const hang = path.join(dir, 'clang');
    fs.writeFileSync(hang, `#!/bin/sh\ncase "$*" in *-analyzer-display-progress*) echo $$ > '${pidFile}'; exec sleep 60;; esac\nexec ${CLANG} "$@"\n`, { mode: 0o755 });
    const r = new ClangRunner({ ...runner.config, clangPath: hang });
    try {
      const stop = new AbortController();
      const started = Date.now();
      const run = r.listFunctions(path.join(fixtures, 'leak.c'), undefined, stop.signal);
      while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8').trim()) {
        assert.ok(Date.now() - started < 20_000, 'the stand-in clang never started');
        await new Promise((ok) => setTimeout(ok, 20));
      }
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      stop.abort();
      const res = await run;
      assert.equal(res.aborted, true);
      assert.ok(Date.now() - started < 20_000, 'the run ended with the stop, not with the sleep');
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 100 && alive(); i++) {
        await new Promise((ok) => setTimeout(ok, 20));
      }
      assert.ok(!alive(), `clang (pid ${pid}) is still running`);
      // A run that ends by itself is not marked.
      assert.equal((await r.runDebugChecker(path.join(fixtures, 'leak.c'), 'debug.DumpCFG', 'process')).aborted, undefined);
    } finally {
      r.dispose();
    }
  });

  it('reads the analysis time', () => {
    const timers = [
      '===-------------------------------------------------------------------------===',
      '                                Analyzer timers',
      '   ---User Time---   --System Time--   --User+System--   ---Wall Time---  --- Name ---',
      '   0.0023 ( 96.2%)   0.0000 (  0.0%)   0.0023 ( 94.3%)   0.0024 ( 94.4%)  Path exploration time',
      '   0.0001 (  3.8%)   0.0000 (100.0%)   0.0001 (  5.7%)   0.0001 (  5.5%)  Syntax-based analysis time',
    ].join('\n');
    assert.equal(analysisTimeMs(timers, 'f'), 2.4);
    // Columns with a zero total are left out; wall time is always last.
    assert.equal(analysisTimeMs('   0.0150 (100.0%)   0.0152 (100.0%)  Path exploration time', 'f'), 15.2);
    const lines = 'ANALYZE (Syntax): a.c f : 0.1 ms\nANALYZE (Path,  Inline_Regular): a.c f : 1.6 ms\nANALYZE (Path,  Inline_Regular): a.c g : 9.0 ms';
    assert.equal(analysisTimeMs(lines, 'f'), 1.6);
    assert.equal(analysisTimeMs('nothing', 'f'), undefined);
  });
});

describe('re-runs with new options', () => {
  const file = () => path.join(fixtures, 'loops.c');
  const opts = (analyzerConfig: Record<string, string>) => ({ analyzerConfig, cc1Args: [], extraArgs: [] });

  /** Run the exploded graph + debug.Stats for one function and summarize it as the panel does. */
  async function summary(t: TestContext, fn: string, analyzerConfig: Record<string, string>): Promise<RunSummary | undefined> {
    const fo = opts(analyzerConfig);
    const [r, cfgRun] = await Promise.all([
      runner.runExplodedGraph(file(), fn, false, fo, ['debug.Stats']),
      runner.runDebugChecker(file(), 'debug.DumpCFG', fn, fo),
    ]);
    const dot = egraphOrSkip(t, r);
    if (!dot) return undefined;
    const diags = parseClangDiagnostics(r.stderr);
    return summarizeRun({
      settings: { ...analyzerConfig, checkers: 'core, debug.ExprInspection, debug.Stats' },
      egraph: parseExplodedGraphDot(dot),
      reports: groupReports(diags).filter((x) => x.checker !== 'debug.Stats'),
      stats: parseStats(diags).find((s) => s.function === fn),
      cfgBlocks: parseCfgDump(text(cfgRun))[0]?.blocks,
      errors: unlocatedErrors(r.stderr).map((e) => e.message),
    });
  }

  it('says what unroll-loops changed', async (t) => {
    const before = await summary(t, 'sum_to_eight', {});
    const after = await summary(t, 'sum_to_eight', { 'unroll-loops': 'true' });
    if (!before || !after) return;
    const ch = diffRuns(before, after, 'sum_to_eight');
    assert.deepEqual(ch.options, [{ name: 'unroll-loops', before: undefined, after: 'true' }]);
    assert.ok(ch.results.some((l) => /^exploded graph nodes: \d+ → \d+$/.test(l)), ch.results.join('\n'));
    assert.ok(ch.results.includes('new report: TRUE (loops.c:9)'), ch.results.join('\n'));
    assert.ok(ch.results.includes('no longer: block visit limit hit (-analyzer-max-loop)'), ch.results.join('\n'));
    assert.equal(ch.hint, undefined);
    assert.equal(after.hasLoops, true);
  });

  it('explains why loop options change nothing in a function without loops', async (t) => {
    const before = await summary(t, 'no_loop', {});
    const after = await summary(t, 'no_loop', { 'unroll-loops': 'true', 'widen-loops': 'true' });
    if (!before || !after) return;
    const ch = diffRuns(before, after, 'no_loop');
    assert.equal(ch.options.length, 2);
    assert.deepEqual(ch.results, []);
    assert.equal(after.hasLoops, false);
    assert.match(ch.hint ?? '', /no_loop has no loops/);
    assert.match(ch.summary, /^\d+ nodes, 2 reports, within budget$/);
  });

  it('says the exploded graph is in, not that the options did nothing', () => {
    const base: RunSummary = { settings: { checkers: 'core', 'exploded graph': 'off' }, reports: [{ key: 'k', label: 'r' }], limits: [], errors: [] };
    const on = diffRuns(base, { ...base, settings: { checkers: 'core', 'exploded graph': 'on', 'only paths to reports': 'off' }, nodes: 120, sinks: 1, calls: 2 }, 'f');
    assert.deepEqual(on.results, []);
    assert.match(on.hint ?? '', /exploded graph is in now/);
    const off = diffRuns({ ...base, settings: { checkers: 'core', 'exploded graph': 'on' }, nodes: 120 }, base, 'f');
    assert.deepEqual(off.results, ['no exploded graph this time']);
    assert.equal(off.hint, undefined);
  });

  it('compares nothing against a run that stopped before its end', () => {
    // The run of config_input with max-nodes 0: stopped at the time limit, so no reports and no stats.
    const stoppedBy = 'clang did not finish within 600 s (csaInspector.timeoutSeconds): it was still analyzing config_input';
    const before: RunSummary = { settings: { 'max-nodes': '650000', checkers: 'core' }, reports: [], errors: [], stopped: stoppedBy.replace('600', '120') };
    const after: RunSummary = { settings: { 'max-nodes': '0', checkers: 'core' }, reports: [], errors: [], stopped: stoppedBy };
    const ch = diffRuns(before, after, 'config_input');
    assert.deepEqual(ch.options, [{ name: 'max-nodes', before: '650000', after: '0' }]);
    assert.deepEqual(ch.results, [], 'no "same result" against a run without one');
    assert.equal(ch.hint, undefined, "not \"the options didn't change how it explored\"");
    assert.equal(ch.stopped, stoppedBy);
    // The next run finishes: that it finishes is what changed, then the rest against an empty result.
    const done: RunSummary = { settings: { checkers: 'core' }, reports: [{ key: 'k', label: "3rd function call argument is an uninitialized value (af_afftdn.c:761)" }], limits: [], unreachableBlocks: 0, errors: [] };
    const next = diffRuns(after, done, 'config_input');
    assert.equal(next.stopped, undefined);
    assert.deepEqual(next.results, ['the run finishes now; the last one stopped before the end', 'new report: 3rd function call argument is an uninitialized value (af_afftdn.c:761)']);
  });

  it('makes clang reject a bad option value instead of ignoring it', async () => {
    const r = await runner.runExplodedGraph(file(), 'no_loop', false, opts({ 'max-nodes': 'lots', 'unroll-loops': 'maybe' }));
    assert.ok(r.args.includes('-analyzer-config-compatibility-mode=false'));
    const errs = unlocatedErrors(r.stderr).map((e) => e.message);
    assert.ok(errs.some((e) => /analyzer-config option 'max-nodes'/.test(e)), r.stderr);
    // Without options of our own, clang keeps its default (compatibility) mode.
    const plain = await runner.runExplodedGraph(file(), 'no_loop', false, opts({}));
    assert.ok(!plain.args.includes('-analyzer-config-compatibility-mode=false'));
  });

  it('reports a missing CTU index as an error without a location', async () => {
    const empty = fs.mkdtempSync(path.join(work, 'no-index-'));
    const r = await runner.run(path.join(fixtures, 'sample.c'), ['-analyzer-checker=core'], {
      analyzeFunction: 'deref',
      fileOptions: opts({ 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': empty }),
    });
    const errs = unlocatedErrors(r.stderr);
    assert.equal(errs.length, 1, r.stderr);
    assert.match(errs[0].message, /externalDefMap\.txt.*CrossTU/);
  });

  it('finds loops in a CFG', () => {
    const block = (id: number, succs: (number | null)[]) => ({ id, label: `B${id}`, isEntry: false, isExit: false, stmts: [], preds: [], succs });
    assert.equal(cfgHasLoop([block(3, [2]), block(2, [1, null]), block(1, [0]), block(0, [])]), false);
    assert.equal(cfgHasLoop([block(4, [3]), block(3, [2, 1]), block(2, [3]), block(1, [0]), block(0, [])]), true);
  });

  it('parses errors without a location, once per message', () => {
    const errs = unlocatedErrors(
      [
        "error: error opening '/x/externalDefMap.txt': required by the CrossTU functionality",
        "error: error opening '/x/externalDefMap.txt': required by the CrossTU functionality",
        "clang-18: error: unknown argument: '-fno-such-flag'",
        'src/a.c:3:4: error: use of undeclared identifier',
        'note: use -analyzer-disable-all-checks to disable all static analyzer checkers',
        '2 errors generated.',
      ].join('\n'),
    );
    assert.deepEqual(errs, [
      { message: "error opening '/x/externalDefMap.txt': required by the CrossTU functionality", count: 2 },
      { message: "unknown argument: '-fno-such-flag'", count: 1 },
    ]);
  });
});

describe('CTU', () => {
  it('builds an index that clang can load', async (t) => {
    const ctuDir = path.join(work, 'ctu');
    const res = await buildCtuIndex({
      clangPath: CLANG,
      extdefMappingPath: EXTDEF,
      compileCommands: path.join(work, 'compile_commands.json'),
      ctuDir,
      jobs: 2,
    });
    if (res.toolMissing) {
      t.skip(`set CSA_EXTDEF: ${res.toolMissing}`);
      return;
    }
    assert.deepEqual(res.failures, []);
    const index = fs.readFileSync(res.indexPath, 'utf8');
    assert.match(index, /c:@F@maybe_null ast\/.*other\.c\.ast/);
    const r = await runner.run(path.join(fixtures, 'sample.c'), ['-analyzer-checker=core'], {
      analyzeFunction: 'deref',
      fileOptions: {
        analyzerConfig: { 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': ctuDir, 'display-ctu-progress': 'true' },
        cc1Args: [],
        extraArgs: [],
      },
    });
    assert.match(r.stderr, /CTU loaded AST file: .*other\.c\.ast/);
  });

  it('stops before dumping ASTs when clang-extdef-mapping is missing', async () => {
    const ctuDir = path.join(work, 'ctu-missing');
    const res = await buildCtuIndex({
      clangPath: CLANG,
      extdefMappingPath: path.join(work, 'no-such-clang-extdef-mapping'),
      compileCommands: path.join(work, 'compile_commands.json'),
      ctuDir,
      jobs: 1,
    });
    assert.match(res.toolMissing ?? '', /ENOENT/);
    assert.equal(fs.existsSync(path.join(ctuDir, 'ast')), false);
  });
});

describe('a CTU index of another clang', () => {
  const clangVersion = () => execFileSync(CLANG, ['--version'], { encoding: 'utf8' }).split('\n')[0].trim();

  it('stamps an index with the clang that built it, and takes it as is for that clang', async (t) => {
    const ctuDir = path.join(work, 'ctu-stamp');
    const res = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: path.join(work, 'compile_commands.json'), ctuDir, jobs: 2 });
    if (res.toolMissing) {
      t.skip(`set CSA_EXTDEF: ${res.toolMissing}`);
      return;
    }
    const stamp = readCtuStamp(ctuDir);
    assert.equal(stamp?.clang, CLANG);
    assert.equal(stamp?.version, clangVersion());
    assert.equal(await ctuStaleness(ctuDir, { path: CLANG, version: clangVersion() }), undefined);
    // Another version in the stamp, but this clang still loads the ASTs (a patch release): usable.
    writeCtuStamp(ctuDir, { clang: '/opt/other/clang', version: 'Other clang version 1.0.0' });
    assert.equal(await ctuStaleness(ctuDir, { path: CLANG, version: clangVersion() }), undefined);
    // ASTs this clang can't load: stale, with the clang that built them and what this one says.
    const ast = sampleCtuAst(ctuDir)!;
    fs.writeFileSync(ast, fs.readFileSync(ast).subarray(0, 4000));
    const stale = await ctuStaleness(ctuDir, { path: CLANG, version: clangVersion() });
    assert.equal(stale?.builtWith, 'Other clang version 1.0.0');
    assert.ok(stale?.loadError && isStaleAstMessage(stale.loadError), stale?.loadError);
    // An index from before stamps: clang's load of an AST decides.
    fs.rmSync(path.join(ctuDir, CTU_STAMP));
    assert.deepEqual(Object.keys((await ctuStaleness(ctuDir, { path: CLANG, version: clangVersion() })) ?? {}), ['loadError']);
  });

  it("names what another clang version says about an AST it can't load", async (t) => {
    // CSA_OTHER_CLANG: a clang of another release, which writes ASTs this one refuses.
    const other = process.env.CSA_OTHER_CLANG;
    if (!other) {
      t.skip('set CSA_OTHER_CLANG to a clang of another release');
      return;
    }
    const ast = path.join(work, 'other.ast');
    execFileSync(other, ['-emit-ast', '-o', ast, path.join(fixtures, 'other.c')]);
    const err = await astLoadError(CLANG, ast);
    assert.ok(err && isStaleAstMessage(err), err);
  });

  it("knows clang's words for an AST it can't load", () => {
    for (const m of [
      'unable to load precompiled file',
      'unable to load PCH file',
      'PCH file uses a newer PCH format that cannot be read',
      'PCH file uses an older PCH format that is no longer supported',
      "precompiled file '/p/.csa-ctu/ast/a.c.ast' uses an older format that is no longer supported",
      "precompiled file '/p/a.c.ast' built from a different branch (x) than the compiler (y)",
      "malformed or corrupted AST file: 'Blob ends too soon'",
    ]) {
      assert.ok(isStaleAstMessage(m), m);
    }
    assert.equal(isStaleAstMessage("error opening '/x/externalDefMap.txt': required by the CrossTU functionality"), false);
  });

  it('tells a run stopped by such an AST, and leaves its failed imports out of reports and compile errors', () => {
    const stderr = [
      'error: unable to load precompiled file',
      'error: unable to load precompiled file',
      '/p/libavutil/intmath.h:48:12: error: import of an external symbol for CTU failed: Failed to load external AST source.',
      '/p/libavutil/mathops.h:33:5: error: import of an external symbol for CTU failed: Failed to load external AST source.',
      'fatal error: too many errors emitted, stopping now [-ferror-limit=]',
    ].join('\n');
    const f = runFailure({ stderr, code: 1 });
    assert.equal(f?.kind, 'error');
    assert.ok(f?.message.startsWith(STALE_CTU), f?.message);
    const diags = parseClangDiagnostics(stderr);
    assert.deepEqual(compileErrors(diags), []);
    assert.deepEqual(groupReports(diags), []);
    assert.deepEqual([...ctuImportFailures(diags)], [['Failed to load external AST source.', 2]]);
  });

  it('puts one rebuild alert in place of the errors an old index causes', () => {
    const stderr = [
      'error: unable to load precompiled file',
      '/p/libavutil/intmath.h:48:12: error: import of an external symbol for CTU failed: Failed to load external AST source.',
      'fatal error: too many errors emitted, stopping now [-ferror-limit=]',
      "error: no analyzer checkers or packages are associated with 'valist'",
    ].join('\n');
    const unlocated = new Map(unlocatedErrors(stderr).map((e) => [e.message, e.count]));
    const r = ctuRunAlerts({ stderrs: [stderr], unlocated, ctu: { dir: '/p/.csa-ctu' }, clangVersion: 'clang version 23.1.7' });
    assert.equal(r.alerts.length, 1);
    assert.equal(r.alerts[0].action, 'buildCtu');
    assert.equal(r.alerts[0].actionLabel, 'Rebuild CTU index');
    assert.match(r.alerts[0].text, /1 call into other files was not imported/);
    assert.deepEqual(r.handled.sort(), ['too many errors emitted, stopping now [-ferror-limit=]', 'unable to load precompiled file']);
    // Without CTU on (no index to name), or for another reason: the failed imports as they are.
    const other = '/p/a.c:3:1: error: import of an external symbol for CTU failed: Load threshold reached.';
    const plain = ctuRunAlerts({ stderrs: [other], unlocated: new Map(), ctu: { dir: '/p/.csa-ctu' } });
    assert.deepEqual(plain.alerts.map((a) => a.text), ['CTU could not import 1 definition: Load threshold reached. Those calls are not inlined.']);
  });

  it("does not count an AST clang could not load as loaded", () => {
    const out = [
      'error: PCH file uses a newer PCH format that cannot be read',
      'error: unable to load PCH file',
      'CTU loaded AST file: ast/p/old.c.ast',
      'ANALYZE (Path,  Inline_Regular): theora.c f CTU loaded AST file: ast/p/new.c.ast',
    ].join('\n');
    assert.deepEqual(ctuLoadedSources(out), ['ast/p/new.c']);
  });

  it('says why the index needs a rebuild', () => {
    const text = staleCtuText({
      dir: '/p/.csa-ctu',
      clangVersion: 'Homebrew clang version 23.1.7',
      stale: { builtWith: 'Homebrew clang version 19.1.7', loadError: 'unable to load precompiled file' },
      loadErrors: 1,
      failedImports: 18,
    });
    assert.match(text, /built with Homebrew clang version 19\.1\.7\. This clang \(Homebrew clang version 23\.1\.7\) can't load/);
    assert.match(text, /18 calls into other files were not imported/);
    assert.match(text, /Rebuild the CTU index with this clang\.$/);
    assert.match(staleCtuText({ dir: 'd', loadErrors: 0, failedImports: 0 }), /a CTU run would import nothing/);
  });

  it('names what a newer clang has in place of a checker it dropped', () => {
    const known = ['core.DivideZero', 'security.VAList', 'unix.cstring.BufferOverlap', 'optin.taint.TaintPropagation'];
    assert.deepEqual(checkerReplacements('valist', known), ['security.VAList']);
    assert.deepEqual(checkerReplacements('valist.Uninitialized', known), ['security.VAList']);
    assert.deepEqual(checkerReplacements('alpha.unix.cstring.BufferOverlap', known), ['unix.cstring.BufferOverlap']);
    assert.deepEqual(checkerReplacements('alpha.security.taint.TaintPropagation', known), ['optin.taint.TaintPropagation']);
    assert.deepEqual(checkerReplacements('nosuch.Thing', known), []);
    // A clang that still has the package does not get the rename suggested.
    assert.deepEqual(checkerReplacements('valist', ['valist.Uninitialized']), []);
    assert.match(unknownCheckerText('valist', known, 'Homebrew clang version 23.1.7'), /has no 'valist': it is 'security\.VAList' now/);
    assert.match(unknownCheckerText('nosuch.Thing', known), /Take it out of the checker list/);
  });
});

describe('checkers this clang does not have', () => {
  const known = new Set(['core.DivideZero', 'core.NullDereference', 'unix.Stream', 'security.VAList', 'debug.Stats']);

  it('knows a checker or a package of this clang', () => {
    assert.equal(isKnownChecker('core', known), true);
    assert.equal(isKnownChecker('core.DivideZero', known), true);
    assert.equal(isKnownChecker('alpha.unix.Stream', known), false);
    assert.equal(isKnownChecker('cor', known), false);
  });

  it('leaves them out of a run, unless a plugin brings checkers of its own', () => {
    assert.deepEqual(splitCheckers(['core', 'alpha.unix.Stream', 'valist', 'debug.Stats'], known), { run: ['core', 'debug.Stats'], leftOut: ['alpha.unix.Stream', 'valist'] });
    assert.deepEqual(splitCheckers(['core', 'demo.PacketSource'], known, { cc1Args: ['-load', '/p/libdemo.so'] }), { run: ['core', 'demo.PacketSource'], leftOut: [] });
    assert.equal(loadsPlugin({ extraArgs: ['-fplugin=/p/libdemo.so'] }), true);
    assert.equal(loadsPlugin({ cc1Args: ['-analyzer-max-loop', '8'] }), false);
    // clang's lists could not be read: everything goes to clang, which says what it doesn't know.
    assert.deepEqual(splitCheckers(['core', 'nosuch'], undefined), { run: ['core', 'nosuch'], leftOut: [] });
  });

  it('says what was left out, and what this clang has instead', () => {
    const a = leftOutAlert(['alpha.unix.Stream', 'alpha.core.CastSize'], [...known], 'Homebrew clang version 23.1.7');
    assert.equal(a.level, 'warning');
    assert.equal(a.action, 'fixCheckers');
    assert.equal(a.actionLabel, 'Update the checker list');
    assert.deepEqual(a.checkerFix, { remove: ['alpha.unix.Stream', 'alpha.core.CastSize'], add: ['unix.Stream'] });
    assert.equal(
      a.text,
      'This clang (Homebrew clang version 23.1.7) has no alpha.unix.Stream or alpha.core.CastSize, so they were left out of the run. For alpha.unix.Stream this clang has unix.Stream.',
    );
    const b = leftOutAlert(['alpha.core.CastSize'], [...known]);
    assert.equal(b.actionLabel, 'Remove from the checker list');
    assert.match(b.text, /^This clang has no alpha\.core\.CastSize, so it was left out of the run\.$/);
  });

  it('takes them out of the saved lists, with what this clang has in their place', () => {
    const opts = {
      defaults: { checkers: ['core', 'alpha.unix.Stream'] },
      files: { 'a.c': { checkers: ['alpha.core.CastSize', 'unix.Stream'] }, 'b.c': { checkers: ['core'] }, 'c.c': { analyzerConfig: { ipa: 'none' } } },
    };
    assert.deepEqual(replaceCheckers(opts, ['alpha.unix.Stream', 'alpha.core.CastSize'], ['unix.Stream']), ['defaults', 'a.c']);
    assert.deepEqual(opts.defaults.checkers, ['core', 'unix.Stream']);
    assert.deepEqual(opts.files['a.c'].checkers, ['unix.Stream']);
    assert.deepEqual(opts.files['b.c'].checkers, ['core']);
  });

  it('runs a list with a checker clang does not have, and names it', async () => {
    const fo = { analyzerConfig: {}, cc1Args: [], extraArgs: [], checkers: ['core', 'alpha.core.NoSuchChecker'] };
    const tu = await runner.analyzeTu(path.join(fixtures, 'sample.c'), fo);
    assert.deepEqual(tu.leftOut, ['alpha.core.NoSuchChecker']);
    assert.doesNotMatch(tu.stderr, /no analyzer checkers or packages are associated/);
    assert.ok(tu.args.some((x) => x === '-analyzer-checker=core'), tu.args.join(' '));
    const eg = await runner.runExplodedGraph(path.join(fixtures, 'sample.c'), 'deref', false, fo, ['debug.Stats'], undefined, false);
    assert.deepEqual(eg.leftOut, ['alpha.core.NoSuchChecker']);
    assert.equal(eg.code, 0);
    // Every checker known: nothing to name.
    const ok = await runner.analyzeTu(path.join(fixtures, 'sample.c'), { ...fo, checkers: ['core'] });
    assert.equal(ok.leftOut, undefined);
  });
});

describe('calls in the exploded graph', () => {
  const cxx = () => path.join(fixtures, 'cxx.cpp');
  type Calls = EGraphCalls & { g: ReturnType<typeof parseExplodedGraphDot>; reports: number; loaded: string[] };

  /** The frames and call sites of one function of cxx.cpp, as the extension computes them. */
  async function callsOf(t: TestContext, fn: string, ctuDir?: string): Promise<Calls | undefined> {
    const fileOptions = ctuDir
      ? { analyzerConfig: { 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': ctuDir, 'display-ctu-progress': 'true' }, cc1Args: [], extraArgs: [] }
      : undefined;
    const r = await runner.runExplodedGraph(cxx(), fn, false, fileOptions);
    const dot = egraphOrSkip(t, r);
    if (!dot) return undefined;
    const g = parseExplodedGraphDot(dot);
    assert.equal(g.nodes.filter((n) => n.raw).length, 0, `${fn}: every node label parses`);
    const loaded = ctuLoadedSources(r.stderr);
    const calls = egraphCalls(g, { top: fn.replace(/\(.*$/, ''), foreign: (f) => isCtuSource(f, r.cwd, loaded) });
    return { ...calls, g, loaded, reports: parseClangDiagnostics(r.stderr).filter((d) => d.checker === 'core.DivideZero').length };
  }
  const names = (c: EGraphCalls) => c.frames.map(frameName);
  const site = (c: EGraphCalls, text: RegExp) => {
    const s = c.sites.find((x) => text.test(x.text));
    assert.ok(s, `no call site ${text} in ${c.sites.map((x) => x.text).join(' | ')}`);
    return s;
  };

  it('puts every node in a frame, and frames in a tree', async (t) => {
    for (const fn of ['virtual_known()', 'heap_object()', 'dtor_writes()', 'lambda_capture(int)']) {
      const c = await callsOf(t, fn);
      if (!c) return;
      assert.equal(names(c)[0], fn.replace(/\(.*$/, ''));
      assert.ok(c.g.nodes.every((n) => c.nodeFrame[n.id] !== undefined), `${fn}: a node without a frame`);
      assert.equal(c.frames.reduce((a, f) => a + f.nodes, 0), c.g.nodes.length);
      for (const f of c.frames.slice(1)) {
        const parent = c.frames[f.parent!];
        assert.ok(parent && parent.id < f.id && f.depth === parent.depth + 1, `${fn}: frame ${f.id}`);
        assert.ok(f.enters.length > 0 && f.call, `${fn}: frame ${f.id} has no CallEnter`);
      }
    }
  });

  it('names inlined C++ calls: constructors, methods in headers, lambdas, templates, destructors', async (t) => {
    const known = await callsOf(t, 'virtual_known()');
    if (!known) return;
    assert.ok(names(known).includes('geo::Square::Square') && names(known).includes('geo::Square::per_side'), names(known).join(', '));
    const perSide = known.frames.find((f) => f.callee === 'geo::Square::per_side')!;
    assert.match(perSide.body?.file ?? '', /cxx\.h$/);
    assert.equal(perSide.foreign, undefined, 'a header of this translation unit is not CTU');
    assert.equal(known.reports, 1);
    assert.deepEqual([site(known, /per_side/).inlined.length, site(known, /per_side/).opaque.length], [1, 0]);

    const lambda = await callsOf(t, 'lambda_capture(int)');
    assert.ok(names(lambda!).some((n) => /operator\(\)/.test(n)), names(lambda!).join(', '));
    const tmpl = await callsOf(t, 'template_int()');
    assert.ok(names(tmpl!).some((n) => /^half_of/.test(n)), names(tmpl!).join(', '));
    const dtor = await callsOf(t, 'dtor_writes()');
    const d = dtor!.frames.find((f) => f.callee === 'Guard::~Guard');
    assert.equal(d?.call?.kind, 'destructor');
    assert.equal(dtor!.reports, 1, 'the write in the destructor is seen');
  });

  it('names the constructor of a class clang printed as a type', () => {
    assert.equal(constructorOf('Polygon'), 'Polygon::Polygon');
    assert.equal(constructorOf('struct Polygon'), 'Polygon::Polygon');
    assert.equal(constructorOf('geo::Shape'), 'geo::Shape::Shape');
    assert.equal(constructorOf('Box<int>'), 'Box<int>::Box');
    assert.equal(constructorOf('ns::Box<std::pair<int, a::b>>'), 'ns::Box<std::pair<int, a::b>>::Box');
    assert.equal(constructorOf('Outer<int>::Inner'), 'Outer<int>::Inner::Inner');
    assert.equal(constructorOf('(lambda at x.cpp:3:5)'), undefined);
  });

  it('nests the box of a call made inside an inlined call', async (t) => {
    const c = await callsOf(t, 'heap_object()');
    if (!c) return;
    const ctor = c.frames.find((f) => f.callee === 'geo::Square::Square')!;
    const base = c.frames.find((f) => f.parent === ctor.id)!;
    assert.ok(base, 'the base class constructor is a frame inside the constructor');
    // Shape's constructor is implicit: no expression inside it, so no state prints its stack with
    // the environment. The objects under construction name it, and so does the base initializer.
    assert.equal(frameName(base), 'geo::Shape::Shape');
    assert.equal(frameLabel(base).split('  ·  ')[0], 'geo::Shape::Shape()');
    const top = { top: 'heap_object' };
    const strip = (keep: 'stack' | 'initializer' | 'neither') => ({
      ...c.g,
      nodes: c.g.nodes.map((n) => ({
        ...n,
        state: keep === 'stack' || !n.state ? n.state : { ...(n.state as object), constructing_objects: null },
        points: keep === 'initializer' ? n.points : n.points.map((p) => (p.kind === 'PostInitializer' ? { ...p, type: undefined } : p)),
      })),
    });
    const baseIn = (g: typeof c.g) => {
      const x = egraphCalls(g, top);
      return x.frames.find((f) => f.parent === x.frames.find((y) => y.callee === 'geo::Square::Square')!.id)!;
    };
    assert.equal(frameName(baseIn(strip('stack'))), 'geo::Shape::Shape', 'from the stack printed with the objects under construction');
    assert.equal(frameName(baseIn(strip('initializer'))), 'Shape::Shape', 'from the PostInitializer of the base, which has the type as the source writes it');
    assert.equal(frameName(baseIn(strip('neither'))), '(constructor)', 'in brackets: not a function named constructor');
    assert.equal(frameLabel(baseIn(strip('neither'))).split('  ·  ')[0], '(constructor)');
    const dot = egraphToDot(c.g, 4, c);
    const inner = dot.indexOf(`subgraph cluster_f${base.id} `);
    const outer = dot.indexOf(`subgraph cluster_f${ctor.id} `);
    assert.ok(outer >= 0 && inner > outer);
    assert.doesNotMatch(dot.slice(outer, inner), /^\s*\}$/m, 'the inner box opens before the outer one closes');
    assert.match(frameLabel(ctor), /^geo::Square::Square\(\) {2}· {2}cxx\.h:\d+$/);
    const svg = layout(dot);
    assert.match(svg, new RegExp(`id="egf(-|&#45;)${ctor.id}" class="cluster"`));
    assert.doesNotMatch(egraphToDot(c.g), /subgraph/, 'no boxes without the calls');
    // Green inside an inlined call, amber where a call was not inlined, as the Calls list tags them.
    const fillOf = (id: string) => new RegExp(`^\\s*${id} \\[.*fillcolor="(#\\w+)"\\];$`, 'm').exec(dot)?.[1];
    const opaque = new Set(c.sites.flatMap((x) => x.opaque));
    const plain = c.g.nodes.filter((n) => !n.hasReport && !n.isSink && !opaque.has(n.id));
    assert.equal(fillOf(plain.find((n) => c.nodeFrame[n.id] === ctor.id)!.id), EG_FILL.inlined);
    assert.equal(fillOf(plain.find((n) => !c.nodeFrame[n.id])!.id), EG_FILL.plain);
    assert.equal(fillOf(c.sites.find((x) => x.kind === 'CXXNewExpr')!.opaque[0]), EG_FILL.opaque);
    assert.doesNotMatch(egraphToDot(c.g), new RegExp(`${EG_FILL.inlined}|${EG_FILL.opaque}`), 'no call colours without the calls');
  });

  it('tells calls that were not inlined from inlined ones', async (t) => {
    const unknown = await callsOf(t, 'via_unknown_pointer(int (*)(int), int)');
    if (!unknown) return;
    assert.equal(unknown.frames.length, 1);
    const fnCall = site(unknown, /^fn\(x\)$/);
    assert.deepEqual([fnCall.inlined.length, fnCall.opaque.length], [0, 1]);
    assert.equal(unknown.reports, 0, 'the result is unknown: no division by zero');
    assert.ok(unknown.g.nodes.some((n) => n.id === fnCall.opaque[0]));

    const knownPtr = await callsOf(t, 'via_known_pointer()');
    assert.deepEqual(names(knownPtr!), ['via_known_pointer', 'twice']);
    assert.equal(knownPtr!.reports, 1);

    // The dynamic type of the reference is unknown: clang either doesn't inline
    // sides() or splits the path (inlined on one side, not on the other).
    const virt = await callsOf(t, 'virtual_unknown(const geo::Shape &)');
    assert.ok(site(virt!, /sides\(\)/).opaque.length >= 1);

    const alloc = await callsOf(t, 'heap_object()');
    assert.equal(site(alloc!, /Square/).kind === 'CXXNewExpr' || alloc!.sites.some((x) => x.kind === 'CXXNewExpr'), true);
  });

  it('without CTU, a callee in another file is not inlined', async (t) => {
    const c = await callsOf(t, 'cross_tu(int)');
    if (!c) return;
    assert.equal(c.frames.length, 1);
    assert.deepEqual([site(c, /scale/).inlined.length, site(c, /scale/).opaque.length], [0, 1]);
    assert.equal(c.reports, 0);
  });

  it('with CTU, marks the calls whose body came from another translation unit', async (t) => {
    const ctuDir = path.join(work, 'ctu-calls');
    const res = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: path.join(work, 'compile_commands.json'), ctuDir, jobs: 2 });
    if (res.toolMissing) {
      t.skip(`set CSA_EXTDEF: ${res.toolMissing}`);
      return;
    }
    assert.deepEqual(res.failures, []);
    const c = await callsOf(t, 'cross_tu(int)', ctuDir);
    if (!c) return;
    assert.ok(c.loaded.some((f) => /cxx_util\.cpp$/.test(f)), c.loaded.join(', '));
    const scale = c.frames.find((f) => f.callee === 'geo::scale')!;
    assert.ok(scale, names(c).join(', '));
    assert.equal(scale.foreign, true);
    assert.match(scale.body?.file ?? '', /cxx_util\.cpp$/);
    assert.match(scale.call?.loc?.file ?? '', /cxx\.cpp$/);
    // Too large for CTU's first phase: evaluated conservatively there, inlined in the second.
    assert.deepEqual([site(c, /scale/).inlined.length, site(c, /scale/).opaque.length], [1, 1]);
    assert.equal(c.reports, 1, 'the division by zero needs the body of scale()');
    assert.match(frameLabel(scale), /^geo::scale\(\) {2}· {2}cxx_util\.cpp:\d+ {2}· {2}CTU$/);
    const dot = egraphToDot(c.g, 4, c);
    assert.match(dot, new RegExp(`subgraph cluster_f${scale.id} \\{\\n[^\\n]*color="#d9822b"`));
    assert.match(layout(dot), new RegExp(`id="egf(-|&#45;)${scale.id}" class="cluster"`));

    const method = await callsOf(t, 'cross_tu_method()', ctuDir);
    const byName = Object.fromEntries(method!.frames.map((f) => [frameName(f), f.foreign === true]));
    assert.deepEqual([byName['Counter::step'], byName['Counter::value']], [true, false], 'step() is in cxx_util.cpp, value() in the header');
    assert.equal(method!.reports, 1);

    const virt = await callsOf(t, 'cross_tu_virtual()', ctuDir);
    assert.ok(virt!.frames.some((f) => f.callee === 'geo::Polygon::Polygon' && f.foreign));
    assert.ok(virt!.frames.some((f) => f.callee === 'geo::Polygon::sides' && f.foreign));
    assert.equal(virt!.reports, 1);
  });

  it('reads which ASTs CTU loaded', () => {
    const out = 'CTU loaded AST file: /p/.csa-ctu/ast/p/src/table.c.ast\nwarning: x\nCTU loaded AST file: /p/.csa-ctu/ast/p/lib/util.cpp.ast\n';
    const loaded = ctuLoadedSources(out);
    assert.deepEqual(loaded, ['/p/.csa-ctu/ast/p/src/table.c', '/p/.csa-ctu/ast/p/lib/util.cpp']);
    assert.equal(isCtuSource('/p/src/table.c', '/p', loaded), true);
    assert.equal(isCtuSource('src/table.c', '/p', loaded), true);
    assert.equal(isCtuSource('/p/src/report.c', '/p', loaded), false);
    assert.equal(isCtuSource('/p/src/table.c', '/p', []), false);
  });

  it('reads what clang printed behind a progress line that has no end yet', () => {
    // -analyzer-display-progress: the line of a function ends only when clang is done with it.
    const out = [
      'ANALYZE (Syntax): /p/a.cpp f(int) : 0.0 ms',
      'ANALYZE (Syntax): /p/a.cpp g(int) : 0.1 ms',
      'ANALYZE (Path,  Inline_Regular): /p/a.cpp g(int)CTU loaded AST file: ast/p/lib1.cpp.ast',
      'CTU loaded AST file: ast/p/lib2.cpp.ast',
      ' : 60.5 ms',
      'ANALYZE (Path,  Inline_Regular): /p/a.cpp f(int)/p/lib2.cpp:14:9: error: cannot import unsupported AST node CXXParenListInitExpr',
      '   14 |   Pair p(a, 0);',
      ' : 2.5 ms',
      "ANALYZE (Path,  Inline_Regular): /p/a.cpp h()error: error opening 'externalDefMap.txt': required by the CrossTU functionality",
      '',
    ].join('\n');
    assert.deepEqual(ctuLoadedSources(out), ['ast/p/lib1.cpp', 'ast/p/lib2.cpp'], 'the first one of a function too');
    assert.deepEqual(progressLines(out).slice(2, 8), [
      'ANALYZE (Path,  Inline_Regular): /p/a.cpp g(int) : 60.5 ms',
      'CTU loaded AST file: ast/p/lib1.cpp.ast',
      'CTU loaded AST file: ast/p/lib2.cpp.ast',
      'ANALYZE (Path,  Inline_Regular): /p/a.cpp f(int) : 2.5 ms',
      '/p/lib2.cpp:14:9: error: cannot import unsupported AST node CXXParenListInitExpr',
      '   14 |   Pair p(a, 0);',
    ]);
    assert.deepEqual(ctuImportErrors(parseClangDiagnostics(out)), [{ node: 'CXXParenListInitExpr', file: '/p/lib2.cpp', line: 14, column: 9, count: 1 }]);
    assert.deepEqual([analysisTimeMs(out, 'g(int)'), analysisTimeMs(out, 'f(int)')], [60.5, 2.5]);
    // h() has no complete line (no syntax pass named it): its line stays as it is.
    assert.deepEqual(unlocatedErrors(out), []);
    const named = out.replace('ANALYZE (Syntax): /p/a.cpp g(int) : 0.1 ms', 'ANALYZE (Syntax): /p/a.cpp g(int) : 0.1 ms\nANALYZE (Syntax): /p/a.cpp h() : 0.0 ms');
    assert.deepEqual(unlocatedErrors(named), [{ message: "error opening 'externalDefMap.txt': required by the CrossTU functionality", count: 1 }]);
    // Output without progress lines is left alone.
    assert.deepEqual(progressLines('a\nb : 1.0 ms\n'), ['a', 'b : 1.0 ms', '']);
  });
});

describe('why a call was not inlined', () => {
  const gapsDir = path.join(root, 'test', 'fixtures', 'gaps');
  let gapRunner: ClangRunner;
  let gapsDb: string;
  let index: CtuIndex | undefined;
  let ctuDir: string;

  before(async () => {
    const dir = fs.mkdtempSync(path.join(work, 'gaps-'));
    gapsDb = path.join(dir, 'compile_commands.json');
    const std: Record<string, string> = { 'main.cpp': 'c++20', 'lib.cpp': 'c++20', 'old.cpp': 'c++14', 'stl.cpp': 'c++17' };
    fs.writeFileSync(gapsDb, JSON.stringify(Object.entries(std).map(([f, s]) => ({ directory: gapsDir, file: f, arguments: ['c++', `-std=${s}`, '-c', f] }))));
    gapRunner = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: gapsDb, workspaceRoots: [dir], timeoutMs: 60_000 });
    ctuDir = path.join(dir, 'ctu');
    const res = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: gapsDb, ctuDir, jobs: 2 });
    index = res.toolMissing ? undefined : readCtuIndex(ctuDir);
  });
  after(() => gapRunner?.dispose());

  interface Explained {
    reasons: CallReason[];
    div0: number;
    stderr: string;
    inlined: number;
  }
  /** One function of the gaps fixtures, explained the way the extension does it. */
  async function explain(t: TestContext, name: string, fn: string, config: Record<string, string> = {}, withIndex = true): Promise<Explained | undefined> {
    const file = path.join(gapsDir, name);
    const r = await gapRunner.runExplodedGraph(file, fn, false, { analyzerConfig: config, cc1Args: [], extraArgs: [] });
    const dot = egraphOrSkip(t, r);
    if (!dot) return undefined;
    const g = parseExplodedGraphDot(dot);
    const loaded = ctuLoadedSources(r.stderr);
    const calls = egraphCalls(g, { top: fn.replace(/\(.*$/, ''), foreign: (f) => isCtuSource(f, r.cwd, loaded) });
    const all = parseClangDiagnostics(r.stderr);
    const cfg = { clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: gapsDb, workspaceRoots: [gapsDir], timeoutMs: 60_000 };
    const self = compileFlagsFor(cfg, file);
    const reasons = explainCalls(calls.sites, {
      top: fn.replace(/\(.*$/, ''),
      frames: calls.frames,
      edges: parseCallGraphDump(text(await gapRunner.runDebugChecker(file, 'debug.DumpCallGraph'))).edges,
      bodies: parseAnalyzedFunctions(text(await gapRunner.listFunctions(file))),
      config,
      cxx: isCxxUnit(file, self.flags),
      ctu: {
        on: config['experimental-enable-naive-ctu-analysis'] === 'true',
        dir: withIndex ? ctuDir : undefined,
        index: withIndex ? index : undefined,
        loaded,
        importErrors: ctuImportErrors(all),
        mismatch: (source) => compileMismatch({ file, flags: self.flags }, { file: source, flags: compileFlagsFor(cfg, source).flags }, 18),
      },
    });
    assert.deepEqual(compileErrors(all), [], 'an import error is not a compile error');
    assert.ok(!groupReports(all).some((x) => /cannot import/.test(x.message)), 'nor a report');
    return {
      reasons: Object.values(reasons),
      div0: all.filter((d) => d.checker === 'core.DivideZero').length,
      stderr: r.stderr,
      inlined: calls.frames.length - 1,
    };
  }
  const ctuOn = () => ({ 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': ctuDir, 'display-ctu-progress': 'true' });
  const needIndex = (t: TestContext) => {
    if (!index) t.skip('set CSA_EXTDEF to build a CTU index');
    return !!index;
  };

  it('splits qualified C++ names', () => {
    assert.deepEqual(nameParts('std::vector<int>::operator[]'), ['std', 'vector<int>', 'operator[]']);
    assert.deepEqual(nameParts('std::map<int, std::pair<int, int>>::at'), ['std', 'map<int, std::pair<int, int>>', 'at']);
    assert.deepEqual(nameParts('lambda_capture(int)::(anonymous class)::operator()'), ['lambda_capture(int)', '(anonymous class)', 'operator()']);
    assert.deepEqual(nameParts('P::operator<=>'), ['P', 'operator<=>']);
    assert.equal(plainName('std::map<int, int>::operator[]'), 'std::map::operator[]');
    assert.equal(plainName('geo::scale'), 'geo::scale');
    assert.equal(calleeText('geo::scale(mode)'), 'geo::scale');
    assert.equal(calleeText('puts("a) (b")'), 'puts');
    assert.equal(calleeText('table[i](f(x), 2)'), 'table[i]');
    assert.deepEqual(
      splitCallGraphNames(' operator new std::map<int, int>::operator[] f(int)::(anonymous class)::operator() X::operator bool geo::Square::Square P::operator<=> a::b '),
      ['operator new', 'std::map<int, int>::operator[]', 'f(int)::(anonymous class)::operator()', 'X::operator bool', 'geo::Square::Square', 'P::operator<=>', 'a::b'],
    );
    const cg = parseCallGraphDump('  Function: map_at calls: std::map<int, int>::operator[] operator delete[] \n');
    assert.deepEqual(cg.edges.map((e) => e.callee), ['std::map<int, int>::operator[]', 'operator delete[]']);
  });

  it('names the callee of a call from the call graph', () => {
    const edges = [
      { caller: 'f', callee: 'geo::scale' },
      { caller: 'f', callee: 'Counter::step' },
      { caller: 'f', callee: 'std::vector<int>::vector' },
      { caller: 'f', callee: 'std::allocator<int>::allocator' },
      { caller: 'f', callee: 'std::vector<int>::operator[]' },
      { caller: 'g', callee: 'A::A' },
      { caller: 'g', callee: 'B::B' },
    ];
    const callee = (kind: string, callText: string, caller = 'f') => resolveCallee({ kind, text: callText }, caller, edges);
    assert.equal(callee('CallExpr', 'geo::scale(mode)').name, 'geo::scale');
    assert.equal(callee('CallExpr', 'scale(mode)').name, 'geo::scale', 'unqualified inside the namespace');
    assert.equal(callee('CXXMemberCallExpr', 'c.step()').name, 'Counter::step');
    assert.equal(callee('CXXMemberCallExpr', 'this->c->step()').name, 'Counter::step');
    assert.equal(callee('CXXOperatorCallExpr', 'v[5]').name, 'std::vector<int>::operator[]');
    assert.equal(callee('CXXConstructExpr', '3').name, 'std::vector<int>::vector', "the container's, not its allocator's");
    assert.deepEqual(callee('CXXConstructExpr', '', 'g').candidates, ['A::A', 'B::B']);
    assert.deepEqual(callee('CallExpr', 'fn(x)'), { name: undefined, direct: false }, 'a variable, not a function');
    assert.equal(callee('CallExpr', '(*table[i])(x)').direct, false);
    assert.equal(callee('destructor', 'Guard::~Guard').name, 'Guard::~Guard');
    assert.equal(callee('CXXNewExpr', 'new int').name, 'operator new');
    assert.equal(callee('CallExpr', '__builtin_expect(x, 0)').name, '__builtin_expect');
  });

  it('reads function names and files back from a CTU index', () => {
    assert.equal(usrName('13:c:@F@maybe_null'), 'maybe_null');
    assert.equal(usrName('c:@N@geo@F@scale#I#'), 'geo::scale');
    assert.equal(usrName('c:@N@geo@S@Polygon@F@sides#1'), 'geo::Polygon::sides');
    assert.equal(usrName('c:@N@geo@S@Polygon@F@Polygon#I#'), 'geo::Polygon::Polygon');
    assert.equal(usrName('c:@S@P@F@operator<=>#&1$@S@P#1'), 'P::operator<=>');
    assert.equal(usrName('c:@ST>1#T@Box@F@get#'), 'Box::get');
    assert.equal(usrName('c:util.c@F@helper'), 'helper');
    assert.equal(usrName('c:@aN@F@hidden#'), '(anonymous namespace)::hidden');
    assert.equal(usrName('c:@counter'), undefined, 'a variable');
    const idx = parseCtuIndex('20:c:@N@geo@F@scale#I# ast/p/src/util.cpp.ast\n22:c:@N@geo@F@scale#I#I# ast/p/src/util.cpp.ast\n20:c:@F@variadic_fn#I.# ast/p/lib.cpp.ast\n9:c:@count ast/p/x.c.ast\n');
    assert.deepEqual(idx.find('geo::scale').map((d) => d.source), ['/p/src/util.cpp', '/p/src/util.cpp']);
    assert.equal(idx.find('variadic_fn')[0].variadic, true);
    assert.equal(idx.find('geo::scale')[0].variadic, undefined);
    assert.deepEqual(idx.find('scale'), []);
  });

  it('compares two compile commands the way CTU does', () => {
    const unit = (file: string, ...flags: string[]) => ({ file, flags });
    assert.equal(compileMismatch(unit('/p/a.cpp', '-std=c++20'), unit('/p/b.cpp', '-std=c++14'))?.kind, 'ctu-dialect');
    assert.match(compileMismatch(unit('/p/a.cpp', '-std=c++20'), unit('/p/b.cpp', '-std=c++14'))!.text, /^b\.cpp is compiled with -std=c\+\+14, this file with -std=c\+\+20/);
    assert.equal(compileMismatch(unit('/p/a.cpp', '-std=gnu++17'), unit('/p/b.cpp', '-std=c++1z')), undefined, 'same level');
    assert.equal(compileMismatch(unit('/p/a.cpp', '-std=c++23'), unit('/p/b.cpp', '-std=c++20')), undefined, 'clang compares up to C++20');
    assert.equal(compileMismatch(unit('/p/a.cpp'), unit('/p/b.cpp', '-std=c++17'), 18), undefined, "clang 18's default is C++17");
    assert.equal(compileMismatch(unit('/p/a.cpp'), unit('/p/b.cpp', '-std=c++17'), 15)?.kind, 'ctu-dialect', "clang 15's is C++14");
    assert.equal(compileMismatch(unit('/p/a.c'), unit('/p/b.cpp'))?.kind, 'ctu-language');
    assert.equal(compileMismatch(unit('/p/a.c', '-std=c99'), unit('/p/b.c', '-std=gnu11')), undefined, 'C standards may differ');
    assert.equal(compileMismatch(unit('/p/a.c', '--target=arm-none-eabi'), unit('/p/b.c'))?.kind, 'ctu-target');
    assert.equal(compileMismatch(unit('/p/a.h', '-x', 'c++'), unit('/p/b.c'))?.kind, 'ctu-language');
  });

  it("reads CTU's import failures, which are neither compile errors nor reports", () => {
    const out =
      'CTU loaded AST file: ast/p/lib.cpp.ast\n' +
      '/p/lib.cpp:21:33: error: cannot import unsupported AST node CXXParenListInitExpr\n' +
      '/usr/include/c++/13/compare:455:15: error: cannot import unsupported AST node Concept\n' +
      '/p/lib.cpp:21:33: error: cannot import unsupported AST node CXXParenListInitExpr\n' +
      'main.cpp:6:31: warning: Division by zero [core.DivideZero]\n' +
      'main.cpp:9:3: error: use of undeclared identifier \'x\'\n';
    const diags = parseClangDiagnostics(out);
    assert.deepEqual(ctuImportErrors(diags), [
      { node: 'CXXParenListInitExpr', file: '/p/lib.cpp', line: 21, column: 33, count: 2 },
      { node: 'Concept', file: '/usr/include/c++/13/compare', line: 455, column: 15, count: 1 },
    ]);
    assert.deepEqual(compileErrors(diags).map((d) => d.message), ["use of undeclared identifier 'x'"]);
    assert.deepEqual(groupReports(diags).map((x) => x.message), ['Division by zero', "use of undeclared identifier 'x'"]);
  });

  it('without CTU: no body here, or a body the index knows', async (t) => {
    const noIndex = await explain(t, 'main.cpp', 't_plain(int)', {}, false);
    if (!noIndex) return;
    assert.deepEqual(noIndex.reasons.map((r) => [r.kind, r.callee, r.action]), [['no-body', 'plain_fn', 'buildCtu']]);
    if (!needIndex(t)) return;
    const off = await explain(t, 'main.cpp', 't_plain(int)');
    assert.equal(off!.reasons[0].kind, 'ctu-off');
    assert.match(off!.reasons[0].text, /^its body is in lib\.cpp; CTU is off/);
    assert.deepEqual(off!.reasons[0].fixes, [
      { option: 'experimental-enable-naive-ctu-analysis', value: 'true' },
      { option: 'ctu-dir', value: ctuDir },
    ]);
    // The fix does it.
    const on = await explain(t, 'main.cpp', 't_plain(int)', ctuOn());
    assert.deepEqual([on!.reasons.length, on!.inlined, on!.div0], [0, 1, 1]);
    const nowhere = await explain(t, 'main.cpp', 't_nowhere(int)', ctuOn());
    assert.deepEqual(nowhere!.reasons.map((r) => [r.kind, r.callee, r.action]), [['no-body', 'nowhere_fn', undefined]]);
    assert.match(nowhere!.reasons[0].text, /the CTU index/);
  });

  it("with CTU: the first phase's size limit, variadic functions, the import threshold", async (t) => {
    if (!needIndex(t)) return;
    const big = await explain(t, 'main.cpp', 't_big(int)', ctuOn());
    if (!big) return;
    assert.deepEqual(big.reasons.map((r) => [r.kind, r.info, r.fixes]), [['ctu-phase1', true, [{ option: 'ctu-phase1-inlining', value: 'all' }]]]);
    const all = await explain(t, 'main.cpp', 't_big(int)', { ...ctuOn(), 'ctu-phase1-inlining': 'all' });
    assert.deepEqual(all!.reasons, [], 'with the fix nothing is left out');

    const variadic = await explain(t, 'main.cpp', 't_variadic(int)', ctuOn());
    assert.deepEqual(variadic!.reasons.map((r) => [r.kind, r.callee, r.fixes]), [['variadic', 'variadic_fn', undefined]]);
    assert.equal(variadic!.div0, 0);

    const none = await explain(t, 'main.cpp', 't_plain(int)', { ...ctuOn(), 'ctu-import-cpp-threshold': '0' });
    assert.deepEqual(none!.reasons.map((r) => [r.kind, r.fixes]), [['ctu-threshold', [{ option: 'ctu-import-cpp-threshold', value: '32' }]]]);
    assert.doesNotMatch(none!.stderr, /CTU loaded AST file/);
  });

  it('with CTU: a callee compiled with another C++ standard is not imported, silently', async (t) => {
    if (!needIndex(t)) return;
    const old = await explain(t, 'main.cpp', 't_old(int)', ctuOn());
    if (!old) return;
    assert.match(old.stderr, /CTU loaded AST file: .*old\.cpp\.ast/, 'clang loads the AST');
    assert.equal(parseClangDiagnostics(old.stderr).filter((d) => d.severity !== 'note' && !/Path diagnostic report/.test(d.message)).length, 0, 'and says nothing');
    assert.deepEqual([old.inlined, old.div0], [0, 0]);
    assert.deepEqual(old.reasons.map((r) => [r.kind, r.callee]), [['ctu-dialect', 'old_fn']]);
    assert.match(old.reasons[0].text, /^old\.cpp is compiled with -std=c\+\+14, this file with -std=c\+\+20/);
  });

  it("with CTU: what clang's ASTImporter can't import", async (t) => {
    if (!needIndex(t)) return;
    for (const [fn, callee] of [['t_paren_init(int)', 'paren_init_fn'], ['t_requires(int)', 'requires_fn']]) {
      const r = await explain(t, 'main.cpp', fn, ctuOn());
      if (!r) return;
      if (r.inlined) {
        // This clang's importer knows the node: nothing to explain.
        assert.deepEqual(r.reasons.filter((x) => !x.info), [], fn);
        continue;
      }
      assert.deepEqual(r.reasons.map((x) => [x.kind, x.callee]), [['ctu-import', callee]], fn);
      assert.match(r.reasons[0].text, /^CTU could not import its body from lib\.cpp: clang's ASTImporter doesn't support \w+/);
      assert.match(r.reasons[0].links?.[0].file ?? '', /lib\.cpp$/);
      assert.ok((r.reasons[0].links?.[0].line ?? 0) > 0);
    }
  });

  it('standard containers: not inlined until c++-container-inlining is on', async (t) => {
    const size = await explain(t, 'stl.cpp', 'vec_size(std::vector<int> &)', {}, false);
    if (!size) return;
    assert.deepEqual(size.reasons.map((r) => [r.kind, r.fixes]), [['container', [{ option: 'c++-container-inlining', value: 'true' }]]]);
    assert.match(size.reasons[0].callee ?? '', /^std::(__\w+::)?vector<int.*>::size$/);
    assert.equal(size.inlined, 0);
    const on = await explain(t, 'stl.cpp', 'vec_size(std::vector<int> &)', { 'c++-container-inlining': 'true' }, false);
    assert.ok(on!.inlined >= 1, 'with the fix size() is inlined');
    assert.ok(!on!.reasons.some((r) => r.kind === 'container'));

    const oob = await explain(t, 'stl.cpp', 'vec_oob()', {}, false);
    const kinds = oob!.reasons.map((r) => `${r.kind} ${plainName(r.callee ?? '').replace(/^std::__\w+::/, 'std::')}`);
    assert.ok(kinds.includes('container std::vector::operator[]'), kinds.join(' | '));
    assert.ok(kinds.includes('container std::vector::vector'), kinds.join(' | '));
  });

  it('the stack depth: names the cc1 flag, and the flag gets the call inlined', async (t) => {
    const x = await explain(t, 'main.cpp', 't_deep(int)', {}, false);
    if (!x) return;
    assert.deepEqual(x.reasons.map((r) => [r.kind, r.callee]), [['limits', 'deep_leaf']]);
    assert.match(x.reasons[0].text, /probably the stack depth: 6 calls deep here, and beyond -analyzer-inline-max-stack-depth 5 only small functions are inlined/);
    assert.deepEqual(x.reasons[0].fixes, [{ option: '-analyzer-inline-max-stack-depth', value: '10' }]);
    assert.deepEqual([x.inlined, x.div0], [5, 0]);
    // The fix does it. (As -analyzer-config clang rejects the name: "unknown analyzer-config".)
    const y = await explain(t, 'main.cpp', 't_deep(int)', { '-analyzer-inline-max-stack-depth': '10' }, false);
    assert.deepEqual([y!.reasons.length, y!.inlined, y!.div0], [0, 6, 1]);
  });

  it('same file: an unknown pointer, a virtual call that is split, operator new', async (t) => {
    const calls = async (fn: string) => {
      const file = path.join(fixtures, 'cxx.cpp');
      const r = await runner.runExplodedGraph(file, fn, false);
      const dot = egraphOrSkip(t, r);
      if (!dot) return undefined;
      const c = egraphCalls(parseExplodedGraphDot(dot), { top: fn.replace(/\(.*$/, '') });
      return Object.values(
        explainCalls(c.sites, {
          top: fn.replace(/\(.*$/, ''),
          frames: c.frames,
          edges: parseCallGraphDump(text(await runner.runDebugChecker(file, 'debug.DumpCallGraph'))).edges,
          bodies: parseAnalyzedFunctions(text(await runner.listFunctions(file))),
          config: {},
          cxx: true,
          ctu: { on: false, loaded: [], importErrors: [] },
        }),
      );
    };
    const ptr = await calls('via_unknown_pointer(int (*)(int), int)');
    if (!ptr) return;
    assert.deepEqual(ptr.map((r) => [r.kind, r.callee]), [['pointer', undefined]]);
    assert.deepEqual(await calls('via_known_pointer()'), []);
    const virt = await calls('virtual_unknown(const geo::Shape &)');
    assert.deepEqual(virt!.map((r) => [r.kind, r.info, r.callee]), [['bifurcated', true, 'geo::Shape::sides']]);
    const heap = await calls('heap_object()');
    assert.deepEqual(heap!.map((r) => [r.kind, r.info, r.callee]), [['allocator', true, 'operator new']]);
    const cross = await calls('cross_tu(int)');
    assert.deepEqual(cross!.map((r) => [r.kind, r.callee]), [['no-body', 'geo::scale']]);
  });
});

describe('the CTU import limit', () => {
  // examples/demo/src/ctu_limit.cpp calls into nine files; CTU loads ctu-import-cpp-threshold = 8 for one C++ file.
  const demo = path.join(root, 'examples', 'demo', 'src');
  const stage = (n: number) => `ctu_limit/stage${n}.cpp`;
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  let dir: string;
  let limitRunner: ClangRunner;
  let ctuDir: string;
  let db: string;
  let index: CtuIndex | undefined;

  const writeDb = (name: string, stages: number) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(['ctu_limit.cpp', ...upTo(stages).map(stage)].map((f) => ({ directory: demo, file: f, arguments: ['c++', '-std=c++17', '-c', f] }))));
    return file;
  };
  before(async () => {
    dir = fs.mkdtempSync(path.join(work, 'ctu-limit-'));
    db = writeDb('compile_commands.json', 9);
    limitRunner = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: db, workspaceRoots: [dir], timeoutMs: 60_000 });
    ctuDir = path.join(dir, 'ctu');
    const res = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: db, ctuDir, jobs: 2 });
    index = res.toolMissing ? undefined : readCtuIndex(ctuDir);
  });
  after(() => limitRunner?.dispose());

  /** ctu_limit() run and explained the way the panel does it, with the index in `at`. */
  async function limit(t: TestContext, config: Record<string, string> = {}, at = ctuDir) {
    if (!index) {
      t.skip('set CSA_EXTDEF to build a CTU index');
      return undefined;
    }
    const file = path.join(demo, 'ctu_limit.cpp');
    const fo = egraphRunOptions({ analyzerConfig: { 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': at, ...config }, cc1Args: [], extraArgs: [] });
    const r = await limitRunner.runExplodedGraph(file, 'ctu_limit(int)', false, fo);
    const dot = egraphOrSkip(t, r);
    if (!dot) return undefined;
    const loaded = ctuLoadedSources(r.stderr);
    const calls = egraphCalls(parseExplodedGraphDot(dot), { top: 'ctu_limit', foreign: (f) => isCtuSource(f, r.cwd, loaded) });
    const reasons = explainCalls(calls.sites, {
      top: 'ctu_limit',
      frames: calls.frames,
      edges: parseCallGraphDump(text(await limitRunner.runDebugChecker(file, 'debug.DumpCallGraph'))).edges,
      bodies: parseAnalyzedFunctions(text(await limitRunner.listFunctions(file))),
      config: fo.analyzerConfig,
      cxx: true,
      ctu: { on: true, dir: at, index: readCtuIndex(at), notIndexed: sourcesNotInIndex(at, db)?.length, loaded, importErrors: [] },
    });
    return {
      loaded: loaded.map((f) => path.basename(f)),
      imported: calls.frames.filter((f) => f.foreign).map(frameName),
      reasons: Object.values(reasons),
      div0: parseClangDiagnostics(r.stderr).filter((d) => d.checker === 'core.DivideZero').length,
      stderr: r.stderr,
    };
  }

  it('leaves out the ninth file at the default, and clang says nothing about it', async (t) => {
    const r = await limit(t);
    if (!r) return;
    assert.match(r.stderr, /ctu_limit\(int\)CTU loaded AST file: /, 'the first one follows the progress line');
    assert.deepEqual(r.loaded, upTo(8).map((n) => `stage${n}.cpp`));
    assert.deepEqual(r.imported, upTo(8).map((n) => `stage${n}`), 'every inlined stage is marked as CTU, the first too');
    assert.deepEqual(r.reasons.map((x) => [x.kind, x.callee, x.text, x.fixes]), [[
      'ctu-threshold',
      'stage9',
      'its body is in stage9.cpp, which CTU did not load: it had already loaded 8 translation units, the limit (ctu-import-cpp-threshold=8)',
      [{ option: 'ctu-import-cpp-threshold', value: '32' }],
    ]]);
    assert.equal(r.div0, 0, 'the divisor is unknown');
    assert.doesNotMatch(r.stderr, /stage9|threshold/);
  });

  it('finds the division by zero once the limit is 9', async (t) => {
    const r = await limit(t, { 'ctu-import-cpp-threshold': '9' });
    if (!r) return;
    assert.deepEqual([r.loaded.length, r.imported.length, r.reasons.length, r.div0], [9, 9, 0, 1]);
    const set = await limit(t, { 'ctu-import-cpp-threshold': '32' });
    assert.deepEqual([set!.imported.length, set!.reasons.length, set!.div0], [9, 0, 1], 'the value the Set button saves');
    const two = await limit(t, { 'ctu-import-cpp-threshold': '2' });
    assert.deepEqual([two!.loaded, two!.reasons.map((x) => x.kind)], [['stage1.cpp', 'stage2.cpp'], Array(7).fill('ctu-threshold')]);
  });

  it('says so when the index is older than compile_commands.json', async (t) => {
    if (!index) {
      t.skip('set CSA_EXTDEF to build a CTU index');
      return;
    }
    assert.deepEqual(sourcesNotInIndex(ctuDir, db), []);
    // An index from before stage9.cpp was added to the project.
    const before9 = path.join(dir, 'ctu-old');
    const res = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: writeDb('old.json', 8), ctuDir: before9, jobs: 2 });
    assert.deepEqual(res.failures, []);
    assert.deepEqual(sourcesNotInIndex(before9, db), [path.join(demo, stage(9))]);
    const r = await limit(t, {}, before9);
    if (!r) return;
    assert.deepEqual(r.reasons.map((x) => [x.kind, x.callee, x.text, x.action]), [[
      'no-body',
      'stage9',
      "no body found in this file's functions and the CTU index; the index was built without 1 file that compile_commands.json has now",
      'buildCtu',
    ]]);
    // An index something else made keeps no list of its sources: nothing to compare.
    fs.rmSync(path.join(before9, 'db'), { recursive: true });
    assert.equal(sourcesNotInIndex(before9, db), undefined);
  });
});

describe('where the analysis stops', () => {
  const pathsDir = path.join(root, 'test', 'fixtures', 'paths');
  let pathRunner: ClangRunner;
  let pathsCfg: ConstructorParameters<typeof ClangRunner>[0];

  before(() => {
    const dir = fs.mkdtempSync(path.join(work, 'paths-'));
    const db = path.join(dir, 'compile_commands.json');
    // sys/ is a system include directory: clang treats quiet.h like a library header.
    fs.writeFileSync(db, JSON.stringify([{ directory: pathsDir, file: 'paths.cpp', arguments: ['c++', '-std=c++17', '-isystem', 'sys', '-c', 'paths.cpp'] }]));
    pathsCfg = { clangPath: CLANG, extraArgs: [], pathCheckers: ['core', 'debug.Stats'], compileCommands: db, workspaceRoots: [pathsDir], timeoutMs: 60_000 };
    pathRunner = new ClangRunner(pathsCfg);
  });
  after(() => pathRunner?.dispose());

  /** One function of paths.cpp, with what the extension derives from its exploded graph. */
  async function stops(t: TestContext, fn: string, config: Record<string, string> = {}) {
    const file = path.join(pathsDir, 'paths.cpp');
    const fo = { analyzerConfig: config, cc1Args: [], extraArgs: [] };
    const r = await pathRunner.runExplodedGraph(file, fn, false, fo);
    const dot = egraphOrSkip(t, r);
    if (!dot) return undefined;
    const g = parseExplodedGraphDot(dot);
    const calls = egraphCalls(g, { top: fn.replace(/\(.*$/, '') });
    const diags = parseClangDiagnostics(r.stderr);
    const reports = groupReports(diags).filter((x) => x.checker !== 'debug.Stats');
    const stats = parseStats(diags)[0];
    const cfg = parseCfgDump(text(await pathRunner.runDebugChecker(file, 'debug.DumpCFG', fn, fo)))[0];
    const ends = pathEnds(g, calls, config);
    const dropped = droppedReports(g, calls, {
      reports,
      config,
      system: systemHeaderTest({ cwd: r.cwd, roots: [pathsDir], flags: compileFlagsFor(pathsCfg, file).flags }),
      resolve: (f) => path.resolve(r.cwd, f),
    });
    const coverage = blockCoverage(cfg.blocks, calls, ends, { budget: stats?.emptyWorkList === false });
    const block = (re: RegExp) => cfg.blocks.find((b) => re.test(b.stmts.join('\n') + '\n' + (b.terminator ?? '')))!;
    return { g, calls, reports, stats, cfg, ends: Object.values(ends), dropped, coverage, block };
  }

  it('ends a path at throw and never enters the handler', async (t) => {
    const x = await stops(t, 'throw_caught(int)');
    if (!x) return;
    assert.deepEqual(x.ends.map((e) => [e.kind, !!e.info]), [['throw', false]]);
    assert.equal(x.reports.length, 0, 'the null dereference in the handler is not seen');
    const thrown = x.block(/throw/);
    const handler = x.block(/catch \(int\)/);
    assert.equal(x.ends[0].block, thrown.id);
    assert.ok(x.coverage.reached.includes(thrown.id) && !x.coverage.reached.includes(handler.id));
    const gap = x.coverage.gaps[handler.id];
    assert.equal(gap.kind, 'paths-end');
    assert.deepEqual(gap.from, [thrown.id]);
    assert.equal(gap.nodes?.length, 1);
    assert.match(gap.text, new RegExp(`end in B${thrown.id}: throw`));
    // The same blocks debug.Stats counts.
    assert.equal(x.cfg.blocks.length - x.coverage.reached.length, x.stats.unreachableBlocks);
    assert.equal(Object.keys(x.coverage.gaps).length, x.stats.unreachableBlocks);
  });

  it('says the CFG has no edge from a throwing call to its handler', async (t) => {
    const x = await stops(t, 'callee_throws(int)');
    if (!x) return;
    assert.equal(x.ends.length, 0);
    const handler = x.block(/catch \(\.\.\.\)/);
    assert.equal(x.coverage.gaps[handler.id].kind, 'no-cfg-path');
    assert.match(x.coverage.gaps[handler.id].text, /no edge from a call that may throw/);
    assert.equal(x.reports.length, 0);
  });

  it('ends a path at a statement the analyzer does not model', async (t) => {
    const x = await stops(t, 'noexcept_stops()');
    if (!x) return;
    assert.deepEqual(x.ends.map((e) => e.kind), ['unsupported']);
    assert.match(x.ends[0].text, /does not model noexcept\(…\) \(CXXNoexceptExpr\)/);
    assert.doesNotMatch(x.ends[0].text, /inlined/);
    assert.equal(x.reports.length, 0, 'return *n is never reached');
    const deref = x.block(/\*\[B\d+\.\d+\]/);
    assert.equal(x.coverage.gaps[deref.id].kind, 'paths-end');
    assert.match(x.coverage.gaps[deref.id].text, /noexcept\(…\), not modeled/);
    // noexcept(e) is a constant for the CFG: the other branch is pruned.
    const one = x.block(/^1: 1$/m);
    assert.equal(x.coverage.gaps[one.id].kind, 'no-cfg-path');
    assert.match(x.coverage.gaps[one.id].text, /constant/);
  });

  it('explains the block visit limit and offers the loop options', async (t) => {
    const x = await stops(t, 'loop_bound()');
    if (!x) return;
    assert.deepEqual(x.ends.map((e) => e.kind), ['loop']);
    assert.deepEqual(x.ends[0].fixes, [
      [{ option: 'unroll-loops', value: 'true' }],
      [{ option: 'widen-loops', value: 'true' }],
      [{ option: '-analyzer-max-loop', value: '8' }],
    ]);
    assert.match(x.ends[0].text, /more often than -analyzer-max-loop allows on this path \(4 by default\)/);
    assert.equal(x.reports.length, 0);
    assert.ok(x.stats.exhausted);
    const after = x.block(/s == 10|\[B\d+\.\d+\] == \[B\d+\.\d+\]/);
    assert.equal(x.coverage.gaps[after.id].kind, 'paths-end');
    assert.match(x.coverage.gaps[after.id].text, /block visit limit/);
    assert.deepEqual(x.coverage.gaps[after.id].from, [x.ends[0].block]);

    // With the loop unrolled the code after it is analyzed, and its bug reported.
    const y = await stops(t, 'loop_bound()', { 'unroll-loops': 'true' });
    if (!y) return;
    assert.deepEqual(y.reports.map((r) => r.checker), ['core.NullDereference']);
    assert.equal(y.ends.filter((e) => e.kind === 'loop').length, 0);
    assert.equal(y.dropped.length, 0);

    // A higher limit that the loop still exceeds: the text has it, and the button doubles it.
    const eight = await stops(t, 'loop_bound()', { '-analyzer-max-loop': '8' });
    if (!eight) return;
    assert.deepEqual(eight.ends.map((e) => e.kind), ['loop']);
    assert.match(eight.ends[0].text, /-analyzer-max-loop allows on this path \(8\)/);
    assert.deepEqual(eight.ends[0].fixes?.at(-1), [{ option: '-analyzer-max-loop', value: '16' }]);
    assert.ok(eight.g.nodes.length > x.g.nodes.length, 'more of the loop is walked');
    // The loop head is entered 11 times: with 11 the path gets through.
    const eleven = await stops(t, 'loop_bound()', { '-analyzer-max-loop': '11' });
    if (!eleven) return;
    assert.deepEqual(eleven.reports.map((r) => r.checker), ['core.NullDereference']);
    assert.equal(eleven.ends.filter((e) => e.kind === 'loop').length, 0);
  });

  it('finds a report clang dropped after a system-header call with a branch', async (t) => {
    const x = await stops(t, 'dropped_after_call()');
    if (!x) return;
    assert.equal(x.reports.length, 0);
    assert.ok(x.g.nodes.some((n) => n.hasReport), 'the node has the report');
    assert.equal(x.dropped.length, 1);
    assert.equal(x.dropped[0].kind, 'system-call');
    assert.equal(x.dropped[0].checker, 'core.NullDereference');
    assert.match(x.dropped[0].text, /Probably .*NoStoreFuncVisitor.*a system-header function with branches \(quiet::branchy\)/);
    assert.equal(x.dropped[0].fixes, undefined, 'c++-stdlib-inlining would not change a non-std callee');
    assert.match(x.dropped[0].loc?.file ?? '', /paths\.cpp$/);
    // Like debug.Stats, the exit counts as reached although every path ends at the report.
    assert.equal(x.cfg.blocks.length - x.coverage.reached.length, x.stats.unreachableBlocks);
    assert.deepEqual(x.coverage.gaps, {});
    assert.ok(x.calls.frames.find((f) => f.callee === 'quiet::branchy')?.branches);

    // No branch in the callee: the same report is emitted, and nothing is flagged.
    const kept = await stops(t, 'kept_after_call()');
    if (!kept) return;
    assert.deepEqual(kept.reports.map((r) => r.checker), ['core.NullDereference']);
    assert.equal(kept.dropped.length, 0);
    assert.ok(!kept.calls.frames.find((f) => f.callee === 'quiet::linear')?.branches);
  });

  it('offers no option for a report dropped inside a callback of std::', async (t) => {
    const x = await stops(t, 'dropped_in_callback()');
    if (!x) return;
    assert.equal(x.reports.length, 0);
    assert.equal(x.dropped.length, 1);
    assert.equal(x.dropped[0].kind, 'system-call');
    assert.equal(x.dropped[0].checker, 'core.DivideZero');
    assert.match(x.dropped[0].text, /a system-header function with branches \(std::quiet_branchy\).*No option keeps it: the report is in code called from std::quiet_apply,/);
    assert.equal(x.dropped[0].fixes, undefined);
    // Without the inlining the callback is not entered: no report, and none dropped.
    const y = await stops(t, 'dropped_in_callback()', { 'c++-stdlib-inlining': 'false' });
    if (!y) return;
    assert.equal(y.reports.length, 0);
    assert.equal(y.dropped.length, 0);
    assert.ok(!y.g.nodes.some((n) => n.hasReport));
  });

  it('finds a report dropped inside std::, and the option that keeps it', async (t) => {
    const x = await stops(t, 'dropped_in_std()');
    if (!x) return;
    assert.equal(x.reports.length, 0);
    assert.equal(x.dropped.length, 1);
    assert.equal(x.dropped[0].kind, 'std');
    assert.match(x.dropped[0].text, /inside std::quiet_deref/);
    assert.deepEqual(x.dropped[0].fixes, [[{ option: 'suppress-c++-stdlib', value: 'false' }]]);
    const y = await stops(t, 'dropped_in_std()', { 'suppress-c++-stdlib': 'false' });
    if (!y) return;
    assert.deepEqual(y.reports.map((r) => r.checker), ['core.NullDereference']);
    assert.equal(y.dropped.length, 0);
  });

  it('does not take ordinary sinks for gaps', async (t) => {
    const x = await stops(t, 'stops_normally(int *, int)');
    if (!x) return;
    assert.deepEqual(x.ends.map((e) => e.kind).sort(), ['noreturn', 'null']);
    assert.ok(x.ends.every((e) => e.info));
    assert.deepEqual(x.coverage.gaps, {});
    assert.equal(x.coverage.reached.length, x.cfg.blocks.length);
    assert.equal(x.dropped.length, 0);
  });

  it('tells a pruned branch from one the analysis did not take', async (t) => {
    const x = await stops(t, 'constant_branch(int)');
    if (!x) return;
    const dead = x.block(/x\+\+|\[B\d+\.\d+\]\+\+/);
    assert.equal(x.coverage.gaps[dead.id].kind, 'no-cfg-path');
    assert.match(x.coverage.gaps[dead.id].text, /constant, and clang pruned the edge/);

    // Synthetic: B3 → {B2, B1} → B0, only B3 → B1 → B0 explored, nothing ended in B3.
    const blk = (id: number, preds: number[], succs: number[], extra = {}) => ({ id, label: `B${id}`, isEntry: false, isExit: false, stmts: [], preds, succs, ...extra });
    const blocks = [blk(4, [], [3], { isEntry: true }), blk(3, [4], [2, 1], { terminator: 'if [B3.1]' }), blk(2, [3], [0]), blk(1, [3], [0]), blk(0, [2, 1], [], { isExit: true })];
    const seen = { reached: [4, 3, 1, 0], blockEdges: [[4, 3], [3, 1], [1, 0]] as [number, number][], nodeBlock: {} };
    const untaken = blockCoverage(blocks, seen, {});
    assert.deepEqual(Object.keys(untaken.gaps), ['2']);
    assert.equal(untaken.gaps[2].kind, 'not-taken');
    assert.match(untaken.gaps[2].text, /Branch B3 → B2 never taken/);
    assert.equal(blockCoverage(blocks, seen, {}, { budget: true }).gaps[2].kind, 'budget');
    // A path that gave up in B3 explains it, even though other paths left B3.
    const end = { n1: { ...explainSink({ id: 'n1', points: [{ kind: 'BlockEntrance', block_id: 3, tag: LOOP_TAG, is_sink: 1 }], state: null, isSink: true, hasReport: false }), block: 3 } };
    const cut = blockCoverage(blocks, { ...seen, nodeBlock: { n1: 3 } }, end);
    assert.equal(cut.gaps[2].kind, 'paths-end');
    assert.deepEqual(cut.gaps[2].nodes, ['n1']);
  });

  it('names what ends a path from the sink point alone', () => {
    const sink = (p: Record<string, unknown>, hasReport = false) => ({ id: 'n', points: [{ kind: 'Statement', is_sink: 1, ...p }], state: null, isSink: true, hasReport });
    assert.equal(explainSink(sink({ stmt_kind: 'CXXTypeidExpr', stmt_point_kind: 'PostStmt' })).label, 'typeid, not modeled');
    assert.equal(explainSink(sink({ stmt_kind: 'CoawaitExpr' })).kind, 'unsupported');
    assert.equal(explainSink(sink({ stmt_kind: 'OMPParallelDirective' })).label, 'OpenMP, not modeled');
    assert.doesNotMatch(explainSink(sink({ stmt_kind: 'CoyieldExpr' }), { inlined: true }).text, /inlin/);
    // Only the loop bound makes clang evaluate an inlined call again.
    assert.match(explainSink(sink({ kind: 'BlockEntrance', block_id: 2, tag: LOOP_TAG }), { inlined: true }).text, /evaluated again without inlining/);
    assert.doesNotMatch(explainSink(sink({ kind: 'BlockEntrance', block_id: 2, tag: LOOP_TAG })).text, /inlin/);
    assert.equal(explainSink(sink({ stmt_kind: 'CXXThrowExpr' })).kind, 'throw');
    // A checker's own sink on a statement the engine does model is the checker's.
    assert.deepEqual(
      [explainSink(sink({ stmt_kind: 'CallExpr', tag: 'core.builtin.NoReturnFunctions' })).kind, explainSink(sink({ stmt_kind: 'CallExpr', tag: 'core.NonNullParamChecker' })).kind],
      ['noreturn', 'checker'],
    );
    assert.equal(explainSink(sink({ stmt_kind: 'CallExpr', tag: 'core.NonNullParamChecker' })).label, 'core.NonNullParamChecker');
    assert.equal(explainSink(sink({ stmt_kind: 'ImplicitCastExpr', tag: 'core.NullDereference' }, true)).kind, 'report');
    assert.equal(explainSink(sink({ stmt_kind: 'ImplicitCastExpr' })).kind, 'sink');
    // Options already set are not offered again.
    const loop = explainSink(sink({ kind: 'BlockEntrance', block_id: 2, tag: LOOP_TAG }), { config: { 'unroll-loops': 'true' } });
    assert.deepEqual(loop.fixes, [[{ option: 'widen-loops', value: 'true' }], [{ option: '-analyzer-max-loop', value: '8' }]]);
    const loop6 = explainSink(sink({ kind: 'BlockEntrance', block_id: 2, tag: LOOP_TAG }), { config: { 'widen-loops': 'true', 'unroll-loops': 'true', '-analyzer-max-loop': '6' } });
    assert.deepEqual(loop6.fixes, [[{ option: '-analyzer-max-loop', value: '12' }]]);
    assert.match(loop6.text, /B2 was entered more often than -analyzer-max-loop allows on this path \(6\), so/);
    assert.equal(tagChecker('core.CallAndMessage : some message'), 'core.CallAndMessage');
    assert.equal(tagChecker(null), undefined);
  });

  it('takes a file for a system header from the compile command', () => {
    const sys = systemHeaderTest({ cwd: '/w/proj/build', roots: ['/w/proj'], flags: ['-Iinc', '-isystem', '../third_party', '-isystem/opt/sdk/include', '-std=c++17'] });
    assert.equal(sys('/usr/include/c++/13/bits/allocator.h'), true);
    assert.equal(sys('/usr/bin/../lib/gcc/x86_64-linux-gnu/13/../../../../include/c++/13/vector'), true);
    assert.equal(sys('../src/a.cpp'), false);
    assert.equal(sys('/w/proj/inc/a.h'), false);
    assert.equal(sys('/w/proj/third_party/lib.h'), true, 'under -isystem, although inside the project');
    assert.equal(sys('/opt/sdk/include/x.h'), true);
    assert.equal(sys('gen.h'), false, 'relative to the compile directory');
  });

  it('does not flag a report whose warning is on another line', () => {
    // A leak: the node is at the last statement, the warning at the closing brace.
    const node = (id: string, p: Record<string, unknown>) => ({ id, points: [{ kind: 'Statement', has_report: 1, ...p }], state: null, isSink: false, hasReport: true });
    const calls = { frames: [{ id: 0, depth: 0, callee: 'f', enters: [], nodes: 1 }], nodeFrame: {}, sites: [], reached: [], blockEdges: [], nodeBlock: {} };
    const leak = node('a', { stmt_point_kind: 'PostStmtPurgeDeadSymbols', stmt_kind: 'CompoundStmt', location: { file: 'f.c', line: 9, column: 14 }, tag: 'MallocChecker : DeadSymbolsLeak' });
    const warning = (checker: string, line: number) => ({ checker, severity: 'warning', message: 'm', file: 'f.c', line, column: 1, path: [] });
    assert.equal(droppedReports({ nodes: [leak], edges: [] }, calls, { reports: [warning('unix.Malloc', 12)] }).length, 0);
    assert.equal(droppedReports({ nodes: [leak], edges: [] }, calls, { reports: [] }).length, 1);
    // An operator on its own line: same checker, other line.
    const div = node('b', { stmt_point_kind: 'PreStmt', stmt_kind: 'BinaryOperator', location: { file: 'f.c', line: 3, column: 10 }, tag: 'core.DivideZero' });
    assert.equal(droppedReports({ nodes: [div], edges: [] }, calls, { reports: [warning('core.DivideZero', 4)] }).length, 0);
    // Another checker's warning elsewhere does not account for it.
    const lost = droppedReports({ nodes: [div], edges: [] }, calls, { reports: [warning('core.NullDereference', 4)] });
    assert.deepEqual(lost.map((d) => [d.node, d.kind, d.checker]), [['b', 'unknown', 'core.DivideZero']]);
    assert.deepEqual(lost[0].fixes, [[{ option: 'suppress-null-return-paths', value: 'false' }], [{ option: 'suppress-inlined-defensive-checks', value: 'false' }]]);
    const set = droppedReports({ nodes: [div], edges: [] }, calls, { reports: [], config: { 'suppress-null-return-paths': 'false' } });
    assert.deepEqual(set[0].fixes, [[{ option: 'suppress-inlined-defensive-checks', value: 'false' }]], 'options already set are not offered');
    // A warning on the node's line is its own, whatever the spelling of the path.
    assert.equal(droppedReports({ nodes: [div], edges: [] }, calls, { reports: [{ ...warning('core.DivideZero', 3), file: './f.c' }], resolve: (f) => path.resolve('/w', f) }).length, 0);
  });

  it('names the checkers of a report node, the one in the warning first', () => {
    const node = (id: string, p: Record<string, unknown>) => ({ id, points: [{ kind: 'Statement', has_report: 1, ...p }], state: null, isSink: false, hasReport: true });
    const at = (line: number) => ({ file: 'f.c', line, column: 1 });
    const warning = (checker: string, line: number) => ({ checker, severity: 'warning', message: 'm', file: 'f.c', line, column: 1, path: [] });
    const leak = node('leak', { stmt_point_kind: 'PostStmtPurgeDeadSymbols', stmt_kind: 'CompoundStmt', location: at(9), tag: 'MallocChecker : DeadSymbolsLeak' });
    const uaf = node('uaf', { stmt_point_kind: 'PreStmt', stmt_kind: 'UnaryOperator', location: at(5), tag: 'unix.DynamicMemoryModeling' });
    const div = node('div', { stmt_point_kind: 'PreStmt', stmt_kind: 'BinaryOperator', location: at(5), tag: 'core.DivideZero' });
    const lost = node('lost', { stmt_point_kind: 'PreStmt', stmt_kind: 'UnaryOperator', location: at(7), tag: 'core.NullDereference' });
    const bare = node('bare', { stmt_point_kind: 'PostStmt', stmt_kind: 'CallExpr', location: at(8) });
    const plain = { id: 'plain', points: [{ kind: 'Statement', location: at(5) }], state: null, isSink: false, hasReport: false };
    const reports = [warning('unix.Malloc', 12), warning('unix.Malloc', 5), warning('core.DivideZero', 5)];
    assert.deepEqual(reportOwners({ nodes: [leak, uaf, div, lost, bare, plain], edges: [] }, { reports }), {
      // The warning is where the path ends, on another line: the one no node's line accounts for.
      leak: ['unix.Malloc', 'MallocChecker'],
      // Two warnings on the line: core.DivideZero tags its own node, so the other one is this node's.
      uaf: ['unix.Malloc', 'unix.DynamicMemoryModeling'],
      div: ['core.DivideZero'],
      // No warning for it: the tag is all there is.
      lost: ['core.NullDereference'],
      bare: ['(unnamed)'],
    });
    assert.deepEqual(reportOwners({ nodes: [div], edges: [] }, { reports: [warning('core.DivideZero', 6)] }), { div: ['core.DivideZero'] }, 'an operator on its own line');
  });
});

describe('Z3 crosscheck', () => {
  const src = () => path.join(fixtures, 'z3.c');
  type Box = { id: string; points: { kind: string; [k: string]: unknown }[]; state: unknown; isSink: boolean; hasReport: boolean };
  /** A box of `n` nodes that share one state. */
  const box = (id: string, n: number, ranges: [string, string][] = [], extra: Record<string, unknown> = {}): Box => ({
    id,
    points: Array.from({ length: n }, (_, i) => ({ kind: 'Statement', node_id: i })),
    state: { constraints: ranges.length ? ranges.map(([symbol, range]) => ({ symbol, range })) : null, ...extra },
    isSink: false,
    hasReport: false,
  });
  const report = (b: Box, at = b.points.length - 1): Box => ({ ...b, hasReport: true, points: b.points.map((p, i) => (i === at ? { ...p, has_report: 1 } : p)) });

  it('takes the path BugPathGetter takes: the predecessor numbered first, counting nodes', () => {
    // root -> a -> end, and root -> b1 -> b2 -> end: two boxes one way, three the other. But `a` folds
    // five nodes into its box, so the way through b1 and b2 is the shorter one in nodes.
    const g = {
      nodes: [box('root', 1), box('a', 5), box('b1', 1), box('b2', 1), report(box('end', 1))],
      edges: [['root', 'a'], ['root', 'b1'], ['a', 'end'], ['b1', 'b2'], ['b2', 'end']] as [string, string][],
    };
    const order = bugPathOrder(g);
    assert.deepEqual(bugPath(order, 'end'), ['end', 'b2', 'b1', 'root']);
    assert.deepEqual(order.numbers.get('a'), [1, 3, 5, 7, 8], 'the nodes of a box are numbered as a chain, in turn with the other branch');
    assert.deepEqual(order.numbers.get('end'), [6], 'reached through b2 first');
    // Equal lengths: the predecessor the BFS numbered first, which is the first in the dump.
    const tie = { nodes: [box('root', 1), box('l', 1), box('r', 1), report(box('end', 1))], edges: [['root', 'l'], ['root', 'r'], ['r', 'end'], ['l', 'end']] as [string, string][] };
    assert.deepEqual(bugPath(bugPathOrder(tie), 'end'), ['end', 'l', 'root']);
    // Only nodes with a choice are sent to the panel.
    assert.deepEqual(crosscheckModel(g, {}).pred, { end: 'b2' });
    // A cycle ends the walk rather than turning it round.
    const loop = { nodes: [box('x', 1), box('y', 1)], edges: [['x', 'y'], ['y', 'x']] as [string, string][] };
    assert.ok(bugPath(bugPathOrder(loop), 'y').length <= 2);
  });

  it('keeps the range nearest to the report for each symbol', () => {
    const g = {
      nodes: [
        box('root', 1),
        box('wide', 2, [['x', '{ [11, 2147483647] }']]),
        box('narrow', 1, [['x', '{ [11, 19] }'], ['y', '{ [1, 1] }']]),
        box('same', 3, [['x', '{ [11, 19] }'], ['y', '{ [1, 1] }'], ['a', '{ [0, 0] }'], ['b', '{ [0, 0] }']], { equivalence_classes: [['a', 'b']] }),
        // y is dead here, and z is new.
        box('dead', 1, [['x', '{ [11, 19] }'], ['z', '{ [5, 5] }']]),
        report(box('end', 3, [['z', '{ [5, 5] }']]), 1),
      ],
      edges: [['root', 'wide'], ['wide', 'narrow'], ['narrow', 'same'], ['same', 'dead'], ['dead', 'end']] as [string, string][],
    };
    const w = crosscheckWalk(g, bugPathOrder(g), 'end')!;
    assert.deepEqual(w.path, ['end', 'dead', 'same', 'narrow', 'wide', 'root']);
    // The report is the box's second node: the third is after it. Then 1 + 3 + 1 + 2 + 1.
    assert.equal(w.nodes, 2 + 8);
    assert.deepEqual(w.kept, [
      // The report node's own range, there since `dead`.
      { symbol: 'z', range: '{ [5, 5] }', at: 'end', since: 'dead' },
      // Nearest to the report with it; the range goes back to `narrow`, and before that x had another one.
      { symbol: 'x', range: '{ [11, 19] }', at: 'dead', since: 'narrow', older: { range: '{ [11, 2147483647] }', at: 'wide' } },
      // Dead at the report, picked up where it was last alive.
      { symbol: 'y', range: '{ [1, 1] }', at: 'same', since: 'narrow' },
      { symbol: 'a', range: '{ [0, 0] }', at: 'same', since: 'same', equal: ['b'] },
      { symbol: 'b', range: '{ [0, 0] }', at: 'same', since: 'same', equal: ['a'] },
    ]);
    assert.deepEqual(stateRanges({ constraints: null }), []);
    assert.deepEqual(stateRanges(null), []);
    // The root itself is never visited: a range there only counts when its box holds more nodes.
    const rooted = (n: number) => ({ nodes: [box('root', n, [['r', '{ [1, 1] }']]), report(box('end', 1))], edges: [['root', 'end']] as [string, string][] });
    assert.deepEqual(crosscheckWalk(rooted(1), bugPathOrder(rooted(1)), 'end')!.kept, []);
    assert.equal(crosscheckWalk(rooted(2), bugPathOrder(rooted(2)), 'end')!.kept.length, 1);
  });

  it('orders the report nodes of one bug as clang tries them', () => {
    const at = (line: number) => ({ file: 'f.c', line, column: 3 });
    const rep = (id: string, n: number, line: number) => {
      const b = report(box(id, n));
      return { ...b, points: b.points.map((p) => ({ ...p, location: at(line) })) };
    };
    const g = {
      nodes: [box('root', 1), box('long', 4), rep('far', 1, 9), rep('near', 1, 9), rep('other', 1, 12)],
      edges: [['root', 'long'], ['long', 'far'], ['root', 'near'], ['root', 'other']] as [string, string][],
    };
    const m = crosscheckModel(g, { far: ['core.DivideZero'], near: ['core.DivideZero'], other: ['core.DivideZero'] });
    assert.deepEqual(m.bugs, [['near', 'far']], 'the shortest path first; another place is another bug, and one node alone is not listed');
    assert.deepEqual(Object.keys(m.walks).sort(), ['far', 'near', 'other']);
    assert.deepEqual(m.pred, {});
  });

  it('keeps the same ranges however the path is read', () => {
    // The walk skips stretches of the path whose states have the same ranges. Here it is against
    // the plain reading, node by node and range by range, on graphs made at random.
    let seed = 7;
    // mulberry32: the same graphs on every run.
    const rnd = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    const plain = (g: { nodes: Box[]; edges: [string, string][] }, order: ReturnType<typeof bugPathOrder>, id: string) => {
      const byId = new Map(g.nodes.map((n) => [n.id, n]));
      const path = bugPath(order, id);
      const ranges = path.map((x) => stateRanges(byId.get(x)!.state));
      const root = path.length - 1;
      const rootOnly = !order.pred.has(path[root]) && byId.get(path[root])!.points.length <= 1;
      const kept: unknown[] = [];
      const have = new Set<string>();
      for (let i = 0; i < path.length; i++) {
        if (i === root && i > 0 && rootOnly) break;
        for (const r of ranges[i]) {
          if (have.has(r.symbol)) continue;
          have.add(r.symbol);
          let since = i;
          while (since + 1 < path.length && ranges[since + 1].some((x) => x.symbol === r.symbol && x.range === r.range)) since++;
          const classes = ((byId.get(path[i])!.state as { equivalence_classes?: string[][] }).equivalence_classes ?? []) as string[][];
          const equal = classes.find((c) => c.includes(r.symbol))?.filter((x) => x !== r.symbol);
          const before = since + 1 < path.length ? ranges[since + 1].find((x) => x.symbol === r.symbol) : undefined;
          kept.push({ ...r, at: path[i], since: path[since], ...(equal?.length ? { equal } : {}), ...(before ? { older: { range: before.range, at: path[since + 1] } } : {}) });
        }
      }
      return { path, kept };
    };
    for (let round = 0; round < 40; round++) {
      const count = 5 + rnd(40);
      const nodes: Box[] = [];
      const edges: [string, string][] = [];
      // A root with a range, now and then: it only counts when the root's box holds more nodes.
      let ranges: [string, string][] = [['s0', '{ [0, 9] }']];
      for (let i = 0; i < count; i++) {
        // Mostly the ranges of the node before; now and then one comes, goes or changes.
        if (rnd(3) === 0) {
          const symbol = 's' + rnd(5);
          ranges = ranges.filter(([x]) => x !== symbol);
          if (rnd(4)) ranges = [...ranges, [symbol, `{ [${rnd(3)}, 9] }`]];
        }
        const classes = ranges.length > 1 && rnd(4) === 0 ? { equivalence_classes: [[ranges[0][0], ranges[1][0]]] } : {};
        nodes.push(box('n' + i, 1 + rnd(3), i === 0 && rnd(2) ? [] : ranges, classes));
        if (i) {
          edges.push(['n' + rnd(i), 'n' + i]);
          if (rnd(3) === 0) edges.push(['n' + rnd(i), 'n' + i]);
        }
      }
      const g = { nodes, edges };
      const order = bugPathOrder(g);
      const model = crosscheckModel({ ...g, nodes: nodes.map((b) => report(b)) }, {});
      for (const n of nodes) {
        const want = plain(g, order, n.id);
        const got = crosscheckWalk(g, order, n.id)!;
        assert.deepEqual(got.path, want.path, `round ${round}, ${n.id}`);
        assert.deepEqual(got.kept, want.kept, `round ${round}, ${n.id}`);
        // One replay for all the report nodes of a graph gives each the walk it has alone.
        assert.deepEqual(model.walks[n.id].kept, want.kept, `round ${round}, ${n.id}, in the model`);
      }
    }
  });

  it('replays the walk on what clang explored', async (t) => {
    const graph = async (fn: string) => {
      const r = await runner.runExplodedGraph(src(), fn, false);
      const dot = egraphOrSkip(t, r);
      return dot === undefined ? undefined : { g: parseExplodedGraphDot(dot), reports: groupReports(parseClangDiagnostics(r.stderr)) };
    };
    const refined = await graph('z3_refined');
    if (!refined) {
      return;
    }
    const walkOf = (x: NonNullable<typeof refined>) => {
      const node = x.g.nodes.find((n) => n.hasReport)!;
      return { node, w: crosscheckWalk(x.g, bugPathOrder(x.g), node.id)! };
    };
    const a = walkOf(refined);
    const x = a.w.kept.find((k) => /^reg_\$\d+<int x>$/.test(k.symbol))!;
    assert.equal(x.range, '{ [11, 19] }');
    assert.deepEqual(x.older?.range, '{ [11, 2147483647] }', 'the range of x > 10 alone is met later, and skipped');
    assert.notEqual(x.since, x.at, 'x has had [11, 19] since x < 20');
    assert.ok(a.w.kept.some((k) => /\+/.test(k.symbol) && k.range === '{ [50, 50] }'), JSON.stringify(a.w.kept));
    assert.equal(a.w.path.at(-1), refined.g.nodes.find((n) => !refined.g.edges.some((e) => e[1] === n.id))!.id, 'the path ends at the root');
    assert.equal(refined.reports.filter((r) => r.checker === 'core.DivideZero').length, 1, 'the range solver reports it');

    // x is dead at the report: both ranges are picked up on the way back.
    const refuted = (await graph('z3_refuted'))!;
    const b = walkOf(refuted);
    assert.deepEqual(stateRanges(b.node.state), []);
    assert.equal(b.w.kept.length, 2, JSON.stringify(b.w.kept));
    assert.ok(b.w.kept.every((k) => k.at !== b.node.id && /unsigned int x/.test(k.symbol)));

    // The report node's own range is the whole query.
    const kept = walkOf((await graph('z3_kept'))!);
    assert.deepEqual(kept.w.kept.map((k) => [k.range, k.at]), [['{ [0, 0] }', kept.node.id]]);
  });

  /** A stand-in for clang: the warnings each run prints, by what the run sets. */
  const fake = (answer: (config: Record<string, string>) => { warnings?: [string, number][]; stderr?: string; code?: number }) => {
    const seen: Record<string, string>[] = [];
    const run: Z3CheckInput['runner'] = {
      runWithPathCheckers: async (_file, _extra, config, _fn, fo) => {
        seen.push({ ...config, cc1: fo?.cc1Args.join(' ') ?? '' });
        const a = answer(config);
        const stderr = (a.warnings ?? []).map(([checker, line]) => `f.c:${line}:3: warning: boom [${checker}]\n`).join('') + (a.stderr ?? '');
        return { args: ['clang'], cwd: '/w', stdout: '', stderr, code: a.code ?? 0 };
      },
    };
    return { run, seen };
  };
  const node = { id: 'n', points: [{ kind: 'Statement', has_report: 1, tag: 'core.NullDereference', location: { file: 'f.c', line: 4, column: 3 } }], state: null, isSink: true, hasReport: true };
  const warning = (line = 4) => ({ checker: 'core.NullDereference', severity: 'warning', message: 'boom', file: 'f.c', line, column: 3, path: [] });
  const limits = { [Z3_TIMEOUT]: '300', [Z3_RLIMIT]: '400000', [Z3_EQCLASS]: '700' };
  const ask = (run: Z3CheckInput['runner'], more: Partial<Z3CheckInput> = {}) =>
    checkWithZ3({
      runner: run, file: '/w/f.c', functionName: 'f', fileOptions: { analyzerConfig: {}, cc1Args: [], extraArgs: [] }, extraCheckers: [],
      graph: { nodes: [node], edges: [] }, node: 'n', reports: [warning()], defaults: limits, ...more,
    });

  it('reads the verdict off clang runs without and with the crosscheck', async () => {
    const on = (c: Record<string, string>) => c['crosscheck-with-z3'] === 'true';
    const lifted = (c: Record<string, string>) => c[Z3_RLIMIT] === '0';
    const mine: [string, number][] = [['core.NullDereference', 4]];

    // The run on screen has no Z3: it is the "range solver only" run, and clang starts once.
    const sat = fake(() => ({ warnings: mine }));
    const s = await ask(sat.run);
    assert.equal(s.verdict, 'sat');
    assert.deepEqual(s.runs.map((r) => [r.name, r.warning, !!r.reused]), [['range', true, true], ['z3', true, false]]);
    assert.equal(sat.seen.length, 1);
    assert.equal(sat.seen[0].cc1, '-analyzer-opt-analyze-headers', 'as the exploded-graph run: a function of a header is analyzed');
    assert.deepEqual(s.limits, { timeout: '300', rlimit: '400000', eqclass: '700' });
    assert.equal(s.warning?.message, 'boom');

    // No warning with Z3, with or without its limits: refuted.
    const unsat = fake((c) => ({ warnings: on(c) ? [] : mine }));
    const u = await ask(unsat.run);
    assert.equal(u.verdict, 'unsat');
    assert.deepEqual(u.runs.map((r) => [r.name, r.warning]), [['range', true], ['z3', false], ['lifted', false]]);
    assert.deepEqual(unsat.seen.map((c) => [c['crosscheck-with-z3'], c[Z3_TIMEOUT]]), [['true', undefined], ['true', Z3_LIFTED[Z3_TIMEOUT]]]);

    // Back without the limits: Z3 ran out of budget.
    const budget = await ask(fake((c) => ({ warnings: on(c) && !lifted(c) ? [] : mine })).run);
    assert.equal(budget.verdict, 'budget');
    assert.deepEqual(budget.runs.map((r) => r.warning), [true, false, true]);

    // A clang without the three limits (18 and older) has nothing to lift.
    const old = fake((c) => ({ warnings: on(c) ? [] : mine }));
    assert.equal((await ask(old.run, { defaults: {} })).verdict, 'unsat');
    assert.equal(old.seen.length, 1);
    assert.equal((await ask(old.run, { defaults: {} })).limits, undefined);
    // And clang 20 comes with them lifted: the Z3 run is the answer.
    const twenty = fake((c) => ({ warnings: on(c) ? [] : mine }));
    assert.equal((await ask(twenty.run, { defaults: Z3_LIFTED })).verdict, 'unsat');
    assert.equal(twenty.seen.length, 1);

    // Another warning of the same checker elsewhere is not this report's.
    const elsewhere = await ask(fake((c) => ({ warnings: on(c) ? [['core.NullDereference', 9]] : [...mine, ['core.NullDereference', 9]] })).run, { reports: [warning(), warning(9)] });
    assert.equal(elsewhere.verdict, 'unsat');

    // The run on screen had the crosscheck on: it is the Z3 run, and the other one is started.
    const screen = fake((c) => ({ warnings: on(c) ? [] : mine }));
    const d = await ask(screen.run, { reports: [], fileOptions: { analyzerConfig: { 'crosscheck-with-z3': 'true', [Z3_TIMEOUT]: '50' }, cc1Args: [], extraArgs: [] } });
    assert.equal(d.verdict, 'unsat');
    assert.deepEqual(d.runs.map((r) => [r.name, !!r.reused]), [['range', false], ['z3', true], ['lifted', false]]);
    assert.equal(d.limits?.timeout, '50', 'the limits of the Z3 run are the file\'s own');

    // No warning without Z3 either: something else dropped it first.
    const before = await ask(fake(() => ({ warnings: [] })).run, { reports: [] });
    assert.equal(before.verdict, 'dropped-before');
    assert.deepEqual(before.runs.map((r) => r.warning), [false, false]);
  });

  it('says when clang has no Z3, and when a run fails', async () => {
    const abort = 'fatal error: error in backend: LLVM was not compiled with Z3 support, rebuild with -DLLVM_ENABLE_Z3_SOLVER=ON\n';
    const noZ3 = await ask(fake(() => ({ stderr: abort, code: 1 })).run);
    assert.equal(noZ3.verdict, 'no-z3');
    assert.deepEqual(noZ3.runs.map((r) => [r.name, r.warning, r.error]), [['range', true, undefined], ['z3', undefined, 'no-z3']]);
    const bad = await ask(fake(() => ({ stderr: "error: unknown argument: '-fwhatever'\n", code: 1 })).run);
    assert.equal(bad.verdict, 'failed');
    assert.match(bad.runs[1].error ?? '', /unknown argument/);
    // The run on screen had the crosscheck on and aborted there: its missing warnings are no verdict.
    const screen = await ask(fake(() => ({ warnings: [['core.NullDereference', 4]] })).run, {
      reports: [], shown: { stdout: '', stderr: abort, code: 1 },
      fileOptions: { analyzerConfig: { 'crosscheck-with-z3': 'true' }, cc1Args: [], extraArgs: [] },
    });
    assert.equal(screen.verdict, 'no-z3');
    assert.deepEqual(screen.runs.map((r) => [r.name, r.warning, r.error, !!r.reused]), [['range', true, undefined, false], ['z3', undefined, 'no-z3', true]]);
    // An error beside the warnings (CTU's importer) is not a failed run.
    const noisy = await ask(fake(() => ({ warnings: [['core.NullDereference', 4]], stderr: 'error: error opening externalDefMap.txt\n', code: 1 })).run);
    assert.equal(noisy.verdict, 'sat');
  });

  it('gets the verdict from this clang', async (t) => {
    const tc = await checkToolchain(CLANG, EXTDEF);
    assert.match(toolchainSummary(tc), new RegExp(`Z3: ${tc.z3 ? 'yes' : 'no'}`));
    const check = async (fn: string) => {
      const r = await runner.runExplodedGraph(src(), fn, false);
      const dot = egraphOrSkip(t, r);
      if (dot === undefined) {
        return undefined;
      }
      const g = parseExplodedGraphDot(dot);
      const help = parseAnalyzerConfigHelp(await runner.configHelp());
      return checkWithZ3({
        runner, file: src(), functionName: fn, fileOptions: { analyzerConfig: {}, cc1Args: [], extraArgs: [] }, extraCheckers: [],
        graph: g, node: g.nodes.find((n) => n.hasReport)!.id, reports: groupReports(parseClangDiagnostics(r.stderr)),
        resolve: (f) => path.resolve(r.cwd, f),
        defaults: Object.fromEntries(help.filter((o) => o.name in limits).map((o) => [o.name, String(o.defaultValue ?? '').replace(/'/g, '')])),
      });
    };
    const refuted = await check('z3_refuted');
    if (!refuted) {
      return;
    }
    if (!tc.z3) {
      // A clang built without Z3 aborts once a report gets to the crosscheck.
      assert.equal(refuted.verdict, 'no-z3', JSON.stringify(refuted.runs));
      assert.equal(refuted.runs[0].warning, true);
      return;
    }
    assert.equal(refuted.verdict, 'unsat', JSON.stringify(refuted.runs));
    assert.equal((await check('z3_refined'))!.verdict, 'unsat');
    const kept = (await check('z3_kept'))!;
    assert.equal(kept.verdict, 'sat', JSON.stringify(kept.runs));
    assert.deepEqual(kept.runs.map((r) => r.warning), [true, true]);
  });

  it('names Z3 among what drops a report when the crosscheck is on', () => {
    const calls = { frames: [{ id: 0, nodes: 1, enters: [], exits: [], branches: false }], nodeFrame: {}, sites: [] } as unknown as EGraphCalls;
    const g = { nodes: [node], edges: [] };
    const off = droppedReports(g, calls, { reports: [] });
    assert.equal(off[0].kind, 'unknown');
    assert.doesNotMatch(off[0].text, /Z3/);
    const on = droppedReports(g, calls, { reports: [], config: { 'crosscheck-with-z3': 'true' } });
    assert.equal(on[0].kind, 'z3');
    assert.match(on[0].text, /Z3 crosscheck or one of its report visitors/);
    assert.deepEqual(on[0].fixes?.[0], [{ option: 'crosscheck-with-z3', value: 'false' }]);
    assert.equal(on[0].fixes?.length, 3);
    // The warnings of a report node, for telling the runs apart.
    assert.deepEqual(reportWarnings(g, { reports: [warning(), warning(9)] }).n.map((r) => r.line), [4]);
    assert.deepEqual(reportWarnings(g, { reports: [{ ...warning(9), checker: 'core.DivideZero' }] }).n, [], 'another checker on another line');
  });
});

describe('Z3 as the solver', () => {
  // Exploded graphs of Homebrew clang 19.1.7, which is built with Z3: each function explored with the
  // range solver and with -analyzer-constraints=z3 (scripts/z3-solver-fixtures.js).
  const dumps = path.join(root, 'test', 'fixtures', 'z3solver', 'clang-19.1.7');
  const FUNCTIONS = ['z3_refuted', 'z3_refined', 'z3_kept', 'z3s_call', 'z3s_merge', 'z3s_fold', 'z3s_loop', 'z3s_switch', 'z3s_split', 'z3s_false', 'z3s_method'];
  const dump = (solver: Solver, fn: string) =>
    parseExplodedGraphDot(zlib.gunzipSync(fs.readFileSync(path.join(dumps, `${solver}-${fn}.dot.gz`))).toString('utf8'));
  /** What clang printed in a recorded run: its warnings and its time. */
  const printed = (solver: Solver, fn: string) => {
    const lines = fs.readFileSync(path.join(dumps, 'runs.txt'), 'utf8').split('\n');
    const at = lines.indexOf(`${solver}-${fn}.dot exit=0`);
    assert.ok(at >= 0, `${solver} ${fn}`);
    const out: string[] = [];
    for (let i = at + 1; i < lines.length && lines[i].startsWith('  '); i++) {
      out.push(lines[i].trim());
    }
    return out.join('\n') + '\n';
  };
  const real = (fn: string) => solverDiff(dump('range', fn), dump('z3', fn));
  const one = (fn: string): SolverCut => {
    const d = real(fn);
    assert.equal(d.cuts.length, 1, fn);
    assert.equal(d.ambiguous, 0, fn);
    assert.deepEqual(d.only.z3, [], fn);
    return d.cuts[0];
  };

  it('reads the solver off the flags, and a state\'s constraints off the dump', () => {
    assert.equal(solverOf([]), 'range');
    assert.equal(solverOf(['-analyzer-constraints=z3']), 'z3');
    assert.equal(solverOf(['-analyzer-constraints=unsupported-z3']), 'z3', 'the name from clang 23 on');
    assert.equal(solverOf(['-analyzer-constraints', 'z3']), 'z3');
    assert.equal(solverOf(['-analyzer-constraints=z3', '-x', '-analyzer-constraints=range']), 'range', 'the last one wins');
    assert.deepEqual(withSolver(['-a', '-analyzer-constraints=z3', '-analyzer-constraints', 'range', '-b']), ['-a', '-b']);
    assert.deepEqual(withSolver(['-a', '-analyzer-constraints=range'], 'unsupported-z3'), ['-a', '-analyzer-constraints=unsupported-z3']);
    assert.equal(negateFormula('(not (= (bvadd a a) #x00000032))'), '(= (bvadd a a) #x00000032)');
    assert.equal(negateFormula('(bvsgt x #x0000000a)'), '(not (bvsgt x #x0000000a))');
    assert.equal(negateFormula('(not p)'), 'p');
    assert.equal(negateFormula('(not (a b)) (c)'), '(not (not (a b)) (c))', 'not one term: left as it is');
    // Z3 breaks a long formula over lines.
    assert.deepEqual(stateConstraints({ constraints: [{ symbol: 's', range: '(or (bvslt c #x41)\n    (bvsgt c #x5a))' }, { symbol: 7, range: 'x' }] }), [
      { symbol: 's', value: '(or (bvslt c #x41) (bvsgt c #x5a))' },
    ]);
    assert.deepEqual(stateConstraints({ constraints: null }), []);
    assert.deepEqual(stateConstraints(undefined), []);
  });

  it('finds no difference between a graph and itself', () => {
    for (const fn of FUNCTIONS) {
      for (const solver of ['range', 'z3'] as const) {
        const g = dump(solver, fn);
        const d = solverDiff(g, g);
        assert.deepEqual([d.cuts, d.only.range, d.only.z3, d.onlyBoxes.range, d.ambiguous], [[], [], [], [], 0], `${solver} ${fn}`);
        assert.equal(d.nodes.range, g.nodes.reduce((n, b) => n + b.points.length, 0));
      }
    }
  });

  it('finds the branch Z3 does not take, and what Z3 was asked there', () => {
    // if (x > 10) if (x < 20) if (x + x == 50): the range solver has a range for x and one for x + x.
    const d = real('z3_refined');
    assert.deepEqual(d.nodes, { range: 64, z3: 54 });
    assert.equal(d.only.range.length, 10);
    assert.equal(d.onlyBoxes.range.length, 5);
    const c = one('z3_refined');
    assert.deepEqual([c.by, c.head, c.parent, c.at, c.nodes, c.boxes, c.reports], ['range', 52, 51, 51, 10, 5, 1]);
    assert.deepEqual([c.point.kind, c.point.pretty, c.point.tag, c.point.location?.line], ['Statement', 'x + x == 50', 'ExprEngine : Eagerly Assume True', 30]);
    assert.equal(c.point.pointer, undefined, 'what differs from run to run is left out');
    assert.deepEqual(c.has, [
      { symbol: '(reg_$1<int x>) > 10', value: '(bvsgt reg_$1 #x0000000a)' },
      { symbol: '(reg_$1<int x>) < 20', value: '(bvslt reg_$1 #x00000014)' },
    ]);
    assert.deepEqual(c.asked, { symbol: '((reg_$1<int x>) + (reg_$1<int x>)) == 50', value: '(= (bvadd reg_$1 reg_$1) #x00000032)' });
    assert.deepEqual(c.adds, [{ symbol: '(reg_$1<int x>) + (reg_$1<int x>)', value: '{ [50, 50] }' }], 'what the range solver holds instead');
    // The head is the first of the nodes only the range solver has, and the report is among them.
    const range = dump('range', 'z3_refined');
    const own = new Set(d.only.range);
    assert.ok(own.has(c.head) && !own.has(c.parent));
    const reportNode = range.nodes.flatMap((n) => n.points).find((p) => p.has_report)!;
    assert.ok(own.has(reportNode.node_id!));
    assert.ok(d.onlyBoxes.range.includes(c.box));
    assert.equal(range.nodes.find((n) => n.id === c.box)!.points[0].node_id, 52);
    assert.equal(dump('z3', 'z3_refined').nodes.find((n) => n.id === c.atBox)!.points.some((p) => p.node_id === 51), true);

    // The condition of an if, without a comparison to assume eagerly: the cut is at the block edge.
    const e = one('z3_refuted');
    assert.deepEqual([e.head, e.parent, e.at, e.nodes, e.reports], [38, 37, 37, 9, 1]);
    assert.deepEqual([e.point.kind, e.point.term_kind, e.point.value], ['Edge', 'Condition', true]);
    assert.deepEqual(e.has, [{ symbol: '(reg_$1<unsigned int x>) & 1U', value: '(not (= (bvand reg_$1 #x00000001) #x00000000))' }]);
    assert.equal(e.asked?.value, '(not (= (bvxor (bvand reg_$1 #x00000001) #x00000001) #x00000000))');

    // A real division by zero: both solvers explore the same.
    const kept = real('z3_kept');
    assert.deepEqual([kept.nodes, kept.cuts, kept.only.range, kept.only.z3, kept.ambiguous], [{ range: 29, z3: 29 }, [], [], [], 0]);
  });

  it('finds it inside an inlined call, in a loop and in C++', () => {
    const call = one('z3s_call');
    assert.deepEqual([call.head, call.nodes, call.reports, call.point.pretty, call.point.location?.line], [32, 21, 1, 'v + v == 7', 5]);
    assert.equal(call.asked?.value, '(= (bvadd reg_$1 reg_$1) #x00000007)');
    assert.deepEqual(call.has, [], 'nothing was assumed before it');

    // One per iteration. The second one's path condition has what the first iteration left.
    const loop = real('z3s_loop');
    assert.deepEqual(loop.nodes, { range: 274, z3: 116 });
    assert.equal(loop.only.range.length, 158);
    assert.deepEqual(loop.cuts.map((c) => [c.head, c.at, c.nodes, c.point.pretty]), [[44, 43, 125, 'n + i == n + 5'], [108, 84, 42, 'n + i == n + 5']]);
    assert.deepEqual(loop.cuts[0].has, []);
    assert.deepEqual(loop.cuts[1].has, [{ symbol: '(reg_$1<unsigned int n>) == ((reg_$1<unsigned int n>) + 5U)', value: '(not (= reg_$1 (bvadd reg_$1 #x00000005)))' }]);
    assert.equal(loop.cuts[1].asked?.value, '(= (bvadd reg_$1 #x00000001) (bvadd reg_$1 #x00000005))');
    // The two share the nodes after the loop, where their states are the same again.
    assert.ok(loop.cuts[0].nodes! + loop.cuts[1].nodes! > loop.only.range.length);

    const method = one('z3s_method');
    assert.deepEqual([method.head, method.nodes, method.reports, method.point.pretty], [37, 10, 1, 'c.twice() == 7']);
    assert.equal(method.asked?.value, '(= (bvadd reg_$2 reg_$2) #x00000007)');
    assert.match(method.asked!.symbol, /struct Counter\}\.n>\)\) == 7$/);
  });

  it('finds the false branch where that is the one Z3 does not take', () => {
    // if (x + x != 7) return 0; then a division by zero: x + x is even, so the condition is never false.
    const d = real('z3s_false');
    assert.deepEqual(d.nodes, { range: 38, z3: 28 });
    const c = one('z3s_false');
    assert.deepEqual([c.head, c.parent, c.at, c.nodes, c.boxes, c.reports, c.decided], [21, 19, 19, 10, 5, 1, undefined]);
    assert.deepEqual([c.point.pretty, c.point.tag, c.point.location?.line], ['x + x != 7', 'ExprEngine : Eagerly Assume False', 77]);
    // Z3 holds "(not (= ...))" on the true branch: assuming the condition false is asked as its negation.
    const taken = dump('z3', 'z3s_false').nodes.find((n) => n.points.some((p) => p.tag === 'ExprEngine : Eagerly Assume True'))!;
    assert.deepEqual(stateConstraints(taken.state), [{ symbol: '((reg_$1<int x>) + (reg_$1<int x>)) != 7', value: '(not (= (bvadd reg_$1 reg_$1) #x00000007))' }]);
    assert.deepEqual(c.asked, { symbol: '((reg_$1<int x>) + (reg_$1<int x>)) != 7', value: '(= (bvadd reg_$1 reg_$1) #x00000007)' });
    assert.deepEqual(c.has, [], 'nothing was assumed before it');
    assert.deepEqual(c.adds, [{ symbol: '(reg_$1<int x>) + (reg_$1<int x>)', value: '{ [7, 7] }' }]);
    assert.equal(printed('range', 'z3s_false').includes('z3solver.c:79:13: warning: Division by zero [core.DivideZero]'), true);
    assert.equal(printed('z3', 'z3s_false').includes('Division by zero'), false);
  });

  it('tells a condition Z3 folds from one it refutes', () => {
    // After x * 3 == 15, Z3 has one value for x: "x == 5" is a constant in its run, and nothing is assumed.
    const c = one('z3s_fold');
    assert.deepEqual([c.head, c.parent, c.at, c.nodes, c.reports, c.decided], [33, 31, 31, 8, 0, true]);
    assert.equal(c.point.tag, 'ExprEngine : Eagerly Assume False');
    assert.equal(c.asked, undefined);
    assert.deepEqual(c.has, [{ symbol: '((reg_$1<int x>) * 3) == 15', value: '(= (bvmul reg_$1 #x00000003) #x0000000f)' }]);
    assert.deepEqual(c.adds, [{ symbol: 'reg_$1<int x>', value: '{ [-2147483648, 4], [6, 2147483647] }' }]);
    assert.equal(one('z3_refined').decided, undefined);
  });

  it('reads the formula of a switch case off the other cases', () => {
    // switch (n * 2) { case 3: ... case 4: ... default: ... }: the cases Z3 keeps carry "not 3".
    const c = one('z3s_switch');
    assert.deepEqual([c.head, c.parent, c.at, c.nodes, c.reports], [16, 15, 15, 9, 1]);
    assert.deepEqual([c.point.term_kind, c.point.case], ['SwitchStmt', { lhs: '3', rhs: null }]);
    assert.deepEqual(c.asked, { symbol: '(reg_$1<unsigned int n>) * 2U', value: '(= (bvmul reg_$1 #x00000002) #x00000003)' });
    assert.deepEqual(c.has, []);
    assert.deepEqual(c.adds, [{ symbol: '(reg_$1<unsigned int n>) * 2U', value: '{ [3, 3] }' }]);
  });

  it('finds the state a checker split off that Z3 has no values for', () => {
    // isalpha(c) after c + c == 200: unix.StdCLibraryFunctions makes three states at one program point, a letter,
    // 128..255 and the rest. Nothing but their constraints differs, and Z3 has two of them.
    const d = real('z3s_split');
    assert.deepEqual(d.nodes, { range: 52, z3: 47 });
    const c = one('z3s_split');
    assert.deepEqual([c.head, c.parent, c.at, c.nodes, c.boxes, c.reports], [39, 37, 37, 5, 3, 0]);
    assert.deepEqual([c.point.pretty, c.point.tag], ['isalpha(c)', 'unix.StdCLibraryFunctions']);
    assert.deepEqual(c.adds, [{ symbol: 'reg_$1<int c>', value: '{ [128, 255] }' }]);
    assert.deepEqual(c.has, [{ symbol: '((reg_$1<int c>) + (reg_$1<int c>)) == 200', value: '(= (bvadd reg_$1 reg_$1) #x000000c8)' }]);
    assert.equal(c.asked, undefined);
    assert.equal(c.decided, undefined);
  });

  it('finds the same paths where Z3 only keeps them apart', () => {
    // x > 5 after x > 10 changes nothing for the range solver and adds a formula for Z3.
    const d = real('z3s_merge');
    assert.deepEqual([d.cuts, d.only.range, d.only.z3, d.ambiguous], [[], [], [], 0]);
    assert.deepEqual(d.nodes, { range: 83, z3: 107 });
  });

  // Handmade graphs. A node: [id, program point]; an edge list; states by node.
  type P = { kind: string; [k: string]: unknown };
  const graph = (nodes: [number, P, Record<string, unknown>?][], edges: [number, number][]) => ({
    nodes: nodes.map(([id, p, state]) => ({ id: `N${id}`, points: [{ ...p, node_id: id }], state: state ?? { store: 's' }, isSink: false, hasReport: !!p.has_report })),
    edges: edges.map(([a, b]) => [`N${a}`, `N${b}`] as [string, string]),
  });
  const edge = (src: number, dst: number, more: Record<string, unknown> = {}): P => ({ kind: 'Edge', src_id: src, dst_id: dst, terminator: null, term_kind: null, tag: null, ...more });
  const stmt = (pretty: string, tag: string | null = null, more: Record<string, unknown> = {}): P => ({ kind: 'Statement', stmt_kind: 'CallExpr', stmt_point_kind: 'PostStmt', pretty, tag, ...more });
  const cs = (...list: [string, string][]) => ({ store: 's', constraints: list.map(([symbol, range]) => ({ symbol, range })) });

  it('matches states a checker split by the checker nodes before them', () => {
    // After f(): three states with one store, tagged Note, Plain, Note, all on their way to the same block edge.
    const split = (tags: string[]) => {
      const nodes: [number, P, Record<string, unknown>?][] = [[1, edge(3, 2)], [2, stmt('f()', 'chk')]];
      const edges: [number, number][] = [[1, 2]];
      tags.forEach((tag, i) => {
        const a = 10 + i * 10;
        nodes.push([a, stmt('f()', tag), cs(['c', `{ ${tag}${i} }`])], [a + 1, edge(2, 1)], [a + 2, stmt('after', null, { stmt_kind: 'ReturnStmt' })]);
        edges.push([2, a], [a, a + 1], [a + 1, a + 2]);
      });
      return graph(nodes, edges);
    };
    // Z3 lacks the one with the other tag: that state is the range solver's only.
    const d = solverDiff(split(['Note', 'chk', 'Note']), split(['Note', 'Note']));
    assert.equal(d.ambiguous, 0);
    assert.deepEqual(d.cuts.map((c) => [c.by, c.head, c.parent, c.at, c.nodes, c.unsure]), [['range', 20, 2, 2, 3, undefined]]);
    assert.deepEqual(d.cuts[0].adds, [{ symbol: 'c', value: '{ chk1 }' }]);
    assert.deepEqual(d.only.range, [20, 21, 22]);
    // Z3 lacks one of two that nothing tells apart: all are taken as explored by both, and the place is counted.
    const same = solverDiff(split(['Note', 'chk', 'Note']), split(['chk', 'Note']));
    assert.equal(same.ambiguous, 1);
    assert.deepEqual([same.cuts, same.only.range, same.only.z3], [[], [], []]);
    // The other way round: the range solver lacks the state.
    const z = solverDiff(split(['Note', 'Note']), split(['Note', 'chk', 'Note']));
    assert.deepEqual(z.cuts.map((c) => [c.by, c.head, c.parent, c.at]), [['z3', 20, 2, 2]]);
    assert.deepEqual(z.only.z3, [20, 21, 22]);
    assert.equal(z.cuts[0].asked, undefined, 'only Z3 is asked');
  });

  it('does not explain a place behind states it could not tell apart', () => {
    // Two states with the same tag in the range solver's graph, one in Z3's; then a branch only the first one's path takes.
    const build = (n: number, withTrue: boolean) => {
      const nodes: [number, P, Record<string, unknown>?][] = [[1, edge(3, 2)], [2, stmt('f()', 'chk')]];
      const edges: [number, number][] = [[1, 2]];
      for (let i = 0; i < n; i++) {
        const a = 10 + i * 10;
        nodes.push([a, stmt('f()', 'Note'), cs(['c', `{ ${i} }`])], [a + 1, edge(2, 1)], [a + 2, stmt('r != 0', null, { stmt_kind: 'BinaryOperator' })]);
        edges.push([2, a], [a, a + 1], [a + 1, a + 2]);
        nodes.push([a + 3, edge(1, 0, { term_kind: 'Condition', terminator: 'if (r)', value: false })]);
        edges.push([a + 2, a + 3]);
        if (withTrue && i === 0) {
          nodes.push([a + 4, edge(1, 5, { term_kind: 'Condition', terminator: 'if (r)', value: true })], [a + 5, stmt('then')]);
          edges.push([a + 2, a + 4], [a + 4, a + 5]);
        }
      }
      return graph(nodes, edges);
    };
    const d = solverDiff(build(2, true), build(1, false));
    assert.equal(d.ambiguous, 1);
    assert.deepEqual(d.cuts.map((c) => [c.by, c.head, c.unsure, c.at, c.has, c.asked]), [['range', 14, true, undefined, undefined, undefined]]);
    // With one state on each side there is nothing unsure about the same branch.
    const sure = solverDiff(build(1, true), build(1, false));
    assert.equal(sure.ambiguous, 0);
    assert.deepEqual(sure.cuts.map((c) => [c.head, c.unsure, c.at]), [[14, undefined, 12]]);
  });

  it('takes a path that ends early in one graph as explored by both up to its end', () => {
    // The range solver goes on after a node where Z3's path ends (a sink there).
    const r = graph([[1, edge(2, 1)], [2, stmt('a')], [3, stmt('b')], [4, edge(1, 0)]], [[1, 2], [2, 3], [3, 4]]);
    const z = graph([[1, edge(2, 1)], [2, stmt('a')]], [[1, 2]]);
    const d = solverDiff(r, z);
    assert.deepEqual(d.only.range, [3, 4]);
    assert.deepEqual(d.only.z3, []);
    assert.deepEqual(d.cuts.map((c) => [c.by, c.head, c.parent, c.at]), [['range', 3, 2, 2]]);
  });

  it('reads case values and ranges in two\'s complement', () => {
    // A case: what the dump has for it, the block it leads to, and the formulas of its state.
    const build = (cases: [unknown, number, [string, string][]][]) => {
      const nodes: [number, P, Record<string, unknown>?][] = [[1, edge(2, 1)], [2, stmt('x')]];
      const edges: [number, number][] = [[1, 2]];
      for (const [c, block, formulas] of cases) {
        nodes.push([10 + block, edge(1, block, { term_kind: 'SwitchStmt', terminator: 'switch (x)', case: c }), cs(...formulas)], [20 + block, stmt(`body${block}`)]);
        edges.push([2, 10 + block], [10 + block, 20 + block]);
      }
      return graph(nodes, edges);
    };
    const not1 = '(not (= x #xffffffff))';
    const notRange = '(or (bvslt x #x00000001) (bvsgt x #x00000005))';
    const notBit = '(not (= b #b1))';
    const r = build([[{ lhs: '-1', rhs: null }, 3, []], [{ lhs: '1', rhs: '5' }, 4, []], [{ lhs: '1', rhs: null }, 5, []], [{ lhs: '7', rhs: null }, 6, []], ['default', 7, []]]);
    const z = build([['default', 7, [['x', not1], ['x', notRange], ['b', notBit], ['x', '(not (= x #x00000008))']]]]);
    const d = solverDiff(r, z);
    const asked = (lhs: string) => d.cuts.find((c) => (c.point.case as { lhs: string }).lhs === lhs && (lhs !== '1' || (c.point.case as { rhs: unknown }).rhs === null))?.asked;
    assert.equal(d.cuts.length, 4);
    assert.deepEqual(asked('-1'), { symbol: 'x', value: '(= x #xffffffff)' });
    assert.deepEqual(asked('1'), { symbol: 'b', value: '(= b #b1)' }, 'a one-bit literal');
    assert.deepEqual(d.cuts.find((c) => (c.point.case as { rhs: unknown }).rhs === '5')?.asked, { symbol: 'x', value: '(and (bvsge x #x00000001) (bvsle x #x00000005))' });
    assert.equal(asked('7'), undefined, 'no case carries "not 7"');
    assert.ok(d.cuts.every((c) => c.at === 2));
  });

  it('refuses graphs of different functions', () => {
    const a = graph([[1, edge(2, 1)], [2, stmt('a')]], [[1, 2]]);
    const b = graph([[1, edge(7, 6)], [2, stmt('a')]], [[1, 2]]);
    assert.throws(() => solverDiff(a, b), /do not start at the same program point/);
  });

  it('puts the two runs side by side, named as the Exploded graph tab names nodes', () => {
    const fn = 'z3_refined';
    const range = { graph: dump('range', fn), stderr: printed('range', fn) };
    const z3 = { graph: dump('z3', fn), stderr: printed('z3', fn) };
    const c = compareSolverRuns(fn, 'range', range, z3);
    assert.deepEqual([c.shown, c.ambiguous, c.slow], ['range', 0, false]);
    assert.deepEqual(c.runs.range, {
      nodes: 29, exploded: 64, own: 5, reports: [{ key: 'core.DivideZero|z3.c:31|Division by zero', label: 'Division by zero (z3.c:31)' }],
      ownReports: ['Division by zero (z3.c:31)'], ms: 0.3, limits: [],
    });
    assert.deepEqual(c.runs.z3, { nodes: 25, exploded: 54, own: 0, reports: [], ownReports: [], ms: 6.8, limits: [] });
    assert.equal(c.own.length, 5);
    assert.ok(c.own.every((id) => range.graph.nodes.some((n) => n.id === id)), 'ids of the graph on screen');
    assert.equal(c.parts.length, 1);
    const p = c.parts[0];
    assert.deepEqual([p.by, p.head, p.at, p.nodes, p.reports, p.atId], ['range', '#52', '#51', 5, 1, undefined]);
    assert.equal(range.graph.nodes.find((n) => n.id === p.headId)!.points[0].node_id, 52);
    assert.equal(p.asked?.value, '(= (bvadd reg_$1 reg_$1) #x00000032)');
    assert.equal((p as unknown as Record<string, unknown>).box, undefined);
    // With Z3's graph on screen the same place is a node of that graph: where the range solver goes on.
    const onZ3 = compareSolverRuns(fn, 'z3', range, z3);
    assert.deepEqual(onZ3.own, []);
    assert.deepEqual([onZ3.parts[0].head, onZ3.parts[0].headId, onZ3.parts[0].at], ['#52', undefined, '#51']);
    assert.ok(z3.graph.nodes.find((n) => n.id === onZ3.parts[0].atId)!.points.some((q) => q.node_id === 51));
    // A run of 15 s or more may hold a query that ran out of time.
    const slow = compareSolverRuns(fn, 'range', range, { ...z3, stderr: z3.stderr.replace('0.0068 ( 97.1%)', '15.2000 ( 97.1%)') });
    assert.deepEqual([slow.runs.z3.ms, slow.slow], [15200, true]);
    // Same paths, more exploded nodes: Z3 keeps apart what the range solver merges.
    const both = (name: string) => compareSolverRuns(name, 'range', { graph: dump('range', name), stderr: printed('range', name) }, { graph: dump('z3', name), stderr: printed('z3', name) });
    const merge = both('z3s_merge');
    assert.deepEqual([merge.parts, merge.runs.range.nodes, merge.runs.z3.nodes, merge.runs.range.own, merge.runs.z3.own], [[], 40, 52, 0, 0]);
    assert.deepEqual([merge.runs.range.exploded, merge.runs.z3.exploded], [83, 107]);
    // Same paths and the same exploded nodes, in one node more: Z3's state changes where the range solver's does not.
    const kept = both('z3_kept');
    assert.deepEqual([kept.parts, kept.runs.range.exploded, kept.runs.z3.exploded, kept.runs.range.nodes, kept.runs.z3.nodes], [[], 29, 29, 13, 14]);
  });

  /** A runner whose "other" run writes a recorded dump. */
  const fakeRunner = (other: { dot?: string; stderr?: string; code?: number; aborted?: boolean; ms?: number }) => {
    const calls: { fn: string | undefined; trim: boolean; cc1Args: string[]; extra: string[] }[] = [];
    const runner: CompareSolversInput['runner'] = {
      async runExplodedGraph(_file, fn, trim, fo, extra = []) {
        calls.push({ fn, trim, cc1Args: fo?.cc1Args ?? [], extra });
        if (other.ms) {
          await new Promise((done) => setTimeout(done, other.ms));
        }
        const dotPath = path.join(work, `other-${calls.length}-${Math.random().toString(36).slice(2)}.dot`);
        if (other.dot !== undefined) {
          fs.writeFileSync(dotPath, other.dot);
        }
        return { args: ['clang'], cwd: work, stdout: '', stderr: other.stderr ?? '', code: other.code ?? 0, aborted: other.aborted, dotPath };
      },
    };
    return { runner, calls };
  };
  const raw = (solver: Solver, fn: string) => zlib.gunzipSync(fs.readFileSync(path.join(dumps, `${solver}-${fn}.dot.gz`))).toString('utf8');
  const input = (shown: Solver, fn: string, runner: CompareSolversInput['runner'], more: Partial<CompareSolversInput> = {}): CompareSolversInput => {
    const dotPath = path.join(work, `shown-${shown}-${fn}.dot`);
    fs.writeFileSync(dotPath, raw(shown, fn));
    return {
      runner, file: 'z3.c', functionName: fn, extraCheckers: ['debug.Stats'],
      fileOptions: { analyzerConfig: { 'max-nodes': '1000' }, cc1Args: shown === 'z3' ? ['-x', '-analyzer-constraints=z3'] : ['-x'], extraArgs: [] },
      shown: { dotPath, stderr: printed(shown, fn) }, z3Flag: 'z3', maxBytes: 1 << 30, ...more,
    };
  };

  it('runs the other solver with the options of the run on screen', async () => {
    const fn = 'z3_refuted';
    const z = fakeRunner({ dot: raw('z3', fn), stderr: printed('z3', fn) });
    const c = await compareSolvers(input('range', fn, z.runner, { z3Flag: 'unsupported-z3' }));
    assert.deepEqual(z.calls, [{ fn, trim: false, cc1Args: ['-x', '-analyzer-constraints=unsupported-z3', '-analyzer-display-progress'], extra: ['debug.Stats'] }]);
    assert.deepEqual([c.shown, c.runs.range.nodes, c.runs.z3.nodes, c.parts.map((p) => p.head)], ['range', 26, 21, ['#38']]);
    assert.deepEqual(c.runs.range.ownReports, ["Dereference of null pointer (loaded from variable 'p') (z3.c:19)"]);
    assert.deepEqual(fs.readdirSync(work).filter((f) => f.startsWith('other-')), [], 'the dump of the other run is removed');
    // From Z3's graph: the range solver runs, with the flag taken out.
    const r = fakeRunner({ dot: raw('range', fn), stderr: printed('range', fn) });
    const back = await compareSolvers(input('z3', fn, r.runner));
    assert.deepEqual(r.calls[0].cc1Args, ['-x', '-analyzer-constraints=range', '-analyzer-display-progress'], 'named: a flag elsewhere in the command may say z3');
    // The solver of the run on screen can come from elsewhere than the file's flags (the driver flags): then it is given.
    const given = fakeRunner({ dot: raw('range', fn), stderr: printed('range', fn) });
    const viaDriver = await compareSolvers({ ...input('range', fn, given.runner), shown: { ...input('z3', fn, given.runner).shown, solver: 'z3' } });
    assert.deepEqual([viaDriver.shown, given.calls[0].cc1Args], ['z3', ['-x', '-analyzer-constraints=range', '-analyzer-display-progress']]);
    // A flag that is there twice with one value each stays twice.
    const twice = fakeRunner({ dot: raw('z3', fn), stderr: printed('z3', fn) });
    const two = input('range', fn, twice.runner);
    await compareSolvers({ ...two, fileOptions: { ...two.fileOptions, cc1Args: ['-analyzer-max-loop', '8', '-analyzer-inline-max-stack-depth', '8', '-analyzer-display-progress'] } });
    assert.deepEqual(twice.calls[0].cc1Args, ['-analyzer-max-loop', '8', '-analyzer-inline-max-stack-depth', '8', '-analyzer-display-progress', '-analyzer-constraints=z3']);
    assert.deepEqual([back.shown, back.own, back.parts.map((p) => [p.by, p.head, p.headId, p.at])], ['z3', [], [['range', '#38', undefined, '#37']]]);
    assert.ok(back.parts[0].atId);
  });

  it('says why there is nothing to compare', async () => {
    const fn = 'z3_kept';
    const fails = async (other: Parameters<typeof fakeRunner>[0], more: Partial<CompareSolversInput> = {}) => {
      try {
        await compareSolvers(input('range', fn, fakeRunner(other).runner, more));
      } catch (e) {
        return (e as Error).message;
      }
      return 'no error';
    };
    assert.equal(await fails({ stderr: "error: analyzer constraint manager 'z3' is only available if LLVM was built with -DLLVM_ENABLE_Z3_SOLVER=ON\n", code: 1 }), NO_Z3_TEXT);
    assert.match(await fails({ stderr: "error: invalid value 'z3' in '-analyzer-constraints=z3'\n", code: 1 }), /invalid value 'z3'/);
    assert.equal(await fails({ aborted: true, code: 1 }), 'cancelled');
    assert.match(await fails({ code: 1 }), /wrote no exploded graph \(exit 1\)/);
    // The runner kills clang at its time limit: no message, and the time is up.
    assert.match(await fails({ code: 1, ms: 40 }, { timeoutMs: 20 }), /did not finish with the Z3 solver within/);
    assert.match(await fails({ dot: raw('z3', fn) }, { maxBytes: 1000 }), /too large to compare/);
    const gone = input('range', fn, fakeRunner({ dot: raw('z3', fn) }).runner);
    fs.rmSync(gone.shown.dotPath);
    await assert.rejects(compareSolvers(gone), /not on disk any more/);
    // Another function's graph is not this one's.
    assert.match(await fails({ dot: raw('z3', 'z3s_switch') }), /do not start at the same program point|too different/);
  });

  it('has dumps of the demo sources as they are', () => {
    // A line added to an example moves what the dumps point at: then scripts/z3-solver-fixtures.js makes them again.
    const lines = (f: string) => fs.readFileSync(path.join(root, 'examples', 'demo', 'src', f), 'utf8').split('\n');
    for (const [fn, file, code] of [
      ['z3_refuted', 'z3.c', '(x & 1) ^ 1'], ['z3_refined', 'z3.c', 'x + x == 50'], ['z3s_call', 'z3solver.c', 'v + v == 7'], ['z3s_fold', 'z3solver.c', 'x == 5'],
      ['z3s_loop', 'z3solver.c', 'n + i == n + 5'], ['z3s_switch', 'z3solver.c', 'switch (n * 2)'], ['z3s_split', 'z3solver.c', 'isalpha(c)'], ['z3s_false', 'z3solver.c', 'x + x != 7'],
      ['z3s_method', 'z3solver.cpp', 'c.twice() == 7'],
    ]) {
      const at = real(fn).cuts[0].point.location!;
      assert.equal(at.file, file, fn);
      assert.ok(lines(file)[at.line - 1].includes(code), `${fn}: line ${at.line} of ${file} is "${lines(file)[at.line - 1]}"`);
    }
  });

  it('finds the name this clang has for the Z3 solver', async (t) => {
    if (process.platform === 'win32') {
      t.skip('the stand-in clangs are shell scripts');
      return;
    }
    // Stand-ins that take one name for the solver, as a clang built with Z3 does: "z3" up to clang 22, "unsupported-z3" from clang 23.
    const standIn = (name: string, takes: string) => {
      const p = path.join(work, name);
      const script = [
        '#!/bin/sh',
        'for a in "$@"; do case "$a" in',
        `  -analyzer-constraints=${takes}) exit 0;;`,
        `  -analyzer-constraints=*) echo "error: invalid value '\${a#*=}' in '$a'" >&2; exit 1;;`,
        'esac; done',
        `exec "${CLANG}" "$@"`,
      ];
      fs.writeFileSync(p, script.join('\n') + '\n', { mode: 0o755 });
      return p;
    };
    const old = await checkToolchain(standIn('clang-z3-old', 'z3'), EXTDEF);
    assert.deepEqual([old.z3, old.z3Solver], [true, 'z3']);
    const renamed = await checkToolchain(standIn('clang-z3-renamed', 'unsupported-z3'), EXTDEF);
    assert.deepEqual([renamed.z3, renamed.z3Solver], [true, 'unsupported-z3']);
    assert.match(toolchainSummary(renamed), /Z3: yes \(-analyzer-constraints=unsupported-z3\)/);
    const none = await checkToolchain(standIn('clang-z3-none', 'neither'), EXTDEF);
    assert.deepEqual([none.z3, none.z3Solver], [false, undefined]);
    assert.match(toolchainSummary(none), /Z3: no/);
    const mine = await checkToolchain(CLANG, EXTDEF);
    assert.equal(mine.z3, mine.z3Solver !== undefined);
  });

  it('compares the two solvers of this clang, or says that it has no Z3', async (t) => {
    const tc = await checkToolchain(CLANG, EXTDEF);
    const demo = (f: string) => path.join(root, 'examples', 'demo', 'src', f);
    /** The function explored as the extension does it for the graph on screen, then compared with the other solver's run. */
    const compare = async (file: string, fn: string, shown: Solver) => {
      const fo = { analyzerConfig: {}, cc1Args: [...(shown === 'z3' ? [`-analyzer-constraints=${tc.z3Solver}`] : []), '-analyzer-display-progress'], extraArgs: [] };
      const r = await runner.runExplodedGraph(demo(file), fn, false, fo, ['debug.Stats']);
      if (egraphOrSkip(t, r) === undefined) {
        return undefined;
      }
      try {
        return await compareSolvers({
          runner, file: demo(file), functionName: fn, fileOptions: fo, extraCheckers: ['debug.Stats'],
          shown: { dotPath: r.dotPath, stderr: r.stderr }, z3Flag: tc.z3Solver ?? 'z3', maxBytes: 1 << 30, timeoutMs: 60_000,
        });
      } finally {
        fs.rmSync(r.dotPath, { force: true });
      }
    };
    if (!tc.z3Solver) {
      let said = 'no error';
      try {
        if ((await compare('z3.c', 'z3_refined', 'range')) === undefined) {
          return;
        }
      } catch (e) {
        said = (e as Error).message;
      }
      assert.equal(said, NO_Z3_TEXT);
      return;
    }
    const refined = await compare('z3.c', 'z3_refined', 'range');
    if (!refined) {
      return;
    }
    assert.deepEqual([refined.shown, refined.ambiguous, refined.parts.length], ['range', 0, 1], JSON.stringify(refined.parts));
    const p = refined.parts[0];
    assert.deepEqual([p.by, p.point.pretty, p.reports, p.decided], ['range', 'x + x == 50', 1, undefined]);
    assert.match(p.asked?.value ?? '', /^\(= \(bvadd (reg_\$\d+) \1\) #x00000032\)$/);
    assert.deepEqual(p.has?.map((c) => c.symbol.replace(/\$\d+/, '$')), ['(reg_$<int x>) > 10', '(reg_$<int x>) < 20']);
    assert.ok(p.headId && refined.own.includes(p.headId));
    assert.deepEqual([refined.runs.z3.reports, refined.runs.range.ownReports.length, refined.runs.z3.own], [[], 1, 0]);
    assert.ok(refined.runs.range.ms !== undefined && refined.runs.z3.ms !== undefined, 'both runs say how long the exploration took');
    // From Z3's graph the same place is the node the range solver takes one more branch from.
    const back = (await compare('z3.c', 'z3_refined', 'z3'))!;
    assert.deepEqual([back.shown, back.own, back.parts.map((q) => [q.by, q.point.pretty, !!q.atId, q.headId])], ['z3', [], [['range', 'x + x == 50', true, undefined]]]);
    assert.deepEqual([back.runs.range.nodes, back.runs.z3.nodes], [refined.runs.range.nodes, refined.runs.z3.nodes]);
    // A real bug: the same paths, and the same report.
    const kept = (await compare('z3.c', 'z3_kept', 'range'))!;
    assert.deepEqual([kept.parts, kept.runs.range.ownReports, kept.runs.z3.ownReports, kept.runs.z3.reports.length], [[], [], [], 1]);
    // A condition Z3 folds, a case of a switch, a state a checker splits off, an inlined call, a loop, a false branch, and C++.
    const first = async (file: string, fn: string) => (await compare(file, fn, 'range'))!.parts.map((q) => [q.by, q.point.pretty ?? q.point.terminator, q.decided, !!q.asked]);
    assert.deepEqual(await first('z3solver.c', 'z3s_fold'), [['range', 'x == 5', true, false]]);
    assert.deepEqual(await first('z3solver.c', 'z3s_switch'), [['range', 'switch n * 2', undefined, true]]);
    assert.deepEqual(await first('z3solver.c', 'z3s_split'), [['range', 'isalpha(c)', undefined, false]]);
    assert.deepEqual(await first('z3solver.c', 'z3s_call'), [['range', 'v + v == 7', undefined, true]]);
    assert.deepEqual(await first('z3solver.c', 'z3s_loop'), [['range', 'n + i == n + 5', undefined, true], ['range', 'n + i == n + 5', undefined, true]]);
    assert.deepEqual(await first('z3solver.c', 'z3s_merge'), []);
    assert.deepEqual(await first('z3solver.c', 'z3s_false'), [['range', 'x + x != 7', undefined, true]]);
    assert.deepEqual(await first('z3solver.cpp', 'z3s_method(const Counter &)'), [['range', 'c.twice() == 7', undefined, true]]);
  });
});

describe('debug checker coverage', () => {
  it('knows every debug checker of this clang and every one in the DebugChecks docs', async () => {
    const { DEBUG_CHECKERS } = await import('../src/debugCheckers');
    const help = await runner.checkerHelp();
    const dev = parseCheckerHelp(help.developer).map((c) => c.name).filter((n) => n.startsWith('debug.'));
    assert.ok(dev.length >= 14, `found ${dev.length} debug checkers`);
    assert.deepEqual(dev.filter((n) => !(n in DEBUG_CHECKERS)), [], 'debug checkers without a coverage entry');
    // The list on https://clang.llvm.org/docs/analyzer/developer-docs/DebugChecks.html
    const documented = [
      'debug.DumpCallGraph', 'debug.ViewCallGraph', 'debug.DumpCFG', 'debug.ViewCFG', 'debug.DumpDominators',
      'debug.DumpLiveVars', 'debug.DumpLiveExprs', 'debug.ViewExplodedGraph', 'debug.DumpCalls', 'debug.DumpTraversal',
      'debug.TaintTest', 'debug.ExprInspection', 'debug.Stats', 'debug.ReportStmts',
    ];
    assert.deepEqual(documented.filter((n) => !(n in DEBUG_CHECKERS)), []);
    const all = [...parseCheckerHelp(help.stable), ...parseCheckerHelp(help.alpha)];
    assert.ok(all.some((c) => c.name === 'unix.Malloc'));
    assert.ok(all.some((c) => c.name === 'core.UndefinedBinaryOperatorResult' && c.description.length > 0));
  });

  it('never runs external viewers or debug.CheckerDocumentation', async () => {
    const r = await runner.runExplodedGraph(path.join(fixtures, 'sample.c'), 'compute', false, {
      analyzerConfig: {},
      cc1Args: [],
      extraArgs: [],
      checkers: ['core', 'debug.ViewExplodedGraph', 'debug.CheckerDocumentation'],
    });
    const flag = r.args.find((a) => a.startsWith('-analyzer-checker='));
    assert.equal(flag, '-analyzer-checker=core');
    assert.equal(r.code, 0, r.stderr);
  });

  it('explains a missing exploded graph from a release clang 14 or older', () => {
    assert.match(egraphDumpProblem('Warning: dumping graph requires assertions\n') ?? '', /clang 15 or newer/);
    assert.equal(egraphDumpProblem('warning: something else'), undefined);
  });
});

describe('checker behavior', () => {
  const file = () => path.join(fixtures, 'leak.c');
  const fo = { analyzerConfig: {}, cc1Args: [], extraArgs: [], checkers: ['core', 'unix.Malloc', 'debug.ExprInspection'] };

  it('groups a report with its bug path, collects stats and printState output', async (t) => {
    const r = await runner.runExplodedGraph(file(), 'process', false, fo, ['debug.Stats']);
    const diags = parseClangDiagnostics(r.stderr);
    const reports = groupReports(diags).filter((x) => x.checker !== 'debug.Stats');
    const leak = reports.find((x) => x.checker === 'unix.Malloc');
    assert.ok(leak, 'leak reported');
    assert.match(leak!.message, /leak/i);
    assert.ok(leak!.path.length >= 3, 'has path notes');
    assert.ok(leak!.path.some((n) => /allocated/i.test(n.message)));
    const stats = parseStats(diags);
    assert.equal(stats.length, 1);
    assert.equal(stats[0].function, 'process');
    assert.ok(stats[0].totalBlocks > 3);
    assert.equal(stats[0].exhausted, false);
    const states = parsePrintStateDumps(r.stdout + '\n' + r.stderr) as any[];
    assert.ok(states.length >= 1);
    assert.ok('store' in states[0]);

    const dot = egraphOrSkip(t, r);
    if (!dot) return;
    const g = parseExplodedGraphDot(dot);
    const actors = checkerActivity(g);
    const modeling = actors.find((a) => a.name === 'unix.DynamicMemoryModeling');
    assert.ok(modeling && modeling.stateChanges >= 1, 'malloc state changes are tracked');
    assert.ok(modeling!.events.some((e) => e.kind === 'state' && e.after?.some((l) => /Allocated/.test(l))));
    assert.ok(actors.some((a) => a.name === 'MallocChecker' && a.taggedNodes >= 1), 'leak transition tagged');
    assert.ok(!actors.some((a) => a.name === 'ExprEngine'));
    assert.ok(g.nodes.some((n) => n.hasReport));
    // The leak's node is tagged by the modeling part: the focus checker finds it under the name clang printed, too.
    const owners = reportOwners(g, { reports, resolve: (f) => path.resolve(r.cwd, f) });
    const leakNode = g.nodes.find((n) => n.points.some((p) => p.has_report && /DeadSymbolsLeak/.test(String(p.tag))))!;
    assert.deepEqual(owners[leakNode.id], ['unix.Malloc', 'MallocChecker']);
    assert.deepEqual(Object.keys(owners).sort(), g.nodes.filter((n) => n.hasReport).map((n) => n.id).sort());
    assert.doesNotMatch(egraphToDot(g), /#ffb3b3/i, 'the panel paints the focus checker\'s reports red, the dot has none');
  });

  it('a tight budget shows up as exhausted with sink points', async () => {
    const r = await runner.runExplodedGraph(path.join(fixtures, 'sample.c'), 'compute', false,
      { ...fo, analyzerConfig: { 'max-nodes': '20' } }, ['debug.Stats']);
    const stats = parseStats(parseClangDiagnostics(r.stderr));
    assert.equal(stats[0]?.emptyWorkList, false, 'stopped with work left');
    assert.equal(stats[0]?.budgetHit, true);
    // A block visit limit instead produces sink points.
    const r2 = await runner.run(path.join(fixtures, 'sample.c'), ['-analyzer-checker=core,debug.Stats', '-analyzer-max-loop', '1'], {
      analyzeFunction: 'compute',
    });
    const s2 = parseStats(parseClangDiagnostics(r2.stderr));
    assert.equal(s2[0]?.exhausted, true);
    assert.ok(s2[0].sinkPoints.length >= 1);
    assert.equal(s2[0].sinkPoints[0].line, 19);
  });

  it('traces calls, branches and checker callbacks', async () => {
    const calls = await runner.runWithPathCheckers(file(), ['debug.DumpCalls'], {}, 'process', fo);
    const ct = parseTrace('debug.DumpCalls', calls.stdout + calls.stderr);
    assert.ok(ct.some((l) => /^malloc\(n\)/.test(l.text)));
    assert.ok(ct.some((l) => l.text.startsWith('Returning ')));
    assert.ok(!ct.some((l) => /program_state|"store"/.test(l.text)), 'printState output is not part of the trace');
    const trav = await runner.runWithPathCheckers(file(), ['debug.DumpTraversal'], {}, 'process', fo);
    const tt = parseTrace('debug.DumpTraversal', trav.stdout + trav.stderr);
    assert.deepEqual(tt.filter((l) => l.line).map((l) => `${l.line} ${l.text}`).slice(0, 2), ['9 IfStmt', '11 IfStmt']);
    const order = await runner.runWithPathCheckers(file(), ['debug.AnalysisOrder'], { 'debug.AnalysisOrder:*': 'true' }, 'process', fo);
    const ot = parseTrace('debug.AnalysisOrder', order.stdout + order.stderr);
    assert.ok(ot.some((l) => /^PreCall \(malloc\)/.test(l.text)));
    assert.ok(ot.some((l) => l.text === 'EndFunction'));
  });

  it('dumps the effective config including what we set', async () => {
    const r = await runner.runDebugChecker(file(), 'debug.ConfigDumper', undefined, {
      ...fo,
      analyzerConfig: { 'max-inlinable-size': '7' },
    });
    const cfg = parseConfigDump(r.stdout + r.stderr);
    assert.equal(cfg['max-inlinable-size'], '7');
    assert.ok(Object.keys(cfg).some((k) => k.includes(':')), 'includes checker options');
  });
});

describe('taint propagation', () => {
  const taintDir = path.join(root, 'test', 'fixtures', 'taint');
  const demo = path.join(root, 'examples', 'demo');
  const flowsC = path.join(taintDir, 'flows.c');
  const flowsCxx = path.join(taintDir, 'flows.cpp');
  const othersC = path.join(taintDir, 'others.c');
  const demoFlow = path.join(demo, 'src', 'taint_flow.c');
  let dir: string;
  let taintRunner: ClangRunner;
  let db: string;
  let ctuDir: string;
  let index: CtuIndex | undefined;
  // The names of clang 18; before() takes the ones this clang has. TAINT is the checker that reports.
  let TAINT = 'alpha.security.taint.TaintPropagation';
  let BOUNDS = 'alpha.security.ArrayBoundV2';
  let CONFIG = 'alpha.security.taint.TaintPropagation:Config';
  let NAMES: string[] = [];
  const SYSTEM = /^Untrusted data is passed to a system call/;
  const INDEX = /tainted index/;

  before(async () => {
    dir = fs.mkdtempSync(path.join(work, 'taint-'));
    db = path.join(dir, 'compile_commands.json');
    fs.writeFileSync(db, JSON.stringify([
      ...['flows.c', 'rows.c', 'others.c'].map((f) => ({ directory: taintDir, file: f, arguments: ['cc', '-std=c11', '-c', f] })),
      { directory: taintDir, file: 'flows.cpp', arguments: ['c++', '-std=c++17', '-c', 'flows.cpp'] },
      ...['src/taint_flow.c', 'src/table.c'].map((f) => ({ directory: demo, file: f, arguments: ['cc', '-std=c11', '-Iinclude', '-c', f] })),
    ]));
    taintRunner = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: db, workspaceRoots: [dir], timeoutMs: 60_000 });
    const help = await taintRunner.checkerHelp();
    const names = [help.stable, help.alpha].flatMap((x) => parseCheckerHelp(x)).map((c) => c.name);
    NAMES = names;
    if (names.includes('optin.taint.GenericTaint')) {
      TAINT = 'optin.taint.GenericTaint';
      CONFIG = 'optin.taint.TaintPropagation:Config';
    } else if (names.includes('alpha.security.taint.GenericTaint')) {
      // clang 19: TaintPropagation only tracks, and comes on with the checker that reports.
      TAINT = 'alpha.security.taint.GenericTaint';
    }
    if (names.includes('security.ArrayBound')) {
      BOUNDS = 'security.ArrayBound';
    }
    ctuDir = path.join(dir, 'ctu');
    const res = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: db, ctuDir, jobs: 2 });
    index = res.toolMissing ? undefined : readCtuIndex(ctuDir);
  });
  after(() => taintRunner?.dispose());

  interface Flow {
    model: TaintModel | undefined;
    /** One line per step, indented by its depth: kind, statement (or "(entry)" where there is none), "in <call>", [values]. */
    tree: string[];
    step: (stmt: string) => TaintStep;
    reasons: Record<string, CallReason>;
    nodes: Set<string>;
    reports: number;
  }
  const line = (s: TaintStep) =>
    `${'  '.repeat(s.depth)}${s.kind} ${s.at ? `(${s.at})` : s.stmt}${s.call ? ` in ${s.call}` : ''} [${s.values.map((v) => [v.where, v.name].filter(Boolean).join(' → ')).join(', ')}]`;

  /** One function, run and read the way the panel does it. */
  async function flow(
    t: TestContext,
    file: string,
    fn: string,
    o: { config?: Record<string, string>; ctu?: boolean; noIndex?: boolean; checkers?: string[]; reports?: (r: BugReport[]) => BugReport[] } = {},
  ): Promise<Flow | undefined> {
    if (o.ctu && !index) {
      t.skip('set CSA_EXTDEF to build a CTU index');
      return undefined;
    }
    const config = { ...(o.ctu ? { 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': ctuDir } : {}), ...o.config };
    const fo = egraphRunOptions({ analyzerConfig: config, cc1Args: [], extraArgs: [], checkers: o.checkers ?? ['core', TAINT, BOUNDS] });
    const r = await taintRunner.runExplodedGraph(file, fn, false, fo);
    const dot = egraphOrSkip(t, r);
    if (!dot) return undefined;
    const g = parseExplodedGraphDot(dot);
    const loaded = ctuLoadedSources(r.stderr);
    const top = fn.replace(/\(.*$/, '');
    const calls = egraphCalls(g, { top, foreign: (f) => isCtuSource(f, r.cwd, loaded) });
    const all = parseClangDiagnostics(r.stderr);
    const reports = (o.reports ?? ((x) => x))(groupReports(all));
    const known = o.noIndex ? undefined : index;
    const reasons = explainCalls(calls.sites, {
      top,
      frames: calls.frames,
      edges: parseCallGraphDump(text(await taintRunner.runDebugChecker(file, 'debug.DumpCallGraph'))).edges,
      bodies: parseAnalyzedFunctions(text(await taintRunner.listFunctions(file))),
      config,
      cxx: file.endsWith('.cpp'),
      ctu: { on: !!o.ctu, dir: known ? ctuDir : undefined, index: known, notIndexed: 0, loaded, importErrors: ctuImportErrors(all) },
    });
    const model = taintFlows(g, calls, {
      warnings: reportWarnings(g, { reports, resolve: (f) => path.resolve(r.cwd, f) }),
      hasBody: (site) => hasBodyElsewhere(reasons[site]),
    });
    const steps = model?.steps ?? [];
    return {
      model,
      tree: steps.map(line),
      step: (stmt) => {
        const s = steps.find((x) => x.stmt === stmt);
        assert.ok(s, `no step for ${stmt} in\n${steps.map(line).join('\n')}`);
        return s!;
      },
      reasons,
      nodes: new Set(g.nodes.map((n) => n.id)),
      reports: reports.length,
    };
  }

  it('reads the taint map of a state, and the tainted symbols a value carries', () => {
    const env = 'conj_$1{char *, LC1, S51164, #1}';
    const inBuf = 'derived_$7{conj_$4{char, LC1, S51019, #1},Element{buf,0 S64b,char}}';
    assert.deepEqual(
      taintedSymbols({ checker_messages: [{ checker: 'unix.Malloc', messages: ['x'] }, { checker: 'the.taint.checker', messages: ['Tainted symbols:', `${env} : 0`, `${inBuf} : 0`, ''] }] }),
      { checker: 'the.taint.checker', symbols: [env, inBuf] },
    );
    assert.equal(taintedSymbols({ checker_messages: null }), undefined);
    assert.equal(taintedSymbols(null), undefined);

    // A symbol in the value, a pointer into its region, arithmetic on it.
    assert.deepEqual(carried(env, [env]), [env]);
    assert.deepEqual(carried(`&Element{SymRegion{${env}},3 S64b,char}`, [env]), [env]);
    assert.deepEqual(carried(`(${env}) * 4 + 1`, ['conj_$9{int, LC1, S1, #1}', env]), [env]);
    assert.deepEqual(carried('conj_$11{int, LC1, S51164, #1}', [env]), [], 'another symbol whose number starts the same');
    // A derived symbol is tainted with its parent, not with the region it was read from.
    assert.deepEqual(carried(inBuf, ['conj_$4{char, LC1, S51019, #1}']), ['conj_$4{char, LC1, S51019, #1}']);
    assert.deepEqual(carried(inBuf, [inBuf]), [inBuf]);
    assert.deepEqual(carried(`derived_$9{conj_$8{int, LC1, S3, #1},Element{SymRegion{${env}},0 S64b,char}}`, [env]), []);
    // A string's length and a buffer's size are symbols of their own.
    assert.deepEqual(carried(`meta_$2{SymRegion{${env}},unsigned long}`, [env]), []);
    assert.deepEqual(carried(`extent_$3{SymRegion{${env}}}`, [env]), []);
    assert.deepEqual(carried(undefined, [env]), []);

    assert.deepEqual(callArguments('snprintf(buf, sizeof buf, "ls %s, %d", name)'), ['buf', 'sizeof buf', '"ls %s, %d"', 'name']);
    assert.deepEqual(callArguments('f(a, g(b, c), h[i, j], \'(\')'), ['a', 'g(b, c)', 'h[i, j]', "'('"]);
    assert.deepEqual(callArguments('getchar()'), []);
    assert.deepEqual(callArguments('obj.read(&n)'), ['&n']);
    assert.equal(callArguments('std::cin >> n'), undefined);
    assert.equal(callArguments('e'), undefined);

    // The part that reports, when this clang has it and the run does not.
    const clang19 = ['core.DivideZero', 'alpha.security.taint.GenericTaint', 'alpha.security.taint.TaintPropagation'];
    assert.equal(taintReporterOff(clang19, ['core', 'alpha.security.taint.TaintPropagation', 'debug.TaintTest']), 'alpha.security.taint.GenericTaint');
    assert.equal(taintReporterOff(clang19, ['core', 'alpha.security.taint.GenericTaint']), undefined);
    assert.equal(taintReporterOff(clang19, ['alpha.security.taint']), undefined, 'on with its package');
    assert.equal(taintReporterOff(clang19, ['alpha.security.tai']), 'alpha.security.taint.GenericTaint', 'a package is a whole name part');
    assert.equal(taintReporterOff(['optin.taint.GenericTaint', 'optin.taint.TaintPropagation'], ['core', 'optin.taint.TaintPropagation']), 'optin.taint.GenericTaint');
    assert.equal(taintReporterOff(['core.DivideZero', 'alpha.security.taint.TaintPropagation'], ['core', 'alpha.security.taint.TaintPropagation']), undefined, 'clang 18: one checker tracks and reports');
    // Only when the map is the tracking part's: a checker of the user's that prints it says nothing about clang's.
    assert.equal(taintReporterOff(clang19, ['core', 'alpha.security.taint.TaintPropagation'], 'alpha.security.taint.TaintPropagation'), 'alpha.security.taint.GenericTaint');
    assert.equal(taintReporterOff(clang19, ['core', 'demo.PacketSource', 'demo.TaintPrinter'], 'demo.TaintPrinter'), undefined);

    assert.equal(baseRegion('Element{buf,0 S64b,char}'), 'buf');
    assert.equal(baseRegion('r.len'), 'r');
    assert.equal(baseRegion('Element{SymRegion{conj_$1{char *, LC1, S5, #1}},2 S64b,char}'), 'SymRegion{conj_$1{char *, LC1, S5, #1}}');
    assert.equal(baseRegion('SymRegion{reg_$0<const Request * this>}.raw'), 'SymRegion{reg_$0<const Request * this>}');
    assert.equal(baseRegion('Base{d,Shape}.side'), 'd');
    assert.equal(symbolRegion(inBuf), 'Element{buf,0 S64b,char}');
    assert.equal(symbolRegion('reg_$0<FILE * stdin>'), 'stdin');
    assert.equal(symbolRegion('reg_$1<const char * SymRegion{reg_$0<const Request * this>}.raw>'), 'SymRegion{reg_$0<const Request * this>}.raw');
    assert.equal(symbolRegion(env), undefined);

    const report = (checker: string | undefined, message: string, notes: string[] = []) =>
      ({ checker, severity: 'warning', message, file: 'a.c', line: 1, column: 1, path: notes.map((n) => ({ file: 'a.c', line: 1, column: 1, severity: 'note', message: n })) });
    assert.ok(isTaintReport(report('alpha.security.taint.TaintPropagation', 'Untrusted data is passed to a system call')));
    assert.ok(isTaintReport(report('optin.taint.GenericTaint', 'x')));
    assert.ok(isTaintReport(report('core.DivideZero', 'Division by a tainted value, possibly zero')));
    assert.ok(isTaintReport(report('some.Checker', 'x', ['Taint originated here'])));
    assert.ok(!isTaintReport(report('core.DivideZero', 'Division by zero')));
    assert.ok(!isTaintReport(report('debug.TaintTest', 'tainted')), 'it marks every tainted expression');
  });

  it('lists a source, a propagation and a sink, each under the step it takes a value from', async (t) => {
    const env = await flow(t, flowsC, 't_env');
    if (!env) return;
    assert.deepEqual(env.tree, ['source getenv("T_CMD") [return value → cmd]', '  sink system(cmd) [1st argument]']);
    assert.match(env.model!.checker, /taint/i);
    const [source, sink] = env.model!.steps;
    assert.deepEqual([source.id, source.from, sink.from, source.stmtKind, source.call], [0, [], [0], 'CallExpr', undefined]);
    const lineOf = (text: string) => fs.readFileSync(flowsC, 'utf8').split('\n').findIndex((l) => l.includes(text)) + 1;
    assert.deepEqual([source.location?.line, sink.location?.line], [lineOf('getenv("T_CMD")'), lineOf('system(cmd)')]);
    assert.ok([...source.nodes, ...sink.nodes].every((id) => env.nodes.has(id)) && source.nodes.length === 1 && sink.nodes.length === 1);
    assert.match(source.values[0].symbol, /^conj_\$\d+\{char \*/, 'the raw symbol stays with the value');
    assert.equal(sink.checker, TAINT);
    assert.match(sink.message!, SYSTEM);

    const copy = await flow(t, flowsC, 't_copy');
    assert.deepEqual(copy!.tree, [
      'source getenv("T_NAME") [return value → name]',
      '  propagation snprintf(buf, sizeof buf, "ls %s", name) [return value, 1st argument]',
      '    sink system(buf) [1st argument]',
    ]);
    assert.match(copy!.step('system(buf)').values[0].symbol, /^derived_\$\d+\{.*Element\{buf,/, 'what the buffer holds, not the pointer');

    // Arithmetic and an inlined call change no symbol of the map: no step. The sink is the array bound checker's.
    const idx = await flow(t, flowsC, 't_index');
    assert.deepEqual(idx!.tree, ['source getenv("T_INDEX") [return value → s]', '  propagation atoi(s) [return value → i]', '    sink table[scale(i)] [scale(i)]']);
    const sunk = idx!.step('table[scale(i)]');
    assert.equal(sunk.checker, BOUNDS);
    assert.match(sunk.message!, INDEX);
    assert.deepEqual(sunk.from, [idx!.step('atoi(s)').id], 'from the step whose symbol is in the index, not from every step above');

    // An assignment names the field it stores to.
    const field = await flow(t, flowsC, 't_field');
    assert.deepEqual(field!.tree, ['source getenv("T_INDEX") [return value → r.raw]', '  propagation atoi(r.raw) [return value → r.len]', '    sink table[r.len] [r.len]']);

    // Two sources into one call: under the first, and it takes from both.
    const two = await flow(t, flowsC, 't_two');
    assert.deepEqual(two!.tree, [
      'source getenv("T_A") [return value → a]',
      '  propagation snprintf(buf, sizeof buf, "%s %s", a, b) [return value, 1st argument]',
      '    sink system(buf) [1st argument]',
      'source getenv("T_B") [return value → b]',
    ]);
    assert.deepEqual(two!.step('snprintf(buf, sizeof buf, "%s %s", a, b)').from, [two!.step('getenv("T_A")').id, two!.step('getenv("T_B")').id]);
  });

  it('has one step per statement for a loop, and one per call site for an inlined helper', async (t) => {
    // stdin is taken for tainted where it is passed: a step before the call, and the rule's step after it.
    const loop = await flow(t, flowsC, 't_loop');
    if (!loop) return;
    assert.deepEqual(loop.tree, [
      'source fgets(line, sizeof line, stdin) [3rd argument]',
      '  propagation fgets(line, sizeof line, stdin) [return value, 1st argument]',
      '    propagation atoi(line) [return value → total]',
    ]);
    assert.deepEqual(loop.model!.steps.map((s) => s.nodes.length), [3, 3, 3], 'three iterations');

    const sites = await flow(t, flowsC, 't_sites');
    assert.deepEqual(sites!.tree, [
      'source getenv("T_A") [return value → a]',
      '  propagation atoi(s) in to_int(a) [return value]',
      '    stop opaque(x) [return value]',
      'source getenv("T_B") [return value → b]',
      '  propagation atoi(s) in to_int(b) [return value]',
      '    stop opaque(y) [return value]',
    ]);
  });

  it('finds the calls that drop the taint: a new return value, a buffer the call may write to, a global', async (t) => {
    const lost = await flow(t, flowsC, 't_lost');
    if (!lost) return;
    assert.deepEqual(lost.tree, ['source getenv("T_INDEX") [return value → s]', '  propagation atoi(s) [return value → i]', '    stop opaque(i) [return value → m]']);
    assert.equal(lost.reports, 0, 'the index is a new symbol: nothing to report');
    const stop = lost.step('opaque(i)');
    assert.equal(lost.reasons[stop.site!]?.kind, 'no-body', 'the reason the call was not inlined is under the step\'s site');
    assert.match(stop.values[0].symbol, /^conj_\$\d+\{int/);

    // What an argument points to: new after a call that may write to it, kept after one that takes it as const.
    const scrub = await flow(t, flowsC, 't_scrub');
    assert.deepEqual(scrub!.tree.slice(1), ['  propagation fgets(buf, sizeof buf, stdin) [return value, 1st argument]', '    stop scrub(buf) [1st argument]']);
    assert.equal(scrub!.reports, 0);
    const peek = await flow(t, flowsC, 't_peek');
    assert.deepEqual(peek!.tree.slice(1), ['  propagation fgets(buf, sizeof buf, stdin) [return value, 1st argument]', '    sink system(buf) [1st argument]']);

    // A global: the call took no tainted value at all.
    const global = await flow(t, flowsC, 't_global');
    assert.deepEqual(global!.tree, ['source getenv("T_INDEX") [return value → s]', '  propagation atoi(s) [return value → g_len]', '    stop log_event("parsed") [g_len]']);
    assert.equal(global!.reports, 0);

    // A call that returns nothing is a step only when its body is known to be elsewhere.
    const unknown = await flow(t, flowsC, 't_void', { noIndex: true });
    assert.deepEqual(unknown!.tree, ['source getenv("T_INDEX") [return value → s]', '  propagation atoi(s) [return value]']);
    if (!index) return;
    const known = await flow(t, flowsC, 't_void');
    assert.deepEqual(known!.tree, [...unknown!.tree, '    stop store_at(atoi(s)) []']);
    assert.equal(known!.reasons[known!.step('store_at(atoi(s))').site!]?.kind, 'ctu-off');
    const inlined = await flow(t, flowsC, 't_void', { ctu: true });
    assert.deepEqual(inlined!.tree, unknown!.tree, 'inlined: it is followed');
  });

  it('shows a taint that stops at a call into another file, and reaches the sink with CTU', async (t) => {
    const off = await flow(t, flowsC, 't_ctu');
    if (!off) return;
    assert.deepEqual(off.tree, ['source getenv("T_INDEX") [return value → s]', '  propagation atoi(s) [return value → i]', '    stop row_at(i) [return value]']);
    assert.equal(off.reports, 0);
    if (index) {
      const why = off.reasons[off.step('row_at(i)').site!];
      assert.deepEqual([why.kind, why.callee, why.fixes?.map((f) => f.option)], ['ctu-off', 'row_at', ['experimental-enable-naive-ctu-analysis', 'ctu-dir']]);
    }
    const on = await flow(t, flowsC, 't_ctu', { ctu: true });
    if (!on) return;
    assert.deepEqual(on.tree, ['source getenv("T_INDEX") [return value → s]', '  propagation atoi(s) [return value → i]', '    sink table[row_at(i)] [row_at(i)]']);
    assert.match(on.step('table[row_at(i)]').message!, INDEX);
  });

  it('follows the rules of a taint configuration: its sources, propagations, filters and sinks', async (t) => {
    const config = { [CONFIG]: path.join(taintDir, 'rules.yaml') };
    const rules = await flow(t, flowsC, 't_rules', { config });
    if (!rules) return;
    assert.deepEqual(rules.tree, ['source read_request() [return value → req]', '  propagation decode(req) [return value → q]', '    sink run_query(q) [1st argument]']);
    assert.match(rules.step('run_query(q)').message!, /user-defined sink/);
    const filter = await flow(t, flowsC, 't_filter', { config });
    assert.deepEqual(filter!.tree, ['source read_request() [return value → req]', '  filter sanitize(req) [1st argument]']);
    assert.equal(filter!.reports, 0);
    // Without the rules nothing is tainted there.
    const none = await flow(t, flowsC, 't_rules');
    assert.equal(none!.model, undefined);
  });

  it('gives nothing without a taint map, and debug.TaintTest adds no sinks', async (t) => {
    const core = await flow(t, flowsC, 't_env', { checkers: ['core'] });
    if (!core) return;
    assert.equal(core.model, undefined);
    // clang 19 and newer: with only the part that tracks, the steps are there and the checker reports no sink.
    const tracker = CONFIG.replace(/:Config$/, '');
    if (TAINT !== tracker) {
      const tracked = await flow(t, flowsC, 't_env', { checkers: ['core', tracker] });
      assert.deepEqual(tracked!.tree, ['source getenv("T_CMD") [return value → cmd]']);
      assert.equal(taintReporterOff(NAMES, ['core', tracker]), TAINT);
    }
    assert.equal(taintReporterOff(NAMES, ['core', TAINT, BOUNDS]), undefined);
    const marked = await flow(t, flowsC, 't_copy', { checkers: ['core', TAINT, 'debug.TaintTest'] });
    assert.ok(marked!.reports > 1, 'debug.TaintTest reports every tainted expression');
    assert.deepEqual(marked!.tree, [
      'source getenv("T_NAME") [return value → name]',
      '  propagation snprintf(buf, sizeof buf, "ls %s", name) [return value, 1st argument]',
      '    sink system(buf) [1st argument]',
    ]);
  });

  it('reads what a diagnostic highlights: the ranges behind its location', () => {
    const out = [
      'q.c:5:65:{5:76-5:77}: warning: Query built from a request [demo.QuerySink]',
      '    5 | void from_call(void) { char *p = read_packet(); if (!p) return; exec_query(p); }',
      '      |                                                                 ^          ~',
      "q.c:5:53:{5:53-5:55}{5:49-6:2}: note: Assuming 'p' is non-null",
      'q.c:5:49: note: Taking false branch',
      "q.c:9:3: warning: Potential leak of memory pointed to by 'p' [unix.Malloc]",
      "C:\\src\\q.c:9:3:{9:3-9:4}: error: use of undeclared identifier 'x'",
    ].join('\n');
    const diags = parseClangDiagnostics(out);
    const arg = { line: 5, column: 76, endLine: 5, endColumn: 77 };
    assert.deepEqual(
      diags.map((d) => [d.file, d.line, d.column, d.severity, d.checker, d.ranges]),
      [
        ['q.c', 5, 65, 'warning', 'demo.QuerySink', [arg]],
        ['q.c', 5, 53, 'note', undefined, [{ line: 5, column: 53, endLine: 5, endColumn: 55 }, { line: 5, column: 49, endLine: 6, endColumn: 2 }]],
        ['q.c', 5, 49, 'note', undefined, undefined],
        ['q.c', 9, 3, 'warning', 'unix.Malloc', undefined],
        ['C:\\src\\q.c', 9, 3, 'error', undefined, [{ line: 9, column: 3, endLine: 9, endColumn: 4 }]],
      ],
    );
    const [query, leak] = groupReports(diags);
    assert.deepEqual([query.message, query.ranges, query.path.length], ['Query built from a request', [arg], 2]);
    assert.equal('ranges' in leak, false, 'a report with a path end of its own has none');
    // With its ranges a diagnostic is still no line of a checker's dump.
    assert.deepEqual(out.split('\n').map((l) => DIAGNOSTIC_LINE.test(l)), [true, false, false, true, true, true, true]);
    assert.deepEqual(parseTrace('debug.DumpCalls', out), []);
  });

  it('takes the report of any checker for a sink when what it highlights is tainted', async (t) => {
    const checkers = ['core', TAINT, BOUNDS, 'unix.Malloc'];
    const above = ['source getenv("T_N") [return value]', '  propagation atoi(getenv("T_N")) [return value → n]'];
    // An index past the end: the array bound checker says nothing of taint here, and its warning highlights the subscript.
    const index = await flow(t, othersC, 'o_index', { checkers });
    if (!index) return;
    assert.deepEqual(index.tree, [...above, '    sink table[n] [n]']);
    const sink = index.step('table[n]');
    assert.equal(sink.checker, BOUNDS);
    assert.deepEqual(index.model!.checkers, [index.model!.checker, BOUNDS], 'who takes part: the checker that prints the map, the one that reports');
    assert.deepEqual(index.model!.steps.slice(0, 2).map((s) => s.checker), [undefined, undefined], "clang's taint checker does not name itself on its transitions");
    if (!/taint/i.test(sink.message!)) {
      // Without the range nothing ties the warning to the tainted index.
      const bare = await flow(t, othersC, 'o_index', { checkers, reports: (rs) => rs.map((r) => ({ ...r, ranges: undefined })) });
      assert.deepEqual(bare!.tree, above);
    }
    // A report about something else in a statement that takes a tainted value: a null pointer stored
    // through, a freed pointer passed next to it, a garbage operand, a divisor that is the constant 0 by now.
    for (const fn of ['o_null', 'o_freed', 'o_garbage', 'o_zero']) {
      const other = await flow(t, othersC, fn, { checkers });
      assert.ok(other!.reports >= 1, `${fn}: clang reports there`);
      assert.deepEqual(other!.tree, above, fn);
    }
    // The limit of going by what is highlighted: a pointer from getenv() freed twice is a tainted value in a report.
    const twice = await flow(t, othersC, 'o_twice', { checkers });
    assert.deepEqual(twice!.tree, ['source getenv("T_E") [return value → e]', '  sink free(e) [1st argument]']);
    assert.equal(twice!.step('free(e)').checker, 'unix.Malloc');
  });

  it("a checker of the user's own: its source, a parameter it taints on entry, its report as a sink", () => {
    // Saved runs of a plugin (test/fixtures/taint/plugin) with Homebrew clang 19.1.7: demo.PacketSource taints
    // what read_packet() returns and handle_request()'s parameter, demo.QuerySink reports
    // "Query built from a request" at exec_query(), demo.TaintPrinter only prints the taint map.
    const dir = path.join(taintDir, 'plugin', 'clang-19.1.7');
    const saved = (name: string, fn: string) => {
      const g = parseExplodedGraphDot(zlib.gunzipSync(fs.readFileSync(path.join(dir, `${name}.dot.gz`))).toString('utf8'));
      const reports = groupReports(parseClangDiagnostics(fs.readFileSync(path.join(dir, `${name}.stderr`), 'utf8')));
      const model = taintFlows(g, egraphCalls(g, { top: fn }), { warnings: reportWarnings(g, { reports, resolve: (f) => f }), hasBody: () => false });
      assert.ok(model, name);
      return { model: model!, steps: model!.steps, tree: model!.steps.map(line), reports, rows: checkerActivity(g).map((a) => a.name) };
    };

    // With clang's taint checker in the run, which prints the map.
    const call = saved('with-clang-taint.from_call', 'from_call');
    assert.deepEqual(call.tree, ['source read_packet() [return value → p]', '  sink exec_query(p) [1st argument]']);
    assert.deepEqual(call.steps.map((s) => [s.checker, s.message]), [['demo.PacketSource', undefined], ['demo.QuerySink', 'Query built from a request']]);
    assert.equal(call.reports.length, 1);
    assert.ok(!isTaintReport(call.reports[0]), 'neither its name nor its words say taint');
    assert.deepEqual(call.reports[0].ranges, [{ line: 5, column: 76, endLine: 5, endColumn: 77 }], 'it highlights the argument');
    assert.deepEqual(call.model.checkers, ['alpha.security.taint.TaintPropagation', 'demo.PacketSource', 'demo.QuerySink']);
    assert.ok(call.model.checkers.every((c) => call.rows.includes(c)), 'each has a row in the Checkers tab');

    // checkBeginFunction: the node goes on with the first statement of the body, which did not taint req.
    const entry = saved('with-clang-taint.handle_request', 'handle_request');
    assert.deepEqual(entry.tree, ['source (entry) [req]', '  sink exec_query(req) [1st argument]']);
    assert.deepEqual([entry.steps[0].stmt, entry.steps[0].at, entry.steps[0].checker, entry.steps[0].stmtKind], ['', 'entry', 'demo.PacketSource', undefined]);
    assert.equal(entry.steps[0].values[0].symbol, 'reg_$1<const char * req>');
    assert.equal(entry.steps[1].checker, 'demo.QuerySink');

    // Its source, then a rule of clang's and the array bound checker's sink.
    const index = saved('with-clang-taint.to_index', 'to_index');
    assert.deepEqual(index.tree, ['source read_packet() [return value → p]', '  propagation atoi(p) [return value → n]', '    sink table[n] [n]']);
    assert.deepEqual(index.steps.map((s) => s.checker), ['demo.PacketSource', undefined, 'alpha.security.ArrayBoundV2']);

    // Without clang's taint checker: the map is in the dump because a checker prints it (taint::printTaint).
    const own = saved('printer-only.from_call', 'from_call');
    assert.deepEqual(own.tree, call.tree);
    assert.equal(own.model.checker, 'demo.TaintPrinter');
    assert.deepEqual(own.model.checkers, ['demo.TaintPrinter', 'demo.PacketSource', 'demo.QuerySink']);
    // The hint about the reporting part of clang's taint checker is for clang's map.
    const names = ['alpha.security.taint.GenericTaint', 'alpha.security.taint.TaintPropagation', 'debug.TaintTest'];
    assert.equal(taintReporterOff(names, ['core', 'demo.PacketSource', 'demo.QuerySink', 'demo.TaintPrinter'], own.model.checker), undefined);
    assert.equal(taintReporterOff(names, ['core', 'demo.PacketSource', 'demo.QuerySink', 'alpha.security.taint.GenericTaint'], call.model.checker), undefined);
  });

  it('C++: the taint stops at std::string\'s constructor, and goes through an inlined method', async (t) => {
    const str = await flow(t, flowsCxx, 't_string()');
    if (!str) return;
    assert.deepEqual(str.tree, ['source std::getenv("T_CMD") [return value → e]', '  stop e [constructed object → cmd]']);
    const ctor = str.step('e');
    assert.equal(ctor.stmtKind, 'CXXConstructExpr', 'clang prints a constructor call as its argument: the panel names the constructor');
    assert.match(str.reasons[ctor.site!]?.callee ?? '', /basic_string/);
    assert.equal(str.reports, 0, 'system(cmd.c_str()) is not reported');

    const method = await flow(t, flowsCxx, 't_method()');
    assert.deepEqual(method!.tree, [
      'source std::getenv("T_SIZE") [return value → r]',
      '  propagation std::atoi(this->raw) in r.size() [return value]',
      '    sink table[r.size()] [r.size()]',
    ]);
  });

  // For another clang or C library, whose headers print some calls in another way (a macro for stdin, a
  // fortified snprintf): CSA_TAINT_TREES=1 prints the steps of every flow, whatever the tests above expect.
  it('prints the steps of every flow on request', async (t) => {
    if (!process.env.CSA_TAINT_TREES) {
      t.skip('set CSA_TAINT_TREES=1 to print them');
      return;
    }
    const c = ['t_env', 't_copy', 't_index', 't_lost', 't_ctu', 't_loop', 't_two', 't_sites', 't_scrub', 't_peek', 't_global', 't_void', 't_field', 't_sanitized'];
    const demoFns = ['run_command', 'list_directory', 'scaled_index', 'lookup_row'];
    const runs: [string, string, Parameters<typeof flow>[3]][] = [
      ...c.map((fn): [string, string, Parameters<typeof flow>[3]] => [flowsC, fn, {}]),
      [flowsC, 't_ctu', { ctu: true }],
      [flowsC, 't_rules', { config: { [CONFIG]: path.join(taintDir, 'rules.yaml') } }],
      [flowsC, 't_filter', { config: { [CONFIG]: path.join(taintDir, 'rules.yaml') } }],
      [flowsCxx, 't_string()', {}],
      [flowsCxx, 't_method()', {}],
      ...demoFns.map((fn): [string, string, Parameters<typeof flow>[3]] => [demoFlow, fn, {}]),
      [demoFlow, 'lookup_row', { ctu: true }],
      ...['o_index', 'o_null', 'o_freed', 'o_garbage', 'o_twice', 'o_zero'].map((fn): [string, string, Parameters<typeof flow>[3]] => [othersC, fn, { checkers: ['core', TAINT, BOUNDS, 'unix.Malloc'] }]),
    ];
    for (const [file, fn, o] of runs) {
      const f = await flow(t, file, fn, o);
      if (!f) return;
      const sinks = (f.model?.steps ?? []).filter((s) => s.kind === 'sink').map((s) => `      ${s.checker}: ${s.message} (taint map of ${f.model?.checker})`);
      const why = (f.model?.steps ?? []).filter((s) => s.site).map((s) => `      ${s.stmt}: ${f.reasons[s.site!]?.kind} ${f.reasons[s.site!]?.callee ?? ''}`);
      console.log([`${path.basename(file)} ${fn}${o?.ctu ? ' (CTU)' : ''}: ${f.reports} report(s)`, ...(f.tree.length ? f.tree : ['(no taint)']).map((l) => `    ${l}`), ...sinks, ...why].join('\n'));
    }
  });

  it('the demo: each function of taint_flow.c gives the steps its comment says', async (t) => {
    const run = await flow(t, demoFlow, 'run_command');
    if (!run) return;
    assert.deepEqual(run.tree, ['source getenv("DEMO_CMD") [return value → cmd]', '  sink system(cmd) [1st argument]']);
    // The demo includes the system headers. On macOS snprintf is a macro there:
    // __builtin___snprintf_chk(buf, sizeof buf, 0, __builtin_object_size(…), "ls %s", dir).
    const unfortified = (l: string) => l.replace(/__builtin___(\w+)_chk\(([^,]+), ([^,]+), 0, __builtin_object_size\([^"]*?\), "/, '$1($2, $3, "');
    const list = await flow(t, demoFlow, 'list_directory');
    assert.deepEqual(list!.tree.map(unfortified), [
      'source getenv("DEMO_DIR") [return value → dir]',
      '  propagation snprintf(buf, sizeof buf, "ls %s", dir) [return value, 1st argument]',
      '    sink system(buf) [1st argument]',
    ]);
    const scaled = await flow(t, demoFlow, 'scaled_index');
    assert.deepEqual(scaled!.tree, ['source getenv("DEMO_INDEX") [return value → s]', '  propagation atoi(s) [return value → i]', '    sink table[scale(i)] [scale(i)]']);
    assert.equal(scaled!.step('table[scale(i)]').checker, BOUNDS);

    // Before the index is built, and with it: the same step, another reason.
    const fresh = await flow(t, demoFlow, 'lookup_row', { noIndex: true });
    assert.deepEqual(fresh!.tree, ['source getenv("DEMO_ROW") [return value → s]', '  propagation atoi(s) [return value → i]', '    stop row_of(i) [return value]']);
    const why = fresh!.reasons[fresh!.step('row_of(i)').site!];
    assert.deepEqual([why.kind, why.action], ['no-body', 'buildCtu']);
    assert.equal(fresh!.reports, 0);
    const ctu = await flow(t, demoFlow, 'lookup_row', { ctu: true });
    if (!ctu) return;
    assert.deepEqual(ctu.tree, ['source getenv("DEMO_ROW") [return value → s]', '  propagation atoi(s) [return value → i]', '    sink table[row_of(i)] [row_of(i)]']);
    assert.match(ctu.step('table[row_of(i)]').message!, INDEX);
  });

  it('a rule written from the panel carries the taint past a call it stopped at', async (t) => {
    // What "Rule: carry the taint through" on the row_of(i) step adds, saved by the panel.
    const yaml = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'csa-taint-rules-')), 'rules.yaml');
    writeRulesFile(yaml, [{ kind: 'propagation', name: 'row_of', srcArgs: [0], dstArgs: [-1] }]);
    const withRule = await flow(t, demoFlow, 'lookup_row', { noIndex: true, config: { [CONFIG]: yaml } });
    if (!withRule) return;
    assert.deepEqual(withRule.tree, [
      'source getenv("DEMO_ROW") [return value → s]',
      '  propagation atoi(s) [return value → i]',
      '    propagation row_of(i) [return value]',
      '      sink table[row_of(i)] [row_of(i)]',
    ]);
    assert.match(withRule.step('table[row_of(i)]').message!, INDEX);
    // The panel's own rules for flows.c's t_rules: a source, a propagation and a sink, as rules.yaml has them.
    writeRulesFile(yaml, [
      { kind: 'source', name: 'read_request', dstArgs: [-1] },
      { kind: 'propagation', name: 'decode', srcArgs: [0], dstArgs: [-1] },
      { kind: 'filter', name: 'sanitize', args: [0] },
      { kind: 'sink', name: 'run_query', args: [0] },
    ]);
    const rules = await flow(t, flowsC, 't_rules', { config: { [CONFIG]: yaml } });
    assert.deepEqual(rules!.tree, ['source read_request() [return value → req]', '  propagation decode(req) [return value → q]', '    sink run_query(q) [1st argument]']);
  });

  it('a sanitizer acts as the call starts: on the argument of an inlined helper it cleans the result, on the return value it does nothing', async (t) => {
    const yaml = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'csa-taint-rules-')), 'rules.yaml');
    // -1 written by hand: the panel refuses it (ruleProblem), clang takes it and nothing changes.
    writeRulesFile(yaml, [{ kind: 'filter', name: 'parse_index', args: [-1] }]);
    const onReturn = await flow(t, flowsC, 't_sanitized', { config: { [CONFIG]: yaml } });
    if (!onReturn) return;
    const none = await flow(t, flowsC, 't_sanitized');
    assert.deepEqual(onReturn.tree, none!.tree);
    assert.equal(onReturn.step('atoi(s)').call, 'parse_index(s)');
    assert.match(onReturn.step('table[parse_index(s)]').message!, INDEX);
    assert.equal(onReturn.reports, 1);
    // On the argument: the taint is off s before the body runs, so atoi takes none.
    writeRulesFile(yaml, [{ kind: 'filter', name: 'parse_index', args: [0] }]);
    const onArg = await flow(t, flowsC, 't_sanitized', { config: { [CONFIG]: yaml } });
    assert.deepEqual(onArg!.tree, ['source getenv("T_INDEX") [return value → s]', '  filter parse_index(s) [1st argument]']);
    assert.equal(onArg!.reports, 0);
  });
});

describe('taint rules (the taint checker\'s Config)', () => {
  it('reads the YAML clang reads, a propagation without SrcArgs as a source', () => {
    const text = fs.readFileSync(path.join(root, 'test', 'fixtures', 'taint', 'rules.yaml'), 'utf8');
    assert.deepEqual(parseRulesYaml(text), [
      { kind: 'source', name: 'read_request', dstArgs: [-1] },
      { kind: 'propagation', name: 'decode', srcArgs: [0], dstArgs: [-1] },
      { kind: 'filter', name: 'sanitize', args: [0] },
      { kind: 'sink', name: 'run_query', args: [0] },
    ]);
  });

  it('writes what it reads back, with scopes, variadic arguments and block lists', () => {
    const rules: TaintRule[] = [
      { kind: 'source', name: 'recv_packet', scope: 'net::io', dstArgs: [1, -1] },
      { kind: 'propagation', name: 'my_sprintf', srcArgs: [1], dstArgs: [0], variadicType: 'Src', variadicIndex: 2 },
      { kind: 'filter', name: 'escape', args: [0] },
      { kind: 'sink', name: 'exec', scope: 'std', args: [0, 1] },
    ];
    assert.deepEqual(parseRulesYaml(rulesToYaml(rules, 'a header')), rules);
    assert.deepEqual(parseRulesYaml('Sinks:\n  - Name: "system"   # quoted\n    Args:\n      - 0\n      - 1\n'), [{ kind: 'sink', name: 'system', args: [0, 1] }]);
    assert.deepEqual(parseRulesYaml('# nothing yet\n'), []);
  });

  it('says where a file is wrong', () => {
    assert.throws(() => parseRulesYaml('Sources:\n  - Name: x\n'), /line 1: "Sources" is not a list/);
    assert.throws(() => parseRulesYaml('Sinks:\n  - Name: x\n'), /Args is required/);
    assert.throws(() => parseRulesYaml('Filters:\n  - Name: x\n    Args: [a]\n'), /"a" is not an argument index/);
  });

  it('checks a rule before clang does, and names the checker that reads it', () => {
    assert.equal(ruleProblem({ kind: 'propagation', name: 'f', srcArgs: [0], dstArgs: [-1] }), undefined);
    assert.match(ruleProblem({ kind: 'propagation', name: 'f', dstArgs: [-1] })!, /make it a source/);
    assert.match(ruleProblem({ kind: 'source', name: 'f', dstArgs: [] })!, /nothing becomes tainted/);
    assert.match(ruleProblem({ kind: 'sink', name: 'ns::f', args: [0] })!, /Scope/);
    assert.match(ruleProblem({ kind: 'sink', name: 'f', args: [-2] })!, /not an argument index/);
    // A filter or a sink acts as the call starts: on a return value it does nothing.
    assert.match(ruleProblem({ kind: 'filter', name: 'return_idx', args: [-1] })!, /as the call starts.*-1 does nothing/);
    assert.match(ruleProblem({ kind: 'sink', name: 'f', args: [0, -1] })!, /-1 never reports/);
    assert.equal(ruleProblem({ kind: 'filter', name: 'return_idx', args: [0] }), undefined);
    assert.deepEqual(splitQualified('::a::b::f(int)'), { name: 'f', scope: 'a::b' });
    assert.deepEqual(splitQualified('getenv'), { name: 'getenv' });
    assert.equal(taintConfigOption(['core.DivideZero', 'optin.taint.TaintPropagation', 'optin.taint.GenericTaint']), 'optin.taint.TaintPropagation:Config');
    assert.equal(taintConfigOption(['core.DivideZero']), 'alpha.security.taint.TaintPropagation:Config');
  });
});

describe('finding clang', () => {
  /** A machine made of paths: true for a file or directory, a string for a link to that path. */
  const machine = (files: Record<string, string | true>, env: Record<string, string>, platform = 'linux'): FindEnv => ({
    env,
    platform,
    list: (dir) => Object.keys(files).filter((f) => path.posix.dirname(f) === dir).map((f) => path.posix.basename(f)),
    exists: (f) => f in files,
    real: (f) => (typeof files[f] === 'string' ? (files[f] as string) : f),
  });
  const ubuntu = {
    '/opt/bin/clang': true,
    '/usr/bin/clang': '/usr/lib/llvm-18/bin/clang',
    '/usr/bin/clang-18': '/usr/lib/llvm-18/bin/clang',
    '/usr/bin/clang-17': '/usr/lib/llvm-17/bin/clang',
    '/usr/bin/clang-format-18': true,
    '/usr/bin/clang-extdef-mapping-17': true,
    '/usr/lib/llvm-18': true,
    '/usr/lib/llvm-17': true,
    '/usr/lib/llvm-16': true,
    '/usr/lib/llvm-18/bin/clang': true,
    '/usr/lib/llvm-18/bin/clang-extdef-mapping': true,
    '/usr/lib/llvm-17/bin/clang': true,
    '/usr/lib/llvm-16/bin/clang': true,
  } as const;
  const mac = {
    '/usr/bin/clang': true,
    '/opt/homebrew/opt/llvm/bin/clang': true,
    '/opt/homebrew/opt/llvm/bin/clang-extdef-mapping': true,
    '/opt/homebrew/opt/llvm@17': true,
    '/opt/homebrew/opt/llvm@17/bin/clang': true,
  } as const;
  /** A toolchain report as checkToolchain would give it for a clang that can do `can`. */
  const report = (clang: string, can: Partial<ToolchainReport>): ToolchainReport => ({
    host: 'h', clangPath: clang, extdefMappingPath: 'x', clangVersion: 'clang version 18.1.3',
    canAnalyze: true, egraph: true, headers: true, debugCheckers: 23, ctu: true, z3: false, problems: [], ...can,
  });

  it('lists the clangs on PATH, then the usual places, each binary once', () => {
    assert.deepEqual(clangCandidates(machine(ubuntu, { PATH: '/opt/bin:/usr/bin' })), [
      { path: '/opt/bin/clang', from: 'PATH' },
      { path: '/usr/bin/clang', from: 'PATH' },
      // clang-18 is the binary /usr/bin/clang links to
      { path: '/usr/bin/clang-17', from: 'PATH' },
      { path: '/usr/lib/llvm-16/bin/clang', from: '/usr/lib/llvm-16' },
    ]);
    // Homebrew's llvm is not on PATH
    assert.deepEqual(clangCandidates(machine(mac, { PATH: '/usr/bin:/bin' }, 'darwin')).map((c) => `${c.path} ${c.from}`), [
      '/usr/bin/clang PATH',
      '/opt/homebrew/opt/llvm/bin/clang Homebrew',
      '/opt/homebrew/opt/llvm@17/bin/clang Homebrew',
    ]);
    assert.deepEqual(clangCandidates(machine({}, { PATH: '/usr/bin' })), []);
  });

  it('finds an LLVM unpacked or built by hand, in the home directory and /opt', async () => {
    // Ubuntu 22.04 with its clang 13 on PATH, and the llvm.org release in ~/Tools.
    const host = {
      '/usr/bin/clang': '/usr/lib/llvm-13/bin/clang',
      '/usr/bin/clang-13': '/usr/lib/llvm-13/bin/clang',
      '/usr/lib/llvm-13': true,
      '/usr/lib/llvm-13/bin/clang': true,
      '/home/me/Tools/LLVM-19.1.7-Linux-X64': true,
      '/home/me/Tools/LLVM-19.1.7-Linux-X64/bin/clang': true,
      '/home/me/Tools/LLVM-19.1.7-Linux-X64/bin/clang-extdef-mapping': true,
      '/home/me/Tools/clang+llvm-17.0.6-x86_64-linux-gnu-ubuntu-22.04': true,
      '/home/me/Tools/clang+llvm-17.0.6-x86_64-linux-gnu-ubuntu-22.04/bin/clang': true,
      '/home/me/Tools/llvm-notes.txt': true, // no bin/clang in it
      '/home/me/Tools/ghidra': true,
      '/home/me/Tools/ghidra/bin/clang': true, // not an LLVM folder
      '/home/me/llvm-project': true,
      '/home/me/llvm-project/build/bin/clang': true,
      '/opt/llvm-18': true,
      '/opt/llvm-18/bin/clang': true,
      '/opt/llvmfoo': true,
      '/opt/llvmfoo/bin/clang': true,
    } as const;
    const m = machine(host, { PATH: '/usr/bin', HOME: '/home/me' });
    assert.deepEqual(clangCandidates(m).map((c) => `${c.path} ${c.from}`), [
      '/usr/bin/clang PATH',
      '/home/me/Tools/LLVM-19.1.7-Linux-X64/bin/clang ~/Tools/LLVM-19.1.7-Linux-X64',
      '/opt/llvm-18/bin/clang /opt/llvm-18',
      '/home/me/Tools/clang+llvm-17.0.6-x86_64-linux-gnu-ubuntu-22.04/bin/clang ~/Tools/clang+llvm-17.0.6-x86_64-linux-gnu-ubuntu-22.04',
      '/home/me/llvm-project/build/bin/clang ~/llvm-project/build',
    ]);
    // Without HOME only the system places are looked at.
    assert.deepEqual(clangCandidates(machine(host, { PATH: '/usr/bin' })).map((c) => c.path), ['/usr/bin/clang', '/opt/llvm-18/bin/clang']);

    // clang 13 is a release build: no exploded graph, no clang-extdef-mapping. The one in ~/Tools wins.
    const check = async (clang: string) => report(clang, clang === '/usr/bin/clang' ? { egraph: false, ctu: false, clangVersion: 'Ubuntu clang version 13.0.1' } : {});
    const found = await findClang({ machine: m, check });
    assert.equal(found?.clang, '/home/me/Tools/LLVM-19.1.7-Linux-X64/bin/clang');
    assert.equal(found?.extdef, '/home/me/Tools/LLVM-19.1.7-Linux-X64/bin/clang-extdef-mapping');
    assert.deepEqual([found?.from, found?.found], ['~/Tools/LLVM-19.1.7-Linux-X64', true]);
    assert.deepEqual(found?.passedOver, [{ clang: '/usr/bin/clang', why: 'no exploded graph dump, no clang-extdef-mapping' }]);
    assert.match(toolchainSummary({ ...found!.report, from: found!.from, found: true, passedOver: found!.passedOver }), /found in ~\/Tools\/LLVM-19\.1\.7-Linux-X64\n {2}not picked: \/usr\/bin\/clang \(no exploded graph dump, no clang-extdef-mapping\)/);
  });

  it('takes an LLVM folder where a clang is named', async () => {
    const llvm = '/home/me/Tools/LLVM-19.1.7-Linux-X64';
    const m = machine({
      [llvm]: true,
      [`${llvm}/bin/clang`]: true,
      [`${llvm}/bin/clang-extdef-mapping`]: true,
      '/home/me/llvm-project/build/bin/clang': true,
      '/home/me/Tools/ghidra': true,
    }, { PATH: '/usr/bin', HOME: '/home/me' });
    assert.equal(clangIn(llvm, m), `${llvm}/bin/clang`);
    assert.equal(clangIn(`${llvm}/`, m), `${llvm}/bin/clang`);
    assert.equal(clangIn('/home/me/llvm-project/build/bin', m), '/home/me/llvm-project/build/bin/clang'); // the bin folder itself
    assert.equal(clangIn(`${llvm}/bin/clang`, m), `${llvm}/bin/clang`); // a binary stays
    assert.equal(clangIn('clang-18', m), 'clang-18'); // a bare name: PATH decides
    assert.equal(clangIn('/home/me/Tools/ghidra', m), '/home/me/Tools/ghidra'); // no clang in it: left for the check to refuse
    assert.equal(clangIn('C:\\LLVM', machine({ 'C:\\LLVM\\bin\\clang.exe': true }, {}, 'win32')), 'C:\\LLVM\\bin\\clang.exe');

    // In a setting and in $CSA_CLANG alike, with the clang-extdef-mapping next to it.
    const check = async (clang: string) => report(clang, {});
    const set = await findClang({ machine: m, check, named: { clang: llvm, from: 'csaInspector.clangPath' } });
    assert.deepEqual([set?.clang, set?.extdef, set?.from, set?.found], [`${llvm}/bin/clang`, `${llvm}/bin/clang-extdef-mapping`, 'csaInspector.clangPath', false]);
    const env = await findClang({ machine: { ...m, env: { ...m.env, CSA_CLANG: llvm } }, check });
    assert.deepEqual([env?.clang, env?.from], [`${llvm}/bin/clang`, '$CSA_CLANG']);
  });

  it('pairs a clang with the clang-extdef-mapping next to it', () => {
    const m = machine(ubuntu, { PATH: '/usr/bin' });
    assert.equal(extdefFor('/usr/bin/clang-17', m), '/usr/bin/clang-extdef-mapping-17');
    assert.equal(extdefFor('/usr/bin/clang', m), '/usr/lib/llvm-18/bin/clang-extdef-mapping'); // next to what the link points to
    assert.equal(extdefFor('/opt/bin/clang', m), 'clang-extdef-mapping'); // none there: PATH decides
    assert.equal(extdefFor('clang-18', m), 'clang-extdef-mapping-18'); // a bare name: PATH decides, same suffix
  });

  it('scores what a clang can do', () => {
    assert.equal(toolchainScore(report('c', {})), 15);
    assert.equal(toolchainScore(report('c', { ctu: false })), 13);
    assert.ok(toolchainScore(report('c', { egraph: false })) < toolchainScore(report('c', { ctu: false, headers: false })));
    assert.equal(toolchainScore(report('c', { canAnalyze: false })), -1);
    assert.equal(toolchainScore(report('c', { problems: [{ level: 'error', text: 'no builtin headers' }] })), -1);
  });

  it('takes the most capable clang, and a named one as it is', async () => {
    const checked: string[] = [];
    const can: Record<string, Partial<ToolchainReport>> = {
      '/usr/bin/clang': { ctu: false }, // Apple's: no clang-extdef-mapping
      '/opt/homebrew/opt/llvm/bin/clang': {},
      '/opt/homebrew/opt/llvm@17/bin/clang': {},
      '/broken/clang': { clangVersion: undefined, canAnalyze: false, problems: [{ level: 'error', text: 'clang not found' }] },
    };
    const check = async (clang: string, extdef: string) => {
      checked.push(`${clang} + ${extdef}`);
      return report(clang, can[clang] ?? {});
    };
    const m = machine(mac, { PATH: '/usr/bin' }, 'darwin');
    const found = await findClang({ machine: m, check });
    assert.equal(found?.clang, '/opt/homebrew/opt/llvm/bin/clang');
    assert.equal(found?.extdef, '/opt/homebrew/opt/llvm/bin/clang-extdef-mapping');
    assert.deepEqual([found?.from, found?.found], ['Homebrew', true]);
    assert.deepEqual(found?.passedOver, [{ clang: '/usr/bin/clang', why: 'no clang-extdef-mapping' }]);
    // it can do everything: llvm@17 is not looked at
    assert.deepEqual(checked, ['/usr/bin/clang + clang-extdef-mapping', '/opt/homebrew/opt/llvm/bin/clang + /opt/homebrew/opt/llvm/bin/clang-extdef-mapping']);

    // the first of two equals wins; one that can't run loses to any that can
    const tie = await findClang({ machine: machine({ '/a/clang': true, '/b/clang': true }, { PATH: '/a:/b' }), check: async (c) => report(c, { ctu: false }) });
    assert.equal(tie?.clang, '/a/clang');
    const second = await findClang({ machine: machine({ '/broken/clang': true, '/b/clang': true }, { PATH: '/broken:/b' }), check });
    assert.equal(second?.clang, '/b/clang');
    assert.deepEqual(second?.passedOver, [{ clang: '/broken/clang', why: 'clang not found' }]);

    // a named clang is not second-guessed, even a broken one
    const named = await findClang({ named: { clang: '/broken/clang', from: 'csaInspector.clangPath' }, machine: m, check });
    assert.deepEqual([named?.clang, named?.from, named?.found, named?.report.canAnalyze], ['/broken/clang', 'csaInspector.clangPath', false, false]);
    // $CSA_CLANG names one too, with $CSA_EXTDEF; a setting comes before both
    const env = await findClang({ machine: machine(mac, { PATH: '/usr/bin', CSA_CLANG: '/my/clang', CSA_EXTDEF: '/my/extdef' }, 'darwin'), check });
    assert.deepEqual([env?.clang, env?.extdef, env?.from, env?.found], ['/my/clang', '/my/extdef', '$CSA_CLANG', false]);
    const both = await findClang({ named: { clang: '/usr/bin/clang', from: '--clang' }, machine: machine(mac, { CSA_CLANG: '/my/clang', CSA_EXTDEF: '/my/extdef' }, 'darwin'), check });
    assert.deepEqual([both?.clang, both?.extdef], ['/usr/bin/clang', 'clang-extdef-mapping']);

    assert.equal(await findClang({ machine: machine({}, { PATH: '/usr/bin' }), check }), undefined);
  });

  it('finds a clang on this machine that can analyze', async (t) => {
    const found = await findClang({ machine: { ...(await import('../src/findClang')).machineEnv(), env: { ...process.env, CSA_CLANG: '' } } });
    if (!found) {
      t.skip('no clang on PATH or in the usual places (the tests run with CSA_CLANG)');
      return;
    }
    assert.ok(found.found && path.isAbsolute(found.clang), found.clang);
    assert.ok(found.report.canAnalyze, JSON.stringify(found.report.problems));
  });
});

describe('where the panel opens', () => {
  const memory = (kept?: unknown) => {
    const m = new Map<string, unknown>(kept === undefined ? [] : [[PANEL_GROUP_KEY, kept]]);
    return { get: <T>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void m.set(k, v), m };
  };

  it('opens with the code the first time, then in the group it was in last', () => {
    assert.equal(ACTIVE_GROUP, -1, 'vscode.ViewColumn.Active');
    assert.equal(panelGroup(undefined), ACTIVE_GROUP);
    assert.equal(panelGroup(memory()), ACTIVE_GROUP);
    assert.equal(panelGroup(memory(1)), 1, 'dragged into the group of the code');
    assert.equal(panelGroup(memory(2)), 2, 'left beside it');
    // Anything that is not an editor group: as if nothing was kept.
    for (const odd of [0, -2, 10, 1.5, '2', null, {}]) {
      assert.equal(panelGroup(memory(odd)), ACTIVE_GROUP, JSON.stringify(odd));
    }
  });

  it('keeps the group the panel is in, and nothing while it has none', () => {
    const m = memory();
    rememberPanelGroup(m, undefined);
    assert.equal(m.m.size, 0, 'not placed yet');
    rememberPanelGroup(m, 2);
    assert.equal(panelGroup(m), 2);
    rememberPanelGroup(m, undefined);
    rememberPanelGroup(m, -1);
    assert.equal(panelGroup(m), 2, 'a hidden or unplaced panel changes nothing');
    rememberPanelGroup(m, 1);
    assert.equal(panelGroup(m), 1);
    // No write when nothing changed.
    let writes = 0;
    const counting = { get: m.get, update: async (k: string, v: unknown) => { writes++; await m.update(k, v); } };
    rememberPanelGroup(counting, 1);
    rememberPanelGroup(counting, 3);
    assert.deepEqual([writes, panelGroup(m)], [1, 3]);
    rememberPanelGroup(undefined, 2);
  });
});

describe('an update under an open window', () => {
  it('reads the extension and version from an install folder', () => {
    assert.deepEqual(parseInstallDir('saertrial.csa-inspector-0.1.36'), { id: 'saertrial.csa-inspector', version: [0, 1, 36] });
    assert.deepEqual(parseInstallDir('SaerTrial.csa-inspector-0.1.36-linux-x64'), { id: 'saertrial.csa-inspector', version: [0, 1, 36] });
    assert.equal(parseInstallDir('extention-viewer-for-CSA'), undefined); // a checkout run with F5
    const dirs = ['saertrial.csa-inspector-0.1.9', 'saertrial.csa-inspector-0.1.36', 'ms-vscode.cpptools-1.20.5', 'other.csa-inspector-9.0.0', '.obsolete'];
    assert.equal(newerInstall('saertrial.csa-inspector-0.1.36', dirs), undefined);
    assert.equal(newerInstall('saertrial.csa-inspector-0.1.9', dirs), 'saertrial.csa-inspector-0.1.36'); // 36 > 9, not as text
    assert.equal(newerInstall('saertrial.csa-inspector-0.1.36', [...dirs, 'saertrial.csa-inspector-0.2.0']), 'saertrial.csa-inspector-0.2.0');
    assert.equal(newerInstall('extention-viewer-for-CSA', dirs), undefined);
  });

  it('notices files replaced in place, and a newer version next to the running one', () => {
    const exts = fs.mkdtempSync(path.join(work, 'extensions-'));
    const install = (version: string, page: string) => {
      const dir = path.join(exts, `saertrial.csa-inspector-${version}`);
      fs.mkdirSync(path.join(dir, 'out', 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
      fs.writeFileSync(path.join(dir, 'out', 'src', 'extension.js'), '// host');
      fs.writeFileSync(path.join(dir, 'media', 'main.js'), page);
      return dir;
    };
    const dir = install('0.1.36', '// page');
    const started = installStamp(dir);
    assert.equal(staleInstall(dir, started), undefined);

    // The next version goes into its own folder: the running one keeps working, an update waits.
    install('0.1.37', '// page 2');
    assert.deepEqual(staleInstall(dir, started), { why: 'newer', version: '0.1.37' });
    fs.rmSync(path.join(exts, 'saertrial.csa-inspector-0.1.37'), { recursive: true });
    assert.equal(staleInstall(dir, started), undefined);

    // The same version installed again replaces the files: a panel opened now gets a page the running code does not know.
    install('0.1.36', '// page with a new button');
    assert.notEqual(installStamp(dir), started);
    assert.deepEqual(staleInstall(dir, started), { why: 'replaced' });
  });

  it('gives each commit its own version', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { buildVersion } = require(path.join(root, 'scripts', 'package.js')) as { buildVersion: (base: string, commits: number) => string };
    assert.equal(buildVersion('0.1.0', 36), '0.1.36');
    assert.equal(buildVersion('0.2.0', 140), '0.2.140');
    assert.equal(buildVersion('0.1.0', NaN), '0.1.0'); // no git: package.json's own
  });
});

describe('toolchain check', () => {
  it('reads LLVM versions, but not Apple ones', () => {
    assert.equal(llvmMajor('Ubuntu clang version 18.1.3 (1ubuntu1)'), 18);
    assert.equal(llvmMajor('Homebrew clang version 19.1.7'), 19);
    assert.equal(llvmMajor('clang version 19.1.7 (/home/runner/work/llvm-project/llvm-project/clang cd708029e0b2)'), 19);
    assert.equal(llvmMajor('Ubuntu LLVM version 18.1.3'), 18);
    assert.equal(llvmMajor('Apple clang version 17.0.0 (clang-1700.0.13.5)'), undefined);
  });

  it('finds what the configured clang can do', async () => {
    const r = await checkToolchain(CLANG, EXTDEF);
    assert.equal(r.canAnalyze, true, JSON.stringify(r.problems));
    assert.equal(r.headers, true, JSON.stringify(r.problems));
    assert.ok(r.debugCheckers >= 14);
    assert.deepEqual(r.problems.filter((p) => p.level === 'error'), []);
    // Without an exploded graph, a warning says why.
    assert.equal(r.egraph, !r.problems.some((p) => /exploded graph/.test(p.text)));
  });

  it('reports a missing clang and a missing clang-extdef-mapping', async () => {
    const r = await checkToolchain(path.join(work, 'no-such-clang'), EXTDEF);
    assert.equal(r.canAnalyze, false);
    assert.match(r.problems[0].text, /clang not found .*csaInspector\.clangPath/);
    const r2 = await checkToolchain(CLANG, path.join(work, 'no-such-clang-extdef-mapping'));
    assert.equal(r2.ctu, false);
    assert.ok(r2.problems.some((p) => p.level === 'warning' && /CTU is unavailable/.test(p.text)));
  });

  it('spots a clang that cannot dump the exploded graph', async () => {
    // Behaves like a release build of clang 14 or older.
    const old = path.join(work, 'clang-no-egraph');
    fs.writeFileSync(old, [
      '#!/usr/bin/env bash',
      'args=()',
      'for a in "$@"; do',
      '  if [[ "$a" == -analyzer-dump-egraph=* ]]; then unset \'args[${#args[@]}-1]\'; echo "Warning: dumping graph requires assertions" >&2; continue; fi',
      '  args+=("$a")',
      'done',
      `exec "${CLANG}" "\${args[@]}"`,
      '',
    ].join('\n'), { mode: 0o755 });
    const r = await checkToolchain(old, EXTDEF);
    assert.equal(r.canAnalyze, true, JSON.stringify(r.problems));
    assert.equal(r.egraph, false);
    assert.ok(r.problems.some((p) => /clang 15 or newer/.test(p.text)));
  });

  it('spots a clang without its builtin headers', { skip: process.platform !== 'linux' && 'needs glibc, which ships no stddef.h' }, async () => {
    // Like a clang binary copied out of its install tree.
    const bare = path.join(work, 'clang-no-builtin-headers');
    fs.writeFileSync(bare, `#!/bin/sh\nif [ "$1" = "-cc1" ]; then exec "${CLANG}" "$@"; fi\nexec "${CLANG}" -nobuiltininc "$@"\n`, { mode: 0o755 });
    const r = await checkToolchain(bare, EXTDEF);
    assert.equal(r.headers, false);
    assert.ok(r.problems.some((p) => p.level === 'error' && /builtin headers/.test(p.text)), JSON.stringify(r.problems));
  });

  it('treats fatal errors as compile errors', () => {
    const d = parseClangDiagnostics("src/a.c:3:10: fatal error: 'gen/config.h' file not found\nsrc/a.c:9:1: warning: unused [-Wunused]\n");
    assert.equal(d[0].severity, 'fatal error');
    assert.deepEqual(compileErrors(d).map((x) => x.line), [3]);
  });

  it('says when the compile command directory does not exist here', async () => {
    const src = path.join(fixtures, 'sample.c');
    const cc = path.join(work, 'cc-from-another-machine.json');
    fs.writeFileSync(cc, JSON.stringify([{ directory: path.join(work, 'only-on-the-build-host'), file: src, arguments: ['cc', '-c', src] }]));
    const r = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: cc, workspaceRoots: [work], timeoutMs: 60_000 });
    try {
      const res = await r.listFunctions(src);
      assert.match(res.stderr, /does not exist on this machine/);
      assert.doesNotMatch(res.stderr, /clangPath/);
    } finally {
      r.dispose();
    }
  });
});

describe('notes on graph nodes', () => {
  const V1 = `int notes_fn(int a, int b) {
  int r = 0;
  if (a > b)
    r = a - b;
  else
    r = b - a;
  return r * 2;
}
`;
  // Statements before the branch: same blocks, but every later exploded graph node gets another id.
  const V2 = V1.replace('  int r = 0;\n', '  int t = a * 3;\n  t += b;\n  int r = 0;\n');
  // A branch after it: the blocks of the first branch get other numbers.
  const V3 = V1.replace('  return r * 2;', '  if (r > 100)\n    r = 100;\n  return r * 2;');

  /** The views of notes_fn after the file was edited to `src` (ctx.file stays the same). */
  async function views(t: TestContext, name: string, src: string, withEgraph: boolean): Promise<NoteContext | undefined> {
    const file = path.join(work, name);
    fs.writeFileSync(file, src);
    const cfg = parseCfgDump(text(await runner.runDebugChecker(file, 'debug.DumpCFG', 'notes_fn')))[0];
    assert.ok(cfg, 'no CFG');
    const ctx: NoteContext = { file: 'src/notes.c', functionName: 'notes_fn', cfg, callGraph: ['notes_fn'] };
    if (withEgraph) {
      const dot = egraphOrSkip(t, await runner.runExplodedGraph(file, 'notes_fn', false));
      if (!dot) return undefined;
      ctx.egraph = parseExplodedGraphDot(dot);
    }
    return ctx;
  }
  const thenBlock = (ctx: NoteContext) => ctx.cfg!.blocks.find((b) => b.stmts[0] === '1: a' && b.stmts.some((s) => / - /.test(s)))!;
  const ifBlock = (ctx: NoteContext) => ctx.cfg!.blocks.find((b) => b.terminator?.startsWith('if') && b.stmts.some((s) => s.includes('int r = 0;')))!;

  it('finds a CFG block again after its number changed, and says when it changed', async (t) => {
    const v1 = (await views(t, 'notes-v1.c', V1, false))!;
    const onThen = newNote('cfg', String(thenBlock(v1).id), 'r = a - b only when a > b', v1)!;
    const onIf = newNote('cfg', String(ifBlock(v1).id), 'the branch', v1)!;
    assert.equal(onThen.label, thenBlock(v1).label);
    assert.equal(onThen.function, 'notes_fn');
    assert.equal(resolveNote(onThen, v1).status, 'exact');

    const v3 = (await views(t, 'notes-v3.c', V3, false))!;
    assert.notEqual(thenBlock(v3).id, thenBlock(v1).id, 'the edit should renumber the block');
    assert.equal(cfgBlockFingerprint(thenBlock(v3)), onThen.fingerprint, '[B3.1] and [B5.1] are the same reference');
    assert.deepEqual(resolveNote(onThen, v3), { ...onThen, status: 'moved', at: String(thenBlock(v3).id) });

    const v2 = (await views(t, 'notes-v2.c', V2, false))!;
    assert.equal(ifBlock(v2).id, ifBlock(v1).id);
    assert.deepEqual(resolveNote(onIf, v2), { ...onIf, status: 'changed', at: String(ifBlock(v1).id) });
    assert.equal(resolveNote(onThen, v2).status, 'exact');
  });

  it('finds an exploded graph node again after the ids shifted', async (t) => {
    const v1 = await views(t, 'notes-v1.c', V1, true);
    if (!v1) return;
    const assign = (ctx: NoteContext) =>
      ctx.egraph!.nodes.find((n) => n.points.every((p) => p.pretty === 'r = b - a') && n.points.some((p) => p.stmt_point_kind === 'PostStmt'))!;
    const n1 = assign(v1);
    assert.ok(n1, 'no PostStmt node for r = b - a');
    const note = newNote('egraph', n1.id, 'else branch', v1)!;
    assert.match(note.label, /^#\d+ PostStmt BinaryOperator: r = b - a$/);
    assert.deepEqual(resolveNote(note, v1), { ...note, status: 'exact', at: n1.id });

    const v2 = (await views(t, 'notes-v2.c', V2, true))!;
    const n2 = assign(v2);
    assert.equal(egraphNodeFingerprint(n2), note.fingerprint, 'no ids, states or locations in the fingerprint');
    const r = resolveNote(note, v2);
    assert.equal(r.status, 'moved');
    assert.equal(r.at, n2.id);
    assert.notEqual(newNote('egraph', n2.id, 'x', v2)!.anchor, note.anchor);
    // The id now belongs to another node: that is not the noted node changed.
    assert.equal(resolveNote({ ...note, fingerprint: 'gone' }, v2).status, 'missing');
  });

  it('keeps exploded graph notes on block edges when the blocks are renumbered', async (t) => {
    const v1 = await views(t, 'notes-v1.c', V1, true);
    if (!v1) return;
    const intoThen = (ctx: NoteContext) =>
      ctx.egraph!.nodes.find((n) => n.points.some((p) => p.kind === 'Edge' && p.src_id === ifBlock(ctx).id && p.dst_id === thenBlock(ctx).id))!;
    assert.ok(intoThen(v1), 'no node on the edge into the then branch');
    const note = newNote('egraph', intoThen(v1).id, 'a > b taken', v1)!;
    const v3 = (await views(t, 'notes-v3.c', V3, true))!;
    assert.notEqual(thenBlock(v3).id, thenBlock(v1).id);
    const r = resolveNote(note, v3);
    assert.ok(r.status === 'exact' || r.status === 'moved', r.status);
    assert.equal(r.at, intoThen(v3).id);
  });

  it('places notes of other functions and files, of the call graph, and of nodes that are gone', () => {
    const ctx: NoteContext = { file: 'src/a.c', functionName: 'f', callGraph: ['f', 'g'] };
    const base = { id: 'x', text: 't', label: 'l', created: '', updated: '' };
    assert.equal(resolveNote({ ...base, file: 'src/b.c', function: 'f', view: 'cfg', anchor: '1' }, ctx).status, 'elsewhere');
    assert.equal(resolveNote({ ...base, file: 'src/a.c', function: 'h', view: 'egraph', anchor: '1' }, ctx).status, 'elsewhere');
    assert.equal(resolveNote({ ...base, file: 'src/a.c', function: 'f', view: 'cfg', anchor: '9', fingerprint: 'gone' }, ctx).status, 'missing');
    assert.deepEqual(resolveNote({ ...base, file: 'src/a.c', view: 'callgraph', anchor: 'g' }, { ...ctx, functionName: undefined }), {
      ...base, file: 'src/a.c', view: 'callgraph', anchor: 'g', status: 'exact', at: 'g',
    });
    assert.equal(resolveNote({ ...base, file: 'src/a.c', view: 'callgraph', anchor: 'k' }, ctx).status, 'missing');
    assert.equal(resolveNote({ ...base, file: 'src/b.c', view: 'callgraph', anchor: 'g' }, ctx).status, 'elsewhere');
    assert.equal(newNote('cfg', '42', 'no such block', { ...ctx, cfg: { signature: 'f', blocks: [] } }), undefined);
    assert.equal(newNote('callgraph', 'g', 'calls f', ctx)!.function, undefined);
  });

  it('saves and reloads the notes file', () => {
    const dir = fs.mkdtempSync(path.join(work, 'notes-root-'));
    assert.deepEqual(loadNotes(dir), []);
    const ctx: NoteContext = { file: 'src/a.c', callGraph: ['main'] };
    const a = newNote('callgraph', 'main', 'entry point\nsecond line', ctx, new Date('2026-11-30T12:00:00Z'))!;
    saveNotes(dir, [a]);
    assert.equal(notesPath(dir), path.join(dir, '.vscode', 'csa-inspector-notes.json'));
    const json = JSON.parse(fs.readFileSync(notesPath(dir), 'utf8'));
    assert.equal(json.version, 1);
    assert.deepEqual(loadNotes(dir), [a]);
    // Edited by hand: a bare array, and an entry without text, are fine.
    fs.writeFileSync(notesPath(dir), JSON.stringify([a, { file: 'x.c', view: 'cfg' }]));
    assert.deepEqual(loadNotes(dir), [a]);
  });
});

describe('compile_commands.json from gcc builds, and the transformer', () => {
  // gcc takes these, clang's driver rejects them ("unknown argument").
  const GCC_ONLY = ['-fconserve-stack', '-mindirect-branch=thunk-extern', '-fno-allow-store-data-races'];

  it('reads Bear 2, 3 and 4 entries: launchers, other inputs, outputs, linker flags', () => {
    const d = '/w/proj';
    const cmd = (e: Partial<CompileEntry>) => compileEntryCommand({ directory: d, file: 'src/main.c', ...e });
    // Bear 3: absolute paths, an "output" field; here behind ccache
    assert.deepEqual(cmd({ file: d + '/src/main.c', arguments: ['/usr/bin/ccache', '/usr/bin/gcc', '-c', '-Iinclude', '-DX=1', '-o', 'main.o', d + '/src/main.c'] }), {
      compiler: '/usr/bin/gcc',
      flags: ['-Iinclude', '-DX=1'],
    });
    // a link step that compiles two sources
    assert.deepEqual(cmd({ arguments: ['gcc', '-O2', '-o', 'app', 'src/main.c', 'src/util.c', 'libx.a', '-lm', '-L', 'lib', '-Wl,--as-needed'] }).flags, ['-O2']);
    // option values stay, even when they look like inputs
    assert.deepEqual(cmd({ arguments: ['clang', '-include', 'pre.c', '-Xclang', '-load', '-Xclang', 'plugin.so', '-c', 'src/main.c'] }).flags, [
      '-include', 'pre.c', '-Xclang', '-load', '-Xclang', 'plugin.so',
    ]);
    // Bear 2 and CMake write "command"
    assert.deepEqual(cmd({ command: 'cc -DA="x y" -c src/main.c -o main.o' }), { compiler: 'cc', flags: ['-DA=x y'] });
  });

  it('finds a file recorded with a relative path (Bear 2 and 4)', () => {
    const dir = fs.mkdtempSync(path.join(work, 'bear4-'));
    const db = path.join(dir, 'compile_commands.json');
    fs.writeFileSync(db, JSON.stringify([{ directory: fixtures, file: 'sample.c', arguments: ['gcc', '-DCSA_FIXTURE=1', '-c', 'sample.c'] }]));
    const r = compileFlagsFor({ ...runner.config, compileCommands: db }, path.join(fixtures, 'sample.c'));
    assert.deepEqual([r.fromCompileDb, r.flags, r.compiler], [true, ['-DCSA_FIXTURE=1'], 'gcc']);
  });

  it('applies the checked-in flag rules by toolchain, and project rules before them', () => {
    const rules = loadFlagRules();
    assert.deepEqual(rules.sets.map((s) => [s.file, s.toolchain]), [['gcc.json', 'gcc'], ['common.json', undefined]], 'tools/compile-db/rules/ loads');
    assert.deepEqual(
      ['gcc', '/usr/bin/g++-13', 'cc', 'arm-none-eabi-gcc', 'arm-none-eabi-gcc-12.2.1', 'x86_64-linux-gnu-c++', 'gcc.exe', 'clang', 'clang++', 'tcc', 'iccarm'].map((c) => toolchainOf(c, rules)),
      ['gcc', 'gcc', 'gcc', 'gcc', 'gcc', 'gcc', 'gcc', undefined, undefined, undefined, undefined],
    );
    const r = applyFlagRules(
      ['-O2', '-Werror', '-fconserve-stack', '--param', 'max-inline-insns=10', '-fsanitize=address,bounds-strict', '-fplugin=x.so', '-Wno-maybe-uninitialized', '-Wall'],
      '/opt/arm/bin/arm-none-eabi-gcc',
      rules,
    );
    assert.deepEqual(r.flags, ['-O2', '-fsanitize=address,bounds', '-Wall']);
    assert.deepEqual(r.dropped, ['-Werror', '-fconserve-stack', '--param max-inline-insns=10', '-fsanitize=address,bounds-strict', '-fplugin=x.so', '-Wno-maybe-uninitialized']);
    assert.deepEqual(r.added, ['-fsanitize=address,bounds']);
    // gcc's rules leave other compilers' flags alone; common.json's apply to every compiler
    assert.deepEqual(applyFlagRules(['-fplugin=x.so', '--param=a=1', '-Werror'], 'clang', rules).flags, ['-fplugin=x.so', '--param=a=1']);
    // a project's own files, and what is wrong with a bad one
    const dir = fs.mkdtempSync(path.join(work, 'rules-'));
    const write = (name: string, data: unknown) => (fs.writeFileSync(path.join(dir, name), JSON.stringify(data)), path.join(dir, name));
    // the examples in tools/compile-db/README.md
    const mine = write('mine.json', {
      rules: [
        { flag: '-Xassembler', value: true },
        { prefix: '-mtune=' },
        { flag: '-march=native', replace: ['-march=x86-64-v3'] },
        { prefix: '-mcpu=', replace: ['-mcpu=cortex-a9'] },
        { prefix: '-I/builds/old/', replace: ['-I/home/me/src/$1'] },
        { flag: '-include', value: true, replace: ['-include', 'csa/$1'] },
        { regex: '^-std=gnu(89|90)$', replace: ['-std=gnu99'] },
        { flag: '-DNDEBUG', replace: ['-DNDEBUG', '-DCSA_ANALYSIS=1'] },
        { flag: '-Werror', replace: ['-Wall'], why: 'mine' },
        { add: ['-DCSA=1'] },
      ],
    });
    const gccOnly = write('gcc-only.json', { toolchain: 'gcc', rules: [{ add: ['-include', 'csa.h'] }] });
    const iar = write('iar.json', {
      toolchain: 'iar',
      compilers: ['iccarm', 'iccarm.*'],
      rules: [{ prefix: '--cpu=', replace: ['-mcpu=$1'] }, { add: ['--target=arm-none-eabi', '-D__ICCARM__=1'] }],
    });
    const flags = ['-O2', '-Xassembler', '--noexecstack', '-mtune=generic', '-march=native', '-mcpu=cortex-a7', '-I/builds/old/lib/include', '-include', 'config.h', '-std=gnu89', '-DNDEBUG', '-Werror'];
    const own = loadFlagRules([mine, gccOnly, iar]);
    const r2 = applyFlagRules(flags, 'gcc', own);
    assert.deepEqual(r2.flags, ['-O2', '-march=x86-64-v3', '-mcpu=cortex-a9', '-I/home/me/src/lib/include', '-include', 'csa/config.h', '-std=gnu99', '-DNDEBUG', '-DCSA_ANALYSIS=1', '-Wall', '-DCSA=1', '-include', 'csa.h']);
    assert.deepEqual(r2.dropped.slice(0, 2), ['-Xassembler --noexecstack', '-mtune=generic']);
    assert.deepEqual(r2.changes.at(-3), { from: '-Werror', to: ['-Wall'], why: 'mine' }, 'a project rule wins over the checked-in one');
    assert.deepEqual(r2.changes.at(-1), { from: '', to: ['-include', 'csa.h'], why: 'gcc-only.json #1' });
    // a file for a toolchain applies to its compilers only, and names one for --src
    assert.deepEqual(applyFlagRules(['-O2'], 'clang', own).flags, ['-O2', '-DCSA=1']);
    assert.deepEqual(applyFlagRules(['--cpu=cortex-m4', '-Werror'], '/opt/iar/bin/iccarm.exe', own).flags, ['-mcpu=cortex-m4', '-Wall', '-DCSA=1', '--target=arm-none-eabi', '-D__ICCARM__=1']);
    assert.equal(toolchainOf('iccarm', own), 'iar');
    assert.ok(matchesSrc('/opt/iar/bin/iccarm', 'iar', own) && !matchesSrc('gcc', 'iar', own));
    // added once: a command transformed before gets nothing new
    const adds: FlagRules = { key: 'adds', sets: [compileRuleSet({ rules: [{ add: ['-include', 'csa.h'] }] }, 'adds.json')] };
    assert.deepEqual(applyFlagRules(['-O2', '-include', 'csa.h'], 'gcc', adds).flags, ['-O2', '-include', 'csa.h']);
    assert.throws(() => compileRuleSet({ rules: [{ flag: '-a', prefix: '-b' }] }, 'x.json'), /rule 1 needs exactly one/);
    assert.throws(() => compileRuleSet({ rules: [{ add: '-DX' }] }, 'x.json'), /rule 1: "add" must be a list/);
    assert.throws(() => compileRuleSet({ rules: [{ regex: '(' }] }, 'x.json'), /rule 1: Invalid regular expression/);
    assert.throws(() => compileRuleSet({ rules: [{ flag: '-a', compilers: 'gcc' }] }, 'x.json'), /"compilers" belongs to the whole file/);
    assert.throws(() => loadFlagRules([write('ti.json', { toolchain: 'ti', rules: [] })]), /which compilers toolchain "ti" is/);
    assert.throws(() => loadFlagRules([path.join(dir, 'missing.json')]), /can't read rules file/);
  });

  it('reads what the clang driver rejects, and targets from compiler names', () => {
    const flags = ['-fconserve-stack', '-mcpu=cortex-m4', '-mfoo=bar', '-march', 'zz', 'extra.c', '-O2'];
    const err = [
      "clang: error: unknown argument: '-fconserve-stack'",
      "clang: error: unsupported option '-mcpu=' for target 'x86_64-pc-linux-gnu'",
      "clang: error: unsupported argument 'bar' to option '-mfoo='",
      "clang: error: no such file or directory: 'extra.c'",
      "clang: warning: optimization flag '-O2' is not supported",
    ].join('\n');
    assert.deepEqual([...rejectedFlags(err, flags)].sort(), [0, 1, 2, 5]);
    assert.equal(crossTarget('/opt/gcc-arm/bin/arm-none-eabi-gcc'), 'arm-none-eabi');
    assert.equal(crossTarget('/usr/bin/x86_64-linux-gnu-g++-13'), 'x86_64-linux-gnu');
    assert.equal(crossTarget('/usr/bin/gcc-13'), undefined);
    assert.equal(crossTarget('clang++'), undefined);
    assert.equal(differentTarget('x86_64-linux-gnu', 'x86_64-pc-linux-gnu'), false);
    assert.equal(differentTarget('aarch64-apple-darwin23', 'arm64-apple-darwin23.0.0'), false);
    assert.equal(differentTarget('arm-none-eabi', 'x86_64-pc-linux-gnu'), true);
    assert.equal(differentTarget('x86_64-w64-mingw32', 'x86_64-pc-linux-gnu'), true);
  });

  it("analyzes a gcc build's commands: drops what clang rejects, adds a cross target", async (t) => {
    const dir = fs.mkdtempSync(path.join(work, 'gccdb-'));
    const src = path.join(fixtures, 'sample.c');
    const cross = path.join(dir, 'cross.c');
    fs.writeFileSync(cross, 'int twice(int x) { return 2 * x; }\n');
    const db = path.join(dir, 'compile_commands.json');
    fs.writeFileSync(
      db,
      JSON.stringify([
        { directory: fixtures, file: src, output: src + '.o', arguments: ['/usr/bin/gcc', '-O2', ...GCC_ONLY, '-DCSA_FIXTURE=1', '-Iinclude', '-c', src, '-o', src + '.o'] },
        { directory: dir, file: cross, arguments: ['/opt/arm/bin/arm-none-eabi-gcc', '-mcpu=cortex-m4', '-mthumb', '-c', cross] },
      ]),
    );
    const r = new ClangRunner({ ...runner.config, compileCommands: db });
    try {
      // clang rejects the gcc-only flags as recorded: they are left out, the rest kept
      const native = await r.compileCommand(src);
      assert.deepEqual(native.dropped, GCC_ONLY);
      assert.ok(native.flags.includes('-DCSA_FIXTURE=1') && native.flags.includes('-O2'));
      assert.deepEqual(parseAnalyzedFunctions(text(await r.listFunctions(src))).sort(), ['compute', 'deref', 'helper']);

      const x = await r.compileCommand(cross);
      assert.deepEqual([x.added, x.dropped], [['--target=arm-none-eabi'], []]);
      const res = await r.listFunctions(cross);
      if (/No available targets|unable to create target/.test(res.stderr)) {
        t.skip('this clang has no ARM backend');
        return;
      }
      assert.equal(res.code, 0, res.stderr);
      assert.deepEqual(parseAnalyzedFunctions(text(res)), ['twice']);
    } finally {
      r.dispose();
    }
  });

  it("builds a CTU index from a gcc build's commands", async (t) => {
    const dir = fs.mkdtempSync(path.join(work, 'gccctu-'));
    const db = path.join(dir, 'compile_commands.json');
    const entries = (JSON.parse(fs.readFileSync(path.join(work, 'compile_commands.json'), 'utf8')) as CompileEntry[]).map((e) => {
      const argv = splitCommand(e.command!);
      return { directory: e.directory, file: e.file, arguments: [argv[0] === 'c++' ? '/usr/bin/g++' : '/usr/bin/gcc', ...GCC_ONLY, ...argv.slice(1)] };
    });
    fs.writeFileSync(db, JSON.stringify(entries));
    const res = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: db, ctuDir: path.join(dir, 'ctu'), jobs: 2 });
    if (res.toolMissing) {
      t.skip(`set CSA_EXTDEF: ${res.toolMissing}`);
      return;
    }
    assert.deepEqual(res.failures, []);
    assert.match(fs.readFileSync(res.indexPath, 'utf8'), /c:@F@maybe_null ast\/.*other\.c\.ast/);
  });

  it('moves a database made on another machine to this workspace folder', () => {
    const entries: CompileEntry[] = [
      { directory: '/builds/ci/project', file: '/builds/ci/project/sample.c', arguments: ['gcc', '-I/builds/ci/project/include', '-c', 'sample.c'] },
      { directory: '/builds/ci/project', file: 'other.c', command: 'gcc -I/builds/ci/project/include -c other.c' },
    ];
    const map = suggestPathMap(entries, fixtures, fs.existsSync)!;
    assert.deepEqual(map, { from: '/builds/ci/project', to: fixtures });
    const moved = mapCompileDb(entries, map);
    assert.equal(moved[0].directory, fixtures);
    assert.equal(moved[0].file, path.join(fixtures, 'sample.c'));
    assert.deepEqual(moved[0].arguments, ['gcc', `-I${fixtures}/include`, '-c', 'sample.c']);
    assert.equal(moved[1].command, `gcc -I${fixtures}/include -c other.c`);
    assert.equal(mapPath('/builds/ci/project2/x.c', map), '/builds/ci/project2/x.c');
    assert.equal(suggestPathMap(moved, fixtures, fs.existsSync), undefined);
    const sum = summarizeCompileDb(entries, fs.existsSync, (e) => compileEntryCommand(e).compiler);
    assert.deepEqual([sum.files, sum.compilers, sum.missingCount, sum.missingDirs], [2, [['gcc', 2]], 2, ['/builds/ci/project']]);
    assert.equal(compileDbHeadline(sum), '2 files (gcc).');
    // A build that compiles each file twice (static and -fPIC), and one with two compilers.
    assert.equal(compileDbHeadline({ ...sum, entries: 34, files: 17, compilers: [['clang', 34]] }), '34 commands for 17 files (clang).');
    assert.equal(compileDbHeadline({ ...sum, entries: 17, files: 17, compilers: [['gcc', 15], ['clang', 2]] }), '17 files (gcc: 15, clang: 2).');
    assert.equal(compileDbHeadline({ ...sum, entries: 1, files: 1, compilers: [] }), '1 file.');
    assert.match((parseCompileDb('{}') as { error: string }).error, /array/);
    assert.match((parseCompileDb('[{"file":"a.c"}]') as { error: string }).error, /entry 1/);
    assert.match((parseCompileDb('[') as { error: string }).error, /JSON/);
  });

  const transformer = path.join(root, 'tools', 'compile-db', 'compiler_cmd_transformer.sh');
  const transform = (args: string[], cwd: string) => {
    const r = spawnSync(transformer, args, { cwd, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it('transformer: reads its input the way builds write it', () => {
    const dir = fs.mkdtempSync(path.join(work, 'rsp-'));
    fs.writeFileSync(path.join(dir, 'flags.rsp'), '-DFROM_RSP=1 "-Ia dir"\n-O2');
    assert.deepEqual(expandResponseFiles(['gcc', '@flags.rsp', '-c', 'x.c', '@missing'], dir), ['gcc', '-DFROM_RSP=1', '-Ia dir', '-O2', '-c', 'x.c', '@missing']);
    assert.equal(skipReason(['gcc', '-c', 'start.S'], '/p/start.S'), 'assembler source');
    assert.equal(skipReason(['gcc', '-E', 'x.c'], '/p/x.c'), 'preprocessing only');
    assert.equal(skipReason(['gcc', '-MM', 'x.c'], '/p/x.c'), 'preprocessing only');
    assert.equal(skipReason(['gcc', '-MMD', '-c', 'x.c'], '/p/x.c'), undefined);
    assert.equal(skipReason(['ld', '-o', 'app', 'x.o'], '/p/x.o'), 'not a C, C++ or Objective-C source');
    assert.deepEqual(
      ['gcc', '/usr/bin/g++-13', 'cc', 'arm-none-eabi-gcc', 'x86_64-linux-gnu-c++', 'clang', 'clang++', 'tcc'].map((c) => matchesSrc(c, 'gcc')),
      [true, true, true, true, true, false, false, false],
    );
    assert.ok(matchesSrc('clang', 'any') && matchesSrc('/x/arm-none-eabi-gcc', 'arm-none-eabi') && !matchesSrc('gcc', 'arm-none-eabi'));
    const v = [
      'ignoring nonexistent directory "/x"',
      '#include "..." search starts here:',
      '#include <...> search starts here:',
      ' /opt/arm/lib/gcc/arm-none-eabi/13.2.1/include',
      ' /opt/arm/lib/gcc/arm-none-eabi/13.2.1/include-fixed',
      ' /opt/arm/arm-none-eabi/include',
      'End of search list.',
    ].join('\n');
    assert.deepEqual(parseGccIncludeDirs(v), [
      '/opt/arm/lib/gcc/arm-none-eabi/13.2.1/include',
      '/opt/arm/lib/gcc/arm-none-eabi/13.2.1/include-fixed',
      '/opt/arm/arm-none-eabi/include',
    ]);
  });

  it('transformer: writes a database this clang takes as it is', (t) => {
    if (process.platform === 'win32') {
      t.skip('the wrapper is a POSIX shell script');
      return;
    }
    const dir = fs.mkdtempSync(path.join(work, 'transform-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.c'), '#ifndef FROM_RSP\n#error no rsp\n#endif\nint deref(int *p) { return p ? *p : 0; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'b.c'), 'int b(void) { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'start.S'), '');
    fs.writeFileSync(path.join(dir, 'flags.rsp'), '-DFROM_RSP=1');
    // As a CI container recorded it, under /builds/proj.
    const at = (p: string) => '/builds/proj' + (p ? '/' + p : '');
    const db = path.join(dir, 'compile_commands.json');
    fs.writeFileSync(db, JSON.stringify([
      { directory: at(''), file: at('src/a.c'), output: at('a.o'), arguments: ['/usr/bin/ccache', '/usr/bin/gcc', '-O2', ...GCC_ONLY, '-fmade-up-gcc-flag', '-Wimplicit-fallthrough=3', '-fplugin=/usr/lib/gcc/x86_64-linux-gnu/13/plugin/annobin.so', '@flags.rsp', '-c', at('src/a.c'), '-o', at('a.o')] },
      { directory: at(''), file: 'src/b.c', command: 'clang -DKEEP_ME=1 -c src/b.c' },
      { directory: at(''), file: 'start.S', arguments: ['gcc', '-c', 'start.S'] },
      { directory: at(''), file: 'src/a.c', arguments: ['gcc', '-E', 'src/a.c'] },
    ]));
    const out = path.join(dir, 'out', 'transformed.json');
    const r = transform(['--src', 'gcc', '--dst', CLANG, '--map', `/builds/proj=${dir}`, 'compile_commands.json', '--out', out, '--check'], dir);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /4 entries in, 2 out; 1 transformed/);
    assert.match(r.err, /Left out 1 \(assembler source\)/);
    assert.match(r.err, /Changed by the rules:\n(.*\n)*  -fconserve-stack \(1\): gcc only\n/);
    assert.match(r.err, /-Wimplicit-fallthrough=3 → -Wimplicit-fallthrough \(1\)/);
    assert.match(r.err, /-fplugin=\S*annobin\.so \(1\): gcc plugin/);
    assert.match(r.err, /rejects them \(no rule yet[^\n]*\n {2}-fmade-up-gcc-flag {2}\(1\)/);
    assert.match(r.err, /--check: all 2 entries compile/);
    const got = JSON.parse(fs.readFileSync(out, 'utf8')) as CompileEntry[];
    assert.deepEqual(got[0], {
      directory: dir,
      file: path.join(dir, 'src', 'a.c'),
      output: path.join(dir, 'a.o'),
      arguments: [CLANG, '-O2', '-Wimplicit-fallthrough', '-DFROM_RSP=1', '-c', path.join(dir, 'src', 'a.c')],
    });
    // not gcc: copied as it is (paths moved, file made absolute)
    assert.deepEqual(got[1], { directory: dir, file: path.join(dir, 'src', 'b.c'), arguments: ['clang', '-DKEEP_ME=1', '-c', 'src/b.c'] });

    // The short form: --compiler names the rules, and clang is found ($CSA_CLANG first).
    const out2 = path.join(dir, 'out', 'short.json');
    const short = spawnSync(transformer, ['--compiler', 'gcc', '--map', `/builds/proj=${dir}`, 'compile_commands.json', '--out', out2, '--check'], { cwd: dir, encoding: 'utf8', env: { ...process.env, CSA_CLANG: CLANG } });
    assert.equal(short.status, 0, short.stderr);
    assert.match(short.stderr, /^clang: \S+ \(.*version.*\), from \$CSA_CLANG\n/);
    assert.match(short.stderr, /Copied as it is: 1 command of clang, not gcc\.\n/);
    assert.deepEqual(JSON.parse(fs.readFileSync(out2, 'utf8')), got);
    // With nothing named it looks on PATH and in the usual places, and says which one it took.
    const auto = spawnSync(transformer, ['--map', `/builds/proj=${dir}`, 'compile_commands.json', '--out', path.join(dir, 'out', 'auto.json')], { cwd: dir, encoding: 'utf8', env: { ...process.env, CSA_CLANG: '' } });
    if (auto.status === 0) {
      assert.match(auto.stderr, /^clang: \/\S+ \(.*version.*\), found (on PATH|in \S+)\n/);
      assert.ok(fs.existsSync((JSON.parse(fs.readFileSync(path.join(dir, 'out', 'auto.json'), 'utf8')) as CompileEntry[])[0].arguments![0]));
    } else {
      assert.match(auto.stderr, /no clang on PATH or in the usual install places; name one with --clang/);
      assert.doesNotMatch(auto.stderr, /usage:/);
    }
    // No toolchain is called that: nothing is transformed, and it says what to do.
    const iar = transform(['--compiler', 'iar', '--clang', CLANG, '--map', `/builds/proj=${dir}`, 'compile_commands.json'], dir);
    assert.equal(iar.code, 0, iar.err);
    assert.match(iar.err, /0 transformed[\s\S]*Copied as they are: 2 commands of gcc, clang, not iar\. --compiler any transforms every command/);
    const gone = transform(['--clang', path.join(dir, 'no-clang-here'), 'compile_commands.json'], dir);
    assert.equal(gone.code, 2);
    assert.match(gone.err, /^compiler_cmd_transformer: clang not found \("[^"]*no-clang-here"\)\.\n$/);

    // to standard output, and a usage error
    const so = transform(['--dst', CLANG, out], dir);
    assert.equal(so.code, 0, so.err);
    assert.equal((JSON.parse(so.out) as CompileEntry[]).length, 2);
    assert.equal(transform(['--frobnicate', db], dir).code, 2);

    // --check lists what still fails
    fs.writeFileSync(path.join(dir, 'src', 'b.c'), 'int b(void) { return nope; }\n');
    const bad = transform(['--src', 'any', '--dst', CLANG, out, '--out', path.join(dir, 'again.json'), '--check'], dir);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /1 of 2 entries don't compile[\s\S]*b\.c: .*undeclared identifier 'nope'/);
  });

  it('transformer: adds the target, sysroot and headers of a cross gcc', (t) => {
    if (process.platform === 'win32') {
      t.skip('the fake cross compiler is a shell script');
      return;
    }
    const dir = fs.mkdtempSync(path.join(work, 'cross-'));
    const sysroot = path.join(dir, 'sysroot');
    fs.mkdirSync(path.join(sysroot, 'usr', 'include'), { recursive: true });
    fs.writeFileSync(path.join(sysroot, 'usr', 'include', 'board.h'), '#define BOARD_LEDS 4\n');
    const gccInc = path.join(dir, 'lib', 'gcc', 'arm-none-eabi', '13.2.1', 'include');
    fs.mkdirSync(gccInc, { recursive: true });
    // Answers like arm-none-eabi-gcc does.
    const gcc = path.join(dir, 'arm-none-eabi-gcc');
    fs.writeFileSync(gcc, [
      '#!/bin/sh',
      'case "$*" in',
      '  -dumpmachine) echo arm-none-eabi ;;',
      `  -print-sysroot) echo ${sysroot} ;;`,
      `  *-E*-v*) printf '#include <...> search starts here:\\n ${gccInc}\\n ${sysroot}/usr/include\\nEnd of search list.\\n' >&2 ;;`,
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'));
    fs.chmodSync(gcc, 0o755);
    fs.writeFileSync(path.join(dir, 'leds.c'), '#include <board.h>\nint leds(void) { return BOARD_LEDS; }\n');
    fs.writeFileSync(path.join(dir, 'cc.json'), JSON.stringify([{ directory: dir, file: 'leds.c', arguments: [gcc, '-mcpu=cortex-m4', '-mthumb', '-c', 'leds.c'] }]));
    const r = transform(['--dst', CLANG, 'cc.json', '--out', 'out.json'], dir);
    assert.equal(r.code, 0, r.err);
    const [e] = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')) as CompileEntry[];
    assert.deepEqual(e.arguments?.slice(1, 7), ['--target=arm-none-eabi', `--sysroot=${sysroot}`, '-isystem', path.join(sysroot, 'usr', 'include'), '-mcpu=cortex-m4', '-mthumb']);
    assert.ok(!e.arguments?.includes(gccInc), "gcc's own headers are left to clang's");
    const check = spawnSync(CLANG, ['-fsyntax-only', ...e.arguments!.slice(1, -2), path.join(dir, 'leds.c')], { cwd: dir, encoding: 'utf8' });
    if (/No available targets|unable to create target/.test(check.stderr)) {
      t.skip('this clang has no ARM backend');
      return;
    }
    assert.equal(check.status, 0, check.stderr);
  });

  it('records a build under Bear, transforms it and analyzes it', async (t) => {
    const bear = process.env.CSA_BEAR || 'bear';
    const v = spawnSync(bear, ['--version'], { encoding: 'utf8' });
    const major = Number(/\bbear\s+v?(\d+)\./i.exec(String(v.stdout) + String(v.stderr))?.[1]);
    if (v.error || !major) {
      t.skip(`no Bear (${v.error ? (v.error as NodeJS.ErrnoException).code : 'no version'}); install it or set CSA_BEAR`);
      return;
    }
    const dir = fs.mkdtempSync(path.join(work, 'bear-'));
    fs.writeFileSync(path.join(dir, 'a.c'), '#ifdef FROM_BEAR\nint from_bear(int *p) { return *p; }\n#endif\n');
    fs.writeFileSync(path.join(dir, 'Makefile'), `a.o: a.c\n\tcc -DFROM_BEAR=1 ${GCC_ONLY[0]} -c a.c -o a.o || clang -DFROM_BEAR=1 -c a.c -o a.o\n`);
    const db = path.join(dir, 'compile_commands.json');
    const args = major >= 3 ? ['--output', db, '--', 'make'] : ['-o', db, 'make'];
    const rec = spawnSync(bear, args, { cwd: dir, encoding: 'utf8' });
    assert.equal(rec.status, 0, rec.stderr);
    const out = path.join(dir, 'clang.json');
    const tr = transform(['--dst', CLANG, db, '--out', out], dir);
    assert.equal(tr.code, 0, tr.err);
    const r = new ClangRunner({ ...runner.config, compileCommands: out, workspaceRoots: [dir] });
    try {
      const cc = await r.compileCommand(path.join(dir, 'a.c'));
      assert.ok(cc.flags.includes('-DFROM_BEAR=1') && !cc.flags.includes(GCC_ONLY[0]) && cc.dropped.length === 0, JSON.stringify(cc));
      assert.deepEqual(parseAnalyzedFunctions(text(await r.listFunctions(path.join(dir, 'a.c')))), ['from_bear']);
    } finally {
      r.dispose();
    }
  });
});

describe('checkers of a project run', () => {
  const root = '/w';
  const setting = ['core', 'debug.ExprInspection'];
  it("takes a file's own list, then the project defaults, then the setting", () => {
    const opts = { defaults: { checkers: ['core', 'unix'] }, files: { 'a.c': { checkers: ['security'] }, 'b.c': { analyzerConfig: { 'max-nodes': '1' } } } };
    assert.deepEqual(checkersOf(opts, root, '/w/a.c', setting), { source: 'file', checkers: ['security'] });
    assert.deepEqual(checkersOf(opts, root, '/w/b.c', setting), { source: 'project', checkers: ['core', 'unix'] });
    assert.deepEqual(checkersOf({}, root, '/w/b.c', setting), { source: 'setting', checkers: setting });
  });
  it('groups the files by list and says it in one line', () => {
    const files = ['/w/a.c', '/w/b.c', '/w/c.c', '/w/d.c'];
    const opts = { defaults: { checkers: ['core', 'unix'] }, files: { 'a.c': { checkers: ['security'] } } };
    const plan = projectCheckerPlan(opts, root, files, setting);
    assert.deepEqual(plan.map((g) => [g.source, g.files.length]), [['project', 3], ['file', 1]]);
    assert.equal(checkerPlanText(plan), 'the project defaults (2 checkers) for 3 files, their own list for 1');
    assert.equal(checkerPlanText(projectCheckerPlan(opts, root, files.slice(1), setting)), 'the project defaults (2 checkers)');
    assert.equal(checkerPlanText(projectCheckerPlan({}, root, files, setting)), 'the checkers setting (2 checkers)');
    assert.equal(checkerPlanText(projectCheckerPlan(opts, root, ['/w/a.c'], setting)), "each file's own list (1 file)");
  });
});

describe('the progress of a project run', () => {
  const now = Date.parse('2026-12-13T16:12:53Z');
  const utils = { file: '/w/libavdevice/utils.c', since: Date.parse('2026-12-13T15:54:54Z'), slow: ['max-nodes 0', '-analyzer-max-loop 10'] };
  it('names the TU the run waits for, not the one that finished last', () => {
    // FFmpeg: utils.c, without a node budget, ran from the start; ffprobe.c had just finished.
    assert.equal(
      projectProgressText({ done: 2164, total: 2165, found: 1191, failed: 3, running: [utils], queued: 0, now, limitMs: 1_200_000 }),
      '2164/2165 · 1191 reports · 3 failed · waiting for utils.c, 18 min so far (limit 20 min; max-nodes 0; -analyzer-max-loop 10)',
    );
  });
  it('names the slowest running TU once it has run 30 s, and the others at the end', () => {
    const quick = { file: '/w/a.c', since: now - 2000 };
    assert.equal(projectProgressText({ done: 10, total: 100, found: 1, failed: 0, running: [quick], queued: 80, now }), '10/100 · 1 report');
    assert.equal(
      projectProgressText({ done: 10, total: 100, found: 2, failed: 0, running: [quick, { file: '/w/b.c', since: now - 45_000 }], queued: 80, now }),
      '10/100 · 2 reports · slowest: b.c, 45 s so far',
    );
    assert.equal(
      projectProgressText({ done: 98, total: 100, found: 2, failed: 0, running: [quick, { file: '/w/b.c', since: now - 65_000 }], queued: 0, now }),
      '98/100 · 2 reports · waiting for b.c, 1 min 5 s so far and 1 more',
    );
  });
  it('says durations as a person does', () => {
    assert.deepEqual([45_000, 120_000, 200_000, 1_201_000].map(durationText), ['45 s', '2 min', '3 min 20 s', '20 min']);
  });
  it('tells the settings that keep a run going', () => {
    assert.deepEqual(slowSettings(['-analyzer-config', 'max-nodes=0', '-analyzer-max-loop', '10', '-analyzer-config', 'experimental-enable-naive-ctu-analysis=true']), {
      tags: ['max-nodes 0', '-analyzer-max-loop 10'],
      noNodeLimit: true,
    });
    assert.deepEqual(slowSettings(['-analyzer-config', 'max-nodes=75000', '-analyzer-max-loop', '4']), { tags: [], noNodeLimit: false });
    assert.deepEqual(slowSettings(['-Xclang', '-analyzer-constraints=z3']), { tags: ['Z3'], noNodeLimit: false });
  });
});
