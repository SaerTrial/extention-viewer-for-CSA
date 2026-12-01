# Clang Static Analyzer (CSA) Inspector

This project builds a VS Code extension to inspect the internal states of the
Clang Static Analyzer and its checkers. It runs the analyzer's `debug.*`
checkers on a file of your project and shows the call graph, the CFG with
liveness, and the exploded graph with the program state at each node, as
interactive views beside the code.

It works over Remote-SSH: see [Working over SSH](docs/features.md#working-over-ssh).

## Quickstart

Run everything on the machine that has your sources and clang (under
Remote-SSH: in a terminal of the Remote-SSH window). You need git, Node.js 20+,
clang 15 or newer, and [Bear](https://github.com/rizsotto/Bear) for the example.

### 1. Install the extension

```sh
git clone https://github.com/SaerTrial/extention-viewer-for-CSA ~/extention-viewer-for-CSA
cd ~/extention-viewer-for-CSA
npm install
npm run compile
npx --yes @vscode/vsce@3 package --no-dependencies -o csa-inspector.vsix
code --install-extension csa-inspector.vsix
```

Reload the VS Code window. If `code` is not on your PATH, run *Extensions:
Install from VSIX…* in VS Code and pick `csa-inspector.vsix`.

The extension finds clang on its own. To use another one, see
[Which clang](docs/features.md#which-clang).

### 2. Get compile commands for zlib

```sh
export PATH=~/extention-viewer-for-CSA/tools/compile-db:$PATH

git clone --depth 1 --branch v1.3.1 https://github.com/madler/zlib ~/zlib
cd ~/zlib
./configure
bear --output raw_compile_commands.json -- make -B    # Bear 2.x: bear --cdb raw_compile_commands.json make -B
compiler_cmd_transformer.sh --compiler gcc raw_compile_commands.json --out new_compile_commands.json --check
```

Bear records the build's commands. The transformer rewrites them for clang with
the rules of the compiler you name, and `--check` compiles every file:

```
clang: /usr/bin/clang (Ubuntu clang version 18.1.3 (1ubuntu1)), found on PATH
15 entries in, 15 out; 15 transformed for /usr/bin/clang.
Rules by toolchain: gcc for 15 (gcc)
Wrote new_compile_commands.json.
--check: all 15 entries compile with /usr/bin/clang.
```

More in [tools/compile-db](tools/compile-db/README.md): other compilers, your
own rules, cross builds.

### 3. Use it on zlib

1. Open `~/zlib` in VS Code. Run **CSA Inspector: Use an Existing
   compile_commands.json…** from the Command Palette and pick
   `new_compile_commands.json`.

2. Open `inflate.c`, put the cursor in `updatewindow` (line 368) and press
   `Ctrl+Alt+I` (`Cmd+Alt+I` on macOS). The panel opens beside the code on the
   file's call graph, with `updatewindow` selected:

   ![Call graph of inflate.c with updatewindow selected](docs/images/callgraph.png)

3. Open the **CFG** tab. Each block shows the variables live on entry (IN) and
   on exit (OUT). Click a block for its elements:

   ![CFG of updatewindow with block B15 selected](docs/images/cfg-liveness.png)

4. Open the **Exploded graph** tab. Type in the filter under the graph to find a
   node, and click it for its program points and program state:

   ![Exploded graph of updatewindow with node #1472 selected](docs/images/exploded-graph.png)

5. The **Options** tab shows the `compile_commands.json` in use and sets
   analyzer options for the file or the project. *Export setup…* and *Import
   setup…* carry them to another project:

   ![Options tab for inflate.c](docs/images/options.png)

If a view is empty or an error shows above the tabs, run **CSA Inspector: Check
Toolchain**.

## Documentation

* [Features](docs/features.md): every view, per-file options and sharing them,
  notes, CTU, Remote-SSH, settings
* [tools/compile-db](tools/compile-db/README.md): the compile command
  transformer and its rules
* [What the analyzer misses on C++](docs/cxx-gaps.md): exceptions, loops,
  containers, CTU imports and dropped reports, and how each one shows
* [Debug checker coverage](docs/debug-checkers.md): how each `debug.*` checker is
  shown
* [Architecture](docs/architecture.md): how the extension host, clang and the
  webview fit together
* [Development](docs/development.md): building, tests, fixtures, dump formats
