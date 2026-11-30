// How each of the analyzer's debug.* checkers is surfaced in CSA Inspector.
// The list of checkers itself comes from the user's clang
// (`-analyzer-checker-help-developer`), so checkers that only exist in newer or
// patched clangs still show up and can be run with the generic runner.

export type Coverage =
  /** Rendered in one of the built-in views on every inspect. */
  | 'view'
  /** On-demand engine trace, rendered in the Debug checkers tab. */
  | 'trace'
  /** Adds clang_analyzer_* helpers or reports; enable it in the path-sensitive run. */
  | 'path'
  /** Shown in the Options tab. */
  | 'options'
  /** Opens an external viewer in clang; replaced by a built-in view. */
  | 'replaced'
  /** No output of its own, and running it would change the analysis; never run. */
  | 'none';

export interface DebugCheckerCoverage {
  coverage: Coverage;
  /** Tab that shows it ("cfg", "callgraph", ...). */
  tab?: string;
  summary: string;
  /** Extra -analyzer-config needed to get useful output. */
  config?: Record<string, string>;
  /** Default on in the exploded-graph run. */
  defaultOn?: boolean;
}

export const DEBUG_CHECKERS: Record<string, DebugCheckerCoverage> = {
  'debug.DumpCFG': { coverage: 'view', tab: 'cfg', summary: 'CFG tab: blocks, elements, terminators, edges.' },
  'debug.ViewCFG': { coverage: 'replaced', tab: 'cfg', summary: 'Replaced by the CFG tab (no external Graphviz viewer needed).' },
  'debug.DumpCallGraph': { coverage: 'view', tab: 'callgraph', summary: 'Call graph tab, with drill-down into each function.' },
  'debug.ViewCallGraph': { coverage: 'replaced', tab: 'callgraph', summary: 'Replaced by the Call graph tab.' },
  'debug.ViewExplodedGraph': {
    coverage: 'replaced',
    tab: 'egraph',
    summary: 'Replaced by the Exploded graph tab (same data, from -analyzer-dump-egraph).',
  },
  'debug.DumpDominators': { coverage: 'view', tab: 'dominators', summary: 'Dominators tab, and "immediate dominator" for each CFG block.' },
  'debug.DumpPostDominators': { coverage: 'view', tab: 'dominators', summary: 'Dominators tab (post-dominators).' },
  'debug.DumpControlDependencies': { coverage: 'view', tab: 'dominators', summary: 'Dominators tab (control dependencies).' },
  'debug.DumpLiveVars': { coverage: 'view', tab: 'liveness', summary: 'Liveness tab, and live variables inside each CFG block.' },
  'debug.DumpLiveExprs': { coverage: 'view', tab: 'liveness', summary: 'Liveness tab, and live expressions inside each CFG block.' },
  'debug.DumpCalls': {
    coverage: 'trace',
    summary: 'Every call the engine evaluates, indented by stack depth, with the value it returned.',
  },
  'debug.DumpTraversal': {
    coverage: 'trace',
    summary: 'Branch statements in the order the engine visits them (shows DFS/BFS order). Lines link to source.',
  },
  'debug.AnalysisOrder': {
    coverage: 'trace',
    summary: 'Every checker callback in the order the engine fires it (PreStmt, PostCall, Bind, DeadSymbols, ...).',
    config: { 'debug.AnalysisOrder:*': 'true' },
  },
  'debug.ExprInspection': {
    coverage: 'path',
    tab: 'reports',
    defaultOn: true,
    summary:
      'clang_analyzer_eval / dump / explain / warnIfReached / numTimesReached / isTainted / printState / ... results in the Reports tab, each with the path that led to it. printState output becomes a state tree.',
  },
  'debug.Stats': {
    coverage: 'path',
    defaultOn: true,
    summary: 'Blocks reached and unreachable, whether the node budget ran out, and where the analyzer gave up (sink points). Shown in the header.',
  },
  'debug.TaintTest': {
    coverage: 'path',
    tab: 'reports',
    summary: 'Marks every tainted expression. Needs a taint checker in the run (e.g. alpha.security.taint.TaintPropagation or optin.taint.GenericTaint).',
  },
  'debug.ReportStmts': { coverage: 'path', tab: 'reports', summary: 'A report at every statement, for testing bug report output.' },
  'debug.ConfigDumper': {
    coverage: 'options',
    tab: 'options',
    summary: 'Options tab: the effective -analyzer-config, including checker options, as clang sees it for this file.',
  },
  'debug.ErrnoTest': { coverage: 'path', tab: 'reports', summary: 'ErrnoTesterChecker_setErrno / getErrno / setErrnoIfError / ... helpers for errno modeling; results in the Reports tab.' },
  'debug.DebugContainerModeling': {
    coverage: 'path',
    tab: 'reports',
    summary: 'clang_analyzer_container_begin / clang_analyzer_container_end helpers for C++ container modeling; results in the Reports tab.',
  },
  'debug.DebugIteratorModeling': {
    coverage: 'path',
    tab: 'reports',
    summary: 'clang_analyzer_iterator_position / _container / _validity helpers for C++ iterator modeling; results in the Reports tab.',
  },
  'debug.StdCLibraryFunctionsTester': {
    coverage: 'path',
    tab: 'reports',
    summary: 'Test hooks for StdLibraryFunctionsChecker summaries; results in the Reports tab.',
  },
  'debug.StreamTester': { coverage: 'path', tab: 'reports', summary: 'StreamTesterChecker_make_feof_stream / _make_ferror_stream helpers for StreamChecker; results in the Reports tab.' },
  'debug.DebugLifetimeModeling': {
    coverage: 'path',
    tab: 'reports',
    summary: 'clang_analyzer_dumpLifetimeOriginsOf(x) helper for lifetime annotation modeling (newer clangs); results in the Reports tab.',
  },
  'debug.CheckerDocumentation': {
    coverage: 'none',
    summary:
      'Documents the checker interface (clang 19+). Its callbacks are empty, but its evalCall claims every call, so running it would turn all calls into no-ops. CSA Inspector never runs it; debug.AnalysisOrder shows the callbacks in order.',
  },
};

