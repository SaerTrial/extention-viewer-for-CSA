// compile_commands.json from a build: run it under Bear (https://github.com/rizsotto/Bear),
// or take an existing file, possibly made on another machine.
//
// Bear's output works with clang tooling as it is, but a build compiled with gcc
// records flags clang rejects; clangRunner.ts adapts each command to the
// configured clang (adaptCompileFlags). What differs between Bear versions:
//   2.x  bear [-o file] [-a] <build>           "file" relative to "directory"
//   3.x  bear [--output file] [--append] -- <build>   absolute paths, "output" field
//   4.x  like 3.x, plus --overwrite; paths kept as the build wrote them; drops
//        compiler launchers (ccache, distcc, ...)
import { execFile } from 'child_process';
import * as path from 'path';
import type { CompileEntry } from './clangRunner';

export interface BearInfo {
  path: string;
  /** "3.1.3" */
  version?: string;
  major?: number;
  /** Why Bear can't be run (ENOENT, EACCES, or what it printed). */
  problem?: string;
}

export function parseBearVersion(text: string): { version: string; major: number } | undefined {
  const m = /\bbear\s+v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(text);
  return m ? { version: [m[1], m[2], m[3]].filter((x) => x !== undefined).join('.'), major: Number(m[1]) } : undefined;
}

export function bearInfo(bearPath: string): Promise<BearInfo> {
  return new Promise((resolve) => {
    execFile(bearPath, ['--version'], { timeout: 15_000 }, (err, stdout, stderr) => {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'EACCES') {
        resolve({ path: bearPath, problem: String(code) });
        return;
      }
      const v = parseBearVersion(String(stdout) + '\n' + String(stderr));
      resolve(v ? { path: bearPath, ...v } : { path: bearPath, problem: (String(stdout) + String(stderr)).trim().slice(0, 300) || 'no version' });
    });
  });
}

/** Quote a word for a POSIX shell. */
export function shQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The shell command that runs `build` under Bear and writes `output`. The build
 * runs through `sh -c`, so `make clean && make` is recorded as a whole.
 */
export function bearCommandLine(bear: BearInfo, output: string, append: boolean, build: string): string {
  const run = ['sh', '-c', build].map(shQuote).join(' ');
  const major = bear.major ?? 3;
  if (major < 3) {
    return [shQuote(bear.path), '-o', shQuote(output), ...(append ? ['-a'] : []), run].join(' ');
  }
  const mode = append ? ['--append'] : major >= 4 ? ['--overwrite'] : [];
  return [shQuote(bear.path), '--output', shQuote(output), ...mode, '--', run].join(' ');
}

/** Parse compile_commands.json, or say what is wrong with it. */
export function parseCompileDb(text: string): { entries: CompileEntry[] } | { error: string } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { error: `not valid JSON: ${(e as Error).message}` };
  }
  if (!Array.isArray(data)) {
    return { error: 'not a JSON array of compile commands' };
  }
  const bad = data.findIndex(
    (e) => !e || typeof e.directory !== 'string' || typeof e.file !== 'string' || (!Array.isArray(e.arguments) && typeof e.command !== 'string'),
  );
  if (bad >= 0) {
    return { error: `entry ${bad + 1} needs "directory", "file" and "arguments" or "command"` };
  }
  return { entries: data as CompileEntry[] };
}

export interface CompileDbSummary {
  entries: number;
  /** Distinct source files. */
  files: number;
  /** Compiler names (after launchers) and how many commands use each, most used first. */
  compilers: [string, number][];
  /** Directories that don't exist on this machine (up to 5), and how many commands have one. */
  missingDirs: string[];
  missingCount: number;
}

export function summarizeCompileDb(entries: CompileEntry[], exists: (p: string) => boolean, compilerOf: (e: CompileEntry) => string): CompileDbSummary {
  const files = new Set<string>();
  const compilers = new Map<string, number>();
  const missing = new Set<string>();
  let missingCount = 0;
  const known = new Map<string, boolean>();
  for (const e of entries) {
    files.add(path.resolve(e.directory, e.file));
    const c = path.basename(compilerOf(e) || '?');
    compilers.set(c, (compilers.get(c) ?? 0) + 1);
    let ok = known.get(e.directory);
    if (ok === undefined) {
      ok = exists(e.directory);
      known.set(e.directory, ok);
    }
    if (!ok) {
      missingCount++;
      if (missing.size < 5) {
        missing.add(e.directory);
      }
    }
  }
  return {
    entries: entries.length,
    files: files.size,
    compilers: [...compilers].sort((a, b) => b[1] - a[1]),
    missingDirs: [...missing],
    missingCount,
  };
}

/**
 * For a database made on another machine (or in a container): the prefix its
 * sources were under, and the workspace folder that has the same files. Found from
 * the first command whose directory is missing: the longest tail of its source path
 * that exists under `root`. Kept only if it finds the source files of at least half
 * of the missing ones.
 */
export function suggestPathMap(entries: CompileEntry[], root: string, exists: (p: string) => boolean): { from: string; to: string } | undefined {
  const missing = entries.filter((e) => !exists(e.directory));
  if (!missing.length) {
    return undefined;
  }
  const abs = path.posix.resolve(missing[0].directory.replace(/\\/g, '/'), missing[0].file.replace(/\\/g, '/'));
  const parts = abs.split('/');
  for (let k = 2; k < parts.length; k++) {
    const rest = parts.slice(k);
    if (exists(path.join(root, ...rest))) {
      const map = { from: parts.slice(0, k).join('/'), to: root };
      const fixed = missing.filter((e) => exists(path.resolve(mapPath(e.directory, map), mapPath(e.file, map)))).length;
      return fixed * 2 >= missing.length ? map : undefined;
    }
  }
  return undefined;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace the prefix `from` wherever it starts a path in `s` (also inside -I/x/include). */
export function mapPath(s: string, map: { from: string; to: string }): string {
  return s.replace(new RegExp(escapeRe(map.from) + `(?=$|[/\\s"'])`, 'g'), map.to);
}

/** A copy of the database with every path under `from` moved to `to`. */
export function mapCompileDb(entries: CompileEntry[], map: { from: string; to: string }): CompileEntry[] {
  return entries.map((e) => {
    const out: CompileEntry & { output?: string } = { ...e, directory: mapPath(e.directory, map), file: mapPath(e.file, map) };
    if (e.arguments) {
      out.arguments = e.arguments.map((a) => mapPath(a, map));
    }
    if (e.command !== undefined) {
      out.command = mapPath(e.command, map);
    }
    const o = (e as { output?: unknown }).output;
    if (typeof o === 'string') {
      out.output = mapPath(o, map);
    }
    return out;
  });
}

/** A first guess at the command that rebuilds everything, so Bear sees every compiler call. */
export function guessBuildCommand(exists: (p: string) => boolean, root: string, jobs: number): string {
  const has = (...p: string[]) => exists(path.join(root, ...p));
  if (has('Makefile') || has('makefile') || has('GNUmakefile')) {
    return `make -B -j${jobs}`;
  }
  if (has('build', 'build.ninja')) {
    return 'ninja -C build -t clean && ninja -C build';
  }
  if (has('CMakeLists.txt')) {
    return `cmake -S . -B build && cmake --build build --clean-first -j ${jobs}`;
  }
  if (has('meson.build')) {
    return 'meson setup build && ninja -C build -t clean && ninja -C build';
  }
  if (has('configure')) {
    return `./configure && make -B -j${jobs}`;
  }
  return `make -B -j${jobs}`;
}
