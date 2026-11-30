# CSA Inspector

A VS Code extension for people who work **on** the Clang Static Analyzer (CSA):
checker authors, analyzer developers and security analysts who want to see what
the analyzer actually did. It runs the analyzer's `debug.*` checkers on a
translation unit from your project and shows the results as interactive graphs
in a panel beside your code. It works over Remote-SSH: clang runs on the host,
graphs are laid out locally.

## Screenshots

From zlib's `inflate.c`, function `updatewindow`, with clang 18.

**Call graph of the translation unit.** Click a function for its callers and
callees, double-click it to open its views.

![Call graph of inflate.c with updatewindow selected](docs/images/callgraph.png)

**CFG with liveness.** Each block shows the variables live on entry (IN) and on
exit (OUT); click a block for its elements, liveness, dominators and control
dependencies.

![CFG of updatewindow with IN and OUT in each block](docs/images/cfg-liveness.png)

**Live variables per block**, as IN, use, def and OUT.

![Liveness table of updatewindow](docs/images/liveness.png)

**Exploded graph and program state.** Pick a node in the graph or in the list
below it; the side panel shows its program points and the program state (store,
environment, constraints, dynamic types, checker data). ⊥ marks sinks.

![Exploded graph of updatewindow with a node's program state](docs/images/exploded-graph.png)

The other tabs: bug reports with their path, what each checker did, dominators,
call and checker-callback traces, budget and coverage (`debug.Stats`), notes on
nodes, and analyzer options per file. See [docs/features.md](docs/features.md).

## Quickstart

Everything below runs on the machine with your clang and your sources: the SSH
host if you use Remote-SSH. You need Node.js 20+, git, and clang 15 or newer
(older clang needs an assertions build for the exploded graph).

### 1. Build the extension

```sh
git clone https://github.com/SaerTrial/extention-viewer-for-CSA ~/extention-viewer-for-CSA
cd ~/extention-viewer-for-CSA
npm install
npm run compile
npx --yes @vscode/vsce@3 package --no-dependencies -o csa-inspector.vsix
```

### 2. Get compile_commands.json for an example project

The example is [zlib](https://github.com/madler/zlib). Record its build with
[Bear](https://github.com/rizsotto/Bear) (`sudo apt install bear`, or
`brew install bear`):

```sh
git clone --depth 1 --branch v1.3.1 https://github.com/madler/zlib ~/zlib
cd ~/zlib
./configure
bear -- make -B        # Bear 2.x: bear make -B
```

Then make the commands fit the clang you analyze with. The transformer leaves out
or rewrites what clang refuses (gcc-only flags, gcc plugins, `-Werror`) and checks
that every file compiles:

```sh
~/extention-viewer-for-CSA/tools/compile-db/compiler_cmd_transformer.sh \
    --src gcc --dst /path/to/clang \
    compile_commands.json --out compile_commands.clang.json --check
```

zlib's flags need no change; a kernel or embedded build does. See
[tools/compile-db](tools/compile-db/README.md).

### 3. Install the extension in VS Code

* **VS Code on this machine:** `code --install-extension ~/extention-viewer-for-CSA/csa-inspector.vsix`
* **Remote-SSH:** connect to the host, then run the same command in a terminal
  of the Remote-SSH window, or run *Extensions: Install from VSIX…* there and
  pick the file. Either way it installs on the host ("SSH: <host>").

Reload the window, then set `csaInspector.clangPath` to the clang from step 2
(in the *Remote* settings tab under Remote-SSH).

`scripts/install-vscode-server.sh` does steps 1 and 3 in one go; run it again
after `git pull` to update.

### 4. Use it on zlib

1. Open `~/zlib` in VS Code.
2. Run **CSA Inspector: Use an Existing compile_commands.json…** and pick
   `compile_commands.clang.json`. It is remembered for the folder.
3. Open `inflate.c`, put the cursor in `updatewindow` and press `Ctrl+Alt+I`
   (`Cmd+Alt+I` on macOS), or run **CSA Inspector: Inspect Function at Cursor**.
   The panel opens beside the code with the views above.
4. **CSA Inspector: Show Call Graph of File** shows the whole file's call graph;
   double-click a function to open its views.

If a view is empty or an error shows above the tabs, run **CSA Inspector: Check
Toolchain**. Some zlib functions (`gz_open` in `gzlib.c`) explore so many nodes
that the exploded graph is too large to load; its tab then offers to re-run with
a smaller `max-nodes`.

## Documentation

* [Features](docs/features.md): every view, per-file options, notes, CTU,
  Remote-SSH, settings
* [tools/compile-db](tools/compile-db/README.md): the compile command
  transformer and its rules
* [What the analyzer misses on C++](docs/cxx-gaps.md): exceptions, loops,
  containers, CTU imports and dropped reports, and how each one shows
* [Debug checker coverage](docs/debug-checkers.md): how each `debug.*` checker is
  shown
* [Architecture](docs/architecture.md): how the extension host, clang and the
  webview fit together
* [Development](docs/development.md): building, tests, fixtures, dump formats
