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
| `--rules FILE` | more rules, after `rules.json`: a project's own (repeatable) |
| `--check` | then run `clang -fsyntax-only` on every entry and list what still fails (exit status 1 if anything does) |
| `-j N` | parallel clang runs (default: CPUs) |

## What it does to each entry

1. `--map` prefixes are replaced; `@file` response files are expanded;
   `command` becomes `arguments`; the file path is made absolute.
2. Entries clang can't analyze are left out: assembler sources (`.s`, `.S`),
   preprocessing only (`-E`, `-M`, `-MM`), anything that isn't a C, C++ or
   Objective-C source.
3. The compiler, launchers (`ccache`, `sccache`, `distcc`, `icecc`), other
   inputs, `-c`, `-o`, dependency-file and linker flags are taken out.
4. The rules in `rules.json` (then `--rules` files) leave flags out or rewrite
   them.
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

Flags with a known problem in clang, so that a transform doesn't depend on what
one clang version happens to reject, and so that the reason is written down.
Each rule matches with exactly one of:

| Key | Matches |
| --- | --- |
| `flag` | the whole argument: `"-fconserve-stack"` |
| `prefix` | its start: `"-mpreferred-stack-boundary="` |
| `regex` | a JavaScript regular expression: `"^-Werror(=.*)?$"` |

and may have:

| Key | |
| --- | --- |
| `replace` | the arguments to put in its place, `$1`… from `regex`. Without it the flag is left out |
| `value` | `true` when the flag takes the next argument as its value (`--param max-inline-insns=10`) |
| `compilers` | `"gcc"`: only for gcc, g++, cc, c++ and cross gccs |
| `why` | shown in reports |

The first rule that matches an argument applies. What the rules cover now:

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

### Adding a rule

When the report lists a flag under "no rule yet", or `--check` shows a file that
still fails:

1. Add the rule to `rules.json` with a `why`. Use `flag` or `prefix` when they
   do; keep `regex` anchored (`^…$`).
2. Add the flag to the `applies the checked-in flag rules` test in
   `test/pipeline.test.ts` and run `npm test`.

For rules only one project needs (a board's `-mcpu`, an in-house plugin), keep a
file next to the project and pass it with `--rules`:

```json
{
  "rules": [
    { "prefix": "-fstack-usage-db=", "why": "our patched gcc only" },
    { "regex": "^-mcpu=(cortex-a7)$", "replace": ["-mcpu=$1", "-mfloat-abi=hard"], "why": "the board's float ABI, our gcc's default" }
  ]
}
```
