// The project's call graph: clang's own call graph of every file in
// compile_commands.json, joined into one.
//
// One clang run per translation unit (TU) gives both what it calls
// (debug.DumpCallGraph) and the functions it defines, each with the file its body
// is in (-analyzer-display-progress; no checker explores). clang-extdef-mapping,
// when there is one, adds the USR of every definition with external linkage in the
// TU's own source: the functions another file can call. The parts are cached per
// TU, so a rebuild runs clang only for the files that changed.
//
// The call graph names a callee by its qualified name only. resolveCall() says
// which definition that is, the way the linker would: a TU's own definition first
// (a `static` function, or one in a header it includes), else a definition with
// external linkage in another TU. What is still open is said, with the candidates.
// Nothing here may import 'vscode'.

import { createHash } from 'crypto';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { isCxxUnit, plainName } from './callGaps';
import { ClangRunner, CompileEntry, RunResult, readCompileCommands } from './clangRunner';
import { usrName } from './ctu';
import { dumpText } from './analysis';
import { CallGraphEdge, analyzedFunctionFiles, compileErrors, parseAnalyzedFunctions, parseCallGraphDump, parseClangDiagnostics } from './parsers';
import { runFailure } from './runFailure';

/** Bumped when what a cached part holds changes: older parts are built again. */
const INDEX_VERSION = 1;
const ROOT = '< root >';

/** A function a TU defines. */
export interface UnitFunction {
  /** As -analyze-function takes it: `geo::area(int)`; in C the plain name. */
  analyzerName: string;
  /** Qualified name, as the call graph names it: `geo::area`. */
  name: string;
  /** The file its body is in (absolute): the TU's source, or a header the TU includes. */
  file: string;
}

/** What one TU adds to the index. */
export interface UnitIndex {
  /** The TU's source file (absolute). */
  unit: string;
  /** The compile command's directory. */
  directory: string;
  /** What the part was made from (see unitKey()). */
  key: string;
  cxx: boolean;
  functions: UnitFunction[];
  /** Caller → callee by qualified name, as clang's call graph has them (without its `< root >` node). */
  edges: CallGraphEdge[];
  /**
   * The definitions with external linkage in the source itself, from clang-extdef-mapping:
   * USR and qualified name. Undefined when that is not known (no clang-extdef-mapping).
   */
  external?: { usr: string; name: string }[];
  /** The clang-extdef-mapping `external` came from (path and mtime). */
  externalKey?: string;
  /** clang could not build the TU: the first error. The TU then adds what clang printed before it. */
  error?: string;
}

/** A function of the project. A function in a header is one function, whichever TUs include it. */
export interface IndexedFunction {
  analyzerName: string;
  name: string;
  file: string;
  /** The TUs that have it: its source's, or each one that includes its header. */
  units: string[];
  /**
   * Of a definition in a TU's own source, when clang-extdef-mapping said: `external` (other
   * files can call it) or `internal` (`static`, or in an anonymous namespace). A function in
   * a header has none: each TU that includes the header has its own copy.
   */
  linkage?: 'external' | 'internal';
  /** Its USR, when clang-extdef-mapping named one definition of this name in the TU. */
  usr?: string;
}

/** What a call refers to. */
export type CallTarget =
  | {
      kind: 'defined';
      def: IndexedFunction;
      /** In the caller's own TU (its source or a header it includes), or with external linkage in another TU. */
      how: 'same-unit' | 'other-unit';
    }
  | { kind: 'ambiguous'; candidates: IndexedFunction[]; why: string }
  /** No body anywhere in the project: a library function, or a file compile_commands.json doesn't have. */
  | { kind: 'external'; why: string };

export interface ResolvedCall {
  /** The caller's TU. */
  unit: string;
  /** Caller and callee by qualified name, as the call graph has them. */
  caller: string;
  callee: string;
  target: CallTarget;
}

