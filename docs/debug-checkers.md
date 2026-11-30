# Debug checker coverage

The **Debug checkers** tab lists the `debug.*` checkers your clang reports in
`-analyzer-checker-help-developer`, so checkers that exist only in newer or patched
clangs show up too. Those can still be run on the current function; you then see
their output and their reports.

| Checker | How it is shown |
| --- | --- |
| `debug.DumpCallGraph` | Call graph tab |
| `debug.DumpCFG` | CFG tab |
| `debug.DumpDominators`, `debug.DumpPostDominators`, `debug.DumpControlDependencies` | Dominators tab, and in each CFG block's details |
| `debug.DumpLiveVars`, `debug.DumpLiveExprs` | Liveness tab (OUT; IN, use and def derived from the CFG), and inside each CFG block |
| `debug.ViewCFG`, `debug.ViewCallGraph`, `debug.ViewExplodedGraph` | Replaced by the CFG, Call graph and Exploded graph tabs. They are not run, because they open an external viewer, which won't work on a remote host. |
| `debug.DumpCalls` | Trace: each evaluated call, indented by stack depth, with its return value |
| `debug.DumpTraversal` | Trace: branch statements in visiting order, linked to source lines |
| `debug.AnalysisOrder` | Trace: every checker callback in order (runs with `debug.AnalysisOrder:*=true`) |
| `debug.ExprInspection` | On by default. Results are in the Reports tab, and `printState` output is a state tree. *Copy clang_analyzer_\* declarations* gives you the prototypes. |
| `debug.Stats` | On by default (`csaInspector.collectStats`). Shown in the header and the Reports tab, and sink points go to the Problems view. |
| `debug.ConfigDumper` | Options tab: the effective `-analyzer-config`, next to each option. *Compare values* uses it to mark the value clang uses now. |
| `debug.TaintTest` | Run once, or add to the run. Tainted expressions show up as reports. It needs a taint checker in the run. |
| `debug.ReportStmts` | Run once, or add to the run. Gives one report per statement. |
| `debug.ErrnoTest`, `debug.DebugContainerModeling`, `debug.DebugIteratorModeling`, `debug.StdCLibraryFunctionsTester`, `debug.StreamTester`, `debug.DebugLifetimeModeling` | Add to the run. Their test helpers report in the Reports tab. |
| `debug.CheckerDocumentation` (clang 19+) | Never run. Its callbacks are empty, but its `evalCall` claims every call, so it would turn all calls into no-ops. `debug.AnalysisOrder` shows the callbacks instead. |

Coverage was checked against the clang developer docs page
[DebugChecks](https://clang.llvm.org/docs/analyzer/developer-docs/DebugChecks.html)
and clang 18's `-analyzer-checker-help-developer`. The test
`debug checker coverage` fails when a clang knows a `debug.*` checker that
`src/debugCheckers.ts` doesn't describe.

## How a checker is run

Each view is a separate `clang --analyze` run with the file's compile flags,
`-Xclang -analyzer-checker=<debug checker>`, `-Xclang -analyze-function=<name>` and
your analyzer options. Dumps run alone, with `--analyzer-no-default-checks`.
Traces and checkers that report run next to the path-sensitive checkers, so the
engine explores the same paths as in the exploded graph run. The exact command lines and
outputs are in the **Raw** tab and in the *CSA Inspector* output channel. See
[architecture.md](architecture.md#the-clang-command-line) for the full command
line.
