import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ClangRunner,
  CompileEntry,
  FileOptions,
  RunnerConfig,
  RunResult,
  adaptCompileFlags,
  clearAdaptCache,
  compileEntryCommand,
  compileFlagsFor,
  findCompileCommands,
  readCompileCommands,
} from './clangRunner';
import { noteAgentScope, onAgentMessage, registerAgent } from './agentCommands';
import { Analysis, AnalysisContext, EGRAPH_MAX_BYTES, analyze, solverOfRun, statsFor } from './analysis';
import { compileDbHeadline, mapCompileDb, parseCompileDb, suggestPathMap, summarizeCompileDb } from './compileDb';
import { compareOptionValues } from './compare';
import { CHECKER_PRESET_OPTION, cleanValues, compareScope, describeRow, keepComparison, planCompare, sampleFiles, type ScopeCompareResult } from './scopeCompare';
import { CtuStaleness, buildCtuIndex, ctuStaleness, isStaleAstMessage } from './ctu';
import { ctuRunAlerts, leftOutAlert, staleCtuText, unknownCheckerText } from './staleHints';
import { IndexedFunction, ProjectIndex, buildProjectIndex, readProjectIndex } from './projectIndex';
import { ToolchainReport, checkToolchain, toolchainSummary } from './toolchain';
import { clangCandidates, clangIn, extdefFor, findClang } from './findClang';
import { installStamp, staleInstall, Stale } from './install';
import { DEBUG_CHECKERS, EXPR_INSPECTION_SNIPPET, coverageFor, defaultPathDebugCheckers } from './debugCheckers';
import { callGraphToDot, cfgToDot, egraphToDot, pairsToDot } from './dot';
import { Note, NoteContext, NoteState, NoteView, loadNotes, newNote, notesPath, resolveNotes, saveNotes } from './notes';
import {
  AnalyzerConfigOption,
  FEATURED_GROUPS,
  FEATURED_OPTIONS,
  FLAG_OPTIONS,
  OptionSet,
  cleanOptionSet,
  describeOptionSet,
  effectiveOptions,
  fileKey,
  fitSetup,
  loadOptions,
  makeSetup,
  mergeOptionSets,
  replaceCheckers,
  flagOption,
  optionText,
  optionsPath,
  parseAnalyzerConfigHelp,
  parseSetup,
  saveOptions,
  analyzerConfigFlags,
  CHECKER_SOURCE_LABEL,
  CheckerGroup,
  CheckerSource,
  checkerPlanText,
  checkersOf,
  projectCheckerPlan,
} from './options';
import { Alert, CheckerCatalog, InspectorModel, InspectorPanel, OptionsModel, TaintRulesModel } from './panel';
import { TaintRule, defaultRulesPath, isTaintConfigOption, readRulesFile, ruleProblem, taintConfigOption, writeRulesFile } from './taintConfig';
import {
  BugReport,
  CtuImportError,
  EGraph,
  compileErrors,
  groupReports,
  parseAnalyzedFunctions,
  parseCheckerHelp,
  parseClangDiagnostics,
  parseConfigDump,
  parseStats,
  parseTrace,
  unlocatedErrors,
} from './parsers';
import { RunSummary, diffRuns, summarizeRun } from './runDiff';
import { checkWithZ3, Z3_EQCLASS, Z3_RLIMIT, Z3_TIMEOUT } from './z3verdict';
import { NO_Z3_TEXT, compareSolvers } from './solverCompare';
import { Solver, withSolver } from './solverDiff';
import { ReportsNode, ReportsProvider, reportFile } from './reportsView';
import { RunningTu, TuResult, checkerPresets, durationText, eachParallel, loadReports, mtimeOf as sourceMtime, projectProgressText, runKey, saveReports, storeTuResult, summarizeStore, tuReports, tuResultOf, upToDate } from './tuReports';
import { RunFailure, STALE_CTU, runFailure, slowSettings, stoppedEarly } from './runFailure';

let runner: ClangRunner | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
/** Panel sizes the webview reports (splitters, "graph only"), kept across windows. */
const LAYOUT_KEY = 'csaInspector.layout';
/** The views on screen, to anchor new notes and find old ones (see notes.ts). */
let noteContext: (NoteContext & { root: string }) | undefined;
let diagnostics: vscode.DiagnosticCollection;
let output: vscode.OutputChannel;
/** cwd: the directory of the file's compile command; clang names other files relative to it. */
let last: { uri: vscode.Uri; fn?: string; cwd?: string } | undefined;
/**
 * The exploded-graph run on screen: what "Check with Z3" asks clang about again,
 * and what the other solver's run is compared with. Of the graph only the report
 * nodes, without their states: the rest can be hundreds of megabytes, and is in
 * the page, and in the dump.
 */
let shownGraph:
  | {
      file: string;
      fn: string;
      cwd: string;
      reportNodes: EGraph;
      reports: BugReport[];
      result: Pick<RunResult, 'stdout' | 'stderr' | 'code' | 'aborted'>;
      fileOptions: FileOptions;
      extraCheckers: string[];
      solver: Solver;
      /** The dump, kept while this graph is on screen. Not of a trimmed graph: that one is not compared. */
      dotPath?: string;
    }
  | undefined;
/** The run of the other solver, while a comparison is on. */
let solverRun: AbortController | undefined;

/** The graph on screen goes: its dump, and a comparison with it. */
function dropShownGraph() {
  // The comparison's run is stopped and answers no one: the next graph can be compared at once.
  solverRun?.abort();
  solverRun = undefined;
  if (shownGraph?.dotPath) {
    fs.rmSync(shownGraph.dotPath, { force: true });
  }
  shownGraph = undefined;
}

let configHelpCache: AnalyzerConfigOption[] | undefined;
let catalogCache: CheckerCatalog | undefined;
let toolchainCache: { key: string; report: ToolchainReport } | undefined;
/** The clang in use: the one the settings or $CSA_CLANG name, else the one found on this machine. */
let clangChoice: { key: string; clang: string; extdef: string } | undefined;
let clangSettling: { key: string; done: Promise<void> } | undefined;
/** Panel toggle for -trim-egraph; undefined = use the csaInspector.trimExplodedGraph setting. */
let trimOverride: boolean | undefined;
/** The last run of each file and function, to tell what a re-run changed. */
const lastRuns = new Map<string, RunSummary>();

const SUPPORTED = new Set(['c', 'cpp', 'objective-c', 'objective-cpp', 'cuda']);

function settings() {
  return vscode.workspace.getConfiguration('csaInspector');
}

/** The workspace folder that owns a file (falls back to the first folder). */
function rootFor(file?: string): string | undefined {
  if (file) {
    const wf = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
    if (wf) {
      return wf.uri.fsPath;
    }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function safeLoadOptions(root: string | undefined) {
  if (!root) {
    return {};
  }
  try {
    return loadOptions(root);
  } catch (e) {
    vscode.window.showErrorMessage(`CSA Inspector: ${(e as Error).message}`);
    return {};
  }
}

/** A path setting, with a leading ~ as the home directory; '' when it is not set. */
function pathSetting(name: string): string {
  const v = (settings().get<string>(name) ?? '').trim();
  return v === '~' || v.startsWith('~/') ? path.join(os.homedir(), v.slice(1)) : v;
}

/** The clang csaInspector.clangPath names: the binary, or the one in an LLVM folder; '' when it is not set. */
function namedClang(): string {
  const v = pathSetting('clangPath');
  return v ? clangIn(v) : '';
}

/** Where a setting is set now (the workspace or its folder), else the user's settings: the SSH host's under Remote-SSH. */
function settingPlace(name: string): { target: vscode.ConfigurationTarget; where: string } {
  const i = settings().inspect<string>(name);
  if (i?.workspaceValue !== undefined) {
    return { target: vscode.ConfigurationTarget.Workspace, where: "this workspace's settings" };
  }
  if (i?.workspaceFolderValue !== undefined) {
    return { target: vscode.ConfigurationTarget.WorkspaceFolder, where: "this folder's settings" };
  }
  return { target: vscode.ConfigurationTarget.Global, where: vscode.env.remoteName ? 'the Remote settings' : 'your User settings' };
}

/** The report with what the panel's clang field shows: the clangs on this machine, and where the setting is. */
function panelToolchain(r: ToolchainReport): ToolchainReport {
  return {
    ...r,
    candidates: clangCandidates().map((c) => ({ path: c.path, from: c.from })),
    setting: pathSetting('clangPath') ? settingPlace('clangPath').where : undefined,
  };
}

/**
 * Settle which clang runs: csaInspector.clangPath when set, else $CSA_CLANG, else
 * the most capable one found on this machine (findClang.ts). Everything that
 * runs clang awaits this first; readConfig() then reads the result.
 */
async function ensureClang(force = false): Promise<void> {
  const named = namedClang();
  const extdef = pathSetting('extdefMappingPath');
  const key = [named, extdef, process.env.CSA_CLANG ?? '', process.env.CSA_EXTDEF ?? '', process.env.PATH ?? ''].join('|');
  if (!force && clangChoice?.key === key) {
    return;
  }
  if (!force && clangSettling?.key === key) {
    return clangSettling.done; // two commands at once: one lookup
  }
  const done = settleClang(key, named, extdef);
  clangSettling = { key, done };
  try {
    await done;
  } finally {
    if (clangSettling?.done === done) {
      clangSettling = undefined;
    }
  }
}

async function settleClang(key: string, named: string, extdef: string): Promise<void> {
  const choice = await findClang({ named: named ? { clang: named, from: 'csaInspector.clangPath' } : undefined, extdef: extdef || undefined });
  const before = clangChoice?.clang;
  let report: ToolchainReport;
  if (choice) {
    clangChoice = { key, clang: choice.clang, extdef: choice.extdef };
    report = { ...choice.report, from: choice.from, found: choice.found, passedOver: choice.passedOver };
  } else {
    clangChoice = { key, clang: 'clang', extdef: extdef || 'clang-extdef-mapping' };
    report = await checkToolchain(clangChoice.clang, clangChoice.extdef);
    if (!report.clangVersion) {
      report.problems = [{ level: 'error', text: 'No clang on PATH or in the usual install places. Install clang 15 or newer, or set csaInspector.clangPath to the one to use.' }];
    }
  }
  if (before !== undefined && before !== clangChoice.clang) {
    configHelpCache = undefined;
    catalogCache = undefined;
    clearAdaptCache();
  }
  toolchainCache = { key: toolchainKey(clangChoice.clang, clangChoice.extdef), report };
  output.appendLine('[toolchain] ' + toolchainSummary(report));
}

function extdefPath(): string {
  return pathSetting('extdefMappingPath') || clangChoice?.extdef || 'clang-extdef-mapping';
}

function readConfig(file?: string): RunnerConfig {
  const c = settings();
  const root = rootFor(file);
  const fromOptions = safeLoadOptions(root).compileCommands;
  return {
    clangPath: namedClang() || clangChoice?.clang || 'clang',
    extraArgs: c.get<string[]>('extraArgs', []),
    pathCheckers: c.get<string[]>('pathSensitiveCheckers', ['core', 'debug.ExprInspection']),
    compileCommands: c.get<string>('compileCommandsPath') || fromOptions || undefined,
    workspaceRoots: [...(root ? [root] : []), ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)],
    timeoutMs: c.get<number>('timeoutSeconds', 120) * 1000,
    tuTimeoutMs: Math.max(0, c.get<number>('tuTimeoutSeconds', 600)) * 1000,
  };
}

/** Path of `cmd` as the OS would run it, for change detection. */
function resolveCommand(cmd: string): string | undefined {
  if (cmd.includes('/') || cmd.includes('\\')) {
    return fs.existsSync(cmd) ? cmd : undefined;
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, cmd);
    if (dir && fs.existsSync(p)) {
      return p;
    }
  }
  return undefined;
}

function mtimeOf(cmd: string): number {
  const p = resolveCommand(cmd);
  try {
    return p ? fs.statSync(p).mtimeMs : 0;
  } catch {
    return 0;
  }
}

function toolchainKey(clang: string, extdef: string): string {
  return [clang, extdef, mtimeOf(clang), mtimeOf(extdef)].join('|');
}

/**
 * Does the clang on this machine (the SSH host under Remote-SSH) meet what the
 * views need? Cached until the settings or the binaries change. `force` also
 * looks for a clang again when none is named.
 */
async function getToolchain(file?: string, force = false): Promise<ToolchainReport> {
  await ensureClang(force); // checks the clang it settles on
  const clang = readConfig(file).clangPath;
  const extdef = extdefPath();
  const key = toolchainKey(clang, extdef);
  if (toolchainCache?.key === key) {
    return toolchainCache.report;
  }
  // The binary changed since: check it again, and keep how it was chosen.
  const { from, found, passedOver } = toolchainCache?.report ?? {};
  const report = { ...(await checkToolchain(clang, extdef)), from, found, passedOver };
  toolchainCache = { key, report };
  output.appendLine('[toolchain] ' + toolchainSummary(report));
  return report;
}

/**
 * The Toolchain section's clang field: check the clang a path names (the binary
 * or an LLVM folder) and, when it starts, save it in csaInspector.clangPath. The
 * clang already in use is only checked again. An empty path clears the setting,
 * and the clang is looked for again.
 */
async function useClang(input: string) {
  const panel = InspectorPanel.current;
  const file = last?.uri.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
  const before = readConfig(file).clangPath;
  const raw = input.trim();
  const place = settingPlace('clangPath');
  let value: string | undefined;
  if (raw) {
    const clang = clangIn(raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw);
    if (clang === before) {
      // The clang in use: nothing to save. Check it again (it was rebuilt, clang-tools was installed).
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CSA Inspector: checking clang' }, () => getToolchain(file, true));
      panel?.send({ type: 'toolchain', toolchain: panelToolchain(r) });
      return;
    }
    let isDir = false;
    try {
      isDir = fs.statSync(clang).isDirectory();
    } catch {
      // not there: the check below says so
    }
    const report = isDir
      ? undefined
      : await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'CSA Inspector: checking clang' }, () => checkToolchain(clang, extdefFor(clang)));
    if (!report?.clangVersion) {
      const why = isDir ? `No clang in ${clang} (looked for bin/clang and clang).` : (report?.problems[0]?.text.replace(/ Set csaInspector\.clangPath.*$/, '') ?? `${clang} can't run.`);
      panel?.send({ type: 'clangRejected', text: why });
      return;
    }
    value = clang;
  }
  try {
    await settings().update('clangPath', value, place.target);
    // The clang-extdef-mapping next to the clang goes with it: a setting that names another one would not match.
    if (pathSetting('extdefMappingPath')) {
      await settings().update('extdefMappingPath', undefined, settingPlace('extdefMappingPath').target);
    }
  } catch (e) {
    panel?.send({ type: 'clangRejected', text: `Can't save csaInspector.clangPath in ${place.where}: ${(e as Error).message}` });
    return;
  }
  toolchainCache = undefined;
  const r = await getToolchain(file, true);
  panel?.send({ type: 'toolchain', toolchain: panelToolchain(r) });
  if (last && readConfig(file).clangPath !== before) {
    await inspect(last.uri, last.fn, { rerun: true }); // the views on screen came from the other clang; the change bar names both
  }
}

/** Browse… next to the clang field: pick the binary or its LLVM folder. */
async function browseClang() {
  const now = readConfig().clangPath;
  const picked = await vscode.window.showOpenDialog({
    title: 'clang to analyze with: the binary, or its LLVM folder',
    openLabel: 'Use',
    canSelectFiles: true,
    canSelectFolders: true,
    canSelectMany: false,
    defaultUri: path.isAbsolute(now) ? vscode.Uri.file(path.dirname(now)) : undefined,
  });
  if (picked?.length) {
    await useClang(picked[0].fsPath);
  } else {
    InspectorPanel.current?.send({ type: 'clangRejected', text: '' });
  }
}

/** "CSA Inspector: Check Toolchain": re-check and say what is missing. */
async function checkToolchainCmd() {
  const file = last?.uri.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
  const r = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'CSA Inspector: checking clang' },
    () => getToolchain(file, true),
  );
  InspectorPanel.current?.send({ type: 'toolchain', toolchain: panelToolchain(r) });
  const errors = r.problems.filter((p) => p.level === 'error');
  const details = 'Show details';
  const pick = errors.length
    ? await vscode.window.showErrorMessage(`CSA Inspector: ${errors[0].text}`, details)
    : r.problems.length
      ? await vscode.window.showWarningMessage(
          `CSA Inspector: clang on ${r.host} works, with ${r.problems.length} limitation${r.problems.length === 1 ? '' : 's'}: ${r.problems[0].text}`,
          details,
        )
      : await vscode.window.showInformationMessage(`CSA Inspector: clang on ${r.host} has everything the views need (${r.clangVersion}).`);
  if (pick === details) {
    output.show(true);
  }
}

function getRunner(file?: string): ClangRunner {
  if (!runner) {
    runner = new ClangRunner(readConfig(file));
  } else {
    runner.updateConfig(readConfig(file));
  }
  return runner;
}

function fileOptionsFor(file: string): FileOptions {
  const root = rootFor(file);
  if (!root) {
    return { analyzerConfig: {}, cc1Args: [], extraArgs: [] };
  }
  return effectiveOptions(safeLoadOptions(root), root, file);
}

function activeSource(): vscode.TextEditor | undefined {
  let ed = vscode.window.activeTextEditor;
  // When invoked from the inspector panel, focus is on the webview: fall back
  // to the editor showing the last inspected file.
  if (!ed && last) {
    ed = vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === last!.uri.fsPath);
  }
  if (!ed || ed.document.uri.scheme !== 'file') {
    vscode.window.showWarningMessage('CSA Inspector: open a C/C++/Objective-C source file first.');
    return undefined;
  }
  if (!SUPPORTED.has(ed.document.languageId)) {
    vscode.window.showWarningMessage(`CSA Inspector: "${ed.document.languageId}" files are not supported.`);
    return undefined;
  }
  return ed;
}

/** The innermost function/method symbol around the cursor, if a symbol provider (e.g. clangd) exists. */
async function functionAtCursor(ed: vscode.TextEditor): Promise<string | undefined> {
  let symbols: vscode.DocumentSymbol[] | undefined;
  try {
    symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      ed.document.uri,
    );
  } catch {
    return undefined;
  }
  const pos = ed.selection.active;
  const kinds = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);
  let best: vscode.DocumentSymbol | undefined;
  const walk = (list: vscode.DocumentSymbol[] | undefined) => {
    for (const s of list ?? []) {
      if (s.range && s.range.contains(pos)) {
        if (kinds.has(s.kind)) {
          best = s;
        }
        walk(s.children);
      }
    }
  };
  walk(symbols);
  return best?.name;
}

