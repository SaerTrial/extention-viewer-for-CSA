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
| Dominators, post-dominators, control dependencies | `debug.DumpDominators`, `debug.DumpPostDominators`, `debug.DumpControlDependencies` |
| Exploded graph and program states | `-analyzer-dump-egraph` (the same data `debug.ViewExplodedGraph` shows) |
| Diagnostics, including `clang_analyzer_eval` / `clang_analyzer_dump` | `debug.ExprInspection` and any other checker you enable |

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
  successors, live variables and expressions at exit, immediate (post-)dominator
  and control dependencies. Block links in the panel move around the graph.
* **Dominators**: click a block, then *Show in CFG*.
* **Exploded graph**: click a node to see its program points and the full
  program state (store, environment, constraints, dynamic types, checker data)
  as a collapsible tree. Double-clicking a node or a row in the node list also
  jumps to the source location. *Path from root* highlights how the analyzer got
  there. Red nodes carry a bug report and grey nodes are sinks. Above
  `csaInspector.maxExplodedGraphNodes` nodes, only the searchable list is shown.
* Every graph pans by dragging and zooms with the mouse wheel. Saving the file
  re-runs the analysis.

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
saved to `.vscode/csa-inspector.json` so they can be versioned or edited by hand:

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
2. Install CSA Inspector **in the SSH host** (the Extensions view offers
   "Install in SSH: <host>").
3. Set `csaInspector.clangPath` in the *Remote* settings tab to the clang you want
   to debug, for example your own `~/llvm-project/build/bin/clang`.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `csaInspector.clangPath` | `clang` | clang to run (on the remote host under Remote-SSH) |
| `csaInspector.compileCommandsPath` | *(search)* | path to `compile_commands.json` |
| `csaInspector.extraArgs` | `[]` | extra driver flags for every run |
| `csaInspector.pathSensitiveCheckers` | `["core","debug.ExprInspection"]` | checkers for the exploded-graph run |
| `csaInspector.trimExplodedGraph` | `false` | pass `-trim-egraph` |
| `csaInspector.maxExplodedGraphNodes` | `2000` | above this, show the node list only |
| `csaInspector.refreshOnSave` | `true` | re-run when the file or the options file is saved |
| `csaInspector.timeoutSeconds` | `120` | per clang run |
| `csaInspector.ctuDir` | `.csa-ctu` | where the CTU index is built |
| `csaInspector.extdefMappingPath` | `clang-extdef-mapping` | for the CTU index |
| `csaInspector.ctuJobs` | `0` (CPUs) | parallel AST dumps |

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

Tested with clang 18. The parsers follow the text formats of the `debug.*`
checkers, which change from time to time between LLVM releases. If a view is
empty, the Raw tab shows what clang printed.
