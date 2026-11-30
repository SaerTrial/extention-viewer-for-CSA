# CSA Inspector

A VS Code extension for people who work **on** the Clang Static Analyzer (CSA):
checker authors, analyzer developers and security analysts who want to see what
the analyzer actually did. It runs the analyzer's `debug.*` checkers on a
translation unit from your project and shows the results as interactive graphs
in a panel beside your code.

| View | Where it comes from |
| --- | --- |
| Call graph of the TU | `debug.DumpCallGraph` |
| CFG (with liveness inside each block) | `debug.DumpCFG`, `debug.DumpLiveVars`, `debug.DumpLiveExprs` |
| Live variables as IN, use, def and OUT per block and per statement | `debug.DumpLiveVars` (OUT) and the CFG (the rest, checked against OUT) |
| Dominators, post-dominators, control dependencies | `debug.DumpDominators`, `debug.DumpPostDominators`, `debug.DumpControlDependencies` |
| Exploded graph and program states | `-analyzer-dump-egraph` (the same data `debug.ViewExplodedGraph` shows) |
| Bug reports with their path, stepped through in the editor | the path-sensitive run (`-analyzer-output=text` notes) |
| What each checker did: tagged transitions and changes to its own state | exploded graph tags and `program_state.checker_messages` |
| Call, branch and checker-callback traces | `debug.DumpCalls`, `debug.DumpTraversal`, `debug.AnalysisOrder` |
| Budget and coverage per function, and where the analyzer gave up | `debug.Stats` |
| The `-analyzer-config` clang actually used, checker options included | `debug.ConfigDumper` |
| `clang_analyzer_eval` / `dump` / `printState` / … results | `debug.ExprInspection` and the other `debug.*` helpers |

Every `debug.*` checker of your clang is listed in the **Debug checkers** tab. See
[Debug checker coverage](#debug-checker-coverage) for how each one is shown.

## Try it

On the machine where your clang is (the SSH host, if you use Remote-SSH):

```sh
git clone https://github.com/SaerTrial/extention-viewer-for-CSA
cd extention-viewer-for-CSA
scripts/install-vscode-server.sh     # builds and installs it: VS Code Server if any, else local VS Code
examples/demo/setup.sh --clang /path/to/clang ~/csa-inspector-demo
```

Open `~/csa-inspector-demo` in VS Code (over Remote-SSH if it is on another
machine) and follow [examples/demo/README.md](examples/demo/README.md). To update
later, run `git pull` and the install script again. It has a leak and a use after
free, a bug that only CTU finds, taint, a loop that runs out of budget and
`clang_analyzer_*` calls.

## Using it

1. Open the project folder. The extension reads `compile_commands.json` from the
   workspace root, `build/`, `out/` or `cmake-build-debug/`, or from
   `csaInspector.compileCommandsPath`. Each file is analyzed with its own compile
   command: defines, include paths, `-std`, target and so on.
2. Pick a translation unit with **CSA Inspector: Open Translation Unit from
   compile_commands.json…**, or open a source file yourself.
3. Run **CSA Inspector: Show Call Graph of File** to start from the TU's call
   graph, or put the cursor in a function and run **CSA Inspector: Inspect
   Function at Cursor** (`Cmd+Alt+I` / `Ctrl+Alt+I`, also in the editor context menu).

### Interaction

* **Call graph**: click a function to list its callers and callees. Double-click it
  (or press *CFG*, *Exploded graph*, …) to open that function's views. *Go to
  source* jumps to its definition. Dashed nodes have no body in this TU.
  **← Back** returns to the previous function.
* **CFG**: click a block to see its elements, terminator, predecessors and
  successors, live variables and expressions, immediate (post-)dominator
  and control dependencies. Block links in the panel move around the graph.
  Dashed grey edges are edges clang pruned as never taken (`if (0)`).
* **Liveness**: live variables as a backward dataflow problem,
  OUT[B] = ∪ IN[S] over the successors and IN[B] = use[B] ∪ (OUT[B] − def[B]).
  Clang prints only OUT (`debug.DumpLiveVars`). IN, use and def are derived from
  the CFG with the rules of clang's `LiveVariables` (the analyzer's
  kill-at-assignment mode: a declaration or `x = …` kills x unless x is a
  reference, an implicit destructor reads its object, globals and static locals
  are never tracked). Each block's derived IN is checked against clang: the
  successors' IN must add up to clang's OUT, and a ⚠ marks any block where it
  doesn't. Click a block for its statements with the live set between them, as
  in a textbook. The CFG shows IN on top of each block and OUT below.
* **Dominators**: click a block, then *Show in CFG*.
* **Exploded graph**: click a node to see its program points and the full
  program state (store, environment, constraints, dynamic types, checker data)
  as a collapsible tree. Double-clicking a node or a row in the node list also
  jumps to the source location. *Path from root* highlights how the analyzer got
  there. Red nodes carry a bug report and grey nodes are sinks. Above
  `csaInspector.maxExplodedGraphNodes` nodes, only the searchable list is shown.
