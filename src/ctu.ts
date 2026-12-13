// Build a cross-translation-unit (CTU) index for naive CTU analysis:
//   1. dump an AST for every TU in compile_commands.json into <ctuDir>/ast/<abs-path>.ast
//   2. run clang-extdef-mapping over the project and rewrite each source path to
//      its AST path (relative to ctu-dir), producing <ctuDir>/externalDefMap.txt
// This mirrors what CodeChecker / scan-build-py do for "ctu-collect". Both steps
// use the compile commands adapted to this clang (adaptCompileFlags): for the
// mapping tool they are written to <ctuDir>/db/compile_commands.json.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { plainName } from './callGaps';
import { CompileEntry, adaptCompileFlags, compileEntryCommand, readCompileCommands } from './clangRunner';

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
  const adapted: CompileEntry[] = [];
  let done = 0;
  const worker = async () => {
    while (todo.length && !o.isCancelled?.()) {
      const [abs, e] = todo.shift()!;
      const ast = astPathFor(o.ctuDir, abs);
      fs.mkdirSync(path.dirname(ast.abs), { recursive: true });
      const { compiler, flags: raw } = compileEntryCommand(e);
      const { flags } = await adaptCompileFlags(o.clangPath, { flags: raw, cwd: e.directory, compiler }, abs);
      adapted.push({ directory: e.directory, file: abs, arguments: [o.clangPath, ...flags, '-c', abs] });
      const r = await exec(o.clangPath, [...flags, '-emit-ast', '-w', '-o', ast.abs, abs], e.directory);
      if (r.code !== 0) {
        failures.push({ file: abs, error: r.stderr.slice(0, 2000) });
      }
      o.onProgress?.(++done, sources.size, abs);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.jobs) }, worker));

  // clang-extdef-mapping reads the compile commands itself; give it the adapted ones,
  // so flags only gcc knows don't fail it.
  const ccDir = path.join(o.ctuDir, 'db');
  fs.mkdirSync(ccDir, { recursive: true });
  fs.writeFileSync(path.join(ccDir, 'compile_commands.json'), JSON.stringify(adapted, null, 1) + '\n');
  // clang-extdef-mapping prints "<len>:<USR> <source path>" on stdout.
  const files = adapted.map((e) => e.file);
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
  // Which clang wrote the ASTs: another clang can't load them (ctuStaleness()).
  const version = await exec(o.clangPath, ['--version'], o.ctuDir);
  writeCtuStamp(o.ctuDir, { clang: o.clangPath, version: firstLine(version.stdout), builtAt: new Date().toISOString() });
  return { indexPath, astCount: sources.size - failures.filter((f) => !f.file.startsWith('(')).length, failures, mappedSymbols: out.length };
}

// ---------------------------------------------------------------------------
// Reading an index back: which file defines a function
// ---------------------------------------------------------------------------

export interface CtuDef {
  /** Qualified name read from the USR: "geo::Polygon::sides". */
  name: string;
  /** The source file the definition is in. */
  source: string;
  /** Its AST, as the index names it (relative to ctu-dir). */
  ast: string;
  /** Takes `...`: the analyzer never inlines it. */
  variadic?: boolean;
}

/**
 * The qualified name in a USR, for the functions an index holds:
 * `c:@N@geo@S@Polygon@F@sides#1` → `geo::Polygon::sides`, `c:@F@maybe_null` →
 * `maybe_null`. Undefined for a USR that is not a function's.
 */
