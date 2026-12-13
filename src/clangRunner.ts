// Runs clang's static analyzer with debug checkers and returns raw output.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isRunnableChecker } from './debugCheckers';
import { FlagRules, applyFlagRules, loadFlagRules } from './flagRules';
import { analyzerConfigFlags, splitCheckers } from './options';
import { parseCheckerHelp } from './parsers';

export interface RunnerConfig {
  clangPath: string;
  extraArgs: string[];
  /** Checkers enabled for path-sensitive runs (exploded graph / ExprInspection). */
  pathCheckers: string[];
  compileCommands?: string; // explicit path to compile_commands.json
  workspaceRoots: string[];
  /** The time limit of a run (csaInspector.timeoutSeconds). */
  timeoutMs: number;
  /** The time limit of a whole-TU run, every function of a file (csaInspector.tuTimeoutSeconds); 0: none. Unset: timeoutMs. */
  tuTimeoutMs?: number;
}

/** The time limit of a run, and the setting that sets it (for the message when it runs out). */
export interface RunLimit {
  ms: number;
  setting: string;
}

/** Per-file analyzer options (see options.ts). */
export interface FileOptions {
  analyzerConfig: Record<string, string>;
  cc1Args: string[];
  extraArgs: string[];
  checkers?: string[];
}

/** The most clang may print on stdout or stderr in one run (a dump of a large function is tens of MB). */
/** How long a run waits for clang's checker lists (ClangRunner.knownCheckers) before it goes without them. */
const KNOWN_CHECKERS_WAIT_MS = 3000;

const MAX_OUTPUT = 256 * 1024 * 1024;

/** Has clang print the time it spent on each function it analyzes. */
export const SHOW_TIME = '-analyzer-display-progress';
/**
 * Has clang print what each diagnostic highlights behind its location (parseClangDiagnostics() reads it).
 * A warning's ranges are its checker's only together with -analyzer-output=text, which run() always adds:
 * without the path notes clang puts the range of the whole statement in front of them. The flag also
 * indents each source excerpt and caret line by one more space.
 */
export const PRINT_RANGES = '-fdiagnostics-print-source-range-info';

/**
 * The options of the exploded graph run of the panel: what the file has, and clang also says how
 * long the exploration took (for the comparison of the two solvers). With CTU on it names the ASTs
 * it loads, which tells the inlined calls it imported.
 */
export function egraphRunOptions(fo: FileOptions): FileOptions {
  return {
    ...fo,
    cc1Args: fo.cc1Args.includes(SHOW_TIME) ? fo.cc1Args : [...fo.cc1Args, SHOW_TIME],
    ...(fo.analyzerConfig['experimental-enable-naive-ctu-analysis'] === 'true' ? { analyzerConfig: { ...fo.analyzerConfig, 'display-ctu-progress': 'true' } } : {}),
  };
}

export interface RunResult {
  args: string[];
  cwd: string;
  stdout: string;
  stderr: string;
  code: number | null;
  /** The run was stopped through its AbortSignal: there is no result to read. */
  aborted?: boolean;
  /** The signal that ended clang (SIGSEGV, SIGKILL…): then `code` is 1 and says nothing. */
  signal?: string;
  /** The time limit of the run stopped clang (then `signal` is SIGTERM). */
  timedOut?: RunLimit;
  /** Checkers of the run's list this clang doesn't have: left out of the command line (splitCheckers). */
  leftOut?: string[];
}

export interface CompileEntry {
  directory: string;
  file: string;
  arguments?: string[];
  command?: string;
}

/** Split a shell command line the way compile_commands.json "command" expects. */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) {
        quote = null;
      } else if (c === '\\' && quote === '"' && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else {
        cur += c;
      }
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (has) {
        out.push(cur);
      }
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has) {
    out.push(cur);
  }
  return out;
}

