// Why a clang run gave no result, in one sentence. A run ends early in one of a few ways:
// clang printed an error (the file does not compile here, a bad option), it crashed (it
// prints a stack dump), the time limit of the run stopped it, or the system killed it (out
// of memory, or a crash that leaves no report, such as a stack overflow). The last two
// print nothing, so the reason has to come from how the process ended.
//
// With -analyzer-display-progress clang names every function it analyzes, with its file:
// `ANALYZE (Syntax): ./libavutil/error.h av_make_error_string : 0.1 ms` is no error.

import { compileErrors, parseClangDiagnostics, progressLines, unlocatedErrors } from './parsers';

/** What is left of a run: its output and how the process ended (RunResult). */
export interface RunEnd {
  stderr: string;
  code: number | null;
  /** The signal that ended clang. */
  signal?: string;
  /** The time limit of the run stopped clang, and the setting that sets that limit. */
  timedOut?: { ms: number; setting: string };
  /** The command line: says whether CTU or Z3 was on. */
  args?: string[];
}

export type RunFailureKind = 'compile' | 'crash' | 'timeout' | 'killed' | 'error' | 'exit';

export interface RunFailure {
  /**
   * compile: an error at a location (the file does not compile here). crash: clang printed a
   * crash report. timeout: the run's time limit stopped it. killed: a signal ended it, with
   * no report. error: an error without a location (a bad option, a missing file). exit: a
   * non-zero exit code, and nothing else to go by.
   */
  kind: RunFailureKind;
  message: string;
  /** The function clang was analyzing when it stopped. */
  fn?: string;
}

/**
 * The function clang was on when its output ends: the last progress line without its time
 * (clang prints the time when it is done with a function). Undefined when clang finished
 * every function it started, or prints no times at all (then no line tells).
 */
export function functionInProgress(stderr: string): string | undefined {
  let open: string | undefined;
  let timed = false;
  for (const line of progressLines(stderr)) {
    const m = /^ANALYZE(?: \([^)]*\))?: (.+)$/.exec(line.trimEnd());
    if (!m) {
      continue;
    }
    if (/ : [\d.]+ ms$/.test(m[1])) {
      timed = true;
      open = undefined;
    } else {
      open = m[1];
    }
  }
  // "file function": clang prints the file as the command names it.
  const fn = timed && open ? /^\S+ (.+)$/.exec(open)?.[1] : undefined;
  return fn?.trim() || undefined;
}

