# Architecture

CSA Inspector has two halves that talk through VS Code's webview message API:

* the **extension host** side (`src/`, TypeScript compiled to `out/`). It runs clang,
  parses what the `debug.*` checkers print, derives extra facts, writes Graphviz
  dot source and keeps per-project files;
* the **webview** (`media/`). It renders the tabs, lays out the dot source with
  Graphviz compiled to WebAssembly, and sends user actions back.

```
 local machine (VS Code UI)                  workspace machine (SSH host, or local)
 ┌───────────────────────────────┐           ┌────────────────────────────────────────────────┐
 │ webview  media/main.js        │  model ◀─ │ extension.ts   commands, inspect(), messages   │
 │   tabs, side panels           │           │   clangRunner.ts ──▶ clang --analyze …         │
 │   Graphviz wasm layout,       │ ─▶ action │   parsers.ts  liveness.ts  runDiff.ts          │
 │   pan / zoom                  │           │   dot.ts      (dot source only, no layout)     │
 └───────────────────────────────┘           │   options.ts  .vscode/csa-inspector.json       │
                                             │   notes.ts    .vscode/csa-inspector-notes.json │
                                             │   analysis.ts  analyze(): runs → facts         │
                                             │   tuReports.ts  whole-TU reports, presets      │
                                             │   reportsView.ts  the CSA Reports view         │
                                             │   projectIndex.ts  the project call graph      │
                                             │   ctu.ts ──▶ clang -emit-ast, extdef-mapping   │
                                             │   compileDb.ts  transform.ts  flagRules.ts     │
                                             │   toolchain.ts  debugCheckers.ts  panel.ts     │
                                             └────────────────────────────────────────────────┘
```

`package.json` declares `"extensionKind": ["workspace"]`. Under Remote-SSH the
extension host half runs on the SSH host, next to the sources, the build tree and
clang. Only the model (JSON) crosses the connection, and layout happens in the
webview on the local machine, so the host needs nothing but clang (and
`clang-extdef-mapping` for CTU). Nothing in `src/` may depend on a local-only
binary.

## Modules

