// Compare analysis strategies on a whole TU, or on many TUs of the project.
//
// compare.ts runs one function once per value of an option. Here each value is
// a whole-TU run (every function, no exploded graph, like Analyze This File) of
// one file or of a set of files, and the runs are lined up against the TUs as
// their saved options analyze them (the baseline): reports added and removed,
// functions a budget cut short, CFG blocks reached, time, failures.
//
// The baseline of a file comes from .vscode/csa-inspector-reports.json when it is
// up to date there, so a project that was analyzed once costs one run per file
// and value only. A value that a file already uses is its baseline, not a run.
// A project comparison is planned first (planCompare) so the panel can say how
// many clang runs it takes, and refuse past a limit, before any of them starts.
//
// Nothing here may import 'vscode': the extension passes in how to run a TU.

import * as fs from 'fs';
import * as path from 'path';
import { reportKey } from './compare';
import { eachParallel, type CutBy, type TuResult } from './tuReports';
import type { BugReport } from './parsers';

/** The pseudo-option of a comparison of checker presets: its values are preset ids. */
export const CHECKER_PRESET_OPTION = '@checker-preset';

export interface ScopeReport {
  /** Workspace-relative TU the report came from. */
  tu: string;
  label: string;
  file: string;
  line: number;
  column: number;
  checker?: string;
  function?: string;
}

export interface ScopeRow {
  /** The value; for the baseline, the value the files use (when they all use the same), else "saved". */
  value: string;
  baseline: boolean;
  /** TUs analyzed (or taken from the baseline) for this row, and those clang failed on. */
  files: number;
  failed: number;
  reports: number;
  /** Reports the baseline lacks, and baseline reports this row lacks (at most MAX_LISTED each). */
  added: ScopeReport[];
  removed: ScopeReport[];
  addedCount: number;
  removedCount: number;
  /** Functions analyzed on their own (top level), when debug.Stats ran on every file. */
  functions?: number;
  /** Functions a budget (max-nodes, the block visit limit) cut short. */
  budgetHit?: number;
  /** Cut short here but not in the baseline, and the other way round. */
  newlyCut: string[];
  noLongerCut: string[];
  /** Cut short in both, by another limit: "tu: fn: the block visit limit → the node budget". */
  cutChanged?: string[];
  /** CFG blocks of the analyzed functions, and of those the ones never reached (debug.Stats). */
  totalBlocks?: number;
  unreachableBlocks?: number;
  /** clang time summed over the files (not wall time: runs go in parallel). */
  timeMs: number;
  /** Files whose run was the baseline's (same value), not a run of their own. */
  reused: number;
}

export interface FileDiff {
  /** Workspace-relative TU. */
  tu: string;
  baseline: { reports: number; budgetHit?: number; error?: string };
  /** One per row after the baseline, in the order of `rows`. */
  values: { value: string; reports: number; added: number; removed: number; budgetHit?: number; error?: string; same: boolean }[];
}

export interface ScopeCompareResult {
  scope: 'tu' | 'project';
  option: string;
  /** For a TU: its workspace-relative file. */
  file?: string;
  /** The TUs compared, workspace-relative. */
  files: string[];
  /** Of the project's TUs, how many the comparison was asked to cover (files is that or fewer when stopped). */
  planned: number;
  /** Older comparisons only: the checkers as one line. */
  checkersNote?: string;
  /** The checkers of a TU comparison; undefined for the project (each file's own) and for checker presets. */
  checkers?: string[];
  rows: ScopeRow[];
  /** TUs where some value gives other reports, other budget hits or an error, most differences first. */
  diffs: FileDiff[];
  /** Baselines taken from the saved reports instead of a run. */
  baselineSaved: number;
  /** clang runs this comparison made. */
  runs: number;
  wallMs: number;
  stopped?: boolean;
  finishedAt: number;
}

/** What a limit that cut a function short is called. */
export const CUT_BY: Record<CutBy, string> = { loop: 'block visit limit', nodes: 'node budget', both: 'block visit limit and node budget' };

/** Past this, the reports added or removed of a row are counted, not listed. */
export const MAX_LISTED = 200;

export interface ComparePlan {
  files: number;
  values: number;
  /** Baselines that need a run (not up to date in the saved reports). */
  baselineRuns: number;
  /** Runs of the values (a value that a file already uses is not run). */
  valueRuns: number;
  runs: number;
  /** A guess from the saved runs' times, divided by the jobs; undefined when no file has a saved time. */
  estimateMs?: number;
}

