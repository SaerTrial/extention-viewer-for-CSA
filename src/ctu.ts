// Build a cross-translation-unit (CTU) index for naive CTU analysis:
//   1. dump an AST for every TU in compile_commands.json into <ctuDir>/ast/<abs-path>.ast
//   2. run clang-extdef-mapping over the project and rewrite each source path to
//      its AST path (relative to ctu-dir), producing <ctuDir>/externalDefMap.txt
// This mirrors what CodeChecker / scan-build-py do for "ctu-collect".

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { CompileEntry, compileEntryArgs, readCompileCommands } from './clangRunner';

export interface CtuBuildOptions {
  clangPath: string;
  extdefMappingPath: string;
  compileCommands: string;
  ctuDir: string;
  jobs: number;
  onProgress?: (done: number, total: number, file: string) => void;
  isCancelled?: () => boolean;
}

export interface CtuBuildResult {
  indexPath: string;
  astCount: number;
  failures: { file: string; error: string }[];
  mappedSymbols: number;
  /** Set when clang-extdef-mapping can't be run at all; nothing was built. */
  toolMissing?: string;
}

/** ENOENT / EACCES when `cmd` can't be started. */
function cannotStart(cmd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(cmd, ['--version'], (err) => {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      resolve(code === 'ENOENT' || code === 'EACCES' ? code : undefined);
    });
  });
}

function exec(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, maxBuffer: 512 * 1024 * 1024 }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      resolve({ code: !err ? 0 : typeof c === 'number' ? c : 1, stdout, stderr: err && !stderr ? String(err) : stderr });
    });
  });
}

function astPathFor(ctuDir: string, absSource: string): { abs: string; rel: string } {
  // Strip a Windows drive colon so the path can live under ctuDir.
  const cleaned = absSource.replace(/^([A-Za-z]):/, '$1');
  const rel = path.join('ast', cleaned + '.ast').split(path.sep).join('/');
  return { abs: path.join(ctuDir, rel), rel };
}

export async function buildCtuIndex(o: CtuBuildOptions): Promise<CtuBuildResult> {
  // Check the mapping tool first, so a missing one doesn't cost a full AST dump.
  const problem = await cannotStart(o.extdefMappingPath);
  if (problem) {
    return {
      indexPath: '',
      astCount: 0,
      failures: [],
      mappedSymbols: 0,
      toolMissing:
        `can't run clang-extdef-mapping ("${o.extdefMappingPath}": ${problem}). Use the one that matches your clang ` +
        '(Ubuntu: package clang-tools-<version>; LLVM release archives: bin/) and set csaInspector.extdefMappingPath.',
    };
  }
  const entries: CompileEntry[] = readCompileCommands(o.compileCommands);
  fs.mkdirSync(o.ctuDir, { recursive: true });
  const failures: CtuBuildResult['failures'] = [];
  const sources = new Map<string, CompileEntry>();
  for (const e of entries) {
    sources.set(path.resolve(e.directory, e.file), e);
  }
  const todo = [...sources.entries()];
  let done = 0;
  const worker = async () => {
    while (todo.length && !o.isCancelled?.()) {
      const [abs, e] = todo.shift()!;
      const ast = astPathFor(o.ctuDir, abs);
      fs.mkdirSync(path.dirname(ast.abs), { recursive: true });
      const flags = compileEntryArgs(e);
      const r = await exec(o.clangPath, [...flags, '-emit-ast', '-w', '-o', ast.abs, abs], e.directory);
      if (r.code !== 0) {
        failures.push({ file: abs, error: r.stderr.slice(0, 2000) });
      }
      o.onProgress?.(++done, sources.size, abs);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.jobs) }, worker));

  // clang-extdef-mapping prints "<len>:<USR> <source path>" on stdout.
  const ccDir = path.dirname(o.compileCommands);
  const files = [...sources.keys()];
  const mapLines: string[] = [];
  // Chunk to keep command lines short on big projects.
  for (let i = 0; i < files.length; i += 200) {
    const r = await exec(o.extdefMappingPath, ['-p', ccDir, ...files.slice(i, i + 200)], ccDir);
    if (r.code !== 0 && !r.stdout) {
      failures.push({ file: '(clang-extdef-mapping)', error: r.stderr.slice(0, 4000) });
    }
    mapLines.push(...r.stdout.split(/\r?\n/).filter(Boolean));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of mapLines) {
    const m = /^(\d+:\S+) (.+)$/.exec(line);
    if (!m) {
      continue;
    }
    const [, usr, src] = m;
    // Like CodeChecker: drop USRs defined in more than one TU (ambiguous).
    if (seen.has(usr)) {
      continue;
    }
    seen.add(usr);
    out.push(`${usr} ${astPathFor(o.ctuDir, path.resolve(ccDir, src)).rel}`);
  }
  const indexPath = path.join(o.ctuDir, 'externalDefMap.txt');
  fs.writeFileSync(indexPath, out.join('\n') + '\n');
  return { indexPath, astCount: sources.size - failures.filter((f) => !f.file.startsWith('(')).length, failures, mappedSymbols: out.length };
}
