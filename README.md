# Clang Static Analyzer (CSA) Inspector

This project builds a VS Code extension to inspect the internal states of the
Clang Static Analyzer and its checkers, for security analysts or checker devs to better understand what is going on.
It statically analyzes your project and shows the call graph, the CFG with
liveness, the dominator trees with control and data dependencies, and the
exploded graph with the program state at each node, as interactive views beside
the code.

## Quickstart

Run everything on the machine that has your sources and clang (under
Remote-SSH: in a terminal of the Remote-SSH window). You need git, Node.js 20+
and clang 15 or newer. The example, FFmpeg, also needs gcc, make and
[Bear](https://github.com/rizsotto/Bear).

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

### 2. Get compile commands for FFmpeg

```sh
export PATH=~/extention-viewer-for-CSA/tools/compile-db:$PATH

git clone --depth 1 --branch n7.1 https://github.com/FFmpeg/FFmpeg ~/FFmpeg
cd ~/FFmpeg
./configure --disable-x86asm
bear --output raw_compile_commands.json -- make -j$(nproc)    # Bear 2.x: bear --cdb raw_compile_commands.json make -j$(nproc)
compiler_cmd_transformer.sh --compiler gcc raw_compile_commands.json --out new_compile_commands.json --check
```

`--disable-x86asm` leaves out the assembly, so you don't need nasm. Bear
records the build's commands. The transformer rewrites them for clang with the
rules of the compiler you name, says which flags it changed and why, and
`--check` compiles every file:

```
clang: /usr/bin/clang (Ubuntu clang version 18.1.3 (1ubuntu1)), found on PATH
2119 entries in, 2119 out; 2119 transformed for /usr/bin/clang.
Rules by toolchain: gcc for 2119 (gcc)
Changed by the rules:
  -Werror=format-security (2118): turns clang's own warnings into errors and stops the AST
  -Werror=implicit-function-declaration (2118): turns clang's own warnings into errors and stops the AST
  -Werror=missing-prototypes (2118): turns clang's own warnings into errors and stops the AST
  -Werror=return-type (2118): turns clang's own warnings into errors and stops the AST
  -Werror=vla (2118): turns clang's own warnings into errors and stops the AST
  -fdiagnostics-color=auto (2118): colored diagnostics can't be parsed
  -Wno-maybe-uninitialized (2118): gcc-only warning; clang warns that it doesn't know it (checked with clang 18)
Wrote new_compile_commands.json.
--check: all 2119 entries compile with /usr/bin/clang.
```

More in [tools/compile-db](tools/compile-db/README.md): other compilers, your
own rules, cross builds.

### 3. Use it on FFmpeg

1. Open `~/FFmpeg` in VS Code. Run **CSA Inspector: Use an Existing
   compile_commands.json…** from the Command Palette and pick
   `new_compile_commands.json`.

2. Start from the reports. Open `libavutil/mem.c` and click the checklist
   button in the editor's title bar, **Analyze This File (whole TU: reports)**:
   clang runs every function with the file's checkers, and the panel opens on
   the **Reports** tab. Pick a preset in the **Checkers** tab (here
   *Security*), save, and *Inspect* a report to open its function. **Analyze
   Project**, in the *CSA Reports* view of the Explorer or the panel's header,
   does every TU (FFmpeg has 2,119, so it takes a while) and lists the reports
   in that view: [Reports first](docs/features.md#reports-first-a-whole-tu-or-the-project).
   Each file runs with its own saved list, else the project's, else the
   `csaInspector.pathSensitiveCheckers` setting; a preset counts once it is
   saved. *Analyze ▾* and the Checkers tab say which:
   [Which checkers a project scan runs](docs/features.md#which-checkers-a-project-scan-runs).

   ![Analyze menu of FFmpeg's af_afwtdn.c: under Analyze project, the checkers setting (2 checkers) · 9 with their own list](docs/images/project-scan-menu.png)

   ![VS Code with FFmpeg's libavutil/mem.c open at av_strndup: the Analyze This File button in the editor's title bar with its tooltip, and the empty CSA Reports view in the Explorer with its Analyze Project and Analyze This File buttons](docs/images/analyze-buttons.png)

   ![Reports of mem.c with the Security preset: eight reports, each with its function and checker, the bug path of the memcpy overflow in av_strndup, and av_memcpy_backptr cut short by the block visit limit](docs/images/tu-reports.png)

3. Back in `mem.c`, put the cursor in `av_strndup` (line 284) and press
   `Ctrl+Alt+I` (`Cmd+Alt+I` on macOS). Without a C/C++ language extension,
   which tells VS Code where each function is, it asks which function to open.
   The panel opens on the file's call graph, with `av_strndup` selected:

   ![Call graph of mem.c with av_strndup selected: its callees memchr, av_realloc and memcpy](docs/images/callgraph.png)

4. Open the **CFG** tab. Each block shows the variables live on entry (IN) and
   on exit (OUT). Click a block for its elements:

   ![CFG of av_strndup with block B3 selected: the call to av_realloc, and the variables live before and after it](docs/images/cfg-liveness.png)

5. Open the **Dominators** tab for the dominator tree. The buttons above it
   switch to post-dominators, control dependencies and
   [data dependencies](docs/features.md#data-dependencies) with a backward
   slice per statement. Click a block for its elements:

   ![Dominator tree of av_strndup with block B3 selected](docs/images/dominators.png)

6. Open the **Exploded graph** tab. It is off by default (large functions make
   huge graphs): click *Generate for this function*. Type in the filter under
   the graph to find a node, and click it for its program points and program
   state. Here it is the node of the report: on the path the analyzer took,
   `memchr` finds no zero byte and `len` is `SIZE_MAX`, so `len + 1` wraps to
   0 and `memcpy` copies more than `av_realloc` allocated:

   ![Exploded graph of av_strndup with report node #490 selected: its constraints hold len at SIZE_MAX (18446744073709551615)](docs/images/exploded-graph.png)

   A call the analyzer inlined is a green box, and a call it did not inline is
   an amber node, with the reason under **Calls**. Here `av_realloc` is
   inlined, while `memchr` and `realloc` have no body in this file:

   ![Exploded graph of av_strndup: av_realloc is inlined, a green box labelled av_realloc() · mem.c:157, with its CallEnter node selected; under Calls, memchr and realloc are not inlined and memcpy is modeled](docs/images/inlined-calls.png)

7. The **Options** tab shows the `compile_commands.json` in use and sets
   analyzer options for the file or the project. *Export setup…* and *Import
   setup…* carry them to another project:

   ![Options tab of av_strndup: the scope, the compile_commands.json in use, and the Inlining options](docs/images/options.png)

8. Switch the panel to **Agent** to ask a model of your choice about the
   analysis (**Set up…** takes its API the first time). It reads the call
   graph and the saved reports and runs clang, and each of its steps opens on
   the right: [The agent](docs/agent.md). After
   *Analyze Project*, ask with the scope *Project*. The answer is laid out as
   the model wrote it, here a table with its counts lined up on the right:

   ![Agent mode on FFmpeg after Analyze Project, asked how many findings each checker has: step 1 reads the saved reports of 113 files, and the answer is a table of eight checkers with their counts, deadcode.DeadStores 24 first; on the right, the step lists the reports file by file](docs/images/agent-table.png)

If a view is empty or an error shows above the tabs, run **CSA Inspector: Check
Toolchain**.

## Compare analyzer options

An analyzer option decides how deep the analysis goes, and one value can leave
a bug in a blind spot without clang saying so. **Compare values** in the
Options tab runs a function once for each value of an option and puts the runs
side by side: exploded graph nodes, calls stepped into, reports.

`ipa` decides which calls the analyzer steps into. On `av_strndup`, `none`
steps into no call: the analyzer no longer knows how much `av_realloc`
allocated, and the `memcpy` overflow is gone. Every other value finds it:

![Compare values of ipa on av_strndup: none has 194 fewer nodes, steps into no call and loses the memcpy overflow; basic-inlining, inlining, dynamic and dynamic-bifurcate, the current value, all report it](docs/images/compare-values.png)

The **Exploded graph** tab names the call that was left out and the option that
changes it: [Calls that were not inlined](docs/features.md#calls-that-were-not-inlined).
The same comparison runs on a whole TU, or, opt-in and bounded, on TUs of the
project, to see what a strategy (CTU, inlining, budgets, a checker preset) does
to the reports. `ipa=none` on `libavfilter/af_arnndn.c` loses five of its six
reports, and the budget cuts 19 more functions short:

![Compare values on the whole TU of af_arnndn.c: ipa none loses five of six reports and 19 more functions are cut short by the budget; basic-inlining and inlining match the baseline dynamic-bifurcate](docs/images/compare-tu.png)

More in [Compare values](docs/features.md#compare-values).

## Documentation

* [Features](docs/features.md): every view, per-file options and sharing them,
  notes, CTU, the project call graph, Remote-SSH, settings
* [The agent](docs/agent.md): questions answered from the call graph, the
  saved reports of a TU or the project, and analyzer runs, with the model API
  of your choice; its tools, sessions and command line
* [tools/compile-db](tools/compile-db/README.md): the compile command
  transformer and its rules
* [The demo project](examples/demo/README.md): small C and C++ files with known
  analyzer findings: CTU, loops, Z3, taint and the C++ the analyzer stops
  short on
* [What the analyzer misses on C++](docs/cxx-gaps.md): exceptions, loops,
  containers, CTU imports and dropped reports, and how each one shows
* [Debug checker coverage](docs/debug-checkers.md): how each `debug.*` checker is
  shown
* [Architecture](docs/architecture.md): how the extension host, clang and the
  webview fit together
* [Development](docs/development.md): building, tests, fixtures, dump formats
