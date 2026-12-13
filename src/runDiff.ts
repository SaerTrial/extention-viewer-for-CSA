// What changed between two runs of the same function: the settings clang got, and
// what came out (exploded graph, reports, budget). Shown after a re-run, so a new
// option either visibly changes something or the panel says why it could not.
import * as path from 'path';
import type { BugReport, CfgBlock, EGraph, FunctionStats } from './parsers';

export interface RunSummary {
  /** analyzer-config values plus the other inputs that decide a run (checkers, flags, trim, clang). */
  settings: Record<string, string>;
  /** Exploded graph size; undefined when clang wrote no graph. */
  nodes?: number;
  sinks?: number;
  /** Calls the engine stepped into (CallEnter points), CTU imports included. */
  calls?: number;
  reports: { key: string; label: string }[];
  /** Limits debug.Stats says the analysis hit. */
  limits?: string[];
  unreachableBlocks?: number;
  hasLoops?: boolean;
  errors: string[];
  /** The run ended before its end (time limit, crash, kill): why. Its result is not the function's. */
  stopped?: string;
}

export interface OptionChange {
  name: string;
  before?: string;
  after?: string;
}

export interface RunChanges {
  functionName: string;
  options: OptionChange[];
  /** One line per difference in the result; empty when the result is the same. */
  results: string[];
  /** The new result in short, for "same result" messages. */
  summary: string;
  /** Why the changed options left the result alone, when that can be told. */
  hint?: string;
  /** What the re-run uses now when it was not started for an option: another compile database. */
  using?: string;
  /** The re-run ended before its end (runFailure's message): there is no result to compare. */
  stopped?: string;
}

const LOOP_OPTIONS = new Set(['unroll-loops', 'widen-loops', 'cfg-loopexit', '-analyzer-max-loop']);
const CTU_OPTIONS = new Set(['experimental-enable-naive-ctu-analysis', 'ctu-dir', 'ctu-index-name', 'ctu-invocation-list']);

/** True when the CFG has a cycle (any loop: for, while, do, goto). */
export function cfgHasLoop(blocks: CfgBlock[]): boolean {
  const succs = new Map(blocks.map((b) => [b.id, b.succs.filter((s): s is number => s !== null)]));
  const state = new Map<number, 'open' | 'done'>();
  for (const start of succs.keys()) {
    if (state.has(start)) {
      continue;
    }
    state.set(start, 'open');
    const stack: [number, number][] = [[start, 0]];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = (succs.get(top[0]) ?? [])[top[1]++];
      if (next === undefined) {
        state.set(top[0], 'done');
        stack.pop();
      } else if (state.get(next) === 'open') {
        return true;
      } else if (!state.has(next)) {
        state.set(next, 'open');
        stack.push([next, 0]);
      }
    }
  }
  return false;
}

export function summarizeRun(input: {
  settings: Record<string, string>;
  egraph?: EGraph;
  reports: BugReport[];
  stats?: FunctionStats;
  cfgBlocks?: CfgBlock[];
  errors: string[];
  stopped?: string;
}): RunSummary {
  const { egraph: g, stats: st } = input;
  return {
    settings: input.settings,
    nodes: g?.nodes.length,
    sinks: g ? g.nodes.filter((n) => n.isSink).length : undefined,
    calls: g ? g.nodes.reduce((k, n) => k + n.points.filter((p) => p.kind === 'CallEnter').length, 0) : undefined,
    reports: input.reports.map((r) => {
      const where = `${path.basename(r.file)}:${r.line}`;
      return { key: `${r.checker ?? ''}|${where}|${r.message}`, label: `${r.message} (${where})` };
    }),
    limits: st
      ? [
          ...(st.emptyWorkList ? [] : ['node budget ran out (max-nodes)']),
          ...(st.exhausted ? ['block visit limit hit (-analyzer-max-loop)'] : []),
        ]
      : undefined,
    unreachableBlocks: st?.unreachableBlocks,
    hasLoops: input.cfgBlocks ? cfgHasLoop(input.cfgBlocks) : undefined,
    errors: input.errors,
    ...(input.stopped ? { stopped: input.stopped } : {}),
  };
}

function plural(n: number, one: string, many = one + 's'): string {
  return `${n} ${n === 1 ? one : many}`;
}