/** Options whose value is the next argument, so a value that looks like a source file stays. */
const SEPARATE_VALUE = new Set([
  '-I', '-isystem', '-iquote', '-idirafter', '-include', '-imacros', '-include-pch', '-iprefix', '-iwithprefix',
  '-iwithprefixbefore', '-isysroot', '--sysroot', '-D', '-U', '-x', '-Xclang', '-Xpreprocessor', '-Xassembler',
  '-Xlinker', '-Xanalyzer', '-mllvm', '-target', '-arch', '-gcc-toolchain', '-resource-dir', '-ivfsoverlay',
  '-L', '-l', '-F', '-framework', '-u', '-z', '-T', '-aux-info', '-wrapper', '-specs',
]);
/** Inputs a compile command can name besides the file itself (other sources, objects, libraries). */
const INPUT_EXT = /\.(c|cc|cp|cpp|cxx|c\+\+|m|mm|cu|i|ii|s|sx|asm|o|obj|a|so|dylib|lib)$/i;
/** Compiler launchers: they run the compiler named by their first argument. */
const LAUNCHERS = new Set(['ccache', 'sccache', 'distcc', 'icecc', 'buildcache']);

/**
 * Keep only the flags from a compile command that matter for parsing the file
 * (defines, include paths, language/std, target, sysroot ...), dropping the
 * compiler, the input file and other inputs of the same command (a `cc a.c b.c
 * -o app` link step), outputs, dependency-file generation and linker flags.
 */
export function filterCompileFlags(args: string[], file: string, directory: string): string[] {
  const out: string[] = [];
  const target = path.resolve(directory, file);
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    // The value of -I, -D, -Xclang, ... is kept as it is, even "-Xclang -load".
    if (i > 1 && SEPARATE_VALUE.has(args[i - 1])) {
      out.push(a);
      continue;
    }
    if (a === '-c' || a === '-S' || a === '-E' || a === '--') {
      continue;
    }
    if (a === '-o' || a === '-MF' || a === '-MT' || a === '-MQ' || a === '-l' || a === '-L') {
      i++;
      continue;
    }
    // Outputs, dependency files, and what only the linker uses.
    if (/^-o./.test(a) || /^-M[MDGP]?D?$/.test(a) || /^-M[FTQ].+/.test(a) || /^-[lL]./.test(a) || a.startsWith('-Wl,')) {
      continue;
    }
    if (!a.startsWith('-') && (path.resolve(directory, a) === target || INPUT_EXT.test(a))) {
      continue;
    }
    out.push(a);
  }
  return out;
}

/** The compiler of a compile command and the flags that matter for parsing its file. */
export function compileEntryCommand(e: CompileEntry): { compiler: string; flags: string[] } {
  const argv = e.arguments ?? splitCommand(e.command ?? '');
  let start = 0;
  // `ccache gcc -c x.c`: the compiler is the launcher's first argument.
  while (start < argv.length - 1 && LAUNCHERS.has(path.basename(argv[start]).replace(/\.exe$/i, '')) && !argv[start + 1].startsWith('-')) {
    start++;
  }
  return { compiler: argv[start] ?? '', flags: filterCompileFlags(argv.slice(start), e.file, e.directory) };
}

export function compileEntryArgs(e: CompileEntry): string[] {
  return compileEntryCommand(e).flags;
}

const ccCache = new Map<string, { mtime: number; entries: CompileEntry[] }>();

export function readCompileCommands(file: string): CompileEntry[] {
  const st = fs.statSync(file);
  const hit = ccCache.get(file);
  if (hit && hit.mtime === st.mtimeMs) {
    return hit.entries;
  }
  const entries = JSON.parse(fs.readFileSync(file, 'utf8')) as CompileEntry[];
  ccCache.set(file, { mtime: st.mtimeMs, entries });
  return entries;
}

/** Find compile_commands.json: explicit setting, else <root>, <root>/build, <root>/out. */
export function findCompileCommands(cfg: RunnerConfig): string | undefined {
  if (cfg.compileCommands) {
    const p = path.isAbsolute(cfg.compileCommands)
      ? cfg.compileCommands
      : path.join(cfg.workspaceRoots[0] ?? '', cfg.compileCommands);
    return fs.existsSync(p) ? p : undefined;
  }
  for (const root of cfg.workspaceRoots) {
    for (const sub of ['', 'build', 'out', 'cmake-build-debug']) {
      const p = path.join(root, sub, 'compile_commands.json');
      if (fs.existsSync(p)) {
        return p;
      }
    }
  }
  return undefined;
}

