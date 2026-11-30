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
| Exploded graph and program states | `-analyzer-dump-egraph` |
| Bug reports with their path, stepped through in the editor | the path-sensitive run |
| What each checker did: tagged transitions and changes to its own state | exploded graph tags and `checker_messages` |
| Call, branch and checker-callback traces | `debug.DumpCalls`, `debug.DumpTraversal`, `debug.AnalysisOrder` |
| Budget and coverage per function | `debug.Stats` |
| The `-analyzer-config` clang actually used | `debug.ConfigDumper` |

Analyzer and checker options can be set per file from dropdowns that list what
your clang accepts. *Compare values* runs a function once per value of an option
and shows the results side by side, and a re-run says what each saved change
did. Notes on CFG blocks, exploded graph nodes and functions are kept in the
workspace and find their node again after an edit. It works over Remote-SSH:
clang runs on the host, graphs are laid out locally.

## Quickstart

On the machine where your clang is (the SSH host, if you use Remote-SSH), with
Node.js 20+:

```sh
git clone https://github.com/SaerTrial/extention-viewer-for-CSA
cd extention-viewer-for-CSA
scripts/install-vscode-server.sh     # builds and installs it: VS Code Server if any, else local VS Code
examples/demo/setup.sh --clang /path/to/clang ~/csa-inspector-demo
```

Open `~/csa-inspector-demo` in VS Code (over Remote-SSH if it is on another
machine) and follow [examples/demo/README.md](examples/demo/README.md). It has a
leak and a use after free, a bug that only CTU finds, taint, a loop that runs out
of budget and `clang_analyzer_*` calls. To update later, run `git pull` and the
install script again.

On your own project:

1. Set `csaInspector.clangPath` to the clang you want to debug (in the *Remote*
   settings under Remote-SSH).
2. Open the project folder. The extension reads `compile_commands.json` from the
   workspace root, `build/`, `out/` or `cmake-build-debug/`, or from
   `csaInspector.compileCommandsPath`. Without one, it records your build with
   [Bear](https://github.com/rizsotto/Bear) or takes a file made elsewhere; gcc
   builds work too, see [features](docs/features.md#making-compile_commandsjson).
3. Run **CSA Inspector: Show Call Graph of File**, or put the cursor in a function
   and run **CSA Inspector: Inspect Function at Cursor** (`Cmd+Alt+I` /
   `Ctrl+Alt+I`).
4. If a view is empty or an error shows above the tabs, run **CSA Inspector:
   Check Toolchain**.

The exploded graph needs clang 15+ (or an assertions build); CTU needs the
matching `clang-extdef-mapping`.

## Documentation

* [Features](docs/features.md): every view, per-file options, CTU, Remote-SSH,
  settings
* [Debug checker coverage](docs/debug-checkers.md): how each `debug.*` checker is
  shown
* [Architecture](docs/architecture.md): how the extension host, clang and the
  webview fit together
* [Development](docs/development.md): building, tests, fixtures, dump formats

## Development

```sh
npm install
npm test        # runs the real clang on test/fixtures; set CSA_CLANG / CSA_EXTDEF to pick versions
```

Press F5 in VS Code to start an Extension Development Host on `test/fixtures`.
See [docs/development.md](docs/development.md).
