# compile-db: compile commands for clang

A `compile_commands.json` records what the build's compiler was given. When that
compiler is gcc (or a cross gcc), clang refuses some of it, and the analyzer
gets no AST for the file. `compiler_cmd_transformer.sh` writes a copy that the
clang you analyze with takes as it is. Make the database however the project
builds (Bear, CMake, compiledb, a build wrapper), transform it on the machine
that builds the project, and open the result in CSA Inspector.

```sh
# in the project, after recording its build: bear --output raw_compile_commands.json -- make -B
compiler_cmd_transformer.sh --compiler gcc raw_compile_commands.json --out new_compile_commands.json --check
```

`--compiler` names the compiler the build used, and its commands get that
compiler's rules (`rules/gcc.json` for `gcc`). The script is in this directory:
put it on your PATH (`export PATH=<this repo>/tools/compile-db:$PATH`) or call
it by its path. It needs Node.js 20+ and a built checkout of this repository
(`npm install && npm run compile`).

| Option | |
| --- | --- |
| `--compiler NAME` | the compiler the build used: a toolchain with a rules file (`gcc`, the default: gcc, g++, cc, c++ and cross gccs; or one your `--rules` file names), `any` (every command, each with the rules of its own compiler), or part of a compiler name (`arm-none-eabi`). Other commands are copied as they are, and the report counts them |
| `--out FILE` | where to write (default: standard output; the report goes to standard error) |
| `--check` | then run `clang -fsyntax-only` on every entry and list what still fails (exit status 1 if anything does) |
| `--clang PATH` | the clang that will analyze the project, or its LLVM folder, when it is not the one found (see below) |
| `--map FROM=TO` | replace a path prefix first, for a database made in a container or on another machine (repeatable) |
| `--rules FILE` | your own rules to delete, replace or add flags (see below), before the checked-in ones (repeatable) |
| `-j N` | parallel clang runs (default: CPUs) |

`--src` and `--dst` are the old names of `--compiler` and `--clang`, and still
work.

### Which clang

