// The analysis of one function, or of one file, without the panel: the clang runs
// behind the views, parsed, with every fact derived from them. inspect() in
// extension.ts turns it into the panel's model; anything else that needs the same
// facts (the agent's tools) calls analyze() too. Nothing here may import 'vscode'.

import * as fs from 'fs';
import * as path from 'path';
import { ClangRunner, FileOptions, RunResult, compileFlagsFor, egraphRunOptions, findCompileCommands } from './clangRunner';
import { CallReason, GapContext, compileMismatch, explainCalls, hasBodyElsewhere, isCxxUnit } from './callGaps';
import { CtuIndex, readCtuIndex, sourcesNotInIndex } from './ctu';
import { DataDeps, controlMap, deriveDataDeps } from './dataDeps';
import { callGraphScope } from './dot';
import { EGraphCalls, EGraphFrame, ctuLoadedSources, egraphCalls, isCtuSource } from './egraphCalls';
import { LivenessFacts, deriveLiveness } from './liveness';
import { Coverage, DroppedReport, PathEnd, blockCoverage, droppedReports, pathEnds, reportOwners, reportWarnings, systemHeaderTest } from './pathEnds';
import {
  BugReport,
  CallGraphEdge,
  CfgFunction,
  CheckerActor,
  CtuImportError,
  DIAGNOSTIC_LINE,
  Diagnostic,
  EGraph,
  FunctionStats,
  LivenessEntry,
  TreePairs,
  analyzedFunctionFiles,
  checkerActivity,
  countExplodedGraphFile,
  ctuImportErrors,
  egraphDumpProblem,
  groupReports,
  isCtuImportDiagnostic,
  parseAnalyzedFunctions,
  parseCallGraphDump,
  parseCfgDump,
  parseClangDiagnostics,
  parseExplodedGraphDot,
  parseLivenessDump,
  parsePairsDump,
  parsePrintStateDumps,
  parseStats,
} from './parsers';
import { Solver, solverOf } from './solverDiff';
import { TaintModel, taintFlows, taintReporterOff } from './taint';
import { ToolchainReport, llvmMajor } from './toolchain';
import { CrosscheckModel, bugPathPreds, crosscheckModel } from './z3walk';
import { tuReports } from './tuReports';

/** Larger exploded graph dumps are counted, not loaded. */
export const EGRAPH_MAX_BYTES = 128 * 1024 * 1024;
/** The names of the slow run in the Raw tab: of a function, and of a file with CTU on. */
export const GRAPH_RUN = 'exploded graph + path checkers';
export const FILE_RUN = "whole TU, the file's checkers (reports)";

export const megabytes = (bytes: number) => (bytes >= 1 << 30 ? `${(bytes / (1 << 30)).toFixed(1)} GB` : `${Math.round(bytes / (1 << 20))} MB`);

/** The solver clang was told to use (the last -analyzer-constraints of the command; none: the range solver). */
export function solverOfRun(args: string[]): Solver {
  return solverOf(args.filter((a) => a !== '-Xclang'));
}

/** debug.Stats for this function (stats name it without the parameter list). */
export function statsFor(stats: FunctionStats[], fn: string): FunctionStats | undefined {
  return stats.find((x) => x.function === fn || x.function === fn.replace(/\(.*$/, '')) ?? (stats.length === 1 ? stats[0] : undefined);
}

/** A dump without the compiler diagnostics around it, so they don't get mixed into what the parsers read. */
export function dumpText(r: RunResult): string {
  return (r.stdout + '\n' + r.stderr)
    .split(/\r?\n/)
    .filter(
      (l) =>
        !DIAGNOSTIC_LINE.test(l) &&
        // A diagnostic's include stack, source excerpt ("  22 |   return buf[0];") and caret line.
        !/^In file included from |^\s+from \S.*:\d+:$/.test(l) &&
        !/^\s*\d+ \| /.test(l) &&
        !/^\s*\|\s*[\^~]/.test(l) &&
        !/^\d+ (warnings?|errors?)( and \d+ \w+)? generated\.$/.test(l) &&
        !/^CTU loaded AST file/.test(l) &&
        !/^(Every top-level function was skipped\.|Pass the -analyzer-display-progress)/.test(l),
    )
    .join('\n');
}

const ctuIndexCache = new Map<string, { mtimeMs: number; index: CtuIndex }>();

/** The CTU index in `dir`, read again when the file changes. */
export function ctuIndexAt(dir: string, indexName?: string): CtuIndex | undefined {
  const file = path.join(dir, indexName || 'externalDefMap.txt');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
  const hit = ctuIndexCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) {
    return hit.index;
  }
  const index = readCtuIndex(dir, indexName);
  if (index) {
    ctuIndexCache.set(file, { mtimeMs, index });
  }
  return index;
}

