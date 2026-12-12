# Clang Static Analyzer (CSA) Inspector

This project builds a VS Code extension to inspect the internal states of the
Clang Static Analyzer and its checkers, for security analysts or checker devs to better understand what is going on.
It analyzes a file of your project and shows the call graph, the CFG with
liveness, the dominator trees with control and data dependencies, and the
exploded graph with the program state at each node, as interactive views beside
the code.

Its **Agent** mode answers questions about your code in your own words, such as
*why is there no warning in lookup_row?*, with a model of your choice. The agent
works from the project call graph and the analyzer's own runs, draws each step
it takes, and cites the steps in its answer: see [Ask the agent](#ask-the-agent).

![Agent mode: a question about lookup_row, the four steps the agent took and its answer, with step 2's cross-procedure CFG of lookup_row and row_of](docs/images/agent-mode.png)

*Agent mode on the demo. The steps are real clang results; the answer is from a
scripted stand-in for the model.*

Consult [Working over SSH](docs/features.md#working-over-ssh) if needed.

## Quickstart

Run everything on the machine that has your sources and clang (under
Remote-SSH: in a terminal of the Remote-SSH window). You need git, Node.js 20+,
clang 15 or newer, and [Bear](https://github.com/rizsotto/Bear) for the example.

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

2. Open `inflate.c`, put the cursor in `updatewindow` (line 368) and press
   `Ctrl+Alt+I` (`Cmd+Alt+I` on macOS). The panel opens on the file's call
   graph, with `updatewindow` selected:

   ![Call graph of inflate.c with updatewindow selected](docs/images/callgraph.png)

3. Open the **CFG** tab. Each block shows the variables live on entry (IN) and
   on exit (OUT). Click a block for its elements:

   ![CFG of updatewindow with block B15 selected](docs/images/cfg-liveness.png)

4. Open the **Dominators** tab for the dominator tree. The buttons above it
   switch to post-dominators, control dependencies and
   [data dependencies](docs/features.md#data-dependencies) with a backward
   slice per statement. Click a block for its elements:

   ![Dominator tree of updatewindow with block B9 selected](docs/images/dominators.png)

5. Open the **Exploded graph** tab. Type in the filter under the graph to find a
   node, and click it for its program points and program state:

   ![Exploded graph of updatewindow with node #1472 selected](docs/images/exploded-graph.png)

   A call the analyzer inlined is a green box, and a call it did not inline is
   an amber node, with the reason under **Calls**. This one is
   `delete_without_virtual_dtor` from the [C++ examples](examples/demo/README.md):

   ![Exploded graph of delete_without_virtual_dtor: Square::Square() is inlined, with Polygon::Polygon() inside it](docs/images/inlined-calls.png)

6. The **Options** tab shows the `compile_commands.json` in use and sets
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
More in [Compare values](docs/features.md#compare-values).

## Ask the agent

The panel's **Agent** mode (or **CSA Inspector: Ask the Agent**) answers a
question about the function at the cursor (*why is there no warning here?*,
*where does this call go?*) with a model of your choice: any OpenAI-compatible
API (OpenAI, DeepSeek, Kimi, a local server). It answers from the project call
graph and the analyzer's own runs, one numbered step at a time, draws each step
(the call graph, the caller's and callee's CFGs joined at the call, the path of
the taint over them, the run's warnings) and cites the steps. Asked to, it adds
a source, propagation, sanitizer or sink to the taint checker's rules and runs
it again: [docs/agent.md](docs/agent.md).

## Documentation

* [Features](docs/features.md): every view, per-file options and sharing them,
  notes, CTU, the project call graph, Remote-SSH, settings
* [The agent](docs/agent.md): questions answered from the call graph and
  analyzer runs, with the model API of your choice; its tools, sessions and
  command line
* [tools/compile-db](tools/compile-db/README.md): the compile command
  transformer and its rules
* [What the analyzer misses on C++](docs/cxx-gaps.md): exceptions, loops,
  containers, CTU imports and dropped reports, and how each one shows
* [Debug checker coverage](docs/debug-checkers.md): how each `debug.*` checker is
  shown
* [Architecture](docs/architecture.md): how the extension host, clang and the
  webview fit together
* [Development](docs/development.md): building, tests, fixtures, dump formats