/** Compile flags + cwd for a source file, taken from compile_commands.json if available. */
export function compileFlagsFor(cfg: RunnerConfig, file: string): { flags: string[]; cwd: string; fromCompileDb: boolean; compiler?: string } {
  const ccPath = findCompileCommands(cfg);
  if (ccPath) {
    try {
      const target = path.resolve(file);
      for (const e of readCompileCommands(ccPath)) {
        if (path.resolve(e.directory, e.file) === target) {
          const { compiler, flags } = compileEntryCommand(e);
          return { flags, cwd: e.directory, fromCompileDb: true, compiler };
        }
      }
    } catch {
      // fall through to defaults
    }
  }
  return { flags: [], cwd: path.dirname(file), fromCompileDb: false };
}

/** A compile command's flags as this clang takes them (see adaptCompileFlags). */
export interface AdaptedFlags {
  flags: string[];
  /** Flags left out: by a rule (tools/compile-db/rules/), or because this clang rejects them. */
  dropped: string[];
  /** Flags added: a rule's replacement, --target=<triple> for a cross compiler such as arm-none-eabi-gcc. */
  added: string[];
  /** What the rules changed: from, to (nothing: left out), why. */
  ruled: { from: string; to: string[]; why: string }[];
  /** The flags the clang driver rejected (in `dropped` too): candidates for a rule. */
  probed: string[];
}

const adaptCache = new Map<string, Promise<AdaptedFlags>>();

export function clearAdaptCache() {
  adaptCache.clear();
}

/** The target triple a cross compiler's name implies: arm-none-eabi-gcc-12 → arm-none-eabi. */
export function crossTarget(compiler: string): string | undefined {
  const m = /^(.+-.+?)-(?:gcc|g\+\+|cc|c\+\+|cpp|clang|clang\+\+)(?:-[\d.]+)?$/.exec(path.basename(compiler).replace(/\.exe$/i, ''));
  return m ? m[1] : undefined;
}

/** Whether two target triples differ in architecture or operating system. */
export function differentTarget(a: string, b: string): boolean {
  const arch = (t: string) => {
    const x = t.split('-')[0].toLowerCase();
    return /^i[3-6]86$/.test(x) ? 'x86' : x === 'amd64' ? 'x86_64' : x === 'arm64' ? 'aarch64' : /^(arm|thumb)/.test(x) ? 'arm' : x;
  };
  const os = (t: string) =>
    /linux/i.test(t) ? 'linux' : /mingw|windows|cygwin|msvc/i.test(t) ? 'windows' : /darwin|apple|macos/i.test(t) ? 'darwin' : /freebsd/i.test(t) ? 'freebsd' : 'none';
  return arch(a) !== arch(b) || os(a) !== os(b);
}

/**
 * Indices of flags the clang driver rejected in `stderr`: flags gcc takes and clang
 * doesn't, which a build compiled with gcc (and recorded by Bear) is full of.
 */
export function rejectedFlags(stderr: string, flags: string[]): Set<number> {
  const out = new Set<number>();
  const drop = (pred: (a: string, i: number) => boolean) => flags.forEach((a, i) => pred(a, i) && out.add(i));
  for (const line of stderr.split(/\r?\n/)) {
    let m: RegExpExecArray | null;
    if ((m = /error: unknown argument:? '([^']+)'/.exec(line)) || (m = /error: the clang compiler does not support '([^']+)'/.exec(line))) {
      const x = m[1];
      drop((a) => a === x);
    } else if ((m = /error: unsupported option '([^']+)' for target/.exec(line))) {
      const x = m[1];
      drop((a) => a === x || (x.endsWith('=') && a.startsWith(x)));
    } else if ((m = /error: unsupported argument '([^']*)' to option '([^']+)'/.exec(line))) {
      const [, v, o] = m;
      drop((a, i) => a === o + v || (a === o && flags[i + 1] === v) || (i > 0 && flags[i - 1] === o && a === v));
    } else if ((m = /error: no such file or directory: '([^']+)'/.exec(line))) {
      const x = m[1];
      drop((a) => a === x && !a.startsWith('-'));
    }
  }
  return out;
}

function driverCheck(clangPath: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(clangPath, args, { cwd, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (_e, so, se) => resolve(String(se) + String(so)));
  });
}