/** Match a symbol name ("m", "S::m", "m(int)") against analyzer names ("n::S::m(int)"). */
export function matchAnalyzerName(symbol: string, candidates: string[]): string[] {
  const base = symbol.replace(/\(.*$/, '').trim();
  return candidates.filter((c) => {
    const cBase = c.replace(/\(.*$/, '');
    return cBase === base || cBase.endsWith('::' + base) || c === symbol;
  });
}

/** The last check of a CTU index against a clang: the key says which index (and when it was written) and which clang. */
let ctuCheckCache: { key: string; stale?: CtuStaleness } | undefined;

/**
 * The CTU index a run of `file` uses, when CTU is on (named from the workspace folder, for the
 * panel), and whether this clang can't load its ASTs (ctuStaleness): checked again when the
 * clang or the index changes.
 */
async function ctuCheck(file: string, fo: FileOptions, tc: ToolchainReport): Promise<{ dir: string; stale?: CtuStaleness } | undefined> {
  const dir = fo.analyzerConfig['ctu-dir'];
  if (fo.analyzerConfig['experimental-enable-naive-ctu-analysis'] !== 'true' || !dir || !tc.canAnalyze) {
    return undefined;
  }
  const indexName = fo.analyzerConfig['ctu-index-name'] || 'externalDefMap.txt';
  const mtime = (f: string) => {
    try {
      return fs.statSync(path.join(dir, f)).mtimeMs;
    } catch {
      return 0;
    }
  };
  const key = JSON.stringify([dir, indexName, mtime(indexName), mtime('built-with.json'), tc.clangPath, tc.clangVersion]);
  if (ctuCheckCache?.key !== key) {
    let stale: CtuStaleness | undefined;
    try {
      stale = await ctuStaleness(dir, { path: tc.clangPath, version: tc.clangVersion }, indexName);
    } catch {
      stale = undefined;
    }
    ctuCheckCache = { key, stale };
    if (stale) {
      output.appendLine(`[ctu] ${dir}: ${stale.builtWith ? `built with ${stale.builtWith}; ` : ''}${tc.clangPath} says: ${stale.loadError ?? '(not loaded)'}`);
    }
  }
  // The panel names it from the workspace folder: ".csa-ctu".
  const root = rootFor(file);
  const shown = root && path.resolve(dir).startsWith(path.resolve(root) + path.sep) ? path.relative(root, dir) : dir;
  return { dir: shown, stale: ctuCheckCache.stale };
}

/** What to do about an error clang printed without a location. */
function unlocatedErrorAlert(message: string, count: number, clangVersion?: string): Alert {
  const text = `clang: ${message}${count > 1 ? ` (${count} times)` : ''}.`;
  if (/option 'ctu-dir'/.test(message)) {
    return {
      level: 'error',
      text: `${text} ctu-dir names a directory that doesn't exist on this machine. Build the CTU index here (that sets ctu-dir), or clear ctu-dir in Options.`,
      action: 'buildCtu',
    };
  }
  if (/externalDefMap|CrossTU/.test(message)) {
    return {
      level: 'error',
      text: `${text} Naive CTU is on, but there is no CTU index there, so clang imports nothing from other files. Build the index, or turn off experimental-enable-naive-ctu-analysis in Options.`,
      action: 'buildCtu',
    };
  }
  if (isStaleAstMessage(message)) {
    return { level: 'error', text: `${text} ${STALE_CTU}.`, action: 'buildCtu', actionLabel: 'Rebuild CTU index' };
  }
  if (/not compiled with Z3 support|built with -DLLVM_ENABLE_Z3_SOLVER/.test(message)) {
    return {
      level: 'error',
      text: `${text} This clang has no Z3: turn off crosscheck-with-z3 (or take out -analyzer-constraints=z3) in Options, or pick a clang built with Z3.`,
      action: 'options',
    };
  }
  if (/invalid value '[^']*z3' in '-analyzer-constraints/.test(message)) {
    return {
      level: 'error',
      text: `${text} This clang has another name for the Z3 solver: z3 up to clang 22, unsupported-z3 from clang 23. Change -analyzer-constraints in Options.`,
      action: 'options',
    };
  }
  if (/analyzer-config|has no option called/.test(message)) {
    return { level: 'error', text: `${text} Fix or clear that option in Options: clang refuses to analyze while it is set.`, action: 'options' };
  }
  const unknown = /no analyzer checkers or packages are associated with '([^']+)'/.exec(message);
  if (unknown) {
    // The list came from another clang, as after a clang update: say what this one calls it.
    const known = catalogCache?.all.map((c) => c.name) ?? [];
    return { level: 'error', text: `${text} ${unknownCheckerText(unknown[1], known, clangVersion)}`, action: 'options' };
  }
  if (/unknown argument|unsupported option/.test(message)) {
    return {
      level: 'error',
      text: `${text} Remove that flag from the extra flags in Options, or from the compile command if it comes from compile_commands.json (a GCC-only flag, for example).`,
      action: 'options',
    };
  }
  return { level: 'error', text };
}

/**
 * Why clang can't analyze `file` on this machine, or stopped short: clang itself
 * is broken, the compile command's directory is missing here, the file does not
 * compile here, or clang printed an error with no location (a bad option, a
 * missing CTU index). `list` is the -analyzer-display-progress run of the file;
 * `more` are other runs whose errors count too.
 */
function fileAlerts(
  file: string,
  tc: ToolchainReport,
  list: RunResult,
  more: RunResult[] = [],
  fn?: string,
  ctu?: { dir: string; stale?: CtuStaleness },
): Alert[] {
  const alerts: Alert[] = tc.problems.filter((p) => p.level === 'error').map((p) => ({ level: 'error', text: p.text }));
  const { cwd: buildDir, fromCompileDb } = compileFlagsFor(readConfig(file), file);
  if (tc.canAnalyze && (!fromCompileDb || fs.existsSync(buildDir))) {
    // The same error usually shows up in several runs: count it once per run.
    const counts = new Map<string, number>();
    for (const r of [list, ...more]) {
      for (const e of unlocatedErrors(r.stderr)) {
        // A crash: its alert below says more than the driver's line.
        if (!/^clang frontend command failed/.test(e.message)) {
          counts.set(e.message, Math.max(counts.get(e.message) ?? 0, e.count));
        }
      }
    }
    // ASTs this clang can't load: one alert with the rebuild, in place of the errors it causes.
    const ctuAlerts = ctuRunAlerts({ stderrs: [list, ...more].map((r) => r.stderr), unlocated: counts, ctu, clangVersion: tc.clangVersion });
    for (const m of ctuAlerts.handled) {
      counts.delete(m);
    }
    alerts.push(...ctuAlerts.alerts);
    alerts.push(...[...counts].map(([message, count]) => unlocatedErrorAlert(message, count, tc.clangVersion)));
    // The slow run ended without its result: it ran out of time, crashed or was killed. The
    // first and the last leave no message from clang.
    for (const r of more) {
      const f = runFailure(r);
      if (stoppedEarly(f)) {
        alerts.push(stoppedAlert(file, fn, f));
      }
    }
  }
  if (fromCompileDb && !fs.existsSync(buildDir)) {
    alerts.push({
      level: 'error',
      text:
        `The directory of this file's compile command does not exist on ${tc.host}: ${buildDir}. ` +
        'compile_commands.json was probably made on another machine: regenerate it here, or analyze over Remote-SSH where the project builds.',
    });
  } else if (tc.canAnalyze) {
    const errs = compileErrors(parseClangDiagnostics(list.stderr));
    if (errs.length) {
      const e = errs[0];
      alerts.push({
        level: 'error',
        text:
          `${path.basename(file)} doesn't compile on ${tc.host}${fromCompileDb ? ' with its compile command' : ''}, so clang can't analyze it: ` +
          `${path.basename(e.file)}:${e.line}: ${e.message}${errs.length > 1 ? ` (and ${errs.length - 1} more errors)` : ''}. ` +
          (fromCompileDb
            ? 'Analyze it on the machine where the project builds (Remote-SSH), or fix the flags in the Options tab.'
            : "The file isn't in compile_commands.json, so clang got none of the project's include paths or defines: add it there, or add flags in the Options tab."),
        file: path.resolve(list.cwd, e.file),
        line: e.line,
        column: e.column,
      });
    }
  }
  return alerts;
}

/** The slow run of the panel stopped before its end: why, and what to change. */
function stoppedAlert(file: string, fn: string | undefined, f: RunFailure): Alert {
  const head = fn ? `The run of ${fn} stopped: ${f.message}.` : `The analysis of ${path.basename(file)} stopped: ${f.message}. clang writes the reports of a TU at the end, so this run has none.`;
  if (f.noNodeLimit) {
    // max-nodes 0: clang can explore a function for hours, and its graph grows until memory runs out.
    return { level: 'error', text: `${head} Clear max-nodes in Options: without a limit, more time may not be enough.`, action: 'options', filter: 'max-nodes' };
  }
  if (f.kind === 'timeout') {
    return { level: 'error', text: `${head} Raise the time limit, or lower max-nodes in Options.`, action: 'timeLimit' };
  }
  const fix = f.kind === 'crash' && !fn && f.fn ? ` Open ${f.fn} on its own for its CFG; the crash report is in the Raw output.` : '';
  return { level: 'error', text: head + fix };
}

/** What CTU's importer could not bring in during a run, as one alert. */
function importErrorAlert(errors: CtuImportError[], oneFunction: boolean): Alert {
  const kinds = [...new Set(errors.map((e) => e.node))];
  const first = errors[0];
  return {
    level: 'warning',
    text:
      `CTU import failed at ${errors.length} place${errors.length === 1 ? '' : 's'}: clang's ASTImporter doesn't support ` +
      `${kinds.slice(0, 4).join(', ')}${kinds.length > 4 ? ` and ${kinds.length - 4} more node kinds` : ''} ` +
      `(first: ${path.basename(first.file)}:${first.line}). The calls that needed them are not inlined` +
      (oneFunction ? ': see Calls in the Exploded graph tab.' : '.'),
    file: first.file,
    line: first.line,
    column: first.column,
  };
}

async function chooseFunction(uri: vscode.Uri, ed: vscode.TextEditor | undefined, forcePick: boolean) {
  const file = uri.fsPath;
  const r = getRunner(file);
  const list = await r.listFunctions(file, fileOptionsFor(file));
  const fns = parseAnalyzedFunctions(list.stderr + '\n' + list.stdout);
  if (!fns.length) {
    output.appendLine(list.args.join(' '));
    output.appendLine(list.stderr);
    const tc = await getToolchain(file);
    const why = fileAlerts(file, tc, list, [], undefined, await ctuCheck(file, fileOptionsFor(file), tc))[0];
    vscode.window.showErrorMessage(`CSA Inspector: ${why ? why.text : 'the analyzer reported no functions for this file (see the CSA Inspector output).'}`);
    if (why) {
      // Open the panel on the TU, where the reason stays visible with a link to the error.
      await inspect(uri, undefined, { tab: 'callgraph' });
    } else {
      output.show(true);
    }
    return undefined;
  }
  if (!forcePick && ed) {
    const sym = await functionAtCursor(ed);
    if (sym) {
      const hits = matchAnalyzerName(sym, fns);
      if (hits.length === 1) {
        return hits[0];
      }
      if (hits.length > 1) {
        return vscode.window.showQuickPick(hits, { placeHolder: `Several analyzer functions match "${sym}"` });
      }
    }
  }
  return vscode.window.showQuickPick(fns, { placeHolder: 'Function to inspect (as named by -analyze-function)' });
}

/** -analyzer-config options and checker options of the configured clang, with types and defaults. */
async function getConfigHelp(): Promise<AnalyzerConfigOption[]> {
  if (!configHelpCache) {
    const r = getRunner();
    const [analyzer, checkers] = await Promise.all([r.configHelp(), r.checkerOptionHelp()]);
    const all = [...parseAnalyzerConfigHelp(analyzer), ...FLAG_OPTIONS, ...checkers.flatMap((t) => parseAnalyzerConfigHelp(t))];
    configHelpCache = all.filter((o, i) => all.findIndex((x) => x.name === o.name) === i);
  }
  return configHelpCache;
}

async function getCheckerCatalog(): Promise<CheckerCatalog> {
  if (!catalogCache) {
    const help = await getRunner().checkerHelp();
    const stable = parseCheckerHelp(help.stable).map((c) => ({ ...c, group: 'stable' as const }));
    const alpha = parseCheckerHelp(help.alpha).map((c) => ({ ...c, group: 'alpha' as const }));
    const developer = parseCheckerHelp(help.developer).map((c) => ({ ...c, group: 'developer' as const }));
    const all = [...stable, ...alpha, ...developer].filter((c, i, a) => a.findIndex((x) => x.name === c.name) === i);
    const debugNames = new Set([...developer.map((c) => c.name).filter((n) => n.startsWith('debug.')), ...Object.keys(DEBUG_CHECKERS)]);
    catalogCache = {
      all,
      debug: [...debugNames].sort().map((name) => ({
        name,
        description: all.find((c) => c.name === name)?.description ?? '',
        inThisClang: all.some((c) => c.name === name),
        ...coverageFor(name),
      })),
      presets: checkerPresets(all.map((c) => c.name)),
    };
  }
  return catalogCache;
}

/** Checkers of the exploded-graph run for a file: per-file list or setting, plus debug.Stats. */
function pathCheckersFor(file: string): { base: string[]; extra: string[] } {
  const fo = fileOptionsFor(file);
  return {
    base: fo.checkers ?? readConfig(file).pathCheckers,
    extra: defaultPathDebugCheckers(settings().get<boolean>('collectStats', true)),
  };
}

/** Exploded graph of a function, asked for once from the panel ("Generate for this function"): stays on for re-runs of it. */
let egraphFor: { file: string; fn: string } | undefined;

/** Whether the exploded graph of this function is dumped: csaInspector.generateExplodedGraph, or asked for this function. */
function egraphEnabled(file: string, fn: string): boolean {
  return settings().get<boolean>('generateExplodedGraph', false) || (egraphFor?.file === file && egraphFor.fn === fn);
}

function trimEnabled(): boolean {
  return trimOverride ?? settings().get<boolean>('trimExplodedGraph', false);
}

async function optionsModel(file: string): Promise<OptionsModel> {
  const root = rootFor(file);
  const opts = safeLoadOptions(root);
  const key = root ? fileKey(root, file) : undefined;
  const cc = await getRunner(file).compileCommand(file, fileOptionsFor(file));
  return {
    workspaceRoot: root,
    optionsFile: root ? optionsPath(root) : undefined,
    fileKey: key,
    defaults: opts.defaults ?? {},
    file: (key && opts.files?.[key]) || {},
    effective: fileOptionsFor(file),
    available: await getConfigHelp(),
    featured: FEATURED_OPTIONS,
    groups: FEATURED_GROUPS,
    compileCommands: findCompileCommands(readConfig(file)),
    fromCompileDb: cc.fromCompileDb,
    compileFlags: cc.flags,
    compiler: cc.compiler ? path.basename(cc.compiler) : undefined,
    droppedFlags: cc.dropped,
    addedFlags: cc.added,
    pathCheckers: readConfig(file).pathCheckers,
    timeLimits: { function: settings().get<number>('timeoutSeconds', 120), tu: settings().get<number>('tuTimeoutSeconds', 600) },
  };
}

/** The Options tab shows the options of the file on screen again: what they are now. */
async function refreshPanelOptions() {
  if (InspectorPanel.current && last) {
    InspectorPanel.current.send({ type: 'options', options: await optionsModel(last.uri.fsPath) });
  }
}

/**
 * A time limit typed in the Options tab, in seconds (0: no limit). It is written where the
 * setting is set now: the workspace's, when it has one, else the user's. A change of the
 * setting shows in the panel through onDidChangeConfiguration.
 */
async function setTimeLimit(key: unknown, value: unknown) {
  if (key !== 'timeoutSeconds' && key !== 'tuTimeoutSeconds') {
    return;
  }
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : NaN;
  const c = settings();
  if (!Number.isInteger(n) || n < 0 || n > 7 * 24 * 3600) {
    vscode.window.showWarningMessage(`CSA Inspector: csaInspector.${key} is a whole number of seconds, 0 for no limit.`);
    await refreshPanelOptions();
    return;
  }
  if (c.get<number>(key) !== n) {
    const where = c.inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await c.update(key, n, where);
  }
}

/**
 * The taint rules of a file: the YAML its taint checker's `Config` names, or
 * else the project's `.vscode/csa-taint-rules.yaml`, which the panel writes.
 */
async function taintRulesModel(file: string): Promise<TaintRulesModel | undefined> {
  const root = rootFor(file);
  if (!root) {
    return undefined;
  }
  const option = taintConfigOption((await getCheckerCatalog()).all.map((c) => c.name));
  const opts = safeLoadOptions(root);
  const own = opts.files?.[fileKey(root, file)]?.analyzerConfig ?? {};
  const effective = fileOptionsFor(file).analyzerConfig;
  // Any taint checker's Config: one written for another clang names the file just the same.
  const set = Object.entries(effective).find(([k, v]) => isTaintConfigOption(k) && String(v ?? '').trim());
  const p = set ? path.resolve(root, String(set[1]).trim()) : defaultRulesPath(root);
  const read = readRulesFile(p);
  return {
    option,
    path: read.path,
    shownPath: path.relative(root, read.path).startsWith('..') ? read.path : path.relative(root, read.path),
    exists: read.exists,
    rules: read.rules,
    error: read.error,
    applied: !!set,
    appliedBy: !set ? undefined : Object.keys(own).some((k) => isTaintConfigOption(k) && String(own[k] ?? '').trim()) ? 'file' : 'defaults',
    staleOption: set && set[0] !== option ? set[0] : undefined,
  };
}

/** Saves the panel's taint rules, and when `apply` points the file's taint checker at them; then re-runs. */
async function saveTaintRules(rules: TaintRule[], apply: boolean | undefined) {
  if (!last) {
    return;
  }
  const file = last.uri.fsPath;
  const model = await taintRulesModel(file);
  if (!model) {
    vscode.window.showWarningMessage('CSA Inspector: open a folder to save taint rules.');
    return;
  }
  const kept = rules.filter((r) => r.name.trim());
  const bad = kept.map((r) => [r, ruleProblem(r)] as const).find(([, why]) => why);
  if (bad) {
    vscode.window.showErrorMessage(`CSA Inspector: taint rule ${bad[0].name || '(no name)'}: ${bad[1]}`);
    return;
  }
  writeRulesFile(model.path, kept);
  output.appendLine(`[taint rules] ${kept.length} rule${kept.length === 1 ? '' : 's'} → ${model.path}`);
  if (apply === true || (apply === undefined && model.applied)) {
    await useTaintRules(true, model);
  } else if (apply === false) {
    await useTaintRules(false, model);
  }
  await inspect(last.uri, last.fn, { rerun: true, tab: 'checkers' });
}

