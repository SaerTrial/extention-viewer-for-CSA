# Clang Static Analyzer (CSA) Inspector

This project builds a VS Code extension to inspect the internal states of the
Clang Static Analyzer and its checkers, for security analysts or checker devs to better understand what is going on.
It statically analyzes your project and shows the call graph, the CFG with
liveness, the dominator trees with control and data dependencies, and the
exploded graph with the program state at each node, as interactive views beside
the code.

## Quickstart

Run everything on the machine that has your sources and clang (under
Remote-SSH: in a terminal of the Remote-SSH window). You need git, Node.js 20+,
clang 15 or newer, and [Bear](https://github.com/rizsotto/Bear) for the example.

> **Use the newest clang you can.** The Options tab and the checker list show
> what the clang in use offers, so an older clang has fewer analyzer options and
> checkers. Releases also rename or drop some: `valist` became `security.VAList`
> in clang 22, and the Z3 solver is `unsupported-z3` from clang 23. After you
> switch clang, rebuild the CTU index. Checkers the new clang doesn't have are
> left out of the runs, and the panel offers to update your checker list.

### 1. Install the extension

```sh
git clone https://github.com/SaerTrial/extention-viewer-for-CSA ~/extention-viewer-for-CSA
cd ~/extention-viewer-for-CSA
npm install
npm run package
code --install-extension csa-inspector.vsix --force
```

Reload the VS Code window. If `code` is not on your PATH, run *Extensions:
Install from VSIX…* in VS Code and pick `csa-inspector.vsix`.

The extension finds clang on its own. To use another one, type its path into
the Options tab's Toolchain section: see [Which clang](docs/features.md#which-clang).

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

2. Start from the reports. Open `gzread.c` and click the checklist button in
   the editor's title bar, **Analyze This File (whole TU: reports)**: clang runs
   every function with the file's checkers, and the panel opens on the
   **Reports** tab. Pick a preset in the **Checkers** tab (here *Security*),
   save, and *Inspect* a report to open its function. **Analyze Project**, in
   the *CSA Reports* view of the Explorer or the panel's header, does every TU
   and lists the reports in that view: [Reports first](docs/features.md#reports-first-a-whole-tu-or-the-project).

   ![VS Code with gzread.c open: the Analyze This File button in the editor's title bar with its tooltip, and the empty CSA Reports view in the Explorer with its Analyze Project and Analyze This File buttons](docs/images/analyze-buttons.png)

   ![Reports of gzread.c: three reports, each with its function and checker, and the bug path of the first](docs/images/tu-reports.png)

3. Open `inflate.c`, put the cursor in `updatewindow` (line 368) and press
   `Ctrl+Alt+I` (`Cmd+Alt+I` on macOS). The panel opens on the file's call
   graph, with `updatewindow` selected:

   ![Call graph of inflate.c with updatewindow selected](docs/images/callgraph.png)

4. Open the **CFG** tab. Each block shows the variables live on entry (IN) and
   on exit (OUT). Click a block for its elements:

   ![CFG of updatewindow with block B15 selected](docs/images/cfg-liveness.png)

5. Open the **Dominators** tab for the dominator tree. The buttons above it
   switch to post-dominators, control dependencies and
   [data dependencies](docs/features.md#data-dependencies) with a backward
   slice per statement. Click a block for its elements:

   ![Dominator tree of updatewindow with block B9 selected](docs/images/dominators.png)

6. Open the **Exploded graph** tab. It is off by default (large functions make
   huge graphs): click *Generate for this function*. Type in the filter under
   the graph to find a node, and click it for its program points and program
   state:

   ![Exploded graph of updatewindow with node #1472 selected](docs/images/exploded-graph.png)

   A call the analyzer inlined is a green box, and a call it did not inline is
   an amber node, with the reason under **Calls**. This one is
   `delete_without_virtual_dtor` from the [C++ examples](examples/demo/README.md):

   ![Exploded graph of delete_without_virtual_dtor: Square::Square() is inlined, with Polygon::Polygon() inside it](docs/images/inlined-calls.png)

7. The **Options** tab shows the `compile_commands.json` in use and sets
   analyzer options for the file or the project. *Export setup…* and *Import
   setup…* carry them to another project:

   ![Options tab for inflate.c](docs/images/options.png)

If a view is empty or an error shows above the tabs, run **CSA Inspector: Check
Toolchain**.

## Compare analyzer options

An analyzer option decides how deep the analysis goes, and one value can leave
a bug in a blind spot without clang saying so. **Compare values** in the
Options tab runs a function once for each value of an option and puts the runs
side by side: exploded graph nodes, calls stepped into, reports.

`ctu_limit` in the [examples](examples/demo/README.md) calls into nine other
files, and for one C++ file CTU loads at most eight by default
(`ctu-import-cpp-threshold`). With 1, 4 or 8 the analyzer reports nothing. With
9 it steps into the ninth file and finds the division by zero behind it:

![Compare values of ctu-import-cpp-threshold on ctu_limit: no report with 1, 4 and 8, a division by zero with 9](docs/images/compare-values.png)

The **Exploded graph** tab names the call that was left out and the option that
changes it: [Calls that were not inlined](docs/features.md#calls-that-were-not-inlined).
The same comparison runs on a whole TU, or, opt-in and bounded, on TUs of the
project, to see what a strategy (CTU, inlining, budgets, a checker preset) does
to the reports. `ipa=none` on FFmpeg's `af_arnndn.c` loses five of its six
reports:

![Compare values on the whole TU of af_arnndn.c: ipa none loses five of six reports](docs/images/compare-tu.png)

More in [Compare values](docs/features.md#compare-values).

## Documentation

* [Features](docs/features.md): every view, per-file options and sharing them,
  notes, CTU, the project call graph, Remote-SSH, settings
* [The agent](docs/agent.md): questions answered from the call graph, the
  saved reports of a TU or the project, and analyzer runs, with the model API
  of your choice; its tools, sessions and command line
* [tools/compile-db](tools/compile-db/README.md): the compile command
  transformer and its rules
* [What the analyzer misses on C++](docs/cxx-gaps.md): exceptions, loops,
  containers, CTU imports and dropped reports, and how each one shows
* [Debug checker coverage](docs/debug-checkers.md): how each `debug.*` checker is
  shown
* [Architecture](docs/architecture.md): how the extension host, clang and the
  webview fit together
* [Development](docs/development.md): building, tests, fixtures, dump formats