/** Parameters of an analyzer name: `f(int, char *)` → 2, `f()` → 0, `f(int, ...)` → 1 and variadic. Undefined for a C name. */
export function arity(analyzerName: string): { count: number; variadic: boolean } | undefined {
  if (!analyzerName.endsWith(')')) {
    return undefined;
  }
  // The parameter list is the last top-level (...): `ns::f(int (*)(int))` has one parameter.
  let depth = 0;
  let open = -1;
  for (let i = analyzerName.length - 1; i >= 0; i--) {
    const c = analyzerName[i];
    if (c === ')' || c === '>' || c === ']') {
      depth++;
    } else if (c === '(' || c === '<' || c === '[') {
      depth--;
      if (depth === 0 && c === '(') {
        open = i;
        break;
      }
    }
  }
  if (open < 0) {
    return undefined;
  }
  const inner = analyzerName.slice(open + 1, -1).trim();
  if (!inner || inner === 'void') {
    return { count: 0, variadic: false };
  }
  const params: string[] = [];
  depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '(' || c === '<' || c === '[') {
      depth++;
    } else if (c === ')' || c === '>' || c === ']') {
      depth--;
    } else if (c === ',' && depth === 0) {
      params.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  params.push(inner.slice(start).trim());
  const variadic = params[params.length - 1] === '...';
  return { count: params.length - (variadic ? 1 : 0), variadic };
}

/** The part of a TU from the output of its clang run (call graph and function list together). */
export function parseUnitRun(r: Pick<RunResult, 'stdout' | 'stderr' | 'cwd' | 'code' | 'signal' | 'timedOut'>, unit: string): Omit<UnitIndex, 'key' | 'cxx' | 'directory'> {
  const text = r.stdout + '\n' + r.stderr;
  const files = analyzedFunctionFiles(text);
  const functions: UnitFunction[] = parseAnalyzedFunctions(text).map((analyzerName) => ({
    analyzerName,
    name: stripParams(analyzerName),
    file: path.resolve(r.cwd, files[analyzerName] ?? unit),
  }));
  const cg = parseCallGraphDump(dumpText({ ...r, args: [] }));
  const edges = cg.edges.filter((e) => e.caller !== ROOT);
  const errors = compileErrors(parseClangDiagnostics(r.stderr));
  const stopped = r.code !== 0 && !functions.length ? runFailure(r) : undefined;
  const error = errors.length
    ? `${path.basename(errors[0].file)}:${errors[0].line}: ${errors[0].message}`
    : stopped
      ? stopped.kind === 'exit' ? firstLine(r.stderr) : stopped.message
      : undefined;
  return { unit, functions, edges, ...(error ? { error } : {}) };
}

/** `geo::area(int)` → `geo::area`; `f(int)::(anonymous class)::operator()(int)` keeps what is before the last parameter list. */
function stripParams(analyzerName: string): string {
  const a = arity(analyzerName);
  if (!a) {
    return analyzerName;
  }
  // Cut at the last top-level '(' (the parameter list): walk back from the end.
  let depth = 0;
  for (let i = analyzerName.length - 1; i >= 0; i--) {
    const c = analyzerName[i];
    if (c === ')' || c === '>' || c === ']') {
      depth++;
    } else if (c === '(' || c === '<' || c === '[') {
      depth--;
      if (depth === 0 && c === '(') {
        return analyzerName.slice(0, i).trim();
      }
    }
  }
  return analyzerName;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 500) ?? 'clang failed';
}

/** `clang-extdef-mapping` output: "<len>:<USR> <source path>" per line → source → its definitions. */
export function parseExtdefOutput(text: string, base: string): Map<string, { usr: string; name: string }[]> {
  const out = new Map<string, { usr: string; name: string }[]>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+:\S+|c:\S+) (.+)$/.exec(line.trim());
    const name = m && usrName(m[1]);
    if (!m || !name) {
      continue;
    }
    const src = path.resolve(base, m[2]);
    out.set(src, [...(out.get(src) ?? []), { usr: m[1].replace(/^\d+:/, ''), name }]);
  }
  return out;
}

/** The project's call graph, joined from the parts of its TUs. */
export class ProjectIndex {
  readonly units: UnitIndex[];
  private readonly byUnit = new Map<string, UnitIndex>();
  /** plainName → every function of that name in the project. */
  private readonly byName = new Map<string, IndexedFunction[]>();
  private readonly byKey = new Map<string, IndexedFunction>();
  private reverse?: Map<string, ResolvedCall[]>;

