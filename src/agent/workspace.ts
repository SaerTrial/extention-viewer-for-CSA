// The tools' context over one workspace: the clang runner, the file options, the
// project call graph index and the CTU index. The extension and the command line
// both make one; it lives as long as one agent session.
import * as fs from 'fs';
import * as path from 'path';
import { analyze, dumpText, type Analysis } from '../analysis';
import { ctuStaleness } from '../ctu';
import { staleCtuText } from '../staleHints';
import { egraphRunOptions, type ClangRunner, type FileOptions } from '../clangRunner';
import { cleanOptionSet, fileKey, loadOptions, saveOptions } from '../options';
import { analysisTimeMs, parseAnalyzedFunctions, parseCfgDump, parseClangDiagnostics, parseStats } from '../parsers';
import { buildProjectIndex, type ProjectIndex } from '../projectIndex';
import { runFailure } from '../runFailure';
import { defaultRulesPath, isTaintConfigOption, readRulesFile, ruleProblem, taintConfigOption, writeRulesFile, type TaintRule } from '../taintConfig';
import type { ToolchainReport } from '../toolchain';
import { loadReports, runKey, storeTuResult, tuReports, tuResultOf } from '../tuReports';
import type { AgentAnalysis, AgentToolContext, TaintRulesInfo, TuRun } from './tools';

export interface WorkspaceSetup {
  root: string;
  runner: ClangRunner;
  /** The compile_commands.json in use: the project index is built from it. */
  compileCommands?: string;
  /** Where the project index keeps its parts between builds. */
  indexCacheDir?: string;
  /** clang-extdef-mapping, for which definitions other files can call. */
  extdefMapping?: string;
  jobs: number;
  /** The CTU index's directory (absolute). */
  ctuDir: string;
  /** A file's analyzer options (options.ts). */
  fileOptions(file: string): FileOptions;
  /** The checkers of a file without its own list (the setting). */
  defaultCheckers: string[];
  /** Debug checkers every run adds (debug.Stats). */
  extraCheckers: string[];
  toolchain(): Promise<ToolchainReport>;
  checkerNames(): Promise<string[]>;
  /** Told when the index was brought up to date, so the extension can keep it. */
  onIndex?(index: ProjectIndex): void;
  /** Told when the agent wrote a file's taint rules. */
  onTaintRules?(file: string, rules: TaintRulesInfo): void;
  /** Told when the agent saved a whole-TU run of a file, so the extension can show it. */
  onTuSaved?(file: string): void;
  /** What a slow step is doing. */
  onProgress?(text: string): void;
}

const CTU_ON = 'experimental-enable-naive-ctu-analysis';

/**
 * Past this much path exploration a function's exploded graph is too big to read
 * (analysis.ts EGRAPH_MAX_BYTES, 128 MB): on FFmpeg a node of the dump takes 10 to
 * 30 KB, and a millisecond of exploration about 100 nodes. Its dump would take
 * seconds to minutes and give a node count.
 */
export const AGENT_EGRAPH_MAX_MS = 150;

/**
 * Why the exploded graph of a function is not worth dumping, from a run that only
 * explores it: the node budget ran out (the graph is as big as the analyzer allows:
 * on FFmpeg, gigabytes), or the exploration took long. Undefined when it can be read.
 */
