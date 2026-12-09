# What the analyzer misses on C++

Where the Clang Static Analyzer stops short on C++ code, how CSA Inspector
shows it, and what there is to try. Every row was checked with clang 18. The
functions named are in `test/fixtures/` (`paths/paths.cpp`, `gaps/`,
`src/cxx.cpp`), and the tests keep the rows true for the clang they run with.
To try them in VS Code, the demo project has one function per gap in
[`examples/demo/src/gaps.cpp`](../examples/demo/src/gaps.cpp); `containers.cpp`,
`stl.cpp` and `inheritance.cpp` beside it have more cases for containers, the
standard library and class hierarchies, each with the result in its comment.

Three things go wrong, in this order of how visible they are:

1. a path stops before the code you care about;
2. a call is not looked into, so its result is an unknown value;
3. a bug is found on a path, and clang then prints no warning for it.

## Paths that stop

The exploded graph's toolbar counts them (*paths cut short*), the last node of
such a path says why under *Path ends here*, and the CFG draws the blocks no
path entered dashed, each with what kept the analysis out.

| Code | What clang does | To try |
| --- | --- | --- |
| `throw` | The path ends at the `throw`. No path ever enters a `catch` block: a bug in a handler is not seen (`throw_caught`). | nothing |
| A call that throws, inside `try` | clang's CFG has no edge from the call to the handler, so the handler is dead code for the analyzer (`callee_throws`). | nothing |
| `typeid`, `noexcept(e)`, `co_await`, `co_yield`, `co_return`, `__try`, OpenMP directives | The engine has no transfer function for the statement: the path ends there, and what follows is not analyzed (`noexcept_stops`). A coroutine body stops at its first `co_await`. | nothing |
| A loop | A block entered more than 4 times on one path ends the path (`loop_bound`). A range-for over a `std::vector` hits it too: `begin()`, `end()` and the iterator's operators are not inlined, so the condition never becomes known. | `unroll-loops=true` for known bounds, `widen-loops=true`, or a higher `-analyzer-max-loop` (**Options**, *Budget and exploration*) |

## Calls the analyzer does not look into

The toolbar counts them (*calls not inlined*), and *Calls* lists each with its
reason, see [Calls that were not inlined](features.md#calls-that-were-not-inlined).

| Code | What clang does | To try |
| --- | --- | --- |
| Methods of standard containers and their iterators (`std::vector`, `std::string`, `std::map`) | Not inlined while `c++-container-inlining=false`. `v[5]` on a vector of three is not reported, with inlining on either (`vec_oob`). | `c++-container-inlining=true` |
| Constructors and destructors of objects the analyzer did not model: some temporaries, array elements, `std::default_delete` in a `unique_ptr` | Evaluated without inlining. | nothing |
| A virtual call on an object of unknown dynamic type | One path inlines the method of the static type, one does not (`virtual_unknown`). | `ipa` |
| A function defined in another file | Needs CTU. CTU's importer rejects `CXXParenListInitExpr`, concepts and `requires` (libstdc++'s `<compare>` has them under C++20), and silently refuses a body compiled with another C++ standard (`t_paren_init`, `t_requires`, `t_old`). For one C++ file it loads at most 8 other files and silently leaves the rest out (`ctu_limit` in the demo's `ctu_limit.cpp`). | a newer clang, the same `-std` for both files, `ctu-import-cpp-threshold` |
| A variadic function, a call through a pointer of unknown target | Never inlined. | nothing |

## Bugs found, then not reported

The node carries the report (red when its checker is the focus checker), but there is no warning. The header and the
exploded graph's toolbar count them (*reports not emitted*), the node says why
under *Report not emitted*, and the Reports tab lists them.

| Code | What clang does | To try |
| --- | --- | --- |
| The error is inside `std::`: `*p` on an empty `std::unique_ptr` is found in `unique_ptr::operator*` | Dropped (`suppress-c++-stdlib`, `dropped_in_std`). With libstdc++ a second visitor drops it too: the null comes back from an inlined `get()` (`suppress-null-return-paths`). | `suppress-c++-stdlib=false`, then `suppress-null-return-paths=false`; the report is *Returning null reference* in `unique_ptr.h`. For smart pointers, the checker `alpha.cplusplus.SmartPtr` with `cplusplus.SmartPtrModeling:ModelSmartPtrDereference=true` reports at the use instead. |
| The path went through a library function that has a branch: `auto p = std::make_shared<int>(1); int *n = nullptr; return *n;` | Dropped: every report that tracks a variable (null dereference, division by zero, undefined value) is discarded when an inlined system-header function with a branch returned without writing that variable (`NoStoreFuncVisitor`, `dropped_after_call`). The same happens after a call of a `std::function`. | `c++-stdlib-inlining=false`, which gives up the inlining itself |
| The error is in your code, called back by the library: the lambda in `std::function<int(int)> div = [](int d) { return 100 / d; }; div(0);` | Dropped the same way: the constructor of the `std::function` has a branch (`dropped_in_callback`). | nothing: with `c++-stdlib-inlining=false` the lambda is not called |

## Taint

The taint checker's sources, propagations and sinks are C library functions.
[*Taint propagation*](features.md#taint-propagation) in the Checkers tab shows
where a taint stops (`t_string` and `t_method` are in `taint/flows.cpp`).

| Code | What clang does | To try |
| --- | --- | --- |
| `std::string cmd = e; system(cmd.c_str());` with a tainted `e` | The constructor is not inlined, and the string it makes has values of its own: *not propagated* at the constructor, and no report for `system()` (`t_string`). | `c++-container-inlining=true` follows the taint into the constructor (libstdc++ copies with `__builtin_memcpy`, a propagation), and `system()` is still not reported |
| `std::stoi(e)` | The taint is lost at the temporary `std::string` the call makes of `e`. | `std::atoi(e)`, `std::strtol` |
| `std::cin >> n` | No source: `n` is not tainted. | nothing |
| A method of an object that holds the tainted pointer: `int size() const { return std::atoi(raw); }` | Inlined and followed: the propagation is a step in **r.size()**, and the index it returns is reported (`t_method`). | |

## Not modeled, and nothing to show

| Code | What clang does |
| --- | --- |
| `*o` on an empty `std::optional` | No report and no sink: the read is not known to be wrong. |
| `dynamic_cast<D *>(b)->v` | The path where the cast fails is dropped without a report, like any pointer that may be null. The node is a sink, *a dropped null path*. |
| `dynamic_cast<D *>(b)` on a `new Base`, `static_cast<D *>(b)` to a type the object does not have | The failed cast is not seen: the pointer stays non-null and a call through it runs the base's method. On a local object the `dynamic_cast` gives null, and the call through it is reported. |
| What a container holds: `v.push_back(nullptr); *v[0]`, `v[5]` on a vector or `std::array` of three | No report: the elements and the size are not modeled. `alpha.cplusplus.IteratorRange` finds `*v.end()`, `*std::find(…)` with `AggressiveStdFindModeling=true`, and `m.find(k)->second` on an empty map with `c++-container-inlining=true`. |
| An iterator used after `push_back` | No report, with `alpha.cplusplus.InvalidatedIterator` on. |
