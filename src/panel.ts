import * as vscode from 'vscode';
import type { TaintRule } from './taintConfig';
import { panelGroup, rememberPanelGroup } from './panelPlace';
import type { FileOptions } from './clangRunner';
import type { DebugCheckerCoverage } from './debugCheckers';
import type { AnalyzerConfigOption, OptionSet } from './options';
import type { ToolchainReport } from './toolchain';
import type {
  BugReport,
  CallGraphEdge,
  CfgBlock,
  CheckerActor,
  CheckerInfo,
  CtuImportError,
  Diagnostic,
  EGraphNode,
  FunctionStats,
  LivenessEntry,
  TraceLine,
} from './parsers';
import type { RunChanges } from './runDiff';
import type { DataDeps } from './dataDeps';
import type { CrosscheckModel } from './z3walk';
import type { Solver } from './solverDiff';
import type { LivenessFacts } from './liveness';
import type { NoteState } from './notes';
import type { EGraphCallSite, EGraphFrame } from './egraphCalls';
import type { CallReason } from './callGaps';
import type { Coverage, DroppedReport, PathEnd } from './pathEnds';
import type { TaintModel } from './taint';
import type { CheckerPreset } from './tuReports';

export interface CheckerCatalog {
  /** Every checker the configured clang knows (stable, alpha, developer). */
  all: (CheckerInfo & { group: 'stable' | 'alpha' | 'developer' })[];
  /** debug.* checkers and how the extension surfaces each one. */
  debug: (DebugCheckerCoverage & { name: string; description: string; inThisClang: boolean })[];
  /** One-click sets of checkers for the Checkers tab (tuReports.ts checkerPresets()). */
  presets: CheckerPreset[];
}

export interface DebugRunResult {
  checker: string;
  functionName?: string;
  command: string;
  exitCode: number | null;
  reports: BugReport[];
  trace?: TraceLine[];
  output: string;
}

export interface OptionsModel {
  workspaceRoot?: string;
  optionsFile?: string;
  fileKey?: string;
  defaults: OptionSet;
  file: OptionSet;
  effective: FileOptions;
  /** -analyzer-config options and checker options of this clang. */
  available: AnalyzerConfigOption[];
  featured: string[];
  /** The featured options by topic. */
  groups: { title: string; names: string[] }[];
  compileCommands?: string;
  fromCompileDb: boolean;
  compileFlags: string[];
  /** The compiler of this file's compile command (gcc, clang, arm-none-eabi-gcc, ...). */
  compiler?: string;
  /** Flags of the compile command this clang rejects, left out of every run. */
  droppedFlags: string[];
  /** Flags added to it, e.g. --target for a cross compiler. */
  addedFlags: string[];
  pathCheckers: string[];
  /** The time limits of a run, in seconds (csaInspector.timeoutSeconds, csaInspector.tuTimeoutSeconds): VS Code settings, shown next to the options. */
  timeLimits?: { function: number; tu: number };
}

export interface Alert {
  level: 'error' | 'warning';
  text: string;
  file?: string;
  line?: number;
  column?: number;
  /** A fix the panel offers next to the alert: build the CTU index, open Options, change the time limit (in Options too), or fix the checker lists. */
  action?: 'buildCtu' | 'options' | 'timeLimit' | 'fixCheckers';
  /** The words of the action's link, when not its usual ones: "Rebuild CTU index". */
  actionLabel?: string;
  /** With action 'fixCheckers': the checkers to take out of the saved checker lists, and what to put in. */
  checkerFix?: { remove: string[]; add: string[] };
  /** With action 'options': the option to show (the Options tab opens filtered on it). */
  filter?: string;
}