/** The agent changed a file's taint rules: the Checkers and Options tabs show them, when the panel shows that file. */
async function taintRulesChangedByAgent(file: string) {
  const model = await taintRulesModel(file);
  if (model) {
    output.appendLine(`[taint rules] ${model.rules.length} rule${model.rules.length === 1 ? '' : 's'} → ${model.path} (Agent mode)`);
  }
  if (model && InspectorPanel.current && last?.uri.fsPath === file) {
    InspectorPanel.current.send({ type: 'taintRules', taintRules: model });
    InspectorPanel.current.send({ type: 'options', options: await optionsModel(file) });
  }
}

/** Points the file's taint checker at the rules file (or stops), without re-running. */
async function useTaintRules(on: boolean, model?: TaintRulesModel) {
  if (!last) {
    return;
  }
  const file = last.uri.fsPath;
  const root = rootFor(file);
  const m = model ?? (await taintRulesModel(file));
  if (!root || !m) {
    return;
  }
  const current = { ...(safeLoadOptions(root).files?.[fileKey(root, file)]?.analyzerConfig ?? {}) };
  for (const k of Object.keys(current)) {
    if (isTaintConfigOption(k)) {
      delete current[k];
    }
  }
  if (on) {
    if (!fs.existsSync(m.path)) {
      writeRulesFile(m.path, m.rules);
    }
    current[m.option] = m.path;
  }
  await patchFileOptions(file, { analyzerConfig: Object.keys(current).length ? current : undefined });
}

/** Everything besides the source that decides a run, as name → value for the change summary. */
function runSettings(fo: FileOptions, checkers: string[], trim: boolean, tc: ToolchainReport, egraph = true): Record<string, string> {
  const s: Record<string, string> = {};
  for (const [k, v] of Object.entries(fo.analyzerConfig)) {
    if (String(v ?? '').trim()) {
      s[k] = String(v).trim();
    }
  }
  s['checkers'] = [...new Set(checkers)].join(', ');
  if (fo.cc1Args.length) {
    s['-cc1 flags'] = fo.cc1Args.join(' ');
  }
  if (fo.extraArgs.length) {
    s['driver flags'] = fo.extraArgs.join(' ');
  }
  s['exploded graph'] = egraph ? 'on' : 'off';
  if (egraph) {
    s['only paths to reports'] = trim ? 'on' : 'off';
  }
  s['clang'] = tc.clangVersion ? `${tc.clangPath} (${tc.clangVersion})` : tc.clangPath;
  return s;
}

/** Remember this run and say what changed since the previous run of the same function. */
function compareWithLastRun(file: string, fn: string, rerun: boolean, now: RunSummary) {
  const key = `${file}\0${fn}`;
  const before = lastRuns.get(key);
  lastRuns.delete(key);
  lastRuns.set(key, now);
  if (lastRuns.size > 100) {
    lastRuns.delete(lastRuns.keys().next().value as string);
  }
  if (!before) {
    return undefined;
  }
  const ch = diffRuns(before, now, fn);
  if (!rerun && !ch.options.length && !ch.results.length && !ch.stopped) {
    return undefined;
  }
  output.appendLine(
    `[re-run ${path.basename(file)} :: ${fn}] options: ${ch.options.map((o) => `${optionText(o.name, o.after ?? '(default)')} (was ${o.before ?? '(default)'})`).join(', ') || 'same'}; ` +
      `result: ${ch.stopped ? `none, the run stopped: ${ch.stopped}` : ch.results.join('; ') || 'same (' + ch.summary + ')'}`,
  );
  return ch;
}

/** One inspection in flight. Its clang runs stop when it is cancelled or when another one starts. */
interface Inspection {
  /** "gzread.c :: gz_look" */
  title: string;
  since: number;
  abort: AbortController;
  step: string;
  percent?: number;
  /** The notification's copy of the step, once it shows. */
  onStep?: (step: string, percent?: number) => void;
  done: Promise<void>;
  finish: () => void;
}
let inspection: Inspection | undefined;

function startInspection(title: string): Inspection {
  inspection?.abort.abort(); // superseded: nobody waits for its views any more
  inspection?.finish();
  let finish = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  inspection = { title, since: Date.now(), abort: new AbortController(), step: '', done, finish };
  return inspection;
}

/** What the inspection is doing now, for the panel's progress bar and the notification. */
function reportStep(run: Inspection, step: string, percent?: number) {
  if (run !== inspection) {
    return;
  }
  run.step = step;
  run.percent = percent;
  InspectorPanel.current?.send({ type: 'loading', text: run.title, step, since: run.since, percent });
  run.onStep?.(step, percent);
}

/** Cancel in the panel or in the notification: stop clang, keep what is on screen. */
function cancelInspection() {
  const run = inspection;
  if (!run) {
    return;
  }
  inspection = undefined;
  run.abort.abort();
  run.finish();
  output.appendLine(`[cancelled] ${run.title} after ${Math.round((Date.now() - run.since) / 1000)} s`);
  InspectorPanel.current?.send({ type: 'cancelled' });
}

/** A run that takes a while also shows as a notification, with the step and Cancel. */
const SLOW_RUN_MS = 1500;
function notifyWhenSlow(run: Inspection) {
  const timer = setTimeout(() => {
    if (run !== inspection) {
      return;
    }
    void vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `CSA Inspector: ${run.title}`, cancellable: true },
      (progress, token) => {
        token.onCancellationRequested(() => {
          if (run === inspection) {
            cancelInspection();
          }
        });
        let shown = 0;
        const show = (step: string, percent?: number) => {
          // Increments add up to 100; without one the bar keeps moving on its own.
          const increment = percent === undefined ? undefined : Math.max(0, percent - shown);
          shown = percent ?? shown;
          progress.report({ message: step, increment });
        };
        show(run.step, run.percent);
        run.onStep = show;
        return run.done;
      },
    );
  }, SLOW_RUN_MS);
  void run.done.then(() => clearTimeout(timer));
}

/** What analyze() needs besides the request: the runner, the workspace, the checkers of this clang. */
function analysisContext(file: string): AnalysisContext {
  return {
    runner: getRunner(file),
    root: rootFor(file),
    ctuDir: settings().get<string>('ctuDir') || '.csa-ctu',
    checkerNames: async () => (await getCheckerCatalog()).all.map((c) => c.name),
  };
}

type InspectOpts = { tab?: string; rerun?: boolean; focusNote?: string; using?: string; focusReport?: InspectorModel['focusReport'] };

async function inspect(uri: vscode.Uri, fn: string | undefined, opts: InspectOpts = {}) {
  const file = uri.fsPath;
  const trim = trimEnabled();
  if (egraphFor && (egraphFor.file !== file || egraphFor.fn !== fn)) {
    egraphFor = undefined; // asked for one function: another one is opened without it
  }
  const egraph = !!fn && egraphEnabled(file, fn);
  const pathCheckers = pathCheckersFor(file);
  const fo = fileOptionsFor(file);
  // A re-run of what the panel shows keeps those views until the new ones are complete.
  const onScreen = InspectorPanel.isOpen() && last?.uri.fsPath === file && last.fn === fn;
  last = { uri, fn };
  noteAgentScope(file, fn);

  const panel = InspectorPanel.show(onWebviewMessage);
  const run = startInspection(`${path.basename(file)}${fn ? ' :: ' + fn : ''}`);
  /** Cancelled, or another function was opened since: this one's results go nowhere. */
  const stale = () => run !== inspection;
  reportStep(run, fn ? 'clang: CFG, liveness, dominators, call graph' : 'clang: call graph, and every function with the checkers');
  notifyWhenSlow(run);
  const logRun = (name: string, res: RunResult) => output.appendLine(`[${name}] (exit ${res.code}) cd ${res.cwd} && ${res.args.join(' ')}`);
  const keepCwd = (a: Analysis) => {
    if (last?.uri.fsPath === file) {
      last.cwd = a.cwd;
    }
  };
  const view = { run, opts, trim, egraph, pathCheckers, fileOptions: fo, sentPartial: false };

  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'CSA Inspector: running analyzer' },
      async () => {
        const a = await analyze(analysisContext(file), {
          file,
          fn,
          fileOptions: fo,
          pathCheckers,
          trim,
          egraph,
          toolchain: getToolchain(file),
          signal: run.abort.signal,
          // The graph on screen stays on disk: the other solver's graph is compared with it.
          keepDot: true,
          onStep: (step, percent) => reportStep(run, step, percent),
          onRun: logRun,
          // Another function or file: show what the quick runs have while clang explores.
          onPartial: onScreen
            ? undefined
            : async (partial, running) => {
                keepCwd(partial);
                const model = await panelModel(partial, view);
                if (!stale() && running()) {
                  view.sentPartial = true;
                  panel.setModel(model);
                }
              },
        });
        if (!a || stale()) {
          if (a?.egraph?.dotPath) {
            fs.rmSync(a.egraph.dotPath, { force: true });
          }
          return;
        }
        keepCwd(a);
        // This analysis replaces the views of the last run.
        dropShownGraph();
        const g = a.egraph?.graph;
        if (fn && g && a.egraphRun) {
          shownGraph = {
            file,
            fn,
            cwd: a.egraphRun.cwd,
            reportNodes: { nodes: g.nodes.filter((n) => n.hasReport).map((n) => ({ ...n, state: undefined, raw: undefined })), edges: [] },
            reports: a.reports,
            result: { stdout: a.egraphRun.stdout, stderr: a.egraphRun.stderr, code: a.egraphRun.code, aborted: a.egraphRun.aborted },
            fileOptions: a.egraphOptions,
            extraCheckers: pathCheckers.extra,
            solver: a.egraph!.solver,
            ...(a.egraph?.dotPath ? { dotPath: a.egraph.dotPath } : {}),
          };
        }
        if (fn && a.egraphRun) {
          publishDiagnostics(uri, a.egraphRun.cwd, a.reports, a.stats);
        }
        if (!fn && a.slow && !a.slow.aborted) {
          // The TU's reports: in the CSA Reports view, and in the Problems view.
          recordTu(file, a.slow, a.reports, pathCheckers, fo, Date.now() - run.since);
          publishDiagnostics(uri, a.slow.cwd, a.reports, []);
        }
        const model = await panelModel(a, view);
        if (!stale()) {
          panel.setModel(model);
        }
      },
    );
  } catch (e) {
    if (!stale()) {
      panel.send({ type: 'cancelled' }); // nothing more is coming: the progress bar goes
    }
    throw e;
  } finally {
    if (run === inspection) {
      inspection = undefined;
    }
    run.finish();
  }
}

/** The panel's model of an analysis: the dot of each view, alerts, notes, options and the change since the last run. */
async function panelModel(
  a: Analysis,
  view: {
    run: Inspection;
    opts: InspectOpts;
    trim: boolean;
    /** The exploded graph was dumped (egraphEnabled()). */
    egraph: boolean;
    pathCheckers: { base: string[]; extra: string[] };
    fileOptions: FileOptions;
    /** A model without the exploded graph went to the panel first. */
    sentPartial: boolean;
  },
): Promise<InspectorModel> {
  const { file, fn, pending, toolchain: tc } = a;
  const { opts, pathCheckers } = view;
  const maxNodes = settings().get<number>('maxExplodedGraphNodes', 2000);
  // The alert of a checker this clang doesn't know names what it has instead, from its checker list.
  await getCheckerCatalog();
  const alerts = fileAlerts(file, tc, a.list, a.slow ? [a.slow] : [], fn, await ctuCheck(file, view.fileOptions, tc));
  // A TU without reports because its run failed: the Reports tab says so, not "no reports with these checkers".
  const slowEnd = a.slow ? runFailure(a.slow) : undefined;
  const tuFailure = !fn && !pending && a.slow && !a.reports.length ? slowEnd?.message : undefined;
  if (a.importErrors.length) {
    alerts.push(importErrorAlert(a.importErrors, !!fn));
  }
  // Checkers of the list this clang doesn't have: the runs left them out (ClangRunner.checkersFor).
  const leftOut = [...new Set([...Object.values(a.runs), a.slow, a.egraphRun].flatMap((r) => r?.leftOut ?? []))];
  if (leftOut.length) {
    alerts.push(leftOutAlert(leftOut, (await getCheckerCatalog()).all.map((c) => c.name), tc.clangVersion));
  }
  const g = a.egraph?.graph;
  const root = rootFor(file);
  noteContext = root ? { root, file: fileKey(root, file), functionName: fn, cfg: a.cfg, egraph: g, callGraph: a.callGraph.nodes } : undefined;
  const notes = currentNotes();
  const focusNote = opts.focusNote ? notes.find((n) => n.id === opts.focusNote && n.at !== undefined) : undefined;

  const changes =
    fn && !pending
      ? compareWithLastRun(
          file,
          fn,
          opts.rerun === true,
          summarizeRun({
            settings: runSettings(view.fileOptions, [...pathCheckers.base, ...pathCheckers.extra], view.trim, tc, view.egraph),
            egraph: g,
            reports: a.reports,
            stats: statsFor(a.stats, fn),
            cfgBlocks: a.cfg?.blocks,
            errors: unlocatedErrors(a.egraphRun?.stderr ?? '').map((e) => e.message),
            stopped: stoppedEarly(slowEnd) ? slowEnd.message : undefined,
          }),
        )
      : undefined;
  if (changes && opts.using) {
    changes.using = opts.using;
  }

  const e = a.egraph;
  const egraph: InspectorModel['egraph'] = !e
    ? undefined
    : e.graph && e.calls
      ? {
          nodeCount: e.nodeCount,
          tooLarge: e.nodeCount > maxNodes,
          drawLimit: maxNodes,
          dot: e.nodeCount > maxNodes ? '' : egraphToDot(e.graph, 4, e.calls),
          nodes: e.graph.nodes,
          edges: e.graph.edges,
          actors: e.actors,
          taint: e.taint,
          reportBy: e.reportBy,
          crosscheck: e.crosscheck,
          solver: e.solver,
          trimmed: e.trimmed,
          frames: e.calls.frames,
          nodeFrame: e.calls.nodeFrame,
          sites: e.calls.sites,
          reasons: e.reasons,
          importErrors: e.importErrors,
          ctuLoaded: e.ctuLoaded,
          ends: e.ends,
          dropped: e.dropped,
          coverage: e.coverage,
        }
      : {
          // Too large to load: only the node count is known.
          nodeCount: e.nodeCount,
          tooLarge: true,
          drawLimit: maxNodes,
          unloadedBytes: e.unloadedBytes,
          dot: '',
          nodes: [],
          edges: [],
          actors: [],
          reportBy: {},
          solver: e.solver,
          trimmed: e.trimmed,
          frames: [],
          nodeFrame: {},
          sites: [],
          reasons: {},
          importErrors: e.importErrors,
          ctuLoaded: [],
          ends: {},
          dropped: [],
        };

  const cfgFn = a.cfg;
  const cg = a.callGraph;
  return {
    file,
    fileName: path.basename(file),
    functionName: fn,
    functionIn: a.functionIn,
    cfg: cfgFn
      ? {
          signature: cfgFn.signature,
          blocks: cfgFn.blocks,
          dot: cfgToDot(cfgFn),
          dotWithLiveness: cfgToDot(cfgFn, { liveVars: a.liveVars, liveExprs: a.liveExprs, facts: a.facts }),
        }
      : undefined,
    liveness: { vars: a.liveVars ?? [], exprs: a.liveExprs ?? [], facts: a.facts },
    trees: a.trees.map((t) => ({ title: t.title, pairs: t.pairs, dot: pairsToDot(t, cfgFn), ...(t.incomplete ? { incomplete: true } : {}) })),
    ...(a.dataDeps ? { dataDeps: a.dataDeps } : {}),
    callGraph: {
      // Without the inside of libraries; `dotAll` has everything, when that is more.
      dot: callGraphToDot(cg.nodes, cg.edges, cg.focus, a.functions, cg.scope),
      dotAll: cg.hidden ? callGraphToDot(cg.nodes, cg.edges, cg.focus, a.functions) : undefined,
      hidden: cg.hidden,
      nodes: cg.nodes,
      edges: cg.edges,
    },
    functions: a.functions,
    // A TU opens on its reports: what the checkers found comes first, a function after.
    initialTab: opts.tab ?? (fn ? undefined : 'reports'),
    toolchain: panelToolchain(tc),
    alerts,
    changes,
    egraph,
    egraphUnavailable: a.egraphUnavailable,
    egraphOff: a.egraphOff,
    egraphDefault: settings().get<boolean>('generateExplodedGraph', false),
    defaultCheckers: root ? safeLoadOptions(root).defaults?.checkers : undefined,
    projectScan: projectScanModel(file, root, pathCheckers.extra),
    focusReport: opts.focusReport,
    pending: pending ? { since: view.run.since } : undefined,
    completes: !pending && view.sentPartial ? true : undefined,
    diagnostics: a.diagnostics,
    reports: a.reports,
    ...(tuFailure ? { tuFailure } : {}),
    stats: a.stats,
    printStates: a.printStates,
    pathCheckers: [...new Set([...pathCheckers.base, ...pathCheckers.extra])],
    catalog: await getCheckerCatalog(),
    options: await optionsModel(file),
    taintRules: await taintRulesModel(file),
    layout: extensionContext?.globalState.get<Record<string, unknown>>(LAYOUT_KEY),
    notes,
    focus: focusNote ? { tab: focusNote.view, key: focusNote.at! } : undefined,
    raw: Object.entries(a.runs).map(([name, res]) => ({
      name,
      command: `cd ${res.cwd} && ${res.args.join(' ')}`,
      exitCode: res.code,
      output: (res.stdout + res.stderr).slice(0, 200_000),
    })),
  };
}

// ---------------------------------------------------------------------------
// Reports of whole TUs: the TU view, the project run, the CSA Reports view
// ---------------------------------------------------------------------------

let reportsProvider: ReportsProvider | undefined;

/** What a TU run of `file` depends on besides the source (tuReports.ts runKey()). */
function tuRunKey(file: string, checkers: { base: string[]; extra: string[] }, fo: FileOptions): string {
  return runKey({ clang: readConfig(file).clangPath, checkers: [...checkers.base, ...checkers.extra], options: fo });
}

/** Where the checkers of a run of `file` come from: its own list, the project defaults, or the setting. */
function checkerSourceFor(file: string): CheckerSource {
  const root = rootFor(file);
  return root ? checkersOf(safeLoadOptions(root), root, file, readConfig(file).pathCheckers).source : 'setting';
}

/** `source`: where `checkers` came from, when they are the file's (not a value a comparison tries). */
function tuResult(file: string, res: RunResult, reports: BugReport[], checkers: { base: string[]; extra: string[] }, fo: FileOptions, timeMs: number, source?: CheckerSource): TuResult {
  return tuResultOf({ file, run: res, reports, checkers: checkers.base, checkersFrom: source, key: tuRunKey(file, checkers, fo), timeMs });
}

