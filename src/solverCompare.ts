// One function explored twice, with the range solver and with Z3 as the solver
// (-analyzer-constraints=z3): what each run gave, and where their paths part
// (solverDiff.ts). The Exploded graph tab shows it next to the graph of one of
// the two runs, so a node is named here as that tab names it: a node of the
// dump (a chain of exploded nodes with one state), by its first node id.
import * as fs from 'fs';
import type { ClangRunner, FileOptions, RunResult } from './clangRunner';
import { reportKey } from './compare';
import type { EGraph, ProgramPoint } from './parsers';
import {
  analysisTimeMs,
  compileErrors,
  egraphDumpProblem,
  groupReports,
  isCtuImportDiagnostic,
  parseClangDiagnostics,
  parseExplodedGraphDot,
  parseStats,
  unlocatedErrors,
} from './parsers';
import { solverDiff, solverOf, withSolver, type Constraint, type Solver } from './solverDiff';

/**
 * Z3 gives up on a query after this long (Z3Config, llvm/lib/Support/Z3Solver.cpp),
 * and the engine takes a side it has no answer for as infeasible.
 */
export const Z3_QUERY_TIMEOUT_MS = 15_000;

export interface SolverRun {
  /** Nodes of the dump, as the Exploded graph tab counts and draws them. */
  nodes: number;
  /** The exploded nodes in them: a node of the dump is a chain of exploded nodes with one state, and each solver's states change in other places. */
  exploded: number;
  /** Those only this solver explores. */
  own: number;
  reports: { key: string; label: string }[];
  /** Reports the other solver's run does not give. */
  ownReports: string[];
  /** Path exploration time (-analyzer-display-progress). */
  ms?: number;
  /** Limits debug.Stats says the run hit. */
  limits: string[];
  /** The first error clang printed. */
  error?: string;
}

/** A place where one solver goes on and the other does not. */
export interface SolverPart {
  /** The solver that goes on. */
  by: Solver;
  /** The first node only `by` explores: its name (`#52`), and its id when `by`'s graph is the one on screen. */
  head: string;
  headId?: string;
  /** In the other solver's graph, the node its paths part at: its name, and its id when that graph is the one on screen. */
  at?: string;
  atId?: string;
  point: ProgramPoint;
  /** Nodes only `by` explores from here on, and reports among them. */
  nodes?: number;
  reports?: number;
  /** See SolverCut. */
  adds?: Constraint[];
  has?: Constraint[];
  asked?: Constraint;
  decided?: boolean;
  unsure?: boolean;
}

export interface SolverComparison {
  functionName: string;
  /** The solver of the graph on screen. The other one was run for the comparison. */
  shown: Solver;
  runs: Record<Solver, SolverRun>;
  /** Nodes of the graph on screen that only its solver explores. */
  own: string[];
  parts: SolverPart[];
  /** Places where states could not be told apart: more may differ there than `parts` says. */
  ambiguous: number;
  /** Z3's run was long enough for a query to have run out of time: a side it does not take may be one it had no answer for. */
  slow: boolean;
}

export interface SolverRunInput {
  graph: EGraph;
  /** What clang printed: warnings, debug.Stats, the time. */
  stderr: string;
}