/** What clang's crash report says: the function it was analyzing (and the one it was in), and the statement. */
export function crashReport(stderr: string): { entry?: string; inner?: string; at?: string; ctu: boolean; fatal?: string } | undefined {
  const fatal = /^LLVM ERROR: (.+)$/m.exec(stderr)?.[1]?.trim();
  if (!fatal && !/^Stack dump:$|^PLEASE submit a bug report|clang frontend command failed (?:due to signal|with exit code)/m.test(stderr)) {
    return undefined;
  }
  // 2.	While analyzing stack:
  // 	#0 Calling g at line 6
  // 	#1 Calling f
  // 3.	crash.c:2:16: Error evaluating statement
  const frames: string[] = [];
  const stack = /While analyzing stack:[ \t]*\r?\n((?:[ \t]+#\d+ Calling .+\r?\n?)+)/.exec(stderr);
  for (const m of (stack?.[1] ?? '').matchAll(/#\d+ Calling (.+?)(?: at line \d+)?\s*$/gm)) {
    frames.push(m[1].trim());
  }
  // The file as the command names it: an absolute path, as the panel and the project runs give it.
  const at = /^\d+\.\s+(?:.*[\\/])?([^\\/\s]+:\d+:\d+): Error evaluating statement/m.exec(stderr)?.[1];
  return {
    entry: frames[frames.length - 1],
    inner: frames.length > 1 ? frames[0] : undefined,
    at,
    ctu: /ASTImporter|ASTNodeImporter|CrossTranslationUnit/.test(stderr),
    ...(fatal ? { fatal } : {}),
  };
}

const Z3_SOLVER = /^-analyzer-constraints=(?:unsupported-)?z3$/;

/** What makes this run slow, from its command line: Z3 as the solver, CTU. */
function slowBecause(args: string[] | undefined): string[] {
  const why: string[] = [];
  const a = args ?? [];
  if (a.some((x) => Z3_SOLVER.test(x))) {
    why.push('Z3 is the solver of this file (-analyzer-constraints in Options), which is many times slower than the range solver');
  }
  if (a.some((x) => /experimental-enable-naive-ctu-analysis=true/.test(x))) {
    why.push('CTU is on, so clang also explores the functions it imports from other files');
  }
  return why;
}

const SIGNAL_HINT: Record<string, string> = {
  SIGKILL: 'the system may have run out of memory',
  SIGSEGV: 'it crashed without a crash report, as a stack overflow does',
  SIGBUS: 'it crashed without a crash report, as a stack overflow does',
  SIGILL: 'it crashed without a crash report',
  SIGABRT: 'it crashed without a crash report',
  SIGTRAP: 'it crashed without a crash report',
};

/**
 * Why the run gave no result, or undefined when it ended well. An error at a location
 * counts even when clang exits with 0 (it does not analyze a file with errors); the
 * rest only when clang did not exit with 0.
 */
export function runFailure(run: RunEnd): RunFailure | undefined {
  const located = compileErrors(parseClangDiagnostics(run.stderr))[0];
  if (located) {
    return { kind: 'compile', message: located.message };
  }
  // The runner's own words: clang is not there.
  const missing = /^Could not start clang at .+$/m.exec(run.stderr)?.[0];
  if (missing) {
    return { kind: 'error', message: missing.replace(/\.$/, '') };
  }
  if (run.code === 0 && !run.signal && !run.timedOut) {
    return undefined;
  }
  const fn = functionInProgress(run.stderr);
  const on = fn ? ` while analyzing ${fn}` : '';
  if (run.timedOut) {
    const s = Math.round(run.timedOut.ms / 1000);
    const why = slowBecause(run.args);
    return {
      kind: 'timeout',
      message: `clang did not finish within ${s} s (${run.timedOut.setting})${fn ? `: it was still analyzing ${fn}` : ''}${why.length ? `. ${why.join('; ')}` : ''}`,
      ...(fn ? { fn } : {}),
    };
  }
  const crash = crashReport(run.stderr);
  if (crash) {
    const entry = crash.entry ?? fn;
    const where = [crash.inner && crash.inner !== entry ? `in ${crash.inner}` : '', crash.at ? `at ${crash.at}` : ''].filter(Boolean).join(', ');
    const what = crash.fatal ? `clang stopped with "${crash.fatal}"` : 'clang crashed';
    return {
      kind: 'crash',
      message: `${what}${entry ? ` while analyzing ${entry}` : ''}${where ? ` (${where})` : ''}${crash.ctu ? ', importing a definition from another file (CTU)' : ''}`,
      ...(entry ? { fn: entry } : {}),
    };
  }
  if (run.signal) {
    const hint = SIGNAL_HINT[run.signal];
    return { kind: 'killed', message: `clang was killed by ${run.signal}${on}${hint ? `: ${hint}` : ''}`, ...(fn ? { fn } : {}) };
  }
  const unlocated = unlocatedErrors(run.stderr)[0];
  if (unlocated) {
    return { kind: 'error', message: unlocated.message };
  }
  return { kind: 'exit', message: `clang exited with code ${run.code}${on}`, ...(fn ? { fn } : {}) };
}

/** A run that ended without its result: stopped, crashed or killed. Its errors (compile, unlocated) are told elsewhere. */
export function stoppedEarly(f: RunFailure | undefined): f is RunFailure {
  return !!f && (f.kind === 'timeout' || f.kind === 'crash' || f.kind === 'killed' || f.kind === 'exit');
}