/** Where the analysis runs: the clang and compile commands (the runner), and the workspace around the file. */
export interface AnalysisContext {
  runner: ClangRunner;
  /** The workspace folder of the file. */
  root?: string;
  /** csaInspector.ctuDir: where Build CTU Index writes, relative to `root` (default .csa-ctu). */
  ctuDir?: string;
  /** Every checker this clang knows: whether a taint checker that reports is on. */
  checkerNames: () => Promise<string[]>;
}

export interface AnalysisRequest {
  file: string;
  /** The function, as -analyze-function names it. None: the whole TU (call graph, function list, and every function analyzed with the checkers for its reports). */
  fn?: string;
  /**
   * Dump the exploded graph of the function (default true). Off, the function is still
   * analyzed with its checkers (reports, debug.Stats), but clang writes no graph: the
   * Exploded graph tab, the checker timelines, taint steps and coverage are empty.
   */
  egraph?: boolean;
  fileOptions: FileOptions;
  /** Checkers of the exploded graph run: the file's list (or the setting), and the debug checkers added to it. */
  pathCheckers: { base: string[]; extra: string[] };
  /** -trim-egraph: only the paths to reports. */
  trim: boolean;
  toolchain: Promise<ToolchainReport>;
  signal?: AbortSignal;
  /** What the analysis is doing now. */
  onStep?: (step: string, percent?: number) => void;
  /** Each clang run as it ends, by its name in the Raw tab. */
  onRun?: (name: string, run: RunResult) => void;
  /**
   * The analysis without the slow run (the exploded graph of a function, the whole-file run
   * of a file with CTU on), when the quick runs are back first. Called at most once;
   * `running()` says whether the slow run is still going.
   */
  onPartial?: (partial: Analysis, running: () => boolean) => Promise<void> | void;
  /** Keep the dump of a loaded, untrimmed exploded graph and name it in the result: the caller removes it. */
  keepDot?: boolean;
}

/** What the exploded graph run of a function gave. */
export interface EGraphAnalysis {
  nodeCount: number;
  /** The size of a dump too large to load (EGRAPH_MAX_BYTES): only `nodeCount` is known, `graph` is not there. */
  unloadedBytes?: number;
  graph?: EGraph;
  calls?: EGraphCalls;
  actors: CheckerActor[];
  taint?: TaintModel;
  /** Report node id → its checkers. */
  reportBy: Record<string, string[]>;
  crosscheck?: CrosscheckModel;
  solver: Solver;
  trimmed: boolean;
  /** Site key → why the call was not inlined. */
  reasons: Record<string, CallReason>;
  importErrors: CtuImportError[];
  ctuLoaded: string[];
  /** Sink node id → why the path ends there. */
  ends: Record<string, PathEnd>;
  dropped: DroppedReport[];
  coverage?: Coverage;
  /** The dump, when `keepDot` asked for it. */
  dotPath?: string;
}

