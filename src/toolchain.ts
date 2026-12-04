// Checks that the clang CSA Inspector runs can do what the views need. It runs
// where the extension runs: on the SSH host under Remote-SSH, else locally.
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { egraphDumpProblem, parseCheckerHelp } from './parsers';

export interface ToolchainProblem {
  level: 'error' | 'warning';
  text: string;
}

export interface ToolchainReport {
  host: string;
  clangPath: string;
  extdefMappingPath: string;
  clangVersion?: string;
  extdefVersion?: string;
  /** clang starts and analyzes a trivial file. Without it nothing works. */
  canAnalyze: boolean;
  /** -analyzer-dump-egraph writes a file (exploded graph, checker timelines). */
  egraph: boolean;
  /** Builtin (stddef.h) and C library (stdlib.h) headers are found with no extra flags. */
  headers: boolean;
  debugCheckers: number;
  /** clang-extdef-mapping runs (CTU index). */
  ctu: boolean;
  /** clang was built with Z3 (LLVM_ENABLE_Z3_SOLVER): crosscheck-with-z3 and Z3 as the solver work. */
  z3: boolean;
  /** What -analyzer-constraints takes for Z3 as the solver: "z3" up to clang 22, "unsupported-z3" from clang 23. Unset without Z3. */
  z3Solver?: Z3SolverName;
  problems: ToolchainProblem[];
  /** How this clang was chosen: "csaInspector.clangPath", "$CSA_CLANG", or where it was found ("PATH"). */
  from?: string;
  /** True when nobody named it: the extension found it (findClang.ts). */
  found?: boolean;
  /** Other clangs found on the machine, and what kept each from being picked. */
  passedOver?: { clang: string; why: string }[];
  /** For the panel's clang field: every clang found on the machine, and where. */
  candidates?: { path: string; from: string }[];
  /** For the panel: which settings hold csaInspector.clangPath ("the Remote settings"), when it is set. */
  setting?: string;
}

/** The values of -analyzer-constraints that make Z3 the solver, oldest name first. */
export const Z3_SOLVER_NAMES = ['z3', 'unsupported-z3'] as const;
export type Z3SolverName = (typeof Z3_SOLVER_NAMES)[number];

interface Run {
  /** Exit code, or the spawn error code (ENOENT, EACCES, ...). */
  code: number | string;
  out: string;
}

function run(cmd: string, args: string[], cwd: string, timeoutMs = 60_000): Promise<Run> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
      resolve({ code: e ? (e.code ?? 1) : 0, out: String(stdout) + String(stderr) });
    });
  });
}

/** LLVM major version from `--version` output ("clang version 19.1.7", "LLVM version 19.1.7"). */
export function llvmMajor(versionText: string | undefined): number | undefined {
  if (!versionText || /Apple/.test(versionText)) {
    return undefined; // Apple clang numbers its releases differently from LLVM.
  }
  const m = /(?:clang|LLVM) version (\d+)\./.exec(versionText);
  return m ? Number(m[1]) : undefined;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim()) ?? '';
}

function startProblem(what: string, cmd: string, r: Run, setting: string): string {
  if (r.code === 'ENOENT') {
    return `${what} not found ("${cmd}"). Set ${setting} to its full path.`;
  }
  if (r.code === 'EACCES') {
    return `${what} is not executable ("${cmd}").`;
  }
  const lib = /error while loading shared libraries: (\S+?):/.exec(r.out);
  if (lib) {
    return (
      `${what} can't start: shared library ${lib[1]} is missing ("${cmd}"). ` +
      'Install it, or start VS Code (the VS Code Server under Remote-SSH) with LD_LIBRARY_PATH pointing at it.'
    );
  }
  return `${what} failed to run ("${cmd}"): ${firstLine(r.out) || 'exit ' + r.code}`;
}

