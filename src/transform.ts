// Turn a compile_commands.json recorded from a gcc build (Bear, CMake, compiledb,
// a build wrapper) into one the configured clang takes as it is. The command line
// tool is tools/compile-db/compiler_cmd_transformer.sh; the plugin does the flag part of it
// on the fly (adaptCompileFlags) for a database that wasn't transformed.
//
// Per entry:
//   - @file response files are expanded, `command` becomes `arguments`, the file
//     path is made absolute, launchers (ccache, distcc, ...) are taken out;
//   - entries that compile nothing clang can analyze are left out: preprocessing
//     only (-E, -M, -MM), assembler sources;
//   - the rules (--rules files, then the file of the compiler's toolchain in
//     tools/compile-db/rules/, then common.json) leave flags out, rewrite or add
//     them, and every other flag the clang driver rejects
//     (clang --analyze -###) is left out, see adaptCompileFlags;
//   - for a cross compiler, --target=<its -dumpmachine>, --sysroot=<its -print-sysroot>
//     and the include directories it searches (without its own builtin headers:
//     clang has its own).
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CompileEntry, adaptCompileFlags, compileEntryCommand, crossTarget, differentTarget, splitCommand } from './clangRunner';
import { mapPath } from './compileDb';
import { FlagRules, compilerName, loadFlagRules, toolchainOf } from './flagRules';

export interface TransformOptions {
  /** The clang that will analyze the project. */
  clang: string;
  /**
   * The compiler the build used (--compiler): a toolchain's name ("gcc": gcc, g++, cc, c++
   * and cross gccs, or one a --rules file names), "any", or a part of the compiler's name
   * ("arm-none-eabi"). Its commands are transformed; others are kept as they are.
   */
  src?: string;
  /** Path prefixes to replace first, for a database made on another machine. */
  maps?: { from: string; to: string }[];
  /** Default: tools/compile-db/rules/. */
  rules?: FlagRules;
  jobs?: number;
}

export interface TransformReport {
  input: number;
  output: number;
  transformed: number;
  /** Commands of other compilers than the one asked for, copied as they are: compiler name → entries. */
  others: Map<string, number>;
  /** Left out, by reason, with an example file each. */
  skipped: Map<string, { count: number; example: string }>;
  /** The toolchain whose rules each transformed entry got ("" for none), with its compilers. */
  toolchains: Map<string, { count: number; compilers: Set<string> }>;
  /** Changes made by rules ("flag → replacement"), in how many entries, and the rule's why. */
  ruled: Map<string, { count: number; why: string }>;
  /** Flags the clang driver rejected (no rule for them yet) and in how many entries. */
  probed: Map<string, number>;
  /** Flags added for a cross compiler (--target=..., -isystem dirs) and in how many entries. */
  added: Map<string, number>;
  /** Entries whose directory doesn't exist here (not probed). */
  missingDirs: Set<string>;
}

const SOURCE_EXT = /\.(c|cc|cp|cpp|cxx|c\+\+|m|mm|cu|i|ii)$/i;
const ASM_EXT = /\.(s|sx|asm)$/i;
const CXX_EXT = /\.(cc|cp|cpp|cxx|c\+\+|mm|ii)$/i;

/** Whether `--compiler` selects this compiler: by a toolchain's compilers, "any", or part of its name. */
export function matchesSrc(compiler: string, src = 'gcc', rules: FlagRules = loadFlagRules()): boolean {
  if (src === 'any') {
    return true;
  }
  const name = compilerName(compiler);
  const toolchain = rules.sets.find((s) => s.toolchain === src && s.matches);
  return toolchain ? toolchain.matches!(name) : name.includes(src);
}

/** Arguments with each @file replaced by the arguments it holds (relative to `dir`). */
export function expandResponseFiles(args: string[], dir: string, depth = 0): string[] {
  return args.flatMap((a) => {
    if (!a.startsWith('@') || a.length < 2 || depth > 4) {
      return [a];
    }
    const p = path.resolve(dir, a.slice(1));
    try {
      return expandResponseFiles(splitCommand(fs.readFileSync(p, 'utf8').replace(/\r?\n/g, ' ')), dir, depth + 1);
    } catch {
      return [a];
    }
  });
}

/** Why an entry is left out, or undefined to keep it. */
export function skipReason(args: string[], file: string): string | undefined {
  if (ASM_EXT.test(file)) {
    return 'assembler source';
  }
  if (!SOURCE_EXT.test(file)) {
    return 'not a C, C++ or Objective-C source';
  }
  if (args.includes('-E') || ((args.includes('-M') || args.includes('-MM')) && !args.includes('-c'))) {
    return 'preprocessing only';
  }
  return undefined;
}

