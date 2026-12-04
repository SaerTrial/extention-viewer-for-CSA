// What clang's Z3 crosscheck says about one report, asked of clang itself: the
// function is analyzed without the crosscheck and with it, and the warnings are
// compared. The exploration is the same in every run (the crosscheck only runs
// when reports are built), so the node of the graph on screen stands for the
// same report in each of them.
//
//   range solver only   warning      the report exists before Z3 sees it
//   Z3 crosscheck       warning      sat: Z3 keeps it
//                       no warning   Z3 dropped it. Refuted, or out of budget?
//   Z3, limits lifted   no warning   refuted: the ranges of the path cannot hold together
//                       warning      out of budget: dropped without a proof
//
// "Limits lifted" is the defaults of clang 20 and newer: 15 s per query, no
// rlimit, no time limit per bug. Clang 19 came with tighter ones (300 ms,
// 400'000, 700 ms) and drops every report of a bug when one query runs into
// them. Clang 18 and older have no such options, and keep a report Z3 has no
// answer for (AnalyzerOptions.def, BugReporter.cpp of each release).
import type { ClangRunner, FileOptions, RunResult } from './clangRunner';
import { compileErrors, groupReports, isCtuImportDiagnostic, parseClangDiagnostics, unlocatedErrors, type BugReport, type EGraph } from './parsers';
import { reportWarnings } from './pathEnds';

export type Z3Verdict =
  /** Z3 found values for the path: the report stays. */
  | 'sat'
  /** No warning with Z3, however long it may take: the path is infeasible. */
  | 'unsat'
  /** No warning within the limits, a warning without them. */
  | 'budget'
  /** No warning without Z3 either: a report visitor dropped it before the crosscheck. */
  | 'dropped-before'
  /** This clang was built without Z3. */
  | 'no-z3'
  /** A run failed for another reason. */
  | 'failed';

export interface Z3Run {
  name: 'range' | 'z3' | 'lifted';
  /** The options this run adds to the file's. */
  config: Record<string, string>;
  /** Whether clang printed this report's warning. Unset when the run failed. */
  warning?: boolean;
  /** clang's first error, when the run failed. */
  error?: string;
  /** Taken from the run on screen: clang was not started for it. */
  reused?: boolean;
  command?: string;
}

export interface Z3Check {
  node: string;
  verdict: Z3Verdict;
  runs: Z3Run[];
  /** The warning of the report, as the run without Z3 prints it. */
  warning?: { message: string; checker?: string; file: string; line: number; column: number };
  /** The limits of the "Z3 crosscheck" run, where this clang has them. */
  limits?: { timeout: string; rlimit: string; eqclass: string };
}

export const Z3_TIMEOUT = 'crosscheck-with-z3-timeout-threshold';
export const Z3_RLIMIT = 'crosscheck-with-z3-rlimit-threshold';
export const Z3_EQCLASS = 'crosscheck-with-z3-eqclass-timeout-threshold';
/** clang 20's defaults: a query may take 15 s, and nothing else stops it. */
export const Z3_LIFTED: Record<string, string> = { [Z3_TIMEOUT]: '15000', [Z3_RLIMIT]: '0', [Z3_EQCLASS]: '0' };

export interface Z3CheckInput {
  runner: Pick<ClangRunner, 'runWithPathCheckers'>;
  file: string;
  functionName: string;
  /** The options of the run on screen. */
  fileOptions: FileOptions;
  extraCheckers: string[];
  /** The exploded graph on screen, the node to ask about, and that run's warnings. */
  graph: EGraph;
  node: string;
  reports: BugReport[];
  /** That run's result: a run that failed (a clang without Z3 aborts in the crosscheck) says nothing with its missing warnings. */
  shown?: Pick<RunResult, 'stdout' | 'stderr' | 'code' | 'aborted'>;
  /** One spelling per file (see ReportContext). */
  resolve?: (file: string) => string;
  /** Defaults of the three limits, from `-analyzer-config-help`. Empty for a clang without them (18 and older). */
  defaults?: Record<string, string>;
  onRun?: (name: Z3Run['name'], res: RunResult) => void;
}

const key = (r: BugReport) => `${r.checker ?? ''}|${r.file.split(/[\\/]/).pop()}:${r.line}:${r.column}|${r.message}`;

/**
 * Why a run gave no answer: 'no-z3', or clang's first error. A run that printed
 * warnings is an answer, whatever else went wrong in it (CTU's importer reports
 * what it cannot import as errors, and the analysis goes on).
 */
