// Runs clang's static analyzer with debug checkers and returns raw output.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isRunnableChecker } from './debugCheckers';
import { analyzerConfigFlags } from './options';

export interface RunnerConfig {
  clangPath: string;
  extraArgs: string[];
  /** Checkers enabled for path-sensitive runs (exploded graph / ExprInspection). */
  pathCheckers: string[];
  compileCommands?: string; // explicit path to compile_commands.json
  workspaceRoots: string[];
  timeoutMs: number;
}

/** Per-file analyzer options (see options.ts). */
export interface FileOptions {
  analyzerConfig: Record<string, string>;
  cc1Args: string[];
  extraArgs: string[];
  checkers?: string[];
}

export interface RunResult {
  args: string[];
  cwd: string;
  stdout: string;
  stderr: string;
  code: number | null;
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

/**
 * Keep only the flags from a compile command that matter for parsing the file
 * (defines, include paths, language/std, target, sysroot ...), dropping the
 * compiler, the input file, outputs and dependency-file generation.
 */
export function filterCompileFlags(args: string[], file: string, directory: string): string[] {
  const out: string[] = [];
  const target = path.resolve(directory, file);
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '-c' || a === '-S' || a === '-E' || a === '--') {
      continue;
    }
    if (a === '-o' || a === '-MF' || a === '-MT' || a === '-MQ') {
      i++;
      continue;
    }
    if (/^-o./.test(a) || /^-M[MDGP]?D?$/.test(a) || /^-M[FTQ].+/.test(a)) {
      continue;
    }
    if (!a.startsWith('-') && path.resolve(directory, a) === target) {
      continue;
    }
    out.push(a);
  }
  return out;
}

export function compileEntryArgs(e: CompileEntry): string[] {
  const argv = e.arguments ?? splitCommand(e.command ?? '');
  return filterCompileFlags(argv, e.file, e.directory);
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
export function compileFlagsFor(cfg: RunnerConfig, file: string): { flags: string[]; cwd: string; fromCompileDb: boolean } {
  const ccPath = findCompileCommands(cfg);
  if (ccPath) {
    try {
      const target = path.resolve(file);
      for (const e of readCompileCommands(ccPath)) {
        if (path.resolve(e.directory, e.file) === target) {
          return { flags: compileEntryArgs(e), cwd: e.directory, fromCompileDb: true };
        }
      }
    } catch {
      // fall through to defaults
    }
  }
  return { flags: [], cwd: path.dirname(file), fromCompileDb: false };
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

  /** Run `clang --analyze` on a file with extra -cc1 analyzer flags. */
  run(
    file: string,
    cc1Flags: string[],
    opts: { analyzeFunction?: string; fileOptions?: FileOptions; onlyTheseCheckers?: boolean } = {},
  ): Promise<RunResult> {
    const { flags, cwd } = compileFlagsFor(this.cfg, file);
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
      this.tempFile(`out-${Math.random().toString(36).slice(2)}.plist`),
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
    return new Promise((resolve) => {
      execFile(
        this.cfg.clangPath,
        args,
        { cwd, maxBuffer: 256 * 1024 * 1024, timeout: this.cfg.timeoutMs },
        (err, stdout, stderr) => {
          const errCode = (err as { code?: unknown } | null)?.code;
          const code = !err ? 0 : typeof errCode === 'number' ? errCode : 1;
          if (errCode === 'ENOENT') {
            stderr = `Could not start clang at "${this.cfg.clangPath}". Set csaInspector.clangPath.\n` + stderr;
          }
          resolve({ args: [this.cfg.clangPath, ...args], cwd, stdout, stderr, code });
        },
      );
    });
  }

  /**
   * Run a single debug checker dump, and nothing else: with the default checkers
   * the run would also explore paths (importing CTU functions) and print their
   * warnings into the dump.
   */
  runDebugChecker(file: string, checker: string, analyzeFunction?: string, fileOptions?: FileOptions): Promise<RunResult> {
    return this.run(file, [`-analyzer-checker=${checker}`], { analyzeFunction, fileOptions, onlyTheseCheckers: true });
  }

  /** List the functions the analyzer would analyze in this TU. */
  listFunctions(file: string, fileOptions?: FileOptions): Promise<RunResult> {
    return this.run(file, ['-analyzer-display-progress'], { fileOptions });
  }

  /** Path-sensitive run that dumps the exploded graph to a dot file. */
  async runExplodedGraph(
    file: string,
    analyzeFunction: string | undefined,
    trim: boolean,
    fileOptions?: FileOptions,
    extraCheckers: string[] = [],
  ): Promise<RunResult & { dotPath: string }> {
    const dotPath = this.tempFile(`egraph-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.dot`);
    const checkers = this.runnable([...(fileOptions?.checkers ?? this.cfg.pathCheckers), ...extraCheckers]);
    const flags = [`-analyzer-checker=${checkers.join(',')}`, `-analyzer-dump-egraph=${dotPath}`];
    if (trim) {
      flags.push('-trim-egraph');
    }
    const r = await this.run(file, flags, { analyzeFunction, fileOptions });
    return { ...r, dotPath };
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
      execFile(this.cfg.clangPath, ['-cc1', flag], { maxBuffer: 16 * 1024 * 1024 }, (_e, so, se) => resolve(so + se));
    });
  }

  /**
   * Run extra checkers on top of the path-sensitive checkers, so the engine
   * explores exactly as in the exploded-graph run (checkers can split states).
   */
  runWithPathCheckers(
    file: string,
    extraCheckers: string[],
    extraConfig: Record<string, string>,
    analyzeFunction: string | undefined,
    fileOptions?: FileOptions,
  ): Promise<RunResult> {
    const checkers = this.runnable([...(fileOptions?.checkers ?? this.cfg.pathCheckers), ...extraCheckers]);
    const fo: FileOptions = {
      ...(fileOptions ?? NO_FILE_OPTIONS),
      analyzerConfig: { ...(fileOptions?.analyzerConfig ?? {}), ...extraConfig },
    };
    return this.run(file, [`-analyzer-checker=${checkers.join(',')}`], { analyzeFunction, fileOptions: fo });
  }

  /** Dedupe and drop checkers that must never run (debug.View*, debug.CheckerDocumentation). */
  private runnable(checkers: string[]): string[] {
    const list = [...new Set(checkers)].filter(isRunnableChecker);
    return list.length ? list : ['core'];
  }
}
