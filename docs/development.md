# Development

* [Build and run](#build-and-run)
* [Tests](#tests)
* [Repository layout](#repository-layout)
* [Adding a view or a debug checker](#adding-a-view-or-a-debug-checker)
* [Dump formats the parsers rely on](#dump-formats-the-parsers-rely-on)
* [Liveness derivation](#liveness-derivation)
* [Installing a build](#installing-a-build)
* [Conventions](#conventions)

See [architecture.md](architecture.md) for how the parts fit together.

## Build and run

Needs Node.js 20+ and a clang with the static analyzer (any LLVM release; 15+ or
an assertions build for the exploded graph).

```sh
npm install
npm run compile            # tsc, and copies the Graphviz wasm bundle into media/
npm run watch              # tsc in watch mode
```

Press F5 in VS Code (*Run CSA Inspector*) to start an Extension Development Host on
`test/fixtures`. Run `node test/fixtures/make-compile-commands.js` once first, so
the fixtures have a `compile_commands.json` with this checkout's absolute paths.

## Tests

```sh
npm test                                              # compile, then node --test out/test/*.test.js
CSA_CLANG=/path/to/clang CSA_EXTDEF=/path/to/clang-extdef-mapping npm test
```

`test/pipeline.test.ts` is end to end on purpose: it runs the real clang on the
sources in `test/fixtures/src`, parses every dump, derives the facts, writes dot
and lays it out with the same Graphviz wasm the webview uses. A parser that
drifts from what clang prints fails here, not in the panel.
`test/index.test.ts` runs `analyze()` the same way (a function with and without
its exploded graph, a whole TU with the function and entry of each report read
from clang's plist, the checker presets run on this clang), and builds the project call
graph of `test/fixtures/index` and of the demo (`examples/demo/setup.sh` into a
temporary folder). `test/agent.test.ts` runs the agent's loop against a stand-in
server that plays the model (scripted tool calls, errors, timeouts), and its
tools with the real clang on the demo, including the graphs Agent mode draws
for a step (laid out with Graphviz); one test asks a real model when the
`CSA_AGENT_*` variables are set. `test/markdown.test.ts` reads answers the way
Agent mode draws them (`media/markdown.js`): tables, lists, code, headings,
emphasis that C leaves alone, and the `[step N]` citations.

| Variable | Default | |
| --- | --- | --- |
| `CSA_CLANG` | `clang` | the clang under test |
| `CSA_EXTDEF` | `clang-extdef-mapping` | for the CTU tests |
| `CSA_BEAR` | `bear` | for the test that records a build under Bear, transforms it and analyzes it |
| `CSA_AGENT_BASE_URL`, `CSA_AGENT_MODEL`, `CSA_AGENT_API_KEY` | unset | all three: the live agent test asks that model about the demo (`CSA_AGENT_MAX_TOKENS` sets `max_tokens`). Behind a proxy, add `NODE_USE_ENV_PROXY=1` |
| `CSA_TAINT_TREES` | unset | `1` prints the taint steps of every taint fixture and demo function, to see what another clang or C library makes of them (its headers may print `stdin` or `snprintf` as a macro's expansion) |

`CSA_CLANG` and `CSA_EXTDEF` are not only for the tests: the extension and the
transformer use them when no clang is named (`src/findClang.ts`), before looking
on PATH.

Tests that need something the clang under test can't do are skipped with the
reason: the exploded graph on a release clang 14 or older, CTU without
`clang-extdef-mapping`, a cross target without its LLVM backend, no Bear, a
check that needs glibc headers on macOS. The compile database tests write gcc
commands with flags clang rejects (and an `arm-none-eabi-gcc` one) and check that
the views, and the CTU index, are built from them anyway; the transformer tests
run `tools/compile-db/compiler_cmd_transformer.sh` itself, with a fake cross gcc
(a shell script that answers `-dumpmachine`, `-print-sysroot` and `-E -v`). A new
rule in `tools/compile-db/rules/` gets a line in the `applies the checked-in
flag rules by toolchain` test. Tested with
clang 18 and checked with clang 13 and 19.

Fixtures (`test/fixtures/src`):

| File | Covers |
| --- | --- |
| `sample.c` | the basic views, ExprInspection, a small exploded graph, options |
| `other.c` | the CTU callee of `sample.c` (`maybe_null`) |
| `leak.c` | a bug path, checker timelines, `printState`, `debug.Stats` |
| `liveness.c` | live variables and expressions |
| `cfgshapes.c` | a switch with 10 successors, a pruned `if (0)` edge, a noreturn block, a statement expression |
| `lifetimes.cpp` | destructors, references, `operator=`, range-for |
| `shapes.cpp` | qualified C++ names and overloads |
| `cxx.cpp` | one function per C++ feature, through the exploded graph: virtual calls with a known and an unknown dynamic type, a lambda, a template, a destructor, `new`, `throw`, calls through a function pointer, and callees in another file |
| `cxx_util.cpp`, `include/cxx.h` | the other translation unit of `cxx.cpp` (bodies only CTU can inline), and the header both include (methods defined in a header) |
| `../gaps/main.cpp`, `lib.cpp`, `old.cpp`, `gaps.h`, `stl.cpp` | one caller per reason a call is not inlined: CTU's first phase, a variadic callee, two AST nodes clang 18's ASTImporter can't import, a callee compiled as C++14 against a C++20 caller, a function defined nowhere, methods of `std::vector`. Not in the generated compile database: the test writes its own, with a standard per file |
| `../paths/paths.cpp`, `sys/quiet.h` | one function per way the analysis stops short: `throw`, a handler without a CFG edge, `noexcept(e)`, the loop bound, a report dropped after a system-header call with a branch, one dropped inside `std::`, ordinary sinks, a pruned branch. Its own compile database, with `-isystem sys` |
| `../taint/flows.c`, `rows.c`, `rules.yaml`, `flows.cpp` | taint steps, one function per case: a source, a propagation and a sink, a loop, a helper inlined from two call sites, the calls that drop the taint (a new return value, a buffer the call may write to, a global), a callee in another file (`rows.c`) with and without CTU, the rules of a taint configuration file, a sanitizer on a helper the analyzer inlines (`t_sanitized`), and in C++ `std::string`'s constructor and an inlined method. `flows.c` declares the library functions itself, so that the statements are the same with every system's headers. Its own compile database, with the demo's `taint_flow.c`, which includes them |
| `../taint/others.c` | reports of checkers that are not taint checkers at a statement that takes a tainted value, one function per case: a sink when the report highlights the tainted value (an index past the end, a pointer freed twice), none when it is about something else there (a null pointer stored through, a freed pointer in the next argument, a garbage operand, a divisor that is the constant 0 by then) |
| `../taint/plugin/` | a plugin with three checkers on clang's taint API (`TaintDemo.cpp`: a source, a sink with its own wording, one that only prints the taint map), the file it was run on (`q.c`), and in `clang-19.1.7/` the exploded graphs (gzipped) and the output of the extension's run with Homebrew clang 19.1.7: the tests of a taint checker that is not clang's own read them, so they run with any clang and without clang's headers. Its `README.md` has the runs |
| `loops.c` | loop options (`unroll-loops`), the re-run diff, a function without loops |
| `../index/a.c`, `b.c`, `tool.c`, `shared.h` | the project call graph: a `static helper()` in two files, a header's `static inline` function both include, a call into another file, a function two programs define (`dup`), and a call to a function that is only `static` elsewhere (`hidden`). The test writes its own compile database |
| `../index/over1.cpp`, `over2.cpp`, `over.h` | C++ overloads of one name defined in two files, told apart by the number of arguments |
| `strings.c` | exploded graph labels with escaped string literals |
| `z3.c` | the Z3 crosscheck: a report Z3 refutes, one where a nearer range replaces an older one, and one Z3 keeps. The verdicts need a clang built with Z3; without one the test expects *no Z3* |

`test/fixtures/z3solver/clang-<version>/` has exploded graphs the clangs in CI
can't write: every function of the demo's `z3.c`, `z3solver.c` and
`z3solver.cpp`, explored with the range solver and with Z3 as the solver,
gzipped, and what clang printed (`runs.txt`). The tests of `src/solverDiff.ts`
read them, so they run with any clang. One test checks that the lines the
dumps name still hold the same text in the demo sources; after a change there,
write the dumps again with a clang built with Z3:

```sh
node scripts/z3-solver-fixtures.js /opt/homebrew/opt/llvm/bin/clang
```

The test that compares the two solvers with the clang under test expects *no
Z3* from a clang without it.

To add a regression test, cut the smallest function that shows the problem into
a fixture (a new file gets its compile command automatically) and assert on the
parsed or derived result, not on clang's raw text.

### Checking liveness on a real project

`scripts/check-liveness.js` checks the derived liveness facts against clang for
every function of a project, with each file's own compile command:

```sh
npm run compile
node scripts/check-liveness.js -p ~/src/project/build/compile_commands.json -j 16
node scripts/check-liveness.js -p build/compile_commands.json -v src/parser.c   # every block of one file
```

It prints the blocks where the derived IN of the successors doesn't add up to
clang's OUT, or where a row breaks IN = use ∪ (OUT − def), and exits with 1 if
there are any. Run it after touching `parseCfgDump()` or `src/liveness.ts`.

## Repository layout

| Path | |
| --- | --- |
| `src/` | extension host code, see [architecture.md](architecture.md#modules) |
| `media/` | webview script and styles (`graphviz.js` is generated) |
| `test/pipeline.test.ts`, `test/fixtures/` | tests and their sources |
| `examples/demo/` | a small project with one example per view, and `setup.sh` to build its `compile_commands.json` |
| `scripts/install-vscode-server.sh` | build a `.vsix` and install it into the VS Code Server or the local VS Code |
| `scripts/package.js` | `npm run package`: compile and pack `csa-inspector.vsix`, with the commit count as the version's last part |
| `scripts/check-liveness.js` | liveness cross-check on a real project |
| `scripts/z3-solver-fixtures.js` | writes the exploded graphs in `test/fixtures/z3solver/`, with a clang built with Z3 |
| `tools/compile-db/` | the compile command transformer and its rules, see its [README](../tools/compile-db/README.md) |
| `tools/agent/csa-agent.sh` | the agent on the command line, see [agent.md](agent.md#from-the-command-line) |
| `docs/images/` | the screenshots in the README and `docs/features.md`. The README's own, `analyze-buttons.png`, `tu-reports.png`, `callgraph.png`, `cfg-liveness.png`, `dominators.png`, `exploded-graph.png`, `inlined-calls.png`, `options.png`, `compare-values.png` and `compare-tu.png`, are VS Code itself (code-server 4.102.2, theme *Default Light Modern*) on FFmpeg 7.1 (`./configure --disable-x86asm`, the whole build under Bear: 2,119 TUs) with Ubuntu clang 18.1.3: `libavutil/mem.c` as a whole TU with the *Security* preset, then its `av_strndup` with the exploded graph of the `memcpy` overflow and the inlined `av_realloc`; `compare-values.png` is `ipa` on `av_strndup`, and `compare-tu.png` `ipa` on the whole TU of `libavfilter/af_arnndn.c` with its own checkers. `compare-project.png`, in `docs/features.md`, is the same setup: the checker presets *Clang defaults* and *Security* on *a sample of 50 TUs across the project*, on 4 CPUs. Unless said otherwise below, the others are zlib's `updatewindow` with clang 18 (`taint-propagation.png` and `taint-stop.png` are the demo's `scaled_index` and `lookup_row`). `taint-rules-add.png` and `taint-rules.png` are `lookup_row` again, while rules are written and after the re-run with them: the model of a clang 18 run, drawn by the panel's script in a headless browser rather than in VS Code, so in other colors. `side-expand-before.png` and `side-expand-after.png` are `lookup_row`'s Checkers tab before and after the side pane's expand button, drawn the same way. `agent-expand-before.png` and `agent-expand-after.png` are Agent mode before and after the step pane's expand button, drawn the same way: the session's four steps ran on the demo with that clang, and its model was a scripted stand-in like the one in `test/agent.test.ts`, so the answer is an illustration. `z3-crosscheck.png`, `z3-solver.png` and `z3-solver-graph.png` are the demo's `z3_refined`, the last two drawn from the dumps of Homebrew clang 19.1.7 in `test/fixtures/z3solver/`. `taint-own-checker.png` is drawn from the saved plugin run `with-clang-taint.handle_request` of that clang in `test/fixtures/taint/plugin/`. `checker-presets.png` is the demo's `taint_flow.c` as a whole TU with the *Security* preset picked, and `egraph-off.png` the demo's `fill_buffer` with the exploded graph off: models of clang 18 runs, drawn by the panel's script in a headless browser. `agent-tu-reports.png` and `agent-project-reports.png` are VS Code itself (code-server 4.102) on zlib with clang 18 and the *Security* preset: Agent mode asked about the whole TU of `gzread.c`, and, after *Analyze Project*, about the project. The steps ran on zlib; the model was a scripted stand-in, so the answers are illustrations. `agent-table.png`, in the README and `docs/agent.md`, is VS Code itself (code-server 4.102.2, *Default Light Modern*) on FFmpeg 7.1 (a partial build under Bear: 113 TUs of `libavutil` and `libswscale`) with Ubuntu clang 18.1.3 and `core`, `deadcode` and `unix` as the checkers, after *Analyze Project*: its step ran on FFmpeg, and the model was a scripted stand-in that put the step's counts in a Markdown table, so the answer is an illustration. `tu-failed.png` is VS Code (code-server 4.102) on FFmpeg 7.1's `libavfilter/af_afftdn.c` with clang 18, CTU on, `max-nodes` 0 and `-analyzer-max-loop` 20 in the project defaults, and `csaInspector.tuTimeoutSeconds` set to 20, so that its whole-TU run stops at the limit on `process_command`. `analyze-menu.png` and `long-message.png` are VS Code itself (code-server 4.102) on FFmpeg 7.1's `libavformat/oggparsetheora.c` with clang 18 and `core` plus `optin.performance.Padding` as its checkers: the header's *Analyze* menu open on `theora_header`, then the reports of the whole TU with the padding report's message folded. `budget-cut.png` is the same TU with the default `max-nodes`, the Reports tab under the reports. `ctu-stale.png` is FFmpeg's `libavformat/ogg/demuxer/theora.c` (a partial build under Bear: 120 TUs of `libavutil` and `libavformat`) with a CTU index Ubuntu clang 18.1.3 built, run with Ubuntu clang 19.1.1: the alert is what `ctuRunAlerts()` makes of that run, drawn by the panel's script in a headless browser. `project-scan-checkers.png` and `project-scan-menu.png` are the Checkers tab and the *Analyze* menu of FFmpeg 7.1's `libavfilter/af_afwtdn.c` as a whole TU: a clang 18 run of its own checkers (2 reports in 65 functions), with the checker settings of a real FFmpeg workspace (no project defaults, nine files with a list of their own), and the *Clang defaults* preset picked and not saved; drawn by the panel's script in a headless browser. `checkers-left-out.png` is the same function with `core`, `unix`, `alpha.unix.Stream`, `alpha.core.SizeofPtr` and `alpha.security.cert.pos.34c` as its checkers (clang 18 has the last three, clang 19 does not), run with Ubuntu clang 19.1.1: the alert is `leftOutAlert()` of that run's `leftOut`, drawn the same way |
| `docs/` | these documents |

## Adding a view or a debug checker

1. Run it: add a method to `ClangRunner` if the flags are new, and call it from
   `analyze()` in `src/analysis.ts` (every run there happens in parallel). Debug
   dumps go through `runDebugChecker()`, so they run without the default
   checkers.
2. Parse it in `src/parsers.ts`. Parsers must not throw on unknown lines: keep
   them out of the result, because the text changes between LLVM releases.
3. Add the parsed result to `Analysis` (`src/analysis.ts`), and what the panel
   draws of it to `InspectorModel` in `src/panel.ts` (filled in by
   `panelModel()` in `src/extension.ts`); render it in
   `media/main.js` (a `tabX(m)` function and an entry in `TABS`). Graphs go
   through `dot.ts` and `graphView()`; give nodes stable ids so the panel can
   select them.
4. For a `debug.*` checker, add its entry to `DEBUG_CHECKERS` in
   `src/debugCheckers.ts`. The coverage test fails until every checker of the
   clang under test has one.
5. Add a fixture and a test, and update [features.md](features.md) and
   [debug-checkers.md](debug-checkers.md).

## Dump formats the parsers rely on

Checked against clang 18. When a view is empty, the Raw tab shows what clang
printed.

**`debug.DumpCFG`**

* A function starts with its pretty-printed declaration on a non-indented line,
  followed by the ENTRY block. Other non-indented lines end a multi-line element,
  such as `int d = ({ … });` or a lambda.
* Block headers: ` [B4]`, ` [B5 (ENTRY)]`, ` [B0 (EXIT)]`, ` [B1 (NORETURN)]`,
  ` [B9 (INDIRECT GOTO DISPATCH)]`.
* Elements are `   N: text`. Earlier elements are referenced as `[Bb.k]`. Trailing
  annotations: `(ImplicitCastExpr, Kind, type)`, `(CXXConstructExpr, [Bx.y], T)`
  (construction contexts can point forward), `(OperatorCall)`, `(BindTemporary)`,
  `(CXXRecordTypedCall, …)`.
* A `DeclStmt` prints its initializer literally (`int b = 0;`). The comma
  operator prints as `…, [Bx]` and a statement expression as `({ …; [Bx] })`.
* `T: …` is the terminator; a range-for terminator spans two lines.
* `Preds (n): B1 B2 …` and `Succs (n): …` wrap after 8 blocks. A successor
  printed `B3(Unreachable)` is an edge clang pruned; `NULL` is a missing one.
* Markers that are not statements: `(Implicit destructor)`, `(Lifetime ends)`,
  `(LoopExit)`, `CFGScopeBegin(…)`, `CFGNewAllocator(…)`, …

**`debug.DumpLiveVars`**: per block, `[ B3 (live variables at block exit) ]`
followed by `name <file:line:col>` lines, sorted by declaration location. Without
`-analyze-function`, one dump per function in the order of the CFG dumps.

**Exploded graph** (`-analyzer-dump-egraph`): a dot file whose node labels are
escaped JSON. `unescapeEGraphLabel()` decodes them in one pass; a label whose
program state is not valid JSON keeps its program points.
`CallEnter`, `CallExitBegin` and `CallExitEnd` points carry no callee; the frames
come from `program_state.environment.items[]` (`lctx_id`, `calling`, `location`)
and the tag `ExprEngine : Conservative eval call`, see
[Calls in the exploded graph](architecture.md#calls-in-the-exploded-graph).

**`debug.Stats`, `debug.ExprInspection`**: ordinary warnings on stderr, parsed by
`parseClangDiagnostics()` and grouped with their notes into reports.

## Liveness derivation

`src/liveness.ts` rebuilds per-element effects from the CFG text, using the rules
of clang's `LiveVariables` with `killAtAssign`, the mode the analyzer uses:

| Element | Effect |
| --- | --- |
| a reference to a tracked variable | use, unless it is the direct left side of a plain `=` |
| `x = …`, `x op= …` (left side a reference to `x`) | def `x`, unless `x` is a reference |
| a declaration (`DeclStmt`) | def its variable, references included |
| `++x`, `--x` | use only |
| an implicit destructor `[Bx.y].~T()` | use its variable |
| the terminator | nothing (its condition is an earlier element) |

Tracked variables are the parameters, non-static locals, and every name clang
prints. Globals, static locals, `extern` and `thread_local` variables are never
tracked. Effects compose in gen/kill form, so a block's use is what it reads
before any write and its def is everything it writes. Elements are grouped into
statement rows: a row ends at an element nothing later in the block consumes;
rows consumed by the terminator are conditions, and rows consumed in another
block are parts of a bigger statement.

OUT is clang's (from `debug.DumpLiveVars`), or a fixpoint over the derived sets
when the dump is missing. A block whose successors' IN don't add up to clang's OUT
is reported as a mismatch (⚠ in the panel). `scripts/check-liveness.js` found no
mismatch over about 7,900 functions (48,800 blocks) of C and C++ code with
clang 18.

## Installing a build

```sh
scripts/install-vscode-server.sh
```

builds `csa-inspector.vsix` and installs it into the VS Code Server on this
machine (for Remote-SSH), or into the local VS Code when there is no server. Run
it on the machine that runs clang, then reload the window. To build only the
package: `npm run package`.

`package.json` stays at `0.1.0`. `scripts/package.js` packs each commit as
`0.1.<number of commits>` (`vsce package <version> --no-update-package-json`),
so an update is a new version to VS Code: it goes into its own folder, the open
windows keep the old one until they reload, and VS Code marks the extension as
waiting for a reload. Packing uncommitted changes gives the same version as the
commit, which installs over the running files; `src/install.ts` notices that
and the panel asks for a reload.

## Conventions

* **Works over Remote-SSH.** The host side may only run clang and
  `clang-extdef-mapping`. Anything else (layout, rendering) happens in the
  webview.
* **Never run** `debug.View*` (they open a viewer on the host) or
  `debug.CheckerDocumentation` (its `evalCall` claims every call).
* **New analyzer knobs go through `.vscode/csa-inspector.json`**, so they are
  per file, versionable, and show up in the re-run diff.
* **UI text is terse.** Users know how checkers work; say what the panel can't
  show on its own (errors, limits, the next action), not how CSA works.
* **Docs stay current.** A change to how parts fit together updates
  [architecture.md](architecture.md); a user-visible change updates
  [features.md](features.md).