function run(cmd: string, args: string[], cwd: string, input?: string): Promise<{ out: string; ok: boolean }> {
  return new Promise((resolve) => {
    const p = execFile(cmd, args, { cwd, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (e, so, se) => resolve({ out: String(so) + String(se), ok: !e }));
    // a compiler that exits without reading its input closes the pipe: not an error here
    p.stdin?.on('error', () => undefined);
    p.stdin?.end(input ?? '');
  });
}

/** The include directories gcc searches, from `gcc -E -v -x <lang> -`. */
export function parseGccIncludeDirs(text: string): string[] {
  const start = text.indexOf('#include <...> search starts here:');
  const end = text.indexOf('End of search list.', start);
  if (start < 0 || end < 0) {
    return [];
  }
  return text
    .slice(start, end)
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim().replace(/ \(framework directory\)$/, ''))
    .filter(Boolean)
    .map((d) => path.normalize(d));
}

/** gcc's own headers (stddef.h, intrinsics, fixed system headers): clang has its own. */
const GCC_INTERNAL = /[\\/]lib(?:exec)?[\\/]gcc(?:-cross)?[\\/][^\\/]+[\\/][^\\/]+[\\/](include|include-fixed)$/;

interface CrossInfo {
  target?: string;
  sysroot?: string;
  includes: string[];
}
const crossCache = new Map<string, Promise<CrossInfo>>();

/** A cross compiler's target and include directories, if it runs here. */
function crossInfo(compiler: string, cwd: string, cxx: boolean): Promise<CrossInfo> {
  const key = [compiler, cwd, cxx].join('\n');
  let hit = crossCache.get(key);
  if (!hit) {
    hit = (async () => {
      const m = await run(compiler, ['-dumpmachine'], cwd);
      const target = m.ok ? m.out.trim().split(/\s+/)[0] : crossTarget(compiler);
      if (!m.ok) {
        return { target, includes: [] };
      }
      const s = await run(compiler, ['-print-sysroot'], cwd);
      const sysroot = s.ok && s.out.trim() && fs.existsSync(s.out.trim()) ? path.normalize(s.out.trim()) : undefined;
      const v = await run(compiler, ['-E', '-v', '-x', cxx ? 'c++' : 'c', '-'], cwd, '');
      return { target, sysroot, includes: parseGccIncludeDirs(v.out).filter((d) => !GCC_INTERNAL.test(d)) };
    })();
    crossCache.set(key, hit);
  }
  return hit;
}

let defaultTargetCache: { clang: string; target: Promise<string | undefined> } | undefined;
function clangTarget(clang: string): Promise<string | undefined> {
  if (defaultTargetCache?.clang !== clang) {
    defaultTargetCache = { clang, target: run(clang, ['-dumpmachine'], process.cwd()).then((r) => (r.ok ? r.out.trim() : undefined)) };
  }
  return defaultTargetCache.target;
}

async function pool<T>(items: T[], jobs: number, fn: (x: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(jobs, items.length)) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    }),
  );
}

export async function transformCompileDb(entries: CompileEntry[], o: TransformOptions): Promise<{ entries: CompileEntry[]; report: TransformReport }> {
  const report: TransformReport = { input: entries.length, output: 0, transformed: 0, others: new Map(), skipped: new Map(), toolchains: new Map(), ruled: new Map(), probed: new Map(), added: new Map(), missingDirs: new Set() };
  const rules = o.rules ?? loadFlagRules();
  const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const skip = (why: string, file: string) => {
    const s = report.skipped.get(why);
    report.skipped.set(why, { count: (s?.count ?? 0) + 1, example: s?.example ?? file });
  };
  const host = await clangTarget(o.clang);
  const out: (CompileEntry | undefined)[] = new Array(entries.length);

  await pool(entries, o.jobs ?? os.cpus().length, async (raw, i) => {
    let e: CompileEntry & { output?: string } = { ...raw };
    for (const m of o.maps ?? []) {
      e = {
        ...e,
        directory: mapPath(e.directory, m),
        file: mapPath(e.file, m),
        arguments: e.arguments?.map((a) => mapPath(a, m)),
        command: e.command === undefined ? undefined : mapPath(e.command, m),
        output: typeof e.output === 'string' ? mapPath(e.output, m) : undefined,
      };
    }
    const dir = e.directory;
    const file = path.resolve(dir, e.file);
    const argv = expandResponseFiles(e.arguments ?? splitCommand(e.command ?? ''), dir);
    const why = skipReason(argv, file);
    if (why) {
      skip(why, file);
      return;
    }
    const { compiler, flags: parsed } = compileEntryCommand({ directory: dir, file, arguments: argv });
    if (!matchesSrc(compiler, o.src, rules)) {
      count(report.others, compilerName(compiler));
      out[i] = { directory: dir, file, arguments: argv, ...(e.output ? { output: e.output } : {}) };
      return;
    }
    const flags = parsed;
    const added: string[] = [];
    if (!fs.existsSync(dir)) {
      report.missingDirs.add(dir);
    } else {
      const hasTarget = flags.some((a) => a === '-target' || a.startsWith('--target=') || a.startsWith('-target='));
      const named = crossTarget(compiler);
      if (!hasTarget && named && host && differentTarget(named, host)) {
        const info = await crossInfo(compiler, dir, CXX_EXT.test(file) || /\+\+/.test(path.basename(compiler)));
        if (info.target) {
          added.push(`--target=${info.target}`);
        }
        if (info.sysroot && !flags.some((a) => a.startsWith('--sysroot'))) {
          added.push(`--sysroot=${info.sysroot}`);
        }
        added.push(...info.includes.flatMap((d) => ['-isystem', d]));
      }
    }
    // The target is settled above (from -dumpmachine); adaptCompileFlags adds none.
    const a = await adaptCompileFlags(o.clang, { flags: [...added, ...flags], cwd: dir, compiler }, file, [], { target: false, rules });
    const tc = report.toolchains.get(toolchainOf(compiler, rules) ?? '') ?? { count: 0, compilers: new Set<string>() };
    tc.count++;
    tc.compilers.add(compilerName(compiler));
    report.toolchains.set(toolchainOf(compiler, rules) ?? '', tc);
    for (const c of a.ruled) {
      const k = !c.from ? `+ ${c.to.join(' ')}` : `${c.from}${c.to.length ? ' → ' + c.to.join(' ') : ''}`;
      report.ruled.set(k, { count: (report.ruled.get(k)?.count ?? 0) + 1, why: c.why });
    }
    a.probed.forEach((f) => count(report.probed, f));
    for (let k = 0; k < added.length; k++) {
      if (added[k] === '-isystem') {
        count(report.added, `-isystem ${added[++k]}`);
      } else {
        count(report.added, added[k]);
      }
    }
    report.transformed++;
    out[i] = { directory: dir, file, arguments: [o.clang, ...a.flags, '-c', file], ...(e.output ? { output: e.output } : {}) };
  });

  const result = out.filter((x): x is CompileEntry => !!x);
  report.output = result.length;
  return { entries: result, report };
}

