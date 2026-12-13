// Why a clang run gave no result, in one sentence. A run ends early in one of a few ways:
// clang printed an error (the file does not compile here, a bad option), it crashed (it
// prints a stack dump), the time limit of the run stopped it, or the system killed it (out
// of memory, or a crash that leaves no report, such as a stack overflow). The last two
// print nothing, so the reason has to come from how the process ended.
//
// With -analyzer-display-progress clang names every function it analyzes, with its file:
// `ANALYZE (Syntax): ./libavutil/error.h av_make_error_string : 0.1 ms` is no error.

import { isStaleAstMessage } from './ctu';
import { flagOption } from './options';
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
  /** max-nodes was 0: no limit on the exploded graph of a function, so more time may not be enough (timeout, or a kill). */
  noNodeLimit?: true;
}

/**
 * Where clang's progress lines leave it: the function it was on when its output ends (the
 * last line without its time: clang prints the time when it is done with a function), and
 * the time of the functions it finished. `open` is undefined when clang finished every
 * function it started, or prints no times at all (then no line tells).
 */
export function progressAtEnd(stderr: string): { open?: string; doneMs: number } {
  let open: string | undefined;
  let timed = false;
  let doneMs = 0;
  for (const line of progressLines(stderr)) {
    const m = /^ANALYZE(?: \([^)]*\))?: (.+)$/.exec(line.trimEnd());
    if (!m) {
      continue;
    }
    const t = / : ([\d.]+) ms$/.exec(m[1]);
    if (t) {
      timed = true;
      open = undefined;
      doneMs += Number(t[1]);
    } else {
      open = m[1];
    }
  }
  // "file function": clang prints the file as the command names it.
  const fn = timed && open ? /^\S+ (.+)$/.exec(open)?.[1]?.trim() : undefined;
  return { ...(fn ? { open: fn } : {}), doneMs };
}