  constructor(units: UnitIndex[]) {
    this.units = units;
    for (const u of units) {
      this.byUnit.set(u.unit, u);
      const external = u.external ? groupBy(u.external, (e) => plainName(e.name)) : undefined;
      for (const f of u.functions) {
        const key = fnKey(f);
        const known = this.byKey.get(key);
        if (known) {
          // A function in a header: one more TU includes it.
          if (!known.units.includes(u.unit)) {
            known.units.push(u.unit);
          }
          continue;
        }
        const own = samePath(f.file, u.unit);
        const usrs = own ? external?.get(plainName(f.name)) : undefined;
        const fn: IndexedFunction = {
          analyzerName: f.analyzerName,
          name: f.name,
          file: f.file,
          units: [u.unit],
          ...(own && external ? { linkage: usrs?.length ? 'external' : 'internal' } : {}),
          ...(usrs?.length === 1 ? { usr: usrs[0].usr } : {}),
        };
        this.byKey.set(key, fn);
        const plain = plainName(f.name);
        this.byName.set(plain, [...(this.byName.get(plain) ?? []), fn]);
      }
    }
  }

  /** The part of one TU. */
  unit(file: string): UnitIndex | undefined {
    return this.byUnit.get(path.resolve(file));
  }

  /** Every function of the project. */
  functions(): IndexedFunction[] {
    return [...this.byKey.values()];
  }

  /** The functions named `name`: a qualified name (`geo::area`), or an analyzer name with its parameters (`geo::area(int)`). */
  definitions(name: string): IndexedFunction[] {
    const all = this.byName.get(plainName(name.includes('(') ? stripParams(name) : name)) ?? [];
    return name.includes('(') ? all.filter((f) => f.analyzerName === name) : all;
  }

  /** Functions whose qualified name contains `text` (case ignored), at most `limit`. */
  search(text: string, limit = 50): IndexedFunction[] {
    const t = text.toLowerCase();
    return this.functions()
      .filter((f) => f.analyzerName.toLowerCase().includes(t))
      .slice(0, limit);
  }

  /**
   * The definition a call from `unit` to `callee` (as the call graph names it) refers to.
   * `args`, the number of arguments at the call, tells C++ overloads apart when their
   * parameter counts differ.
   */
  resolveCall(unit: string, callee: string, opts: { args?: number } = {}): CallTarget {
    const u = this.unit(unit);
    unit = path.resolve(unit);
    const all = this.byName.get(plainName(callee)) ?? [];
    const narrow = (list: IndexedFunction[]) => {
      if (opts.args === undefined) {
        return list;
      }
      const fits = list.filter((f) => {
        const a = arity(f.analyzerName);
        return !a || a.count === opts.args || (a.variadic && opts.args! >= a.count);
      });
      return fits.length ? fits : list;
    };
    const local = all.filter((f) => f.units.includes(unit));
    // What another TU defines that this one could call: with external linkage, or not known to be internal.
    const elsewhere = all.filter((f) => !f.units.includes(unit) && f.linkage !== 'internal');
    const inSource = elsewhere.filter((f) => f.units.some((x) => samePath(x, f.file)));
    const inHeaders = elsewhere.filter((f) => !inSource.includes(f));

    if (local.length) {
      // In C a name has one definition in a TU, and a call binds to it: `static` or not.
      // In C++ another TU's overload can be the one the call picks.
      const cxx = u?.cxx ?? local.some((f) => f.analyzerName.endsWith(')'));
      const more = cxx ? inSource.filter((f) => !local.some((l) => l.analyzerName === f.analyzerName)) : [];
      const candidates = narrow([...local, ...more]);
      if (candidates.length === 1) {
        const def = candidates[0];
        return { kind: 'defined', def, how: def.units.includes(unit) ? 'same-unit' : 'other-unit' };
      }
      return {
        kind: 'ambiguous',
        candidates,
        why: `${plainName(callee)} is overloaded (${candidates.map((c) => c.analyzerName).join(', ')}), and the call graph does not say which one this call is`,
      };
    }

    const candidates = narrow(inSource.length ? inSource : dedupeByFile(inHeaders));
    if (candidates.length === 1) {
      return { kind: 'defined', def: candidates[0], how: 'other-unit' };
    }
    if (candidates.length > 1) {
      const sameSignature = new Set(candidates.map((c) => c.analyzerName)).size === 1;
      const files = candidates.map((c) => rel(c.file, unit));
      const unknown = candidates.some((c) => c.linkage === undefined);
      return {
        kind: 'ambiguous',
        candidates,
        why: sameSignature
          ? `${candidates[0].analyzerName} is defined in ${candidates.length} files (${files.join(', ')}): compile_commands.json probably builds more than one program or library, and it does not say which one this file is linked into` +
            (unknown ? '. Without clang-extdef-mapping, static definitions are not told apart' : '')
          : `${plainName(callee)} is overloaded across files (${candidates.map((c) => `${c.analyzerName} in ${rel(c.file, unit)}`).join(', ')}), and the call graph does not say which one this call is`,
      };
    }
    const statics = all.filter((f) => f.linkage === 'internal');
    return {
      kind: 'external',
      why: statics.length
        ? `only static definitions in other files (${dedupeByFile(statics).map((f) => rel(f.file, unit)).join(', ')}), which this file cannot call: a library function, or a file compile_commands.json does not have`
        : 'no definition in the project: a library function, or a file compile_commands.json does not have',
    };
  }