What clang rejects depends on its version, so the transformer asks the clang
that will analyze the project. Without `--clang` that is `$CSA_CLANG` if set,
else the clang the extension would pick on this machine: the most capable one
on PATH, in the usual install places or unpacked in your home directory (see
[Which clang](../../docs/features.md#which-clang)). The first line of the
report names it:

```
clang: /usr/bin/clang (Ubuntu clang version 18.1.3 (1ubuntu1)), found on PATH
15 entries in, 15 out; 15 transformed for /usr/bin/clang.
Rules by toolchain: gcc for 15 (gcc)
Wrote new_compile_commands.json.
--check: all 15 entries compile with /usr/bin/clang.
```

## Rules by toolchain

Each command gets the rules for its compiler. `rules/` holds one file per
toolchain, and the file names the compilers it is for:

| File | For |
| --- | --- |
| [`rules/gcc.json`](rules/gcc.json) | gcc, g++, cc, c++, with a version (`gcc-13`) or a cross prefix (`arm-none-eabi-gcc`, `x86_64-linux-gnu-g++-13`) |
| [`rules/common.json`](rules/common.json) | every compiler: flags that stop the AST whatever built the project (`-Werror`, colored diagnostics) |

A command gets your `--rules` files first, then its toolchain's file, then
`common.json`. The report says which toolchain each compiler was matched to:

```
Rules by toolchain: gcc for 2 (gcc, x86_64-linux-gnu-gcc-13); none (common.json only) for 1 (clang); iar for 1 (iccarm)
```

## Deleting, replacing and adding flags

Write the rules in a JSON file and pass it with `--rules`:

```sh
compiler_cmd_transformer.sh --compiler gcc --rules my-rules.json \
    raw_compile_commands.json --out new_compile_commands.json
```

```json
{
  "rules": [
    { "prefix": "-mtune=", "why": "tuning doesn't matter to the analyzer" },
    { "prefix": "-march=", "replace": ["-march=x86-64-v3"], "why": "the CPU the analysis assumes" },
    { "add": ["-DCSA_ANALYSIS=1"] }
  ]
}
```

Each rule does one of these:

| To | Rule | Turns | Into |
| --- | --- | --- | --- |
| delete a flag | `{ "flag": "-fconserve-stack" }` | `-fconserve-stack` | |
| delete every flag that starts with something | `{ "prefix": "-mtune=" }` | `-mtune=generic` | |
| delete a flag and its value | `{ "flag": "-Xassembler", "value": true }` | `-Xassembler --noexecstack` | |
| replace a flag | `{ "flag": "-march=native", "replace": ["-march=x86-64-v3"] }` | `-march=native` | `-march=x86-64-v3` |
| set the value after a prefix | `{ "prefix": "-mcpu=", "replace": ["-mcpu=cortex-a9"] }` | `-mcpu=cortex-a7` | `-mcpu=cortex-a9` |
| keep the value after a prefix, change the prefix | `{ "prefix": "-I/builds/old/", "replace": ["-I/home/me/src/$1"] }` | `-I/builds/old/lib/include` | `-I/home/me/src/lib/include` |
| change a flag's separate value | `{ "flag": "-include", "value": true, "replace": ["-include", "csa/$1"] }` | `-include config.h` | `-include csa/config.h` |
| match with a regular expression | `{ "regex": "^-std=gnu(89\|90)$", "replace": ["-std=gnu99"] }` | `-std=gnu89` | `-std=gnu99` |
| add a flag next to another | `{ "flag": "-DNDEBUG", "replace": ["-DNDEBUG", "-DCSA_ANALYSIS=1"] }` | `-DNDEBUG` | `-DNDEBUG -DCSA_ANALYSIS=1` |
| add a flag to every command | `{ "add": ["-DCSA_ANALYSIS=1"] }` | | `… -DCSA_ANALYSIS=1` |

How they apply:

* A rule matches with exactly one of `flag` (the whole argument), `prefix` (its
  start) or `regex` (a JavaScript regular expression; keep it anchored, `^…$`).
  `add` matches nothing: its arguments go at the end of every command, once.
* Without `replace` (or with `"replace": []`) the flag is deleted.
* `$1` in `replace` is the flag's value: what follows the `prefix`, the next
  argument with `"value": true`, or the regex's first group (`$2`… the next ones).
* `"value": true`: the flag takes the next argument as its value, and the two
  are deleted or replaced together.
* `"why"` is shown in the report; without it, the file and rule number are.
* Your files come first, in the order given, then the checked-in ones. The
  first rule that matches a flag applies, so yours win (for example
  `{ "flag": "-Werror", "replace": ["-Wall"] }`). A flag a rule put in isn't
  matched again.

On `gcc -O2 -march=native -mtune=generic` and `gcc -O2 -march=haswell
-mtune=generic -Werror`, the example file above writes `clang -O2 -march=x86-64-v3
-DCSA_ANALYSIS=1` for both, and the report lists each change (the last line is
from `common.json`):

```
Rules by toolchain: gcc for 2 (gcc)
Changed by the rules:
  -mtune=generic (2): tuning doesn't matter to the analyzer
  + -DCSA_ANALYSIS=1 (2): my-rules.json #3
  -march=native → -march=x86-64-v3 (1): the CPU the analysis assumes
  -march=haswell → -march=x86-64-v3 (1): the CPU the analysis assumes
  -Werror (1): turns clang's own warnings into errors and stops the AST
```

After the rules, clang is asked about what is left (step 5 below);
whatever it still rejects is left out and listed under "no rule yet". The
extension itself applies only the checked-in `rules/` at each run, so for your
own rules, transform first and open the result.

### For one toolchain only

A file's rules apply to every compiler, unless the file names a toolchain.
This one applies only to the commands `rules/gcc.json` is for:

```json
{ "toolchain": "gcc", "rules": [ { "add": ["-include", "csa-gcc.h"] } ] }
```

For a toolchain without a file in `rules/`, also say which compilers it is
(`*` is any text, `?` one character, `[0-9]` one of them). `--compiler iar` then
transforms its commands:

```json
{
  "toolchain": "iar",
  "compilers": ["iccarm"],
  "rules": [
    { "prefix": "--cpu=", "replace": ["-mcpu=$1"] },
    { "flag": "-e", "why": "IAR language extensions" },
    { "add": ["--target=arm-none-eabi", "-D__ICCARM__=1"] }
  ]
}
```

## What it does to each entry

1. `--map` prefixes are replaced; `@file` response files are expanded;
   `command` becomes `arguments`; the file path is made absolute.
2. Entries clang can't analyze are left out: assembler sources (`.s`, `.S`),
   preprocessing only (`-E`, `-M`, `-MM`), anything that isn't a C, C++ or
   Objective-C source.
3. The compiler, launchers (`ccache`, `sccache`, `distcc`, `icecc`), other
   inputs, `-c`, `-o`, dependency-file and linker flags are taken out.
4. The `--rules` files, then the toolchain's file in `rules/`, then
   `common.json`, delete, replace or add flags.
5. `clang --analyze -### <flags> <file>` asks the driver about what is left (it
   checks the arguments and runs nothing, about 25 ms). Whatever it still
   rejects is left out, and the report lists it under "no rule yet".
6. For a cross compiler (`arm-none-eabi-gcc`, `arm-buildroot-linux-gnueabihf-gcc`)
   whose target differs from clang's: `--target=` its `-dumpmachine`,
   `--sysroot=` its `-print-sysroot`, and `-isystem` for each directory it
   searches (`-E -v`), except gcc's own `include` and `include-fixed`: clang
   has its own builtin headers. The cross compiler has to run where the
   transformer runs.

The entry is written as `[<clang>, <flags>..., -c, <file>]`, with `directory`,
`file` and `output` kept.

CSA Inspector applies steps 3 to 5 by itself to a database that wasn't
transformed, at each run, and shows what it left out in the Options tab; step 6
is the transformer's only, since it runs the cross compiler.

## The checked-in rules

`rules/` holds flags with a known problem in clang, in the same format, so that
a transform doesn't depend on what one clang version happens to reject, and so
that the reason is written down. What they cover now:

* `common.json`: flags that make the AST fail with any compiler: `-Werror`,
  `-Werror=…`, `-pedantic-errors` (clang's own warnings become errors), colored
  diagnostics (`-fdiagnostics-color=always` can't be parsed).
* `gcc.json`:
  * gcc plugins (`-fplugin=`, which clang would load as its own) and gcc's
    `-fanalyzer`;
  * gcc-only flags clang rejects, many from Linux kernel builds:
    `-fconserve-stack`, `-mindirect-branch=`, `-mpreferred-stack-boundary=`,
    `-fno-allow-store-data-races`, …;
  * rewrites: `-fsanitize=bounds-strict` → `-fsanitize=bounds`,
    `-Wimplicit-fallthrough=N` → `-Wimplicit-fallthrough`;
  * gcc-only warnings and `--param`: clang only warns about them, but the
    warnings end up in every run's output.

When the report lists a flag under "no rule yet" that every project with that
toolchain would hit, or `--check` shows a file that still fails, add a rule
here rather than in a project's file:

1. Add it to the toolchain's file with a `why`. Use `flag` or `prefix` when
   they do. A new toolchain gets a new file with `"toolchain"` and
   `"compilers"`; write its rules from a real build's database.
2. Add the flag to the `applies the checked-in flag rules by toolchain` test in
   `test/pipeline.test.ts` and run `npm test`.