export function usrName(usr: string): string | undefined {
  const s = usr.replace(/^\d+:/, '');
  const f = s.lastIndexOf('@F@');
  if (!s.startsWith('c:') || f < 0) {
    return undefined;
  }
  const after = s.slice(f + 3);
  const fn = /^operator\b/.test(after) ? after.split('#')[0] : after.split(/[#<]/)[0];
  if (!fn) {
    return undefined;
  }
  const scope = /@(?:(aN)|[NSUE]@([^@>#]+)|S[TP]>[^@]*@([^@>#]+))/y;
  const nextScope = /@(?:aN|[NSUE]@|S[TP]>)/;
  const parts: string[] = [];
  let pos = s.indexOf('@');
  while (pos >= 0 && pos < f) {
    scope.lastIndex = pos;
    const m = scope.exec(s);
    if (m) {
      parts.push(m[1] ? '(anonymous namespace)' : m[2] ?? m[3]);
      pos = scope.lastIndex;
    } else {
      pos++;
    }
    if (s[pos] !== '@' || !m) {
      // template arguments of a specialization: go on at the next scope
      const next = s.slice(pos, f).search(nextScope);
      if (next < 0) {
        break;
      }
      pos += next;
    }
  }
  return [...parts, fn].join('::');
}

/** The definitions an index knows, by name. */
export class CtuIndex {
  private readonly byName = new Map<string, CtuDef[]>();

  constructor(readonly defs: CtuDef[]) {
    for (const d of defs) {
      const key = plainName(d.name);
      this.byName.set(key, [...(this.byName.get(key) ?? []), d]);
    }
  }

  /** Where `name` ("geo::scale", template arguments ignored) is defined; every overload is one entry. */
  find(name: string): CtuDef[] {
    return this.byName.get(plainName(name)) ?? [];
  }
}

/** `externalDefMap.txt`: "<len>:<USR> <AST path>" per line. buildCtuIndex() keeps an AST at ast/<absolute source>.ast. */
export function parseCtuIndex(text: string): CtuIndex {
  const defs: CtuDef[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+:\S+) (.+)$/.exec(line);
    const name = m && usrName(m[1]);
    if (!m || !name) {
      continue;
    }
    const ast = m[2].trim();
    const rel = /^ast\/(.+)\.ast$/.exec(ast.replace(/\\/g, '/'));
    const source = rel ? (/^[A-Za-z]\//.test(rel[1]) && process.platform === 'win32' ? rel[1].replace(/^([A-Za-z])\//, '$1:/') : '/' + rel[1]) : ast.replace(/\.ast$/, '');
    // After the parameter types a variadic function has "." before the closing "#".
    const variadic = /\.#[S\d&]*$/.test(m[1]) || undefined;
    defs.push({ name, source, ast, variadic });
  }
  return new CtuIndex(defs);
}

/**
 * The sources of `compileCommands` the index in `ctuDir` was built without: files the project got
 * since. buildCtuIndex() keeps the commands it used in db/; for an index something else made, undefined.
 */
export function sourcesNotInIndex(ctuDir: string, compileCommands: string): string[] | undefined {
  const sources = (file: string) => new Set(readCompileCommands(file).map((e) => path.resolve(e.directory, e.file)));
  try {
    const indexed = sources(path.join(ctuDir, 'db', 'compile_commands.json'));
    return [...sources(compileCommands)].filter((f) => !indexed.has(f));
  } catch {
    return undefined;
  }
}

/** The index in `ctuDir`, or undefined when there is none. */
export function readCtuIndex(ctuDir: string, indexName = 'externalDefMap.txt'): CtuIndex | undefined {
  try {
    return parseCtuIndex(fs.readFileSync(path.join(ctuDir, indexName), 'utf8'));
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Which clang built an index: ASTs only load into the clang that wrote them
// ---------------------------------------------------------------------------

/** <ctuDir>/built-with.json: the clang buildCtuIndex() dumped the ASTs with. */
export const CTU_STAMP = 'built-with.json';

export interface CtuStamp {
  clang: string;
  /** The first line of `clang --version`: "Homebrew clang version 19.1.7". */
  version: string;
  builtAt?: string;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
}

export function writeCtuStamp(ctuDir: string, stamp: CtuStamp): void {
  fs.writeFileSync(path.join(ctuDir, CTU_STAMP), JSON.stringify(stamp, null, 1) + '\n');
}

/** The clang that built the index in `ctuDir`, or undefined for an index built before stamps (or by another tool). */
export function readCtuStamp(ctuDir: string): CtuStamp | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ctuDir, CTU_STAMP), 'utf8'));
    return typeof j?.version === 'string' && typeof j?.clang === 'string' ? j : undefined;
  } catch {
    return undefined;
  }
}

/**
 * clang's words for an AST file it can't load, as a CTU run or a load of the file prints them:
 * written by another version ("uses an older format", "built from a different branch"; up to
 * clang 19 "PCH file uses a newer PCH format"), damaged, or the generic "unable to load
 * precompiled file" (clang 18 and 19: "unable to load PCH file") that follows.
 */
export function isStaleAstMessage(message: string): boolean {
  return (
    /^unable to load (?:precompiled|PCH) file/.test(message) ||
    /(?:PCH|module|precompiled) file(?: '[^']*')? (?:uses an? (?:older|newer) (?:PCH )?format|built from a different branch)/.test(message) ||
    /^malformed or corrupted AST file/.test(message)
  );
}

/** "import of an external symbol for CTU failed: Failed to load external AST source.": what follows an AST clang can't load. */
export function isAstLoadFailure(message: string): boolean {
  return /^import of an external symbol for CTU failed: Failed to load external AST source/.test(message);
}

/** The first AST the index names that is on disk. */
export function sampleCtuAst(ctuDir: string, indexName = 'externalDefMap.txt'): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(ctuDir, indexName), 'utf8');
  } catch {
    return undefined;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\d+:\S+ (.+\.ast)$/.exec(line.trim());
    if (m) {
      const abs = path.resolve(ctuDir, m[1]);
      if (fs.existsSync(abs)) {
        return abs;
      }
    }
  }
  return undefined;
}

/**
 * Whether `clangPath` loads `ast`: `clang -fsyntax-only file.ast` reads an AST file as clang
 * reads it for CTU. The error clang prints, or undefined when it loads.
 */
export async function astLoadError(clangPath: string, ast: string): Promise<string | undefined> {
  const r = await exec(clangPath, ['-fsyntax-only', ast], path.dirname(ast));
  if (r.code === 0) {
    return undefined;
  }
  const err = r.stderr.split(/\r?\n/).map((l) => /^(?:[^\s:]+: )?(?:fatal )?error: (.+)$/.exec(l.trim())?.[1]).find(Boolean);
  return err ?? (firstLine(r.stderr) || `clang exited with ${r.code}`);
}

export interface CtuStaleness {
  /** The clang that built the index, when its stamp says. */
  builtWith?: string;
  /** What this clang says when it loads one of the ASTs, when that was tried. */
  loadError?: string;
}

/**
 * Whether this clang (its path and first line of --version) can't use the ASTs of the index in
 * `ctuDir`: they were written by another clang, or are damaged. When the stamp of the index names
 * this clang, the index is taken as is; otherwise one of its ASTs is loaded (astLoadError), so
 * the verdict is clang's own: a clang of the same release may still read them. Undefined when
 * the index is usable, or there is none.
 */
export async function ctuStaleness(ctuDir: string, clang: { path: string; version?: string }, indexName?: string): Promise<CtuStaleness | undefined> {
  const stamp = readCtuStamp(ctuDir);
  if (stamp && clang.version && stamp.version === clang.version) {
    return undefined;
  }
  const ast = sampleCtuAst(ctuDir, indexName);
  if (!ast) {
    return undefined;
  }
  const loadError = await astLoadError(clang.path, ast);
  return loadError ? { ...(stamp ? { builtWith: stamp.version } : {}), loadError } : undefined;
}