export interface Analysis {
  file: string;
  fn?: string;
  /** The slow run is still going: no exploded graph, reports or statistics yet (of a file: no CTU import errors). */
  pending: boolean;
  toolchain: ToolchainReport;
  /** The options of the exploded graph run (egraphRunOptions() of the file's). */
  egraphOptions: FileOptions;
  /** Every clang run so far, by its name in the Raw tab. */
  runs: Record<string, RunResult>;
  /** The function list run: its errors are the file's. */
  list: RunResult;
  /** The slow run, once it is back. */
  slow?: RunResult;
  /** The exploded graph run of the function, once it is back. */
  egraphRun?: RunResult;
  /** The compile command's directory: clang names other files relative to it. */
  cwd: string;
  /** The functions -analyze-function takes in this file (C++: with parameter types). */
  functions: string[];
  /** The header the function is defined in, when it is not in `file` itself. */
  functionIn?: string;
  cfg?: CfgFunction;
  liveVars?: LivenessEntry[];
  liveExprs?: LivenessEntry[];
  facts?: LivenessFacts;
  /** Dominators, post-dominators, control dependencies. */
  trees: TreePairs[];
  dataDeps?: DataDeps & { control: Record<number, number[]> };
  callGraph: {
    nodes: string[];
    edges: CallGraphEdge[];
    /** The function without its parameter list, as the call graph names it. */
    focus?: string;
    /** The functions of this code: what callGraphScope() keeps. */
    scope: Set<string>;
    /** How many functions the scope leaves out. */
    hidden: number;
  };
  /** Definitions CTU could not import in the slow run. */
  importErrors: CtuImportError[];
  diagnostics: Diagnostic[];
  reports: BugReport[];
  stats: FunctionStats[];
  printStates: unknown[];
  egraph?: EGraphAnalysis;
  /** Set when a function was analyzed but no exploded graph could be written. */
  egraphUnavailable?: string;
  /** The function was analyzed without dumping its exploded graph (AnalysisRequest.egraph false). */
  egraphOff?: boolean;
}