export interface ScopeCompareInput {
  scope: 'tu' | 'project';
  option: string;
  values: string[];
  /** Absolute paths of the TUs. */
  files: string[];
  root: string;
  /** The value of `option` a file runs with now, when that can be told. */
  effective: (file: string) => string | undefined;
  /** The saved run of a file when it is up to date (same checkers, options, source): the baseline without a run. */
  savedBaseline: (file: string) => TuResult | undefined;
  /** A whole-TU run of `file`: with its saved options (value undefined), or with `option` set to `value`. */
  runTu: (file: string, value: string | undefined, signal?: AbortSignal) => Promise<TuResult | undefined>;
  /** A fresh baseline run, to keep in the saved reports. */
  onBaseline?: (file: string, r: TuResult) => void;
  jobs: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, file: string) => void;
  checkers?: string[];
}

const rel = (root: string, f: string) => path.relative(root, f).split(path.sep).join('/') || path.basename(f);

/** The values of a comparison without blanks and repeats. */
export function cleanValues(values: string[]): string[] {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

/** How many runs a comparison takes, before it starts. */
export function planCompare(input: Pick<ScopeCompareInput, 'option' | 'values' | 'files' | 'effective' | 'savedBaseline' | 'jobs'>): ComparePlan {
  const values = cleanValues(input.values);
  let baselineRuns = 0;
  let valueRuns = 0;
  const times: number[] = [];
  let unknownTimeRuns = 0;
  let knownMs = 0;
  for (const f of input.files) {
    const saved = input.savedBaseline(f);
    const eff = input.effective(f);
    const own = values.filter((v) => v !== eff).length;
    const n = own + (saved ? 0 : 1);
    baselineRuns += saved ? 0 : 1;
    valueRuns += own;
    if (saved && saved.timeMs > 0) {
      times.push(saved.timeMs);
      knownMs += saved.timeMs * n;
    } else {
      unknownTimeRuns += n;
    }
  }
  const runs = baselineRuns + valueRuns;
  let estimateMs: number | undefined;
  if (times.length) {
    const sorted = [...times].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    estimateMs = Math.round((knownMs + unknownTimeRuns * median) / Math.max(1, Math.min(input.jobs, runs || 1)));
  }
  return { files: input.files.length, values: values.length, baselineRuns, valueRuns, runs, estimateMs };
}

/** `n` of `files`, spread evenly over the list (sorted), so a sample covers every folder of a large project. */
export function sampleFiles(files: string[], n: number): string[] {
  const sorted = [...files].sort();
  if (n >= sorted.length) {
    return sorted;
  }
  if (n <= 0) {
    return [];
  }
  const step = sorted.length / n;
  return Array.from({ length: n }, (_, i) => sorted[Math.floor(i * step + step / 2)]);
}

/** A report with its key; its file is workspace-relative (clang's is relative to the compile command's directory). */
const keyed = (root: string, tu: string, cwd: string, r: BugReport): ScopeReport & { key: string } => {
  const k = reportKey(r);
  return {
    key: k.key,
    tu,
    label: k.label,
    file: rel(root, path.resolve(root, cwd || '.', r.file)),
    line: r.line,
    column: r.column,
    ...(r.checker ? { checker: r.checker } : {}),
    ...(r.entry ?? r.function ? { function: r.entry ?? r.function } : {}),
  };
};

/** What tells two reports of one TU apart: checker, place (with the column) and message. */
const diffKey = (r: BugReport) => `${reportKey(r).key}:${r.column}`;

/**
 * The reports of `after` that `before` lacks, and the other way round, counted as
 * multisets: clang can report one bug twice at a place (two paths), and a count that
 * goes from 2 to 3 is one report added. So reports(after) = reports(before) + added − removed.
 */
export function reportDiff(before: BugReport[], after: BugReport[]): { added: BugReport[]; removed: BugReport[] } {
  const left = new Map<string, number>();
  for (const x of before) {
    left.set(diffKey(x), (left.get(diffKey(x)) ?? 0) + 1);
  }
  const added: BugReport[] = [];
  for (const x of after) {
    const n = left.get(diffKey(x)) ?? 0;
    if (n > 0) {
      left.set(diffKey(x), n - 1);
    } else {
      added.push(x);
    }
  }
  const removed: BugReport[] = [];
  for (const x of before) {
    const n = left.get(diffKey(x)) ?? 0;
    if (n > 0) {
      left.set(diffKey(x), n - 1);
      removed.push(x);
    }
  }
  return { added, removed };
}

/** Run the comparison: the baseline of every file, then every value on every file, `jobs` runs at a time. */
export async function compareScope(input: ScopeCompareInput): Promise<ScopeCompareResult> {
  const t0 = Date.now();
  const values = cleanValues(input.values);
  const files = [...input.files];
  type Job = { file: string; value: string | undefined };
  const base = new Map<string, TuResult>();
  const out = new Map<string, Map<string, TuResult>>(); // file -> value -> run
  let baselineSaved = 0;
  const jobs: Job[] = [];
  for (const f of files) {
    const saved = input.savedBaseline(f);
    if (saved) {
      base.set(f, saved);
      baselineSaved++;
    } else {
      jobs.push({ file: f, value: undefined });
    }
    const eff = input.effective(f);
    for (const v of values) {
      if (v !== eff) {
        jobs.push({ file: f, value: v });
      }
    }
  }
  let done = 0;
  let runs = 0;
  await eachParallel(
    jobs,
    input.jobs,
    async (j) => {
      const r = await input.runTu(j.file, j.value, input.signal);
      if (!r || input.signal?.aborted) {
        return;
      }
      runs++;
      if (j.value === undefined) {
        base.set(j.file, r);
        input.onBaseline?.(j.file, r);
      } else {
        const m = out.get(j.file) ?? new Map<string, TuResult>();
        m.set(j.value, r);
        out.set(j.file, m);
      }
      input.onProgress?.(++done, jobs.length, j.file);
    },
    input.signal,
  );
  const stopped = !!input.signal?.aborted;

  // Only files with a baseline and every value are lined up: a half-done file would count as a change.
  const complete = files.filter((f) => base.has(f) && values.every((v) => v === input.effective(f) || out.get(f)?.has(v)));
  const runOf = (f: string, v: string | undefined) => (v === undefined || v === input.effective(f) ? base.get(f)! : out.get(f)!.get(v)!);

  const effs = new Set(complete.map((f) => input.effective(f)));
  const baseLabel = effs.size === 1 && [...effs][0] !== undefined ? [...effs][0]! : 'saved';
  const withStats = (rs: TuResult[]) => rs.length > 0 && rs.every((r) => r.functions !== undefined);

  const rowOf = (value: string | undefined): ScopeRow => {
    const rs = complete.map((f) => runOf(f, value));
    const added: ScopeReport[] = [];
    const removed: ScopeReport[] = [];
    let addedCount = 0;
    let removedCount = 0;
    const newlyCut: string[] = [];
    const noLongerCut: string[] = [];
    const cutChanged: string[] = [];
    if (value !== undefined) {
      for (const f of complete) {
        const tu = rel(input.root, f);
        const b = base.get(f)!;
        const r = runOf(f, value);
        if (r === b) {
          continue;
        }
        const d = reportDiff(b.reports, r.reports);
        const show = (run: TuResult, x: BugReport) => strip(keyed(input.root, tu, run.cwd, x));
        addedCount += d.added.length;
        removedCount += d.removed.length;
        added.push(...d.added.slice(0, Math.max(0, MAX_LISTED - added.length)).map((x) => show(r, x)));
        removed.push(...d.removed.slice(0, Math.max(0, MAX_LISTED - removed.length)).map((x) => show(b, x)));
        const bc = new Set(b.budgetHit ?? []);
        const rc = new Set(r.budgetHit ?? []);
        if (b.budgetHit && r.budgetHit) {
          const by = (run: TuResult, fn: string) => (run.cutBy?.[fn] ? ` (${CUT_BY[run.cutBy[fn]]})` : '');
          newlyCut.push(...[...rc].filter((x) => !bc.has(x)).map((x) => `${tu}: ${x}${by(r, x)}`));
          noLongerCut.push(...[...bc].filter((x) => !rc.has(x)).map((x) => `${tu}: ${x}${by(b, x)}`));
          for (const x of [...rc].filter((fn) => bc.has(fn))) {
            const was = b.cutBy?.[x];
            const now = r.cutBy?.[x];
            if (was && now && was !== now) {
              cutChanged.push(`${tu}: ${x}: ${CUT_BY[was]} → ${CUT_BY[now]}`);
            }
          }
        }
      }
    }
    const stats = withStats(rs);
    const blocks = rs.every((r) => r.blocks);
    return {
      value: value ?? baseLabel,
      baseline: value === undefined,
      files: rs.length,
      failed: rs.filter((r) => r.error).length,
      reports: rs.reduce((n, r) => n + r.reports.length, 0),
      added,
      removed,
      addedCount,
      removedCount,
      ...(stats ? { functions: rs.reduce((n, r) => n + (r.functions ?? 0), 0), budgetHit: rs.reduce((n, r) => n + (r.budgetHit?.length ?? 0), 0) } : {}),
      newlyCut: newlyCut.slice(0, MAX_LISTED),
      noLongerCut: noLongerCut.slice(0, MAX_LISTED),
      ...(cutChanged.length ? { cutChanged: cutChanged.slice(0, MAX_LISTED) } : {}),
      ...(blocks && rs.length
        ? { totalBlocks: rs.reduce((n, r) => n + r.blocks!.total, 0), unreachableBlocks: rs.reduce((n, r) => n + r.blocks!.unreachable, 0) }
        : {}),
      timeMs: rs.reduce((n, r) => n + r.timeMs, 0),
      reused: value === undefined ? 0 : complete.filter((f) => input.effective(f) === value).length,
    };
  };
  const strip = (x: ScopeReport & { key?: string }): ScopeReport => {
    const { key: _k, ...rest } = x;
    return rest;
  };

  const rows = [rowOf(undefined), ...values.filter((v) => v !== baseLabel || effs.size !== 1).map((v) => rowOf(v))];
  const shown = rows.slice(1).map((r) => r.value);

  const diffs: (FileDiff & { weight: number })[] = [];
  for (const f of complete) {
    const tu = rel(input.root, f);
    const b = base.get(f)!;
    let weight = 0;
    const vals = shown.map((v) => {
      const r = runOf(f, v);
      const d = reportDiff(b.reports, r.reports);
      const added = d.added.length;
      const removed = d.removed.length;
      const same = added === 0 && removed === 0 && (r.budgetHit?.length ?? 0) === (b.budgetHit?.length ?? 0) && !r.error === !b.error;
      weight += added + removed + (same ? 0 : 0.5);
      return {
        value: v,
        reports: r.reports.length,
        added,
        removed,
        ...(r.budgetHit ? { budgetHit: r.budgetHit.length } : {}),
        ...(r.error ? { error: r.error } : {}),
        same,
      };
    });
    if (vals.some((v) => !v.same)) {
      diffs.push({
        tu,
        baseline: { reports: b.reports.length, ...(b.budgetHit ? { budgetHit: b.budgetHit.length } : {}), ...(b.error ? { error: b.error } : {}) },
        values: vals,
        weight,
      });
    }
  }
  diffs.sort((a, b) => b.weight - a.weight || a.tu.localeCompare(b.tu));

  return {
    scope: input.scope,
    option: input.option,
    ...(input.scope === 'tu' && files[0] ? { file: rel(input.root, files[0]) } : {}),
    files: complete.map((f) => rel(input.root, f)),
    planned: files.length,
    ...(input.checkers ? { checkers: input.checkers } : {}),
    rows,
    diffs: diffs.map(({ weight: _w, ...d }) => d),
    baselineSaved,
    runs,
    wallMs: Date.now() - t0,
    ...(stopped ? { stopped: true } : {}),
    finishedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// The kept comparisons: .vscode/csa-inspector-compare.json
// ---------------------------------------------------------------------------

export interface CompareStore {
  version: 1;
  /** Newest first, at most MAX_KEPT. */
  comparisons: ScopeCompareResult[];
}

export const MAX_KEPT = 10;

export const comparePath = (root: string) => path.join(root, '.vscode', 'csa-inspector-compare.json');

export function loadComparisons(root: string): CompareStore {
  try {
    const s = JSON.parse(fs.readFileSync(comparePath(root), 'utf8')) as CompareStore;
    if (s && s.version === 1 && Array.isArray(s.comparisons)) {
      return s;
    }
  } catch {
    // missing or unreadable
  }
  return { version: 1, comparisons: [] };
}

export function keepComparison(root: string, r: ScopeCompareResult): void {
  const s = loadComparisons(root);
  s.comparisons = [r, ...s.comparisons].slice(0, MAX_KEPT);
  fs.mkdirSync(path.dirname(comparePath(root)), { recursive: true });
  fs.writeFileSync(comparePath(root), JSON.stringify(s) + '\n');
}

/** One line per row: what a value does against the baseline, for the output channel and the agent. */
export function describeRow(r: ScopeRow): string {
  if (r.baseline) {
    return `${r.value} (baseline): ${r.reports} report(s) in ${r.files} TU(s)${r.failed ? `, ${r.failed} failed` : ''}${r.budgetHit !== undefined ? `, ${r.budgetHit} of ${r.functions} function(s) cut short` : ''}${coverageText(r)}, ${Math.round(r.timeMs / 100) / 10} s`;
  }
  return (
    `${r.value}: ${r.reports} report(s) (+${r.addedCount} −${r.removedCount})${r.failed ? `, ${r.failed} TU(s) failed` : ''}` +
    `${r.budgetHit !== undefined ? `, ${r.budgetHit} cut short (+${r.newlyCut.length} −${r.noLongerCut.length})` : ''}${coverageText(r)}, ${Math.round(r.timeMs / 100) / 10} s`
  );
}

export function coverageText(r: Pick<ScopeRow, 'totalBlocks' | 'unreachableBlocks'>): string {
  return r.totalBlocks ? `, ${Math.round((1000 * (r.totalBlocks - (r.unreachableBlocks ?? 0))) / r.totalBlocks) / 10}% of blocks reached` : '';
}