  /** The calls `fn` makes, each resolved. A function in a header: from the first TU that includes it. */
  callees(fn: IndexedFunction, unit = fn.units[0]): ResolvedCall[] {
    const u = this.unit(unit);
    if (!u) {
      return [];
    }
    const seen = new Set<string>();
    return u.edges
      .filter((e) => plainName(e.caller) === plainName(fn.name))
      .filter((e) => !seen.has(e.callee) && seen.add(e.callee))
      .map((e) => ({ unit: u.unit, caller: e.caller, callee: e.callee, target: this.resolveCall(u.unit, e.callee) }));
  }

  /** Every call in the project that refers, or may refer (ambiguous), to `fn`. */
  callers(fn: IndexedFunction): ResolvedCall[] {
    if (!this.reverse) {
      this.reverse = new Map();
      for (const u of this.units) {
        const seen = new Set<string>();
        for (const e of u.edges) {
          const k = `${e.caller}\0${e.callee}`;
          if (seen.has(k)) {
            continue;
          }
          seen.add(k);
          const target = this.resolveCall(u.unit, e.callee);
          const defs = target.kind === 'defined' ? [target.def] : target.kind === 'ambiguous' ? target.candidates : [];
          for (const d of defs) {
            const key = fnKey(d);
            this.reverse.set(key, [...(this.reverse.get(key) ?? []), { unit: u.unit, caller: e.caller, callee: e.callee, target }]);
          }
        }
      }
    }
    return this.reverse.get(fnKey(fn)) ?? [];
  }

  /** Counts for a summary line. */
  summary(): { units: number; failed: number; functions: number; calls: number; crossFile: number; ambiguous: number; linkageKnown: boolean } {
    let calls = 0;
    let crossFile = 0;
    let ambiguous = 0;
    for (const u of this.units) {
      const seen = new Set<string>();
      for (const e of u.edges) {
        const k = `${e.caller}\0${e.callee}`;
        if (seen.has(k)) {
          continue;
        }
        seen.add(k);
        calls++;
        const t = this.resolveCall(u.unit, e.callee);
        if (t.kind === 'defined' && t.how === 'other-unit') {
          crossFile++;
        } else if (t.kind === 'ambiguous') {
          ambiguous++;
        }
      }
    }
    return {
      units: this.units.length,
      failed: this.units.filter((u) => u.error).length,
      functions: this.byKey.size,
      calls,
      crossFile,
      ambiguous,
      linkageKnown: this.units.every((u) => u.external !== undefined),
    };
  }
}

function fnKey(f: { file: string; analyzerName: string }): string {
  return `${f.file}\0${f.analyzerName}`;
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

function rel(file: string, from: string): string {
  const r = path.relative(path.dirname(from), file);
  return r.startsWith('..') && r.split(path.sep).filter((p) => p === '..').length > 2 ? file : r || path.basename(file);
}

function groupBy<T>(list: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const t of list) {
    const k = key(t);
    out.set(k, [...(out.get(k) ?? []), t]);
  }
  return out;
}

function dedupeByFile(list: IndexedFunction[]): IndexedFunction[] {
  const seen = new Set<string>();
  return list.filter((f) => {
    const k = fnKey(f);
    return !seen.has(k) && !!seen.add(k);
  });
}

