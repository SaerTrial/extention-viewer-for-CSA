// compile_commands.json made elsewhere: by Bear (https://github.com/rizsotto/Bear),
// CMake, compiledb or a build wrapper, possibly on another machine or in a
// container. The formats differ a little and clang tooling reads them all:
//   Bear 2.x  "file" relative to "directory"
//   Bear 3.x  absolute paths, an "output" field
//   Bear 4.x  paths kept as the build wrote them; compiler launchers (ccache, ...) dropped
// What a gcc build's commands need before clang takes them is in transform.ts.
import * as path from 'path';
import type { CompileEntry } from './clangRunner';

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

/** "34 commands for 17 files (clang)." or "17 files (gcc: 15, clang: 2).": what a database holds, in a line. */
export function compileDbHeadline(s: CompileDbSummary): string {
  const files = `${s.files} file${s.files === 1 ? '' : 's'}`;
  // A build that compiles each file twice (static and -fPIC) has more commands than files.
  const what = s.entries === s.files ? files : `${s.entries} commands for ${files}`;
  const top = s.compilers.slice(0, 3);
  const compilers = top.length === 1 ? top[0][0] : top.map(([c, n]) => `${c}: ${n}`).join(', ');
  return `${what}${compilers ? ` (${compilers})` : ''}.`;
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
