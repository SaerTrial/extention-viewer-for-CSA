// compiler_cmd_transformer: make a compile_commands.json from a gcc build
// clang-ready. Run it through tools/compile-db/compiler_cmd_transformer.sh; see
// tools/compile-db/README.md.
import * as fs from 'fs';
import * as path from 'path';
import { parseCompileDb } from '../compileDb';
import { findClang } from '../findClang';
import { loadFlagRules } from '../flagRules';
import { checkCompileDb, formatReport, transformCompileDb } from '../transform';

const USAGE = `usage: compiler_cmd_transformer.sh --compiler NAME compile_commands.json --out FILE [--check]

Writes a copy of a compile_commands.json that clang takes as it is.

  --compiler NAME  the compiler the build used. Its commands get the rules in
                   tools/compile-db/rules/NAME.json. Default: gcc (gcc, g++,
                   cc, c++ and cross gccs). "any": every command, each with
                   the rules of its own compiler. Part of a compiler's name
                   (arm-none-eabi): only those commands.
  --out FILE       where to write it (default: standard output)
  --check          then compile every entry with clang -fsyntax-only and list
                   what still fails (exit status 1 if anything does)
  --clang PATH     the clang that will analyze the project. Default:
                   $CSA_CLANG, else the most capable clang on PATH or in the
                   usual install places, which is the one the extension picks
  --map FROM=TO    replace the path prefix FROM with TO first, for a database
                   made on another machine or in a container (repeatable)
  --rules FILE     your own rules to delete, replace or add flags, for every
                   compiler or one toolchain's, applied before the ones in
                   tools/compile-db/rules/ (repeatable)
  -j N             parallel clang runs (default: number of CPUs)

--src and --dst are the old names of --compiler and --clang.
`;

/** A mistake in the command line: say so, with the options. */
function fail(msg: string): never {
  process.stderr.write(`compiler_cmd_transformer: ${msg}\n\n${USAGE}`);
  process.exit(2);
}

/** Something the machine lacks: the options would not help. */
function stop(msg: string): never {
  process.stderr.write(`compiler_cmd_transformer: ${msg}\n`);
  process.exit(2);
}

async function main(argv: string[]) {
  let named: string | undefined;
  let src = 'gcc';
  let out: string | undefined;
  let input: string | undefined;
  let check = false;
  let jobs: number | undefined;
  const maps: { from: string; to: string }[] = [];
  const ruleFiles: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => (i + 1 < argv.length ? argv[++i] : fail(`${a} needs a value`));
    if (a === '-h' || a === '--help') {
      process.stdout.write(USAGE);
      return 0;
    } else if (a === '--clang' || a === '--dst') {
      named = value();
    } else if (a === '--compiler' || a === '--src') {
      src = value();
    } else if (a === '--out' || a === '-o') {
      out = value();
    } else if (a === '--map') {
      const m = /^(.+?)=(.+)$/.exec(value()) ?? fail('--map takes FROM=TO');
      maps.push({ from: m[1].replace(/\/+$/, ''), to: m[2].replace(/\/+$/, '') });
    } else if (a === '--rules') {
      ruleFiles.push(value());
    } else if (a === '--check') {
      check = true;
    } else if (a === '-j') {
      jobs = Number(value());
      if (!(jobs >= 1)) {
        fail('-j takes a number');
      }
    } else if (a.startsWith('-')) {
      fail(`unknown option ${a}`);
    } else if (input) {
      fail('one compile_commands.json at a time');
    } else {
      input = a;
    }
  }
  if (!input) {
    fail('which compile_commands.json?');
  }
  let text: string;
  try {
    text = fs.readFileSync(input, 'utf8');
  } catch (e) {
    fail(`can't read ${input}: ${(e as Error).message}`);
  }
  const db = parseCompileDb(text);
  if ('error' in db) {
    fail(`${input} is ${db.error}`);
  }
  let rules;
  try {
    rules = loadFlagRules(ruleFiles);
  } catch (e) {
    fail((e as Error).message);
  }
  const choice = await findClang({ named: named ? { clang: named, from: '--clang' } : undefined });
  if (!choice) {
    stop('no clang on PATH or in the usual install places; name one with --clang /path/to/clang');
  }
  if (!choice.report.clangVersion) {
    stop(choice.report.problems[0]?.text.replace(/ Set csaInspector\.clangPath.*$/, '') ?? `can't run ${choice.clang}`);
  }
  const dst = choice.clang;
  process.stderr.write(`clang: ${dst} (${choice.report.clangVersion})${choice.found ? `, found ${choice.from === 'PATH' ? 'on PATH' : 'in ' + choice.from}` : choice.from === '$CSA_CLANG' ? ', from $CSA_CLANG' : ''}\n`);
  const { entries, report } = await transformCompileDb(db.entries, { clang: dst, src, maps, rules, jobs });
  const json = JSON.stringify(entries, null, 2) + '\n';
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, json);
  } else {
    process.stdout.write(json);
  }
  process.stderr.write(formatReport(report, dst, src) + (out ? `\nWrote ${out}.` : '') + '\n');
  if (check) {
    const failed = await checkCompileDb(entries, dst, jobs);
    if (!failed.length) {
      process.stderr.write(`--check: all ${entries.length} entries compile with ${dst}.\n`);
      return 0;
    }
    process.stderr.write(`--check: ${failed.length} of ${entries.length} entries don't compile with ${dst}:\n`);
    for (const f of failed.slice(0, 20)) {
      process.stderr.write(`  ${f.file}: ${f.error}\n`);
    }
    if (failed.length > 20) {
      process.stderr.write(`  … ${failed.length - 20} more\n`);
    }
    return 1;
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`compiler_cmd_transformer: ${(e as Error).stack ?? e}\n`);
    process.exit(2);
  },
);