// ---------------------------------------------------------------------------
// Building the index
// ---------------------------------------------------------------------------

export interface IndexBuildOptions {
  /** The clang and compile commands of the analysis: its compile_commands.json is the one indexed. */
  runner: ClangRunner;
  compileCommands: string;
  /** clang-extdef-mapping, for which definitions other files can call. Missing: that stays unknown. */
  extdefMapping?: string;
  /** Where the parts are kept between builds. */
  cacheDir: string;
  jobs: number;
  /** Build every part again, even the ones whose file did not change (a header did). */
  force?: boolean;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, file: string) => void;
}

export interface IndexBuildResult {
  index: ProjectIndex;
  /** TUs clang ran on this time; the others came from the cache. */
  built: number;
  cached: number;
  /** Why linkage is not known, when it is not: clang-extdef-mapping missing or failing. */
  extdefProblem?: string;
  aborted?: boolean;
}

function mtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function which(cmd: string): string | undefined {
  if (cmd.includes('/') || cmd.includes('\\')) {
    return fs.existsSync(cmd) ? cmd : undefined;
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, cmd);
    if (dir && fs.existsSync(p)) {
      return p;
    }
  }
  return undefined;
}

/** What a TU's part depends on: its compile command, its source, the clang, and the extension's own format. */
export function unitKey(entry: CompileEntry, abs: string, clang: string, extraArgs: string[]): string {
  const bin = which(clang) ?? clang;
  return createHash('sha1')
    .update(JSON.stringify([INDEX_VERSION, bin, mtime(bin), entry.directory, entry.file, entry.arguments ?? entry.command, mtime(abs), extraArgs]))
    .digest('hex');
}

function partPath(cacheDir: string, abs: string): string {
  return path.join(cacheDir, 'units', createHash('sha1').update(abs).digest('hex').slice(0, 20) + '.json');
}

function readPart(file: string): UnitIndex | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as UnitIndex;
  } catch {
    return undefined;
  }
}

function exec(cmd: string, args: string[], cwd: string, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string; missing?: boolean }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, maxBuffer: 512 * 1024 * 1024, signal }, (err, stdout, stderr) => {
      const c = (err as { code?: unknown } | null)?.code;
      resolve({
        code: !err ? 0 : typeof c === 'number' ? c : 1,
        stdout,
        stderr: err && !stderr ? String(err) : stderr,
        missing: c === 'ENOENT' || c === 'EACCES' || undefined,
      });
    });
  });
}

/** The clang-extdef-mapping a build used: a part made with another one gets its USRs again. */
function extdefKey(extdef: string | undefined): string | undefined {
  const bin = extdef && which(extdef);
  return bin ? `${bin}|${mtime(bin)}` : undefined;
}

/**
 * Index every TU of `compileCommands`: run clang on the ones whose part is not
 * cached (or all, with `force`), then clang-extdef-mapping on those without USRs.
 */