/** Keep the TU run of the panel in the reports file, and show it in the CSA Reports view. */
function recordTu(file: string, res: RunResult, reports: BugReport[], checkers: { base: string[]; extra: string[] }, fo: FileOptions, timeMs: number) {
  const root = rootFor(file);
  if (!root) {
    return;
  }
  try {
    storeTuResult(root, file, tuResult(file, res, reports, checkers, fo, timeMs, checkerSourceFor(file)));
    reportsProvider?.refresh();
  } catch (e) {
    output.appendLine(`Could not save the TU's reports: ${(e as Error).message}`);
  }
}

const SOURCE_FILE = /\.(c|cc|cp|cpp|cxx|c\+\+|m|mm|i|ii)$/i;

/** How many TUs a project run analyzes at once: csaInspector.projectJobs, else one per CPU. */
const jobsFor = () => Math.max(1, settings().get<number>('projectJobs', 0) || os.cpus().length);

/** Analyze every TU of compile_commands.json (or a part of it) with each file's checkers: the CSA Reports view. */
async function analyzeProjectCmd() {
  const active = vscode.window.activeTextEditor?.document.uri.fsPath;
  const cfg = readConfig(active);
  const cc = findCompileCommands(cfg);
  if (!cc) {
    await noCompileDb();
    return;
  }
  const root = rootFor(cc) ?? path.dirname(cc);
  const sources = [...new Set(readCompileCommands(cc).map((e) => path.resolve(e.directory, e.file)))].filter((f) => SOURCE_FILE.test(f));
  if (!sources.length) {
    vscode.window.showWarningMessage(`CSA Inspector: ${cc} has no C, C++ or Objective-C source to analyze.`);
    return;
  }
  const extra = defaultPathDebugCheckers(settings().get<boolean>('collectStats', true));
  const store = loadReports(root);
  const changed = sources.filter((f) => {
    const fo = fileOptionsFor(f);
    return !upToDate(store.files[fileKey(root, f)], sourceMtime(f), tuRunKey(f, { base: fo.checkers ?? cfg.pathCheckers, extra }, fo));
  });
  const folder = active ? path.dirname(active) : undefined;
  const under = folder ? sources.filter((f) => f.startsWith(folder + path.sep)) : [];
  // Which checkers each file runs with, said before the run: its own list, else the project defaults, else the setting.
  const opts = safeLoadOptions(root);
  const planOf = (fs: string[]) => projectCheckerPlan(opts, root, fs, cfg.pathCheckers);
  const always = extra.length ? ` + ${extra.join(', ')}` : '';
  // A file without a node budget (max-nodes 0) runs until the time limit stops it, and the end of the run waits for it.
  const limitMs = readConfig(sources[0]).tuTimeoutMs ?? 0;
  const slowOf = (f: string) => {
    const fo = effectiveOptions(opts, root, f);
    return slowSettings([...analyzerConfigFlags(fo.analyzerConfig), ...fo.cc1Args, ...cfg.extraArgs]);
  };
  const unbounded = sources.filter((f) => slowOf(f).noNodeLimit);
  type Pick = vscode.QuickPickItem & { files?: string[]; show?: 'checkers' | 'budget' };
  const scope = (label: string, description: string, fs: string[]): Pick => ({ label, description, detail: `Checkers: ${checkerPlanText(planOf(fs))}${always}`, files: fs });
  const items: Pick[] = [
    scope(`Every file (${sources.length})`, 'every TU of compile_commands.json', sources),
    ...(changed.length && changed.length < sources.length
      ? [scope(`New or changed files (${changed.length})`, 'not analyzed yet, or the source, checkers or options changed since', changed)]
      : []),
    ...(under.length && under.length < sources.length ? [scope(`Files under ${path.relative(root, folder!) || '.'} (${under.length})`, "the active editor's folder", under)] : []),
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    {
      label: '$(list-unordered) Show the checkers…',
      description: 'which checkers each file runs with',
      detail: "A file's own list (Checkers tab: Save for this file) wins, then the project defaults (Save for the project), then csaInspector.pathSensitiveCheckers. A preset changes nothing until it is saved.",
      show: 'checkers',
    },
    ...(unbounded.length
      ? [
          {
            label: `$(warning) ${unbounded.length} file${unbounded.length === 1 ? ' has' : 's have'} no node budget (max-nodes 0)`,
            description: unbounded.slice(0, 3).map((f) => path.relative(root, f)).join(', ') + (unbounded.length > 3 ? ', …' : ''),
            detail: limitMs
              ? `clang explores such a file until the time limit stops it (${durationText(limitMs)}, csaInspector.tuTimeoutSeconds), and the end of the scan waits for it. Pick this to open .vscode/csa-inspector.json, where its options are.`
              : 'clang explores such a file with no end: csaInspector.tuTimeoutSeconds is 0, so nothing stops it, and the scan waits for it. Pick this to open .vscode/csa-inspector.json, where its options are.',
            show: 'budget' as const,
          },
        ]
      : []),
  ];
  let pick: Pick | undefined;
  // Asked even with one choice: the count says how long it will take.
  for (;;) {
    pick = await vscode.window.showQuickPick(items, { placeHolder: `Analyze which TUs of ${path.relative(root, cc) || cc}? Each runs with its file's checkers, ${jobsFor()} at a time.`, matchOnDetail: true });
    if (!pick?.show) {
      break;
    }
    if (pick.show === 'budget') {
      await vscode.window.showTextDocument(vscode.Uri.file(optionsPath(root)), { preview: true, preserveFocus: true, viewColumn: vscode.ViewColumn.Beside });
    } else {
      await showCheckerPlan(planOf(sources), root, extra);
    }
  }
  if (!pick?.files) {
    return;
  }
  const files = pick.files;
  const plan = planOf(files);
  const planText = checkerPlanText(plan);
  const sourceOf = new Map(plan.flatMap((g) => g.files.map((f) => [f, g.source] as const)));
  // Every TU would load the ASTs of an index this clang can't read: offer the rebuild first.
  const tc = await getToolchain(files[0]);
  const ctu = await ctuCheck(files[0], fileOptionsFor(files[0]), tc);
  if (ctu?.stale) {
    const text = staleCtuText({ dir: ctu.dir, clangVersion: tc.clangVersion, stale: ctu.stale, loadErrors: 0, failedImports: 0 });
    const choice = await vscode.window.showWarningMessage(`CSA Inspector: ${text}`, 'Rebuild CTU index', 'Analyze anyway');
    if (choice === 'Rebuild CTU index') {
      await buildCtu();
    } else if (choice !== 'Analyze anyway') {
      return;
    }
  }
  const jobs = jobsFor();
  const r = getRunner(files[0]);
  const results: Record<string, TuResult> = {};
  let done = 0;
  let found = 0;
  let failed = 0;
  let started = 0;
  // The TUs clang is on now: the notification names the one the run waits for.
  const running = new Map<string, RunningTu>();
  // TUs the time limit stopped, and how long each TU took: said at the end.
  const stoppedAtLimit: string[] = [];
  const took: { file: string; ms: number }[] = [];
  let lastSave = 0;
  let saveTimer: NodeJS.Timeout | undefined;
  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    // Read again: the panel may have written a TU of its own meanwhile.
    const now = loadReports(root);
    Object.assign(now.files, results);
    saveReports(root, now);
    reportsProvider?.refresh();
    lastSave = Date.now();
  };
  // At most one write every 3 s, and none left waiting: a TU that ends right after a write is in the CSA Reports view 3 s later, not at the next TU's end.
  const saveSoon = () => {
    saveTimer ??= setTimeout(save, Math.max(0, 3000 - (Date.now() - lastSave)));
  };
  const abort = new AbortController();
  const t0 = Date.now();
  // Checkers of the lists this clang doesn't have: left out of every run, told once at the end.
  const leftOut = new Set<string>();
  output.appendLine(`[project] analyzing ${files.length} TU(s), ${jobs} at a time, with ${planText}${always}${limitMs ? `; time limit ${durationText(limitMs)} a TU` : '; no time limit'}`);
  const unboundedHere = unbounded.filter((f) => files.includes(f));
  if (unboundedHere.length) {
    output.appendLine(`[project] no node budget (max-nodes 0), so they run until ${limitMs ? 'the time limit' : 'clang is done'}: ${unboundedHere.map((f) => path.relative(root, f)).join(', ')}`);
  }
  for (const g of plan) {
    output.appendLine(`[project]   ${g.source === 'file' ? "a file's own list" : CHECKER_SOURCE_LABEL[g.source]}, ${g.files.length} file(s): ${g.checkers.join(', ') || '(none)'}`);
  }
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `CSA Inspector: analyzing ${files.length} TU${files.length === 1 ? '' : 's'} with ${planText}`, cancellable: true },
    async (progress, token) => {
      token.onCancellationRequested(() => abort.abort());
      const status = () =>
        projectProgressText({ done, total: files.length, found, failed, running: [...running.values()], queued: files.length - started, now: Date.now(), limitMs });
      // Between two TU ends the line still moves: how long the TU it waits for has run.
      const tick = setInterval(() => progress.report({ message: status() }), 5000);
      try {
        await eachParallel(
          files,
          jobs,
          async (f) => {
            const fo = fileOptionsFor(f);
            const checkers = { base: fo.checkers ?? cfg.pathCheckers, extra };
            const source = sourceOf.get(f);
            const start = Date.now();
            started++;
            running.set(f, { file: f, since: start, slow: slowOf(f).tags });
            let res: Awaited<ReturnType<typeof r.analyzeTu>>;
            try {
              res = await r.analyzeTu(f, fo, extra, abort.signal);
            } finally {
              running.delete(f);
            }
            if (res.aborted || abort.signal.aborted) {
              return;
            }
            res.leftOut?.forEach((c) => leftOut.add(c));
            const reports = tuReports(res.stderr, res.plist);
            const result = tuResult(f, res, reports, checkers, fo, Date.now() - start, source);
            results[fileKey(root, f)] = result;
            done++;
            found += reports.length;
            failed += result.error ? 1 : 0;
            took.push({ file: f, ms: Date.now() - start });
            if (res.timedOut) {
              stoppedAtLimit.push(f);
            }
            output.appendLine(`[project] ${path.relative(root, f)}: ${result.error ? `failed: ${result.error}` : `${reports.length} report(s)`} in ${((Date.now() - start) / 1000).toFixed(1)} s`);
            progress.report({ increment: 100 / files.length, message: status() });
            saveSoon();
          },
          abort.signal,
        );
      } finally {
        clearInterval(tick);
      }
    },
  );
  save();
  const slowest = took
    .filter((t) => t.ms >= 30_000)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 5);
  if (slowest.length) {
    output.appendLine(`[project] slowest: ${slowest.map((t) => `${path.relative(root, t.file)} ${durationText(t.ms)}${stoppedAtLimit.includes(t.file) ? ' (stopped at the time limit)' : ''}`).join(', ')}`);
  }
  noteAgentScope(); // what the next question is about: the project, until the cursor moves
  const secs = Math.round((Date.now() - t0) / 1000);
  const text = `CSA Inspector: ${abort.signal.aborted ? 'stopped after' : 'analyzed'} ${done} of ${files.length} TU${files.length === 1 ? '' : 's'} in ${secs} s with ${planText}: ${found} report${found === 1 ? '' : 's'}${failed ? `, ${failed} TU(s) failed (see the CSA Inspector output)` : ''}.${
    stoppedAtLimit.length
      ? ` The time limit (${durationText(limitMs)}) stopped ${stoppedAtLimit
          .slice(0, 3)
          .map((f) => path.basename(f))
          .join(', ')}${stoppedAtLimit.length > 3 ? ` and ${stoppedAtLimit.length - 3} more` : ''}${stoppedAtLimit.some((f) => slowOf(f).noNodeLimit) ? ': max-nodes 0 lets clang explore without end' : ''}.`
      : ''
  }`;
  if (leftOut.size) {
    const alert = leftOutAlert([...leftOut], (await getCheckerCatalog()).all.map((c) => c.name), tc.clangVersion);
    output.appendLine(`[project] ${alert.text}`);
    const fix = alert.actionLabel ?? 'Remove from the checker list';
    const pick = await vscode.window.showWarningMessage(`${text} ${alert.text}`, fix, 'Show reports');
    if (pick === fix && alert.checkerFix) {
      await fixCheckerLists(alert.checkerFix.remove, alert.checkerFix.add);
    } else if (pick) {
      await vscode.commands.executeCommand('csaInspector.reports.focus');
    }
    return;
  }
  const choice = await vscode.window.showInformationMessage(text, 'Show reports');
  if (choice) {
    await vscode.commands.executeCommand('csaInspector.reports.focus');
  }
}

/** What a project run uses, for the Checkers tab: this file's source, the shared list, the files with their own. */
function projectScanModel(file: string, root: string | undefined, extra: string[]): InspectorModel['projectScan'] {
  if (!root) {
    return undefined;
  }
  const opts = safeLoadOptions(root);
  const setting = readConfig(file).pathCheckers;
  const from = checkersOf(opts, root, file, setting).source;
  const shared = opts.defaults?.checkers ? { from: 'project' as const, checkers: opts.defaults.checkers } : { from: 'setting' as const, checkers: setting };
  const ownLists = Object.entries(opts.files ?? {})
    .filter(([, s]) => s.checkers)
    .map(([k]) => k)
    .sort();
  return { from, shared, ownLists, extra: extra.filter((c) => !shared.checkers.includes(c)) };
}

/** The checker lists of a project run, one row per list: its source, its files, every checker. Read-only; Escape goes back. */
async function showCheckerPlan(plan: CheckerGroup[], root: string, extra: string[]) {
  const rows: vscode.QuickPickItem[] = [];
  for (const g of plan) {
    rows.push({ label: g.source === 'file' ? "a file's own list" : CHECKER_SOURCE_LABEL[g.source], kind: vscode.QuickPickItemKind.Separator });
    const files = g.source === 'file' ? g.files.map((f) => path.relative(root, f)).join(', ') : `${g.files.length} file${g.files.length === 1 ? '' : 's'}`;
    rows.push({ label: `${g.checkers.length} checker${g.checkers.length === 1 ? '' : 's'}`, description: files, detail: g.checkers.join(', ') || '(none)' });
  }
  if (extra.length) {
    rows.push({ label: 'every file', kind: vscode.QuickPickItemKind.Separator }, { label: extra.join(', '), description: 'added to each run (csaInspector.collectStats)' });
  }
  rows.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: "$(info) clang's default checkers (core, unix, deadcode, …) run too", description: 'Escape goes back' });
  await vscode.window.showQuickPick(rows, { placeHolder: "The checkers of a project run. Change them in a file's Checkers tab: a preset applies once it is saved.", matchOnDescription: true, matchOnDetail: true });
}

/** Open the function a TU report's analysis starts in: from the CSA Reports view. */
async function inspectReportFunction(file: string, report: BugReport) {
  const name = report.entry ?? report.function;
  if (!name) {
    await inspect(vscode.Uri.file(file), undefined, { tab: 'reports' });
    return;
  }
  const r = getRunner(file);
  const fo = fileOptionsFor(file);
  const list = await r.listFunctions(file, fo);
  const fns = parseAnalyzedFunctions(list.stderr + '\n' + list.stdout);
  const hits = fns.includes(name) ? [name] : matchAnalyzerName(name, fns);
  const fn = hits.length === 1 ? hits[0] : hits.length > 1 ? await vscode.window.showQuickPick(hits, { placeHolder: `"${name}" is overloaded; pick one` }) : undefined;
  if (!fn) {
    if (!hits.length) {
      vscode.window.showWarningMessage(`CSA Inspector: ${path.basename(file)} has no function ${name} to analyze. Opening the whole TU.`);
      await inspect(vscode.Uri.file(file), undefined, { tab: 'reports' });
    }
    return;
  }
  await inspect(vscode.Uri.file(file), fn, { tab: 'reports', focusReport: { line: report.line, column: report.column, checker: report.checker } });
}

function registerReportsView(context: vscode.ExtensionContext) {
  reportsProvider = new ReportsProvider(() => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath));
  const view = vscode.window.createTreeView('csaInspector.reports', { treeDataProvider: reportsProvider, showCollapseAll: true });
  reportsProvider.view = view;
  reportsProvider.refresh();
  const tuFile = (n: ReportsNode) => (n.kind === 'checker' ? undefined : path.join(n.root, n.key));
  context.subscriptions.push(
    view,
    vscode.commands.registerCommand('csaInspector.reports.reveal', async (n: ReportsNode) => {
      if (n?.kind !== 'report') {
        return;
      }
      const doc = await vscode.workspace.openTextDocument(reportFile(n));
      const pos = new vscode.Position(Math.max(0, n.report.line - 1), Math.max(0, n.report.column - 1));
      await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(pos, pos), preserveFocus: true });
    }),
    vscode.commands.registerCommand('csaInspector.reports.inspect', async (n: ReportsNode) => {
      if (n?.kind !== 'report') {
        return;
      }
      warnIfStale();
      await ensureClang();
      await inspectReportFunction(tuFile(n)!, n.report);
    }),
    vscode.commands.registerCommand('csaInspector.reports.openTu', async (n: ReportsNode) => {
      const f = n && tuFile(n);
      if (!f) {
        return;
      }
      warnIfStale();
      await ensureClang();
      await inspect(vscode.Uri.file(f), undefined, { tab: 'reports' });
    }),
    vscode.commands.registerCommand('csaInspector.reports.groupBy', async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'By file', value: 'file' as const },
          { label: 'By checker', value: 'checker' as const },
        ],
        { placeHolder: 'Group the reports' },
      );
      if (pick && reportsProvider) {
        reportsProvider.groupBy = pick.value;
        reportsProvider.refresh();
      }
    }),
    vscode.commands.registerCommand('csaInspector.reports.filter', async () => {
      if (!reportsProvider) {
        return;
      }
      const by = new Map<string, number>();
      for (const { store } of reportsProvider.stores()) {
        for (const [c, n] of summarizeStore(store).byChecker) {
          by.set(c, (by.get(c) ?? 0) + n);
        }
      }
      const picks = await vscode.window.showQuickPick(
        [...by].map(([c, n]) => ({ label: c, description: String(n), picked: reportsProvider!.checkerFilter.includes(c) })),
        { canPickMany: true, placeHolder: 'Show the reports of these checkers (none ticked: all)' },
      );
      if (picks) {
        reportsProvider.checkerFilter = picks.map((p) => p.label);
        reportsProvider.refresh();
      }
    }),
    vscode.commands.registerCommand('csaInspector.reports.clear', async () => {
      const yes = await vscode.window.showWarningMessage('CSA Inspector: forget the reports of every TU analyzed in this workspace?', { modal: true }, 'Clear');
      if (yes) {
        for (const f of vscode.workspace.workspaceFolders ?? []) {
          saveReports(f.uri.fsPath, { version: 1, files: {} });
        }
        reportsProvider?.refresh();
      }
    }),
    vscode.commands.registerCommand('csaInspector.reports.refresh', () => reportsProvider?.refresh()),
  );
}