/**
 * Make a compile command's flags acceptable to this clang. A build compiled with
 * gcc carries flags clang rejects (-fconserve-stack, -mindirect-branch=...), and a
 * cross compiler implies a target. First the rules apply (tools/compile-db/rules/: the
 * compiler's toolchain's file, then common.json; flags known to break clang or the AST,
 * left out or rewritten). Then the driver is
 * asked with -### (it checks the arguments and runs nothing); what it rejects is
 * dropped, and --target is added when the compiler's name names another target than
 * clang's default (unless `opts.target` is false). `extra` (the user's own flags)
 * takes part in the check but is never dropped. Cached per clang, rules, file,
 * directory and flags.
 */
export function adaptCompileFlags(
  clangPath: string,
  cc: { flags: string[]; cwd: string; compiler?: string },
  file: string,
  extra: string[] = [],
  opts: { target?: boolean; rules?: FlagRules } = {},
): Promise<AdaptedFlags> {
  let rules: FlagRules;
  try {
    rules = opts.rules ?? loadFlagRules();
  } catch {
    rules = { key: 'none', sets: [] };
  }
  const key = [clangPath, rules.key, opts.target !== false, file, cc.cwd, cc.compiler ?? '', ...cc.flags, '\0', ...extra].join('\n');
  let hit = adaptCache.get(key);
  if (!hit) {
    hit = (async () => {
      const ruled = applyFlagRules(cc.flags, cc.compiler ?? '', rules);
      let flags = ruled.flags;
      const dropped = [...ruled.dropped];
      const added = [...ruled.added];
      const probed: string[] = [];
      const done = () => ({ flags, dropped, added, ruled: ruled.changes, probed });
      if (!fs.existsSync(cc.cwd)) {
        return done();
      }
      const check = (f: string[]) => driverCheck(clangPath, ['--analyze', '-###', ...f, ...extra, file, '-o', os.devNull], cc.cwd);
      let out = await check(flags);
      const cross = cc.compiler && opts.target !== false ? crossTarget(cc.compiler) : undefined;
      const def = /^Target:\s*(\S+)/m.exec(out)?.[1];
      const hasTarget = [...flags, ...extra].some((a) => a === '-target' || a.startsWith('--target=') || a.startsWith('-target='));
      if (cross && def && !hasTarget && differentTarget(cross, def)) {
        added.push(`--target=${cross}`);
        flags = [`--target=${cross}`, ...flags];
        out = await check(flags);
      }
      for (let round = 0; round < 4; round++) {
        const bad = rejectedFlags(out, flags);
        if (!bad.size) {
          break;
        }
        probed.push(...flags.filter((_, i) => bad.has(i)));
        dropped.push(...flags.filter((_, i) => bad.has(i)));
        flags = flags.filter((_, i) => !bad.has(i));
        out = await check(flags);
      }
      return done();
    })();
    adaptCache.set(key, hit);
  }
  return hit;
}

function xclang(...flags: string[]): string[] {
  return flags.flatMap((f) => ['-Xclang', f]);
}

export const NO_FILE_OPTIONS: FileOptions = { analyzerConfig: {}, cc1Args: [], extraArgs: [] };

export class ClangRunner {
  private tmpDir: string;

  constructor(private cfg: RunnerConfig) {
    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-inspector-'));
  }

  updateConfig(cfg: RunnerConfig) {
    this.cfg = cfg;
  }

  get config(): RunnerConfig {
    return this.cfg;
  }

  dispose() {
    fs.rmSync(this.tmpDir, { recursive: true, force: true });
  }

  tempFile(name: string): string {
    return path.join(this.tmpDir, name);
  }

  /** The compile command clang gets for a file: its compile_commands.json flags, adapted to this clang. */
  async compileCommand(file: string, fileOptions?: FileOptions) {
    const cc = compileFlagsFor(this.cfg, file);
    const extra = [...this.cfg.extraArgs, ...(fileOptions ?? NO_FILE_OPTIONS).extraArgs];
    const adapted = cc.fromCompileDb ? await adaptCompileFlags(this.cfg.clangPath, cc, file, extra) : { flags: cc.flags, dropped: [], added: [], ruled: [], probed: [] };
    return { ...cc, ...adapted };
  }