function summarize(run: SolverRunInput, fn: string): Omit<SolverRun, 'exploded' | 'own' | 'ownReports'> {
  const diags = parseClangDiagnostics(run.stderr).filter((d) => !isCtuImportDiagnostic(d));
  const stats = parseStats(diags);
  const st = stats.find((s) => s.function === fn || s.function === fn.replace(/\(.*$/, '')) ?? (stats.length === 1 ? stats[0] : undefined);
  const error = [...compileErrors(diags).map((d) => d.message), ...unlocatedErrors(run.stderr).map((e) => e.message)][0];
  return {
    nodes: run.graph.nodes.length,
    reports: groupReports(diags)
      .filter((r) => r.checker !== 'debug.Stats')
      .map(reportKey),
    ms: analysisTimeMs(run.stderr, fn),
    limits: st ? [...(st.emptyWorkList ? [] : ['max-nodes']), ...(st.exhausted ? ['max-loop'] : [])] : [],
    ...(error ? { error } : {}),
  };
}

/** How the Exploded graph tab names a node of the dump: by its first node id. */
function names(g: EGraph): Map<string, string> {
  return new Map(g.nodes.map((n) => [n.id, `#${n.points.find((p) => typeof p.node_id === 'number')?.node_id ?? '?'}`]));
}

/**
 * Compare the two runs of `functionName`: same file, checkers and options, both
 * exploded graphs untrimmed. `shown` is the run whose graph is on screen.
 */
export function compareSolverRuns(functionName: string, shown: Solver, range: SolverRunInput, z3: SolverRunInput): SolverComparison {
  const diff = solverDiff(range.graph, z3.graph);
  const name = { range: names(range.graph), z3: names(z3.graph) };
  const other = (s: Solver): Solver => (s === 'range' ? 'z3' : 'range');
  const summary = { range: summarize(range, functionName), z3: summarize(z3, functionName) };
  const run = (s: Solver): SolverRun => {
    const theirs = new Set(summary[other(s)].reports.map((r) => r.key));
    return {
      ...summary[s],
      exploded: diff.nodes[s],
      own: diff.onlyBoxes[s].length,
      ownReports: summary[s].reports.filter((r) => !theirs.has(r.key)).map((r) => r.label),
    };
  };
  const parts = diff.cuts.map((c): SolverPart => {
    const { by, box, atBox, head: _head, parent: _parent, at: _at, nodes: _nodes, boxes, ...rest } = c;
    return {
      by,
      head: name[by].get(box) ?? '#?',
      ...(by === shown ? { headId: box } : {}),
      ...(atBox !== undefined ? { at: name[other(by)].get(atBox) ?? '#?' } : {}),
      ...(atBox !== undefined && by !== shown ? { atId: atBox } : {}),
      ...(boxes !== undefined ? { nodes: boxes } : {}),
      ...rest,
    };
  });
  // The shown solver's own first: those are the nodes on screen.
  parts.sort((a, b) => Number(b.by === shown) - Number(a.by === shown));
  return {
    functionName,
    shown,
    runs: { range: run('range'), z3: run('z3') },
    own: diff.onlyBoxes[shown],
    parts,
    ambiguous: diff.ambiguous,
    slow: (summary.z3.ms ?? 0) >= Z3_QUERY_TIMEOUT_MS,
  };
}

export interface CompareSolversInput {
  runner: Pick<ClangRunner, 'runExplodedGraph'>;
  file: string;
  functionName: string;
  /** The options and the extra checkers of the run on screen. */
  fileOptions: FileOptions;
  extraCheckers: string[];
  /** The run on screen: its dump, untrimmed and still on disk, what clang printed, and its solver (when not given: as `fileOptions.cc1Args` say). */
  shown: { dotPath: string; stderr: string; solver?: Solver };
  /** What -analyzer-constraints takes for Z3 with this clang: "z3", or "unsupported-z3" from clang 23. */
  z3Flag: string;
  /** Larger dumps are not compared. */
  maxBytes: number;
  /** The runner's time limit, to tell a run it stopped. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onRun?: (solver: Solver, res: RunResult) => void;
}

const SHOW_TIME = '-analyzer-display-progress';

/** What a clang without Z3 says to -analyzer-constraints=z3, and to the crosscheck. */
export const NO_Z3 = /only available if LLVM was built with -DLLVM_ENABLE_Z3_SOLVER|not compiled with Z3 support/;
export const NO_Z3_TEXT = 'This clang was built without Z3 (LLVM_ENABLE_Z3_SOLVER), so it has no Z3 solver.';

/**
 * Explore the function on screen once more with the other solver, and compare
 * the two runs. The exploded graph is dumped when the exploration is over, so a
 * dump that exists is a whole one. Throws with the reason when there is nothing
 * to compare.
 */
export async function compareSolvers(input: CompareSolversInput): Promise<SolverComparison> {
  const { runner, file, functionName: fn, fileOptions: fo } = input;
  const shown = input.shown.solver ?? solverOf(fo.cc1Args);
  const other: Solver = shown === 'z3' ? 'range' : 'z3';
  const size = (p: string) => (fs.existsSync(p) ? fs.statSync(p).size : -1);
  const tooLarge = (bytes: number) => new Error(`an exploded graph of ${Math.round(bytes / (1 << 20))} MB is too large to compare: lower max-nodes for this file`);
  if (size(input.shown.dotPath) < 0) {
    throw new Error('the exploded graph on screen is not on disk any more: re-run, then compare again');
  }
  if (size(input.shown.dotPath) > input.maxBytes) {
    throw tooLarge(size(input.shown.dotPath));
  }
  // The file's flags come last in the command, so this is the solver whatever the other flags name. The time: for the table.
  const flags = withSolver(fo.cc1Args, other === 'z3' ? input.z3Flag : 'range');
  const cc1Args = flags.includes(SHOW_TIME) ? flags : [...flags, SHOW_TIME];
  const started = Date.now();
  const res = await runner.runExplodedGraph(file, fn, false, { ...fo, cc1Args }, input.extraCheckers, input.signal);
  input.onRun?.(other, res);
  try {
    if (res.aborted) {
      throw new Error('cancelled');
    }
    const bytes = size(res.dotPath);
    if (bytes < 0) {
      if (NO_Z3.test(res.stdout + res.stderr)) {
        throw new Error(NO_Z3_TEXT);
      }
      const error = unlocatedErrors(res.stderr)[0]?.message ?? compileErrors(parseClangDiagnostics(res.stderr))[0]?.message ?? egraphDumpProblem(res.stderr);
      if (!error && input.timeoutMs && Date.now() - started >= input.timeoutMs) {
        throw new Error(
          `clang did not finish with the ${other === 'z3' ? 'Z3' : 'range'} solver within ${Math.round(input.timeoutMs / 1000)} s (csaInspector.timeoutSeconds)`,
        );
      }
      throw new Error(error ?? `clang wrote no exploded graph (exit ${res.code})`);
    }
    if (bytes > input.maxBytes) {
      throw tooLarge(bytes);
    }
    const mine: SolverRunInput = { graph: parseExplodedGraphDot(fs.readFileSync(input.shown.dotPath, 'utf8')), stderr: input.shown.stderr };
    const theirs: SolverRunInput = { graph: parseExplodedGraphDot(fs.readFileSync(res.dotPath, 'utf8')), stderr: res.stderr };
    return shown === 'range' ? compareSolverRuns(fn, shown, mine, theirs) : compareSolverRuns(fn, shown, theirs, mine);
  } finally {
    fs.rmSync(res.dotPath, { force: true });
  }
}