/** What `--check` found: entries that still don't compile, with clang's first error. */
export async function checkCompileDb(entries: CompileEntry[], clang: string, jobs = os.cpus().length): Promise<{ file: string; error: string }[]> {
  const failed: { file: string; error: string }[] = [];
  await pool(entries, jobs, async (e) => {
    const { flags } = compileEntryCommand(e);
    const file = path.resolve(e.directory, e.file);
    const r = await run(clang, ['-fsyntax-only', ...flags, file], e.directory);
    if (!r.ok) {
      failed.push({ file, error: (r.out.split('\n').find((l) => /\berror\b/.test(l)) ?? r.out.trim().split('\n')[0] ?? '').trim() });
    }
  });
  return failed.sort((a, b) => a.file.localeCompare(b.file));
}

export function formatReport(r: TransformReport, clang: string, src = 'gcc'): string {
  const top = (m: Map<string, number>, n = 12) =>
    [...m]
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([k, v]) => `  ${k}  (${v})`)
      .concat(m.size > n ? [`  … ${m.size - n} more`] : []);
  const lines = [`${r.input} entries in, ${r.output} out; ${r.transformed} transformed for ${clang}.`];
  for (const [why, s] of r.skipped) {
    lines.push(`Left out ${s.count} (${why}), e.g. ${s.example}`);
  }
  if (r.others.size) {
    const names = [...r.others].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    const n = [...r.others.values()].reduce((a, b) => a + b, 0);
    lines.push(
      `Copied as ${n === 1 ? 'it is' : 'they are'}: ${n} command${n === 1 ? '' : 's'} of ${names.slice(0, 4).join(', ')}${names.length > 4 ? ', …' : ''}, not ${src}.` +
        (r.transformed ? '' : ' --compiler any transforms every command; a toolchain of its own needs a rules file (tools/compile-db/README.md).'),
    );
  }
  if (r.toolchains.size) {
    const names = (c: Set<string>) => [...c].slice(0, 4).join(', ') + (c.size > 4 ? ', …' : '');
    lines.push(
      'Rules by toolchain: ' +
        [...r.toolchains]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([t, v]) => `${t || 'none (common.json only)'} for ${v.count} (${names(v.compilers)})`)
          .join('; '),
    );
  }
  if (r.ruled.size) {
    lines.push('Changed by the rules:', ...[...r.ruled].sort((a, b) => b[1].count - a[1].count).map(([k, v]) => `  ${k} (${v.count}): ${v.why}`));
  }
  if (r.probed.size) {
    lines.push(`Left out, ${clang} rejects them (no rule yet; add one to the toolchain's file in rules/ or a --rules file):`, ...top(r.probed));
  }
  if (r.added.size) {
    lines.push('Added for the cross compiler:', ...top(r.added));
  }
  if (r.missingDirs.size) {
    lines.push(`Not checked, directory missing on this machine (use --map FROM=TO): ${[...r.missingDirs].slice(0, 3).join(', ')}${r.missingDirs.size > 3 ? ' …' : ''}`);
  }
  return lines.join('\n');
}
