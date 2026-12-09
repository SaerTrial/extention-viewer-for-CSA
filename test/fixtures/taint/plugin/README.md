# A taint checker that is not clang's

Test data for `src/taint.ts`: what the taint steps make of checkers that use
clang's taint API (`clang/StaticAnalyzer/Checkers/Taint.h`) from a plugin.
Building a plugin needs clang's headers, which the clangs the tests run with do
not have, so the runs are saved here.

`TaintDemo.cpp` has three checkers:

| Checker | What it does |
| --- | --- |
| `demo.PacketSource` | taints what `read_packet()` returns (`checkPostCall`), and the first parameter of `handle_request()` when the analysis starts there (`checkBeginFunction`) |
| `demo.QuerySink` | reports `exec_query()` on a tainted argument as *Query built from a request*, with the argument as the report's range |
| `demo.TaintPrinter` | only prints the taint map (`taint::printTaint` in `printState`) |

`q.c` is the file they were run on.

## The runs

`clang-19.1.7/` is Homebrew's clang 19.1.7 on macOS. Each run is the extension's
exploded-graph run (`ClangRunner.runExplodedGraph`) of one function, with the
plugin loaded through the file's *Extra -cc1 flags* (`-load`, then the path of
`TaintDemo.dylib`): `<name>.dot.gz` is the exploded graph, `<name>.stderr` what
clang printed. The two are of two runs: the graph of a first one, the output of
a later one with `-fdiagnostics-print-source-range-info`, which puts the ranges
of each warning behind its location. The later run's graph is the first one's
but for the pointer values in it. The directory the runs were made in reads
`/fixtures` in both, the one of the dot file `/fixtures/tmp-plugin`.

| Name | Checkers | Function |
| --- | --- | --- |
| `with-clang-taint.from_call` | `core`, `demo.PacketSource`, `demo.QuerySink`, `alpha.security.taint.GenericTaint`, `alpha.security.ArrayBoundV2` | `from_call` |
| `with-clang-taint.handle_request` | the same | `handle_request` |
| `with-clang-taint.to_index` | the same | `to_index` |
| `printer-only.from_call` | `core`, `demo.PacketSource`, `demo.QuerySink`, `demo.TaintPrinter` | `from_call` |

With `GenericTaint` in the run clang's own taint checker prints the map (under
`alpha.security.taint.TaintPropagation`, its tracking part). In the last run
nothing of clang's taint checker is on, and `demo.TaintPrinter` prints it.
Without either, the dump has no taint map and there is nothing to read.

## Making them again

Build the plugin against the clang that will load it (the command is at the top
of `TaintDemo.cpp`; on Linux `-shared -fPIC` without `-undefined
dynamic_lookup`, and `.so`). In the panel: the two lines `-load` and the
library's path under *Extra -cc1 flags* in **Options**, the checkers of a row
above typed into the checker field of the **Checkers** tab, and the function
picked. The **Raw** tab then has the command and what clang printed; the dot
file it names is the graph. Another run gives the same warnings and notes, not
the same bytes: the times and the dot file's name are its own.