function publishDiagnostics(
  uri: vscode.Uri,
  cwd: string,
  reports: BugReport[],
  stats: ReturnType<typeof parseStats>,
) {
  const byFile = new Map<string, vscode.Diagnostic[]>();
  const push = (file: string, d: vscode.Diagnostic) => {
    const f = path.resolve(cwd, file);
    if (!byFile.has(f)) {
      byFile.set(f, []);
    }
    byFile.get(f)!.push(d);
  };
  const pos = (line: number, col: number) => new vscode.Position(Math.max(0, line - 1), Math.max(0, col - 1));
  for (const rep of reports) {
    const p = pos(rep.line, rep.column);
    const diag = new vscode.Diagnostic(
      new vscode.Range(p, p.translate(0, 1)),
      rep.message,
      rep.checker?.startsWith('debug.') ? vscode.DiagnosticSeverity.Information : vscode.DiagnosticSeverity.Warning,
    );
    diag.source = rep.checker ? `CSA ${rep.checker}` : 'CSA';
    // The bug path, step by step, shows up under the warning in the Problems view.
    diag.relatedInformation = rep.path.map(
      (n, i) =>
        new vscode.DiagnosticRelatedInformation(
          new vscode.Location(vscode.Uri.file(path.resolve(cwd, n.file)), pos(n.line, n.column)),
          `${i + 1}. ${n.message}`,
        ),
    );
    push(rep.file, diag);
  }
  for (const st of stats) {
    for (const sp of st.sinkPoints) {
      const p = pos(sp.line, sp.column);
      const diag = new vscode.Diagnostic(
        new vscode.Range(p, p.translate(0, 1)),
        `The analyzer stopped exploring ${st.function} here: block visit limit (-analyzer-max-loop) reached (debug.Stats)`,
        vscode.DiagnosticSeverity.Information,
      );
      diag.source = 'CSA debug.Stats';
      push(sp.file, diag);
    }
  }
  diagnostics.clear();
  for (const [f, list] of byFile) {
    diagnostics.set(vscode.Uri.file(f), list);
  }
}

async function saveOptionsFromPanel(scope: 'file' | 'defaults', set: OptionSet, rerun: boolean) {
  if (!last) {
    return;
  }
  const root = rootFor(last.uri.fsPath);
  if (!root) {
    vscode.window.showWarningMessage('CSA Inspector: open a folder to save analyzer options.');
    return;
  }
  const opts = safeLoadOptions(root);
  const cleaned = cleanOptionSet(set);
  if (scope === 'defaults') {
    if (cleaned) {
      opts.defaults = cleaned;
    } else {
      delete opts.defaults;
    }
  } else {
    const key = fileKey(root, last.uri.fsPath);
    opts.files = opts.files ?? {};
    if (cleaned) {
      opts.files[key] = cleaned;
    } else {
      delete opts.files[key];
    }
  }
  saveOptions(root, opts);
  if (rerun) {
    await inspect(last.uri, last.fn, { rerun: true });
  } else {
    InspectorPanel.current?.setOptions(await optionsModel(last.uri.fsPath));
  }
}

/**
 * Export setup…: the options in effect for a scope, written to a file someone
 * else can import. `set` is the Options tab's form for that scope (unsaved
 * edits too); without it, the saved options. For a file, the project defaults
 * are underneath.
 */
async function exportSetup(scope: 'file' | 'defaults' = 'file', set?: OptionSet) {
  if (!last) {
    return;
  }
  const file = last.uri.fsPath;
  const root = rootFor(file);
  const opts = root ? safeLoadOptions(root) : {};
  const key = root ? fileKey(root, file) : undefined;
  // The form sends every field, empty ones too: an empty checker list must not hide the defaults'.
  const own = cleanOptionSet(set ?? (scope === 'defaults' ? opts.defaults : key ? opts.files?.[key] : undefined) ?? {});
  const merged: OptionSet = scope === 'defaults' ? mergeOptionSets(own) : mergeOptionSets(opts.defaults, own);
  if (!merged.checkers?.length) {
    // The run's checkers come from the setting then: part of the setup when the user changed it.
    const s = settings().inspect<string[]>('pathSensitiveCheckers');
    const mine = s?.workspaceFolderValue ?? s?.workspaceValue ?? s?.globalValue;
    if (mine?.length) {
      merged.checkers = [...mine];
    }
  }
  const { setup, leftOut } = makeSetup(merged, (await getToolchain(file)).clangVersion);
  if (!Object.keys(setup.options).length) {
    vscode.window.showInformationMessage(
      `CSA Inspector: no options are set ${scope === 'defaults' ? 'in the project defaults' : 'for this file'}, so there is nothing to export.`,
    );
    return;
  }
  const target = await vscode.window.showSaveDialog({
    title: 'Export option setup',
    saveLabel: 'Export',
    defaultUri: vscode.Uri.file(path.join(root ?? path.dirname(file), 'csa-setup.json')),
    filters: { JSON: ['json'] },
  });
  if (!target) {
    return;
  }
  try {
    fs.writeFileSync(target.fsPath, JSON.stringify(setup, null, 2) + '\n');
  } catch (e) {
    vscode.window.showErrorMessage(`CSA Inspector: can't write ${target.fsPath}: ${(e as Error).message}`);
    return;
  }
  vscode.window.showInformationMessage(
    `CSA Inspector: exported ${describeOptionSet(setup.options)} to ${target.fsPath}.` +
      (leftOut.length ? ` Left out: ${leftOut.join(', ')} (this project's own).` : ''),
  );
}

/**
 * Import setup…: load a setup file into the Options tab's form, for this file
 * or the project defaults. Nothing is saved: the form shows it as unsaved.
 */
async function importSetup(scope?: 'file' | 'defaults') {
  if (!last) {
    return;
  }
  const file = last.uri.fsPath;
  const root = rootFor(file);
  if (!root) {
    vscode.window.showWarningMessage('CSA Inspector: open a folder to save analyzer options.');
    return;
  }
  const picked = await vscode.window.showOpenDialog({
    title: 'Import option setup',
    openLabel: 'Import',
    canSelectMany: false,
    defaultUri: vscode.Uri.file(root),
    filters: { JSON: ['json'] },
  });
  if (!picked?.length) {
    return;
  }
  const from = picked[0].fsPath;
  let parsed: ReturnType<typeof parseSetup>;
  try {
    parsed = parseSetup(fs.readFileSync(from, 'utf8'));
  } catch (e) {
    parsed = { error: (e as Error).message };
  }
  if ('error' in parsed) {
    vscode.window.showErrorMessage(`CSA Inspector: ${path.basename(from)} is not an option setup: ${parsed.error}.`);
    return;
  }
  const key = fileKey(root, file);
  const what = describeOptionSet(parsed.options);
  const choices: (vscode.QuickPickItem & { scope: 'file' | 'defaults' })[] = [
    { label: 'Project defaults', description: 'every file of this project', scope: 'defaults' },
    { label: 'This file', description: key, scope: 'file' },
  ];
  const to = await vscode.window.showQuickPick(scope === 'file' ? choices.reverse() : choices, {
    title: `Import ${path.basename(from)} (${what})`,
    placeHolder: 'Use the setup for',
  });
  if (!to) {
    return;
  }
  const opts = safeLoadOptions(root);
  const [available, catalog] = await Promise.all([getConfigHelp(), getCheckerCatalog()]);
  const fit = fitSetup(parsed.options, to.scope === 'defaults' ? opts.defaults : opts.files?.[key], {
    options: available.map((a) => a.name),
    checkers: catalog.all.map((c) => c.name),
  });
  const panel = InspectorPanel.current;
  panel?.showTab('options');
  panel?.send({
    type: 'setupImported',
    scope: to.scope,
    set: fit.set,
    name: path.basename(from),
    what: describeOptionSet(fit.set),
    clang: parsed.clang,
    unknown: [...fit.unknownOptions, ...fit.unknownCheckers],
    kept: fit.kept,
  });
}

/** Change some fields of this file's option set, keeping the rest. */
async function patchFileOptions(file: string, patch: Partial<OptionSet>) {
  const root = rootFor(file);
  if (!root) {
    vscode.window.showWarningMessage('CSA Inspector: open a folder to save analyzer options.');
    return;
  }
  const opts = safeLoadOptions(root);
  const key = fileKey(root, file);
  const next: OptionSet = { ...(opts.files?.[key] ?? {}) };
  for (const [k, v] of Object.entries(patch) as [keyof OptionSet, unknown][]) {
    if (v === undefined) {
      delete next[k];
    } else {
      (next as Record<string, unknown>)[k] = v;
    }
  }
  const cleaned = cleanOptionSet(next);
  opts.files = opts.files ?? {};
  if (cleaned) {
    opts.files[key] = cleaned;
  } else {
    delete opts.files[key];
  }
  saveOptions(root, opts);
}

function safeLoadNotes(root: string): Note[] {
  try {
    return loadNotes(root);
  } catch (e) {
    vscode.window.showErrorMessage(`CSA Inspector: could not read ${notesPath(root)}: ${(e as Error).message}`);
    return [];
  }
}

/** Every note of the workspace, placed on the views on screen. */
function currentNotes(): NoteState[] {
  return noteContext ? resolveNotes(safeLoadNotes(noteContext.root), noteContext) : [];
}

function sendNotes() {
  InspectorPanel.current?.send({ type: 'notes', notes: currentNotes() });
}

/** Change the notes file and send the result to the panel. */
function updateNotes(change: (notes: Note[]) => Note[]) {
  if (!noteContext) {
    vscode.window.showWarningMessage('CSA Inspector: open a folder to keep notes (they are saved in .vscode/csa-inspector-notes.json).');
    return;
  }
  let notes: Note[];
  try {
    notes = loadNotes(noteContext.root);
  } catch (e) {
    // Don't write over a file the user is editing by hand.
    vscode.window.showErrorMessage(`CSA Inspector: fix ${notesPath(noteContext.root)} first: ${(e as Error).message}`);
    return;
  }
  saveNotes(noteContext.root, change(notes));
  sendNotes();
}

/** Open the file and function of a note, on its tab, with its node selected. */
async function openNote(id: string) {
  const ctx = noteContext;
  const note = ctx && currentNotes().find((n) => n.id === id);
  if (!ctx || !note) {
    return;
  }
  if (note.status !== 'elsewhere') {
    InspectorPanel.current?.send({ type: 'focus', tab: note.view, key: note.at });
    return;
  }
  const uri = vscode.Uri.file(path.join(ctx.root, note.file));
  const fn = note.view === 'callgraph' ? (last?.uri.fsPath === uri.fsPath ? last.fn : undefined) : note.function;
  await inspect(uri, fn, { tab: note.view, focusNote: id });
}

let compareRunning = false;

/**
 * Options tab, "Compare values": run the current function once per value of one
 * option, with the file's other options, and show the runs side by side.
 */
async function compareOption(option: string, values: string[]) {
  const panel = InspectorPanel.current;
  if (!panel || compareRunning) {
    return;
  }
  if (!last?.fn) {
    panel.send({ type: 'compareResult', error: 'Open a function first: a comparison runs one function.' });
    return;
  }
  const { uri, fn } = last;
  const file = uri.fsPath;
  const pc = pathCheckersFor(file);
  compareRunning = true;
  try {
    panel.send({ type: 'compareProgress', option, done: 0, total: values.length });
    const result = await compareOptionValues({
      runner: getRunner(file),
      file,
      functionName: fn,
      fileOptions: fileOptionsFor(file),
      checkers: [...pc.base, ...pc.extra],
      option,
      values,
      onProgress: (done, total) => panel.send({ type: 'compareProgress', option, done, total }),
    });
    for (const r of result.rows) {
      output.appendLine(
        `[compare ${path.basename(file)} :: ${fn}] ${optionText(option, r.value)}${r.current ? ' (current)' : ''}: ` +
          `${r.nodes ?? '?'} nodes, ${r.sinks ?? '?'} sinks, ${r.reports.length} reports, ` +
          `${r.limits?.length ? 'hit ' + r.limits.join(', ') : 'within budget'}, ${r.ms ?? '?'} ms` +
          (r.error ? `, error: ${r.error}` : ''),
      );
    }
    panel.send({ type: 'compareResult', result });
  } catch (e) {
    panel.send({ type: 'compareResult', error: (e as Error).message });
  } finally {
    compareRunning = false;
  }
}

/** A whole-TU or project comparison running now: Cancel in the panel stops it. */
let scopeAbort: AbortController | undefined;

/** The checkers of a preset of this clang, with the debug checkers the file has chosen. */
async function presetCheckers(id: string, fo: FileOptions, file: string): Promise<string[] | undefined> {
  const preset = (await getCheckerCatalog()).presets.find((p) => p.id === id);
  if (!preset) {
    return undefined;
  }
  const own = (fo.checkers ?? readConfig(file).pathCheckers).filter((c) => c.startsWith('debug.'));
  return [...new Set([...preset.checkers, ...own])];
}

/** A file's options with `option` set to `value` (a checker preset: its checkers). */
async function withValue(fo: FileOptions, file: string, option: string, value: string): Promise<FileOptions> {
  if (option === CHECKER_PRESET_OPTION) {
    return { ...fo, checkers: (await presetCheckers(value, fo, file)) ?? fo.checkers };
  }
  return { ...fo, analyzerConfig: { ...fo.analyzerConfig, [option]: value } };
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Options tab, "Compare values" on a whole TU or on the project: each value is a
 * whole-TU run (every function, no exploded graph) of each file, lined up with the
 * files' runs with their saved options. A project comparison asks which TUs, says
 * how many runs that is, and refuses past csaInspector.compareMaxRuns.
 */
async function compareOnScope(scope: 'tu' | 'project', option: string, rawValues: string[]) {
  const panel = InspectorPanel.current;
  if (!panel || compareRunning) {
    return;
  }
  const fail = (error: string) => panel.send({ type: 'scopeCompareResult', error });
  const values = cleanValues(rawValues);
  if (!values.length) {
    fail('Choose at least one value.');
    return;
  }
  const active = last?.uri.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
  const cfg = readConfig(active);
  let files: string[];
  let root: string | undefined;
  if (scope === 'tu') {
    if (!last) {
      fail('Open a file first: a TU comparison runs every function of it.');
      return;
    }
    files = [last.uri.fsPath];
    root = rootFor(files[0]) ?? path.dirname(files[0]);
  } else {
    const cc = findCompileCommands(cfg);
    if (!cc) {
      fail('No compile_commands.json: a project comparison runs the TUs listed there.');
      await noCompileDb();
      return;
    }
    root = rootFor(cc) ?? path.dirname(cc);
    files = [...new Set(readCompileCommands(cc).map((e) => path.resolve(e.directory, e.file)))].filter((f) => SOURCE_FILE.test(f));
    if (!files.length) {
      fail(`${cc} lists no C, C++ or Objective-C source.`);
      return;
    }
  }
  const extra = ['debug.Stats'];
  const store = loadReports(root);
  const keyOf = (f: string) => {
    const fo = fileOptionsFor(f);
    return tuRunKey(f, { base: fo.checkers ?? readConfig(f).pathCheckers, extra }, fo);
  };
  // A saved run is the baseline only with its CFG block counts: the values' runs have them.
  const savedBaseline = (f: string) => {
    const r = store.files[fileKey(root!, f)];
    return r && r.blocks && upToDate(r, sourceMtime(f), keyOf(f)) ? r : undefined;
  };

  // What each file runs with now: its saved value, else clang's default (debug.ConfigDumper, once).
  let clangDefault: string | undefined;
  if (option !== CHECKER_PRESET_OPTION) {
    const fo0 = fileOptionsFor(files[0]);
    const { [option]: _own, ...others } = fo0.analyzerConfig;
    const dump = await getRunner(files[0]).runDebugChecker(files[0], 'debug.ConfigDumper', undefined, { ...fo0, analyzerConfig: others });
    clangDefault = parseConfigDump(dump.stdout + '\n' + dump.stderr)[option] ?? flagOption(option)?.defaultValue;
  }
  const presets = option === CHECKER_PRESET_OPTION ? (await getCheckerCatalog()).presets : [];
  const effective = (f: string): string | undefined => {
    const fo = fileOptionsFor(f);
    if (option === CHECKER_PRESET_OPTION) {
      const mine = (fo.checkers ?? readConfig(f).pathCheckers).filter((c) => !c.startsWith('debug.'));
      return presets.find((p) => sameSet(p.checkers, mine))?.id;
    }
    return fo.analyzerConfig[option] ?? clangDefault;
  };

  const jobs = jobsFor();
  const maxRuns = Math.max(1, settings().get<number>('compareMaxRuns', 200));
  const plan = (fs2: string[]) => planCompare({ option, values, files: fs2, effective, savedBaseline, jobs });
  const minutes = (ms?: number) => (ms === undefined ? 'time unknown' : ms < 60_000 ? `about ${Math.max(1, Math.round(ms / 1000))} s` : `about ${Math.round(ms / 60_000)} min`);
  const planText = (p: ReturnType<typeof plan>) =>
    `${p.runs} clang run${p.runs === 1 ? '' : 's'}${p.baselineRuns < p.files ? ` (${p.files - p.baselineRuns} baseline${p.files - p.baselineRuns === 1 ? '' : 's'} saved)` : ''}, ${minutes(p.estimateMs)}`;

  if (scope === 'project') {
    const folder = active ? path.dirname(active) : undefined;
    const under = folder ? files.filter((f) => f.startsWith(folder + path.sep)) : [];
    const saved = files.filter((f) => store.files[fileKey(root!, f)]);
    // As many TUs as fit the limit with every value, spread over the project.
    const perFile = values.length + 1;
    const sampleN = Math.max(1, Math.min(files.length, Math.floor(maxRuns / perFile), 50));
    const sample = sampleFiles(files, sampleN);
    type Pick = vscode.QuickPickItem & { files: string[] };
    const cands: Omit<Pick, 'description'>[] = [
      ...(under.length && under.length < files.length ? [{ label: `TUs under ${path.relative(root, folder!) || '.'} (${under.length})`, files: under }] : []),
      ...(sample.length < files.length ? [{ label: `A sample of ${sample.length} TUs across the project`, files: sample }] : []),
      ...(saved.length && saved.length < files.length ? [{ label: `TUs with saved reports (${saved.length})`, files: saved }] : []),
      { label: `Every TU (${files.length})`, files },
    ];
    const items: Pick[] = cands.map((c) => {
      const p = plan(c.files);
      return { ...c, description: planText(p) + (p.runs > maxRuns ? ` · over the limit of ${maxRuns}` : '') };
    });
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: `Compare ${optionLabel(option)} = ${values.join(', ')} on which TUs? Each value is a whole-TU run of each file, ${jobs} at a time.`,
    });
    if (!pick) {
      fail('');
      return;
    }
    const p = plan(pick.files);
    if (p.runs > maxRuns) {
      fail(`${pick.label}: ${planText(p)}, more than csaInspector.compareMaxRuns (${maxRuns}). Pick fewer TUs, fewer values, or raise the setting.`);
      return;
    }
    files = pick.files;
  }

  const p = plan(files);
  const label = scope === 'tu' ? path.basename(files[0]) : `${files.length} TU${files.length === 1 ? '' : 's'}`;
  compareRunning = true;
  scopeAbort = new AbortController();
  const abort = scopeAbort;
  const fresh: Record<string, TuResult> = {};
  // The TU's checkers, for the panel to count (and list on request); the project's are each file's own.
  const checkers = option !== CHECKER_PRESET_OPTION && scope === 'tu' ? (fileOptionsFor(files[0]).checkers ?? cfg.pathCheckers) : undefined;
  let result: ScopeCompareResult | undefined;
  try {
    panel.send({ type: 'scopeCompareProgress', done: 0, total: p.runs, label, plan: planText(p) });
    output.appendLine(`[compare ${label}] ${optionLabel(option)}: ${values.join(', ')}; ${planText(p)}`);
    const run = () =>
      compareScope({
        scope,
        option,
        values,
        files,
        root: root!,
        effective,
        savedBaseline,
        jobs,
        signal: abort.signal,
        checkers,
        onBaseline: (f, r) => {
          fresh[fileKey(root!, f)] = r;
        },
        runTu: async (f, value, signal) => {
          const fo = fileOptionsFor(f);
          const runFo = value === undefined ? fo : await withValue(fo, f, option, value);
          const start = Date.now();
          const res = await getRunner(f).analyzeTu(f, runFo, extra, signal);
          if (res.aborted || signal?.aborted) {
            return undefined;
          }
          const reports = tuReports(res.stderr, res.plist);
          const checkers = { base: runFo.checkers ?? readConfig(f).pathCheckers, extra };
          // A checker preset tried here is not where the file's checkers come from.
          const r = tuResult(f, res, reports, checkers, runFo, Date.now() - start, value === undefined || option !== CHECKER_PRESET_OPTION ? checkerSourceFor(f) : undefined);
          output.appendLine(
            `[compare ${path.relative(root!, f)}] ${value === undefined ? 'baseline' : optionLabel(option) + '=' + value}: ${r.error ? 'failed: ' + r.error : `${reports.length} report(s)`}, ${((Date.now() - start) / 1000).toFixed(1)} s`,
          );
          return r;
        },
        onProgress: (done, total, f) => panel.send({ type: 'scopeCompareProgress', done, total, label, file: path.relative(root!, f) }),
      });
    result =
      scope === 'project'
        ? await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `CSA Inspector: comparing ${optionLabel(option)} on ${label}`, cancellable: true },
            async (_progress, token) => {
              token.onCancellationRequested(() => abort.abort());
              return run();
            },
          )
        : await run();
    for (const row of result.rows) {
      output.appendLine(`[compare ${label}] ${describeRow(row)}`);
    }
    try {
      keepComparison(root, result);
    } catch (e) {
      output.appendLine(`Could not keep the comparison: ${(e as Error).message}`);
    }
    panel.send({ type: 'scopeCompareResult', result });
  } catch (e) {
    fail((e as Error).message);
  } finally {
    // Baselines that were run are the files' saved runs now: Analyze Project and the next comparison skip them.
    if (Object.keys(fresh).length) {
      const now = loadReports(root);
      Object.assign(now.files, fresh);
      saveReports(root, now);
      reportsProvider?.refresh();
    }
    compareRunning = false;
    scopeAbort = undefined;
  }
}