export async function buildProjectIndex(o: IndexBuildOptions): Promise<IndexBuildResult> {
  const entries = readCompileCommands(o.compileCommands);
  // A source compiled twice (two targets, two configurations) is indexed once, like the CTU index does.
  const sources = new Map<string, CompileEntry>();
  for (const e of entries) {
    sources.set(path.resolve(e.directory, e.file), e);
  }
  const clang = o.runner.config.clangPath;
  const extraArgs = o.runner.config.extraArgs;
  const xKey = extdefKey(o.extdefMapping);
  const parts = new Map<string, UnitIndex>();
  const todo: [string, CompileEntry, string][] = [];
  for (const [abs, e] of sources) {
    const key = unitKey(e, abs, clang, extraArgs);
    const cached = !o.force ? readPart(partPath(o.cacheDir, abs)) : undefined;
    if (cached && cached.key === key) {
      parts.set(abs, cached);
    } else {
      todo.push([abs, e, key]);
    }
  }
  const cachedCount = parts.size;
  let done = 0;
  const total = todo.length;
  const worker = async () => {
    while (todo.length && !o.signal?.aborted) {
      const [abs, e, key] = todo.shift()!;
      const r = await o.runner.run(abs, ['-analyzer-checker=debug.DumpCallGraph', '-analyzer-display-progress'], { onlyTheseCheckers: true, signal: o.signal });
      if (r.aborted) {
        break;
      }
      const flags = r.args.slice(1);
      parts.set(abs, { ...parseUnitRun(r, abs), key, directory: e.directory, cxx: isCxxUnit(abs, flags) });
      done++;
      o.onProgress?.(done, total, abs);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.jobs, todo.length || 1)) }, worker));
  if (o.signal?.aborted) {
    return { index: new ProjectIndex([...parts.values()]), built: done, cached: cachedCount, aborted: true };
  }

  // Which definitions other files can call: USRs of the parts that don't have them from this tool.
  let extdefProblem: string | undefined;
  const needUsrs = [...parts.values()].filter((p) => p.externalKey !== xKey || !p.external);
  if (!xKey) {
    extdefProblem = `clang-extdef-mapping was not found${o.extdefMapping ? ` ("${o.extdefMapping}")` : ''}: static functions of different files with the same name are not told apart`;
    for (const p of needUsrs) {
      delete p.external;
      delete p.externalKey;
    }
  } else if (needUsrs.length) {
    // The tool reads the compile commands itself: give it the ones adapted to this clang, so flags only gcc knows don't fail it.
    const dbDir = path.join(o.cacheDir, 'db');
    fs.mkdirSync(dbDir, { recursive: true });
    const adapted: CompileEntry[] = [];
    for (const p of needUsrs) {
      const cc = await o.runner.compileCommand(p.unit);
      adapted.push({ directory: cc.cwd, file: p.unit, arguments: [clang, ...cc.flags, '-c', p.unit] });
    }
    fs.writeFileSync(path.join(dbDir, 'compile_commands.json'), JSON.stringify(adapted, null, 1) + '\n');
    const found = new Map<string, { usr: string; name: string }[]>();
    // A file of a run that failed, without a line of its own: failed itself, or has no external definition. Not known.
    const unknown = new Set<string>();
    for (let i = 0; i < adapted.length; i += 200) {
      const chunk = adapted.slice(i, i + 200).map((a) => a.file);
      const r = await exec(o.extdefMapping!, ['-p', dbDir, ...chunk], dbDir, o.signal);
      if (r.missing) {
        extdefProblem = `can't run clang-extdef-mapping ("${o.extdefMapping}")`;
        break;
      }
      const defs = parseExtdefOutput(r.stdout, dbDir);
      for (const [src, list] of defs) {
        found.set(src, [...(found.get(src) ?? []), ...list]);
      }
      if (r.code !== 0) {
        chunk.filter((f) => !defs.has(f)).forEach((f) => unknown.add(f));
      }
    }
    for (const p of needUsrs) {
      if (extdefProblem || unknown.has(p.unit)) {
        delete p.external;
        delete p.externalKey;
      } else {
        p.external = found.get(p.unit) ?? [];
        p.externalKey = xKey;
      }
    }
    if (unknown.size && !extdefProblem) {
      extdefProblem = `clang-extdef-mapping failed on ${unknown.size} file${unknown.size === 1 ? '' : 's'}: whether their functions are static is not known`;
    }
  }

  fs.mkdirSync(path.join(o.cacheDir, 'units'), { recursive: true });
  for (const [abs, p] of parts) {
    fs.writeFileSync(partPath(o.cacheDir, abs), JSON.stringify(p));
  }
  // Parts of sources the database no longer has go.
  const keep = new Set([...parts.keys()].map((abs) => path.basename(partPath(o.cacheDir, abs))));
  for (const f of fs.readdirSync(path.join(o.cacheDir, 'units'))) {
    if (!keep.has(f)) {
      fs.rmSync(path.join(o.cacheDir, 'units', f), { force: true });
    }
  }
  return { index: new ProjectIndex([...parts.values()]), built: done, cached: cachedCount, extdefProblem };
}

/** The index as the last build left it in `cacheDir`, without running anything; undefined when there is none. */
export function readProjectIndex(cacheDir: string): ProjectIndex | undefined {
  let files: string[];
  try {
    files = fs.readdirSync(path.join(cacheDir, 'units')).filter((f) => f.endsWith('.json'));
  } catch {
    return undefined;
  }
  const parts = files.map((f) => readPart(path.join(cacheDir, 'units', f))).filter((p): p is UnitIndex => !!p);
  return parts.length ? new ProjectIndex(parts) : undefined;
}