/** What explainCalls() needs to say why a call of `file` was not inlined. */
export function gapContext(
  ctx: AnalysisContext,
  input: {
    file: string;
    fn?: string;
    fileOptions: FileOptions;
    toolchain: ToolchainReport;
    frames: EGraphFrame[];
    edges: CallGraphEdge[];
    bodies: string[];
    loaded: string[];
    importErrors: CtuImportError[];
  },
): GapContext {
  const { file, fn, fileOptions: fo } = input;
  const cfg = ctx.runner.config;
  const self = compileFlagsFor(cfg, file);
  const dir = fo.analyzerConfig['ctu-dir'] || (ctx.root ? path.resolve(ctx.root, ctx.ctuDir || '.csa-ctu') : undefined);
  const index = dir ? ctuIndexAt(dir, fo.analyzerConfig['ctu-index-name']) : undefined;
  const major = llvmMajor(input.toolchain.clangVersion);
  const mismatches = new Map<string, ReturnType<typeof compileMismatch>>();
  const db = index && dir ? findCompileCommands(cfg) : undefined;
  return {
    top: fn?.replace(/\(.*$/, ''),
    frames: input.frames,
    edges: input.edges,
    bodies: input.bodies,
    config: fo.analyzerConfig,
    cxx: isCxxUnit(file, self.flags),
    ctu: {
      on: fo.analyzerConfig['experimental-enable-naive-ctu-analysis'] === 'true',
      dir: index ? dir : undefined,
      index,
      notIndexed: db && dir ? sourcesNotInIndex(dir, db)?.length : undefined,
      loaded: input.loaded,
      importErrors: input.importErrors,
      mismatch: (source) => {
        if (!mismatches.has(source)) {
          const other = compileFlagsFor(cfg, source);
          mismatches.set(source, other.fromCompileDb ? compileMismatch({ file, flags: self.flags }, { file: source, flags: other.flags }, major) : undefined);
        }
        return mismatches.get(source);
      },
    },
  };
}

/**
 * Run clang for the views of a function (CFG, liveness, dominators, control
 * dependencies, call graph, function list, and the exploded graph), or of a file
 * (call graph and function list; with CTU on, the whole-file run), and derive
 * what the views show. The quick runs and the slow one start together, in
 * parallel. Undefined when the run was aborted through `signal`.
 */
export async function analyze(ctx: AnalysisContext, req: AnalysisRequest): Promise<Analysis | undefined> {
  const { file, fn, fileOptions: fo, signal, trim, pathCheckers } = req;
  const r = ctx.runner;
  const egFo = egraphRunOptions(fo);
  const aborted = () => signal?.aborted === true;

  // Without a function only the file's views are built (call graph, function list).
  const empty: RunResult = { args: [], cwd: path.dirname(file), stdout: '', stderr: '', code: 0 };
  const noGraph = { ...empty, dotPath: '' };
  const only = <T>(start: () => Promise<T>, fallback: T) => (fn ? start() : Promise.resolve(fallback));
  // One run is slow (seconds to minutes). Of a function: its paths, with the exploded
  // graph when it is asked for. Of a file: every function with the file's checkers, for
  // the reports of the TU (with CTU on its errors also say what the importer could not
  // bring in). The dumps below take milliseconds: their views can be shown without
  // waiting for it.
  const dump = req.egraph !== false;
  const slowName = fn ? GRAPH_RUN : FILE_RUN;
  let graphDone = false;
  const graphRun: Promise<RunResult & { dotPath: string; plist?: string }> = (
    fn
      ? r.runExplodedGraph(file, fn, trim, egFo, pathCheckers.extra, signal, dump)
      : r.analyzeTu(file, fo, pathCheckers.extra, signal).then((res) => ({ ...res, dotPath: '' }))
  ).then((res) => {
    graphDone = true;
    return res;
  });
  const dropGraph = () => void graphRun.then((res) => res.dotPath && fs.rmSync(res.dotPath, { force: true }));
  const [tc, cfg, liveVars, liveExprs, dom, pdom, cdep, cg, list] = await Promise.all([
    req.toolchain,
    only(() => r.runDebugChecker(file, 'debug.DumpCFG', fn, fo, signal), empty),
    only(() => r.runDebugChecker(file, 'debug.DumpLiveVars', fn, fo, signal), empty),
    only(() => r.runDebugChecker(file, 'debug.DumpLiveExprs', fn, fo, signal), empty),
    only(() => r.runDebugChecker(file, 'debug.DumpDominators', fn, fo, signal), empty),
    only(() => r.runDebugChecker(file, 'debug.DumpPostDominators', fn, fo, signal), empty),
    only(() => r.runDebugChecker(file, 'debug.DumpControlDependencies', fn, fo, signal), empty),
    r.runDebugChecker(file, 'debug.DumpCallGraph', undefined, fo, signal),
    r.listFunctions(file, fo, signal),
  ]);
  if (aborted()) {
    dropGraph();
    return undefined;
  }
  const functions = parseAnalyzedFunctions(list.stderr + '\n' + list.stdout);
  // The body of the function can be in a header this file includes.
  const bodyFile = fn ? analyzedFunctionFiles(list.stderr + '\n' + list.stdout)[fn] : undefined;
  const functionIn = bodyFile && path.resolve(list.cwd, bodyFile) !== path.resolve(file) ? path.resolve(list.cwd, bodyFile) : undefined;

  const quickRuns: Record<string, RunResult> = fn
    ? {
        'debug.DumpCFG': cfg,
        'debug.DumpLiveVars': liveVars,
        'debug.DumpLiveExprs': liveExprs,
        'debug.DumpDominators': dom,
        'debug.DumpPostDominators': pdom,
        'debug.DumpControlDependencies': cdep,
        'debug.DumpCallGraph': cg,
        'function list': list,
      }
    : { 'debug.DumpCallGraph': cg, 'function list': list };
  Object.entries(quickRuns).forEach(([name, res]) => req.onRun?.(name, res));

  // The views of the quick runs: the same in the partial analysis and the complete one.
  const cfgFns = parseCfgDump(dumpText(cfg));
  const lv = parseLivenessDump(dumpText(liveVars));
  const le = parseLivenessDump(dumpText(liveExprs));
  // With -analyze-function there is a single body.
  const cfgFn = cfgFns[0];
  const facts = cfgFn ? deriveLiveness(cfgFn, lv[0]) : undefined;
  const trees = [...parsePairsDump(dumpText(dom)), ...parsePairsDump(dumpText(pdom)), ...parsePairsDump(dumpText(cdep))]
    // Without -analyze-function each tree repeats per body; keep the first of each title.
    .filter((t, i, all) => all.findIndex((x) => x.title === t.title) === i);
  const callGraph = parseCallGraphDump(dumpText(cg));
  const cgFocus = fn?.replace(/\(.*$/, '');
  const cgScope = callGraphScope(callGraph.nodes, callGraph.edges, functions, cgFocus);
  const cgHidden = callGraph.nodes.filter((n) => !cgScope.has(n)).length;
  const dataDeps = cfgFn && facts ? { ...deriveDataDeps(cfgFn, facts), control: controlMap(trees.find((t) => /control dep/i.test(t.title))?.pairs ?? []) } : undefined;

  /**
   * The analysis with the slow run's results. `pending`: the slow run is not back yet,
   * so `slow` is empty and there is no exploded graph, no reports and no statistics
   * (of a file: no import errors).
   */
  const derive = async (slow: RunResult & { dotPath: string; plist?: string }, pending: boolean): Promise<Analysis | undefined> => {
    // The path-sensitive run of the function. A file has none: its slow run is the TU's reports.
    const eg = fn ? slow : noGraph;
    const reportRun = fn ? eg : slow;
    const runs: Record<string, RunResult> = { ...quickRuns, ...(!pending ? { [slowName]: slow } : {}) };

    // CTU's importer reports what it can't import as errors located in the other file:
    // they are neither compile errors of this file nor reports.
    const allDiags = parseClangDiagnostics(slow.stderr);
    const importErrors = ctuImportErrors(allDiags).map((e) => ({ ...e, file: path.resolve(slow.cwd, e.file) }));
    const diags = parseClangDiagnostics(reportRun.stderr).filter((d) => !isCtuImportDiagnostic(d));
    const reports = fn ? groupReports(diags).filter((rep) => rep.checker !== 'debug.Stats') : pending ? [] : tuReports(slow.stderr, slow.plist);
    const stats = parseStats(diags);

    let egraph: EGraphAnalysis | undefined;
    if (eg.dotPath && fs.existsSync(eg.dotPath)) {
      const bytes = fs.statSync(eg.dotPath).size;
      const solver = solverOfRun(eg.args);
      let keep = false;
      if (bytes > EGRAPH_MAX_BYTES) {
        // Only count the nodes: loading every state would not fit (or crawl over Remote-SSH).
        const size = megabytes(bytes);
        req.onStep?.(`reading the exploded graph (${size})`, 0);
        const counts = await countExplodedGraphFile(eg.dotPath, {
          signal,
          progress: (read, total) => req.onStep?.(`reading the exploded graph (${size})`, Math.floor((read / Math.max(1, total)) * 100)),
        });
        if (aborted()) {
          fs.rmSync(eg.dotPath, { force: true });
          return undefined;
        }
        egraph = { nodeCount: counts.nodes, unloadedBytes: bytes, actors: [], reportBy: {}, solver, trimmed: trim, reasons: {}, importErrors, ctuLoaded: [], ends: {}, dropped: [] };
      } else {
        if (bytes > 4 << 20) {
          // Parsing holds this thread for a moment: say so first, and let the message leave.
          req.onStep?.(`reading the exploded graph (${megabytes(bytes)})`);
          await new Promise((resolve) => setImmediate(resolve));
        }
        const g = parseExplodedGraphDot(fs.readFileSync(eg.dotPath, 'utf8'));
        const ctuLoaded = ctuLoadedSources(eg.stderr);
        const calls = egraphCalls(g, { top: cgFocus, foreign: (f) => isCtuSource(f, eg.cwd, ctuLoaded) });
        const ends = pathEnds(g, calls, egFo.analyzerConfig);
        const resolve = (f: string) => path.resolve(eg.cwd, f);
        const reportBy = reportOwners(g, { reports, resolve });
        const reasons = explainCalls(
          calls.sites,
          gapContext(ctx, { file, fn, fileOptions: egFo, toolchain: tc, frames: calls.frames, edges: callGraph.edges, bodies: functions, loaded: ctuLoaded, importErrors }),
        );
        // The whole graph stays on disk while the caller wants it: the other solver's graph is compared with it.
        keep = req.keepDot === true && !!fn && !pending && !trim;
        const taint = taintFlows(g, calls, {
          warnings: reportWarnings(g, { reports, resolve }),
          hasBody: (site) => hasBodyElsewhere(reasons[site]),
        });
        if (taint) {
          taint.reporterOff = taintReporterOff(await ctx.checkerNames(), [...pathCheckers.base, ...pathCheckers.extra], taint.checker);
        }
        egraph = {
          nodeCount: g.nodes.length,
          graph: g,
          calls,
          actors: checkerActivity(g),
          taint,
          reportBy,
          // The crosscheck's visitor reads ranges: with Z3 as the solver the states have none, and only the bug path is kept.
          crosscheck: solver === 'range' ? crosscheckModel(g, reportBy) : { pred: bugPathPreds(g), walks: {}, bugs: [] },
          solver,
          trimmed: trim,
          reasons,
          importErrors,
          ctuLoaded,
          ends,
          dropped: droppedReports(g, calls, {
            reports,
            config: egFo.analyzerConfig,
            system: systemHeaderTest({ cwd: eg.cwd, roots: ctx.root ? [ctx.root] : [], flags: compileFlagsFor(r.config, file).flags }),
            resolve,
          }),
          // A trimmed graph only has the paths to reports: it says nothing about the rest.
          coverage: cfgFn && fn && !trim ? blockCoverage(cfgFn.blocks, calls, ends, { budget: statsFor(stats, fn)?.emptyWorkList === false }) : undefined,
          ...(keep ? { dotPath: eg.dotPath } : {}),
        };
      }
      // Everything is in the analysis now, and a dump can be large.
      if (!keep) {
        fs.rmSync(eg.dotPath, { force: true });
      }
    }

    return {
      file,
      fn,
      pending,
      toolchain: tc,
      egraphOptions: egFo,
      runs,
      list,
      slow: !pending ? slow : undefined,
      egraphRun: fn && !pending ? slow : undefined,
      cwd: cg.cwd,
      functions,
      functionIn,
      cfg: cfgFn,
      liveVars: lv[0],
      liveExprs: le[0],
      facts,
      trees,
      dataDeps,
      callGraph: { nodes: callGraph.nodes, edges: callGraph.edges, focus: cgFocus, scope: cgScope, hidden: cgHidden },
      importErrors,
      diagnostics: diags,
      reports,
      stats,
      printStates: parsePrintStateDumps(eg.stdout + '\n' + eg.stderr),
      egraph,
      egraphUnavailable: fn && !egraph && !pending && dump ? egraphDumpProblem(eg.stderr) : undefined,
      ...(fn && !dump ? { egraphOff: true } : {}),
    };
  };

  if (!graphDone && req.onPartial) {
    // Another function: its CFG, liveness and dominators now, the rest when clang is done.
    // Another file: its call graph now.
    const partial = await derive(noGraph, true);
    if (aborted()) {
      dropGraph();
      return undefined;
    }
    if (partial) {
      await req.onPartial(partial, () => !graphDone);
    }
  }
  if (!graphDone) {
    req.onStep?.(fn ? (dump ? 'clang is still exploring paths (exploded graph)' : 'clang is exploring paths (reports)') : 'clang is analyzing every function of the TU (reports)');
  }
  const eg = await graphRun;
  if (aborted()) {
    dropGraph();
    return undefined;
  }
  req.onRun?.(slowName, eg);
  return derive(eg, false);
}