* Every graph pans by dragging and zooms with the mouse wheel. Saving the file
  re-runs the analysis. **↻ Re-run** also saves unsaved edits from the Options
  tab first (it then reads *Save options & re-run*, and the tab shows a dot).
* After a re-run of the same function, a bar under the header says which options
  changed and what that did: exploded graph nodes before → after, reports that
  appeared or went away, sink nodes, and whether the node budget or the block
  visit limit is now hit. When nothing changed it says why, if it can tell (for
  example, loop options on a function without loops).

### Understanding what a checker does

* **Checkers**: choose the checkers that run with the exploded graph for this file
  (search covers every stable, alpha and developer checker of your clang). The
  list of checkers that left a trace in the exploded graph shows, for each one, a
  timeline of the transitions it tagged (●) and every change of its own state
  (◆, shown as a diff of its `checker_messages`, e.g. MallocChecker's `Allocated →
  Released`). Click an event to open that node in the exploded graph. Modeling
  checkers often keep the state for the checker that reports, for example
  `unix.DynamicMemoryModeling` for `unix.Malloc`.
* **Reports**: every report with its bug path. *Next step* / *Prev step* move the
  editor along the path. *Show in exploded graph* selects the node that emitted
  the report and highlights a path to it from the root. The Problems view gets
  the same path as related information. Below the reports are the `debug.Stats`
  numbers and any `clang_analyzer_printState()` output as a state tree.
* **Exploded graph**: *Focus checker* colors the nodes where a checker acted (blue)
  or changed its state (purple). *Only paths to reports* re-runs with `-trim-egraph`.
* The header shows `debug.Stats` for the function: CFG blocks, blocks not
  reached, and whether the node budget (`max-nodes`) or the block visit limit
  (`-analyzer-max-loop`) cut exploration short.

## Analyzer options per file

The **Options** tab edits analyzer options for **this file** or for the
**project defaults**. The option list comes from your clang's own
`-analyzer-config-help`, so it matches the version you run. The common knobs are
listed first:

* inlining: `ipa`, `max-inlinable-size`, `ipa-always-inline-size`,
  `max-times-inline-large`, `c++-inlining`, `mode`
* budget: `max-nodes`, `exploration_strategy`, `unroll-loops`, `widen-loops`
* CTU: `experimental-enable-naive-ctu-analysis`, `ctu-dir`, `ctu-import-threshold`,
  `ctu-import-cpp-threshold`, `ctu-max-nodes-pct`, `ctu-max-nodes-min`, `ctu-phase1-inlining`

You can also set the checkers for the path-sensitive run, extra driver flags and
extra `-cc1` flags (for example `-analyzer-inline-max-stack-depth=3`). Options are
saved to `.vscode/csa-inspector.json` so they can be versioned or edited by hand.
Options for **this file** only apply when that file is analyzed: a loop option
saved for `main.c` does nothing to a loop in `loops.c`, even if `main` calls it.

When you set analyzer options, clang runs with
`-analyzer-config-compatibility-mode=false`, so an unknown option or a bad value
(`max-nodes=lots`, a checker option that moved to another checker) stops the run
with an error above the tabs instead of being silently ignored. Errors that clang
prints without a source location, such as a missing CTU index, show up there too,
with a button for the fix.


```json
{
  "compileCommands": "build/compile_commands.json",
  "defaults": { "analyzerConfig": { "ipa": "dynamic-bifurcate", "max-nodes": "500000" } },
  "files": {
    "src/parser.c": {
      "analyzerConfig": { "max-inlinable-size": "50", "ipa": "inlining" },
      "checkers": ["core", "unix.Malloc", "debug.ExprInspection"],
      "cc1Args": ["-analyzer-inline-max-stack-depth=3"],
      "extraArgs": ["-DPARSER_DEBUG"]
    }
  }
}
```

### Cross translation unit (CTU) analysis

**CSA Inspector: Build CTU Index** (also a button in the Options tab) runs over
`compile_commands.json` and does the same as CodeChecker's `ctu-collect`:

1. it writes an AST for every TU to `<ctuDir>/ast/<absolute source path>.ast`,
2. it runs `clang-extdef-mapping` and writes `<ctuDir>/externalDefMap.txt`
   with paths relative to `ctu-dir`,
3. it turns on `experimental-enable-naive-ctu-analysis` and `ctu-dir` in the
   project defaults.

`csaInspector.extdefMappingPath` must point to the `clang-extdef-mapping` that
matches `csaInspector.clangPath`.

## Working over SSH (Remote-SSH)

The extension is a *workspace* extension (`"extensionKind": ["workspace"]`). With
VS Code Remote-SSH it runs on the remote host, next to your sources, build tree
and clang. Only the rendered views are sent to your local VS Code, and graph
layout runs locally in the webview (Graphviz compiled to WebAssembly), so the
remote host needs no Graphviz.

1. Connect to the host with Remote-SSH and open the project folder there.
2. Install CSA Inspector **in the SSH host**: run `scripts/install-vscode-server.sh`
   in a checkout on the host, or run "Extensions: Install from VSIX..." in the
   Remote-SSH window (the Extensions view shows it under "SSH: <host>").
3. Set `csaInspector.clangPath` in the *Remote* settings tab to the clang you want
   to debug, for example your own `~/llvm-project/build/bin/clang`.

### Which clang

The clang runs where the extension runs: on the SSH host in a Remote-SSH window,
on your own machine in a local one. Each file must also compile there with its
compile command, so analyze a project on the machine where it builds. When it
can't, the panel says why above every tab: the file doesn't compile (with a link
to the first error), its compile command's directory doesn't exist on this
machine, or clang itself can't run.

**CSA Inspector: Check Toolchain** (also at the top of the Options tab, and in a
header badge when something is missing) checks that clang starts and analyzes,
dumps the exploded graph, finds its builtin and C library headers, lists the
`debug.*` checkers, and that `clang-extdef-mapping` runs and matches its version.

* The exploded graph (and with it the checker timelines) needs clang 15 or newer,
  or any clang built with `LLVM_ENABLE_ASSERTIONS=ON`. Release builds of clang 14
  and older print `Warning: dumping graph requires assertions` instead; the
  Exploded graph and Checkers tabs then say so, and the other views work.
* CTU needs the `clang-extdef-mapping` of the same version
  (`csaInspector.extdefMappingPath`). Ubuntu ships it in `clang-tools-<version>`;
  the LLVM release archives have it in `bin/`.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `csaInspector.clangPath` | `clang` | clang to run (on the remote host under Remote-SSH) |
| `csaInspector.compileCommandsPath` | *(search)* | path to `compile_commands.json` |
| `csaInspector.extraArgs` | `[]` | extra driver flags for every run |
| `csaInspector.pathSensitiveCheckers` | `["core","debug.ExprInspection"]` | checkers for the exploded-graph run |
| `csaInspector.trimExplodedGraph` | `false` | pass `-trim-egraph` (also a toggle in the Exploded graph tab) |
| `csaInspector.collectStats` | `true` | add `debug.Stats` to the exploded-graph run |
| `csaInspector.maxExplodedGraphNodes` | `2000` | above this, show the node list only |
| `csaInspector.refreshOnSave` | `true` | re-run when the file or the options file is saved |
| `csaInspector.timeoutSeconds` | `120` | per clang run |
| `csaInspector.ctuDir` | `.csa-ctu` | where the CTU index is built |
| `csaInspector.extdefMappingPath` | `clang-extdef-mapping` | for the CTU index |
| `csaInspector.ctuJobs` | `0` (CPUs) | parallel AST dumps |

## Debug checker coverage

The **Debug checkers** tab lists the `debug.*` checkers your clang reports in
`-analyzer-checker-help-developer`, so checkers that exist only in newer or
patched clangs show up too. Those can still be run on the current function; you
then see their output and their reports.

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
| `debug.ConfigDumper` | Options tab: the effective `-analyzer-config`. Checker options (`unix.DynamicMemoryModeling:Optimistic`, …) become editable. |
| `debug.TaintTest` | Run once, or add to the run. Tainted expressions show up as reports. It needs a taint checker in the run. |
| `debug.ReportStmts` | Run once, or add to the run. Gives one report per statement. |
| `debug.ErrnoTest`, `debug.DebugContainerModeling`, `debug.DebugIteratorModeling`, `debug.StdCLibraryFunctionsTester`, `debug.StreamTester`, `debug.DebugLifetimeModeling` | Add to the run. Their test helpers report in the Reports tab. |
| `debug.CheckerDocumentation` (clang 19+) | Never run. Its callbacks are empty, but its `evalCall` claims every call, so it would turn all calls into no-ops. `debug.AnalysisOrder` shows the callbacks instead. |

## How it runs clang

Each view is a separate `clang --analyze` run with the file's compile flags,
`-Xclang -analyzer-checker=<debug checker>`, `-Xclang -analyze-function=<name>`
and your analyzer options. Function names are the ones
`-analyzer-display-progress` prints, such as `geo::Rect::size()` in C++. The exact
command lines and outputs are in the **Raw** tab and in the *CSA Inspector*
output channel. You can copy them to reproduce a run in a terminal.

## Development

```sh
npm install
npm run compile                                   # also copies the Graphviz wasm bundle into media/
CSA_EXTDEF=clang-extdef-mapping-18 npm test       # runs the real clang on test/fixtures
node test/fixtures/make-compile-commands.js       # compile_commands.json for the fixtures
```

Press F5 in VS Code to start an Extension Development Host on `test/fixtures`.

Tested with clang 18, and checked with clang 13 and 19. Tests that need the
exploded graph or `clang-extdef-mapping` are skipped, with the reason, when the
clang under test can't provide them. The parsers follow the text formats of the
`debug.*` checkers, which change from time to time between LLVM releases. If a
view is empty, the Raw tab shows what clang printed.
