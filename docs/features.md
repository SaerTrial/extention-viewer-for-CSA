# Features

* [Opening a translation unit](#opening-a-translation-unit)
* [Reports first: a whole TU, or the project](#reports-first-a-whole-tu-or-the-project)
* [Views](#views)
* [Understanding what a checker does](#understanding-what-a-checker-does)
* [Re-running and comparing](#re-running-and-comparing)
* [Notes on nodes](#notes-on-nodes)
* [Analyzer options per file](#analyzer-options-per-file)
* [Cross translation unit (CTU) analysis](#cross-translation-unit-ctu-analysis)
* [Project call graph](#project-call-graph)
* [The agent](#the-agent)
* [Working over SSH](#working-over-ssh)
* [Which clang](#which-clang)
* [Settings](#settings)

How each `debug.*` checker is shown is in [debug-checkers.md](debug-checkers.md).
[examples/demo](../examples/demo/README.md) is a small project with one example
per view (a leak, a use after free, a bug only CTU finds, taint, a loop that runs
out of budget).

## Opening a translation unit

The extension reads `compile_commands.json` from `csaInspector.compileCommandsPath`,
or `compileCommands` in `.vscode/csa-inspector.json`, or else from the workspace root, `build/`, `out/` or `cmake-build-debug/`. Each
file is analyzed with its own compile command: defines, include paths, `-std`,
target and so on. A file with no entry is analyzed with no flags, and the
Options tab says so.

| Command | |
| --- | --- |
| **CSA Inspector: Open Translation Unit from compile_commands.json…** | pick a TU and open its [reports](#reports-first-a-whole-tu-or-the-project) |
| **CSA Inspector: Analyze This File (whole TU: reports)** (editor context menu) | every function of the current file with its checkers: the [reports](#reports-first-a-whole-tu-or-the-project), then a function |
| **CSA Inspector: Analyze Project (every TU in compile_commands.json)** | every TU, or the new and changed ones, or a folder's, into the [CSA Reports view](#the-project-the-csa-reports-view) |
| **CSA Inspector: Show Call Graph of File** | the call graph of the current file (and its reports) |
| **CSA Inspector: Inspect Function at Cursor** (`Cmd+Alt+I` / `Ctrl+Alt+I`, editor context menu) | all views of the function around the cursor |
| **CSA Inspector: Inspect Function…** | pick from the functions the analyzer would analyze |
| **CSA Inspector: Use an Existing compile_commands.json…** | pick one: a transformed one, CMake's, CI's, another machine's |
| **CSA Inspector: Export Option Setup…** / **Import Option Setup…** | [share analyzer options](#sharing-a-setup) between projects and people |

In the panel, the header's **Analyze ▾** menu has the same: *Pick function…*,
*Analyze TU* (while it shows a function), *Analyze project* and *Open TU…*.
*↻ Re-run* stays next to it.

![The header of oggparsetheora.c's theora_header in FFmpeg: the Analyze menu open on Pick function…, Analyze TU, Analyze project and Open TU…, with Re-run next to it](images/analyze-menu.png)

The panel opens as a tab in the editor group of the code. Drag its tab to
another editor group and it stays there: another function, a re-run or a new
option never moves it, and a new panel opens in the group the last one was in,
also after the window was reloaded.

## Reports first: a whole TU, or the project

In a large project (FFmpeg, the kernel) a TU has hundreds of functions, and
opening them one by one to find the one with a report takes long. So the
Inspector starts from what the checkers report, for a file or for the whole
project, and a function comes after.

### A whole TU

**Analyze This File (whole TU: reports)**, the checklist button in the editor's
title bar (also in the editor's context menu, the *CSA Reports* view and the
panel before anything is open), or *Analyze ▾ → Analyze TU* in the panel's header
while it shows a function, runs clang once on the file with its checkers (the [Checkers tab](#understanding-what-a-checker-does),
every function, no exploded graph), and the panel opens on the **Reports** tab:
each report with its location, its function, its checker and its bug path. The
header counts them (*8 reports in 44 functions*), and the Problems view gets
them too. *Open Translation Unit from compile_commands.json…* opens a TU this
way.

![VS Code with FFmpeg's libavutil/mem.c open at av_strndup: the Analyze This File button in the editor's title bar with its tooltip, and the empty CSA Reports view in the Explorer with its Analyze Project and Analyze This File buttons](images/analyze-buttons.png)

![Reports of FFmpeg's mem.c with the Security preset: eight, among them a memcpy overflow in av_strndup and out of bound accesses in fill16, fill24 and fill32, inlined into av_memcpy_backptr; the side pane has the bug path of the overflow and Inspect av_strndup; under the table, av_memcpy_backptr is cut short by the block visit limit](images/tu-reports.png)

*Inspect* (or a double-click on the row) opens the function in the Inspector
with that report selected: its CFG, liveness and dominators, and the exploded
graph [on request](#exploded-graph). It opens the function the analysis
*starts* in. A bug inside a function clang inlined is reported in the callee,
but the callee is not analyzed again on its own, so its own analysis would not
find the path: *fill16 ← av_memcpy_backptr* says the bug is in `fill16`,
reached from `av_memcpy_backptr`, and *Inspect* opens `av_memcpy_backptr`.

A message over 40 words or 300 characters is folded to its first sentence, with
*more* to show the rest and *less* to fold it again: in the table, in the side
pane's heading, in the bug path and in Agent mode. `optin.performance.Padding`,
for example, lists every field of the struct in its optimal order.

![The reports of FFmpeg's oggparsetheora.c with optin.performance.Padding: the message of the padding report folded to "Excessive padding in 'struct FFStream' (33 padding bytes, where 1 is optimal)." with more, in the table, the side pane's heading and the bug path](images/long-message.png)

Under the reports, *Functions cut short by the budget* lists the functions
`debug.Stats` says the analyzer gave up on (`max-nodes`, the block visit limit).
*Not reached* is the column that counts. The functions with CFG blocks the
analysis never reached come first, in the warning color: a bug in that code goes
unreported. A function that reached every block only lost paths, such as one
more pass around a loop, and its reports stand. When code goes unreached, the
note under the title offers `widen-loops`: once a path has gone around a loop
`-analyzer-max-loop` times, clang goes on past the loop, with what the loop
changes unknown, instead of dropping the path. That reaches the code after a
loop that always runs longer than the limit, and saves the nodes more passes
would take. On FFmpeg's `af_afftdn.c` with CTU on it leaves 3 of 249 blocks
unreached instead of 162 of 333, and finds one more report; on the 90
`libavfilter/af_*.c`, 3 more reports and a quarter fewer blocks missed, for 17%
more time. It can add false positives, since the values a loop changes become
unknown. Raising `-analyzer-max-loop` instead helps little: clang widens a loop
only after that many passes, and spends `max-nodes` on them.

![The functions of af_afftdn.c cut short with -analyzer-max-loop 20: the three that never reached part of their code first, the note naming them and offering widen-loops, the five that reached every block below](images/budget-cut.png)

The call graph of the TU shows at once; the reports follow when clang is done,
which for a large TU takes a while (FFmpeg's `libavfilter/avfiltergraph.c`: 13 s
with clang's defaults).

clang writes the reports of a TU when it is done with every function, so a run
that stops early has none. The panel then says why, above the tabs and in the
Reports tab, with *TU analysis failed* in the header, and the CSA Reports view
puts the reason on the TU's row:

* *clang did not finish within 600 s (csaInspector.tuTimeoutSeconds): it was
  still analyzing process_command, which had taken about 598 s of it*: the time
  limit of a whole TU (a run of one function has `csaInspector.timeoutSeconds`).
  It also names what lets a run go on that long: `max-nodes` at 0, which clang
  takes as no limit at all, `max-nodes` or `-analyzer-max-loop` above their
  defaults, Z3 as the file's solver, CTU. *Change the time limit* opens the
  limits in the Options tab. With `max-nodes` at 0 no time limit may be enough:
  the panel says so, and *Open max-nodes* shows that option, in the scope that
  sets it;
* *clang crashed while analyzing activate (in filter_samples, at
  af_crossfeed.c:127:5)*: from clang's crash report, which is in the Raw tab;
* *clang was killed by SIGKILL while analyzing …*: the system stopped it,
  often for lack of memory, with the same budget that lets the graph grow
  (`SIGSEGV` with no crash report: a stack overflow);
* the error clang printed (the file does not compile here, a bad option), or
  its exit code.

![af_afftdn.c of FFmpeg with max-nodes 0, -analyzer-max-loop 20 and CTU, stopped by a 20 s limit: TU analysis failed in the header, the reason above the tabs with Open max-nodes, and in the Reports tab](images/tu-failed.png)

### The project: the CSA Reports view

**Analyze Project** (the run-all button of the *CSA Reports* view, its
*Analyze Project* button while it is empty, or *Analyze ▾ → Analyze project* in
the panel's header) runs the same on every TU of `compile_commands.json`, as
many at a time as the machine has CPUs (`csaInspector.projectJobs`), each with
its own file's options and checkers. It asks which TUs: every file, the files
that are new or changed since their last run (source, checkers or options), or
the files under the active editor's folder. A notification counts the TUs done,
the reports and the failures, with *Cancel*. Once a TU has run 30 s, and always
when no TU is left to start, it also names the TU the run waits for: how long it
has run, the time limit (`csaInspector.tuTimeoutSeconds`), and its own settings
that keep it going, such as *max-nodes 0*:
*2164/2165 · 1191 reports · 3 failed · waiting for utils.c, 18 min so far (limit
20 min; max-nodes 0; -analyzer-max-loop 10)*. A file with no node budget
(`max-nodes` 0) runs until the time limit stops it, so the TU picker warns about
such files before the run, and picking the warning opens
`.vscode/csa-inspector.json`. The end message names the TUs the time limit
stopped, and the CSA Inspector output lists the slowest ones. The CSA Reports
view takes each TU's reports within 3 s of its end.

#### Which checkers a project scan runs

Each file runs with the first of:

1. its own list (Checkers tab, *Save for this file & re-run*);
2. the project defaults (*Save for the project & re-run*, `defaults.checkers`
   in `.vscode/csa-inspector.json`);
3. `csaInspector.pathSensitiveCheckers` (`core, debug.ExprInspection` out of the box).

`debug.Stats` is added to every run (`csaInspector.collectStats`), and clang's
default checkers run as well. A preset picked in the Checkers tab changes
nothing until it is saved; the tab says so while the list is not saved.

This is said before the run starts: each choice of the TU picker has a line
like *Checkers: the checkers setting (2 checkers) for 2156 files, their own
list for 9 + debug.Stats* (FFmpeg, where nine files had a list of their own and
no project defaults were saved), and *Show the checkers…* lists every list in
full, with the files that use it. The notification's title, the end message
and the CSA Inspector output say it again, and each TU in the CSA Reports view
says in its tooltip where its checkers came from. In the panel, *Analyze ▾*
names the shared list under *Analyze project*, and the Checkers tab ends with
**In a project scan**: where this file's checkers come from, the list every
other file shares, and the files with their own list, folded behind a count.

![The Checkers tab of FFmpeg's af_afwtdn.c with the Clang defaults preset picked and not saved: a warning that this file and Analyze project still run with the saved list, then In a project scan: this file and every file without its own list run with csaInspector.pathSensitiveCheckers (core, debug.ExprInspection), and 9 files have their own list, unfolded](images/project-scan-checkers.png) The 32 `libavfilter/af_a*.c` and
`avfiltergraph.c` of FFmpeg take 20 s on 4 CPUs.

The reports go to the **CSA Reports** view in the Explorer: one row per TU (its
count, or why clang failed on it), then its reports. Click a report to go to its
line; its ▶ (*Inspect Function*) opens the function its analysis starts in, and
a TU's *Open TU in the Inspector* opens its reports in the panel. The view's
toolbar runs *Analyze Project*, groups the reports by file or by checker, and
filters them by checker. Each TU the panel analyzes as a whole lands there too.

The results are kept in `.vscode/csa-inspector-reports.json`, so they are there
after a reload, and *New or changed files* skips what is up to date. The
[agent](agent.md#reports-of-a-whole-tu-and-of-the-project) reads them too: ask
it about the TU on screen, or the project, and it starts from these reports
(its own *analyze_tu* runs land here as well).

### Making compile_commands.json

Make it where the project builds, the way it builds:

* **make, autotools, scripts:** run the build under
  [Bear](https://github.com/rizsotto/Bear): `bear -- make -B` (Bear 3 and 4;
  Bear 2: `bear make -B`). Bear records only the compiler calls that run, so
  rebuild everything. `--output FILE` (Bear 2: `--cdb FILE`) names the file.
* **CMake:** configure with `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON`; `build/` is
  searched on its own.
* **Any other recorder** (compiledb, a build wrapper, CI): its file works the
  same way.

For a gcc or cross gcc build, transform it for your clang with
[tools/compile-db/compiler_cmd_transformer.sh](../tools/compile-db/README.md)
(`compiler_cmd_transformer.sh --compiler gcc raw_compile_commands.json --out
new_compile_commands.json --check`), then run *Use an Existing
compile_commands.json…* and pick the result. When none is
found, the error offers the same command, and the Options tab has it as a link
(*Import…*) next to the path in use.

The command lists the files named `*compile_commands*.json` in the workspace,
nearest first, with *Browse…* for one that is elsewhere. An open panel re-runs
with the one you pick, and its change bar names it.

*Use an Existing compile_commands.json…* checks the file. If it was made under
another path (a CI runner, a container, another machine) and the same sources
are in the workspace folder, it offers a copy with the paths moved, written to
`.vscode/compile_commands.json`. The file is then saved as `compileCommands` in
`.vscode/csa-inspector.json` (or in `csaInspector.compileCommandsPath`, if you
set that), unless it is where the extension looks anyway. A message says how
many files it has, their compilers, the flags left out, and any directory
missing on this machine.

### gcc builds and cross compilers

A gcc build's commands are gcc's: flags such as `-fconserve-stack`,
`-mindirect-branch=thunk-extern` or `-fplugin=` make clang stop or load the wrong
thing, and `-Werror` turns clang's own warnings into errors. The
[transformer](../tools/compile-db/README.md) writes a copy your clang takes as it
is: it applies your own rules (`--rules`, to delete, replace or add flags) and
the checked-in ones for the command's toolchain
([tools/compile-db/rules/](../tools/compile-db/rules), one file per toolchain
such as gcc, and one for every compiler), asks
`clang --analyze -###` about the rest, and for a cross gcc adds its target,
sysroot and include directories. `--check` then compiles every entry.

For a database that wasn't transformed, the extension does the same at each run,
except for the cross compiler's sysroot and headers (it adds only `--target=`
from the compiler's name, e.g. `arm-none-eabi-gcc`):

* the compiler, launchers (`ccache`, `sccache`, `distcc`, `icecc`), other inputs,
  `-c`, `-o`, dependency-file and linker flags are taken out;
* the rules apply;
* `clang --analyze -###` with what is left (about 25 ms, cached) names the flags
  this clang rejects, and they are left out.

The Options tab shows what was left out or added.

## Views

Every graph pans by dragging and zooms with the mouse wheel. A click on a node
selects it, and the side panel shows it; a click on empty space clears the
selection, and the side panel goes back to its description and colour key.
Graph layout runs in the panel (Graphviz WebAssembly), not on the machine that
runs clang.

Drag the bar between a graph and its side panel, or above the exploded graph's
node list, to resize them; double-click the bar to hide or show the panel. ⤢ in
the graph's toolbar shows the graph alone. The mirror of it is the expand button
at the top right of the side panel, on every tab with one (Call graph, CFG,
Dominators, Exploded graph, Reports, Checkers, Debug checkers) and on the step
pane of [Agent mode](agent.md#asking): the side panel takes the whole tab, so
long function and checker names show in full, and a second click brings the
left pane back. Sizes, and which pane has the tab, are
kept per tab, across windows.

![Checkers tab of lookup_row with the side pane expanded to the whole tab: each taint step and its reason on one line, and the button to bring the left pane back at the top right](images/side-expand-after.png)

### While clang runs

All clang runs of a function start at once. The CFG, Liveness and Dominators
tabs show as soon as their dumps are in. The exploded graph, the reports and the
checker timelines follow when the path-sensitive run ends; their tabs read *…*
until then, and zoom and selection stay as they are when the rest arrives. A
re-run of the function on screen keeps its views until the new ones are
complete.

A file's call graph shows at once too. Then clang analyzes every function of the
file with its checkers for the [reports](#a-whole-tu); the header reads
*analyzing the TU…* and the Reports tab *…* meanwhile. With CTU on, the same run
says what CTU could not import.

A bar at the bottom of the panel names the step that is running and how long
it has taken, with *Cancel*. A run of more than 1.5 s also shows as a notification at
the bottom right, with the same step and *Cancel*. Reading a very large
exploded graph shows how far it is. Cancel stops clang, and so does opening
another function or closing the panel.

![The CFG is up while the exploded graph is still running](images/progress.png)

### Call graph

`debug.DumpCallGraph` for the whole TU. Click a function to open it: the header
and the tabs become its own, the side panel lists its callers and callees, and
the graph stays where it is, with the open function filled yellow. Double-click
goes straight to its CFG. Its name, in the side panel and in the header, jumps
to its definition. Dashed nodes have no body in this TU: a click only selects
them, and a double-click opens the function in the file of the project that has
its body (see [Project call graph](#project-call-graph)). An overloaded name is
opened from the *Overloads* list in the side panel.

The graph shows the functions of your code (the file and its own headers) and
what they call directly. What library code calls inside itself is left out: a
C++ file that includes the standard library has hundreds of such functions.
*library internals (N functions)* draws them too, and so does picking one from
a function's *Callees* list.

A function defined in a header (an inline method, for example) is listed with
the file's own functions and has every view. Its title says which header it is
in, and its exploded graph run adds `-analyzer-opt-analyze-headers`: without it
clang runs no path-sensitive analysis on a header's functions. Functions of
system headers are not listed.

### CFG

`debug.DumpCFG`, one table per block: elements, terminator (yellow), and with
*show liveness in blocks* (on by default) the live variables on entry (IN) on top
and on exit (OUT) below. Click a block for its elements, predecessors and successors, live
variables, live expressions, immediate (post-)dominator and control
dependencies. Block links in the side panel move around the graph. Dashed grey
edges are edges clang pruned as never taken (`if (0)`).

Blocks no path of the exploded graph entered are dashed and grey, and the
toolbar counts them (*3 blocks not reached*, click to go through them; the
header badge leads here too). They are the blocks `debug.Stats` counts. Each
says what kept the analysis out:

* *The paths toward it end in B5: throw*, with links to the block and to the
  node where the path ends (see [Where a path ends](#where-a-path-ends));
* *Branch B3 → B1 never taken*: the condition did not hold on any explored path;
* *No path from the entry in clang's CFG*: a `catch` block (the CFG has no edge
  from a throwing call to its handler), or a branch clang pruned as constant;
* *Not reached before the node budget ran out* (`max-nodes`).

A block where a path was given up has an orange border and lists those paths.
With *only paths to reports* the graph has no other paths, and coverage is not
shown.

### Liveness

Live variables as a backward dataflow problem:

```
OUT[B] = ∪ IN[S] for S ∈ succ(B)        IN[B] = use[B] ∪ (OUT[B] − def[B])
```

The table has one row per block: IN, use, def and OUT. Clang prints only OUT
(`debug.DumpLiveVars`). IN, use and def are derived from the CFG with the rules of
clang's `LiveVariables` in the analyzer's kill-at-assignment mode:

* a declaration or `x = …` / `x op= …` kills `x`, unless `x` is a reference;
* any other reference to `x` uses it, and `++x` / `--x` only use it;
* an implicit destructor uses its object;
* globals and static locals are never tracked (always live).

use is what a block reads before writing it; def is everything it writes. Each
block's derived IN is checked against clang: the successors' IN must add up to
clang's OUT, and ⚠ marks any block where it doesn't.

Click a block (▸) to see its statements with the live set between them, as in a
textbook: `{…}` lines are the live sets, and each statement shows what it uses
(green) and defines (red). Statements that span blocks (`a && b`, `?:`, the
comma operator) are shown as parts (⋯) of the whole statement, and a branch
condition is shown in italics. Live expressions (`debug.DumpLiveExprs`) are
listed below the table.

![Liveness table of zlib's updatewindow: IN, use, def and OUT per block](images/liveness.png)

### Dominators

`debug.DumpDominators`, `debug.DumpPostDominators` and
`debug.DumpControlDependencies` as trees. Click a block, then *Show in CFG*.
The side panel has a legend for the view on screen:

| View | An edge A → B says |
|---|---|
| Dominators | A is B's immediate dominator: the closest block that every path from ENTRY to B goes through. The blocks above B in the tree are all its dominators |
| Post-dominators | A is B's immediate post-dominator: the closest block that every path from B to EXIT goes through |
| Control dependencies (dashed) | B is control dependent on A: A's terminator decides whether B runs. Clang lists the indirect ones too (what decides A also decides B). Blocks without a control dependency are not drawn, nor is a loop condition's dependency on itself |

If clang crashes while it prints a tree (clang 18 does on the dominators of
zlib's `inflate`), the tab shows what was printed and says it is incomplete.

![Dominator tree of av_strndup in FFmpeg's mem.c with block B3 selected, its elements in the side pane](images/dominators.png)

#### Data dependencies

Clang dumps control dependencies but not data dependencies, so the fourth view
derives them from the CFG as reaching definitions, per statement:

```
IN[B] = ∪ OUT[P] for P ∈ pred(B)        OUT[B] = gen[B] ∪ (IN[B] − kill[B])
```

The graph has a node per statement, in its block, and an edge from each
definition of a variable to every statement that reads it. Click a statement
for what it reads, what reads it, and its **backward slice**: the statements
its values come from, and with *control dependencies* ticked, the conditions
that decide whether those run. The rest of the graph is dimmed. *Show in CFG*
goes to the statement's block.

![Data dependencies of a function: the backward slice of its return statement](images/data-deps.png)

| On an edge | The definition writes |
|---|---|
| `x` | the whole variable: a declaration, `x = …`, `x op= …`, `++x`. It replaces the earlier definitions |
| `x[]`, `x.f`, `p->f`, `*p` | one element, one field, or what the pointer points to. Earlier definitions still reach. Fields are told apart by name (`p->a = 1` does not reach a read of `p->b`), elements are not |
| `x()` | maybe: a call got `&x`, the array, a pointer or non-const reference to it, or is a non-const method of `x` |
| `[&x]` | maybe: a lambda captured `x` by reference |
| dotted, no label | not a variable: an operand evaluated in another block (`?:`, `&&`, `\|\|`) |
| dashed | a control dependency, from a condition to a block it decides |
| orange, *no value yet* | the variable was declared without a value, and on some path nothing was written into it (or into the field read) before this read. `f(&x)` counts as a write |

Followed: parameters and local variables, by name. A reference bound in the
function (`T &r = x;`, the `auto &e` of a range-for) stands for what it is
bound to. Reading a pointer (`p + 1`, `p = q`) does not depend on writes to what
it points to; `*p`, `p[i]`, `p->f` and `f(p)` do.

Not followed: writes through another pointer to the same object, globals,
fields of `this`, and what a callee does beyond "may write". When a statement
reads a variable that has an alias (`&x` stored, `p = arr`, `[&x]`), the side
panel names the statement that made it. Statements in a block no path reaches
(`if (0)`) are dashed and have no definitions. This view is static and per
function: the values on one path are in the exploded graph.

A function with more than 150 statements or 500 edges (zlib's `inflate` has
713 statements) is not drawn whole. The tab lists its statements, with a
filter, and draws the slice of the one you pick.

### Exploded graph

`-analyzer-dump-egraph` from the path-sensitive run. It is **off by default**:
on a large function the dump is slow and huge, or the node budget cuts it
short, and the CFG, liveness and the reports don't need it. The function is
still analyzed with its checkers, so the Reports tab and `debug.Stats` are
there, and the tab reads *Exploded graph (off)*. In the tab, *Generate for this
function* re-runs it with the graph (and its re-runs keep it), and *Always
generate* turns `csaInspector.generateExplodedGraph` on; the tab's *generate for
every function* box turns it off again. The checker timelines, taint steps,
block coverage, calls not inlined and the Z3 tools come from the graph.

![The Exploded graph tab of fill_buffer with the graph off: the reports and debug.Stats are in, Generate for this function and Always generate](images/egraph-off.png)

The tab title has no node count; the Reports tab counts the reports.

Click a node to see its Click a node to see its
program points and the full program state (store, environment, constraints,
dynamic types, checker data) as a collapsible tree. A row in the node list
selects its node and centers it; double-clicking a node in the graph also jumps
to the source location, and so does each program point's location in the side
panel. *Path from root* highlights how the analyzer got there: the shortest
path, the one a bug report takes. *only paths to reports* re-runs with
`-trim-egraph`. The statement's own text is bold, in the
node labels, the node list and the side panel: `PostStmt CXXNewExpr:` **`new Derived`**.

A node's fill says what it is, also when the graph is zoomed out. The side
panel has the key while no node is selected:

| Fill | The node |
| --- | --- |
| grey | is a sink: the path ends there |
| green | is inside an inlined call |
| amber | is a call that was not inlined |
| red | carries a bug report of the focus checker |

Green and amber are the colours of the *inlined* and *not inlined* tags in the
Calls list. A shaded green box around nodes is one inlined call, see below.

#### Focus checker

With many checkers on, a graph has reports of all of them. So no node is red
until you pick a *Focus checker*, and then only that checker's reports are:

* The list has every checker that acted in this graph, the ones with reports
  first: `unix.Malloc (2⚠)`, `unix.DynamicMemoryModeling (1⚠ 4● 4◆)`.
  A checker's report nodes are red, the nodes where it made a transition have a
  blue border (●), and the ones where its own state changed are purple (◆).
* A report is under the name clang prints in the warning and under the name in
  the node's tag. For a checker with a modeling part these differ:
  `unix.Malloc` reports on nodes that `unix.DynamicMemoryModeling` made.
* *Report nodes* lists every node with a bug report, the focus checker's first.
  Choosing one makes its checker the focus, selects the node and highlights its
  path from the root. *Show in exploded graph* in the Reports tab does the same.
* *only focused*, next to the node list's filter, keeps the nodes the focus
  checker marked.

#### Inlined calls

The graph starts in the function you picked and goes into every call the
analyzer inlined:

* The nodes of an inlined call are green and sit in a green box labelled with
  the callee and where its body is (`geo::scale()  ·  cxx_util.cpp:6`). Calls
  made inside it nest, each box a shade darker. A box is one stack frame: one
  call site in one caller frame.
* A box with an orange border, marked **CTU**, is a call whose body came from
  another translation unit's AST. Without CTU that call is not inlined at all.
* The node of a call that was not inlined is amber.
* The side panel shows the **call stack** of the selected node: each frame with
  its call site and its body, both links, in whatever file they are.
* **Calls**, next to *Nodes* under the graph, lists every call of the graph and
  what the analyzer did with it: *inlined* (click for its `CallEnter` node),
  *not inlined* (evaluated conservatively: the result is a fresh symbol and what
  the call could reach is invalidated; click for that node), or *modeled* (a
  checker or the engine evaluated it). The filter keeps the inlined ones, the
  ones that were not, or the ones CTU brought in.

![Exploded graph of av_strndup in FFmpeg's mem.c: av_realloc is inlined, a green box labelled av_realloc() · mem.c:157, with its CallEnter node selected and the call stack in the side pane; under Calls, memchr and realloc are not inlined, with the reason, and memcpy is modeled](images/inlined-calls.png)

One call can be both. With CTU, a callee in another file that is larger than
`ipa-always-inline-size` is evaluated conservatively in the first phase and
inlined in the second (`ctu-phase1-inlining`), so the graph has both paths. A
virtual call whose dynamic type is not known is split the same way
(`ipa=dynamic-bifurcate`).

#### Calls that were not inlined

A call the analyzer did not inline is where it stops knowing: the result is a
fresh symbol, and everything the call could reach is invalidated. The toolbar
counts them (*3 calls not inlined*, click for the list), each row of *Calls*
says why, and so does the side panel of the node after such a call. Where an
analyzer option changes it, a *Set option=value* button saves the option for
this file and re-runs.

| Reason | What you see | Changes it |
| --- | --- | --- |
| The body is in another file and CTU is off | *its body is in lib.cpp; CTU is off for this file* | *Set* turns CTU on for this file |
| No body in this file, no CTU index | *no body found in this file's functions* | *Build CTU index* |
| No body in this file or the index, and the project has files the index was built without | *the index was built without 10 files that compile_commands.json has now* | *Build CTU index* |
| CTU's importer can't import the body | *CTU could not import its body from lib.cpp: clang's ASTImporter doesn't support CXXParenListInitExpr*, with the place | nothing in the options: a newer clang, or different code |
| The other file is compiled with another C++ standard, as C instead of C++, or for another target | *old.cpp is compiled with -std=c++14, this file with -std=c++20* | compile both the same way; clang says nothing about this |
| CTU already loaded as many other files as it may | *its body is in stage9.cpp, which CTU did not load: it had already loaded 8 translation units, the limit (ctu-import-cpp-threshold=8)* | *Set* raises `ctu-import-cpp-threshold` (C: `ctu-import-threshold`) |
| A method of a standard container | *not inlined while c++-container-inlining=false* | `c++-container-inlining=true` |
| A variadic function | *the analyzer never inlines a variadic function* | nothing |
| A call through a pointer with an unknown target | *its target is not known on this path* | nothing |
| A constructor or destructor of an object the analyzer did not model | *inlined only for an object the analyzer modeled* | nothing |
| Has a body, still not inlined | *probably an inlining limit* (size, stack depth, how often) | `max-inlinable-size`, `-analyzer-inline-max-stack-depth` |

Reasons worded with *probably* are what is left after the checks that can be
made from outside the analyzer: clang doesn't say why it did not inline a
call. Calls that are only informative are grey: the ones inlined on another
path, `operator new`, compiler builtins. *never inlined* in the filter leaves
those out.

#### Where a path ends

A sink node says why the path stops, under *Path ends here*. Orange is a path
the analyzer gave up on; the toolbar counts those (*paths cut short*, click to
go through them):

| The path ends at | Because | Changes it |
| --- | --- | --- |
| `throw` | exceptions are not modeled, and no path enters a `catch` block | nothing |
| `typeid`, `noexcept(e)`, `co_await`, `__try`, an OpenMP directive | the engine has no transfer function for the statement | nothing |
| the entrance of a block, tagged *Block count exceeded* | the block was entered more than `-analyzer-max-loop` times (4) on this path; inside an inlined call, the call is then evaluated again without inlining | *Set unroll-loops=true*, *Set widen-loops=true*, *Set -analyzer-max-loop 8* (twice the limit) |

Grey is the analyzer working as intended: a report, a call that does not
return, the null half of a pointer nothing is known about (dropped without a
report), a checker's own sink.

#### Reports found but not emitted

When clang printed no warning for a node's report, the header
and the toolbar say so (*1 report not emitted*), the node says why under
*Report not emitted*, and the Reports tab lists it under *Found but not
emitted*:

* *The error is inside std::…*: clang drops reports located in `std::`
  (*Set suppress-c++-stdlib=false*).
* *Probably dropped by clang's NoStoreFuncVisitor*: the path ran through an
  inlined system-header function that has a branch and did not write the
  tracked variable. A null dereference after `std::make_shared` goes this way.
  For `std::` callees there is *Set c++-stdlib-inlining=false*, unless the
  report is in code the library calls back (the lambda in a `std::function`):
  that option would take the call away, so the node says no option keeps it.
* Otherwise another report visitor dropped it. Two can be turned off, and the
  node offers both: *Set suppress-null-return-paths=false* (a null an inlined
  function returned) and *Set suppress-inlined-defensive-checks=false* (a null
  an inlined function checked for). Suppressions stack: `*p` on an empty
  `std::unique_ptr` with libstdc++ needs `suppress-c++-stdlib=false`, and on the
  re-run the node asks for `suppress-null-return-paths=false`.
* With `crosscheck-with-z3=true` it can also be Z3 that dropped it. The node
  then offers *Set crosscheck-with-z3=false* first, and its
  [*Z3 crosscheck*](#z3-crosscheck) says whether it was Z3.

A system header is a file under an `-isystem` directory of the compile
command, or outside both the workspace and the compile directory. A warning on
another line can still belong to a node (a leak is reported where the path
ends): then nothing is flagged.

[What the analyzer misses on C++](cxx-gaps.md) has these and the calls that
are not inlined in one list, with an example each.

#### Z3 crosscheck

With `crosscheck-with-z3=true` clang explores as always, with the range solver.
Z3 only sees a path when a report is built: after the other report visitors,
one more walks from the report node back to the root, keeps the ranges it
meets, and asks Z3 once whether they can all hold. If they cannot, the path is
infeasible and the report is dropped.

*Z3 crosscheck* on a report node replays that walk from the dump, with the
option on or off:

![Z3 crosscheck of the division in z3_refined: the walk keeps two ranges at one node, and Z3 says they cannot both hold](images/z3-crosscheck.png)

* The bug path has a red border: the shortest path to the report, as clang
  picks it. The part the walk has not come to yet is dashed, and a node where a
  range is kept has a teal border.
* *Next step* and *Prev step* go through the stops: the report node, each node
  where a range is kept, each node where an older range of a kept symbol is
  skipped, and the root. A click on any other node of the path shows its ranges
  too, each *kept* (with the node since which the symbol has had it),
  *already kept* or *skipped*.
* The first range the walk meets for a symbol is kept, so the one nearest to the
  report wins. In `z3_refined`, `x` is `[11, 2147483647]` after `x > 10` and
  `[11, 19]` after `x < 20`: the query gets `[11, 19]`.
* A symbol that is dead at the report node has no range there. In `z3_refuted`
  the report node has none at all, and the walk finds both further back.
* *Query so far* fills up as the walk goes back. At the root it is what Z3
  gets: one range per symbol, and all must hold.
* A bug can have several report nodes: the same checker at the same place,
  reached with different states. The walk says which one this is. clang tries
  them shortest path first, and stops at the first one Z3 accepts.

*Check with Z3* asks clang for the verdict. It analyzes the function again
without and with the crosscheck (the run on screen is one of the two) and
compares the report's warning:

| Verdict | The runs | Meaning |
| --- | --- | --- |
| *Satisfiable* | a warning with Z3 | Z3 keeps the report |
| *Not satisfiable* | a warning without Z3, none with it, whatever its limits | the ranges cannot hold together: the path is infeasible |
| *Out of budget* | no warning with Z3, a warning with its limits lifted | Z3 had no answer in time, and clang drops the report without a proof |
| *Not reached* | no warning without Z3 either | another report visitor dropped it first |
| *No Z3* | clang stops with *LLVM was not compiled with Z3 support* | this clang was built without Z3 |

*Not satisfiable* with the option off offers *Set crosscheck-with-z3=true*, to
see clang drop the report. *Out of budget* with it on offers *Lift the limits*.

Clang 19 gives a query 300 ms and an rlimit of 400'000
(`crosscheck-with-z3-timeout-threshold`, `crosscheck-with-z3-rlimit-threshold`),
and one bug 700 ms (`crosscheck-with-z3-eqclass-timeout-threshold`). A query
that runs into them drops every report of the bug. *Limits lifted* is the
default of clang 20 and newer: 15 s per query and nothing else. Clang 18 and
older have no such options, and keep a report Z3 has no answer for.

The replay can differ from clang in two places:

* between paths of the same length. Where two paths to a report node are
  equally long, clang takes one by an order of successors the dump does not
  keep.
* in an equivalence class. clang sends one range for the whole class; the dump
  prints it on every member, and the query lists all of them (`a = b`).

Homebrew's `llvm` is built with Z3 (on Linux, and on macOS 14 or newer); its
versioned formulas (`llvm@19`), the Linux release of LLVM 19.1.7 from llvm.org
and Ubuntu's clang 18 are not. The Options tab's *Toolchain* says which it is
(*Z3: built in*), and without Z3 the walk is still shown, without a verdict.

`examples/demo/src/z3.c` has two functions Z3 refutes and one it keeps. With
`crosscheck-with-z3=true` and `crosscheck-with-z3-rlimit-threshold=1` Z3 gives
up at once, and the one it keeps, a real division by zero, is *Out of budget*
(clang 19.1.7).

#### Z3 as the solver

`-analyzer-constraints=z3` makes Z3 the solver of the exploration itself, in
place of the range solver. A state then keeps its path condition as formulas,
and every assumption is a question to Z3: can the path condition and the new
condition hold together? A branch Z3 finds no values for is not explored, so
there is no node to report on. (The [crosscheck](#z3-crosscheck) explores with
the range solver and asks Z3 once, for a finished report.)

*Constraint solver* in the toolbar puts the two side by side. *Compare*
explores the function once more with the other solver, with the checkers and
options of the run on screen, and lines up the two graphs:

![The range solver's graph of z3_refined compared with Z3's: five dashed nodes only the range solver explores, from the node where x + x == 50 is assumed true down to the division by zero](images/z3-solver.png)

* The table has one column per run: its nodes as the tab draws and counts
  them, how many of them the other solver does not explore, the exploded nodes
  in them, its reports, and the path exploration time clang measured. A node
  is a chain of exploded nodes with one state, listed in it as its program
  points: `#52-57` holds three, `#52`, `#56` and `#57`. Under the table are
  the reports only one of the two gives.
* *Infeasible for Z3* lists the places where the range solver goes on and Z3
  does not: the first node only the range solver explores, what is assumed
  there, and the nodes and reports that follow. (*Infeasible for the range
  solver* is the same the other way round.)
* The selected place says why. *Z3's path condition* is what Z3 holds just
  before, each condition with its formula. *Assuming it true adds* (or
  *false*, or *This case adds* in a `switch`) is the formula that branch adds,
  which is what Z3 was asked about. It is the negation of the formula Z3 holds
  on the branch it does take: in `z3s_false`, `x + x != 7` assumed false adds
  `(= (bvadd reg_$1 reg_$1) #x00000007)`. Under it is the answer: *unsat*
  together with the path condition, so Z3 does not explore the branch. *The
  range solver adds* is what that solver holds instead: in `z3_refined`,
  `[50, 50]` for `x + x` next to `[11, 19]` for `x`. It has one range per
  symbol and nothing that relates the two.
* In the graph, the nodes only this graph's solver explores are dashed, and the
  first of them has a thick border. Its side panel has the same explanation,
  and each of the dashed nodes says *range solver only*.

*Use the Z3 solver* adds the flag to this file's `-cc1` flags and re-runs, so
the graph and its states are Z3's (*explored with Z3* in the toolbar), then
compares again. *Use the range solver* takes the flag off.

![Z3's graph of z3_refined: the node the range solver goes on from has a thick border, and the selected node lists its path condition with the formula added there](images/z3-solver-graph.png)

* The thick border is now on the node where the range solver takes one more
  branch.
* A node has its *Path condition*: every condition assumed so far, as the
  analyzer prints it and as the formula Z3 holds, with *added here* on what is
  new at this node. `x + x == 50` assumed false is
  `(not (= (bvadd reg_$1 reg_$1) #x00000032))`.
* A report node has no *Z3 crosscheck*: the path's conditions were Z3's all
  along.

What Z3 does differently, each with a function in `examples/demo/src/`:

| Z3 | The place says | Function |
| --- | --- | --- |
| finds a branch infeasible | the condition *assumed true* or *assumed false*, or the edge of its branch (*if … is true*), and *Assuming it true adds* or *Assuming it false adds* | `z3_refined`, `z3_refuted` (`z3.c`). In `z3solver.c`: `z3s_call`, inside an inlined call, `z3s_loop`, once per iteration, and `z3s_false`, where it is the false branch. `z3s_method` (`z3solver.cpp`), after an inlined member call |
| finds a `case` infeasible | *case 3* and *This case adds*, with the formula read off the cases Z3 keeps | `z3s_switch` |
| folds a condition to a constant | *Z3 assumes nothing here: its path condition leaves this condition one value* | `z3s_fold`: after `x * 3 == 15`, `x == 5` is true |
| has no values for a state a checker made | *Z3 has no such state* | `z3s_split`: `unix.StdCLibraryFunctions` splits the state in three at `isalpha(c)`, and Z3 has two of them |
| explores the same paths with more exploded nodes | *Both solvers explore the same paths. Z3 has more exploded nodes on them* | `z3s_merge`: `x > 5` after `x > 10` changes no range and adds a formula, so two paths that meet again for the range solver stay apart for Z3 |

What to know about it:

* The node counts of the two graphs differ a little even where the exploded
  nodes are the same (`z3_kept`: 29 exploded nodes in 13 nodes and in 14).
  The solvers' states change in other places, and a node ends where the state
  changes.
* Z3 has 15 s for a question, and no answer counts as unsatisfiable. That is
  not an option. When Z3's run took that long the badge reads *unsat, or no
  answer in 15 s*.
* The comparison needs the whole graph (*only paths to reports* off) and a
  clang built with Z3, see [Z3 crosscheck](#z3-crosscheck). The flag is
  `-analyzer-constraints=z3` up to clang 22 and
  `-analyzer-constraints=unsupported-z3` from clang 23; the extension uses the
  one your clang takes. Homebrew's formula says it will build `llvm` without
  Z3 from LLVM 24.
* The graphs are lined up by their block edges and calls. States at the same
  program point are told apart by everything but their constraints, and by
  the checker nodes before them. Where two are still alike, the panel counts
  the place (*1 place where states could not be told apart*) and a difference
  found behind it has no explanation.
* A run that stops at its budget stops elsewhere with the other solver. The
  table then has a *Budget* row, and part of the difference is that.

#### Large graphs

Above `csaInspector.maxExplodedGraphNodes` nodes only the searchable list is
shown. With clang's default budget (`max-nodes=225000`) one function can write
a dump of more than a gigabyte; above 128 MB the nodes are only counted, not
loaded. Either way the tab offers *Re-run with max-nodes=N* (N is
`maxExplodedGraphNodes`), which sets the option for this file.

### Raw

Every clang command line with its exit code and output, ready to copy into a
terminal. The same goes to the *CSA Inspector* output channel.

## Understanding what a checker does

* **Checkers tab.** Choose the checkers of the path-sensitive runs for this file
  (a function's, and the [whole TU's](#a-whole-tu)). clang's default checkers
  (core, unix, deadcode, …) run as well. A **preset** sets a common list in one
  click:

  | Preset | Checkers |
  | --- | --- |
  | *Clang defaults* | what `clang --analyze` runs by default: `core`, `apiModeling`, `unix`, `deadcode`, `cplusplus`, the two nullability checkers and the quiet `security.insecureAPI` ones |
  | *Security* | the defaults, `security` without the checkers that flag every `strcpy`, `rand` or `memcpy`, taint (`optin.taint` where this clang has it; `alpha.security` has it in older ones), `alpha.security` (array bounds, return pointer range…), `alpha.unix.cstring`, `alpha.core.CastSize` and `alpha.core.PointerArithm` |
  | *Everything (incl. alpha)* | every package of this clang but `debug`: slow, and alpha checkers report false positives |

  A preset keeps the `debug.*` checkers already in the list, and only lists
  what this clang has. The preset the list matches is marked.

  ![Checkers tab of the TU taint_flow.c with the Security preset: the presets above the list, and the buttons to save for the file or the project](images/checker-presets.png)

  Or click the field (or *Browse*) for the list of every stable, alpha and
  developer checker of your clang, grouped by package, each with clang's
  description. Tick the ones to run, or a package's own box for all of it
  (`unix`). Typing in the field filters the list by name and description. Then
  *Save for this file & re-run*, or *Save for the project & re-run*: the
  project defaults in `.vscode/csa-inspector.json`, which every file without a
  list of its own uses (a project run too), and this file's own list goes.

  ![Checkers tab with the list of checkers open on the unix package](images/checker-list.png)

  Each checker that left a trace in the exploded graph gets a timeline of the
  transitions it tagged (●) and every change of its own state (◆, a diff of its
  `checker_messages`, e.g. MallocChecker's `Allocated → Released`). Click an event
  to open that node in the exploded graph.

  With the taint checker selected, [**Taint propagation**](#taint-propagation)
  lists its steps from a source to a sink.
* **Reports tab.** Every report with its bug path. *Next step* / *Prev step* move
  the editor along the path. *Show in exploded graph* (once the graph is
  generated) selects the node that emitted the report and highlights a path to
  it from the root. Of a [whole TU](#a-whole-tu), each report names its function
  and has *Inspect*. The Problems view
  gets the same path as related information. Below the reports are the
  `debug.Stats` numbers and any `clang_analyzer_printState()` output as a state
  tree.
* **Exploded graph tab.** [*Focus checker*](#focus-checker) colors the nodes
  where a checker reported (red), acted (blue) or changed its state (purple).
* **Header.** `debug.Stats` for the function: CFG blocks, blocks not reached, and
  whether the node budget (`max-nodes`) or the block visit limit
  (`-analyzer-max-loop`) cut exploration short.

### Taint propagation

The taint checker's timeline shows symbols: `conj_$4{int, LC1, S15694, #1}`
became tainted. *Taint propagation*, above it in the Checkers tab, says the same
in source terms, as a tree: each step is under the step whose tainted value it
takes.

![Taint propagation of scaled_index: getenv is the source, atoi passes the taint on, and the array bound checker reports the index](images/taint-propagation.png)

| Step | What happened |
| --- | --- |
| *source* | The checker tainted a value and took no tainted value for it: what `getenv()` returns, what `scanf()` writes. `stdin` is one where it is passed. |
| *propagation* | A rule of the checker passed the taint on: to the *return value* of `atoi(s)`, to the *1st argument* of `snprintf(buf, …)`. |
| *filter* | A rule took a value off the checker's list. |
| *sink* | A report on tainted data: the taint checker's own (`system(cmd)`), or another checker's (a tainted index, divisor or size). A report counts when it says taint, or when what it highlights holds a tainted value. The message opens the report. |
| *not propagated* | A call that was not inlined and that no rule covers. What it returned, a buffer it may write to and every global are new values after it, and the taint is gone from them. The row says why the call was not inlined, with the buttons of [*Calls*](#calls-that-were-not-inlined). |

After *return value →* is where the value is stored, and a value's tooltip has
its symbol. Each row links to the statement and to its nodes in the exploded
graph, one per path or loop iteration that reached it.

Arithmetic, an assignment and an inlined call are no steps: the value they make
has the tainted symbol in it, and the checker's list does not change. The rules
of a taint configuration file (the checker's `Config` option) show like the
built-in ones; [*Taint rules*](#taint-rules) writes one.

A call that takes a tainted value and leaves nothing behind in the function
(`log(name)`) is listed as *not propagated* only when its body is known to be
elsewhere: in another file of the CTU index, or behind an inlining option.

The checker to enable has another name in every clang:
`alpha.security.taint.TaintPropagation` up to clang 18,
`alpha.security.taint.GenericTaint` in clang 19, `optin.taint.GenericTaint` in
newer ones. Since clang 19 `TaintPropagation` is a part of its own that only
tracks the taint, and `GenericTaint`, which turns it on, reports. With only the
tracking part in the run the steps are there and the taint checker reports no
sink: the section says so, with *Add to the run for this file*.

A step shows the statement as clang has it, which with the macOS headers is not
always the source line: `snprintf` is a macro there, and its step reads
`__builtin___snprintf_chk(…)`. `stdin` is the macro `__stdinp`, which clang 19
takes for no source: `fgets(buf, n, stdin)` taints nothing on a Mac.

Where `fgets` is declared as the C standard has it (glibc's headers), clang 19
has another trap for that line. Its default checker `unix.StdCLibraryFunctions`
knows the function, and with a local array as the buffer it keeps only the path
on which `fgets` fails: the steps end at the `fgets`, and nothing after
`if (!fgets(buf, sizeof buf, stdin)) return;` is analyzed
([llvm-project#115410](https://github.com/llvm/llvm-project/issues/115410);
clang 18 follows both paths). `-analyzer-disable-checker=unix.StdCLibraryFunctions`
under *Extra -cc1 flags* in **Options** brings the path back.

To try: [`src/taint_flow.c`](../examples/demo/src/taint_flow.c) in the demo
project. `lookup_row` loses the taint at a call into another file, and *Build
CTU index* on that row gets the index reported:

![Taint propagation of lookup_row: not propagated at row_of(i), with the reason and Build CTU index](images/taint-stop.png)

#### Taint rules

Under the steps, *Taint rules* writes the taint checker's own rules: the YAML
file its `Config` option reads (`TaintPropagation:Config`, whatever package
this clang puts it in). Each row is one function:

| Kind | From | To |
| --- | --- | --- |
| *source* | — | what is tainted after the call, whatever it takes: `-1` the return value, `0` the first argument |
| *propagation* | the arguments whose taint the call takes | what is tainted after it, when one of them was |
| *sanitizer* | — | the arguments it clears, with what they point to (a `Filters` rule) |
| *sink* | — | the arguments that are reported when tainted |

clang applies a sanitizer or a sink as the call starts, on its arguments. The
call has no return value yet then, so `-1` in either does nothing (clang takes
it without a word), and the section refuses it. To make what a call returns
clean, clear the argument it is computed from: for `int return_idx(const char
*s)` that is `0`. The call's body sees the cleared value, also when the
analyzer inlines it, so `atoi(s)` in there takes no taint; `s` itself stays
clean after the call too.

To add one, pick its kind in *+ Add rule…*, the last row of the Kind column;
changing a row's kind later keeps its arguments where they still fit. A
qualified name (`net::recv_packet`) is split into the rule's `Scope` and
`Name`. The rules come on top of the checker's built-in ones.

![Taint rules being written for lookup_row: a propagation for row_of from the button on its not propagated step, then a sink and a sanitizer picked in + Add rule…](images/taint-rules-add.png)

*Save rules & re-run* writes `.vscode/csa-taint-rules.yaml`, sets the checker's
`Config` to it for this file, and runs again, so the steps above show what the
rules changed. *Stop using for this file* takes the option off and leaves the
file. When the file's options already name a rules file (one written by hand,
or set in the project defaults), the section edits that one instead. *Open
YAML* opens it in the editor; a file the section cannot read says where it is
wrong. Fields it has no column for (`VariadicType`, `VariadicIndex`) are kept.

A *not propagated* step has two buttons that fill a row in: *Rule: carry the
taint through* (a propagation from every argument of the call to what the step
lists as new values) and *Rule: report it as a sink*. Trim the arguments, then
save. In the demo's `lookup_row`, a propagation for `row_of` takes the taint on
without the CTU index, and the array bound checker reports the tainted index:

![Taint rules: a propagation rule for row_of carries the taint from atoi(s) to table[row_of(i)], where the array bound checker reports it](images/taint-rules.png)

#### A taint checker of your own

The steps come from the taint list clang keeps for every checker that uses its
taint API (`clang/StaticAnalyzer/Checkers/Taint.h`), so a checker of your own
shows in them like clang's:

![Taint propagation with a plugin's checkers: demo.PacketSource taints a parameter on function entry, demo.QuerySink reports the call that takes it](images/taint-own-checker.png)

| Your checker | In the list |
| --- | --- |
| taints a value (`taint::addTaint`) | A *source*, or a *propagation* when the statement took a tainted value. The line under the step names the checker. |
| taints a value in `checkBeginFunction` | A *source* at *function entry*, with the parameter or global the value is of. |
| reports (`emitReport`) | A *sink* when what the report highlights holds a tainted value: the range it was given with `addRange`, or else its statement. Its wording does not matter. |

The list needs the taint list in clang's dump. clang's taint checker prints it,
so keep that one in the run next to yours; its rules then carry your taint on
(`atoi`, `snprintf`, …) and its sinks report it. Without it, have a checker of
yours print the list from `printState`, with `taint::printTaint(State, Out, NL,
Sep)`; a library call is then *not propagated* unless your checker has a rule
for it. With neither there are no steps, and nothing in the dump to say why.

*Taint propagation* is under every checker a step names, and under the one
that prints the list. A plugin is loaded with two lines under *Extra -cc1
flags* in **Options**, `-load` and the path of the library, and its checkers are
typed into the checker field by name: the list there has clang's own.

What a report highlights is all the list goes by. A null dereference at
`p->f = n` with a tainted `n` is no sink, because it highlights `p`. A double
free of a pointer that came from `getenv()` is one, though taint is not what it
is about.

Tried with clang 18 on Linux and clang 19.1.7 on macOS, a plugin's checkers
with clang 19.1.7 on macOS. What the taint checker misses on C++ is in
[cxx-gaps.md](cxx-gaps.md#taint).

## Re-running and comparing

Saving the file or `.vscode/csa-inspector.json` re-runs the analysis
(`csaInspector.refreshOnSave`). **↻ Re-run** also saves unsaved edits from the
Options tab first (it then reads *Save options & re-run*, and the tab shows a
dot).

After a re-run of the same function, a bar under the header says which options
changed and what that did: exploded graph nodes before → after, reports that
appeared or went away, sink nodes, and whether the node budget or the block visit
limit is now hit. When nothing changed it says why, if it can tell (for example,
loop options on a function without loops).

## Notes on nodes

Select a CFG block, an exploded graph node or a function in the call graph and
write a note in the side panel (Ctrl+Enter / Cmd+Enter saves). A node with notes
gets a numbered badge (hover it to read them), and the exploded graph's node list
marks it with ✎. The **Notes** tab lists every note of the workspace by file and
function. Click a note's node to select it on its tab, even in another file or
function (that runs clang for it).

Notes are kept in `.vscode/csa-inspector-notes.json`, so they can be committed
and shared. Saving the file after editing it by hand updates the panel. Each note
keeps the node's id and a fingerprint of its content: a block's elements and
terminator, or a node's program points without ids, states or source locations.
After an edit or a change of options the note finds its node again:

| Shown with the note | Meaning |
| --- | --- |
| nothing | same id, same content |
| *was B2*, *written on #113* | same content under a new id: blocks were renumbered, or the exploration changed |
| *node changed since* | the CFG block with this number has other content now |
| *not in this run* | no node with this content, e.g. a path that is no longer explored, or a trimmed graph |

## Analyzer options per file

The **Options** tab edits analyzer options for **this file** or for the **project
defaults**. The list comes from your clang: `-analyzer-config-help` for analyzer
options and `-analyzer-checker-option-help` (plus `-alpha` and `-developer`) for
checker options such as `unix.DynamicMemoryModeling:Optimistic`, so it matches the
version you run. Options with a fixed set of values (booleans, `ipa`,
`exploration_strategy`, `ctu-phase1-inlining`, `mode`, `c++-inlining`,
`cplusplus.Move:WarnOn`, …) are dropdowns; the empty choice leaves clang's
default.

The tab is a list of sections that fold. Click a header to show its options;
what you leave open stays open the next time. A folded header still says how
many of its options are set (hover for the values), and in the file scope how
many come from the project defaults. *Filter options…* searches names and
descriptions across all sections. A long description is cut at three lines;
click it for the rest. The usual knobs come first, by topic:

* inlining: `mode`, `ipa`, `max-inlinable-size`, `ipa-always-inline-size`,
  `max-times-inline-large`, `c++-inlining`, `c++-stdlib-inlining`, …,
  `-analyzer-inline-max-stack-depth`
* budget and exploration: `max-nodes`, `-analyzer-max-loop`, `exploration_strategy`,
  `unroll-loops`, `widen-loops`, `max-symbol-complexity`, `graph-trim-interval`
* paths and reports: `prune-paths`, `track-conditions`, `suppress-null-return-paths`,
  `suppress-inlined-defensive-checks`, `suppress-c++-stdlib`, `crosscheck-with-z3`, …
* modeling: `eagerly-assume`, `support-symbolic-integer-casts`,
  `aggressive-binary-operation-simplification`, …
* CTU: `experimental-enable-naive-ctu-analysis`, `ctu-dir`, `ctu-import-threshold`,
  `ctu-import-cpp-threshold`, `ctu-max-nodes-pct`, `ctu-max-nodes-min`,
  `ctu-phase1-inlining`

`-analyzer-max-loop` (how often one path may enter a block, 4 by default) and
`-analyzer-inline-max-stack-depth` (5) are `-cc1` flags: clang has no
`-analyzer-config` option for them. They are in the list like any option, with
their dash, and can be [compared](#compare-values). `max-nodes` at 0 is no limit
at all: the row says so, since a run can then go on until the time limit or
until memory runs out.

*Time limits*, after budget and exploration, holds
`csaInspector.tuTimeoutSeconds` (a whole TU) and `csaInspector.timeoutSeconds`
(a function). They are VS Code settings, for every file rather than options of
this one: a value is saved when you leave the field, where the setting is set
(the workspace's, else the user's), and the next run uses it. *Open in Settings*
shows them in VS Code's Settings, and a change there shows here.

Then come the rest of the analyzer options, the checker options, the checkers
for the path-sensitive run, extra driver flags and extra `-cc1` flags (for
example `-analyzer-purge=block`).

Above the list, *Effective analyzer flags for this file* is what the saved
options add to the clang command. *Show the config clang actually uses* runs
`debug.ConfigDumper`; each option then shows the value clang used. The line
under the scope shows the `compile_commands.json` in use, with *Import…* to use
another one.

### Compare values

**Compare values** (a section of the Options tab, or ⇄ on any option) runs the current
function once per value of one option, with the file's other saved options and
the path-sensitive checkers, and shows the runs side by side: exploded graph
nodes, sinks, calls stepped into, reports (new or gone against the current
value), blocks not reached, whether `max-nodes` or the block visit limit
(`max-loop`) was hit, and the analysis time. Booleans and listed values are all
tried by default; numbers get a few values around the default. The row for the
value clang uses now (from `debug.ConfigDumper`; for a `-cc1` flag the saved
value, else clang's default) is marked *current*. A value clang rejects shows
its error. *Use for this file* saves a value and re-runs.
Nothing is saved until then.

`ipa` on `av_strndup` of FFmpeg's `libavutil/mem.c` (clang 18, the *Security*
preset), with every value: `none` steps into no call, so the analyzer no
longer knows how much `av_realloc` allocated, and the `memcpy` overflow is
gone; every other value finds it. The checkers of the runs are folded behind
their count above the table. *Reports that differ from the current value*
names the report each value adds or loses.

![Compare values of ipa on av_strndup: none has 194 fewer nodes, steps into no call and loses the memcpy overflow; basic-inlining, inlining, dynamic and dynamic-bifurcate, the current value, all report it](images/compare-values.png)

`ctu-import-cpp-threshold` on `ctu_limit` of the demo (`src/ctu_limit.cpp`),
with the values 1, 4, 8 and 9: the function calls into nine other files, the
default is 8, and only 9 gets the analyzer into the ninth file and to the
division by zero behind it.

`-analyzer-max-loop` on `after_loop` of the demo (`src/gaps.cpp`), with 4, 8
and 11: the loop head is entered 11 times, so 4 and 8 drop the path there, and
11 gets through the loop to the null dereference after it.

#### On a whole TU, or on the project

An option rarely matters to one function only, and what an analyst usually
wants to know is what a strategy does to the results: CTU on or off, an
inlining mode (`ipa`), a node budget (`max-nodes`), a checker preset. *Compare
on:* above the option picks where the values run:

- **Function**: the comparison above, with the exploded graph.
- **Whole TU**: each value is one run of every function of the file on screen,
  without the exploded graph, as *Analyze This File* runs it.
- **Project…**: the same on TUs of `compile_commands.json`. It is opt-in and
  bounded: a menu asks which TUs (the active editor's folder, *a sample of N TUs
  across the project*, the TUs with saved reports, or every TU) and says for
  each how many clang runs that is and about how long, from the saved runs'
  times. A choice of more runs than `csaInspector.compareMaxRuns` (200) is
  refused; the sample is sized to fit it. The runs go
  `csaInspector.projectJobs` at a time, in a notification with *Cancel*; *Stop*
  in the panel does the same, and the TUs done with every value are lined up.

The baseline is each TU with its own saved options, and each value overrides
the option for every TU. A TU's baseline costs no run when its saved run in
`.vscode/csa-inspector-reports.json` is up to date (same source, checkers,
options and clang: the binary the clang path resolves to, so a run of the clang
before an upgrade in place, such as Homebrew's `opt/llvm`, is run again): after *Analyze Project*, a project comparison is one run per TU and
value. A baseline that did run is saved there, like *Analyze Project* saves it.
A value a TU already uses is its baseline, not another run.

The table has a row per value: the reports (added and removed against the
baseline, counted so that *baseline + added − removed* is the total), the
functions a budget cut short (`debug.Stats`), the CFG blocks reached, the TUs
clang failed on, and clang's time summed over the TUs. *Reports that differ*
lists each added or removed report, a click opens its line; *Functions the
budget cuts short* lists the functions that start or stop hitting a budget,
with the limit that stops each one (the block visit limit, `-analyzer-max-loop`,
or the node budget, `max-nodes`), and the functions cut short by another limit
than in the baseline. A higher loop limit can cut *more* functions short: paths
go further around loops and use more nodes, so the node budget runs out where
the loop limit stopped them before (`config_input` of FFmpeg's `af_afftdn.c`
at `-analyzer-max-loop 8`). The TU's checkers are above the table, folded
behind their count when there are more than six; for
the project, *TUs that differ* lists the TUs where some value changes
something, most changes first, a click opens the TU's reports. *Use for this
file* (TU) or *Use for the project* (project, saved in the project defaults:
a file's own options still win) keeps a value. Choose *Checker preset* under
*Strategy* in the option list to compare the presets of the Checkers tab.

`ipa` on FFmpeg's `libavfilter/af_arnndn.c` (clang 18): with `none` no call is
inlined, every function is analyzed on its own, 19 more are cut short by the
budget, and five of the six reports go, because they need the value a callee
returns:

![Compare values on the whole TU of af_arnndn.c: ipa none loses five of six reports and 19 more functions hit the budget; basic-inlining and inlining match the baseline dynamic-bifurcate](images/compare-tu.png)

The checker presets *Clang defaults* and *Security* on *a sample of 50 TUs
across the project* of FFmpeg 7.1 (2,119 TUs): no TU of the sample had a saved
run, so each baseline is a run too, 150 runs in 48 s on 4 CPUs. *Clang
defaults* gives the same reports as the TUs' own checkers; *Security* adds 6
reports and drops 1, in three TUs:

![Compare values on the project: the checker presets on a sample of 50 TUs of FFmpeg, Security gives 22 reports (+6 −1), and the three TUs that differ: atrac3plus.c, h264_cabac.c and asrc_sinc.c](images/compare-project.png)

Each TU or project comparison is kept in `.vscode/csa-inspector-compare.json`
(the last ten), and the [agent](agent.md#the-tools) reads it with its
`comparisons` tool.

Options are saved to `.vscode/csa-inspector.json`, so they can be versioned or
edited by hand. Options for **this file** only apply when that file is analyzed:
a loop option saved for `main.c` does nothing to a loop in `loops.c`, even if
`main` calls it.

```json
{
  "compileCommands": "build/compile_commands.json",
  "defaults": { "analyzerConfig": { "ipa": "dynamic-bifurcate", "max-nodes": "500000" } },
  "files": {
    "src/parser.c": {
      "analyzerConfig": { "max-inlinable-size": "50", "ipa": "inlining" },
      "checkers": ["core", "unix.Malloc", "debug.ExprInspection"],
      "cc1Args": ["-analyzer-max-loop", "8"],
      "extraArgs": ["-DPARSER_DEBUG"]
    }
  }
}
```

Keys under `files` are paths relative to the workspace folder. A file's options
are the defaults overlaid with its own entry; `checkers` replaces the list.
`-analyzer-max-loop` and `-analyzer-inline-max-stack-depth` are saved in
`cc1Args`, as the flag and then its value, whether set in the list or typed
under *Extra -cc1 flags*.

When analyzer options are set, clang runs with
`-analyzer-config-compatibility-mode=false`, so an unknown option or a bad value
(`max-nodes=lots`, a checker option that moved to another checker) stops the run
with an error above the tabs instead of being silently ignored. Errors that clang
prints without a source location, such as a missing CTU index, show up there too,
with a button for the fix.

### Sharing a setup

To let someone try your options on their project, or to carry them to another
project of yours:

* **Export setup…** (Options tab, or **CSA Inspector: Export Option Setup…**)
  writes the options in the form to a file: in the file scope this file's
  options on top of the project defaults, in the project scope the defaults.
  Unsaved edits are included. `ctu-dir` is left out, since it names a directory
  of this project. The run's checkers are included when you changed them, in the
  Options tab or in `csaInspector.pathSensitiveCheckers`.
* **Import setup…** (Options tab, or **CSA Inspector: Import Option Setup…**)
  reads such a file, asks whether it is for the project defaults or for this
  file, and puts it in the form in place of what was there. Nothing is saved
  yet: the form shows it as unsaved, each section says how many of its options
  are now set, and *Save & re-run* uses it. *Discard* drops it.

![Options tab after Import setup…: the setup is in the form, not saved yet](images/option-setup.png)

An import fits the setup to where it lands:

* an option or checker your clang doesn't list is left out and named in the
  line under the banner (clang would stop on it), so a setup made with a newer
  clang still loads;
* your project's own `ctu-dir` is kept. A setup that turns CTU on needs an index
  here: *Build CTU index* makes one.

The file is JSON, and can be written by hand. A project's
`.vscode/csa-inspector.json` imports too (its `defaults`), and so does a bare
option set.

```json
{
  "csaInspectorSetup": 1,
  "clang": "clang version 19.1.7",
  "options": {
    "analyzerConfig": { "ipa": "dynamic", "max-nodes": "500000", "prune-paths": "false" },
    "cc1Args": ["-analyzer-inline-max-stack-depth", "6"],
    "checkers": ["core", "unix.Malloc", "debug.ExprInspection"]
  }
}
```

## Cross translation unit (CTU) analysis

**CSA Inspector: Build CTU Index** (also a button in the Options tab) runs over
`compile_commands.json` and does what CodeChecker's `ctu-collect` does:

1. writes an AST for every TU to `<ctuDir>/ast/<absolute source path>.ast`, with
   the commands adapted to your clang (see [gcc builds](#gcc-builds-and-cross-compilers));
2. runs `clang-extdef-mapping` on those commands (`<ctuDir>/db/compile_commands.json`)
   and writes `<ctuDir>/externalDefMap.txt` with paths relative to `ctu-dir`;
3. turns on `experimental-enable-naive-ctu-analysis` and `ctu-dir` in the project
   defaults.

The index is built with the `clang-extdef-mapping` that goes with the clang in
use: the one next to it (with the same version suffix, `clang-18` and
`clang-extdef-mapping-18`), else the one on PATH. `csaInspector.extdefMappingPath`
names another.

With CTU on, the exploded graph run adds `display-ctu-progress=true`, and the
calls whose body came from an AST clang loaded are marked **CTU** (see
[Inlined calls](#inlined-calls)).

When clang's ASTImporter can't import a definition (it doesn't support every
C++ AST node: concepts and parenthesized aggregate initialization in clang 18,
for example), clang prints `cannot import unsupported AST node …` as an error
located in the other file, and evaluates the call without inlining. The panel
shows these as a warning of their own, *CTU import failed at N places*, not as
compile errors of the file you opened and not as reports, and
[Calls that were not inlined](#calls-that-were-not-inlined) names the call each
one cost.

For one file CTU loads at most `ctu-import-cpp-threshold` other translation
units (8; for C `ctu-import-threshold`, 24), in the order the analyzer reaches
the calls, and clang prints nothing when it leaves a file out. `ctu_limit` in
the demo's `src/ctu_limit.cpp` calls into nine files: eight calls are inlined,
the ninth is not, and its row in *Calls* names the limit. *Set* raises it for
this file, and the re-run finds the division by zero behind the ninth call.

![Exploded graph of ctu_limit: stage1 to stage8 inlined by CTU, stage9 not inlined because of ctu-import-cpp-threshold=8](images/ctu-limit.png)

### After a clang change

ASTs load only into the clang release that wrote them, so an index built before
you switched clang (a Homebrew upgrade, another `csaInspector.clangPath`) is no
use to the new one: each import fails with `unable to load precompiled file`
(clang 18 and 19 say `PCH file uses an older PCH format`), clang 23 adds
`import of an external symbol for CTU failed: Failed to load external AST
source` at every call into another file, and the run stops on the error limit.

*Build CTU index* writes `<ctuDir>/built-with.json` with the clang it used and
its version. When CTU is on and the clang in use is another one, the panel
loads one of the index's ASTs with it, and if clang refuses it, puts one alert
above the tabs in place of those errors: which clang built the index, which
clang runs now, what clang said, and **Rebuild CTU index**. An index from
before the stamp is checked the same way: the load decides. Once rebuilt, the
stamp matches and nothing is checked again. *Analyze Project* asks first, with
*Rebuild CTU index* and *Analyze anyway*, and the agent says so instead of
running a CTU analysis that imports nothing.

![theora.c of FFmpeg with a CTU index clang 18 built, run with clang 19: the alert names both clangs and what clang 19 said, with Rebuild CTU index](images/ctu-stale.png)

A checker list from the old clang can name a checker the new one doesn't have:
`valist` became `security.VAList` in clang 22, `alpha.core.CastSize` is gone
from clang 22, and alpha checkers that became stable lost their `alpha.` prefix
(`alpha.unix.Stream` is `unix.Stream` from clang 19). clang stops on such a
name, so the extension leaves it out of the run: before each run it checks the
list against the checkers this clang prints (`-analyzer-checker-help`, its alpha
and developer lists too). The panel names what was left out, and what this
clang has in its place when that is one checker. **Update the checker list**
(or *Remove from the checker list* when nothing replaces them) takes them out
of the saved lists, the project defaults' and every file's in
`.vscode/csa-inspector.json` and `csaInspector.pathSensitiveCheckers`, puts in
the replacements, and runs the function again. The saved lists stay as they are
until you click it, so a project analyzed with an older clang elsewhere keeps
its checkers. *Analyze Project* says the same once, at the end. A run that
loads a plugin (`-load` under *Extra -cc1 flags*) keeps its list as it is,
because a plugin's checkers are not in clang's lists.

![theora.c of FFmpeg with a checker list of clang 18, run with clang 19: three checkers left out, unix.Stream and security.PutenvStackArray in place of two of them, and Update the checker list](images/checkers-left-out.png)

## Project call graph

**CSA Inspector: Build Project Call Graph Index** runs clang's own call graph
(`debug.DumpCallGraph`) on every file in `compile_commands.json`, with the
functions each one defines, and joins them into one graph of the project. It
needs no AST dump and no other indexer: one quick clang run per file, in
parallel (`csaInspector.ctuJobs`). The demo's 27 files take about two seconds.
The output channel says how many functions and calls it found, how many calls go
into another file, and which files clang could not build.

The index is kept per file: the next build runs clang again only on the files
whose compile command or source changed. A changed header changes no file:
**Rebuild Project Call Graph Index (every file)** runs them all. It is kept in
VS Code's storage for the workspace (on the SSH host under Remote-SSH), not in
the project.

In the Call graph tab, a dashed node has no body in the file on screen. Double-click
it and the index says which file has it, and that file opens on the function's
CFG: in the demo, `row_of` from `lookup_row` in `taint_flow.c` opens in
`table.c`. Without an index yet, the double-click offers to build one.

clang's call graph names a callee only by its qualified name. Which definition a
call refers to is worked out the way the linker would:

* **The caller's own file first.** A file that defines the name, in its source
  or in a header it includes, calls its own: a `static` function, a `static
  inline` one from a header. Two files with a `static helper()` each call their
  own.
* **Else a definition other files can call.** `clang-extdef-mapping` (the tool
  the CTU index uses) says which definitions have external linkage: a `static`
  function of another file is never the one. Without the tool, it can't tell,
  and the build says so.
* **More than one candidate** is listed, with the reason, and you pick: a name
  that two programs built from the same `compile_commands.json` each define
  (the database does not say which one a file is linked into), or C++ overloads
  in different files. The call graph has no parameter lists, so overloads are
  told apart only by the number of arguments, when the caller knows it.
* **No candidate**: a library function (`getenv`), a file the database doesn't
  have, or a function that is only `static` in other files. The message says
  which.

## The agent

The panel's **Agent** mode (the switch next to its title, or **CSA Inspector:
Ask the Agent**) answers a question about your code with a model of your choice
(any OpenAI-compatible API), from the project call graph, the analyzer's runs
and the CFGs. Each tool call is a numbered step you can open, drawn on the
right: the call graph, the caller's and callee's CFGs joined at the call, a run's
warnings and the calls it did not inline. The answer cites the steps, and its
tables, lists and code are laid out as the model wrote them in Markdown. See
[agent.md](agent.md).

## Working over SSH

The extension is a *workspace* extension (`"extensionKind": ["workspace"]`). With
Remote-SSH it runs on the remote host, next to your sources, build tree and clang.
Only the rendered views are sent to your local VS Code, and graph layout runs
locally, so the remote host needs no Graphviz.

1. Connect to the host with Remote-SSH and open the project folder there.
2. Install CSA Inspector **on the SSH host**: build the `.vsix` in a checkout on
   the host (README, step 1) and run `code --install-extension csa-inspector.vsix --force`
   in a terminal of the Remote-SSH window, or run *Extensions: Install from
   VSIX...* there. The Extensions view shows it under "SSH: <host>".
3. The extension finds the host's clang on its own (see [Which clang](#which-clang)).
   To debug another one, for example `~/llvm-project/build`, type it into the
   *clang* field of the Options tab's Toolchain section. It is saved in the
   host's *Remote* settings, not on your own machine.

### Updating

```sh
cd ~/extention-viewer-for-CSA && git pull --ff-only && scripts/install-vscode-server.sh
```

Then reload the window (*Developer: Reload Window*): a window keeps running the
version it started with. Each commit packs as its own version
(`0.1.<number of commits>`), so VS Code keeps the old one for the open windows
and marks the extension as waiting for a reload. When an update arrives under
an open window, a notice with *Reload Window* says so. If the same version was
installed again over the running one, a panel opened afterwards says it above
its tabs, because its buttons may not respond until the reload.

## Which clang

The clang runs where the extension runs: on the SSH host in a Remote-SSH window,
on your own machine in a local one. Each file must compile there with its compile
command, so analyze a project on the machine where it builds. When it can't, the
panel says why above every tab: the file doesn't compile (with a link to the
first error), its compile command's directory doesn't exist on this machine, or
clang itself can't run.

You don't have to name it. With `csaInspector.clangPath` empty, the extension
takes:

1. `$CSA_CLANG`, if the environment VS Code (or the VS Code Server) started with
   sets it (`$CSA_EXTDEF` then names its `clang-extdef-mapping`);
2. else, in this order:
   * the clangs on PATH: `clang`, then `clang-<version>`, newest first;
   * the package manager's places: `/usr/lib/llvm-<version>/bin` on Debian and
     Ubuntu, Homebrew's `llvm` and `llvm@<version>` on macOS,
     `Program Files\LLVM` on Windows;
   * an LLVM unpacked or built by hand: a folder named like
     `LLVM-19.1.7-Linux-X64`, `clang+llvm-18.1.8-x86_64-linux-gnu`, `llvm-19` or
     `llvm-project` (its `bin/clang`, or `build/bin/clang`) in your home
     directory, in `~/Tools`, `~/tools`, `~/opt`, `~/local`, `~/.local` or
     `~/sw`, in `/opt` or in `/usr/local`, newest first.

   Each is checked, and the first that can do everything the views need is
   taken, else the one that can do the most. So on a host whose packaged clang
   is too old for the exploded graph, a newer release unpacked in `~/Tools` is
   the one that runs.

Prefer the newest release. The options in the Options tab and the checkers in
the Checkers tab are the ones the clang in use lists, so an older clang has
fewer of them. A newer one also renames or drops a few, so a checker list,
option or CTU index from the old clang may not fit: see
[After a clang change](#after-a-clang-change).

The *Toolchain* section at the top of the Options tab says which clang is in
use, where it was found, and what kept the others from being picked. To use
another one:

* type its path, or the LLVM folder it is in (`~/Tools/LLVM-19.1.7-Linux-X64`,
  `~/llvm-project/build`), into the **clang** field and press *Use & check*;
* or pick it with *Browse…*;
* or click one of the clangs under *Also on this machine*.

![Toolchain section of the Options tab with the clang field](images/toolchain.png)

A clang that starts is saved in `csaInspector.clangPath`, checked, and the panel
re-runs with it. One that can't start is not saved, and the field says why.
*Find automatically* clears the setting. A clang you name is used as it is,
also when another one on the machine can do more. Its own
`clang-extdef-mapping` goes with it: a `csaInspector.extdefMappingPath` naming
another one is cleared.

The setting is kept with the machine the clang is on: the *Remote* settings of
the SSH host in a Remote-SSH window, your *User* settings in a local one. If
the workspace's or the folder's settings already name a clang, the field
changes it there.

**CSA Inspector: Check Toolchain** (*Use & check* in the Toolchain section does
the same for the clang in the field, and a header badge shows when something is
missing) checks that clang starts and analyzes,
dumps the exploded graph, finds its builtin and C library headers, lists the
`debug.*` checkers, and that `clang-extdef-mapping` runs and matches its version.

* The exploded graph (and with it the checker timelines) needs clang 15 or newer,
  or any clang built with `LLVM_ENABLE_ASSERTIONS=ON`. Release builds of clang 14
  and older print `Warning: dumping graph requires assertions` instead; the
  Exploded graph and Checkers tabs then say so, and the other views work.
* CTU needs the `clang-extdef-mapping` of the same version. Ubuntu ships it in
  `clang-tools-<version>`; the LLVM release archives have it in `bin/`.
* `crosscheck-with-z3=true`, the verdict of the
  [Z3 crosscheck](#z3-crosscheck) and [Z3 as the solver](#z3-as-the-solver)
  need a clang built with Z3 (`LLVM_ENABLE_Z3_SOLVER`). The Toolchain section
  says *Z3: built in* or *not built in*. Without Z3, clang stops at the first
  report it would check (*LLVM was not compiled with Z3 support*), and the
  panel says so above the tabs.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `csaInspector.clangPath` | *(found)* | clang to run, or its LLVM folder (on the remote host under Remote-SSH); empty: [found on the machine](#which-clang). The Toolchain section's *clang* field sets it |
| `csaInspector.compileCommandsPath` | *(search)* | path to `compile_commands.json` |
| `csaInspector.extraArgs` | `[]` | extra driver flags for every run |
| `csaInspector.pathSensitiveCheckers` | `["core","debug.ExprInspection"]` | checkers of the path-sensitive runs (a function's, a whole TU's), on top of clang's defaults, when neither the file nor the project defaults list their own |
| `csaInspector.generateExplodedGraph` | `false` | dump the exploded graph of every function opened; off, the Exploded graph tab generates one when asked |
| `csaInspector.trimExplodedGraph` | `false` | pass `-trim-egraph` (also a toggle in the Exploded graph tab) |
| `csaInspector.collectStats` | `true` | add `debug.Stats` to the path-sensitive runs |
| `csaInspector.maxExplodedGraphNodes` | `2000` | above this, show the node list only |
| `csaInspector.refreshOnSave` | `true` | re-run when the file or the options file is saved |
| `csaInspector.timeoutSeconds` | `120` | time limit of a clang run of a function (and of the quick runs of a file); also in the Options tab |
| `csaInspector.tuTimeoutSeconds` | `600` | time limit of a whole-TU run: the TU view, *Analyze Project*, the agent's `analyze_tu`; `0`: none; also in the Options tab |
| `csaInspector.ctuDir` | `.csa-ctu` | where the CTU index is built |
| `csaInspector.extdefMappingPath` | *(next to clang)* | for the CTU index and the project call graph; empty: the one next to the clang, else on PATH |
| `csaInspector.ctuJobs` | `0` (CPUs) | parallel clang runs for the CTU index and the project call graph |
| `csaInspector.projectJobs` | `0` (CPUs) | parallel clang runs for *Analyze Project* and a project comparison |
| `csaInspector.compareMaxRuns` | `200` | the most clang runs a [comparison on the project](#on-a-whole-tu-or-on-the-project) may take |
| `csaInspector.agent.*` | | the agent's model API, step limit and timeout: see [agent.md](agent.md#settings) |