/** The function clang was on when its output ends (progressAtEnd). */
export function functionInProgress(stderr: string): string | undefined {
  return progressAtEnd(stderr).open;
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

/**
 * The value of an analyzer option on a command line, as its last use sets it: an
 * -analyzer-config option ("max-nodes"), or a cc1 flag ("-analyzer-max-loop 20",
 * "-analyzer-constraints=z3"). Through the driver, each cc1 argument follows an -Xclang.
 */
export function analyzerValue(args: string[] | undefined, name: string): string | undefined {
  const a = (args ?? []).filter((x) => x !== '-Xclang' && x !== '-Xanalyzer');
  let value: string | undefined;
  for (let i = 0; i < a.length; i++) {
    if (name.startsWith('-')) {
      if (a[i] === name && i + 1 < a.length) {
        value = a[++i];
      } else if (a[i].startsWith(name + '=')) {
        value = a[i].slice(name.length + 1);
      }
    } else if (a[i] === '-analyzer-config' && i + 1 < a.length) {
      // "max-nodes=0", or a list: "mode=deep,max-nodes=0".
      for (const kv of a[++i].split(',')) {
        if (kv.startsWith(name + '=')) {
          value = kv.slice(name.length + 1);
        }
      }
    }
  }
  return value;
}

/**
 * What makes this run slow, from its command line: a node limit taken away or raised, a
 * higher loop limit, Z3 as the solver, CTU. `noNodeLimit`: max-nodes is 0, which clang
 * takes as no limit at all.
 */
function slowBecause(args: string[] | undefined): { why: string[]; noNodeLimit: boolean } {
  const why: string[] = [];
  const maxNodes = analyzerValue(args, 'max-nodes')?.trim();
  // clang's default: "75000 in shallow mode, 225000 in deep mode" (deep is the default mode).
  const nodesDefault = analyzerValue(args, 'mode') === 'shallow' ? 75000 : 225000;
  const noNodeLimit = maxNodes !== undefined && /^0+$/.test(maxNodes);
  if (noNodeLimit) {
    why.push(`max-nodes is 0, so there is no limit on the paths clang explores in a function (the default is ${nodesDefault})`);
  } else if (maxNodes !== undefined && Number(maxNodes) > nodesDefault) {
    why.push(`max-nodes is ${maxNodes} (default ${nodesDefault})`);
  }
  const loopDefault = Number(flagOption('-analyzer-max-loop')?.defaultValue ?? 4);
  const maxLoop = analyzerValue(args, '-analyzer-max-loop')?.trim();
  if (maxLoop !== undefined && Number(maxLoop) > loopDefault) {
    why.push(`-analyzer-max-loop is ${maxLoop} (default ${loopDefault})`);
  }
  if (/^(?:unsupported-)?z3$/.test(analyzerValue(args, '-analyzer-constraints') ?? '')) {
    why.push('Z3 is the solver of this file (-analyzer-constraints in Options), which is many times slower than the range solver');
  }
  if (analyzerValue(args, 'experimental-enable-naive-ctu-analysis') === 'true') {
    why.push('CTU is on, so clang also explores the functions it imports from other files');
  }
  return { why, noNodeLimit };
}

/**
 * The settings of a run that can keep it going long, short, for a progress line:
 * "max-nodes 0" (no node budget), a node budget or loop limit above clang's
 * default, Z3. CTU is left out: it is usually on for the whole project, so it
 * does not tell one file from another.
 */
export function slowSettings(args: string[] | undefined): { tags: string[]; noNodeLimit: boolean } {
  const tags: string[] = [];
  const maxNodes = analyzerValue(args, 'max-nodes')?.trim();
  const nodesDefault = analyzerValue(args, 'mode') === 'shallow' ? 75000 : 225000;
  const noNodeLimit = maxNodes !== undefined && /^0+$/.test(maxNodes);
  if (noNodeLimit || (maxNodes !== undefined && Number(maxNodes) > nodesDefault)) {
    tags.push(`max-nodes ${Number(maxNodes)}`);
  }
  const loopDefault = Number(flagOption('-analyzer-max-loop')?.defaultValue ?? 4);
  const maxLoop = analyzerValue(args, '-analyzer-max-loop')?.trim();
  if (maxLoop !== undefined && Number(maxLoop) > loopDefault) {
    tags.push(`-analyzer-max-loop ${maxLoop}`);
  }
  if (/^(?:unsupported-)?z3$/.test(analyzerValue(args, '-analyzer-constraints') ?? '')) {
    tags.push('Z3');
  }
  return { tags, noNodeLimit };
}

/** What an AST of the CTU index clang can't load means, for a run that names no more. */
export const STALE_CTU = "clang can't load the ASTs of the CTU index: another clang version wrote them, or they are damaged. Rebuild the CTU index with this clang";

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
  const { open: fn, doneMs } = progressAtEnd(run.stderr);
  const on = fn ? ` while analyzing ${fn}` : '';
  const slow = slowBecause(run.args);
  const because = slow.why.length ? `. ${slow.why.join('; ')}` : '';
  const unbounded = slow.noNodeLimit ? { noNodeLimit: true as const } : {};
  if (run.timedOut) {
    const s = Math.round(run.timedOut.ms / 1000);
    // The rest of the time went to the function it was on (and to parsing the file, which is short).
    const onFn = Math.round((run.timedOut.ms - doneMs) / 1000);
    const still = fn ? `: it was still analyzing ${fn}${onFn >= 1 && onFn <= s ? `, which had taken about ${onFn} s of it` : ''}` : '';
    return {
      kind: 'timeout',
      message: `clang did not finish within ${s} s (${run.timedOut.setting})${still}${because}`,
      ...(fn ? { fn } : {}),
      ...unbounded,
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
    // Out of memory: what makes a run slow also makes its graph big.
    const memory = run.signal === 'SIGKILL';
    return {
      kind: 'killed',
      message: `clang was killed by ${run.signal}${on}${hint ? `: ${hint}` : ''}${memory ? because : ''}`,
      ...(fn ? { fn } : {}),
      ...(memory ? unbounded : {}),
    };
  }
  const errors = unlocatedErrors(run.stderr);
  const stale = errors.find((e) => isStaleAstMessage(e.message));
  if (stale) {
    return { kind: 'error', message: `${STALE_CTU} (clang: ${stale.message})` };
  }
  const unlocated = errors[0];
  if (unlocated) {
    return { kind: 'error', message: unlocated.message };
  }
  return { kind: 'exit', message: `clang exited with code ${run.code}${on}`, ...(fn ? { fn } : {}) };
}

/** A run that ended without its result: stopped, crashed or killed. Its errors (compile, unlocated) are told elsewhere. */
export function stoppedEarly(f: RunFailure | undefined): f is RunFailure {
  return !!f && (f.kind === 'timeout' || f.kind === 'crash' || f.kind === 'killed' || f.kind === 'exit');
}