export interface InspectorModel {
  file: string;
  fileName: string;
  functionName?: string;
  /** The header the inspected function is defined in, when it is not in `file` itself. */
  functionIn?: string;
  functions: string[];
  initialTab?: string;
  options: OptionsModel;
  cfg?: { signature: string; blocks: CfgBlock[]; dot: string; dotWithLiveness: string };
  /** vars/exprs: clang's live sets at block exit. facts: IN/use/def/OUT per block and statement. */
  liveness: { vars: LivenessEntry[]; exprs: LivenessEntry[]; facts?: LivenessFacts };
  trees: { title: string; pairs: [number, number][]; dot: string; incomplete?: boolean }[];
  /** Data dependencies of the function, and `control`: block -> the blocks it is control dependent on. */
  dataDeps?: DataDeps & { control: Record<number, number[]> };
  callGraph: {
    /** The functions of this code and what they call directly. */
    dot: string;
    /** Every function, when library internals were left out of `dot`. */
    dotAll?: string;
    /** How many functions `dot` leaves out. */
    hidden: number;
    nodes: string[];
    edges: CallGraphEdge[];
  };
  egraph?: {
    nodeCount: number;
    tooLarge: boolean;
    /** csaInspector.maxExplodedGraphNodes: graphs with more nodes are not drawn. */
    drawLimit: number;
    /** Size of a dot file too large to load (EGRAPH_MAX_BYTES): only nodeCount is known, nodes is empty. */
    unloadedBytes?: number;
    dot: string;
    nodes: EGraphNode[];
    edges: [string, string][];
    actors: CheckerActor[];
    /** The taint checker's steps: sources, propagations, sinks, and calls that do not carry the taint. Not there when no state lists a tainted symbol. */
    taint?: TaintModel;
    /** Report node id → its checkers: the one clang names in the warning first, then the one in the node's tag. */
    reportBy: Record<string, string[]>;
    /** The replay of clang's Z3 crosscheck: the bug path's predecessors, and per report node what the visitor keeps. With Z3 as the solver only the predecessors: the visitor reads ranges, and that run has none. */
    crosscheck?: CrosscheckModel;
    /** The solver of this run: the range solver, or Z3 (-analyzer-constraints=z3). Its states list ranges, or formulas. */
    solver: Solver;
    trimmed: boolean;
    /** Stack frames: 0 is the inspected function, the others are inlined calls. */
    frames: EGraphFrame[];
    /** Node id → frame. */
    nodeFrame: Record<string, number>;
    /** Every call on the explored paths: inlined, not inlined, or modeled. */
    sites: EGraphCallSite[];
    /** Site key → why it was not inlined, and the options that change it. */
    reasons: Record<string, CallReason>;
    /** Definitions CTU could not import in this run. */
    importErrors: CtuImportError[];
    /** Sources whose AST the analyzer loaded for CTU in this run. */
    ctuLoaded: string[];
    /** Sink node id → why the path ends there. */
    ends: Record<string, PathEnd>;
    /** Report nodes clang printed no warning for. */
    dropped: DroppedReport[];
    /** Blocks of the inspected function the paths entered; unknown for a trimmed or unloaded graph. */
    coverage?: Coverage;
  };
  /** Set when a function was analyzed but no exploded graph could be written. */
  egraphUnavailable?: string;
  /** The function was analyzed without its exploded graph (csaInspector.generateExplodedGraph is off): reports and debug.Stats only. */
  egraphOff?: boolean;
  /** csaInspector.generateExplodedGraph: whether every function gets its exploded graph. */
  egraphDefault?: boolean;
  /** The checkers of the project defaults (.vscode/csa-inspector.json), when they are set: the file has its own when they differ. */
  defaultCheckers?: string[];
  /**
   * What a project run (Analyze project) uses: this file's checkers and where they
   * come from, the list of every file without its own (the project defaults, else
   * csaInspector.pathSensitiveCheckers), how many files have their own list, and
   * the checkers added to every run (debug.Stats).
   */
  projectScan?: {
    from: 'file' | 'project' | 'setting';
    shared: { from: 'project' | 'setting'; checkers: string[] };
    ownLists: string[];
    extra: string[];
  };
  /** A report to select when the model is shown (opened from a TU's reports). */
  focusReport?: { line: number; column?: number; checker?: string };
  /**
   * The path-sensitive run is still going (since this time, ms): the model has no
   * exploded graph, reports or statistics yet, and a complete one follows.
   */
  pending?: { since: number };
  /** This model completes a pending one of the same run: the panel keeps its tab. */
  completes?: boolean;
  /** What the clang on this machine can do (see toolchain.ts). */
  toolchain?: ToolchainReport;
  /** Problems shown above every tab: clang can't run, or this file doesn't compile here. */
  alerts?: Alert[];
  /** After a re-run of the same function: what changed since the previous run. */
  changes?: RunChanges;
  diagnostics: Diagnostic[];
  reports: BugReport[];
  /** Of a TU without reports: why its run gave none (it stopped early, or the file does not compile). */
  tuFailure?: string;
  stats: FunctionStats[];
  printStates: unknown[];
  /** Checkers in the exploded-graph run for this file. */
  pathCheckers: string[];
  catalog: CheckerCatalog;
  /** The taint checker's rules for this file (its Config YAML). Not there without a workspace folder. */
  taintRules?: TaintRulesModel;
  raw: { name: string; command: string; exitCode: number | null; output: string }[];
  /** Panel sizes saved from the webview (splitters, "graph only"). */
  layout?: Record<string, unknown>;
  /** Every note of the workspace, placed on the current views. */
  notes: NoteState[];
  /** A node to select when the model is shown (opening a note). */
  focus?: { tab: string; key: string };
}

