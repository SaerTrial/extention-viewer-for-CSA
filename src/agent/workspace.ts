// The tools' context over one workspace: the clang runner, the file options, the
// project call graph index and the CTU index. The extension and the command line
// both make one; it lives as long as one agent session.
import * as fs from 'fs';
import * as path from 'path';
import { analyze, dumpText, type Analysis } from '../analysis';
import type { ClangRunner, FileOptions } from '../clangRunner';
import { parseAnalyzedFunctions, parseCfgDump } from '../parsers';
import { buildProjectIndex, type ProjectIndex } from '../projectIndex';
import type { ToolchainReport } from '../toolchain';
import type { AgentToolContext } from './tools';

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
  /** What a slow step is doing. */
  onProgress?(text: string): void;
}

const CTU_ON = 'experimental-enable-naive-ctu-analysis';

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
    async analyze(file, fn, opts, signal): Promise<Analysis | undefined> {
      const fo = agentRunOptions(w.fileOptions(file), opts, w.ctuDir);
      w.onProgress?.(`Running the analyzer on ${fn}`);
      return analyze(
        { runner: w.runner, root: w.root, ctuDir: w.ctuDir, checkerNames: w.checkerNames },
        {
          file,
          fn,
          fileOptions: fo,
          pathCheckers: { base: fo.checkers ?? w.defaultCheckers, extra: w.extraCheckers },
          // All of the paths: what the analyzer did not report is evidence too.
          trim: false,
          toolchain: w.toolchain(),
          signal,
        },
      );
    },
    async cfg(file, fn, signal) {
      const r = await w.runner.runDebugChecker(file, 'debug.DumpCFG', fn, w.fileOptions(file), signal);
      const cfg = parseCfgDump(dumpText(r))[0];
      if (cfg) {
        return { cfg };
      }
      const err = r.stderr.split('\n').find((l) => /error:/.test(l));
      return { error: err ?? (r.code !== 0 ? `clang exited with ${r.code}` : undefined) };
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
  };
}
