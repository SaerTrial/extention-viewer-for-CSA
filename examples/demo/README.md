# CSA Inspector demo project

A small C/C++ project with known analyzer findings, for trying CSA Inspector.

```sh
examples/demo/setup.sh --clang /path/to/your/clang ~/Development/csa-inspector-demo
```

`setup.sh` copies the project, writes `compile_commands.json` with absolute paths,
and writes `.vscode/settings.json` (which clang to use) and
`.vscode/csa-inspector.json` (per-file checkers). Open the folder in VS Code
(with Remote-SSH, on the machine where clang lives).

To update a demo folder after a new version, run it again without `--clang`:

```sh
examples/demo/setup.sh ~/Development/csa-inspector-demo
```

The example files are replaced, the `.vscode` files stay as you saved them, and
an example file that has no entry in `.vscode/csa-inspector.json` gets its
checkers, under the names the folder's clang has for them.

| File | What to look at |
| --- | --- |
| `src/buffer.c` | `unix.Malloc`: a leak on an error path and a use after free. **Checkers** tab → `unix.DynamicMemoryModeling` timeline (Allocated → Released). **Reports** → step through both paths. |
| `src/report.c` | `core.DivideZero` that only CTU finds, because `scale_factor()` is in `table.c`. **Options** → *Build CTU index*, re-run, and the bug path steps into `table.c`. |
| `src/inspect.c` | `debug.ExprInspection`: `clang_analyzer_eval`, `dump`, `explain`, `numTimesReached`, `printState`. Results and the state tree are in **Reports**. |
| `src/loops.c` | Budget and loop options. `checksum`: at default settings the loop hits the block visit limit (`-analyzer-max-loop` in **Options**, 4 by default), and the header and the Reports tab show where the analyzer stopped. `sum_to_eight`: with `src/loops.c` open, set `unroll-loops` to true (Options, scope *This file* or *Project defaults*, **Save & re-run**) and the Reports tab shows `TRUE`; the bar under the header shows the node count going up and the block visit limit going away. `sum_to_thousand`: set `widen-loops` to true and it shows `TRUE` and `FALSE`; by default neither function gets past its loop. |
| `src/z3.c` | The Z3 crosscheck, one function per verdict: `z3_refuted` and `z3_refined` are paths the range solver takes and Z3 refutes, `z3_kept` is a real division by zero. **Exploded graph** → *Report nodes* → **Z3 crosscheck** walks from the report back to the root and shows the ranges the query gets. *Check with Z3* needs a clang built with Z3 (Homebrew's llvm is). |
| `src/z3solver.c`, `src/z3solver.cpp` | Z3 as the solver (`-analyzer-constraints=z3`), one function per difference to the range solver: a branch Z3 finds infeasible inside an inlined call (`z3s_call`), in a loop (`z3s_loop`) and after a C++ member call (`z3s_method`), a false branch (`z3s_false`), a `case` (`z3s_switch`), a condition Z3 folds to a constant (`z3s_fold`), a state a checker split off that Z3 has no values for (`z3s_split`), and the same paths with more nodes (`z3s_merge`). **Exploded graph** → **Constraint solver** → *Compare* lines up the two graphs; *Use the Z3 solver* shows Z3's own, with the path condition of every node. Works on `z3.c` too. Needs a clang built with Z3. |
| `src/taint.c` | Taint: an index from `getenv` used unchecked. `debug.TaintTest` marks every tainted expression. |
| `src/taint_flow.c` | Taint from a source to a sink, one function per shape: straight into `system()` (`run_command`), through `snprintf()` (`list_directory`), through `atoi()`, arithmetic and an inlined call into an array index, which the array bound checker reports (`scaled_index`), and lost at a call into `table.c` (`lookup_row`). **Checkers** → select the taint checker → *Taint propagation* lists the steps. For `lookup_row` the last step says why the taint stops, and its *Build CTU index* gets the index reported. |
| `src/gaps.cpp` | C++ where the analyzer stops short, one function each, with a comment on where to look: `throw` and `typeid` end the path (dashed blocks in **CFG**), the loop bound (**Set unroll-loops=true** on the sink node, or `-analyzer-max-loop` 11 in **Options**), a false positive from a `std::vector` method that is not inlined, reports found but not emitted (after a library call with a branch, inside `std::unique_ptr`), and two CTU calls into `gaps_lib.cpp`: one CTU inlines, one its importer can't import. C++20, with `third_party/` as a system include directory. |
| `src/ctu_limit.cpp` | The CTU import limit. `ctu_limit` calls into nine files, `src/ctu_limit/stage1.cpp` to `stage9.cpp`, and for one C++ file CTU loads at most eight (`ctu-import-cpp-threshold`). **Options** → *Build CTU index*, then **Exploded graph** → *Calls*: `stage1` to `stage8` are inlined and marked **CTU**, `stage9` is not, and its row names the limit. *Set ctu-import-cpp-threshold=32* re-runs, and the division by zero behind `stage9` is reported. Or **Options** → *Compare values* with `ctu-import-cpp-threshold` and `1, 4, 8, 9`: only 9 has the report. |
| `src/containers.cpp` | Standard containers and iterators, one function per case, with the result in its comment: found by the iterator checkers (`iter_past_end`, `iter_mismatch`), found after an option (`find_end_deref`, `map_find_end`, `average`), and missed (an index past the end, a null pointer stored in a vector, an invalidated iterator). |
| `src/stl.cpp` | Smart pointers, moves, `std::optional`, `new` and `delete`, lambdas, `std::function` and algorithms. `function_object` and `shared_ptr_null` are found and not reported. |
| `src/inheritance.cpp` | Base and derived classes: virtual calls on a known and an unknown dynamic type (`devirt_*`), slicing, casts, constructor and destructor chains (`dtor_chain` in the **Exploded graph**), a second base class, and the checkers for virtual calls in constructors, a non-virtual destructor and an unset field. |
| `src/shapes.cpp` | C++ names and overloads in the **Call graph**. A division by zero is reached through an inlined method. |
| `src/main.c` | Calls the rest; a good start for the call graph. |

`make` builds the program, but the analysis doesn't need a build.