export interface TaintRulesModel {
  /** `<taint checker>:Config` in this clang. */
  option: string;
  /** The YAML file: the one the file's Config names, or the project's default. */
  path: string;
  /** `path` relative to the workspace folder, when it is under it. */
  shownPath: string;
  exists: boolean;
  rules: TaintRule[];
  /** Why the file could not be read. */
  error?: string;
  /** The file's taint checker reads this file in the next run. */
  applied: boolean;
  /** Where the Config is set: the file's own options, or the project's defaults. */
  appliedBy?: 'file' | 'defaults';
  /** The Config is set under another clang's checker name, which this clang ignores. */
  staleOption?: string;
}

type Handler = (msg: { type: string; [k: string]: unknown }) => void;

/** The single "CSA Inspector" webview, opened beside the editor. */
export class InspectorPanel {
  private static ctx: vscode.ExtensionContext;
  static current: InspectorPanel | undefined;
  private ready = false;
  private pending: unknown[] = [];

  /** Stamps of the extension's files: as this window loaded them, and as they are on disk now. */
  static build: (() => { started: string; disk: string }) | undefined;

  static init(ctx: vscode.ExtensionContext) {
    InspectorPanel.ctx = ctx;
  }

  static isOpen(): boolean {
    return !!InspectorPanel.current;
  }

  static show(onMessage: Handler): InspectorPanel {
    if (InspectorPanel.current) {
      InspectorPanel.current.toFront(true);
      return InspectorPanel.current;
    }
    const media = vscode.Uri.joinPath(InspectorPanel.ctx.extensionUri, 'media');
    // A new panel opens in the editor group the last one was in: with the code the first time, and from
    // then on wherever the user dragged it, also after it was closed or the window reloaded.
    const memory = InspectorPanel.ctx.globalState;
    const panel = vscode.window.createWebviewPanel(
      'csaInspector',
      'CSA Inspector',
      { viewColumn: panelGroup(memory) as vscode.ViewColumn, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] },
    );
    rememberPanelGroup(memory, panel.viewColumn);
    panel.onDidChangeViewState((e) => rememberPanelGroup(memory, e.webviewPanel.viewColumn));
    InspectorPanel.current = new InspectorPanel(panel, media, onMessage);
    return InspectorPanel.current;
  }

  private constructor(
    private panel: vscode.WebviewPanel,
    media: vscode.Uri,
    onMessage: Handler,
  ) {
    const wv = panel.webview;
    const uri = (f: string) => wv.asWebviewUri(vscode.Uri.joinPath(media, f)).toString();
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    wv.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${wv.cspSource} data:; style-src ${wv.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' 'wasm-unsafe-eval' ${wv.cspSource}; connect-src ${wv.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('main.css')}">
<title>CSA Inspector</title>
</head>
<body>
<div id="app"><div class="empty">Run <b>CSA Inspector: Inspect Function at Cursor</b> from a C/C++ file.</div></div>
<script nonce="${nonce}" type="module">
  import { Graphviz } from '${uri('graphviz.js')}';
  window.__graphvizPromise = Graphviz.load();
</script>
<script nonce="${nonce}">window.__csaHost = ${JSON.stringify(InspectorPanel.build?.() ?? null)};</script>
<script nonce="${nonce}" src="${uri('deps.js')}"></script>
<script nonce="${nonce}" src="${uri('markdown.js')}"></script>
<script nonce="${nonce}" src="${uri('main.js')}"></script>
</body>
</html>`;
    wv.onDidReceiveMessage((m) => {
      if (m?.type === 'ready') {
        this.ready = true;
        for (const p of this.pending) {
          wv.postMessage(p);
        }
        this.pending = [];
        return;
      }
      onMessage(m);
    });
    panel.onDidDispose(() => {
      InspectorPanel.current = undefined;
      onMessage({ type: 'closed' }); // nobody is left to show a run in progress to
    });
  }

  private post(msg: unknown) {
    if (this.ready) {
      this.panel.webview.postMessage(msg);
    } else {
      this.pending.push(msg);
    }
  }

  setLoading(text: string) {
    this.post({ type: 'loading', text });
  }

  /** Send an arbitrary message to the webview (queued until it is ready). */
  send(msg: unknown) {
    this.post(msg);
  }

  setOptions(options: OptionsModel) {
    this.post({ type: 'options', options });
  }

  showTab(tab: string) {
    this.toFront(false);
    this.post({ type: 'tab', tab });
  }

  /**
   * Bring the open panel to the front of the editor group the user has it in.
   * It is never opened again in the active group or beside it: after a click
   * in the panel the active editor is the panel itself.
   */
  private toFront(preserveFocus: boolean) {
    if (this.panel.visible && preserveFocus) {
      return;
    }
    this.panel.reveal(this.panel.viewColumn, preserveFocus);
  }

  setModel(model: InspectorModel) {
    this.panel.title = `CSA: ${model.functionName ?? model.fileName}`;
    this.post({ type: 'model', model });
  }
}