  /** Run `clang --analyze` on a file with extra -cc1 analyzer flags. */
  async run(
    file: string,
    cc1Flags: string[],
    opts: { analyzeFunction?: string; fileOptions?: FileOptions; onlyTheseCheckers?: boolean; signal?: AbortSignal; output?: string; limit?: RunLimit } = {},
  ): Promise<RunResult> {
    const { flags, cwd } = await this.compileCommand(file, opts.fileOptions);
    const fo = opts.fileOptions ?? NO_FILE_OPTIONS;
    const config = analyzerConfigFlags(fo.analyzerConfig);
    const extra = [...cc1Flags, ...config, ...fo.cc1Args];
    if (config.length) {
      // The driver turns on compatibility mode for -analyzer-config, which silently
      // ignores an unknown option or a bad value. Make clang reject them instead, so
      // a typo in the Options tab is an error you see rather than a run that changes nothing.
      extra.push('-analyzer-config-compatibility-mode=false');
    }
    if (opts.analyzeFunction) {
      extra.push(`-analyze-function=${opts.analyzeFunction}`);
    }
    const args = [
      '--analyze',
      // Without this the driver adds clang's default checkers to every run.
      ...(opts.onlyTheseCheckers ? ['--analyzer-no-default-checks'] : []),
      ...flags,
      ...this.cfg.extraArgs,
      ...fo.extraArgs,
      // Text diagnostics on stderr; plist output goes to a throwaway file.
      ...xclang('-analyzer-output=text'),
      ...xclang(...extra),
      '-o',
      opts.output ?? this.tempFile(`out-${Math.random().toString(36).slice(2)}.plist`),
      file,
    ];
    if (!fs.existsSync(cwd)) {
      // Spawning in a missing directory fails with ENOENT too; don't blame clang for it.
      return Promise.resolve({
        args: [this.cfg.clangPath, ...args],
        cwd,
        stdout: '',
        stderr:
          `error: the directory of this file's compile command does not exist on this machine: ${cwd}. ` +
          'compile_commands.json was probably made on another machine; regenerate it here, or analyze over Remote-SSH where the project builds.\n',
        code: 1,
      });
    }
    const limit = opts.limit ?? { ms: this.cfg.timeoutMs, setting: 'csaInspector.timeoutSeconds' };
    return new Promise((resolve) => {
      execFile(
        this.cfg.clangPath,
        args,
        // The signal stops clang: the run was cancelled, or another function was opened.
        { cwd, maxBuffer: MAX_OUTPUT, timeout: limit.ms, signal: opts.signal },
        (err, stdout, stderr) => {
          const e = err as { code?: unknown; name?: string; killed?: boolean; signal?: string | null } | null;
          const errCode = e?.code;
          const code = !err ? 0 : typeof errCode === 'number' ? errCode : 1;
          if (errCode === 'ENOENT') {
            stderr = `Could not start clang at "${this.cfg.clangPath}". Set csaInspector.clangPath.\n` + stderr;
          }
          const aborted = e?.name === 'AbortError' || errCode === 'ABORT_ERR' || undefined;
          const tooMuch = errCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          if (tooMuch) {
            stderr += `\nerror: clang printed more than ${MAX_OUTPUT / 1024 / 1024} MB, so CSA Inspector stopped it\n`;
          }
          // Killed by Node, and neither cancelled nor cut off for its output: the time limit ran out.
          const timedOut = !aborted && !tooMuch && e?.killed === true && limit.ms > 0 ? limit : undefined;
          const signal = !aborted && e?.signal ? e.signal : undefined;
          resolve({
            args: [this.cfg.clangPath, ...args],
            cwd,
            stdout,
            stderr,
            code,
            ...(aborted ? { aborted } : {}),
            ...(signal ? { signal } : {}),
            ...(timedOut ? { timedOut } : {}),
          });
        },
      );
    });
  }

  /**
   * Run a single debug checker dump, and nothing else: with the default checkers
   * the run would also explore paths (importing CTU functions) and print their
   * warnings into the dump.
   */
  runDebugChecker(file: string, checker: string, analyzeFunction?: string, fileOptions?: FileOptions, signal?: AbortSignal): Promise<RunResult> {
    return this.run(file, [`-analyzer-checker=${checker}`], { analyzeFunction, fileOptions, onlyTheseCheckers: true, signal });
  }