/** False for checkers that must never be part of a run (external viewers, debug.CheckerDocumentation). */
export function isRunnableChecker(name: string): boolean {
  const c = DEBUG_CHECKERS[name];
  return !c || (c.coverage !== 'replaced' && c.coverage !== 'none');
}

export function coverageFor(name: string): DebugCheckerCoverage {
  return (
    DEBUG_CHECKERS[name] ?? {
      coverage: 'path',
      tab: 'reports',
      summary: 'Not specially handled: run it on this function and see its output and reports.',
    }
  );
}

/** Debug checkers added to every exploded-graph run unless turned off. */
export function defaultPathDebugCheckers(collectStats: boolean): string[] {
  return collectStats ? ['debug.Stats'] : [];
}

/** Declarations to paste into a file under test for debug.ExprInspection (C and C++). */
export const EXPR_INSPECTION_SNIPPET = `#ifdef __cplusplus
extern "C" {
#endif
void clang_analyzer_eval(int);             // TRUE / FALSE / UNKNOWN for a condition
void clang_analyzer_warnIfReached(void);   // REACHABLE
void clang_analyzer_numTimesReached(void); // how many times this point was reached
void clang_analyzer_printState(void);      // dumps the whole program state
void clang_analyzer_explain(int);          // explains the symbol behind a value
void clang_analyzer_isTainted(int);        // needs a taint checker in the run
void clang_analyzer_warnOnDeadSymbol(int); // SYMBOL DEAD when it is garbage-collected
#ifdef __cplusplus
}
template <typename T> void clang_analyzer_dump(T); // prints the SVal
#else
void clang_analyzer_dump(int);             // prints the SVal
#endif
// dump, explain and isTainted also accept suffixed names for other argument
// types, e.g. void clang_analyzer_dump_ptr(void *);
`;
