# compile-db: compile commands for clang

A `compile_commands.json` records what the build's compiler was given. When that
compiler is gcc (or a cross gcc), clang refuses some of it, and the analyzer
gets no AST for the file. `compiler_cmd_transformer.sh` writes a copy that the
clang you analyze with takes as it is. Make the database however the project
builds (Bear, CMake, compiledb, a build wrapper), transform it on the machine
that builds the project, and open the result in CSA Inspector.

```sh
# in the project, after building it under Bear: bear -- make -B
<this repo>/tools/compile-db/compiler_cmd_transformer.sh \
    --src gcc --dst ~/llvm/bin/clang \
    compile_commands.json --out compile_commands.clang.json --check
```

It needs Node.js 20+ and a built checkout of this repository (`npm install &&
npm run compile`).

| Option | |
| --- | --- |
| `--dst CLANG` | the clang that will analyze the project (default `clang`). What it rejects depends on its version, so it is asked |
| `--src NAME` | which commands to transform: `gcc` (default: gcc, g++, cc, c++ and cross gccs), `any`, or part of a compiler name (`arm-none-eabi`). Other commands are copied as they are |
| `--out FILE` | where to write (default: standard output; the report goes to standard error) |
| `--map FROM=TO` | replace a path prefix first, for a database made in a container or on another machine (repeatable) |
| `--rules FILE` | your own rules to delete, replace or add flags (see below), before `rules.json` (repeatable) |
| `--check` | then run `clang -fsyntax-only` on every entry and list what still fails (exit status 1 if anything does) |
| `-j N` | parallel clang runs (default: CPUs) |

## Deleting, replacing and adding flags

Write the rules in a JSON file and pass it with `--rules`:

```sh
compiler_cmd_transformer.sh --src gcc --dst ~/llvm/bin/clang --rules my-rules.json \
    compile_commands.json --out compile_commands.clang.json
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
* `"compilers": "gcc"` applies the rule to gcc, g++, cc, c++ and cross gccs only.
* `"why"` is shown in the report; without it, the file and rule number are.
* Your files come first, in the order given, then `rules.json`. The first rule
  that matches a flag applies, so yours win over the checked-in ones (for
  example `{ "flag": "-Werror", "replace": ["-Wall"] }`). A flag a rule put
  in isn't matched again.

On `gcc -O2 -march=native -mtune=generic` and `gcc -O2 -march=haswell
-mtune=generic -Werror`, the example above writes `clang -O2 -march=x86-64-v3
-DCSA_ANALYSIS=1` for both, and the report lists each change (the last line is
from `rules.json`):

```
Changed by the rules:
  -mtune=generic (2): tuning doesn't matter to the analyzer
  + -DCSA_ANALYSIS=1 (2): my-rules.json #3
  -march=native → -march=x86-64-v3 (1): the CPU the analysis assumes
  -march=haswell → -march=x86-64-v3 (1): the CPU the analysis assumes
  -Werror (1): turns clang's own warnings into errors and stops the AST
```

After the rules, the `--dst` clang is asked about what is left (step 5 below);
whatever it still rejects is left out and listed under "no rule yet". The
extension itself applies only the checked-in `rules.json` at each run, so for
your own rules, transform first and open the result.

## What it does to each entry

1. `--map` prefixes are replaced; `@file` response files are expanded;
   `command` becomes `arguments`; the file path is made absolute.
2. Entries clang can't analyze are left out: assembler sources (`.s`, `.S`),
   preprocessing only (`-E`, `-M`, `-MM`), anything that isn't a C, C++ or
   Objective-C source.
3. The compiler, launchers (`ccache`, `sccache`, `distcc`, `icecc`), other
   inputs, `-c`, `-o`, dependency-file and linker flags are taken out.
4. The `--rules` files, then `rules.json`, delete, replace or add flags.
5. `clang --analyze -### <flags> <file>` asks the driver about what is left (it
   checks the arguments and runs nothing, about 25 ms). Whatever it still
   rejects is left out, and the report lists it under "no rule yet".
6. For a cross compiler (`arm-none-eabi-gcc`, `arm-buildroot-linux-gnueabihf-gcc`)
   whose target differs from clang's: `--target=` its `-dumpmachine`,
   `--sysroot=` its `-print-sysroot`, and `-isystem` for each directory it
   searches (`-E -v`), except gcc's own `include` and `include-fixed`: clang
   has its own builtin headers. The cross compiler has to run where the
   transformer runs.

The entry is written as `[<--dst>, <flags>..., -c, <file>]`, with `directory`,
`file` and `output` kept.

CSA Inspector applies steps 3 to 5 by itself to a database that wasn't
transformed, at each run, and shows what it left out in the Options tab; step 6
is the transformer's only, since it runs the cross compiler.

## rules.json

The checked-in rules, in the same format: flags with a known problem in clang,
so that a transform doesn't depend on what one clang version happens to reject,
and so that the reason is written down. What they cover now:

* flags that make the AST fail with any compiler: `-Werror`, `-Werror=…`,
  `-pedantic-errors` (clang's own warnings become errors), colored diagnostics
  (`-fdiagnostics-color=always` can't be parsed);
* gcc plugins (`-fplugin=`, which clang would load as its own) and gcc's
  `-fanalyzer`;
* gcc-only flags clang rejects, many from Linux kernel builds:
  `-fconserve-stack`, `-mindirect-branch=`, `-mpreferred-stack-boundary=`,
  `-fno-allow-store-data-races`, …;
* rewrites: `-fsanitize=bounds-strict` → `-fsanitize=bounds`,
  `-Wimplicit-fallthrough=N` → `-Wimplicit-fallthrough`;
* gcc-only warnings and `--param`: clang only warns about them, but the warnings
  end up in every run's output.

When the report lists a flag under "no rule yet" that every project would hit,
or `--check` shows a file that still fails, add a rule here rather than in a
project's file:

1. Add it to `rules.json` with a `why`. Use `flag` or `prefix` when they do.
2. Add the flag to the `applies the checked-in flag rules` test in
   `test/pipeline.test.ts` and run `npm test`.
