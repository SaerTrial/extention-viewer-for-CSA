// Run one function once per value of one analyzer option and summarize each run
// side by side, so the Options tab can show what the option does to this function
// before it is saved: exploded graph size, sinks, calls, reports, budget, time.
import * as fs from 'fs';
import * as os from 'os';
import type { ClangRunner, FileOptions } from './clangRunner';
import { flagOption } from './options';
import {
  analysisTimeMs,
  compileErrors,
  countExplodedGraphFile,
  egraphDumpProblem,
  groupReports,
  parseClangDiagnostics,
  parseConfigDump,
  parseStats,
  unlocatedErrors,
} from './parsers';

export interface CompareRow {
  value: string;
  /** The value the views were built with (what debug.ConfigDumper says clang used). */
  current: boolean;
  nodes?: number;
  sinks?: number;
  /** CallEnter points: calls the engine stepped into, CTU imports included. */
  calls?: number;
  reports: { key: string; label: string }[];
  /** Reports that the current value doesn't give, and the current value's reports this one lacks. */
  newReports: string[];
  goneReports: string[];
  totalBlocks?: number;
  unreachableBlocks?: number;
  /** Limits debug.Stats says the run hit; empty when within budget. */
  limits?: string[];
  /** Analysis time of the function (-analyzer-display-progress); wallMs is the whole clang run. */
  ms?: number;
  wallMs: number;
  exitCode: number | null;
  /** First error clang printed, if the run failed or rejected the value. */
  error?: string;
}

export interface CompareResult {
  option: string;
  functionName: string;
  file: string;
  /** The value before the comparison, from debug.ConfigDumper. */
  effective?: string;
  checkers: string[];
  rows: CompareRow[];
  /** Why there are no node counts (clang can't dump the exploded graph). */
  noEgraph?: string;
}

export interface CompareInput {
  runner: ClangRunner;
  file: string;
  functionName: string;
  fileOptions: FileOptions;
  /** Path-sensitive checkers, as in the exploded graph run. */
  checkers: string[];
  option: string;
  values: string[];
  jobs?: number;
  onProgress?: (done: number, total: number) => void;
}

/** A report as two runs of one function can be compared by: checker, place and message. */
export function reportKey(r: { checker?: string; file: string; line: number; message: string }) {
  const base = r.file.split(/[\\/]/).pop();
  return { key: `${r.checker ?? ''}|${base}:${r.line}|${r.message}`, label: `${r.message} (${base}:${r.line})` };
}

export async function compareOptionValues(input: CompareInput): Promise<CompareResult> {
  const { runner, file, functionName: fn, fileOptions: fo, option } = input;
  const dump = await runner.runDebugChecker(file, 'debug.ConfigDumper', undefined, fo);
  // A cc1 flag listed as an option is not in the dump: what is saved, else clang's default.
  const effective = parseConfigDump(dump.stdout + '\n' + dump.stderr)[option] ?? fo.analyzerConfig[option] ?? flagOption(option)?.defaultValue;

  const values = [...new Set(input.values.map((v) => v.trim()).filter(Boolean))];
  if (effective !== undefined && effective !== '' && !values.includes(effective)) {
    values.unshift(effective);
  }
  const checkers = [...new Set([...input.checkers, 'debug.Stats'])];
  const rows: CompareRow[] = new Array(values.length);
  let noEgraph: string | undefined;
  let done = 0;
  let next = 0;

  const runOne = async (i: number) => {
    const value = values[i];
    const opts: FileOptions = {
      ...fo,
      analyzerConfig: { ...fo.analyzerConfig, [option]: value },
      cc1Args: [...fo.cc1Args, '-analyzer-display-progress'],
      checkers: checkers.filter((c) => c !== 'debug.Stats'),
    };
    const t0 = Date.now();
    const r = await runner.runExplodedGraph(file, fn, false, opts, ['debug.Stats']);
    const wallMs = Date.now() - t0;
    let counts: Awaited<ReturnType<typeof countExplodedGraphFile>> | undefined;
    if (fs.existsSync(r.dotPath)) {
      counts = await countExplodedGraphFile(r.dotPath);
      fs.rmSync(r.dotPath, { force: true });
    } else {
      noEgraph = noEgraph ?? egraphDumpProblem(r.stderr);
    }
    const diags = parseClangDiagnostics(r.stderr);
    const stats = parseStats(diags);
    const st = stats.find((s) => s.function === fn || s.function === fn.replace(/\(.*$/, '')) ?? (stats.length === 1 ? stats[0] : undefined);
    const errors = [...compileErrors(diags).map((d) => d.message), ...unlocatedErrors(r.stderr).map((e) => e.message)];
    rows[i] = {
      value,
      current: value === effective,
      nodes: counts?.nodes,
      sinks: counts?.sinks,
      calls: counts?.calls,
      reports: groupReports(diags)
        .filter((x) => x.checker !== 'debug.Stats')
        .map(reportKey),
      newReports: [],
      goneReports: [],
      totalBlocks: st?.totalBlocks,
      unreachableBlocks: st?.unreachableBlocks,
      limits: st
        ? [...(st.emptyWorkList ? [] : ['max-nodes']), ...(st.exhausted ? ['max-loop'] : [])]
        : undefined,
      ms: analysisTimeMs(r.stderr, fn),
      wallMs,
      exitCode: r.code,
      error: errors[0],
    };
    input.onProgress?.(++done, values.length);
  };

  const jobs = Math.max(1, Math.min(input.jobs ?? os.cpus().length, values.length, 8));
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      while (next < values.length) {
        await runOne(next++);
      }
    }),
  );

  const base = rows.find((r) => r.current);
  if (base) {
    const has = (row: CompareRow) => new Set(row.reports.map((x) => x.key));
    const baseKeys = has(base);
    for (const row of rows) {
      const keys = has(row);
      row.newReports = row.reports.filter((x) => !baseKeys.has(x.key)).map((x) => x.label);
      row.goneReports = base.reports.filter((x) => !keys.has(x.key)).map((x) => x.label);
    }
  }
  return { option, functionName: fn, file, effective, checkers, rows, noEgraph };
}