function listOf(items: string[], max = 3): string {
  return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`;
}

export function diffRuns(before: RunSummary, after: RunSummary, functionName: string): RunChanges {
  const options: OptionChange[] = [];
  for (const name of new Set([...Object.keys(before.settings), ...Object.keys(after.settings)])) {
    if (before.settings[name] !== after.settings[name]) {
      options.push({ name, before: before.settings[name], after: after.settings[name] });
    }
  }

  // A run that stopped early has no result of its own (clang writes its reports at the end):
  // "same result: 0 reports" against it would say the options changed nothing.
  if (after.stopped) {
    return { functionName, options, results: [], summary: '', stopped: after.stopped };
  }
  const results: string[] = before.stopped ? ['the run finishes now; the last one stopped before the end'] : [];
  const count = (label: string, a?: number, b?: number) => {
    if (a !== undefined && b !== undefined && a !== b) {
      results.push(`${label}: ${a} → ${b}`);
    }
  };
  count('exploded graph nodes', before.nodes, after.nodes);
  if (before.nodes !== undefined && after.nodes === undefined) {
    results.push('no exploded graph this time');
  }
  count('sink nodes', before.sinks, after.sinks);
  count('calls stepped into', before.calls, after.calls);
  const keys = (s: RunSummary) => new Set(s.reports.map((r) => r.key));
  const added = after.reports.filter((r) => !keys(before).has(r.key)).map((r) => r.label);
  const gone = before.reports.filter((r) => !keys(after).has(r.key)).map((r) => r.label);
  if (added.length) {
    results.push(`new ${added.length === 1 ? 'report' : 'reports'}: ${listOf(added)}`);
  }
  if (gone.length) {
    results.push(`${gone.length === 1 ? 'report' : 'reports'} gone: ${listOf(gone)}`);
  }
  const was = new Set(before.limits ?? []);
  const now = new Set(after.limits ?? []);
  if (before.limits && after.limits) {
    for (const l of now) {
      if (!was.has(l)) {
        results.push(`now: ${l}`);
      }
    }
    for (const l of was) {
      if (!now.has(l)) {
        results.push(`no longer: ${l}`);
      }
    }
  }
  count('blocks not reached', before.unreachableBlocks, after.unreachableBlocks);
  const newErrors = after.errors.filter((e) => !before.errors.includes(e));
  if (newErrors.length) {
    results.push(`clang reported ${plural(newErrors.length, 'error')} (shown above)`);
  } else if (before.errors.length && !after.errors.length) {
    results.push('clang no longer reports errors');
  }

  const summary = [
    after.nodes !== undefined ? plural(after.nodes, 'node') : undefined,
    plural(after.reports.length, 'report'),
    after.limits ? (after.limits.length ? after.limits.join(', ') : 'within budget') : undefined,
  ]
    .filter(Boolean)
    .join(', ');

  let hint: string | undefined;
  if (options.length && !results.length) {
    const names = options.map((o) => o.name);
    if (names.every((n) => n === 'exploded graph' || n === 'only paths to reports')) {
      // Dumping the graph is not an option of the analysis: clang explores the same paths.
      hint = after.nodes !== undefined ? 'The exploded graph is in now; clang explored the same paths as before.' : 'clang explored the same paths, without writing the exploded graph.';
      return { functionName, options, results, summary, hint };
    }
    const loopChange =
      names.some((n) => LOOP_OPTIONS.has(n)) ||
      options.some((o) => o.name === '-cc1 flags' && /max-loop/.test(`${o.before ?? ''} ${o.after ?? ''}`));
    if (after.errors.some((e) => /CrossTU|externalDefMap|'ctu-/.test(e)) && names.some((n) => CTU_OPTIONS.has(n))) {
      hint = "CTU imported nothing: clang couldn't use the CTU index (see the error above).";
    } else if (after.errors.length) {
      hint = 'clang reported the error shown above, so the options had no effect.';
    } else if (loopChange && after.hasLoops === false && after.calls === 0) {
      hint = `${functionName} has no loops and steps into no calls, so loop options can't change it. Try them on a function with a loop.`;
    } else {
      hint = `clang accepted the options, but they didn't change how it explored ${functionName}.`;
    }
  }
  return { functionName, options, results, summary, hint };
}