export async function checkToolchain(clangPath: string, extdefMappingPath: string): Promise<ToolchainReport> {
  const report: ToolchainReport = {
    host: os.hostname(),
    clangPath,
    extdefMappingPath,
    canAnalyze: false,
    egraph: false,
    headers: false,
    debugCheckers: 0,
    ctu: false,
    z3: false,
    problems: [],
  };
  const problem = (level: ToolchainProblem['level'], text: string) => report.problems.push({ level, text });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-toolchain-'));
  try {
    const version = await run(clangPath, ['--version'], dir);
    if (version.code !== 0) {
      problem('error', startProblem('clang', clangPath, version, 'csaInspector.clangPath'));
      return report;
    }
    report.clangVersion = firstLine(version.out);
    const major = llvmMajor(report.clangVersion);

    fs.writeFileSync(path.join(dir, 'probe.c'), 'int probe(int x) { return x + 1; }\n');
    fs.writeFileSync(path.join(dir, 'headers.c'), '#include <stddef.h>\n#include <stdlib.h>\nsize_t n(void) { return 0; }\n');
    const dot = path.join(dir, 'probe.dot');
    const [analyze, headers, help, extdef, ...z3] = await Promise.all([
      run(clangPath, ['--analyze', '-Xclang', '-analyzer-checker=core', '-Xclang', `-analyzer-dump-egraph=${dot}`, '-o', path.join(dir, 'probe.plist'), 'probe.c'], dir),
      run(clangPath, ['-fsyntax-only', 'headers.c'], dir),
      run(clangPath, ['-cc1', '-analyzer-checker-help-developer'], dir),
      run(extdefMappingPath, ['--version'], dir),
      // A clang without Z3 refuses the Z3 solver up front (and aborts in the crosscheck only once a report gets there).
      // One with Z3 takes one of the two names: the other is an invalid value to it.
      ...Z3_SOLVER_NAMES.map((name, i) =>
        run(clangPath, ['--analyze', '-Xclang', '-analyzer-checker=core', '-Xclang', `-analyzer-constraints=${name}`, '-o', path.join(dir, `probe-z3-${i}.plist`), 'probe.c'], dir),
      ),
    ]);

    report.canAnalyze = analyze.code === 0;
    report.z3Solver = report.canAnalyze ? Z3_SOLVER_NAMES.find((_, i) => z3[i].code === 0) : undefined;
    report.z3 = report.z3Solver !== undefined;
    if (!report.canAnalyze) {
      problem('error', `clang can't analyze a one-line C file: ${firstLine(analyze.out) || 'exit ' + analyze.code}`);
    } else {
      report.egraph = fs.existsSync(dot) && fs.statSync(dot).size > 0;
      if (!report.egraph) {
        problem('warning', egraphDumpProblem(analyze.out) ?? 'clang wrote no exploded graph (-analyzer-dump-egraph), so the Exploded graph and checker timelines stay empty.');
      }
    }

    report.headers = headers.code === 0;
    if (!report.headers) {
      if (/'stddef\.h' file not found/.test(headers.out)) {
        problem(
          'error',
          "clang can't find its builtin headers (stddef.h), so files that include standard headers don't compile. " +
            `They belong in its resource directory (\`${clangPath} -print-resource-dir\`, then include/); a clang binary copied out of its build or install tree loses them.`,
        );
      } else if (/'stdlib\.h' file not found/.test(headers.out)) {
        problem(
          'warning',
          "With no extra flags clang finds no C library headers (stdlib.h). That's fine if your compile_commands.json passes --sysroot or -isysroot; " +
            'otherwise add one in the Options tab (on macOS: -isysroot followed by the output of xcrun --show-sdk-path).',
        );
      } else {
        problem('warning', `clang failed on a file that includes stddef.h and stdlib.h: ${firstLine(headers.out)}`);
      }
    }

    report.debugCheckers = parseCheckerHelp(help.out).filter((c) => c.name.startsWith('debug.')).length;
    if (report.debugCheckers === 0) {
      problem('warning', 'clang lists no debug.* checkers (-analyzer-checker-help-developer), so the CFG, call graph, liveness and dominator views stay empty.');
    }

    report.ctu = extdef.code === 0;
    if (!report.ctu) {
      problem('warning', `CTU is unavailable: ${startProblem('clang-extdef-mapping', extdefMappingPath, extdef, 'csaInspector.extdefMappingPath')}`);
    } else {
      report.extdefVersion = (/LLVM version \S+/.exec(extdef.out) ?? [firstLine(extdef.out)])[0];
      const extMajor = llvmMajor(report.extdefVersion);
      if (major !== undefined && extMajor !== undefined && major !== extMajor) {
        problem('warning', `clang-extdef-mapping is LLVM ${extMajor} but clang is ${major}. Use the one from the same release, or clang may not load the CTU index.`);
      }
    }

    if (major !== undefined && major < 13) {
      problem('warning', `clang ${major} is older than any version CSA Inspector was tested with (13 and newer); some views may stay empty.`);
    }
    return report;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One line per finding, for the output channel and notifications. */
export function toolchainSummary(r: ToolchainReport): string {
  const how = !r.from ? '' : r.found ? `, found ${r.from === 'PATH' ? 'on PATH' : 'in ' + r.from}` : `, from ${r.from}`;
  const lines = [`clang on ${r.host}: ${r.clangPath}${r.clangVersion ? ` (${r.clangVersion})` : ''}${how}`];
  for (const o of r.passedOver ?? []) {
    lines.push(`  not picked: ${o.clang} (${o.why})`);
  }
  if (r.clangVersion) {
    const yes = (b: boolean) => (b ? 'yes' : 'no');
    lines.push(
      `  analyzes: ${yes(r.canAnalyze)} | exploded graph: ${yes(r.egraph)} | headers: ${yes(r.headers)} | debug checkers: ${r.debugCheckers} | ` +
        `CTU (clang-extdef-mapping): ${r.ctu ? r.extdefVersion ?? 'yes' : 'no'} | Z3: ${r.z3Solver ? `yes (-analyzer-constraints=${r.z3Solver})` : yes(r.z3)}`,
    );
  }
  for (const p of r.problems) {
    lines.push(`  ${p.level}: ${p.text}`);
  }
  return lines.join('\n');
}