/** The name of an option as the panel shows it. */
function optionLabel(option: string): string {
  return option === CHECKER_PRESET_OPTION ? 'checker preset' : option;
}

/** "Use for the project": save a value of a comparison in the project defaults (a preset: its checkers). */
async function setDefaultOption(option: string, value: string) {
  const file = last?.uri.fsPath;
  const root = file ? rootFor(file) : undefined;
  if (!file || !root) {
    vscode.window.showWarningMessage('CSA Inspector: open a folder to save analyzer options.');
    return;
  }
  const opts = safeLoadOptions(root);
  const d: OptionSet = { ...(opts.defaults ?? {}) };
  if (option === CHECKER_PRESET_OPTION) {
    const checkers = await presetCheckers(value, fileOptionsFor(file), file);
    if (!checkers) {
      return;
    }
    d.checkers = checkers;
  } else {
    d.analyzerConfig = { ...(d.analyzerConfig ?? {}), [option]: value };
  }
  const cleaned = cleanOptionSet(d);
  if (cleaned) {
    opts.defaults = cleaned;
  }
  saveOptions(root, opts);
  vscode.window.showInformationMessage(`CSA Inspector: ${option === CHECKER_PRESET_OPTION ? `checker preset ${value}` : optionText(option, value)} saved in the project defaults. A file's own options still win.`);
  InspectorPanel.current?.setOptions(await optionsModel(file));
}

/** Set one analyzer-config option for the current file and re-run. */
async function setFileOptions(values: Record<string, string>, tab?: string) {
  if (!last) {
    return;
  }
  const file = last.uri.fsPath;
  const root = rootFor(file);
  const current = root ? safeLoadOptions(root).files?.[fileKey(root, file)]?.analyzerConfig ?? {} : {};
  await patchFileOptions(file, { analyzerConfig: { ...current, ...values } });
  await inspect(last.uri, last.fn, { rerun: true, tab });
}

/** Run one debug checker on the current function on top of the path-sensitive checkers. */
async function runDebugCheckerOnce(checker: string) {
  const panel = InspectorPanel.current;
  if (!last || !checker || !panel) {
    return;
  }
  const file = last.uri.fsPath;
  const cov = coverageFor(checker);
  if (cov.coverage === 'replaced') {
    panel.showTab(cov.tab ?? 'cfg');
    return;
  }
  if (cov.coverage === 'none') {
    return;
  }
  panel.send({ type: 'debugRunning', checker });
  const r = getRunner(file);
  const fo = fileOptionsFor(file);
  const res =
    cov.coverage === 'view' || cov.coverage === 'options'
      ? await r.runDebugChecker(file, checker, cov.coverage === 'options' ? undefined : last.fn, fo)
      : await r.runWithPathCheckers(file, [checker], cov.config ?? {}, last.fn, fo);
  output.appendLine(`[${checker}] (exit ${res.code}) cd ${res.cwd} && ${res.args.join(' ')}`);
  const text = res.stdout + '\n' + res.stderr;
  // Only this checker's reports: the path checkers' own reports are already in the Reports tab.
  const reports = groupReports(parseClangDiagnostics(res.stderr)).filter((x) => x.checker === checker);
  panel.send({
    type: 'debugResult',
    result: {
      checker,
      functionName: last.fn,
      command: `cd ${res.cwd} && ${res.args.join(' ')}`,
      exitCode: res.code,
      reports,
      trace: cov.coverage === 'trace' ? parseTrace(checker, text).slice(0, 20000) : undefined,
      output: text.slice(0, 300_000),
    },
  });
}

/**
 * What clang's Z3 crosscheck does with the report at a node of the graph on
 * screen: the function is analyzed again without and with the crosscheck.
 */
async function z3Check(node: string) {
  const panel = InspectorPanel.current;
  const run = shownGraph;
  if (!panel) {
    return;
  }
  const failed = (error: string) => panel.send({ type: 'z3Result', result: { node, verdict: 'failed', runs: [{ name: 'z3', config: {}, error }] } });
  if (!run || !run.reportNodes.nodes.some((n) => n.id === node)) {
    // The page asks about a graph that is not the last one built (a run in between failed, or gave no graph).
    failed('this graph is not the latest run: re-run, then check again');
    return;
  }
  panel.send({ type: 'z3Running', node });
  const help = await getConfigHelp();
  const defaults = Object.fromEntries(help.filter((o) => [Z3_TIMEOUT, Z3_RLIMIT, Z3_EQCLASS].includes(o.name)).map((o) => [o.name, String(o.defaultValue ?? '').replace(/'/g, '')]));
  try {
    const result = await checkWithZ3({
      runner: getRunner(run.file),
      file: run.file,
      functionName: run.fn,
      fileOptions: run.fileOptions,
      extraCheckers: run.extraCheckers,
      graph: run.reportNodes,
      node,
      reports: run.reports,
      shown: run.result,
      resolve: (f) => path.resolve(run.cwd, f),
      defaults,
      onRun: (name, res) => output.appendLine(`[Z3 crosscheck: ${name}] (exit ${res.code}) cd ${res.cwd} && ${res.args.join(' ')}`),
    });
    panel.send({ type: 'z3Result', result });
  } catch (e) {
    failed(String((e as Error)?.message ?? e));
  }
}

/**
 * Exploded graph tab, "Constraint solver": explore the function on screen once more with
 * the other solver (Z3 as the solver for a range solver's graph, and the other
 * way round), and show where the two runs part.
 */
async function compareSolversOnScreen() {
  const panel = InspectorPanel.current;
  const run = shownGraph;
  if (!panel || solverRun) {
    return;
  }
  const failed = (error: string) => panel.send({ type: 'solverResult', error });
  if (!run || run.file !== last?.uri.fsPath || run.fn !== last.fn) {
    // The page asks about a graph that is not the last one built (a run in between failed, or gave no graph).
    failed('this graph is not the latest run: re-run, then compare again');
    return;
  }
  if (!run.dotPath) {
    failed('only the paths to reports are on screen: turn that off, then compare again');
    return;
  }
  const tc = await getToolchain(run.file);
  if (!tc.z3Solver) {
    failed(NO_Z3_TEXT);
    return;
  }
  if (solverRun || shownGraph !== run) {
    return;
  }
  const abort = new AbortController();
  solverRun = abort;
  const name = (s: Solver) => (s === 'z3' ? 'Z3 solver' : 'range solver');
  const tag = `[solvers ${path.basename(run.file)} :: ${run.fn}]`;
  panel.send({ type: 'solverRunning', solver: run.solver === 'z3' ? 'range' : 'z3' });
  try {
    const result = await compareSolvers({
      runner: getRunner(run.file),
      file: run.file,
      functionName: run.fn,
      fileOptions: run.fileOptions,
      extraCheckers: run.extraCheckers,
      shown: { dotPath: run.dotPath, stderr: run.result.stderr, solver: run.solver },
      z3Flag: tc.z3Solver,
      maxBytes: EGRAPH_MAX_BYTES,
      timeoutMs: readConfig(run.file).timeoutMs,
      signal: abort.signal,
      onRun: (solver, res) => output.appendLine(`${tag} ${name(solver)} (exit ${res.code}) cd ${res.cwd} && ${res.args.join(' ')}`),
    });
    for (const s of ['range', 'z3'] as const) {
      const r = result.runs[s];
      output.appendLine(
        `${tag} ${name(s)}${s === result.shown ? ' (on screen)' : ''}: ${r.nodes} nodes, ${r.own} only this solver's, ` +
          `${r.reports.length} report${r.reports.length === 1 ? '' : 's'}, ${r.ms ?? '?'} ms` +
          (r.limits.length ? `, hit ${r.limits.join(', ')}` : ''),
      );
    }
    for (const p of result.parts) {
      output.appendLine(`${tag} only the ${name(p.by)} goes on at ${p.head}${p.point.location ? ` (line ${p.point.location.line})` : ''}${p.asked ? `: Z3 was asked ${p.asked.value}` : ''}`);
    }
    if (shownGraph === run) {
      panel.send({ type: 'solverResult', result });
    }
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    output.appendLine(`${tag} ${message}`);
    // A graph that was replaced has a new page state: nothing there waits for this run.
    if (shownGraph === run) {
      panel.send(message === 'cancelled' ? { type: 'solverResult', cancelled: true } : { type: 'solverResult', error: message });
    }
  } finally {
    if (solverRun === abort) {
      solverRun = undefined;
    }
  }
}

/**
 * Explore the current file with this solver from now on (its -cc1 flags get or
 * lose -analyzer-constraints), and re-run. `compare`: then compare the new graph
 * with the other solver's, as the one before was.
 */
async function setSolver(solver: Solver, compare: boolean) {
  const panel = InspectorPanel.current;
  if (!last || !panel) {
    return;
  }
  const { uri, fn } = last;
  const file = uri.fsPath;
  const root = rootFor(file);
  const tc = await getToolchain(file);
  if (solver === 'z3' && !tc.z3Solver) {
    panel.send({ type: 'solverResult', error: NO_Z3_TEXT });
    return;
  }
  const opts = root ? safeLoadOptions(root) : {};
  const own = (root && opts.files?.[fileKey(root, file)]?.cc1Args) || [];
  const rest = withSolver(own);
  // What the run's other flags leave the solver at: the project defaults', and the driver flags'.
  const base = solverOfRun([...readConfig(file).extraArgs, ...fileOptionsFor(file).extraArgs, ...(opts.defaults?.cc1Args ?? []), ...rest]);
  const cc1Args = base === solver ? rest : withSolver(own, solver === 'z3' ? tc.z3Solver : 'range');
  await patchFileOptions(file, { cc1Args: cc1Args.length ? cc1Args : undefined });
  if (!root) {
    return; // nowhere to save options: patchFileOptions said so
  }
  await inspect(uri, fn, { rerun: true, tab: 'egraph' });
  if (compare && shownGraph?.file === file && shownGraph.fn === fn && shownGraph.solver === solver) {
    await compareSolversOnScreen();
  }
}

/** debug.ConfigDumper: the effective -analyzer-config clang uses for this file. */
async function dumpEffectiveConfig() {
  const panel = InspectorPanel.current;
  if (!last || !panel) {
    return;
  }
  const file = last.uri.fsPath;
  const res = await getRunner(file).runDebugChecker(file, 'debug.ConfigDumper', undefined, fileOptionsFor(file));
  output.appendLine(`[debug.ConfigDumper] (exit ${res.code}) cd ${res.cwd} && ${res.args.join(' ')}`);
  panel.send({ type: 'configDump', values: parseConfigDump(res.stdout + '\n' + res.stderr), exitCode: res.code, stderr: res.stderr.slice(0, 20000) });
}

/**
 * Take checkers this clang doesn't have out of the saved checker lists, and put in what it has
 * instead (`add`): the project defaults' and every file's in .vscode/csa-inspector.json, and
 * csaInspector.pathSensitiveCheckers where it is set. Then the open function runs again.
 */
async function fixCheckerLists(remove: string[], add: string[]): Promise<void> {
  if (!remove.length) {
    return;
  }
  const file = last?.uri.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
  const root = rootFor(file);
  const where: string[] = [];
  if (root) {
    const opts = safeLoadOptions(root);
    const changed = replaceCheckers(opts, remove, add);
    if (changed.length) {
      saveOptions(root, opts);
      const files = changed.filter((c) => c !== 'defaults').length;
      where.push(...(changed.includes('defaults') ? ['the project defaults'] : []), ...(files ? [`${files} file${files === 1 ? '' : 's'}`] : []));
    }
  }
  const s = settings().inspect<string[]>('pathSensitiveCheckers');
  const levels: [string[] | undefined, vscode.ConfigurationTarget, string][] = [
    [s?.workspaceFolderValue, vscode.ConfigurationTarget.WorkspaceFolder, "this folder's settings"],
    [s?.workspaceValue, vscode.ConfigurationTarget.Workspace, "this workspace's settings"],
    [s?.globalValue, vscode.ConfigurationTarget.Global, 'your user settings'],
  ];
  for (const [value, target, place] of levels) {
    if (value?.some((c) => remove.includes(c))) {
      const kept = value.filter((c) => !remove.includes(c));
      await settings().update('pathSensitiveCheckers', [...new Set([...kept, ...add.filter((c) => !kept.includes(c))])], target);
      where.push(`csaInspector.pathSensitiveCheckers in ${place}`);
    }
  }
  const what = `${remove.join(', ')}${add.length ? ` (now ${add.join(', ')})` : ''}`;
  vscode.window.showInformationMessage(
    where.length ? `CSA Inspector: took ${what} out of the checker lists of ${where.join(', ')}.` : `CSA Inspector: no saved checker list names ${remove.join(', ')}.`,
  );
  if (where.length && last && InspectorPanel.current) {
    await inspect(last.uri, last.fn, { rerun: true });
  }
}

async function buildCtu(): Promise<void> {
  const file = last?.uri.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
  const cfg = readConfig(file);
  const cc = findCompileCommands(cfg);
  if (!cc) {
    await noCompileDb();
    return;
  }
  const root = rootFor(file) ?? path.dirname(cc);
  const ctuDir = path.resolve(root, settings().get<string>('ctuDir') || '.csa-ctu');
  const extdef = extdefPath();
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'CSA Inspector: building CTU index', cancellable: true },
    (progress, token) => {
      let lastPct = 0;
      return buildCtuIndex({
        clangPath: cfg.clangPath,
        extdefMappingPath: extdef,
        compileCommands: cc,
        ctuDir,
        jobs: Math.max(1, settings().get<number>('ctuJobs', 0) || os.cpus().length),
        isCancelled: () => token.isCancellationRequested,
        onProgress: (done, total, f) => {
          const pct = Math.round((done / total) * 100);
          progress.report({ increment: pct - lastPct, message: `${done}/${total} ${path.basename(f)}` });
          lastPct = pct;
        },
      });
    },
  );
  if (result.toolMissing) {
    vscode.window.showErrorMessage(`CSA Inspector: ${result.toolMissing}`);
    return;
  }
  for (const f of result.failures) {
    output.appendLine(`[ctu] failed: ${f.file}\n${f.error}`);
  }
  if (result.mappedSymbols === 0) {
    output.show(true);
    vscode.window.showWarningMessage(
      `CSA Inspector: the CTU index is empty (${result.failures.length} failures, see the output), so CTU was not turned on.`,
    );
    return;
  }
  // Point the project defaults at the new index so the next run uses CTU.
  const opts = safeLoadOptions(root);
  opts.defaults = opts.defaults ?? {};
  opts.defaults.analyzerConfig = {
    ...(opts.defaults.analyzerConfig ?? {}),
    'experimental-enable-naive-ctu-analysis': 'true',
    'ctu-dir': ctuDir,
  };
  saveOptions(root, opts);
  const msg = `CSA Inspector: CTU index has ${result.mappedSymbols} symbols from ${result.astCount} ASTs (${result.failures.length} failures). CTU is now on in the project defaults.`;
  if (result.failures.length) {
    output.show(true);
    vscode.window.showWarningMessage(msg);
  } else {
    vscode.window.showInformationMessage(msg);
  }
  if (last && InspectorPanel.current) {
    // Re-run the open function with CTU, so the panel shows what the index changed.
    await inspect(last.uri, last.fn, { rerun: true });
  }
}

/** The project call graph index on screen: the last one built or read, and where its parts are. */
let projectIndex: { cacheDir: string; index: ProjectIndex } | undefined;

/** Where the index of a compile_commands.json keeps its parts: this workspace's storage (on the SSH host under Remote-SSH). */
function indexCacheDir(compileCommands: string): string {
  const base = extensionContext?.storageUri?.fsPath ?? path.join(os.tmpdir(), 'csa-inspector');
  return path.join(base, 'project-index', createHash('sha1').update(path.resolve(compileCommands)).digest('hex').slice(0, 12));
}

/** The index of the compile_commands.json in use, as it was last built; undefined when it never was. */
function currentProjectIndex(file?: string): ProjectIndex | undefined {
  const cc = findCompileCommands(readConfig(file));
  if (!cc) {
    return undefined;
  }
  const cacheDir = indexCacheDir(cc);
  if (projectIndex?.cacheDir !== cacheDir) {
    const index = readProjectIndex(cacheDir);
    projectIndex = index ? { cacheDir, index } : undefined;
  }
  return projectIndex?.index;
}

/**
 * "CSA Inspector: Build Project Call Graph Index": clang's call graph of every file in
 * compile_commands.json, joined (projectIndex.ts). Files that did not change since the
 * last build are not run again, unless `force` (a header changed).
 */
async function buildProjectIndexCmd(force = false): Promise<ProjectIndex | undefined> {
  const file = last?.uri.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
  const cc = findCompileCommands(readConfig(file));
  if (!cc) {
    await noCompileDb();
    return undefined;
  }
  const cacheDir = indexCacheDir(cc);
  const r = getRunner(file);
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'CSA Inspector: indexing the project call graph', cancellable: true },
    (progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());
      let shown = 0;
      return buildProjectIndex({
        runner: r,
        compileCommands: cc,
        extdefMapping: extdefPath(),
        cacheDir,
        jobs: Math.max(1, settings().get<number>('ctuJobs', 0) || os.cpus().length),
        force,
        signal: abort.signal,
        onProgress: (done, total, f) => {
          const pct = Math.round((done / total) * 100);
          progress.report({ increment: pct - shown, message: `${done}/${total} ${path.basename(f)}` });
          shown = pct;
        },
      });
    },
  );
  if (result.aborted) {
    vscode.window.showInformationMessage('CSA Inspector: indexing cancelled. The files done so far are kept for the next build.');
    return undefined;
  }
  projectIndex = { cacheDir, index: result.index };
  const s = result.index.summary();
  const failed = result.index.units.filter((u) => u.error);
  output.appendLine(
    `[project index] ${cc}: ${s.units} files (${result.built} run, ${result.cached} unchanged), ${s.functions} functions, ${s.calls} calls, ` +
      `${s.crossFile} into another file, ${s.ambiguous} with more than one candidate. Parts in ${cacheDir}`,
  );
  for (const u of failed) {
    output.appendLine(`[project index] clang could not build ${u.unit}: ${u.error}`);
  }
  if (result.extdefProblem) {
    output.appendLine(`[project index] ${result.extdefProblem}`);
  }
  const msg =
    `CSA Inspector: the project call graph has ${s.functions} functions in ${s.units} files; ${s.crossFile} calls go into another file.` +
    (failed.length ? ` clang could not build ${failed.length} files (see the output).` : '') +
    (result.extdefProblem ? ` ${result.extdefProblem}.` : '');
  if (failed.length || result.extdefProblem) {
    vscode.window.showWarningMessage(msg);
  } else {
    vscode.window.showInformationMessage(msg);
  }
  return result.index;
}