export function egraphTooBig(stderr: string, fn: string): string | undefined {
  const stats = parseStats(parseClangDiagnostics(stderr));
  const plainName = fn.replace(/\(.*$/, '');
  const st = stats.find((x) => x.function === fn || x.function.replace(/\(.*$/, '') === plainName) ?? (stats.length === 1 ? stats[0] : undefined);
  if (st && !st.emptyWorkList) {
    return `the analyzer's node budget ran out on ${plainName}: its exploded graph is as big as the analyzer allows (gigabytes on a large function), too big to read`;
  }
  const ms = analysisTimeMs(stderr, fn) ?? analysisTimeMs(stderr, plainName);
  if (ms !== undefined && ms > AGENT_EGRAPH_MAX_MS) {
    return `exploring ${plainName} took ${Math.round(ms)} ms: its exploded graph would be hundreds of megabytes, too big to read`;
  }
  return undefined;
}

/** A file's options with these checkers, and CTU on or off when `ctu` says. */
export function agentRunOptions(fo: FileOptions, opts: { checkers?: string[]; ctu?: boolean }, ctuDir: string): FileOptions {
  const analyzerConfig = { ...fo.analyzerConfig };
  if (opts.ctu === true) {
    analyzerConfig[CTU_ON] = 'true';
    analyzerConfig['ctu-dir'] = ctuDir;
  } else if (opts.ctu === false) {
    delete analyzerConfig[CTU_ON];
    delete analyzerConfig['ctu-dir'];
  }
  return { ...fo, analyzerConfig, ...(opts.checkers?.length ? { checkers: opts.checkers } : {}) };
}

export function ctuReady(ctuDir: string): boolean {
  try {
    return fs.statSync(path.join(ctuDir, 'externalDefMap.txt')).size > 0;
  } catch {
    return false;
  }
}

/**
 * Points a file's taint checker at a rules file: its own options in
 * .vscode/csa-inspector.json name it under `option`, the Config of this clang's
 * taint checker. A Config under another clang's checker name goes.
 */
export function pointTaintConfig(root: string, file: string, option: string, rulesPath: string): void {
  const opts = loadOptions(root);
  const key = fileKey(root, file);
  const own = { ...(opts.files?.[key] ?? {}) };
  const config: Record<string, string> = { ...(own.analyzerConfig ?? {}) };
  for (const k of Object.keys(config)) {
    if (isTaintConfigOption(k)) {
      delete config[k];
    }
  }
  config[option] = rulesPath;
  own.analyzerConfig = config;
  const cleaned = cleanOptionSet(own);
  opts.files = { ...(opts.files ?? {}) };
  if (cleaned) {
    opts.files[key] = cleaned;
  }
  saveOptions(root, opts);
}

/** The taint rules a file's runs read: the YAML a taint Config option of its options names, else the project's own. */
export async function taintRulesOf(root: string, fo: FileOptions, checkerNames: () => Promise<string[]>): Promise<TaintRulesInfo> {
  const option = taintConfigOption(await checkerNames());
  const set = Object.entries(fo.analyzerConfig).find(([k, v]) => isTaintConfigOption(k) && String(v ?? '').trim());
  const read = readRulesFile(set ? path.resolve(root, String(set[1]).trim()) : defaultRulesPath(root));
  return { ...read, option, applied: !!set && set[0] === option };
}

export function workspaceContext(w: WorkspaceSetup): AgentToolContext {
  let indexing: Promise<{ index?: ProjectIndex; note: string }> | undefined;
  const lists = new Map<string, Promise<string[]>>();

  const buildIndex = async (signal?: AbortSignal): Promise<{ index?: ProjectIndex; note: string }> => {
    if (!w.compileCommands || !w.indexCacheDir) {
      return { note: 'there is no compile_commands.json in the workspace' };
    }
    w.onProgress?.('Indexing the project call graph');
    try {
      const r = await buildProjectIndex({
        runner: w.runner,
        compileCommands: w.compileCommands,
        extdefMapping: w.extdefMapping,
        cacheDir: w.indexCacheDir,
        jobs: w.jobs,
        signal,
        onProgress: (done, total) => w.onProgress?.(`Indexing the project call graph: ${done} of ${total} files`),
      });
      if (r.aborted) {
        indexing = undefined; // a later call tries again
        return { note: 'indexing was stopped' };
      }
      w.onIndex?.(r.index);
      const s = r.index.summary();
      return {
        index: r.index,
        note:
          `${s.units} files, ` +
          (r.built ? `${r.built} indexed now and ${r.cached} unchanged since the last build` : 'none changed since the last build') +
          (s.failed ? `; clang could not index ${s.failed}` : '') +
          (r.extdefProblem ? `; linkage unknown: ${r.extdefProblem}` : ''),
      };
    } catch (e) {
      indexing = undefined;
      return { note: `the index could not be built: ${(e as Error).message}` };
    }
  };

  return {
    root: w.root,
    index(signal) {
      indexing ??= buildIndex(signal);
      return indexing;
    },
    async analyze(file, fn, opts, signal): Promise<AgentAnalysis | undefined> {
      const fo = agentRunOptions(w.fileOptions(file), opts, w.ctuDir);
      const base = fo.checkers ?? w.defaultCheckers;
      // Unless told, the exploded graph is dumped only when it can be read: a run that only
      // explores says first (a second of a large file, where the dump would take minutes).
      let skipped: string | undefined;
      if (opts.egraph === undefined) {
        w.onProgress?.(`Exploring ${fn}`);
        const extra = w.extraCheckers.includes('debug.Stats') ? w.extraCheckers : [...w.extraCheckers, 'debug.Stats'];
        const probe = await w.runner.runExplodedGraph(file, fn, false, egraphRunOptions({ ...fo, checkers: base }), extra, signal, false);
        if (probe.aborted || signal?.aborted) {
          return undefined;
        }
        skipped = egraphTooBig(probe.stderr, fn);
      }
      w.onProgress?.(`Running the analyzer on ${fn}`);
      const a = await analyze(
        { runner: w.runner, root: w.root, ctuDir: w.ctuDir, checkerNames: w.checkerNames },
        {
          file,
          fn,
          fileOptions: fo,
          pathCheckers: { base, extra: w.extraCheckers },
          // All of the paths: what the analyzer did not report is evidence too.
          trim: false,
          egraph: opts.egraph ?? !skipped,
          toolchain: w.toolchain(),
          signal,
        },
      );
      return a && skipped ? { ...a, egraphSkipped: skipped } : a;
    },
    async cfg(file, fn, signal) {
      const r = await w.runner.runDebugChecker(file, 'debug.DumpCFG', fn, w.fileOptions(file), signal);
      const cfg = parseCfgDump(dumpText(r))[0];
      if (cfg) {
        return { cfg };
      }
      return { error: runFailure(r)?.message };
    },
    functions(file, signal) {
      let p = lists.get(file);
      if (!p) {
        p = w.runner.listFunctions(file, w.fileOptions(file), signal).then((r) => parseAnalyzedFunctions(r.stderr + '\n' + r.stdout));
        p.catch(() => lists.delete(file));
        lists.set(file, p);
      }
      return p;
    },
    checkerNames: w.checkerNames,
    fileCheckers: (file) => w.fileOptions(file).checkers ?? w.defaultCheckers,
    ctu: () => ({ dir: w.ctuDir, ready: ctuReady(w.ctuDir) }),
    async ctuStale() {
      const tc = await w.toolchain();
      const stale = await ctuStaleness(w.ctuDir, { path: tc.clangPath, version: tc.clangVersion });
      const dir = path.relative(w.root, w.ctuDir) || w.ctuDir;
      return stale ? staleCtuText({ dir, clangVersion: tc.clangVersion, stale, loadErrors: 0, failedImports: 0 }) : undefined;
    },
    taintRules: (file) => taintRulesOf(w.root, w.fileOptions(file), w.checkerNames),
    async saveTaintRules(file: string, rules: TaintRule[]): Promise<TaintRulesInfo> {
      const bad = rules.map((r) => [r, ruleProblem(r)] as const).find(([, why]) => why);
      if (bad) {
        throw new Error(`taint rule ${bad[0].name}: ${bad[1]}`);
      }
      const before = await taintRulesOf(w.root, w.fileOptions(file), w.checkerNames);
      if (before.error) {
        // Never write over a file that says more than these rules know.
        throw new Error(`${before.path} could not be read: ${before.error}`);
      }
      writeRulesFile(before.path, rules);
      if (!before.applied) {
        pointTaintConfig(w.root, file, before.option, before.path);
      }
      const after = await taintRulesOf(w.root, w.fileOptions(file), w.checkerNames);
      w.onTaintRules?.(file, after);
      return after;
    },
    savedReports: () => loadReports(w.root),
    async analyzeTu(file, opts, signal): Promise<TuRun | undefined> {
      // As Analyze This File runs it: the file's options and checkers, and the debug ones every
      // run adds. The key is the one the extension computes, so a project run takes the run as
      // up to date.
      const fo = w.fileOptions(file);
      const own = fo.checkers ?? w.defaultCheckers;
      const asked = opts.checkers?.length ? [...new Set(opts.checkers)] : undefined;
      const same = !asked || (asked.length === new Set(own).size && asked.every((c) => own.includes(c)));
      const checkers = asked ?? own;
      w.onProgress?.(`Analyzing every function of ${path.basename(file)}`);
      const t0 = Date.now();
      const res = await w.runner.analyzeTu(file, { ...fo, checkers }, w.extraCheckers, signal);
      if (res.aborted || signal?.aborted) {
        return undefined;
      }
      const result = tuResultOf({
        file,
        run: res,
        reports: tuReports(res.stderr, res.plist),
        checkers,
        key: runKey({ clang: w.runner.config.clangPath, checkers: [...checkers, ...w.extraCheckers], options: same ? fo : { ...fo, checkers } }),
        timeMs: Date.now() - t0,
      });
      if (!same) {
        return { result, saved: false, own };
      }
      storeTuResult(w.root, file, result);
      w.onTuSaved?.(file);
      return { result, saved: true };
    },
  };
}