| File | Responsibility |
| --- | --- |
| `src/extension.ts` | Activation, commands, `inspect()` (an analysis turned into the panel's model by `panelModel()`), webview message handling, Problems view, caches; *Analyze Project* (`analyzeProjectCmd()`) and the commands of the CSA Reports view |
| `src/analysis.ts` | `analyze()`: the clang runs of one inspection and every fact derived from them, without the panel and without `vscode`. `inspect()` shows its result; anything else that needs the same facts (the agent's tools) calls it too |
| `src/tuReports.ts` | Reports of a whole TU: `parsePlist()` and `plistReports()` read the plist the TU run writes (each report's function and the [function its analysis starts in](#reports-of-a-whole-tu)), `tuReports()` joins them to the text warnings; `checkerPresets()`, the Checkers tab's one-click sets; the reports file (`loadReports()`, `saveReports()`, `runKey()`, `upToDate()`) `eachParallel()` for a project run, and its notification line, `projectProgressText()`: the TU it waits for, how long it has run, the limit and its slow settings (`runFailure.ts` `slowSettings()`) |
| `src/runFailure.ts` | Why a clang run gave no result: `runFailure()` goes by how clang ended (`RunResult.signal`, `timedOut`) and what it printed, see [A run that ends early](#a-run-that-ends-early) |
| `src/reportsView.ts` | The CSA Reports view in the Explorer: a `TreeDataProvider` over `.vscode/csa-inspector-reports.json`, by file or by checker, filtered by checker |
| `src/projectIndex.ts` | The project call graph: clang's call graph of every TU in `compile_commands.json`, joined, with a part per TU cached on disk; `resolveCall()` says which definition a call refers to, see [The project call graph](#the-project-call-graph) |
| `src/clangRunner.ts` | Finds the compile command for a file, adapts it to the configured clang (`adaptCompileFlags()`), builds every clang command line (leaving out checkers this clang doesn't have: `knownCheckers()`, `RunResult.leftOut`), runs clang within the run's time limit, collects stdout/stderr and how clang ended |
| `src/compileDb.ts` | A `compile_commands.json` made elsewhere: checking it, summarizing it, moving its paths to the workspace folder |
| `src/flagRules.ts` | Loads the rules in `tools/compile-db/rules/` (a file per toolchain, and `common.json`) and project rule files, and applies those for a command's compiler to its flags |
| `src/transform.ts` | The compile command transformer: response files, entries to leave out, rules and probing, a cross gcc's target, sysroot and include directories, `--check` |
| `src/cli/compilerCmdTransformer.ts` | Its command line, run by `tools/compile-db/compiler_cmd_transformer.sh` |
| `src/agent/provider.ts` | The agent's model API: one OpenAI-compatible chat completion with tools, over node's `http`/`https` (VS Code's proxy settings apply); errors with the provider's words and what to check |
| `src/agent/tools.ts` | The agent's nine tools (`call_graph`, `find_definition`, `run_checkers`, `cross_procedure_cfg`, `taint_graph`, `add_taint_rule`, `project_index`, `reports`, `analyze_tu`): each gives the model a text and the user a step, from `analyze()`, the project call graph and the saved whole-TU runs; `AgentToolContext` is what they need |
| `src/agent/loop.ts` | `runAgent()`: the model asks for tools, they run, the model answers; steps numbered and cited, a step limit, stopping, follow-ups; `scopeText()` tells the model what the user looks at (a function, a whole TU, the project) and what the saved whole-TU runs have of it |
| `src/agent/workspace.ts` | `workspaceContext()`: an `AgentToolContext` over one workspace (the runner, file options, the project call graph built on first use, the CTU index, the taint rules a file's runs read and the writing of them, the saved whole-TU runs and a new one); `egraphTooBig()` keeps a function's run from dumping an exploded graph it could not read |
| `src/agent/sessions.ts`, `src/agent/transcript.ts` | Sessions in `.vscode/csa-agent/sessions/`, without the key; a run as text |
| `src/agent/evidence.ts` | What Agent mode draws for a step: a CFG's blocks as source (`compactCfg`), the cross-procedure CFG, the taint graph and the call graph as dot |
| `src/agentCommands.ts` | The agent in VS Code: the key in `SecretStorage` per origin, the state of Agent mode (`agentViewState`), a question with its steps sent to the page as they end (and to an output channel), the default scope (the function at the cursor, or the function or whole TU the Inspector opened, whichever was last; the project after *Analyze Project*) |
| `src/cli/agent.ts` | The agent's command line, run by `tools/agent/csa-agent.sh` |
| `src/options.ts` | Reads and writes `.vscode/csa-inspector.json`, merges project defaults with per-file options, parses `-analyzer-config-help` and `-analyzer-checker-option-help*` (types, defaults, listed values); option setups: `makeSetup()` for export, `parseSetup()` and `fitSetup()` for import; `FLAG_OPTIONS`, the `-cc1` flags listed as options (`-analyzer-max-loop`, `-analyzer-inline-max-stack-depth`): under the flag's name in `analyzerConfig` while in memory (`liftFlagOptions()` on load), in `cc1Args` on disk and in a setup file (`lowerFlagOptions()` on save), passed as the flag and its value (`analyzerConfigFlags()`); where a file's checkers come from (`checkersOf()`: its own list, the project defaults, the setting) and the checker lists of a project run (`projectCheckerPlan()`, `checkerPlanText()`) |
| `src/parsers.ts` | Parsers for the text each `debug.*` checker prints, clang diagnostics, the exploded graph dot file, `debug.Stats`, `debug.ConfigDumper`, traces, checker help |
| `src/liveness.ts` | Derives IN, use and def per block and per statement from the CFG dump, and checks them against clang's OUT; per statement also what it writes and reads for data dependencies (whole variable, element, field, pointee, call, capture) |
| `src/dataDeps.ts` | Data dependencies of a function: reaching definitions over the CFG, an edge from each definition to the statements that read it, and the statements that make an alias |
| `src/runDiff.ts` | Summarizes a run and diffs it against the previous run of the same function (the change bar) |
| `src/compare.ts` | *Compare values*: runs one function once per value of an option and lines the results up |
| `src/scopeCompare.ts` | *Compare values* on a whole TU or on the project: plans the runs, runs every value on every TU (baselines from the saved reports when up to date), diffs reports as multisets, keeps the last comparisons in `.vscode/csa-inspector-compare.json` |
| `src/notes.ts` | Notes on nodes: reads and writes `.vscode/csa-inspector-notes.json`, fingerprints CFG blocks and exploded graph nodes, places each note on the views on screen |
| `src/egraphCalls.ts` | Calls in an exploded graph: the stack frame of every node, the call that entered each frame, which calls were not inlined, which bodies CTU imported |
| `src/callGaps.ts` | Why a call was not inlined, and the option that changes it: names the callee from the call graph, looks it up in the CTU index, compares the two compile commands, reads CTU's import errors |
| `src/pathEnds.ts` | Where the analysis stopped short: why a path ends at a sink, which CFG blocks no path entered and what kept it out, and report nodes clang printed no warning for |
| `src/taint.ts` | The taint checker's steps, read out of an exploded graph: where its list of tainted symbols grows or shrinks (source, propagation, filter), reports on tainted data (sink), and calls that were not inlined after which a tainted value is gone |
| `src/taintConfig.ts` | The taint checker's rules (`TaintPropagation:Config`): reads and writes its YAML (`Propagations`, `Filters`, `Sinks`; a propagation without `SrcArgs` is shown as a source), checks a rule before clang does, and names the option in this clang. The Checkers tab edits them; the file is `.vscode/csa-taint-rules.yaml` unless the file's options name another |
| `src/z3walk.ts` | The replay of clang's Z3 crosscheck on the exploded graph: the bug path of a report node, and the ranges the visitor keeps on its way back to the root |
| `src/z3verdict.ts` | The verdict of the crosscheck for one report, from clang: the function analyzed without and with `crosscheck-with-z3`, and the warnings compared |
| `src/solverDiff.ts` | Z3 as the solver: lines up the exploded graphs of one function explored with the range solver and with `-analyzer-constraints=z3`, and finds where one solver goes on and the other does not, with the constraints of both there |
| `src/solverCompare.ts` | Runs the function with the other solver, and puts the two runs side by side for the Exploded graph tab: nodes, reports, time, and each place named as the tab names nodes |
| `src/dot.ts` | Turns parsed dumps into Graphviz dot source with stable element ids (`cfg-B3`, `eg-<id>`, `egf-<frame>`, `cg-<name>`); `callGraphScope()` picks the call graph's functions that belong to the code under analysis |
| `src/debugCheckers.ts` | How each `debug.*` checker is surfaced, and which must never run |
| `src/ctu.ts` | Builds a CTU index (ASTs plus `externalDefMap.txt`) from `compile_commands.json`, and reads one back (function name → source file); stamps it with the clang that built it (`built-with.json`) and tells whether another clang can load its ASTs (`ctuStaleness()`) |
| `src/staleHints.ts` | What to say after a clang change: one alert with *Rebuild CTU index* in place of the errors an index of another clang causes (`ctuRunAlerts()`), the checkers a run left out because this clang doesn't have them (`leftOutAlert()`, from `RunResult.leftOut`), and what it has instead |
| `src/toolchain.ts` | Checks what a clang can do (start, analyze, dump the exploded graph, find headers, CTU tools, Z3 and the name its solver has) |
| `src/findClang.ts` | Picks the clang when none is named: `$CSA_CLANG`, else the candidates on PATH, in the usual install places and in LLVM folders unpacked by hand (home directory, `/opt`, `/usr/local`), each checked with `toolchain.ts`, the most capable one wins; pairs it with its `clang-extdef-mapping`. Shared by the extension and the transformer |
| `src/install.ts` | Notices an update under an open window: the files of the running version replaced in place, or a newer version installed next to it |
| `src/panel.ts` | The single webview panel, its HTML and CSP, the message queue, and the `InspectorModel` type that the webview renders |
| `src/panelPlace.ts` | The editor group a new panel opens in: with the code the first time, then the group the panel was in last (kept in `globalState`) |
| `media/main.js` | The whole webview UI: state, tabs, graph interaction, Options editor |
| `media/deps.js` | The data dependency graph in the webview: edge labels, the backward slice, the dot of the whole graph or of one slice (node ids `dd-<block>.<element>`). A plain script the tests load too |
| `media/markdown.js` | The Markdown of the agent's answers, as blocks and inline pieces that `main.js` draws with its own elements (no HTML from an answer): paragraphs, headings, nested lists, tables with their alignment, fenced code, quotes, rules, links to web pages, and the `[step N]` citations. Reads model and C habits as meant (a table right under a line of text, `a*b*c` is no italics). A plain script the tests load too |
| `media/main.css` | Webview styles, using VS Code theme variables |
| `media/graphviz.js` | `@hpcc-js/wasm-graphviz`, copied from `node_modules` by `npm run compile` |

## One inspection

`inspect(uri, fn)` in `extension.ts` is the core path. It runs for *Inspect
Function at Cursor*, a drill-down from the call graph, a save, and ↻ Re-run.
Steps 1 to 4 are `analyze()` in `src/analysis.ts`, which has no `vscode` import:
it takes the runner, the file's options and an `AbortSignal`, and gives back an
`Analysis` (the runs, the parsed dumps, the derived facts). Steps 5 and 6 are the
panel's: `inspect()` keeps the one inspection in flight and the graph on screen,
and `panelModel()` turns an `Analysis` into the `InspectorModel`.

1. **Compile command.** `compileFlagsFor()` looks for `compile_commands.json`
   (`csaInspector.compileCommandsPath`, else the workspace root, `build/`, `out/`,
   `cmake-build-debug/`) and takes the entry whose `directory` + `file` resolves to
   the file. `filterCompileFlags()` drops the compiler (and a launcher such as
   `ccache`), the inputs, `-c`, `-o`, dependency-file and linker flags and keeps
   everything that affects parsing. `adaptCompileFlags()` then fits the command
   to the configured clang, see [below](#commands-from-gcc-and-cross-compilers).
2. **Options.** `effectiveOptions()` overlays the file's entry in
   `.vscode/csa-inspector.json` on the project defaults.
3. **Clang runs, in parallel.** Each is its own `clang --analyze` process:

   | Run | Analyzer flags (all through `-Xclang`) |
   | --- | --- |
   | CFG, live variables, live expressions, dominators, post-dominators, control dependencies | `-analyzer-checker=debug.DumpX -analyze-function=<fn>`, driver flag `--analyzer-no-default-checks` |
   | Call graph | `-analyzer-checker=debug.DumpCallGraph` (whole TU) |
   | Function list | `-analyzer-display-progress`, driver flag `--analyzer-no-default-checks`: with no checker on, clang names every function it would analyze and explores nothing. The list is the syntax-mode entries, the functions the dumps have a CFG for (not a lambda's call operator) |
   | Path-sensitive run of the function | `-analyzer-checker=<path checkers>,debug.Stats -fdiagnostics-print-source-range-info -analyzer-opt-analyze-headers -analyze-function=<fn>`, and with the exploded graph on (`csaInspector.generateExplodedGraph`, or *Generate for this function*) `-analyzer-dump-egraph=<tmp>.dot [-trim-egraph]` (with `-analyze-function`, analyze-headers only lets the one function be in a header; the ranges say what each report highlights, for the [taint sinks](#taint-steps)) |
   | Whole TU (TU view) | `-analyzer-checker=<path checkers>,debug.Stats -analyzer-display-progress -fdiagnostics-print-source-range-info -analyzer-output=plist-multi-file -o <tmp>.plist`: every function with the file's checkers, for the TU's [reports](#reports-of-a-whole-tu); with CTU on its errors also say what CTU could not import |

   The toolchain check runs alongside and is cached per clang path and mtime.
   Without a function (the TU view) the call graph, the function list and the
   whole-TU run. All but the path-sensitive run and the whole-TU run take
   milliseconds. The exploded graph is off by default: the function's run then
   explores and reports, but writes no dump (`AnalysisRequest.egraph` false,
   `Analysis.egraphOff`), which on a large function is the difference between
   seconds and a dump of gigabytes cut short by `max-nodes`. The agent's tools
   always ask for the graph.

   One inspection runs at a time (`Inspection` in `extension.ts`). Every clang
   process gets its `AbortSignal`: `cancel` from the panel, *Cancel* in the
   notification, closing the panel, closing the window or the next `inspect()`
   aborts it, which kills clang (`RunResult.aborted`), and `analyze()` gives
   nothing back. A run that was replaced posts nothing (`stale()`). `analyze()`
   called with a signal of its own runs beside the panel's inspection and is
   not stopped by it.
   `reportStep()` posts each step as `loading`; after `SLOW_RUN_MS` the same
   steps also go to a cancellable `withProgress` notification.
4. **Parse and derive.** `parsers.ts` turns each output into data,
   `deriveLiveness()` adds IN/use/def, `checkerActivity()` builds per-checker
   timelines from the exploded graph's tags and `checker_messages`, and
   `summarizeRun()` / `diffRuns()` compare with the previous run. A run that
   stopped before its end (`stoppedEarly()`: time limit, crash, kill) has no
   result to compare, so the change bar says so (`RunChanges.stopped`) instead
   of *same result: 0 reports*; the next run that finishes says it finishes now.
5. **Model.** `dot.ts` writes dot source, the workspace's notes are placed on
   the new views (`resolveNotes()`), everything goes into one `InspectorModel`
   (`panel.ts`), and `InspectorPanel.setModel()` posts it.
   The path-sensitive run (of a file: the whole-TU run) is the slow one, so
   for a function or file that is not on screen yet `analyze()` calls
   `onPartial` once the other runs are in, with an `Analysis` without the
   exploded graph, reports and statistics (`pending`), and the panel gets a
   model of it (`pending: { since }`). The complete one follows when the run
   ends (`completes: true`: the webview keeps its tab, selection and zoom).
   Diagnostics and the comparison with the last run wait for the complete model.
6. **Render.** The webview keeps the model, renders the active tab, and lays out
   graphs lazily (only when their tab is shown). `dot.ts` sets
   `fontname="Courier"`: the wasm Graphviz has no fonts and sizes boxes from
   built-in metrics, which it only has for a few families (Courier is a fixed
   0.6 em), and `main.css` draws the text in a monospace font of that width.
   Graphviz leaves most shapes of a node unfilled (the statement rows of a CFG
   block), and an unfilled SVG shape takes a click only on its outline:
   `main.css` sets `pointer-events: all` on node shapes, so the whole node
   selects.

Every command line and its output is kept in the model's `raw` list (Raw tab) and
printed to the *CSA Inspector* output channel.

### Reports of a whole TU

clang's text output names a report's file, line and checker, not its function,
and with `-analyzer-output=text` it prints each report's notes in order, but
only after the whole TU, so the `ANALYZE` lines of `-analyzer-display-progress`
don't tell either. The TU run therefore asks for `plist-multi-file` (the last
`-analyzer-output` wins over the `text` that `run()` adds). The plist consumer
also prints each warning as text, without its notes, and writes the plist that
`analyzeTu()` reads and deletes. For each diagnostic `plistReports()` takes:

* `issue_context`: the function the bug is in (the declaration of the error
  node's location context: for a bug inside an inlined callee, the callee; in
  C++ the unqualified name, `ratio` for `geo::Rect::ratio()`);
* the function the analysis started in (`entry`): with every event at depth 0
  the same function; otherwise the caller named by the first depth-1 event
  `Entered call from 'f'`. That is the function to open: a function clang
  inlined is not analyzed again on its own (`-analyzer-inlining-mode`), so
  `-analyze-function=<callee>` would not find the path;
* the events of `path`, as notes, and `description`, `check_name`, `category`.

`tuReports()` joins the ranges of the text warnings (`-fdiagnostics-print-source-range-info`)
to them by line, column and checker, and falls back to the text warnings
without functions when there is no plist. *Inspect* sends `drill` with the
entry; `matchAnalyzerName()` finds it among the TU's functions (overloads: a
pick) and `focusReport` selects the same report in the function's Reports tab.

The TU view saves its result under the file in
`.vscode/csa-inspector-reports.json` (`recordTu()`), and *Analyze Project*
(`analyzeProjectCmd()`) runs `analyzeTu()` on every TU of
`compile_commands.json` (or the new and changed ones, or a folder's),
`csaInspector.projectJobs` at a time (`eachParallel()`), each with its file's
options and checkers, saving every few seconds; it reads the file again before
each save, so a TU the panel analyzed meanwhile stays. A TU is up to date
(`upToDate()`) when its source mtime and `runKey()` (a hash of the clang, the
checkers and the file's options) are those of its last run without an error.
The CSA Reports view (`reportsView.ts`) reads the file.

Each run is kept by `tuResultOf()` and `storeTuResult()` (the store is read
again just before it is written): its reports, why it gave none when it gave
none ([`runFailure()`](#a-run-that-ends-early)), and, with `debug.Stats` among the checkers, how many functions it
analyzed on their own and which a budget cut short. The agent reads the same
file: `reports` lists it, filtered by file or folder, checker or package and
function, and `analyze_tu` runs `analyzeTu()` with the run key the extension
computes, saving the run when it had the file's own checkers (so *Analyze
Project* takes it as up to date, and the CSA Reports view shows it).

### A run that ends early

clang writes the reports of a TU when it is done with every function, so a run
that stops early has none, and how it stopped is not always in its output.
`run()` keeps what Node knows of the process: `timedOut` when the run's time
limit stopped it (`RunLimit`: the limit and the setting behind it, for the
message), and `signal` when a signal ended it, since Node then gives no exit
code (the runner reports 1). `analyzeTu()` runs with the limit of a whole TU
(`RunnerConfig.tuTimeoutMs`, `csaInspector.tuTimeoutSeconds`, 600 s); the other
runs with `timeoutMs` (`csaInspector.timeoutSeconds`). Output past 256 MB stops
clang too, with a line of its own in stderr.

`runFailure()` turns a run into one sentence, in this order:

1. an error at a location (`compileErrors()`: the file does not compile here,
   CTU import errors aside), whatever the exit code;
2. the time limit: *clang did not finish within 120 s
   (csaInspector.timeoutSeconds): it was still analyzing filter_channel, which
   had taken about 118 s of it* (the limit less the times of the functions it
   finished, `progressAtEnd()`), and what lets the run go on, from its command
   line (`analyzerValue()` reads an `-analyzer-config` option or a `-cc1` flag
   behind `-Xclang`): `max-nodes` at 0, which clang takes as no limit
   (`noNodeLimit`), `max-nodes` or `-analyzer-max-loop` above their defaults,
   Z3 as the solver, CTU;
3. a crash report (`crashReport()`): the entry function of *While analyzing
   stack*, the inlined function it crashed in, the statement of *Error
   evaluating statement*, and whether the stack has the ASTImporter in it
   (CTU); `LLVM ERROR:` lines too;
4. a signal without a report: `SIGKILL` (the system, often out of memory: with
   the same budget reasons as a time limit), `SIGSEGV` or `SIGBUS` (a crash that
   prints nothing, as a stack overflow does);
5. an error without a location (`unlocatedErrors()`);
6. the exit code.

The function a run was on is `functionInProgress()`: the last
`-analyzer-display-progress` line without its time (clang prints the time when
it is done with a function; `progressLines()` puts back a time that a CTU load
pushed onto a line of its own). The progress lines are never taken for an
error: one of FFmpeg's reads `ANALYZE (Syntax): ./libavutil/error.h
av_make_error_string : 0.1 ms`.

In the panel `fileAlerts()` adds `stoppedAlert()` for a slow run that stopped
early (time limit, crash, kill, exit code), and leaves out the driver's
*clang frontend command failed* that a crash also prints. With `noNodeLimit` the
alert's action is `options` with `filter: 'max-nodes'` (*Open max-nodes*: the
Options tab filtered on it, in the scope that sets it); a time limit otherwise
gets `timeLimit` (*Change the time limit*: the tab filtered on
`timeoutSeconds`). The Options tab lists the two time limits
(`OptionsModel.timeLimits`) after budget and exploration; a value typed there
posts `setTimeLimit`, which writes the setting where it is set (the
workspace's, else the user's), and `onDidChangeConfiguration` sends the tab the
options again (`refreshPanelOptions()`). For a TU without
reports `panelModel()` sets `tuFailure`: the header says *TU analysis failed*
and the Reports tab gives the reason instead of *no reports with these
checkers*. The agent's run steps and `cfg()` take their reason from
`runFailure()` too.

### The agent's runs of a function

`run_checkers` reads the calls not inlined, the functions CTU brought in and
the taint steps from the exploded graph. A large function's graph is too big to
read (more than `EGRAPH_MAX_BYTES`): on FFmpeg a node of the dump takes 10 to
30 KB, and `filter_channel` of `af_afftdn.c`, whose node budget runs out, dumps
4.6 GB in 89 s for a node count. So unless the model asks (`exploded_graph`),
`workspaceContext().analyze()` first explores the function without a dump
(`-analyzer-display-progress` and `debug.Stats`), and `egraphTooBig()` skips the
dump when the node budget ran out (`Empty WorkList: no`) or the exploration took
more than `AGENT_EGRAPH_MAX_MS` (150 ms, about 15,000 nodes). The step says so,
and the warnings keep their path notes: `filter_channel` takes 2.6 s.

### Compare values

`compareOptionValues()` first runs `debug.ConfigDumper` with the file's options to
learn the value clang uses now (the *current* row, added if the user didn't pick
it). Then it runs the exploded graph run once per value, in parallel (up to the
number of CPUs, at most 8), with the same checkers plus `debug.Stats` and
`-analyzer-display-progress`. Each run is reduced to counts right away:
`countExplodedGraph()` counts nodes, sinks and CallEnter points without decoding
labels, and the dot file is deleted; `debug.Stats` gives the budget and blocks not
reached; `analysisTimeMs()` reads the path exploration time from clang's timer
table. Nothing is saved until the user picks *Use for this file*.

On a whole TU or on the project, `compareOnScope()` (extension.ts) hands
`compareScope()` how to run a TU (`analyzeTu()` with `debug.Stats`, the option
set in `analyzerConfig`, or a preset's checkers), the value each file has now
(its saved one, else clang's default from one `debug.ConfigDumper` run), and
the saved run of each file when `upToDate()` and it has block counts. For the
project, `planCompare()` counts the runs of each choice of TUs first, and
`sampleFiles()` spreads a sample over the sorted list. Runs go through
`eachParallel()`; a TU is lined up only when its baseline and every value are
done, so a stopped comparison never counts half a TU as a change.
`reportDiff()` compares reports by checker, file, line, column and message, as
multisets. `runKey()` takes the clang as `clangIdentity()`: the binary the path resolves to (PATH, symlinks) with its size and mtime, so a saved run is not up to date after the clang behind the same path changed. `TuResult.cutBy` keeps which limit cut each function short. `TuResult.blocks` (new) keeps the CFG blocks `debug.Stats` counted;
a TU whose `debug.Stats` printed nothing has none, not unknown.

### Notes

A note (`notes.ts`) is anchored by the node's id (block number, the `#n` program
point id of an exploded graph node, or a function name) and a fingerprint of its
content. Block fingerprints hash the elements and terminator with `[B3.2]`
references made block-neutral. Exploded graph fingerprints hash each program
point's kind, statement kind and text, and name the blocks of `BlockEntrance` and
`Edge` points by their CFG fingerprint, so renumbered blocks don't count; ids,
states and source locations are left out. `resolveNote()` gives each note a status
and the node it is on now (`at`): the same id with the same content, else the
same content under the id closest to the old one (`moved`), else, for a CFG block
only, the same number (`changed`). An exploded graph id only counts nodes as they
are created, so a node with the old id and other content is another node, and
the note is `missing`. The webview draws a badge on each node that has notes.

### The clang command line

`ClangRunner.run()` builds:

```
clang --analyze [--analyzer-no-default-checks]
      <compile flags> <csaInspector.extraArgs> <file extraArgs>
      -Xclang -analyzer-output=text
      -Xclang <run flags> -Xclang -analyzer-config -Xclang k=v … <file cc1Args>
      [-Xclang -analyzer-config-compatibility-mode=false]   # whenever analyzer-config is set
      [-Xclang -analyze-function=<fn>]
      -o <tmp>.plist <file>
```

It runs in the compile command's `directory`. Rules that keep the views honest:

* Debug dumps run with `--analyzer-no-default-checks`, so path exploration (and
  CTU imports) can't print warnings into a dump.
* Setting any analyzer-config option turns compatibility mode off, so clang
  rejects an unknown option or a bad value instead of ignoring it.
* `debug.View*` (they open an external viewer) and `debug.CheckerDocumentation`
  (its `evalCall` claims every call) are filtered out of every run
  (`isRunnableChecker()`).
* Function names passed to `-analyze-function` are the ones
  `-analyzer-display-progress` prints, e.g. `geo::Rect::size()`.

### Commands from gcc and cross compilers

A `compile_commands.json` records what the build's compiler was given, and gcc
accepts flags clang doesn't. `adaptCompileFlags()` first applies the rules in
`tools/compile-db/rules/` (`applyFlagRules()`: flags known to stop clang or the
AST, left out or rewritten, each with its reason). Each file there is for the
compilers of one toolchain (`gcc.json`: by name, `gcc`, `*-gcc`, `gcc-[0-9]*`…)
or for every compiler (`common.json`); a command gets the toolchain files that
match its compiler's name, then the others. Then it runs
`clang --analyze -### <flags> <extraArgs> <file> -o /dev/null` in the command's
directory: the driver only plans the jobs (about 25 ms) and names every argument
it rejects (`unknown argument: '…'`, `unsupported option '…' for target '…'`,
`unsupported argument '…' to option '…'`, `the clang compiler does not support
'…'`). `rejectedFlags()` maps those messages back to positions in the command,
the flags are left out, and the check runs again (at most 4 rounds, since one
message can hide the next). Before that, if the compiler's name has a target
prefix (`arm-none-eabi-gcc`, `aarch64-linux-gnu-gcc-12`) that differs from the
`Target:` line of the default run and the command sets no target, `--target=` is
added. The result (`flags`, `dropped`, `added`, plus `ruled` and `probed` to
tell the two apart) is cached per clang, rules files and their mtimes, file,
directory and flags, and shown in the Options tab. Nothing is probed when the
command's directory is missing on this machine; the run then fails with that
reason.

The CTU index uses the same adapted commands for `-emit-ast` and writes them to
`<ctuDir>/db/compile_commands.json` for `clang-extdef-mapping`, which reads the
database itself.

### The transformer and imported databases

`tools/compile-db/compiler_cmd_transformer.sh` runs `out/src/cli/compilerCmdTransformer.js`.
`transformCompileDb()` expands `@file` arguments, leaves out entries clang can't
analyze (`skipReason()`), and for each command `--compiler` selects runs
`adaptCompileFlags()` with the `--rules` files, then the checked-in rules, and without the
name-based target. Instead, for a cross compiler whose target differs from
clang's (`clang -dumpmachine`), it runs that compiler for `-dumpmachine`,
`-print-sysroot` and `-E -v -x c|c++ -`, and adds `--target=`, `--sysroot=` and an
`-isystem` per directory it searches, except gcc's own `include` and
`include-fixed`. It writes `[clang, flags…, -c, file]`; the report keeps rule
changes and probed flags apart, so a flag that needs a rule stands out.
`checkCompileDb()` (`--check`) runs `clang -fsyntax-only` on every entry. The
rules file ships with the extension (`.vscodeignore` keeps it), so the plugin
applies the same rules.

*Use an Existing compile_commands.json…* checks the file with
`parseCompileDb()`; `suggestPathMap()` looks for the longest tail of a missing
source path that exists in the workspace folder and keeps the prefix only if it
finds the sources of at least half the commands that point nowhere, and
`mapCompileDb()` writes a copy with that prefix replaced in directories, files,
arguments and outputs. The file is recorded with `useCompileDb()` and summarized
from up to 20 distinct commands.

### Calls in the exploded graph

clang's dump gives a `CallEnter` point neither a callee nor a call site, so
`egraphCalls()` puts them together from three things the dump does have:

* A node's program state prints its stack for the node's first program point:
  `environment.items[]`, innermost first, each with `lctx_id`, `calling`
  (the qualified function name) and the `location` of its call site. An empty
  environment prints as `null`. `constructing_objects` prints the same stack
  while an object is under construction, and that is what names an implicit
  constructor: it has no expression of its own, so its environment stays empty.
* `CallEnter` pushes a frame and `CallExitEnd` pops one. The dump merges chains
  of nodes into one, so a node can start in the caller and end in the callee.
* The point after a call that was not inlined is tagged
  `ExprEngine : Conservative eval call`.

Frames are followed along the edges from the root. A `CallEnter` opens a
provisional frame whose call is the point before it (`PreStmt` of the call
expression, or `PreCall` with the declaration for an implicit call such as a
destructor). When a later node prints its stack, the provisional frames are
unified with the ones clang names by `lctx_id`. A constructor no state named
takes its class from the `PostInitializer` point that follows a base
initializer (`"type": "Polygon"` gives `Polygon::Polygon`). A frame that is
still unnamed keeps the call's text, and a constructor shows as `(constructor)`.

The result is `frames` (a tree; 0 is the function the analysis started in),
`nodeFrame` (node id → its deepest frame) and `sites` (one per call expression:
the frames it was inlined as, the nodes where it was evaluated conservatively,
and the nodes where it finished with neither). `egraphToDot()` draws each frame
but the first as a nested `subgraph cluster_f<k>` with the id `egf-<k>`.

A frame is CTU's when its body is in a source whose AST clang loaded: the
exploded graph run sets `display-ctu-progress=true` when CTU is on, and
`ctuLoadedSources()` reads the `CTU loaded AST file:` lines. The run also has
`-analyzer-display-progress`, and clang ends the line `ANALYZE (Path, …): file
function` only when it is done with the function: the first thing it prints
meanwhile (a `CTU loaded AST file:` line, an import error) is on that line.
`progressLines()` splits it off for the parsers that read lines. The index keeps an
AST at `<ctuDir>/ast/<absolute source path>.ast`, which is how
`isCtuSource()` matches a body's file.

### Why a call was not inlined

clang doesn't say why it evaluated a call conservatively, so `explainCall()`
(`src/callGaps.ts`) works it out from what the extension has, checkable reasons
first:

1. **Who is called.** The dump has the call's text (`c.step()`, `v[5]`, or only
   the arguments of a constructor). `resolveCallee()` takes the qualified name
   from the TU call graph, which lists the callees of the calling function:
   the one whose last component matches the call's name, the one constructor,
   the one operator. With several candidates and no way to tell, the reason
   says so. A plain name that is not a callee in the call graph is a variable:
   a call through a pointer.
2. **Inlined on another path** (CTU's first phase, a virtual call that is
   split): informative, not a gap.
3. **A body in another file.** `CtuIndex.find()` looks the name up in
   `externalDefMap.txt` (`usrName()` reads the qualified name out of a USR, and
   the AST path gives the source file). Then, in this order: CTU is off;
   `compileMismatch()` of the two compile commands (C against C++, C++
   standards that fall in different buckets of the ones clang compares, 11 / 14
   / 17 / 20, or different `--target`), which clang rejects without a
   diagnostic; the AST was not loaded (`display-ctu-progress`) and as many are
   loaded as the import threshold allows (clang itself says nothing then); `cannot import unsupported AST node` errors of this
   run (`ctuImportErrors()`), preferring the ones located in that source; a
   variadic definition (the USR's parameter list ends in `.`).
   A name the index doesn't have: `sourcesNotInIndex()` compares
   `compile_commands.json` with the commands the index was built from
   (`<ctuDir>/db/compile_commands.json`), and the reason says when the project
   has files the index was built without.
4. **The standard library**: a method of a container class while
   `c++-container-inlining` is off; `c++-stdlib-inlining` off.
5. **A body in this file** (the functions `-analyzer-display-progress` lists, or
   a caller in the call graph): variadic, a constructor or destructor, or an
   inlining limit. The stack depth is known from the frame; the callee's CFG
   size is not, so that reason is worded as *probably*.
6. Otherwise no body was found in the places looked at, which the text names.

Each reason carries the analyzer options that change it (`fixes`); the webview
sends them with `setFileOptions`, which saves them for the file and re-runs.

CTU's import errors look like compile errors (`file:line:col: error:`) in
another file, with exit code 0. `compileErrors()` and `groupReports()` leave
them out, so they are neither "this file doesn't compile" nor reports, and
`inspect()` turns them into one warning alert.

### Where the analysis stops

`src/pathEnds.ts` reads three more things out of the same graph.

**Path ends.** `explainSink()` names a sink from its last program point: the
tag `ExprEngine : Block count exceeded` (the loop bound), a `CXXThrowExpr`,
a statement kind `ExprEngine::Visit` answers with a sink (`CXXTypeidExpr`,
`CXXNoexceptExpr`, `CoawaitExpr`, SEH, `OMP*`), or a checker's tag. A report, a
noreturn call and the null half of an unknown pointer are `info`: not gaps.

**Block coverage.** `egraphCalls()` also returns the blocks of frame 0 that a
`BlockEntrance` or `Edge` point names, the edges taken, and the block each node
ends in (`nodeBlock`; `nodeInnerBlock` for the block of an inlined function, as
its own CFG numbers it). A dump node is a chain of points with one state, so a
statement, the edge after it and the next block can share a node: `pointPlaces`
gives the frame and block of each point of such a node, and `placeOf()` the
place of one point. The agent's taint graph puts a taint step (`TaintStep.point`)
in its function and on its block that way. `blockCoverage()` counts the entry and the exit as reached, the way
`debug.Stats` does, so both give the same number. For a block that was not
entered it walks back through unentered predecessors to the reached ones: paths
that gave up there explain it, else the branch toward it was never taken (or the
node budget ran out). A block the CFG itself does not connect to the entry is
told apart first: a handler, or behind an edge clang pruned. A graph from
`-trim-egraph` has only the paths to reports, so no coverage is computed.

**Dropped reports.** A node with `has_report` and no warning on its line is a
report clang created and then dropped while building the bug path.
`droppedReports()` says why from what the graph shows: the node's frame is in
`std::` (`suppress-c++-stdlib`), or the path to it (first predecessors) went
through and returned from a frame in a system header that has a branch (an
`Edge` point with a terminator), which is when `NoStoreFuncVisitor` marks a
report invalid. That one is worded *probably*: the graph does not say which
variable the report tracks. A leak is reported where the path ends and an
operator can sit on its own line, so a node is only flagged when no unclaimed
warning could be its own. `systemHeaderTest()` takes a file for a system header
when it is under an `-isystem` directory or outside the workspace and the
compile directory.

**Whose report.** The dump marks a node `has_report` without naming the checker.
`reportOwners()` gives each report node its names: the checker of the warning
on the node's line (for a leak, whose warning is where the path ends, the
warning no node's line accounts for), then the checker in the node's tag. They
differ when a modeling part makes the node: `unix.Malloc` reports on nodes
tagged `unix.DynamicMemoryModeling` and `MallocChecker : DeadSymbolsLeak`. The
panel paints a report red only under one of its names as the focus checker,
with a CSS class and not in the dot, so another focus needs no new layout. The
bold source text in a node label is made the same way, from the label's `text`
elements after the layout.

### Taint steps

The dump has no record of a taint rule firing: the checker's transitions carry
a note tag, which the dump prints as `Note Tag` without its text, and a report
names the origin of its own path only. `taintFlows()` (`src/taint.ts`) reads
the steps out of the states.

**The taint map.** The checker prints it into every state's `checker_messages`:
`Tainted symbols:` and one symbol per line (`taintedSymbols()`). A node whose
list grew is a source or a propagation, one whose list shrank is a filter. The
statement is the node's first program point: the dump folds the points that
follow with the same state into the node. When that point is no statement, a
checker changed the map in `checkBeginFunction` (the edge out of the entry
block, with the checker's tag) or in `checkEndFunction`: the step has no
statement then (`at`: `entry`, `exit`), and its values are named after the
regions in their symbols (`reg_$1<const char * req>` is `req`). The statements
that follow in the node are the body's first ones and have nothing to do with
it.

**Whose step.** The map is clang's (`Taint.h`), shared by every checker that
calls `taint::addTaint`, and printed by whichever checker prints it: clang's
taint checker, or one that calls `taint::printTaint` in its `printState`. So
nothing here goes by a checker's name. A step's `checker` is the tag of the
node's first point, when that names a checker: clang's taint checker tags its
transitions with a note tag (`Note Tag`), a plugin's `addTransition` leaves the
checker's own name. `TaintModel.checkers` has the printer and every checker a
step names; the Checkers tab shows the section under each.

**What a step takes.** The nearest node above with a `PreStmt` point of the
statement has the state before the call, with the values of the argument
expressions in its environment. `carried()` finds the tainted symbols in a
value the way the checker asks (`taint::isTainted`): any symbol in it, a symbol
of the region it points into, the parent of a derived symbol; not the region a
derived symbol was read from, and nothing in a metadata or extent symbol. For a
call, what an argument points to counts too: the symbols bound in that
memory's store cluster, or derived from what is bound there. A step that takes
a tainted value is a propagation, placed under the step that tainted the value
(the deepest one, when it takes several); a step that takes none is a source.

**What a step taints.** Each new symbol is looked for in the state after the
call: in the call's own value (*return value*, and the path below is followed
to the variable or field it is bound to), or in or behind an argument.

**Sinks.** A report node whose warning is on tainted data, as
`reportWarnings()` matches warnings to nodes. Two ways to tell. The warning
highlights a tainted operand of its statement: the exploded-graph run has
`-fdiagnostics-print-source-range-info`, clang prints `file:5:65:{5:76-5:77}:
warning: …`, and the ranges are those of the report's last path piece, which
are the checker's `addRange()` ones or else the statement's. That needs the
path notes (`-analyzer-output=text`, which every run has): without them clang
puts the statement's own range in front of the checker's, `{38:3-38:12}{38:7-38:8}`
for a freed pointer passed to a call, and every report would be one on its
whole statement. An operand is in a
range when the start of its expression is: a state lists expressions without
locations, so the starts come from the program points that evaluated them
(`stmt_id`). Or the warning says so (`isTaintReport()`: the taint checker's, or
one with *tainted* in its words, as the array bound checker's index, a divisor,
a VLA size), which is what is left when a warning has no range or the node none
of its own warnings. The checkers of `debug.*` are left out: `debug.TaintTest`
reports every tainted expression. For a statement that is not a call, the
operands are the expressions alive in the state whose text is part of the
statement's and of no other such expression's. A value that was tainted and is
a constant on this path (`10 / n` after `n == 0`) is no tainted value: the
state has the constant.

**Not propagated.** For each call `egraphCalls()` has as not inlined, the states
before and after it are compared: the call took a tainted value and its result
is a new symbol that is stored or used; or a store cluster held a tainted value
before and holds another one after (what an argument points to, a global). A
call that took a tainted value and left nothing behind is a step only when
`hasBodyElsewhere()` says its reason names a body the analyzer could have gone
into. A call the checker has a rule for is not looked at.

One statement is one step per chain of call sites that leads to it, whatever the
path and the loop iteration; `nodes` has the node of each.

**The part that reports.** Since clang 19 the checker is two: `TaintPropagation`
keeps the map, and `GenericTaint`, which depends on it, reports. The map is
printed under the first name and the warnings carry the second.
`taintReporterOff()` names the reporting checker when the clang has one, the
run leaves it off and the map is the tracking part's, and the panel offers to
add it. With the map of another checker it says nothing: clang's tracking part
may not be in the run at all.

### The Z3 crosscheck

With `crosscheck-with-z3=true` clang explores as before. Z3 comes in when a
report is built (`findValidReport` in `BugReporter.cpp`): after the other
visitors, `Z3CrosscheckVisitor` (`FalsePositiveRefutationBRVisitor` up to
clang 18) walks the bug path from the report node to the root, copies the range
of every symbol it does not have yet, and makes one query. The dump has every
node's state, so `src/z3walk.ts` replays the walk:

* `bugPathOrder()` numbers the nodes the way `BugPathGetter` does, by a
  breadth-first search from the root that counts every node it takes off the
  queue, and gives each node the predecessor with the lowest number. A box of
  the dump stands for a node and the nodes after it that changed nothing, so it
  counts as many nodes as it has program points: paths are compared by nodes.
* `crosscheckWalk()` follows those predecessors from a report node and keeps,
  per symbol, the first range it meets: where (`at`), since which node the
  symbol has had it (`since`), the range it had before (`older`, which the walk
  meets later and skips), and the other members of its equivalence class
  (`equal`). The root node itself is never visited.
* `crosscheckModel()` does this for every report node, and lists the report
  nodes of one bug (same checker, same place) in the order clang tries them.
  The model carries the result as `egraph.crosscheck`, and *Path from root*
  follows the same predecessors.

A graph can have hundreds of report nodes behind paths of thousands of nodes,
so the walks of one graph share a `Replay`: each distinct list of ranges is
read once, a node with the ranges of the node before it costs one comparison,
and a walk only looks at what changes from one state to the next. A test
compares it with the plain node-by-node reading on random graphs.

Whether the query is satisfiable is clang's answer, not the extension's.
`checkWithZ3()` in `src/z3verdict.ts` analyzes the function without and with
the crosscheck (`runWithPathCheckers()`, no dump; the run on screen is one of
the two) and looks for the node's warning in each, found with
`reportWarnings()` as for the focus checker. For that the extension keeps the
report nodes of the graph on screen, without their states (`shownGraph`); the
rest of a graph is only in the page. A warning in both is *sat*. No
warning with Z3 is *unsat*, unless a third run with the limits of clang 20
(15 s per query, no rlimit, no limit per bug) has it: then the report was
dropped for its budget. No warning without Z3 means another visitor dropped the
report first. A run that printed clang's *not compiled with Z3 support* is no
answer, and neither is one that failed: an aborted run has no warnings either.
`checkToolchain()` finds out ahead whether clang has Z3: it analyzes an empty
file with `-analyzer-constraints=z3` and with
`-analyzer-constraints=unsupported-z3`, the name from clang 23 on. The one
clang takes is the report's `z3Solver`.

### Z3 as the solver

With `-analyzer-constraints=z3` (`SMTConstraintManager.h`) a state's
constraints are conditions with their SMT formulas, where the range solver has
symbols with their ranges. The dump prints both under `constraints`, as
`symbol` and `range`. Every `assume()` adds the condition's formula and asks Z3
whether the whole set can hold. A side that cannot, or that Z3 has no answer
for in its 15 s (`Z3Config`), gets no node. `getSymVal()` asks too: a condition
the path condition leaves one value is a constant, and nothing is assumed.

What that changes only shows next to the range solver's run of the same
function, so `src/solverCompare.ts` makes the other run and `src/solverDiff.ts`
lines the two graphs up. Node ids, state ids and addresses differ from run to
run, and so can the nodes within a block: an assumption that changes no range
still adds a formula, and with it a node; a condition Z3 folds is assumed by
the range solver only; two paths that meet again for one solver stay apart for
the other. What both runs have wherever both go are the block edges and the
calls. So `solverDiff()`:

1. unfolds the boxes of each dump into exploded nodes (a box is a chain of
   nodes with one state);
2. takes as landmarks the block edges, the call entries and exits, the root
   and the nodes where a path ends;
3. pairs landmarks from the roots on. After a pair, the next landmarks of each
   graph are matched by program point. Several states at one point (a checker
   split the state) are told apart by the state without its constraints, with
   the numbers that differ between runs taken out, and by the checker nodes on
   the way to them, then matched in order;
4. takes a node as explored by both solvers when it lies between a matched
   landmark and a matched landmark after it. A path that ends in one graph
   where the other goes on is common up to its end;
5. gives a `SolverCut` for the first node on a path that only one solver
   explores, with the node before it in the other graph (`at`).

States that cannot be told apart are all matched with each other, so the
result errs towards *both explore it*: `ambiguous` counts those places, and a
cut behind one is `unsure` and comes without an explanation.

The explanation of a cut is read off the states. `has` is the other solver's
constraints at `at` (for a side Z3 does not take: its path condition), `adds`
is what the solver that goes on gains at the first node, and `asked` is the
formula Z3 was asked about. Z3's graph has no node for that side, so the
formula is the opposite of what the other side of the branch added
(`negateFormula()`); for a `case` it is read off the *not this case* formulas
of the cases Z3 kept. `decided` marks a branch where Z3's run assumes nothing
at all.

`compareSolvers()` runs the other solver with the file's options and the
checkers of the run on screen. `withSolver()` puts `-analyzer-constraints=`
last in the file's `-cc1` flags, where it wins over any other, and
`-analyzer-display-progress` gives the exploration time. The dump of the run
on screen is read from disk again: the host keeps the dot file of a whole
(not trimmed) graph until another graph takes its place
(`shownGraph.dotPath`), and reads its solver off the whole command line
(`solverOfRun()`), since the flag can also come from `csaInspector.extraArgs`.
`compareSolverRuns()` names every node as the tab does, by the first node id
of its box, and gives box ids only for the graph on screen: the other run's
ids mean nothing there. For the same reason *Use the Z3 solver* (`setSolver`),
which saves the flag in the file's `cc1Args` and re-runs, compares again when
a comparison was on screen.

### Large exploded graphs

With clang's default `max-nodes` one function can dump more than a gigabyte of
dot, more than a JavaScript string holds. A dump over `EGRAPH_MAX_BYTES`
(128 MB) is only counted, line by line (`countExplodedGraphFile()`, which
*Compare values* uses too), and the model carries `unloadedBytes` instead of
nodes; the webview offers *Re-run with max-nodes=N* through `setFileOption`.
The count reports the bytes read, which `loading` carries as `percent`.
The dot file is deleted as soon as it is parsed or counted, except the one of
a whole graph on screen: [the comparison of the solvers](#z3-as-the-solver)
reads it again, and it goes when another graph takes its place.

## The project call graph

`src/projectIndex.ts` joins clang's call graph of every TU in
`compile_commands.json` into one. clang's own call graph is the index: no other
indexer runs.

**A part per TU.** One clang run per source gives both halves:
`-analyzer-checker=debug.DumpCallGraph -analyzer-display-progress`, with
`--analyzer-no-default-checks`, so nothing is explored. The call graph names
what each function calls, by qualified name (`geo::area`, no parameters); the
progress lines name each function the TU defines, as `-analyze-function` takes
it (`geo::area(int)`), and the file its body is in: the source, or a user header
it includes. Then `clang-extdef-mapping` runs once over the TUs that need it, on
the commands adapted to this clang (`<cache>/db/compile_commands.json`, as the CTU
index does), and gives the USR of every definition with external linkage in each
source itself. A definition of the source that the tool does not list is
internal: `static`, or in an anonymous namespace. A source in the database twice
is indexed once.

Each part is a JSON file in `<cache>/units/`, keyed by the compile command, the
source's mtime, the clang binary and its mtime, the extra flags and the index
format (`unitKey()`). A build runs clang only for the parts whose key changed,
and drops the parts of sources the database no longer has. A header's change
does not change any key: *Rebuild Project Call Graph Index* runs every TU again.
The extension keeps the cache in the workspace's storage
(`ExtensionContext.storageUri`, on the SSH host under Remote-SSH), a folder per
`compile_commands.json`.

**One function, wherever it is included.** A function is its body's file and its
analyzer name. A function in a header is one function with every TU that
includes it in `units`: each of them has its own copy (`static inline`, an
inline method, a template), and any of them can analyze it.

**Which definition a call refers to.** `resolveCall(unit, callee)` does what the
linker does, with what the parts know:

1. The caller's own TU first. A TU that defines the name (in its source or in a
   header it includes) binds the call to that definition, `static` or not: in C
   a name has one definition in a TU. `how: 'same-unit'`.
2. Else a definition with external linkage in another TU's source; a function
   only a header of another TU has comes after those. One of them:
   `how: 'other-unit'`.
3. `static` definitions of other TUs are never candidates. Without
   `clang-extdef-mapping` the linkage is not known, and they are.
4. More than one candidate is `ambiguous`, with the candidates and why: the same
   signature in several sources (a database that builds several programs, which
   does not say which one the caller is linked into), or C++ overloads. In C++ a
   TU's own overloads don't settle it alone: another TU's overload of the same
   name can be the one the call picks, so those are candidates too. `args`, the
   number of arguments at the call, keeps the overloads whose parameter count
   fits (`arity()` reads it from the analyzer name).
5. No candidate is `external`: no body in the project (a library function, or a
   file the database does not have), or only `static` ones elsewhere, which the
   reason names.

The call graph has no parameter lists and no call sites, so a call is resolved
by name, per caller name: two overloads of one caller share their callees, and
which overload a call picks needs the call's argument count from somewhere else
(the caller's CFG has the call's text). Overloads with the same parameter count
stay ambiguous. `callees()` and `callers()` give the resolved calls of a
function; an ambiguous call counts as a possible caller of each candidate.

The panel uses it for a callee with no body in the TU on screen: a double-click
on its dashed node in the Call graph tab (`drill`) resolves it from that TU and
opens the definition's file. With no index yet, it offers to build one.

## Files the extension writes

| Path | Written by | Content |
| --- | --- | --- |
| `.vscode/csa-inspector.json` | Options tab, *Build CTU Index* | project defaults and per-file options, see [features](features.md#analyzer-options-per-file) |
| `.vscode/csa-inspector-notes.json` | side panels, Notes tab | notes on nodes, see [features](features.md#notes-on-nodes) |
| `.vscode/csa-inspector-reports.json` | the TU view, *Analyze Project*, the agent's `analyze_tu` | per workspace-relative file: the reports of its last whole-TU run (each with its function, entry and path), the checkers, source mtime, run key, time, error, and the functions a budget cut short; the CSA Reports view and the agent's `reports` read it, see [Reports of a whole TU](#reports-of-a-whole-tu) |
| `.vscode/csa-agent/sessions/*.json` | Agent mode, `csa-agent.sh` | agent sessions: questions, steps, answers, and the conversation to continue it; never the key, see [agent.md](agent.md#sessions) |
| `.vscode/compile_commands.json` | *Use an Existing compile_commands.json…* | a database from another machine with its paths moved to the workspace folder |
| `<csaInspector.ctuDir>/ast/…`, `db/compile_commands.json`, `externalDefMap.txt` | *Build CTU Index* | CTU index, and the adapted commands it was built from |
| workspace storage `project-index/<hash of the compile_commands.json path>/units/*.json`, `db/compile_commands.json` | *Build Project Call Graph Index*, a double-click on a dashed call graph node | the [project call graph](#the-project-call-graph): a part per TU, and the adapted commands `clang-extdef-mapping` read |
| OS temp dir `csa-inspector-*/` | `ClangRunner` | the exploded graph dot file of a run (deleted once parsed; the one of the graph on screen is kept until the next), the plist of a whole-TU run (deleted once read) and throwaway plists, removed on deactivate |
| VS Code global state `csaInspector.layout` | webview (`saveLayout`) | panel sizes per tab, and which sections of the Options tab are open |
| VS Code secret storage `csaInspector.agent.apiKey:<origin>` | *Set Agent API Key…* | the agent's API key for one origin |

## Messages

Host → webview:

| `type` | Payload |
| --- | --- |
| `loading` | the run in progress: `text` (what is opening), `step`, `since` (ms) and, while a large dump is read, `percent` |
| `cancelled` | the run was cancelled or failed: nothing more follows |
| `model` | the whole `InspectorModel`; with `pending`, the slow run (the function's path-sensitive run, or the whole TU) is still going and a model with `completes` follows. `egraphOff`: the function was analyzed without its exploded graph; `focusReport`: the report to select (opened from a TU's report) |
| `options` | a fresh `OptionsModel` after a save |
| `setupImported` | an imported option setup, fitted to this clang and project, for the Options form (scope, set, what was left out or kept) |
| `tab` | switch to a tab |
| `toolchain` | a new `ToolchainReport`, with the other clangs found on the machine and where `csaInspector.clangPath` is set |
| `clangRejected` | why the clang typed into the Toolchain section was not taken (empty: *Browse…* was cancelled) |
| `debugRunning`, `debugResult` | a one-off debug checker run from the Debug checkers tab |
| `configDump` | `debug.ConfigDumper` output |
| `compareProgress`, `compareResult` | a *Compare values* run: runs done so far, then the `CompareResult` |
| `scopeCompareProgress`, `scopeCompareResult` | a comparison on a whole TU or on the project: runs done (with the plan), then the `ScopeCompareResult` or an `error` |
| `z3Running`, `z3Result` | *Check with Z3* on a report node: clang is running, then the `Z3Check` (verdict, and the warning in each run) |
| `solverRunning`, `solverResult` | *Compare* in the *Constraint solver* panel: clang is running with the other solver, then the `SolverComparison`, or `error`, or `cancelled` |
| `notes` | every note, placed on the views on screen, after a change |
| `focus` | select a node on a tab (opening a note) |
| `mode` | `inspector` or `agent`: the mode to show (*Ask the Agent* opens Agent mode; a model shows the Inspector) |
| `agent` | the whole `AgentViewState`: whether a model API is set, the settings (with `hasKey`, never the key), the API's models once listed (asked for in the background, once per base URL), the scope, the sessions, the current session with its steps (each with its `dot`), the question being answered |
| `agentStep` | a step of the question being answered, as it ends |
| `agentProgress` | what the agent is doing now (*Step 3: run_checkers lookup_row…*) |
| `agentScope` | the default scope moved (the cursor went to another function) |
| `taintRules` | the agent changed the taint rules of the file on screen: a fresh `TaintRulesModel` for the Checkers tab |
| `agentModels` | the models an API lists, or why they could not be listed, and whether a key is kept for its origin (never the key) |
| `agentSettingsSaved`, `agentSettingsError` | the settings dialog was saved, or what is wrong with it |

Webview → host: `ready` (flushes queued messages), `reveal` (jump to a source
location), `refresh`, `cancel` (stop the run in progress), `pickFunction`, `drill` (open a function, optionally on a
tab and with `focusReport`; a callee with no body in this TU opens in the file the project call graph says has it), `openTu` (the
whole TU of the file on screen), `analyzeFile` (the whole TU of the active editor's file), `analyzeProject`, `showReports` (focus the
CSA Reports view), `egraphOnce` (re-run the function on screen with its exploded graph, kept for its re-runs),
`setEgraphDefault` (turn `csaInspector.generateExplodedGraph` on or off), `gotoFunction`, `openFromCompileDb`, `importCompileDb`, `saveOptions`,
`exportSetup` (scope and the form's set), `importSetup`, `openOptionsJson`, `buildCtu`, `runDebugChecker`, `configDump`,
`setClang` (a clang or LLVM folder to check and save; the one in use: check it again; empty: find one again), `browseClang`, `reloadWindow`,
`setTrim`, `setPathCheckers` (`scope: 'defaults'`: the project defaults, and the file's own list goes), `copyExprInspectionSnippet`,
`compareOption` (option, values, and `scope`: function, tu or project), `stopCompare`, `useCompareValue` (a value of a TU or project comparison, for the file or the project), `openCompareTu` (a TU or report of a comparison), `z3check` (the report node to ask clang's Z3 about),
`compareSolvers` (explore the function on screen with the other solver), `cancelSolvers`, `setSolver` (the solver to save for this file
and re-run with; `compare`: compare again after it), `setFileOption` (save one value
for this file and re-run), `setFileOptions` (several values at once), `addNote` (view, node, text), `editNote` (an empty
text deletes), `deleteNote`, `openNote`, `openNotesJson`,
`saveLayout` (panel sizes and the open sections of the Options tab, kept in the
extension's global state and sent back in every model as `layout`).
Agent mode: `agentState` (send the state), `agentAsk` (question and scope),
`agentStop`, `agentNew`, `agentOpen` (a session id), `agentDelete` (a session
id), `agentReveal` (a file relative to the workspace, line, column),
`agentInspect` (open a function in the Inspector); the settings dialog:
`agentModels` (base URL and the key typed, if any: list the API's models),
`agentSaveSettings` (base URL, model, the key typed, the limits),
`agentRemoveKey` (the key of the saved base URL's origin); the Model menu:
`agentSetModel` (a model of the API's list).

The page's HTML also carries `window.__csaHost`: the stamp (size and time of
`out/src/extension.js` and `media/main.js`) from when this window loaded the
extension, and the stamp as the panel opened. They differ after the same
version was installed again over the running one: the page is then newer than
the code that answers it, and it says so above the tabs. A page without
`__csaHost` is running against code older than this check. `warnIfStale()` in
`extension.ts` makes the same comparison on every command and message, and also
looks for a newer version's folder next to its own.

`InspectorPanel` queues messages until the webview posts `ready`, and the panel
is created with `retainContextWhenHidden`, so switching editor tabs keeps the
webview state.

## Caches

| What | Key | Cleared |
| --- | --- | --- |
| analyzer and checker options (`-analyzer-config-help`, `-analyzer-checker-option-help*`) | — | when the clang in use changes |
| checker catalog (stable, alpha, developer) | — | when the clang in use changes |
| toolchain report | clang path + mtime, extdef-mapping path + mtime | when either setting changes, or *Check Toolchain* |
| parsed `compile_commands.json` | file path + mtime | automatically |
| compile command adapted to this clang | clang path, rules files and mtimes, file, directory, flags, extra args | when the clang in use changes, or a database is picked |
| a TU's part of the project call graph (on disk) | compile command, source mtime, clang path and mtime, extra args, index format | *Rebuild Project Call Graph Index*; a source the database no longer has |

## Liveness derivation

`debug.DumpLiveVars` prints only the variables live at each block's exit (OUT).
`liveness.ts` rebuilds use and def per CFG element with the rules of clang's
`LiveVariables` in kill-at-assignment mode, composes them per statement and per
block (gen/kill), computes IN[B] = use[B] ∪ (OUT[B] − def[B]), and checks that the
IN of each block's successors adds up to clang's OUT. A block where it doesn't is
flagged (⚠) instead of silently trusted. If clang's dump is missing, OUT comes from
a fixpoint over the derived sets. The rules and the CFG text forms they rely on
are in the comments at the top of `src/liveness.ts` and in
[development.md](development.md#liveness-derivation).


## Data dependency derivation

Clang has no dump for data dependencies. `liveness.ts` already reads every CFG
element, so it also records, per statement, what is written and how:

* the whole variable (a declaration, `=`, `op=`, `++`, `--`);
* part of it, found by walking the left side back to a variable through
  `[i]`, `.f`, `->f`, `*`, casts, `p + i` and `p++`: one element, one field
  (kept by name), or what the variable points to (`deref`, when its own value
  was loaded on the way);
* maybe, by a call: the object of a member call and every argument that is not
  loaded by value or seen through a cast to const;
* maybe, by a lambda that captures it by reference.

A reference declared in the function is bound once, so `T &r = x.f;` makes `r`
another name for that part of `x`: writes and reads through `r` are writes and
reads of `x`. A typedef that hides a pointer (`z_streamp`) counts as one once a
value of that type is dereferenced in the function. Reads are classified the
same way going forward: which field a read selects first, whether the pointer
is followed, and whether the variable is only handed to a call.

`dataDeps.ts` runs reaching definitions over the statements (whole writes
kill, the others add) and emits an edge for each definition that reaches a
read and can be what it reads: a `deref` definition only reaches a read that
follows the pointer, a field definition only a read of that field or of the
whole. `aliased` maps a variable to the first statement that stores a pointer
to it; writes through that pointer are the known gap. `media/deps.js` draws
the graph and walks it backward for the slice, adding the conditions of the
blocks each statement is control dependent on
(`debug.DumpControlDependencies`).