function runError(res: Pick<RunResult, 'stdout' | 'stderr' | 'code' | 'aborted'>, reports: BugReport[]): string | undefined {
  const text = res.stdout + '\n' + res.stderr;
  if (/not compiled with Z3 support|only available if LLVM was built with -DLLVM_ENABLE_Z3_SOLVER/.test(text)) {
    return 'no-z3';
  }
  if (res.aborted) {
    return 'cancelled';
  }
  if (res.code === 0 || reports.some((r) => r.severity === 'warning')) {
    return undefined;
  }
  return unlocatedErrors(res.stderr)[0]?.message ?? compileErrors(parseClangDiagnostics(res.stderr))[0]?.message ?? `clang exited with ${res.code}`;
}

export async function checkWithZ3(input: Z3CheckInput): Promise<Z3Check> {
  const { runner, file, functionName: fn, graph, node } = input;
  const fo = input.fileOptions;
  // As in the exploded-graph run: a function of a header is only analyzed with this.
  const base: FileOptions = { ...fo, cc1Args: [...new Set([...fo.cc1Args, '-analyzer-opt-analyze-headers'])] };
  const onScreen = fo.analyzerConfig['crosscheck-with-z3'] === 'true' ? 'z3' : 'range';
  const defaults = input.defaults ?? {};
  const hasLimits = [Z3_TIMEOUT, Z3_RLIMIT, Z3_EQCLASS].every((o) => o in defaults);
  const limit = (o: string) => (fo.analyzerConfig[o] ?? '').trim() || defaults[o];

  const start = async (name: Z3Run['name'], config: Record<string, string>): Promise<{ run: Z3Run; reports?: BugReport[] }> => {
    if (name === onScreen) {
      const error = input.shown ? runError(input.shown, input.reports) : undefined;
      return error ? { run: { name, config, error, reused: true } } : { run: { name, config, reused: true }, reports: input.reports };
    }
    const res = await runner.runWithPathCheckers(file, input.extraCheckers, config, fn, base);
    input.onRun?.(name, res);
    const command = `cd ${res.cwd} && ${res.args.join(' ')}`;
    const reports = groupReports(parseClangDiagnostics(res.stderr).filter((d) => !isCtuImportDiagnostic(d)));
    const error = runError(res, reports);
    return error ? { run: { name, config, error, command } } : { run: { name, config, command }, reports };
  };

  const [range, z3] = await Promise.all([start('range', { 'crosscheck-with-z3': 'false' }), start('z3', { 'crosscheck-with-z3': 'true' })]);
  const runs = [range.run, z3.run];
  const out = (verdict: Z3Verdict, warning?: BugReport): Z3Check => ({
    node,
    verdict,
    runs,
    ...(warning ? { warning: { message: warning.message, checker: warning.checker, file: warning.file, line: warning.line, column: warning.column } } : {}),
    ...(hasLimits ? { limits: { timeout: limit(Z3_TIMEOUT), rlimit: limit(Z3_RLIMIT), eqclass: limit(Z3_EQCLASS) } } : {}),
  });
  if (!range.reports) {
    return out('failed');
  }
  // The node's warning, in the run that has no Z3 to drop it.
  const mine = reportWarnings(graph, { reports: range.reports, resolve: input.resolve })[node] ?? [];
  range.run.warning = mine.length > 0;
  if (!mine.length) {
    if (z3.reports) {
      z3.run.warning = false;
    }
    return out(z3.run.error === 'no-z3' ? 'no-z3' : 'dropped-before');
  }
  const wanted = new Set(mine.map(key));
  const has = (reports: BugReport[]) => reports.some((r) => wanted.has(key(r)));
  if (!z3.reports) {
    return out(z3.run.error === 'no-z3' ? 'no-z3' : 'failed', mine[0]);
  }
  z3.run.warning = has(z3.reports);
  if (z3.run.warning) {
    return out('sat', mine[0]);
  }
  // Nothing to lift: a clang without the limits, or a run that already had them lifted (the defaults of clang 20).
  if (!hasLimits || Object.entries(Z3_LIFTED).every(([o, v]) => limit(o) === v)) {
    return out('unsat', mine[0]);
  }
  const lifted = await start('lifted', { 'crosscheck-with-z3': 'true', ...Z3_LIFTED });
  runs.push(lifted.run);
  if (!lifted.reports) {
    return out('failed', mine[0]);
  }
  lifted.run.warning = has(lifted.reports);
  return out(lifted.run.warning ? 'budget' : 'unsat', mine[0]);
}