/** From the call graph, a callee without a body in this TU: open the file the project index says has it. */
async function drillElsewhere(from: string, name: string, tab: string) {
  let index = currentProjectIndex(from);
  if (!index) {
    const build = 'Build Project Index';
    const pick = await vscode.window.showInformationMessage(
      `CSA Inspector: "${name}" has no body in this translation unit. The project call graph index finds the file that has it.`,
      build,
    );
    index = pick === build ? await buildProjectIndexCmd() : undefined;
    if (!index) {
      return;
    }
  }
  const target = index.resolveCall(from, name);
  let def: IndexedFunction | undefined;
  if (target.kind === 'defined') {
    def = target.def;
  } else if (target.kind === 'ambiguous') {
    const pick = await vscode.window.showQuickPick(
      target.candidates.map((c) => ({ label: c.analyzerName, description: vscode.workspace.asRelativePath(c.file), def: c })),
      { placeHolder: `${name}: ${target.why}. Pick one.` },
    );
    def = pick?.def;
  } else {
    vscode.window.showInformationMessage(`CSA Inspector: "${name}" has no body in this translation unit. Project index: ${target.why}.`);
    return;
  }
  if (def) {
    // A function in a header is analyzed in a file that includes it.
    await inspect(vscode.Uri.file(def.units.find((u) => u === def!.file) ?? def.units[0]), def.analyzerName, { tab });
  }
}

/** No compile_commands.json: offer to pick one. */
async function noCompileDb() {
  const pick = await vscode.window.showErrorMessage(
    'CSA Inspector: no compile_commands.json found (workspace root, build/, out/, cmake-build-debug/, or csaInspector.compileCommandsPath). Make one with Bear or CMake.',
    'Use an Existing File…',
  );
  if (pick) {
    await importCompileDb();
  }
}

async function pickRoot(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length > 1) {
    return (await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Project folder' }))?.uri.fsPath;
  }
  if (!folders.length) {
    vscode.window.showErrorMessage('CSA Inspector: open the project folder first.');
  }
  return folders[0]?.uri.fsPath;
}

/** The compile_commands.json the extension reads for `root` now, if any. */
function currentCompileDb(root: string): string | undefined {
  return findCompileCommands(readConfig(path.join(root, '.')));
}

/**
 * Make the extension read `dbPath` for this project: through csaInspector.compileCommandsPath
 * if the user set it, else through "compileCommands" in .vscode/csa-inspector.json.
 */
async function useCompileDb(root: string, dbPath: string) {
  const now = currentCompileDb(root);
  if (now && path.resolve(now) === path.resolve(dbPath)) {
    return;
  }
  const rel = path.relative(root, dbPath);
  const value = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : dbPath;
  if (settings().get<string>('compileCommandsPath')) {
    await settings().update('compileCommandsPath', value, vscode.ConfigurationTarget.Workspace);
  } else {
    const opts = safeLoadOptions(root);
    opts.compileCommands = value;
    saveOptions(root, opts);
  }
}

/** Files, compilers, missing directories, and what adapting the commands to this clang does (on a sample). */
async function describeCompileDb(root: string, entries: CompileEntry[]): Promise<{ text: string; warn: boolean }> {
  const cfg = readConfig(path.join(root, '.'));
  const sum = summarizeCompileDb(entries, fs.existsSync, (e) => compileEntryCommand(e).compiler);
  const sample = new Map<string, CompileEntry>();
  for (const e of entries) {
    const k = JSON.stringify(compileEntryCommand(e));
    if (!sample.has(k)) {
      sample.set(k, e);
    }
    if (sample.size >= 20) {
      break;
    }
  }
  const dropped = new Set<string>();
  const added = new Set<string>();
  await Promise.all(
    [...sample.values()].map(async (e) => {
      const { compiler, flags } = compileEntryCommand(e);
      const a = await adaptCompileFlags(cfg.clangPath, { flags, cwd: e.directory, compiler }, path.resolve(e.directory, e.file), cfg.extraArgs);
      a.dropped.forEach((x) => dropped.add(x));
      a.added.forEach((x) => added.add(x));
    }),
  );
  const parts = [compileDbHeadline(sum)];
  if (dropped.size) {
    const list = [...dropped];
    parts.push(
      `${list.length} of their flag${list.length === 1 ? ' is' : 's are'} left out at each run (a rule, or your clang rejects ${list.length === 1 ? 'it' : 'them'}): ${list.slice(0, 5).join(' ')}${list.length > 5 ? ' …' : ''}. tools/compile-db/compiler_cmd_transformer.sh writes a copy without them.`,
    );
  }
  if (added.size) {
    parts.push(`Added: ${[...added].join(' ')}.`);
  }
  if (sum.missingCount) {
    parts.push(`${sum.missingCount} command${sum.missingCount === 1 ? ' runs' : 's run'} in a directory missing on ${os.hostname()}, e.g. ${sum.missingDirs[0]}.`);
  }
  output.appendLine(`[compile db] ${parts.join(' ')}${dropped.size > 5 ? `\n[compile db] left out: ${[...dropped].join(' ')}` : ''}`);
  return { text: parts.join(' '), warn: sum.missingCount > 0 };
}

/** After a file was picked: check it, use it, and say what is in it. */
async function afterCompileDb(root: string, dbPath: string) {
  const shown = path.relative(root, dbPath).startsWith('..') ? dbPath : path.relative(root, dbPath);
  const parsed = parseCompileDb(fs.readFileSync(dbPath, 'utf8'));
  if ('error' in parsed) {
    vscode.window.showErrorMessage(`CSA Inspector: ${shown} is ${parsed.error}.`);
    return;
  }
  if (!parsed.entries.length) {
    vscode.window.showWarningMessage(`CSA Inspector: ${shown} has no compile commands.`);
    return;
  }
  await useCompileDb(root, dbPath);
  clearAdaptCache();
  // What the panel shows came from the old commands: run it again with the new ones.
  const rerun = last && InspectorPanel.isOpen() ? inspect(last.uri, last.fn, { rerun: true, using: shown }).catch((e) => output.appendLine(`[compile db] re-run failed: ${e}`)) : undefined;
  const d = await describeCompileDb(root, parsed.entries);
  const msg = `CSA Inspector: now using ${shown}: ${d.text}`;
  const pick = await (d.warn ? vscode.window.showWarningMessage(msg, 'Open TU…') : vscode.window.showInformationMessage(msg, 'Open TU…'));
  await rerun;
  if (pick) {
    await openFromCompileDb();
  }
}

/** Files named like a compile database in a folder (zlib/new_compile_commands.json), nearest first; not the CTU index's own copy. */
async function compileDbsIn(root: string): Promise<string[]> {
  let uris: vscode.Uri[] = [];
  try {
    uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*compile_commands*.json'), '**/{node_modules,.git,.csa-ctu}/**', 50);
  } catch {
    // no search: the file dialog is still there
  }
  const ctu = path.resolve(root, settings().get<string>('ctuDir', '.csa-ctu')) + path.sep;
  const depth = (p: string) => path.relative(root, p).split(path.sep).length;
  return uris
    .map((u) => u.fsPath)
    .filter((p) => !path.resolve(p).startsWith(ctu))
    .sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
}

/**
 * Use an existing compile_commands.json (CMake's, CI's, another tool's). If it was
 * made on another machine or in a container, offer a copy with the paths moved to
 * this workspace folder.
 */
async function importCompileDb() {
  const root = await pickRoot();
  if (!root) {
    return;
  }
  // The databases in the folder first: one click instead of a path to type.
  let dbPath: string | undefined;
  const found = await compileDbsIn(root);
  if (found.length) {
    const now = currentCompileDb(root);
    const items: (vscode.QuickPickItem & { file?: string })[] = found.map((p) => ({
      label: path.relative(root, p).split(path.sep).join('/'),
      description: now && path.resolve(now) === path.resolve(p) ? 'in use' : undefined,
      file: p,
    }));
    const pick = await vscode.window.showQuickPick([...items, { label: 'Browse…', description: 'another file' }], {
      title: 'compile_commands.json to analyze with',
      placeHolder: `Found in ${path.basename(root)}`,
    });
    if (!pick) {
      return;
    }
    dbPath = pick.file;
  }
  if (!dbPath) {
    const picked = await vscode.window.showOpenDialog({
      title: 'compile_commands.json to analyze with',
      defaultUri: vscode.Uri.file(root),
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { 'Compilation database': ['json'] },
      openLabel: 'Use',
    });
    if (!picked?.length) {
      return;
    }
    dbPath = picked[0].fsPath;
  }
  let text: string;
  try {
    text = fs.readFileSync(dbPath, 'utf8');
  } catch (e) {
    vscode.window.showErrorMessage(`CSA Inspector: can't read ${dbPath}: ${(e as Error).message}`);
    return;
  }
  const parsed = parseCompileDb(text);
  if ('error' in parsed) {
    vscode.window.showErrorMessage(`CSA Inspector: ${path.basename(dbPath)} is ${parsed.error}.`);
    return;
  }
  const map = suggestPathMap(parsed.entries, root, fs.existsSync);
  if (map) {
    const pick = await vscode.window.showWarningMessage(
      `CSA Inspector: ${path.basename(dbPath)} was made under ${map.from}, which isn't on ${os.hostname()}. The same files are in ${map.to}. Use a copy with the paths moved there?`,
      'Use a Copy',
      'Use As Is',
    );
    if (!pick) {
      return;
    }
    if (pick === 'Use a Copy') {
      let copy = path.join(root, '.vscode', 'compile_commands.json');
      if (path.resolve(copy) === path.resolve(dbPath)) {
        copy = path.join(root, '.vscode', 'compile_commands.local.json');
      }
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.writeFileSync(copy, JSON.stringify(mapCompileDb(parsed.entries, map), null, 2) + '\n');
      output.appendLine(`[compile db] ${dbPath}: ${map.from} → ${map.to}, written to ${copy}`);
      dbPath = copy;
    }
  }
  await afterCompileDb(root, dbPath);
}

async function openFromCompileDb() {
  const cfg = readConfig(vscode.window.activeTextEditor?.document.uri.fsPath);
  const cc = findCompileCommands(cfg);
  if (!cc) {
    await noCompileDb();
    return;
  }
  const root = rootFor(cc) ?? path.dirname(cc);
  const sources = readCompileCommands(cc)
    .map((e) => path.resolve(e.directory, e.file))
    .filter((f) => /\.(c|cc|cp|cpp|cxx|c\+\+|m|mm|i|ii)$/i.test(f));
  const items = [...new Set(sources)].map((f) => ({
    label: path.basename(f),
    description: path.relative(root, path.dirname(f)),
    file: f,
  }));
  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: `Translation unit from ${path.relative(root, cc) || cc}`,
    matchOnDescription: true,
  });
  if (!pick) {
    return;
  }
  const doc = await vscode.workspace.openTextDocument(pick.file);
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
  // The whole TU first: its reports say which function is worth opening.
  await inspect(doc.uri, undefined, { tab: 'reports' });
}

/** Jump to a function's definition: document symbols, then workspace symbols, then a text search. */
async function gotoFunction(name: string) {
  if (!name || !last) {
    return;
  }
  const base = name.replace(/\(.*$/, '');
  const short = base.split('::').pop() ?? base;
  const doc = await vscode.workspace.openTextDocument(last.uri);
  const show = (uri: vscode.Uri, range: vscode.Range) =>
    vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.One, selection: range });

  try {
    const syms = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      doc.uri,
    );
    let found: vscode.DocumentSymbol | undefined;
    const walk = (list: vscode.DocumentSymbol[] | undefined) => {
      for (const s of list ?? []) {
        if (!found && (s.name === short || s.name === base || s.name.replace(/\(.*$/, '') === short)) {
          found = s;
        }
        walk(s.children);
      }
    };
    walk(syms);
    if (found) {
      await show(doc.uri, found.selectionRange);
      return;
    }
    const ws = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
      'vscode.executeWorkspaceSymbolProvider',
      short,
    );
    const hit = ws?.find(
      (s) =>
        (s.kind === vscode.SymbolKind.Function || s.kind === vscode.SymbolKind.Method) &&
        (s.name === short || s.name.replace(/\(.*$/, '') === short),
    );
    if (hit) {
      await show(hit.location.uri, hit.location.range);
      return;
    }
  } catch {
    // no symbol provider: fall through to text search
  }
  // Fallback guess: a line where the name is followed by "(" and the line doesn't end with ";".
  const re = new RegExp(`\\b${short.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`);
  for (let i = 0; i < doc.lineCount; i++) {
    const t = doc.lineAt(i).text;
    const m = re.exec(t);
    if (m && !/;\s*$/.test(t) && !/^\s*(return|if|while|for)\b/.test(t)) {
      await show(doc.uri, new vscode.Range(i, m.index, i, m.index + short.length));
      return;
    }
  }
  vscode.window.showInformationMessage(`CSA Inspector: could not find a definition of "${name}".`);
}

/** The files this extension host was loaded from, to notice a reinstall under an open window. */
let startedFrom: { dir: string; stamp: string } | undefined;
let staleSeen: { at: number; stale?: Stale } = { at: 0 };
let staleTold = 0;

/**
 * After an update, this window still runs the old code until it is reloaded.
 * When the files were replaced in place, a panel opened since has the new page
 * and some of its clicks do nothing. Say so, with the way out.
 */
function warnIfStale() {
  if (!startedFrom) {
    return;
  }
  const now = Date.now();
  if (now - staleSeen.at > 3000) {
    staleSeen = { at: now, stale: staleInstall(startedFrom.dir, startedFrom.stamp) };
  }
  const stale = staleSeen.stale;
  if (!stale || now - staleTold < 5 * 60_000) {
    return;
  }
  staleTold = now;
  const text =
    stale.why === 'newer'
      ? `CSA Inspector ${stale.version} is installed. Reload the window to use it.`
      : 'CSA Inspector was updated while this window was open. Reload the window: until then parts of the panel may not respond.';
  output.appendLine(`[install] ${text}`);
  void vscode.window
    .showWarningMessage(text, 'Reload Window')
    .then((pick) => (pick ? vscode.commands.executeCommand('workbench.action.reloadWindow') : undefined));
}