  /**
   * List the functions with a body in this TU. No checker is on, so clang names
   * each function it would analyze and explores nothing: milliseconds, where
   * the analysis itself takes seconds to minutes.
   */
  async listFunctions(file: string, fileOptions?: FileOptions, signal?: AbortSignal): Promise<RunResult> {
    const named = await this.run(file, ['-analyzer-display-progress'], { fileOptions, signal, onlyTheseCheckers: true });
    // Nothing named and nothing wrong: a file without functions (its analysis costs
    // nothing), or a clang that only names what it analyzes. Ask the analysis itself.
    if (named.code === 0 && !named.aborted && !/ANALYZE \(/.test(named.stderr + named.stdout)) {
      return this.analyzeFile(file, fileOptions, signal);
    }
    return named;
  }

  /** Analyze the whole TU with clang's default checkers (with CTU: what the importer could not bring in). */
  analyzeFile(file: string, fileOptions?: FileOptions, signal?: AbortSignal): Promise<RunResult> {
    return this.run(file, ['-analyzer-display-progress'], { fileOptions, signal });
  }

  /**
   * The whole TU with the file's checkers, every function, no exploded graph: its
   * reports. clang writes them twice: as text on stderr (warnings only, with their
   * ranges) and as a plist that names each report's function and keeps its path.
   * The plist's text is in `plist` (empty when clang wrote none) and the file is gone.
   */
  async analyzeTu(file: string, fileOptions?: FileOptions, extraCheckers: string[] = [], signal?: AbortSignal): Promise<RunResult & { plist: string; checkers: string[] }> {
    const out = this.tempFile(`tu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.plist`);
    const { checkers, leftOut } = await this.checkersFor([...(fileOptions?.checkers ?? this.cfg.pathCheckers), ...extraCheckers], fileOptions);
    // -analyzer-output takes the last value: plist-multi-file after the text that run() asks for. The plist
    // consumer prints each warning (without its notes) as text too.
    const flags = [`-analyzer-checker=${checkers.join(',')}`, SHOW_TIME, PRINT_RANGES, '-analyzer-output=plist-multi-file'];
    // Every function of the file: longer than a run of one function may take.
    const limit = { ms: this.cfg.tuTimeoutMs ?? this.cfg.timeoutMs, setting: this.cfg.tuTimeoutMs === undefined ? 'csaInspector.timeoutSeconds' : 'csaInspector.tuTimeoutSeconds' };
    const r = await this.run(file, flags, { fileOptions, signal, output: out, limit });
    let plist = '';
    try {
      plist = fs.readFileSync(out, 'utf8');
    } catch {
      // clang stopped before writing it (an error, or cancelled)
    }
    fs.rmSync(out, { force: true });
    return { ...r, plist, checkers, ...leftOut };
  }

  /**
   * Path-sensitive run of a function (or the file) with the file's checkers. With `dump`
   * (the default) it writes the exploded graph to a dot file; without it, clang only
   * explores and reports (`dotPath` is empty), which on a large function is the
   * difference between seconds and a dump of gigabytes.
   */
  async runExplodedGraph(
    file: string,
    analyzeFunction: string | undefined,
    trim: boolean,
    fileOptions?: FileOptions,
    extraCheckers: string[] = [],
    signal?: AbortSignal,
    dump = true,
  ): Promise<RunResult & { dotPath: string }> {
    const dotPath = dump ? this.tempFile(`egraph-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.dot`) : '';
    const { checkers, leftOut } = await this.checkersFor([...(fileOptions?.checkers ?? this.cfg.pathCheckers), ...extraCheckers], fileOptions);
    // The ranges tell what a report points at: `q.c:5:65:{5:76-5:77}: warning: …` (taintFlows() looks for a tainted value there).
    const flags = [`-analyzer-checker=${checkers.join(',')}`, ...(dump ? [`-analyzer-dump-egraph=${dotPath}`] : []), PRINT_RANGES];
    if (analyzeFunction) {
      // A function defined in a header gets path-sensitive analysis (and a graph) only
      // with this. With -analyze-function it adds nothing else: only that function runs.
      flags.push('-analyzer-opt-analyze-headers');
    }
    if (trim && dump) {
      flags.push('-trim-egraph');
    }
    const r = await this.run(file, flags, { analyzeFunction, fileOptions, signal });
    if (r.aborted && dotPath) {
      fs.rmSync(dotPath, { force: true }); // whatever clang had written
    }
    return { ...r, dotPath, ...leftOut };
  }

  /** `clang -cc1 -analyzer-config-help` for the configured clang. */
  configHelp(): Promise<string> {
    return this.cc1Help('-analyzer-config-help');
  }

  /** Checker lists: stable, alpha and developer (debug.*) checkers of the configured clang. */
  async checkerHelp(): Promise<{ stable: string; alpha: string; developer: string }> {
    const [stable, alpha, developer] = await Promise.all([
      this.cc1Help('-analyzer-checker-help'),
      this.cc1Help('-analyzer-checker-help-alpha'),
      this.cc1Help('-analyzer-checker-help-developer'),
    ]);
    return { stable, alpha, developer };
  }

  /**
   * Checker options with their types, descriptions and defaults, for stable,
   * alpha and developer checkers. Each text has the `-analyzer-config-help` layout.
   */
  checkerOptionHelp(): Promise<string[]> {
    return Promise.all([
      this.cc1Help('-analyzer-checker-option-help'),
      this.cc1Help('-analyzer-checker-option-help-alpha'),
      this.cc1Help('-analyzer-checker-option-help-developer'),
    ]);
  }

  private cc1Help(flag: string): Promise<string> {
    return new Promise((resolve) => {
      execFile(this.cfg.clangPath, ['-cc1', flag], { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (_e, so, se) => resolve(so + se));
    });
  }

  /**
   * Run extra checkers on top of the path-sensitive checkers, so the engine
   * explores exactly as in the exploded-graph run (checkers can split states).
   */
  async runWithPathCheckers(
    file: string,
    extraCheckers: string[],
    extraConfig: Record<string, string>,
    analyzeFunction: string | undefined,
    fileOptions?: FileOptions,
  ): Promise<RunResult> {
    const { checkers, leftOut } = await this.checkersFor([...(fileOptions?.checkers ?? this.cfg.pathCheckers), ...extraCheckers], fileOptions);
    const fo: FileOptions = {
      ...(fileOptions ?? NO_FILE_OPTIONS),
      analyzerConfig: { ...(fileOptions?.analyzerConfig ?? {}), ...extraConfig },
    };
    return { ...(await this.run(file, [`-analyzer-checker=${checkers.join(',')}`], { analyzeFunction, fileOptions: fo })), ...leftOut };
  }

  /** Dedupe and drop checkers that must never run (debug.View*, debug.CheckerDocumentation). */
  private runnable(checkers: string[]): string[] {
    const list = [...new Set(checkers)].filter(isRunnableChecker);
    return list.length ? list : ['core'];
  }

  private known?: { key: string; names: Promise<Set<string> | undefined> };

  /**
   * Every checker this clang has, from its three lists (the developer list has the hidden
   * modeling checkers too). Undefined when it printed none: clang can't run. Read again when
   * the binary changes, as when an upgrade replaces the clang a path names.
   */
  knownCheckers(): Promise<Set<string> | undefined> {
    let key = this.cfg.clangPath;
    try {
      const real = fs.realpathSync(this.cfg.clangPath);
      key += `\0${real}\0${fs.statSync(real).mtimeMs}`;
    } catch {
      // a name looked up on PATH, or no such file: the path is all there is
    }
    if (this.known?.key !== key) {
      const names = this.checkerHelp().then((h) => {
        const all = [h.stable, h.alpha, h.developer].flatMap((t) => parseCheckerHelp(t).map((c) => c.name));
        return all.length ? new Set(all) : undefined;
      });
      this.known = { key, names };
    }
    return this.known.names;
  }

  /**
   * The checkers a run takes from a list: runnable ones this clang has. A checker another
   * clang had (the list is older than this clang) would stop the run, so it is left out, and
   * `leftOut` names it for the caller to tell.
   */
  private async checkersFor(list: string[], fo?: FileOptions): Promise<{ checkers: string[]; leftOut: { leftOut?: string[] } }> {
    // clang prints its lists in milliseconds. One that takes longer (a busy machine, a clang
    // that hangs) does not hold the run up: it goes with the whole list, and a later one checks.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, KNOWN_CHECKERS_WAIT_MS, undefined);
      timer.unref?.();
    });
    const known = await Promise.race([this.knownCheckers(), late]);
    clearTimeout(timer);
    const { run, leftOut } = splitCheckers([...new Set(list)], known, fo);
    return { checkers: this.runnable(run), leftOut: leftOut.length ? { leftOut } : {} };
  }
}