async function onWebviewMessage(msg: { type: string; [k: string]: unknown }) {
  // Cancel in the page, or the panel was closed ('closed' comes from InspectorPanel): stop clang first.
  if (msg.type === 'cancel' || msg.type === 'closed') {
    cancelInspection();
    if (msg.type === 'closed') {
      solverRun?.abort();
      scopeAbort?.abort();
    }
    return;
  }
  if (msg.type === 'stopCompare') {
    scopeAbort?.abort();
    return;
  }
  if (msg.type.startsWith('agent')) {
    await onAgentMessage(msg);
    return;
  }
  if (msg.type === 'cancelSolvers') {
    if (solverRun) {
      solverRun.abort();
    } else {
      // Nothing is running any more: the page must not go on waiting for it.
      InspectorPanel.current?.send({ type: 'solverResult', cancelled: true });
    }
    return;
  }
  warnIfStale();
  await ensureClang();
  switch (msg.type) {
    case 'reveal': {
      const file = String(msg.file ?? '');
      const line = Number(msg.line ?? 1);
      const col = Number(msg.column ?? 1);
      let target = last?.uri;
      if (file) {
        // A location in another file (a header, a function CTU imported) is relative to the compile command's directory.
        const bases = path.isAbsolute(file) ? [''] : [last?.cwd, last && path.dirname(last.uri.fsPath), last && rootFor(last.uri.fsPath)];
        const abs = bases.filter((b): b is string => b !== undefined).map((b) => path.resolve(b, file)).find((f) => fs.existsSync(f));
        if (abs) {
          target = vscode.Uri.file(abs);
        }
      }
      if (!target) {
        return;
      }
      const doc = await vscode.workspace.openTextDocument(target);
      const pos = new vscode.Position(Math.max(0, line - 1), Math.max(0, col - 1));
      await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.One,
        selection: new vscode.Range(pos, pos),
      });
      break;
    }
    case 'refresh':
      if (last) {
        await inspect(last.uri, last.fn, { rerun: true });
      }
      break;
    case 'pickFunction':
      if (last) {
        const fn = await chooseFunction(last.uri, undefined, true);
        if (fn) {
          await inspect(last.uri, fn);
        }
      }
      break;
    case 'drill': {
      // From the call graph: inspect another function of this TU.
      if (!last) {
        return;
      }
      const name = String(msg.name ?? '');
      const fns = (msg.functions as string[] | undefined) ?? [];
      const hits = fns.includes(name) ? [name] : matchAnalyzerName(name, fns);
      const fn =
        hits.length === 1
          ? hits[0]
          : hits.length > 1
            ? await vscode.window.showQuickPick(hits, { placeHolder: `"${name}" is overloaded; pick one` })
            : undefined;
      if (!fn) {
        if (!hits.length) {
          // No body in this TU: the project index knows the file that has it.
          await drillElsewhere(last.uri.fsPath, name, typeof msg.tab === 'string' ? msg.tab : 'cfg');
        }
        return;
      }
      const focusReport = msg.focusReport as InspectOpts['focusReport'] | undefined;
      await inspect(last.uri, fn, { tab: typeof msg.tab === 'string' ? msg.tab : 'cfg', ...(focusReport ? { focusReport } : {}) });
      break;
    }
    case 'openTu':
      if (last) {
        await inspect(last.uri, undefined, { tab: 'reports' });
      }
      break;
    case 'analyzeFile': {
      // From the empty panel, which has the focus: the C file in an editor beside it, as a whole TU.
      const isSource = (e: vscode.TextEditor) => e.document.uri.scheme === 'file' && SUPPORTED.has(e.document.languageId);
      const active = vscode.window.activeTextEditor;
      const ed = active && isSource(active) ? active : vscode.window.visibleTextEditors.find(isSource);
      if (ed) {
        await inspect(ed.document.uri, undefined, { tab: 'reports' });
      } else {
        vscode.window.showInformationMessage('CSA Inspector: open a C, C++ or Objective-C file to analyze it as a whole TU.');
      }
      break;
    }
    case 'analyzeProject':
      await analyzeProjectCmd();
      break;
    case 'showReports':
      await vscode.commands.executeCommand('csaInspector.reports.focus');
      break;
    case 'egraphOnce':
      // Generate the exploded graph of the function on screen, and keep it on for its re-runs.
      if (last?.fn) {
        egraphFor = { file: last.uri.fsPath, fn: last.fn };
        await inspect(last.uri, last.fn, { tab: 'egraph', rerun: true });
      }
      break;
    case 'setEgraphDefault': {
      const on = msg.value === true;
      const place = settingPlace('generateExplodedGraph');
      await settings().update('generateExplodedGraph', on, place.target);
      if (!on) {
        egraphFor = undefined;
      }
      vscode.window.showInformationMessage(`CSA Inspector: exploded graphs are now ${on ? 'generated for every function' : 'off by default'} (csaInspector.generateExplodedGraph in ${place.where}).`);
      if (last?.fn) {
        await inspect(last.uri, last.fn, { tab: typeof msg.tab === 'string' ? msg.tab : 'egraph', rerun: true });
      }
      break;
    }
    case 'gotoFunction':
      await gotoFunction(String(msg.name ?? ''));
      break;
    case 'openFromCompileDb':
      await openFromCompileDb();
      break;
      break;
    case 'importCompileDb':
      await importCompileDb();
      break;
    case 'saveOptions':
      await saveOptionsFromPanel(msg.scope === 'defaults' ? 'defaults' : 'file', (msg.set ?? {}) as OptionSet, !!msg.rerun);
      break;
    case 'buildCtu':
      await buildCtu();
      break;
    case 'fixCheckers':
      await fixCheckerLists(Array.isArray(msg.remove) ? msg.remove.map(String) : [], Array.isArray(msg.add) ? msg.add.map(String) : []);
      break;
    case 'exportSetup':
      await exportSetup(msg.scope === 'defaults' ? 'defaults' : 'file', (msg.set ?? {}) as OptionSet);
      break;
    case 'importSetup':
      await importSetup(msg.scope === 'defaults' ? 'defaults' : 'file');
      break;
    case 'setTimeLimit':
      await setTimeLimit(msg.key, msg.value);
      break;
    case 'openSettings':
      await vscode.commands.executeCommand('workbench.action.openSettings', typeof msg.query === 'string' ? msg.query : 'csaInspector');
      break;
    case 'openOptionsJson': {
      const root = rootFor(last?.uri.fsPath);
      if (root) {
        const p = optionsPath(root);
        if (!fs.existsSync(p)) {
          saveOptions(root, {});
        }
        await vscode.window.showTextDocument(vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.One });
      }
      break;
    }
    case 'runDebugChecker':
      await runDebugCheckerOnce(String(msg.checker ?? ''));
      break;
    case 'configDump':
      await dumpEffectiveConfig();
      break;
    case 'addNote': {
      const text = String(msg.text ?? '').trim();
      const view = String(msg.view) as NoteView;
      const note = noteContext && text && ['cfg', 'egraph', 'callgraph'].includes(view) ? newNote(view, String(msg.key), text, noteContext) : undefined;
      if (note) {
        updateNotes((notes) => [...notes, note]);
      }
      break;
    }
    case 'editNote': {
      const text = String(msg.text ?? '').trim();
      updateNotes((notes) =>
        text
          ? notes.map((n) => (n.id === msg.id ? { ...n, text, updated: new Date().toISOString() } : n))
          : notes.filter((n) => n.id !== msg.id),
      );
      break;
    }
    case 'deleteNote':
      updateNotes((notes) => notes.filter((n) => n.id !== msg.id));
      break;
    case 'openNote':
      await openNote(String(msg.id));
      break;
    case 'openNotesJson':
      if (noteContext) {
        const p = notesPath(noteContext.root);
        if (!fs.existsSync(p)) {
          saveNotes(noteContext.root, []);
        }
        await vscode.window.showTextDocument(vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.One });
      }
      break;
    case 'saveLayout':
      if (msg.layout && typeof msg.layout === 'object') {
        // Merged: a page that has not had the saved sizes yet (Agent mode before any inspection) loses none of them.
        const saved = extensionContext?.globalState.get<Record<string, unknown>>(LAYOUT_KEY) ?? {};
        await extensionContext?.globalState.update(LAYOUT_KEY, { ...saved, ...(msg.layout as Record<string, unknown>) });
      }
      break;
    case 'compareOption':
      if (typeof msg.option === 'string' && Array.isArray(msg.values)) {
        const values = (msg.values as unknown[]).map(String);
        if (msg.scope === 'tu' || msg.scope === 'project') {
          await compareOnScope(msg.scope, msg.option, values);
        } else {
          await compareOption(msg.option, values);
        }
      }
      break;
    case 'useCompareValue':
      // A value of a TU or project comparison: for this file, or for the project.
      if (typeof msg.option === 'string' && typeof msg.value === 'string' && last) {
        if (msg.target === 'project') {
          await setDefaultOption(msg.option, msg.value);
        } else if (msg.option === CHECKER_PRESET_OPTION) {
          const checkers = await presetCheckers(msg.value, fileOptionsFor(last.uri.fsPath), last.uri.fsPath);
          if (checkers) {
            await patchFileOptions(last.uri.fsPath, { checkers });
            await inspect(last.uri, last.fn, { rerun: true, tab: 'options' });
          }
        } else {
          await setFileOptions({ [msg.option]: msg.value }, 'options');
        }
      }
      break;
    case 'openCompareTu': {
      // A TU of a project comparison: its reports in the panel.
      const root = last ? rootFor(last.uri.fsPath) : undefined;
      const tu = typeof msg.tu === 'string' && root ? path.resolve(root, msg.tu) : undefined;
      if (tu && fs.existsSync(tu)) {
        if (typeof msg.line === 'number' && typeof msg.file === 'string') {
          const at = path.resolve(root!, msg.file);
          const doc = await vscode.workspace.openTextDocument(fs.existsSync(at) ? at : tu);
          const pos = new vscode.Position(Math.max(0, msg.line - 1), Math.max(0, Number(msg.column ?? 1) - 1));
          await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection: new vscode.Range(pos, pos), preserveFocus: true });
        } else {
          await inspect(vscode.Uri.file(tu), undefined, { tab: 'reports' });
        }
      }
      break;
    }
    case 'z3check':
      if (typeof msg.node === 'string') {
        await z3Check(msg.node);
      }
      break;
    case 'compareSolvers':
      await compareSolversOnScreen();
      break;
    case 'setSolver':
      if (msg.solver === 'z3' || msg.solver === 'range') {
        await setSolver(msg.solver, msg.compare === true);
      }
      break;
    case 'setFileOption':
      if (typeof msg.option === 'string' && typeof msg.value === 'string') {
        await setFileOptions({ [msg.option]: msg.value });
      }
      break;
    case 'setFileOptions': {
      // Several analyzer options for this file at once (a fix offered next to a call that was not inlined).
      const values = Object.entries((msg.options ?? {}) as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string');
      if (values.length) {
        await setFileOptions(Object.fromEntries(values), typeof msg.tab === 'string' ? msg.tab : undefined);
      }
      break;
    }
    case 'setClang':
      await useClang(String(msg.path ?? ''));
      break;
    case 'browseClang':
      await browseClang();
      break;
    case 'reloadWindow':
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      break;
    case 'setTrim':
      trimOverride = !!msg.value;
      if (last) {
        await inspect(last.uri, last.fn, { tab: 'egraph', rerun: true });
      }
      break;
    case 'setPathCheckers': {
      // Per-file list of checkers for the exploded-graph run (empty = back to the setting).
      if (!last) {
        return;
      }
      const list = ((msg.checkers as string[] | undefined) ?? []).map((c) => c.trim()).filter(Boolean);
      if (msg.scope === 'defaults') {
        // Every file of the project (a project run, the TU view): the file's own list goes, so it follows them.
        const root = rootFor(last.uri.fsPath);
        if (!root) {
          vscode.window.showWarningMessage('CSA Inspector: open a folder to save analyzer options.');
          return;
        }
        const opts = safeLoadOptions(root);
        const defaults = cleanOptionSet({ ...(opts.defaults ?? {}), checkers: list.length ? list : undefined });
        if (defaults) {
          opts.defaults = defaults;
        } else {
          delete opts.defaults;
        }
        saveOptions(root, opts);
        await patchFileOptions(last.uri.fsPath, { checkers: undefined });
      } else {
        await patchFileOptions(last.uri.fsPath, { checkers: list.length ? list : undefined });
      }
      await inspect(last.uri, last.fn, { tab: typeof msg.tab === 'string' ? msg.tab : undefined, rerun: true });
      break;
    }
    case 'saveTaintRules':
      if (Array.isArray(msg.rules)) {
        await saveTaintRules(msg.rules as TaintRule[], typeof msg.apply === 'boolean' ? msg.apply : undefined);
      }
      break;
    case 'useTaintRules':
      if (last) {
        await useTaintRules(msg.on === true);
        await inspect(last.uri, last.fn, { rerun: true, tab: 'checkers' });
      }
      break;
    case 'openTaintRules': {
      const m = last ? await taintRulesModel(last.uri.fsPath) : undefined;
      if (m) {
        if (!fs.existsSync(m.path)) {
          writeRulesFile(m.path, []);
        }
        await vscode.window.showTextDocument(vscode.Uri.file(m.path), { viewColumn: vscode.ViewColumn.One });
      }
      break;
    }
    case 'copyExprInspectionSnippet':
      await vscode.env.clipboard.writeText(EXPR_INSPECTION_SNIPPET);
      vscode.window.showInformationMessage('CSA Inspector: clang_analyzer_* declarations copied to the clipboard.');
      break;
  }
}

export function activate(context: vscode.ExtensionContext) {
  extensionContext = context;
  diagnostics = vscode.languages.createDiagnosticCollection('csa-inspector');
  output = vscode.window.createOutputChannel('CSA Inspector');
  context.subscriptions.push(diagnostics, output);
  InspectorPanel.init(context);
  registerReportsView(context);
  // Not under F5: there the files change with every build, and the developer knows.
  if (context.extensionMode !== vscode.ExtensionMode.Development) {
    startedFrom = { dir: context.extensionPath, stamp: installStamp(context.extensionPath) };
  }
  // The page gets both stamps: when they differ, it was opened after a reinstall.
  InspectorPanel.build = () => ({ started: startedFrom?.stamp ?? '', disk: startedFrom ? installStamp(startedFrom.dir) : '' });

  const inspectCmd = (forcePick: boolean) => async () => {
    const ed = activeSource();
    if (!ed) {
      return;
    }
    const fn = await chooseFunction(ed.document.uri, ed, forcePick);
    if (fn) {
      await inspect(ed.document.uri, fn);
    }
  };

  // Every command may run clang: settle which one first.
  const command = (name: string, run: () => unknown) =>
    vscode.commands.registerCommand(name, async () => {
      warnIfStale();
      await ensureClang();
      return run();
    });

  context.subscriptions.push(
    command('csaInspector.inspectFunction', inspectCmd(false)),
    command('csaInspector.pickFunction', inspectCmd(true)),
    command('csaInspector.openFromCompileDb', openFromCompileDb),
    command('csaInspector.importCompileDb', importCompileDb),
    command('csaInspector.showCallGraph', async () => {
      const ed = activeSource();
      if (ed) {
        await inspect(ed.document.uri, undefined, { tab: 'callgraph' });
      }
    }),
    command('csaInspector.analyzeFile', async () => {
      const ed = activeSource();
      if (ed) {
        await inspect(ed.document.uri, undefined, { tab: 'reports' });
      }
    }),
    command('csaInspector.analyzeProject', analyzeProjectCmd),
    command('csaInspector.buildCtuIndex', buildCtu),
    command('csaInspector.buildProjectIndex', () => buildProjectIndexCmd()),
    command('csaInspector.rebuildProjectIndex', () => buildProjectIndexCmd(true)),
    command('csaInspector.checkToolchain', checkToolchainCmd),
    command('csaInspector.showDebugCheckers', async () => {
      if (!last) {
        await inspectCmd(false)();
      }
      InspectorPanel.current?.showTab('debug');
    }),
    command('csaInspector.editFileOptions', async () => {
      if (!last) {
        await inspectCmd(false)();
      }
      InspectorPanel.current?.showTab('options');
    }),
    command('csaInspector.exportSetup', async () => {
      if (!last) {
        await inspectCmd(false)();
      }
      await exportSetup();
    }),
    command('csaInspector.importSetup', async () => {
      if (!last) {
        await inspectCmd(false)();
      }
      await importSetup();
    }),
    command('csaInspector.refresh', async () => {
      if (last) {
        await inspect(last.uri, last.fn);
      } else {
        await inspectCmd(false)();
      }
    }),
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (noteContext && InspectorPanel.isOpen() && doc.uri.fsPath === notesPath(noteContext.root)) {
        sendNotes(); // edited by hand
        return;
      }
      if (!last || !InspectorPanel.isOpen() || !settings().get<boolean>('refreshOnSave', true)) {
        return;
      }
      const root = rootFor(last.uri.fsPath);
      const isOptions = root && doc.uri.fsPath === optionsPath(root);
      if (doc.uri.fsPath === last.uri.fsPath || isOptions) {
        await ensureClang();
        await inspect(last.uri, last.fn);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('csaInspector.clangPath')) {
        configHelpCache = undefined;
        catalogCache = undefined;
        clearAdaptCache();
      }
      if (e.affectsConfiguration('csaInspector.clangPath') || e.affectsConfiguration('csaInspector.extdefMappingPath')) {
        toolchainCache = undefined;
      }
      // The Options tab shows the time limits: typed there, or changed in Settings.
      if (e.affectsConfiguration('csaInspector.timeoutSeconds') || e.affectsConfiguration('csaInspector.tuTimeoutSeconds')) {
        void refreshPanelOptions();
      }
    }),
    { dispose: () => runner?.dispose() },
    ...registerAgent({
      context,
      rootFor,
      runner: getRunner,
      fileOptions: fileOptionsFor,
      defaultCheckers: (file) => readConfig(file).pathCheckers,
      extraCheckers: () => defaultPathDebugCheckers(settings().get<boolean>('collectStats', true)),
      compileCommands: (file) => findCompileCommands(readConfig(file)),
      indexCacheDir,
      extdefPath,
      jobs: () => Math.max(1, settings().get<number>('ctuJobs', 0) || os.cpus().length),
      ctuDir: (root) => path.resolve(root, settings().get<string>('ctuDir') || '.csa-ctu'),
      toolchain: (file) => getToolchain(file),
      checkerNames: async () => (await getCheckerCatalog()).all.map((c) => c.name),
      keepIndex: (cacheDir, index) => {
        projectIndex = { cacheDir, index };
      },
      scope: async () => {
        // The function at the cursor; from the panel (no text editor in focus), the one it shows.
        const ed = vscode.window.activeTextEditor;
        if (ed && ed.document.uri.scheme === 'file' && SUPPORTED.has(ed.document.languageId)) {
          const fn = await functionAtCursor(ed);
          if (fn || last?.uri.fsPath !== ed.document.uri.fsPath) {
            return { file: ed.document.uri.fsPath, fn };
          }
        }
        return last ? { file: last.uri.fsPath, fn: last.fn } : undefined;
      },
      ready: async () => {
        warnIfStale();
        await ensureClang();
      },
      showPanel: () => void InspectorPanel.show(onWebviewMessage),
      postToPanel: (m) => InspectorPanel.current?.send(m),
      layout: () => extensionContext?.globalState.get<Record<string, unknown>>(LAYOUT_KEY),
      inspect: async (file, fn) => {
        await ensureClang();
        await inspect(vscode.Uri.file(file), fn);
      },
      taintRulesChanged: (file) => void taintRulesChangedByAgent(file),
      tuSaved: () => reportsProvider?.refresh(),
    }),
  );
}

export function deactivate() {
  inspection?.abort.abort(); // a clang left running would outlive the window, without its timeout
  runner?.dispose();
}
