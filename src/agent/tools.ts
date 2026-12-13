// The agent's tools: what it can ask of the extension. Each one reads the
// project call graph index or runs clang through analyze(), and gives back a
// text for the model and a step for the panel. No vscode import.
import * as fs from 'fs';
import * as path from 'path';
import type { Analysis } from '../analysis';
import { placeOf } from '../egraphCalls';
import { fileKey } from '../options';
import type { BugReport, CfgBlock, CfgFunction } from '../parsers';
import type { CallTarget, IndexedFunction, ProjectIndex } from '../projectIndex';
import { runFailure } from '../runFailure';
import type { TaintStep, TaintStepKind } from '../taint';
import { isTaintConfigOption, readRulesFile, ruleProblem, splitQualified, taintConfigChecker, type TaintRule } from '../taintConfig';
import { CHECKER_PRESET_OPTION, comparePath, coverageText, describeRow, loadComparisons, type ScopeCompareResult } from '../scopeCompare';
import { reportsPath, sourceChanged, summarizeStore, type ReportStore, type TuResult } from '../tuReports';
import type { ToolSpec } from './provider';

/** What the tools need from the extension, or from the command line. */
export interface AgentToolContext {
  /** The workspace folder: paths in the tools' answers are relative to it. */
  root: string;
  /** The project call graph index, brought up to date on first use; a note says how it was made. */
  index(signal?: AbortSignal): Promise<{ index?: ProjectIndex; note: string }>;
  /**
   * analyze() of a function: its file's options, with these checkers and CTU on or off when
   * given. `egraph`: dump the exploded graph (true), or not (false); left out, only when it
   * can be read (egraphSkipped then says why it was not).
   */
  analyze(file: string, fn: string, opts: { checkers?: string[]; ctu?: boolean; egraph?: boolean }, signal?: AbortSignal): Promise<AgentAnalysis | undefined>;
  /** debug.DumpCFG of one function. */
  cfg(file: string, fn: string, signal?: AbortSignal): Promise<{ cfg?: CfgFunction; error?: string }>;
  /** The names -analyze-function takes in a file (C++: with parameter types). */
  functions(file: string, signal?: AbortSignal): Promise<string[]>;
  /** The checkers of this clang. */
  checkerNames(): Promise<string[]>;
  /** The checkers a file's own options run. */
  fileCheckers(file: string): string[];
  /** Where the CTU index is, and whether it was built. */
  ctu(): { dir: string; ready: boolean };
  /** Why this clang can't use the CTU index (another clang wrote its ASTs), when it can't. */
  ctuStale?(): Promise<string | undefined>;
  /** The taint rules a file's taint checker reads, or would read once pointed at them. */
  taintRules(file: string): Promise<TaintRulesInfo>;
  /** Writes the rules, and points the file's taint checker at them: its next run uses them. */
  saveTaintRules(file: string, rules: TaintRule[]): Promise<TaintRulesInfo>;
  /**
   * The whole-TU runs kept in .vscode/csa-inspector-reports.json: Analyze This File,
   * Analyze Project, and the agent's own analyze_tu.
   */
  savedReports(): ReportStore;
  /**
   * A whole-TU run of a file: every function, with the file's checkers or these, no
   * exploded graph. With the file's own checkers it is kept with the saved runs.
   * Undefined when stopped.
   */
  analyzeTu(file: string, opts: { checkers?: string[] }, signal?: AbortSignal): Promise<TuRun | undefined>;
}

/** An analysis of a function for the agent. */
export type AgentAnalysis = Analysis & {
  /** Why its exploded graph was not dumped: too big to read. */
  egraphSkipped?: string;
};

/** A whole-TU run the agent made. */
export interface TuRun {
  result: TuResult;
  /** Kept with the saved runs (it ran with the file's own checkers). */
  saved: boolean;
  /** The file's own checkers, when it ran with others. */
  own?: string[];
}

/** A file's taint rules: the YAML its taint checker's Config option names, or the project's own. */
export interface TaintRulesInfo {
  /** The YAML file, absolute. */
  path: string;
  exists: boolean;
  rules: TaintRule[];
  /** Why the file could not be read. */
  error?: string;
  /** `<taint checker>:Config` in this clang. */
  option: string;
  /** The file's next run reads this file: its options, or the project's defaults, name it under `option`. */
  applied: boolean;
}

/** One tool call, as the panel shows it. */
export interface AgentStep {
  n: number;
  tool: string;
  args: Record<string, unknown>;
  /** "Call graph", "Checker run" … */
  title: string;
  /** "lookup_row", "lookup_row · CTU on" … */
  subtitle: string;
  /** One or two sentences for the step card. */
  summary: string;
  ok: boolean;
  ms: number;
  /** What the right pane draws. */
  data?: StepData;
}

export type StepData =
  | { kind: 'call_graph'; fn: { name: string; file: string }; callees: CallRow[]; callers: CallRow[] }
  | { kind: 'definition'; name: string; from?: string; target: TargetRow }
  | { kind: 'run'; file: string; fn: string; checkers: string[]; ctu: boolean; warnings: WarningRow[]; nodes?: number; blocks?: { total: number; unreachable: number }; budgetHit?: boolean; notInlined: NotInlinedRow[]; inlinedFrom: { callee: string; file: string; nodes: number }[]; taint: { kind: string; stmt: string; loc?: string; values: string[] }[]; taintRules?: RulesRow; noGraph?: string }
  | { kind: 'project'; summary: ReturnType<ProjectIndex['summary']>; crossFile: { from: string; caller: string; callee: string; to: string }[]; ambiguous: { from: string; caller: string; callee: string; why: string }[] }
  | { kind: 'cross_cfg'; caller: { name: string; file: string; cfg: CfgFunction }; callee: { name: string; file: string; cfg: CfgFunction }; callBlocks: number[] }
  | { kind: 'taint_rule'; file: string; rulesFile: string; option: string; rule: TaintRule; change: 'added' | 'replaced' | 'unchanged'; applied: 'now' | 'already'; rules: TaintRule[]; others?: TaintRule['kind'][]; inEffect?: TaintRule['kind'] }
  | { kind: 'reports'; filter: ReportFilter; totals: { files: number; failed: number; reports: number; stale: number }; byChecker: [string, number][]; tus: TuRow[]; quiet: number; more: number }
  | { kind: 'tu'; tu: TuRow; saved: boolean; own?: string[] }
  | { kind: 'comparison'; comparison: ScopeCompareResult; others: { option: string; scope: string; values: string[]; finishedAt: number }[] }
  | {
      kind: 'taint_graph';
      file: string;
      fn: string;
      checkers: string[];
      ctu: boolean;
      rules?: RulesRow;
      functions: TaintGraphFunction[];
      steps: TaintGraphStep[];
      warnings: WarningRow[];
      budgetHit?: boolean;
    };

/** What the reports tool was asked for. */
export interface ReportFilter {
  file?: string;
  checker?: string;
  function?: string;
}

/** A report of a whole-TU run. */
export interface TuReportRow extends WarningRow {
  /** The function the bug is in. */
  function?: string;
  /** The top-level function the analysis started in, when it is another one (the bug is in a callee inlined there): the function to run on its own to see the report. */
  entry?: string;
}

/** A whole-TU run of a file, kept or made now. */
export interface TuRow {
  file: string;
  analyzedAt: number;
  ms: number;
  checkers: string[];
  error?: string;
  /** The source changed since the run: its reports may be out of date. */
  stale?: boolean;
  /** Functions analyzed on their own (debug.Stats). */
  functions?: number;
  /** Of those, the ones a budget cut short. */
  budgetHit?: string[];
  /** Its reports: those the filter keeps. */
  reports: TuReportRow[];
  /** All of its reports. */
  total: number;
}

/** The taint rules a run read. */
export interface RulesRow {
  file: string;
  rules: number;
  error?: string;
}

/** A function of a taint graph: the analyzed one, or one the analyzer inlined on the way. */
export interface TaintGraphFunction {
  name: string;
  /** Where its body is. */
  file: string;
  /** The function it was inlined into (an index in `functions`), and the blocks there with the call, when that is the analyzed function. */
  parent?: number;
  callBlocks: number[];
  /** The call that went into it, as clang prints it. */
  call?: string;
  /** Its body came from another file (CTU). */
  foreign?: boolean;
  /** The taint goes through it: a step is in it, or the call is in a step's statement. */
  onPath: boolean;
}

/** A taint step, in its function and on its CFG block. */
export interface TaintGraphStep {
  /** The step's number in the taint model: `from` refers to it. */
  id: number;
  kind: TaintStepKind;
  stmt: string;
  loc?: string;
  values: string[];
  /** Its function (an index in `functions`); -1 when that function is not drawn. */
  fn: number;
  /** Its block in that function's CFG, when the exploded graph says. */
  block?: number;
  from: number[];
  /** sink: the warning. */
  message?: string;
  checker?: string;
  /** stop: why the call does not carry the taint (not inlined: where its body is). */
  note?: string;
}

export interface CallRow {
  name: string;
  file?: string;
  how: 'same-file' | 'other-file' | 'no body' | 'ambiguous';
  linkage?: string;
  why?: string;
  candidates?: string[];
}
export interface TargetRow {
  how: CallRow['how'];
  file?: string;
  name?: string;
  linkage?: string;
  why?: string;
  candidates?: { name: string; file: string }[];
}
export interface NotInlinedRow {
  call: string;
  /** The called function's name, when the call names one. */
  callee?: string;
  loc?: string;
  /** Why, as the Calls list says it. */
  why?: string;
  kind?: string;
  /** Not a gap: inlined on another path, or never has a body. */
  info?: boolean;
  /** Where the project index finds its body (another file: CTU would bring it in). */
  bodyIn?: string;
  /** No body anywhere in the project: a library function. */
  library?: boolean;
}
export interface WarningRow {
  checker?: string;
  message: string;
  loc: string;
  path: { loc: string; message: string }[];
}

export interface ToolOutcome {
  ok: boolean;
  /** For the model. */
  text: string;
  title: string;
  subtitle: string;
  summary: string;
  data?: StepData;
}

export interface AgentTool {
  spec: ToolSpec;
  run(args: Record<string, unknown>, ctx: AgentToolContext, signal?: AbortSignal): Promise<ToolOutcome>;
}

/** The longest text a tool gives the model. */
export const MAX_TOOL_TEXT = 12_000;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** A path as the workspace names it. */
export function relPath(root: string, file: string): string {
  const r = path.relative(root, file);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : file;
}

function clip(text: string, max = MAX_TOOL_TEXT): string {
  return text.length <= max ? text : text.slice(0, max) + `\n… (${text.length - max} more characters left out)`;
}

const plain = (name: string) => name.replace(/\(.*$/, '');

/** A failed call: the model reads why and can try again. */
function failed(title: string, subtitle: string, why: string): ToolOutcome {
  return { ok: false, text: `Error: ${why}`, title, subtitle, summary: why };
}

/**
 * The file and the name -analyze-function takes for a function the model named:
 * in its file when given, else where the project index finds its body.
 */
async function locate(ctx: AgentToolContext, fnArg: string, fileArg: string | undefined, signal?: AbortSignal): Promise<{ file: string; fn: string } | { error: string }> {
  let file = fileArg ? path.resolve(ctx.root, fileArg) : undefined;
  if (!file) {
    const { index, note } = await ctx.index(signal);
    if (!index) {
      return { error: `give the file: there is no project index to find ${fnArg} in (${note})` };
    }
    const defs = index.definitions(fnArg.replace(/\(\)$/, ''));
    if (!defs.length) {
      return { error: `no function named ${fnArg} has a body in the project index; give its file` };
    }
    if (defs.length > 1) {
      return { error: `${defs.length} functions are named ${fnArg}: ${defs.map((d) => `${d.analyzerName} in ${relPath(ctx.root, d.file)}`).join(', ')}. Give the file, and the parameter types for an overload` };
    }
    // A function in a header is analyzed as part of a file that includes it.
    file = defs[0].units[0];
  }
  const names = await ctx.functions(file, signal);
  const wanted = fnArg.replace(/\(\)$/, '');
  const exact = names.filter((n) => n === fnArg || n === wanted);
  const base = names.filter((n) => plain(n) === plain(wanted) || plain(n).endsWith('::' + plain(wanted)));
  const found = exact.length ? exact : base;
  if (found.length === 1) {
    return { file, fn: found[0] };
  }
  if (found.length > 1) {
    return { error: `${relPath(ctx.root, file)} has ${found.length} functions named ${fnArg}: ${found.join(', ')}. Name one with its parameter types` };
  }
  return {
    error: `${relPath(ctx.root, file)} has no function ${fnArg} that clang analyzes` + (names.length ? `. Its functions: ${names.slice(0, 40).join(', ')}${names.length > 40 ? ' …' : ''}` : ' (clang found none: see whether the file compiles)'),
  };
}

function targetRow(ctx: AgentToolContext, t: CallTarget): TargetRow {
  if (t.kind === 'defined') {
    return { how: t.how === 'same-unit' ? 'same-file' : 'other-file', file: relPath(ctx.root, t.def.file), name: t.def.analyzerName, linkage: t.def.linkage };
  }
  if (t.kind === 'ambiguous') {
    return { how: 'ambiguous', why: t.why, candidates: t.candidates.map((c) => ({ name: c.analyzerName, file: relPath(ctx.root, c.file) })) };
  }
  return { how: 'no body', why: t.why };
}

function targetText(name: string, t: TargetRow): string {
  switch (t.how) {
    case 'same-file':
      return `${name}: defined in the same file or its headers (${t.file}${t.linkage ? `, ${t.linkage} linkage` : ''})`;
    case 'other-file':
      return `${name}: defined in another file, ${t.file}${t.linkage ? ` (${t.linkage} linkage)` : ''}`;
    case 'ambiguous':
      return `${name}: more than one candidate: ${t.why}`;
    default:
      return `${name}: ${t.why ?? 'no body in the project'}`;
  }
}

// ---------------------------------------------------------------------------

const callGraph: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'call_graph',
      description:
        "A function's callees and callers in the whole project, from clang's own call graph of every file in compile_commands.json. Each call says where its body is: the same file, another file (which one), no body in the project (a library function), or several candidates.",
      parameters: {
        type: 'object',
        properties: {
          function: { type: 'string', description: 'The function, e.g. lookup_row or ns::Class::method' },
          file: { type: 'string', description: 'The source file it is defined in, relative to the workspace. Optional when the name is unique in the project.' },
        },
        required: ['function'],
      },
    },
  },
  async run(args, ctx, signal) {
    const name = str(args.function);
    if (!name) {
      return failed('Call graph', '', 'call_graph needs "function"');
    }
    const { index, note } = await ctx.index(signal);
    if (!index) {
      return failed('Call graph', name, `no project index: ${note}`);
    }
    let defs: IndexedFunction[] = index.definitions(name.replace(/\(\)$/, ''));
    const file = str(args.file) ? path.resolve(ctx.root, str(args.file)!) : undefined;
    if (file) {
      const inFile = defs.filter((d) => path.resolve(d.file) === file || d.units.includes(file));
      defs = inFile.length ? inFile : defs;
    }
    if (!defs.length) {
      return failed('Call graph', name, `no function named ${name} has a body in the project index (${note})`);
    }
    if (defs.length > 1) {
      return failed('Call graph', name, `${defs.length} functions are named ${name}: ${defs.map((d) => `${d.analyzerName} in ${relPath(ctx.root, d.file)}`).join(', ')}. Give the file, or the parameter types`);
    }
    const fn = defs[0];
    const row = (callee: string, t: CallTarget): CallRow => {
      const r = targetRow(ctx, t);
      return { name: callee, file: r.file, how: r.how, linkage: r.linkage, why: r.why, candidates: r.candidates?.map((c) => `${c.name} in ${c.file}`) };
    };
    const callees = index.callees(fn).map((c) => row(c.callee, c.target));
    const callers = index.callers(fn).map((c): CallRow => ({ name: c.caller, file: relPath(ctx.root, c.unit), how: path.resolve(c.unit) === path.resolve(fn.units[0]) ? 'same-file' : 'other-file' }));
    const fnFile = relPath(ctx.root, fn.file);
    const lines = [
      `${fn.analyzerName}, defined in ${fnFile}${fn.linkage ? ` (${fn.linkage} linkage)` : ''}. Project index: ${note}.`,
      `Callees (${callees.length}):`,
      ...callees.map((c) => '- ' + targetText(c.name, { how: c.how, file: c.file, linkage: c.linkage, why: c.why }) + (c.candidates ? ': ' + c.candidates.join(', ') : '')),
      ...(callers.length ? [`Callers in the project (${callers.length}):`, ...callers.map((c) => `- ${c.name} in ${c.file}`)] : ['Callers in the project: none.']),
    ];
    const other = callees.filter((c) => c.how === 'other-file');
    const none = callees.filter((c) => c.how === 'no body');
    const summary =
      `${fn.name} calls ${callees.length ? callees.map((c) => c.name).join(', ') : 'nothing'}.` +
      (other.length ? ` ${other.map((c) => `${c.name} is in ${c.file}`).join('; ')}.` : '') +
      (none.length ? ` No body in the project: ${none.map((c) => c.name).join(', ')}.` : '');
    return {
      ok: true,
      text: clip(lines.join('\n')),
      title: 'Call graph',
      subtitle: `${fn.name} · project index`,
      summary,
      data: { kind: 'call_graph', fn: { name: fn.analyzerName, file: fnFile }, callees, callers },
    };
  },
};

const findDefinition: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'find_definition',
      description:
        'Where a call goes: the definition a call from a file to a name refers to, by the rules of the linker. Static functions of other files never match; C++ overloads are narrowed by the number of arguments when given.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The called function, as the code names it' },
          from: { type: 'string', description: 'The source file the call is in, relative to the workspace' },
          args: { type: 'integer', description: 'How many arguments the call passes (C++ overloads)' },
        },
        required: ['name'],
      },
    },
  },
  async run(args, ctx, signal) {
    const name = str(args.name);
    if (!name) {
      return failed('Find definition', '', 'find_definition needs "name"');
    }
    const { index, note } = await ctx.index(signal);
    if (!index) {
      return failed('Find definition', name, `no project index: ${note}`);
    }
    const from = str(args.from);
    if (!from) {
      const defs = index.definitions(name);
      const text = defs.length
        ? `Functions named ${name} with a body in the project:\n` + defs.map((d) => `- ${d.analyzerName} in ${relPath(ctx.root, d.file)}${d.linkage ? ` (${d.linkage} linkage)` : ''}`).join('\n')
        : `No function named ${name} has a body in the project.`;
      const target: TargetRow = defs.length === 1
        ? { how: 'other-file', file: relPath(ctx.root, defs[0].file), name: defs[0].analyzerName, linkage: defs[0].linkage }
        : defs.length
          ? { how: 'ambiguous', why: `${defs.length} definitions`, candidates: defs.map((d) => ({ name: d.analyzerName, file: relPath(ctx.root, d.file) })) }
          : { how: 'no body', why: 'no definition in the project' };
      return { ok: true, text, title: 'Find definition', subtitle: name, summary: text.split('\n').slice(0, 3).join(' '), data: { kind: 'definition', name, target } };
    }
    const n = typeof args.args === 'number' ? args.args : undefined;
    const t = targetRow(ctx, index.resolveCall(path.resolve(ctx.root, from), name, { args: n }));
    const text = targetText(name, t) + (t.candidates ? '\n' + t.candidates.map((c) => `- ${c.name} in ${c.file}`).join('\n') : '');
    const summary =
      t.how === 'other-file' || t.how === 'same-file'
        ? `${name} is defined in ${t.file}${t.linkage ? `, with ${t.linkage} linkage` : ''}.`
        : t.how === 'ambiguous'
          ? `${name} has ${t.candidates?.length ?? 'several'} candidates.`
          : `${name} has no body in the project.`;
    return { ok: true, text, title: 'Find definition', subtitle: name, summary, data: { kind: 'definition', name, from: relPath(ctx.root, path.resolve(ctx.root, from)), target: t } };
  },
};

/** "file:line:col" with the file as the workspace names it, or without it when it is `same`. */
function loc(ctx: AgentToolContext, base: string, l: { file?: string; line?: number; column?: number } | undefined, same?: string): string | undefined {
  if (!l || !l.line) {
    return undefined;
  }
  // clang names files relative to the compile command's directory.
  const f = l.file ? relPath(ctx.root, path.resolve(base, l.file)) : undefined;
  return `${f && f !== same ? f + ':' : ''}${l.line}:${l.column ?? 0}`;
}

function runData(ctx: AgentToolContext, a: AgentAnalysis, fn: string, checkers: string[], ctu: boolean): Extract<StepData, { kind: 'run' }> {
  const same = relPath(ctx.root, a.file);
  const st = a.stats.find((s) => s.function === fn || s.function === plain(fn)) ?? a.stats[0];
  const eg = a.egraph;
  const calls = eg?.calls;
  const warnings = a.reports.map((r) => ({
    checker: r.checker,
    message: r.message,
    loc: loc(ctx, a.cwd, r, '') ?? '',
    path: r.path.map((p) => ({ loc: loc(ctx, a.cwd, p, same) ?? '', message: p.message })),
  }));
  const notInlined = (calls?.sites ?? [])
    .filter((s) => s.opaque.length && !s.inlined.length)
    .map((s): NotInlinedRow => {
      const r = eg?.reasons[s.key];
      const callee = r?.callee ?? /^([A-Za-z_][\w:]*)\s*\(/.exec(s.text)?.[1];
      return { call: s.text, callee, loc: loc(ctx, a.cwd, s.loc, same), why: r?.text, kind: r?.kind, info: r?.info };
    });
  const inlinedFrom = (calls?.frames ?? [])
    .filter((f) => f.id > 0 && f.foreign)
    .map((f) => ({ callee: f.callee ?? f.call?.text ?? '?', file: f.body?.file ? relPath(ctx.root, path.resolve(a.cwd, f.body.file)) : '?', nodes: f.nodes }));
  const taint = (eg?.taint?.steps ?? []).map((s) => ({
    kind: s.kind,
    stmt: s.stmt || s.at || '',
    loc: loc(ctx, a.cwd, s.location, same),
    values: taintValues(s),
  }));
  return {
    kind: 'run',
    file: same,
    fn,
    checkers,
    ctu,
    warnings,
    nodes: eg?.nodeCount,
    blocks: st ? { total: st.totalBlocks, unreachable: st.unreachableBlocks } : undefined,
    budgetHit: st?.budgetHit,
    notInlined,
    inlinedFrom,
    taint,
    taintRules: rulesRead(ctx, a, checkers),
    ...(a.egraphSkipped ? { noGraph: a.egraphSkipped } : {}),
  };
}

/** What a taint step tainted (or cleaned, or reported), in the words of clang's notes. */
function taintValues(s: TaintStep): string[] {
  return s.values.map((v) => (v.name ? (v.where ? `${v.name} (${v.where})` : v.name) : v.where ?? v.symbol)).filter((v) => !!v);
}

const isTaintChecker = (c: string) => /(^|\.)taint(\.|$)/.test(c);

/** Where the bodies of the calls the analyzer did not inline are, by the project index: another file, or nowhere (a library). */
async function locateBodies(ctx: AgentToolContext, file: string, rows: NotInlinedRow[], signal?: AbortSignal): Promise<void> {
  const { index } = rows.length ? await ctx.index(signal) : { index: undefined };
  for (const g of index ? rows : []) {
    const t = g.callee ? index!.resolveCall(file, g.callee) : undefined;
    if (t?.kind === 'external') {
      g.library = true;
    } else if (t?.kind === 'defined') {
      g.bodyIn = relPath(ctx.root, t.def.file);
    }
  }
}

/** What a step did to the values it names: tainted them; for a stop, a call not inlined that no rule covers, left them untainted. */
const taintArrow = (kind: string, values: string[]) => (!values.length ? '' : kind === 'stop' ? ` → untainted: ${values.join(', ')}` : ` → ${values.join(', ')}`);

/** The taint rules file a run's taint checker read: the Config option of its options. */
function rulesRead(ctx: AgentToolContext, a: Analysis, checkers: string[]): RulesRow | undefined {
  if (!checkers.some(isTaintChecker)) {
    return undefined;
  }
  const set = Object.entries(a.egraphOptions.analyzerConfig).find(([k, v]) => isTaintConfigOption(k) && String(v ?? '').trim());
  if (!set) {
    return undefined;
  }
  const r = readRulesFile(path.resolve(ctx.root, String(set[1]).trim()));
  return { file: relPath(ctx.root, r.path), rules: r.rules.length, error: r.error ?? (r.exists ? undefined : 'the file is not there') };
}

const rulesLine = (r: RulesRow) => `Taint rules: ${r.file} (${r.error ? `not read: ${r.error}` : `${r.rules} rule${r.rules === 1 ? '' : 's'}`}).`;

function runText(d: Extract<StepData, { kind: 'run' }>, a: AgentAnalysis): string {
  const out = [`${d.fn} in ${d.file}; checkers: ${d.checkers.join(', ')}; CTU ${d.ctu ? 'on' : 'off'}.`];
  const failedRun = a.egraphRun && a.egraphRun.code !== 0 && !a.reports.length ? a.egraphRun : undefined;
  if (failedRun) {
    const why = runFailure(failedRun);
    const errs = why?.kind === 'compile' || why?.kind === 'error' ? failedRun.stderr.split('\n').filter((l) => /error:/.test(l)).slice(0, 6) : [];
    out.push(`No result: ${why?.message ?? `clang exited with ${failedRun.code}`}${errs.length ? ':\n' + errs.join('\n') : ''}`);
  }
  if (a.egraphUnavailable) {
    out.push(`No exploded graph: ${a.egraphUnavailable}`);
  }
  if (d.noGraph) {
    out.push(
      `No exploded graph: ${d.noGraph}. So the calls the analyzer did not inline, the functions CTU brought in and the taint steps are not known` +
        (d.blocks ? `; ${d.blocks.total - d.blocks.unreachable} of ${d.blocks.total} CFG blocks reached${d.budgetHit ? ', and a budget ran out: some paths were not explored' : ''}` : '') +
        '. exploded_graph: true dumps it anyway (slow).',
    );
  }
  out.push(`Warnings: ${d.warnings.length}`);
  d.warnings.forEach((w, i) => {
    out.push(`${i + 1}. ${w.checker ?? 'warning'} at ${w.loc}: ${w.message}`);
    if (w.path.length) {
      out.push('   path: ' + w.path.map((p) => `${p.loc} ${p.message}`).join('; '));
    }
  });
  if (d.nodes !== undefined) {
    out.push(
      `Exploded graph: ${d.nodes} nodes` +
        (d.blocks ? `; ${d.blocks.total - d.blocks.unreachable} of ${d.blocks.total} CFG blocks reached` : '') +
        (d.budgetHit ? '; the analyzer stopped early (a budget ran out), so some paths were not explored.' : '; every path explored within budget.'),
    );
  }
  if (d.notInlined.length) {
    out.push('Calls not inlined (analyzed without the body; the result is a new value):');
    out.push(
      ...d.notInlined.map(
        (c) =>
          `- ${c.call}${c.loc ? ` at ${c.loc}` : ''}${c.why ? `: ${c.why}` : ''}${c.info ? ' (expected, not a gap)' : ''}` +
          (c.library ? '. Project index: no body in the project (a library function)' : c.bodyIn ? `. Project index: the body is in ${c.bodyIn}` : ''),
      ),
    );
  }
  if (d.inlinedFrom.length) {
    out.push('Inlined from other files (CTU):');
    out.push(...d.inlinedFrom.map((f) => `- ${f.callee} from ${f.file} (${f.nodes} nodes)`));
  }
  if (a.importErrors.length) {
    out.push('CTU could not import:');
    out.push(...a.importErrors.slice(0, 10).map((e) => `- ${e.node} at ${e.file}:${e.line}:${e.column} (${e.count}×)`));
  }
  if (d.taintRules) {
    out.push(rulesLine(d.taintRules));
  }
  if (d.taint.length) {
    out.push('Taint, step by step:');
    out.push(...d.taint.map((t) => `- ${t.kind} ${t.stmt}${t.loc ? ` at ${t.loc}` : ''}${taintArrow(t.kind, t.values)}`));
  }
  return out.join('\n');
}

/** The checkers of a run in a step's subtitle: a few by name, a preset's worth by count. */
function checkerLabel(checkers: string[]): string {
  const named = checkers.filter((x) => x !== 'core');
  return !named.length ? 'core' : named.length > 3 ? `${checkers.length} checkers` : named.map((x) => x.split('.').pop()).join(', ');
}

/** The checkers a tool was asked for, if any. */
function checkerList(v: unknown): string[] | undefined {
  const list = Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string' && !!c.trim()).map((c) => c.trim()) : [];
  return list.length ? list : undefined;
}

/** Of these, the names that are neither a checker nor a package of this clang. */
async function unknownCheckers(ctx: AgentToolContext, asked: string[] | undefined): Promise<string[]> {
  if (!asked?.length) {
    return [];
  }
  const known = new Set(await ctx.checkerNames());
  const packages = [...known].map((k) => k.split('.').slice(0, -1).join('.'));
  return known.size ? asked.filter((c) => !known.has(c) && !packages.some((p) => p === c || p.startsWith(c + '.'))) : [];
}

const runCheckers: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'run_checkers',
      description:
        'Run the Clang Static Analyzer on one function: its warnings with their path notes, how much of the function the analyzer explored, the calls it did not inline and why, the functions it inlined from other files, and the taint steps when a taint checker is on. CTU (cross translation unit analysis) lets clang inline functions whose body is in another file; it needs the CTU index.',
      parameters: {
        type: 'object',
        properties: {
          function: { type: 'string', description: 'The function to analyze' },
          file: { type: 'string', description: 'Its source file, relative to the workspace. Optional when the name is unique in the project.' },
          checkers: { type: 'array', items: { type: 'string' }, description: "Checkers to turn on, e.g. [\"core\", \"alpha.security.taint.TaintPropagation\"]. Default: the file's own. clang's default checkers (core, unix, deadcode…) run too, whatever is asked." },
          ctu: { type: 'boolean', description: "Turn CTU on (true) or off (false). Default: as the file's options have it." },
          exploded_graph: {
            type: 'boolean',
            description:
              'Dump the exploded graph, which tells the calls not inlined, the functions CTU brought in and the taint steps: true always, false never. Default: only when it can be read; a function that ran out of budget has a graph of gigabytes that takes minutes.',
          },
        },
        required: ['function'],
      },
    },
  },
  async run(args, ctx, signal) {
    const fnArg = str(args.function);
    if (!fnArg) {
      return failed('Checker run', '', 'run_checkers needs "function"');
    }
    const where = await locate(ctx, fnArg, str(args.file), signal);
    if ('error' in where) {
      return failed('Checker run', fnArg, where.error);
    }
    const asked = checkerList(args.checkers);
    const unknown = await unknownCheckers(ctx, asked);
    if (unknown.length) {
      return failed('Checker run', fnArg, `this clang has no checker or package ${unknown.join(', ')}`);
    }
    const ctuArg = typeof args.ctu === 'boolean' ? args.ctu : undefined;
    const c = ctx.ctu();
    if (ctuArg && !c.ready) {
      return failed('Checker run', fnArg, `CTU needs the CTU index, and ${relPath(ctx.root, c.dir)} has none. Ask the user to run "CSA Inspector: Build CTU Index"`);
    }
    const stale = ctuArg !== false ? await staleCtu(ctx) : undefined;
    if (ctuArg && stale) {
      return failed('Checker run', fnArg, `${stale} ${REBUILD_ASK}`);
    }
    const checkers = asked?.length ? asked : ctx.fileCheckers(where.file);
    const egraphArg = typeof args.exploded_graph === 'boolean' ? args.exploded_graph : undefined;
    const a = await ctx.analyze(where.file, where.fn, { checkers: asked?.length ? asked : undefined, ctu: ctuArg, egraph: egraphArg }, signal);
    if (!a) {
      return failed('Checker run', fnArg, 'the run was stopped');
    }
    const ctu = ctuArg ?? (a.egraphOptions.analyzerConfig['experimental-enable-naive-ctu-analysis'] === 'true');
    // CTU on by the file's options, with an index this clang can't load: the run imported nothing.
    const leftOut = [...new Set([...Object.values(a.runs), a.slow, a.egraphRun].flatMap((r) => r?.leftOut ?? []))];
    const staleNote = [
      ctu && stale ? `${stale} ${REBUILD_ASK}` : '',
      leftOut.length ? `This clang has no ${leftOut.join(', ')}: the file's checker list names ${leftOut.length === 1 ? 'it' : 'them'}, and the run left ${leftOut.length === 1 ? 'it' : 'them'} out.` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const d = runData(ctx, a, where.fn, checkers, ctu);
    await locateBodies(ctx, where.file, d.notInlined, signal);
    const w = d.warnings;
    const gaps = d.notInlined.filter((g) => !g.info && !g.library);
    const summary =
      (w.length === 0 ? '0 warnings.' : w.length === 1 ? `1 warning at ${w[0].loc}: ${w[0].message}.` : `${w.length} warnings; the first at ${w[0].loc}: ${w[0].message}.`) +
      (d.inlinedFrom.length ? ` Inlined from other files: ${d.inlinedFrom.map((f) => `${f.callee} (${f.file})`).join(', ')}.` : '') +
      (gaps.length ? ` Not inlined: ${gaps.map((g) => g.call + (g.bodyIn ? ` (body in ${g.bodyIn})` : '')).join(', ')}.` : '') +
      (d.budgetHit ? ' A budget ran out: some paths were not explored.' : '') +
      (d.noGraph ? ' No exploded graph: too big to read.' : '') +
      (staleNote ? ` ${staleNote}` : '');
    return {
      ok: true,
      text: clip((staleNote ? staleNote + '\n' : '') + runText(d, a)),
      title: 'Checker run',
      subtitle: `${plain(where.fn)} · ${checkerLabel(checkers)} · CTU ${ctu ? 'on' : 'off'}`,
      summary,
      data: d,
    };
  },
};

/** What the agent asks of the user when the CTU index is another clang's. */
const REBUILD_ASK = 'Ask the user to rebuild it (Rebuild CTU index above the panel, or "CSA Inspector: Build CTU Index"), or run with ctu false.';

/** Why this clang can't use the CTU index, when there is one it can't use. */
async function staleCtu(ctx: AgentToolContext): Promise<string | undefined> {
  return ctx.ctu().ready ? ctx.ctuStale?.() : undefined;
}

const projectIndexTool: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'project_index',
      description:
        "A summary of the whole project's call graph: how many files, functions and calls, the calls that go into another file (which clang analyzes without the callee's body unless CTU is on), and the calls with more than one candidate definition.",
      parameters: { type: 'object', properties: {} },
    },
  },
  async run(_args, ctx, signal) {
    const { index, note } = await ctx.index(signal);
    if (!index) {
      return failed('Project index', '', `no project index: ${note}`);
    }
    const s = index.summary();
    const crossFile: Extract<StepData, { kind: 'project' }>['crossFile'] = [];
    const ambiguous: Extract<StepData, { kind: 'project' }>['ambiguous'] = [];
    for (const u of index.units) {
      const seen = new Set<string>();
      for (const e of u.edges) {
        const k = `${e.caller}\0${e.callee}`;
        if (seen.has(k)) {
          continue;
        }
        seen.add(k);
        const t = index.resolveCall(u.unit, e.callee);
        if (t.kind === 'defined' && t.how === 'other-unit') {
          crossFile.push({ from: relPath(ctx.root, u.unit), caller: e.caller, callee: e.callee, to: relPath(ctx.root, t.def.file) });
        } else if (t.kind === 'ambiguous') {
          ambiguous.push({ from: relPath(ctx.root, u.unit), caller: e.caller, callee: e.callee, why: t.why });
        }
      }
    }
    const failedUnits = index.units.filter((u) => u.error);
    const lines = [
      `${s.units} files, ${s.functions} functions, ${s.calls} calls. ${note}.`,
      s.linkageKnown ? 'Linkage is known (clang-extdef-mapping ran).' : 'Linkage is not known for every file: static functions may be taken for external ones.',
      `Calls into another file (${crossFile.length}):`,
      ...crossFile.slice(0, 80).map((c) => `- ${c.from}: ${c.caller} → ${c.callee} in ${c.to}`),
      `Calls with more than one candidate (${ambiguous.length}):`,
      ...ambiguous.slice(0, 40).map((c) => `- ${c.from}: ${c.caller} → ${c.callee}: ${c.why}`),
      ...(failedUnits.length ? [`Files clang could not index (${failedUnits.length}):`, ...failedUnits.slice(0, 20).map((u) => `- ${relPath(ctx.root, u.unit)}: ${(u.error ?? '').split('\n')[0]}`)] : []),
    ];
    return {
      ok: true,
      text: clip(lines.join('\n')),
      title: 'Project index',
      subtitle: `${s.units} files`,
      summary: `${s.functions} functions and ${s.calls} calls. ${crossFile.length} calls go into another file; ${ambiguous.length} have more than one candidate.`,
      data: { kind: 'project', summary: s, crossFile, ambiguous },
    };
  },
};

/** A CFG for the model, as clang prints it: blocks, their elements, the terminator and the successors. */
export function cfgText(cfg: CfgFunction, mark: number[] = []): string {
  const block = (b: CfgBlock) => {
    // Every element: the others refer to them by number ([B4.2]), implicit casts too.
    const els = b.stmts;
    const succ = b.succs.map((x) => (x === null ? 'unreachable' : 'B' + x)).join(', ');
    return [
      `${b.label}${mark.includes(b.id) ? '  <- the call' : ''}`,
      ...els.map((e) => '  ' + e),
      ...(b.terminator ? ['  T: ' + b.terminator] : []),
      ...(succ ? ['  -> ' + succ] : []),
    ].join('\n');
  };
  return `${cfg.signature}\n` + cfg.blocks.map(block).join('\n');
}

/** Blocks of `cfg` with a call to `callee`: an element that names it, as clang prints a callee. */
export function callBlocks(cfg: CfgFunction, callee: string): number[] {
  const base = plain(callee);
  const short = base.split('::').pop()!;
  const names = (s: string) => {
    const e = s.replace(/^\d+:\s*/, '');
    return e === base || e === short || e.endsWith('::' + short) || new RegExp(`(^|[^\\w])${short.replace(/[^\w]/g, '\\$&')}\\s*\\(`).test(e);
  };
  return cfg.blocks.filter((b) => b.stmts.some(names)).map((b) => b.id);
}

const crossCfg: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'cross_procedure_cfg',
      description:
        "The control flow graphs (clang's CFG) of a caller and of a function it calls, which may be in another file, and the blocks of the caller where the call is: to follow a value from the caller into the callee and back.",
      parameters: {
        type: 'object',
        properties: {
          caller: { type: 'string', description: 'The calling function' },
          callee: { type: 'string', description: 'The called function' },
          file: { type: 'string', description: "The caller's source file, relative to the workspace. Optional when the name is unique." },
        },
        required: ['caller', 'callee'],
      },
    },
  },
  async run(args, ctx, signal) {
    const callerArg = str(args.caller);
    const calleeArg = str(args.callee);
    if (!callerArg || !calleeArg) {
      return failed('Cross-procedure CFG', '', 'cross_procedure_cfg needs "caller" and "callee"');
    }
    const sub = `${callerArg} → ${calleeArg}`;
    const caller = await locate(ctx, callerArg, str(args.file), signal);
    if ('error' in caller) {
      return failed('Cross-procedure CFG', sub, caller.error);
    }
    const { index, note } = await ctx.index(signal);
    if (!index) {
      return failed('Cross-procedure CFG', sub, `no project index to find ${calleeArg} in: ${note}`);
    }
    const t = index.resolveCall(caller.file, calleeArg);
    if (t.kind !== 'defined') {
      return failed('Cross-procedure CFG', sub, t.kind === 'ambiguous' ? `${calleeArg} has more than one candidate: ${t.why}` : `${calleeArg} has no body in the project: ${t.why}`);
    }
    const calleeFile = t.def.units.find((u) => path.resolve(u) === path.resolve(t.def.file)) ?? t.def.units[0];
    const [a, b] = await Promise.all([ctx.cfg(caller.file, caller.fn, signal), ctx.cfg(calleeFile, t.def.analyzerName, signal)]);
    if (!a.cfg || !b.cfg) {
      return failed('Cross-procedure CFG', sub, `no CFG for ${!a.cfg ? caller.fn : t.def.analyzerName}: ${(!a.cfg ? a.error : b.error) ?? 'clang printed none'}`);
    }
    const at = callBlocks(a.cfg, t.def.name);
    const callerFile = relPath(ctx.root, caller.file);
    const calleeRel = relPath(ctx.root, t.def.file);
    const text = [
      `Caller ${caller.fn} in ${callerFile}; the call to ${t.def.analyzerName} is in ${at.length ? at.map((x) => 'B' + x).join(', ') : 'no block clang names it in'}.`,
      cfgText(a.cfg, at),
      '',
      `Callee ${t.def.analyzerName} in ${calleeRel}${t.how === 'other-unit' ? ' (another file)' : ''}:`,
      cfgText(b.cfg),
    ].join('\n');
    return {
      ok: true,
      text: clip(text),
      title: 'Cross-procedure CFG',
      subtitle: `${plain(caller.fn)} → ${t.def.name}`,
      summary: `${plain(caller.fn)} (${a.cfg.blocks.length} blocks) calls ${t.def.name} in ${at.map((x) => 'B' + x).join(', ') || 'no block'}; ${t.def.name} is in ${calleeRel} (${b.cfg.blocks.length} blocks).`,
      data: { kind: 'cross_cfg', caller: { name: caller.fn, file: callerFile, cfg: a.cfg }, callee: { name: t.def.analyzerName, file: calleeRel, cfg: b.cfg }, callBlocks: at },
    };
  },
};

// ---------------------------------------------------------------------------
// Taint: the rules of the taint checker, and the path of the taint over the CFGs.

const RULE_WORD: Record<TaintRule['kind'], string> = { source: 'source', propagation: 'propagation', filter: 'sanitizer', sink: 'sink' };
const argList = (xs?: number[]) => `[${(xs ?? []).join(', ')}]`;
const qualified = (r: TaintRule) => (r.scope ? `${r.scope.replace(/::$/, '')}::${r.name}` : r.name);

/** A rule in a line: "propagation row_of: from [0] to [-1]". */
export function ruleText(r: TaintRule): string {
  const head = `${RULE_WORD[r.kind]} ${qualified(r)}`;
  switch (r.kind) {
    case 'source':
      return `${head}: taints ${argList(r.dstArgs)}`;
    case 'propagation':
      return `${head}: from ${argList(r.srcArgs)} to ${argList(r.dstArgs)}`;
    case 'filter':
      return `${head}: cleans ${argList(r.args)}`;
    default:
      return `${head}: reports ${argList(r.args)}`;
  }
}

const sameFunction = (a: TaintRule, b: TaintRule) => a.name === b.name && (a.scope ?? '').replace(/::$/, '') === (b.scope ?? '').replace(/::$/, '');
const sameRule = (a: TaintRule, b: TaintRule) => a.kind === b.kind && sameFunction(a, b);

/**
 * The rule of a function clang's taint checker goes by: it takes one rule per
 * call, the first it finds of the file's sanitizers, then its sinks, then its
 * propagations and sources (in the order of the file). Its own rules for the C
 * library come before all of them.
 */
export function ruleInEffect(rules: TaintRule[], of: TaintRule): TaintRule | undefined {
  const mine = rules.filter((r) => sameFunction(r, of));
  return mine.find((r) => r.kind === 'filter') ?? mine.find((r) => r.kind === 'sink') ?? mine[0];
}

/** Argument numbers as a model gives them: 0, "1", or -1 and "ret" for the return value. */
function argNumbers(v: unknown): number[] | undefined | 'bad' {
  if (v === undefined || v === null) {
    return undefined;
  }
  const one = (x: unknown) =>
    typeof x === 'number' && Number.isInteger(x) ? x : typeof x === 'string' && /^\s*-?\d+\s*$/.test(x) ? Number(x) : typeof x === 'string' && /^\s*ret(urn)?\s*$/i.test(x) ? -1 : undefined;
  const xs = (Array.isArray(v) ? v : [v]).map(one);
  return xs.every((x) => x !== undefined) ? (xs as number[]) : 'bad';
}

const addTaintRule: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'add_taint_rule',
      description:
        "Add a rule to the taint checker's rules and point the file's taint checker at them (its Config option), so that its next run uses them. Only when the user asks to add or change a taint rule. A source taints what a call returns or writes; a propagation carries taint from some arguments to others or to the return value; a sanitizer cleans its arguments; a sink reports a tainted argument. Arguments count from 0, and -1 is the return value. A rule of the same kind for the same function is replaced. The checker takes one rule per function, and its own rules for the C library (getenv, atoi, strcpy…) come first. Run run_checkers or taint_graph afterwards to see what it changes.",
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['source', 'propagation', 'sanitizer', 'sink'] },
          function: { type: 'string', description: 'The function the rule is for, as the code calls it; ns::name for a C++ qualifier' },
          from: { type: 'array', items: { type: 'integer' }, description: 'propagation: the arguments whose taint it takes' },
          to: { type: 'array', items: { type: 'integer' }, description: 'source and propagation: what becomes tainted (-1: the return value). sanitizer and sink: the arguments it applies to' },
          file: { type: 'string', description: 'The source file whose runs should use the rules, relative to the workspace' },
        },
        required: ['kind', 'function', 'to', 'file'],
      },
    },
  },
  async run(args, ctx) {
    const kindArg = str(args.kind)?.toLowerCase();
    const kind = kindArg === 'sanitizer' || kindArg === 'filter' ? 'filter' : kindArg;
    const fnArg = str(args.function);
    const sub = [kindArg, fnArg].filter(Boolean).join(' ');
    if (kind !== 'source' && kind !== 'propagation' && kind !== 'filter' && kind !== 'sink') {
      return failed('Taint rule', sub, 'kind is one of source, propagation, sanitizer and sink');
    }
    if (!fnArg) {
      return failed('Taint rule', sub, 'add_taint_rule needs "function"');
    }
    const fileArg = str(args.file);
    if (!fileArg) {
      return failed('Taint rule', sub, 'add_taint_rule needs "file": the source file whose runs should use the rule');
    }
    const file = path.resolve(ctx.root, fileArg);
    if (!fs.existsSync(file)) {
      return failed('Taint rule', sub, `there is no file ${fileArg} in the workspace`);
    }
    const to = argNumbers(args.to);
    const from = argNumbers(args.from);
    if (to === 'bad' || from === 'bad') {
      return failed('Taint rule', sub, 'argument numbers are integers: 0 is the first argument, -1 the return value');
    }
    const { name, scope } = splitQualified(fnArg);
    const rule: TaintRule = {
      kind,
      name,
      ...(scope ? { scope } : {}),
      ...(kind === 'source' ? { dstArgs: to ?? [] } : kind === 'propagation' ? { srcArgs: from ?? [], dstArgs: to ?? [] } : { args: to ?? [] }),
    };
    const title = `${RULE_WORD[kind]} ${qualified(rule)}`;
    const why = ruleProblem(rule);
    if (why) {
      return failed('Taint rule', title, `the rule is not valid: ${why}`);
    }
    const before = await ctx.taintRules(file);
    const shown = relPath(ctx.root, before.path);
    if (before.error) {
      return failed('Taint rule', title, `${shown} could not be read (${before.error}): fix it in the Checkers tab, or by hand, first`);
    }
    const old = before.rules.find((r) => sameRule(r, rule));
    const same = !!old && ruleText(old) === ruleText(rule);
    let after = before;
    if (!same || !before.applied) {
      try {
        after = await ctx.saveTaintRules(file, [...before.rules.filter((r) => !sameRule(r, rule)), rule]);
      } catch (e) {
        return failed('Taint rule', title, (e as Error).message);
      }
    }
    const change = same ? 'unchanged' : old ? 'replaced' : 'added';
    const rel = relPath(ctx.root, file);
    const taintOn = ctx.fileCheckers(file).some(isTaintChecker);
    const inEffect = ruleInEffect(after.rules, rule);
    const others = after.rules.filter((r) => sameFunction(r, rule) && r.kind !== rule.kind);
    const lines = [
      change === 'unchanged'
        ? `${shown} already has this rule: ${ruleText(rule)}.`
        : `${change === 'added' ? 'Added to' : 'Replaced in'} ${shown}: ${ruleText(rule)}${old ? ` (it was: ${ruleText(old)})` : ''}.`,
      before.applied ? `${rel}'s taint checker reads this file (${after.option}).` : `${rel}'s taint checker reads this file from its next run on: ${after.option} is set for it now.`,
      ...(taintOn ? [] : [`${rel}'s own checkers have no taint checker: run_checkers needs one in its checkers to use the rules (taint_graph turns it on).`]),
      ...(others.length && inEffect
        ? [
            `${qualified(rule)} has ${others.map((r) => `a ${RULE_WORD[r.kind]} rule`).join(' and ')} too. The checker takes one rule per function (sanitizers first, then sinks, then propagations and sources): it goes by the ${RULE_WORD[inEffect.kind]} rule${sameRule(inEffect, rule) ? ', this one' : `, not this one`}.`,
          ]
        : []),
      `The rules there now (${after.rules.length}; arguments count from 0, -1 is the return value):`,
      ...after.rules.map((r) => '- ' + ruleText(r)),
      'Run run_checkers or taint_graph on the function again to see what the rule changes.',
    ];
    return {
      ok: true,
      text: lines.join('\n'),
      title: 'Taint rule',
      subtitle: title,
      summary:
        (change === 'unchanged' ? `Already in ${shown}` : `${change === 'added' ? 'Added to' : 'Replaced in'} ${shown}`) +
        ` (${after.rules.length} rule${after.rules.length === 1 ? '' : 's'}).` +
        (before.applied ? '' : ` ${rel} uses the rules from its next run.`),
      data: {
        kind: 'taint_rule',
        file: rel,
        rulesFile: shown,
        option: after.option,
        rule,
        change,
        applied: before.applied ? 'already' : 'now',
        rules: after.rules,
        ...(others.length && inEffect ? { others: others.map((r) => r.kind), inEffect: inEffect.kind } : {}),
      },
    };
  },
};

const STEP_WORD: Record<TaintStepKind, string> = { source: 'source', propagation: 'propagation', filter: 'sanitizer', sink: 'sink', stop: 'stops at' };
const MAX_GRAPH_FUNCTIONS = 5;

const taintGraph: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'taint_graph',
      description:
        "The taint propagation graph of one function: each taint step, in the function it happened in (the analyzed one, or one the analyzer inlined, from another file with CTU) and on its CFG block: where the taint starts (source), the calls that carry it on (propagation), where it is cleaned (sanitizer), where it reaches a report (sink), and the calls that do not carry it (not inlined), with what each step takes the taint from. Runs the analyzer with the taint checker on and the file's taint rules.",
      parameters: {
        type: 'object',
        properties: {
          function: { type: 'string', description: 'The function to analyze' },
          file: { type: 'string', description: 'Its source file, relative to the workspace. Optional when the name is unique in the project.' },
          ctu: { type: 'boolean', description: "Turn CTU on (true) or off (false). Default: as the file's options have it." },
        },
        required: ['function'],
      },
    },
  },
  async run(args, ctx, signal) {
    const fnArg = str(args.function);
    if (!fnArg) {
      return failed('Taint graph', '', 'taint_graph needs "function"');
    }
    const where = await locate(ctx, fnArg, str(args.file), signal);
    if ('error' in where) {
      return failed('Taint graph', fnArg, where.error);
    }
    const ctuArg = typeof args.ctu === 'boolean' ? args.ctu : undefined;
    if (ctuArg && !ctx.ctu().ready) {
      return failed('Taint graph', fnArg, `CTU needs the CTU index, and ${relPath(ctx.root, ctx.ctu().dir)} has none. Ask the user to run "CSA Inspector: Build CTU Index"`);
    }
    const stale = ctuArg ? await staleCtu(ctx) : undefined;
    if (stale) {
      return failed('Taint graph', fnArg, `${stale} ${REBUILD_ASK}`);
    }
    const own = ctx.fileCheckers(where.file);
    // Without a taint checker of its own, the file's run gets the one that reports (GenericTaint since clang 19, which turns on TaintPropagation).
    const names = own.some(isTaintChecker) ? [] : await ctx.checkerNames();
    const reporter = names.find((n) => /^(optin|alpha\.security)\.taint\.GenericTaint$/.test(n)) ?? taintConfigChecker(names) ?? 'alpha.security.taint.TaintPropagation';
    const checkers = own.some(isTaintChecker) ? own : [...own, reporter];
    const a = await ctx.analyze(where.file, where.fn, { checkers, ctu: ctuArg }, signal);
    if (!a) {
      return failed('Taint graph', plain(where.fn), 'the run was stopped');
    }
    const ctu = ctuArg ?? a.egraphOptions.analyzerConfig['experimental-enable-naive-ctu-analysis'] === 'true';
    const sub = `${plain(where.fn)} · CTU ${ctu ? 'on' : 'off'}`;
    const eg = a.egraph;
    if (!eg?.calls) {
      const why = a.egraphSkipped ?? a.egraphUnavailable ?? (eg?.unloadedBytes ? `the exploded graph is too large to read (${Math.round(eg.unloadedBytes / 1e6)} MB)` : 'clang gave no exploded graph');
      // The taint is in the exploded graph; the reports of the run still have their path notes.
      const w = runData(ctx, a, where.fn, checkers, ctu).warnings;
      const notes = w.map((x, i) => `${i + 1}. ${x.checker ?? 'warning'} at ${x.loc}: ${x.message}${x.path.length ? '\n   path: ' + x.path.map((p) => `${p.loc} ${p.message}`).join('; ') : ''}`);
      return {
        ok: false,
        text: clip(`Error: no taint graph: ${why}.` + (w.length ? `\nThe run's warnings, with their path notes:\n${notes.join('\n')}` : ' The run has no warnings.')),
        title: 'Taint graph',
        subtitle: sub,
        summary: why,
      };
    }
    const calls = eg.calls;
    const steps = eg.taint?.steps ?? [];
    const run = runData(ctx, a, where.fn, checkers, ctu);
    // The calls the taint stops at: where their bodies are.
    await locateBodies(ctx, where.file, run.notInlined.filter((c) => steps.some((t) => t.kind === 'stop' && t.stmt === c.call)), signal);
    const same = relPath(ctx.root, a.file);
    // Where each step is: the frame, and the block of that frame's function, at the step's own program point.
    const places = new Map(steps.map((t) => [t.id, placeOf(calls, t.nodes[0], t.point)]));
    const frameOf = (t: TaintStep) => places.get(t.id)?.frame ?? 0;

    // The functions: the analyzed one, each one a step is in (and those between), and each one the taint goes through.
    const frames = [0];
    const addFrame = (id: number) => {
      const chain: number[] = [];
      for (let f: number | undefined = id; f !== undefined && f !== 0; f = calls.frames[f]?.parent) {
        chain.unshift(f);
      }
      for (const f of chain) {
        if (!frames.includes(f) && frames.length < MAX_GRAPH_FUNCTIONS) {
          frames.push(f);
        }
      }
    };
    steps.forEach((t) => addFrame(frameOf(t)));
    const through = new Set<number>();
    for (const f of calls.frames) {
      const text = f.call?.text;
      if (f.id && text && steps.some((t) => t.stmt.includes(text) && frameOf(t) === f.parent)) {
        through.add(f.id);
        addFrame(f.id);
      }
    }
    const { index } = frames.length > 1 ? await ctx.index(signal) : { index: undefined };
    const where0 = { file: where.file, fn: where.fn };
    const sources: { file: string; fn: string }[] = [where0];
    const functions: TaintGraphFunction[] = [{ name: where.fn, file: same, callBlocks: [], onPath: true }];
    for (const id of frames.slice(1)) {
      const f = calls.frames[id];
      const parent = Math.max(0, frames.indexOf(f.parent ?? 0));
      const callee = f.callee ?? /^([A-Za-z_][\w:~]*)\s*\(/.exec(f.call?.text ?? '')?.[1] ?? '?';
      const t = index?.resolveCall(sources[parent].file, plain(callee));
      let src = { file: sources[parent].file, fn: callee };
      if (t?.kind === 'defined') {
        src = { file: t.def.file, fn: t.def.analyzerName };
      } else if (f.body?.file) {
        src = { file: path.resolve(a.cwd, f.body.file), fn: callee };
      }
      sources.push(src);
      // Where the call is, when it is in the analyzed function: its block when the path entered the call.
      const at = f.parent === 0 ? [...new Set(f.enters.map((n) => calls.nodeBlock[n]).filter((b): b is number => b !== undefined))] : [];
      functions.push({ name: src.fn, file: relPath(ctx.root, src.file), parent, callBlocks: at, call: f.call?.text, foreign: f.foreign, onPath: through.has(id) || steps.some((x) => frameOf(x) === id) });
    }
    const fnIndex = new Map(frames.map((id, i) => [id, i]));
    // Why a call does not carry the taint: it was not inlined, and where its body is.
    const notCarried = (t: TaintStep): string | undefined => {
      const c = run.notInlined.find((n) => n.call === t.stmt);
      return !c ? undefined : c.bodyIn ? `not inlined: its body is in ${c.bodyIn}${ctu ? '' : ', and CTU is off'}` : c.library ? 'not inlined: no body in the project' : c.why ? `not inlined: ${c.why}` : undefined;
    };
    const rows: TaintGraphStep[] = steps.map((t) => {
      const fi = fnIndex.get(frameOf(t)) ?? -1;
      const block = places.get(t.id)?.block;
      const note = t.kind === 'stop' ? notCarried(t) : undefined;
      return {
        id: t.id,
        kind: t.kind,
        stmt: t.stmt || t.at || '',
        loc: loc(ctx, a.cwd, t.location, same),
        values: taintValues(t),
        fn: fi,
        ...(block !== undefined ? { block } : {}),
        from: t.from,
        ...(t.message ? { message: t.message } : {}),
        ...(t.checker ? { checker: t.checker } : {}),
        ...(note ? { note } : {}),
      };
    });

    const num = new Map(rows.map((r, i) => [r.id, i + 1]));
    const fnName = (i: number) => (functions[i] ? plain(functions[i].name) : 'a function not drawn');
    const described = functions.map((f, i) =>
      !i
        ? `${plain(f.name)} (${f.file})`
        : `${plain(f.name)} (${f.file}; inlined${f.foreign ? ' from another file by CTU' : ''}${f.call ? ` at ${f.call}` : ''}` +
          `${f.callBlocks.length ? ` in ${fnName(f.parent!)} ${f.callBlocks.map((b) => 'B' + b).join(', ')}` : ''}${f.onPath ? '; the taint goes through it' : ''})`,
    );
    const lines = [
      `Taint in ${plain(where.fn)} (${same}); checkers: ${checkers.join(', ')}; CTU ${ctu ? 'on' : 'off'}.`,
      ...(run.taintRules ? [rulesLine(run.taintRules)] : []),
      `Functions: ${described.join('; ')}.`,
      rows.length ? 'Taint steps, each in its function and on its CFG block:' : 'No taint steps: nothing on the paths explored became tainted. A source rule (add_taint_rule) starts taint at a call.',
      ...rows.map(
        (r, i) =>
          `${i + 1}. ${STEP_WORD[r.kind]} ${r.stmt}${r.loc ? ` at ${r.loc}` : ''}${r.fn >= 0 ? `, in ${fnName(r.fn)}${r.block !== undefined ? ` B${r.block}` : ''}` : ''}` +
          `${r.from.length ? `, from ${r.from.map((x) => num.get(x) ?? '?').join(', ')}` : ''}${taintArrow(r.kind, r.values)}` +
          `${r.message ? `: ${r.checker ? r.checker + ': ' : ''}${r.message}` : ''}${r.note ? ` (${r.note})` : ''}`,
      ),
      `Warnings: ${run.warnings.length}`,
      ...run.warnings.map((w, i) => `${i + 1}. ${w.checker ?? 'warning'} at ${w.loc}: ${w.message}`),
      ...(eg.taint?.reporterOff ? [`The reporting part of the taint checker (${eg.taint.reporterOff}) is off in this run: its sinks report nothing.`] : []),
      ...(run.budgetHit ? ['A budget ran out: some paths were not explored, and their taint is not here.'] : []),
    ];
    const sink = rows.find((r) => r.kind === 'sink');
    const stops = rows.filter((r) => r.kind === 'stop');
    const passes = [...new Set(functions.slice(1).filter((f) => f.onPath).map((f) => plain(f.name) + (f.foreign ? ` (from ${f.file})` : '')))];
    return {
      ok: true,
      text: clip(lines.join('\n')),
      title: 'Taint graph',
      subtitle: sub,
      summary: !rows.length
        ? 'No taint steps: nothing on the paths explored became tainted.'
        : `${rows.length} taint step${rows.length === 1 ? '' : 's'}` +
          (passes.length ? `, through ${passes.join(', ')}` : '') +
          (sink ? `; it reaches ${sink.stmt}${sink.loc ? ` at ${sink.loc}` : ''}` : '; no sink') +
          (stops.length ? `; it stops at ${stops.map((r) => r.stmt).join(', ')}` : '') +
          '.',
      data: { kind: 'taint_graph', file: same, fn: where.fn, checkers, ctu, rules: run.taintRules, functions, steps: rows, warnings: run.warnings, budgetHit: run.budgetHit },
    };
  },
};

/** Every tool, in the order the model sees them. */
// ---------------------------------------------------------------------------
// Reports of whole TUs: the saved runs (Analyze This File, Analyze Project), and a new one
// ---------------------------------------------------------------------------

/** Lists in full, path notes included, up to this many reports; past it, a line each. */
const REPORTS_WITH_PATHS = 12;
/** The reports one answer of the reports tool lists. */
const MAX_REPORTS_LISTED = 60;
const MAX_PATH_NOTES = 12;

function tuReportRow(ctx: AgentToolContext, cwd: string, r: BugReport): TuReportRow {
  const at = loc(ctx, cwd, r, '') ?? '';
  const file = at.replace(/:\d+:\d+$/, '');
  return {
    checker: r.checker,
    message: r.message,
    loc: at,
    path: r.path.map((p) => ({ loc: loc(ctx, cwd, p, file) ?? '', message: p.message })),
    ...(r.function ? { function: r.function } : {}),
    ...(r.entry && r.entry !== r.function ? { entry: r.entry } : {}),
  };
}

function tuRow(ctx: AgentToolContext, key: string, r: TuResult, keep: (rep: BugReport) => boolean = () => true): TuRow {
  return {
    file: key,
    analyzedAt: r.analyzedAt,
    ms: r.timeMs,
    checkers: r.checkers,
    ...(r.error ? { error: r.error } : {}),
    ...(sourceChanged(ctx.root, key, r) ? { stale: true } : {}),
    ...(r.functions !== undefined ? { functions: r.functions } : {}),
    ...(r.budgetHit?.length ? { budgetHit: r.budgetHit } : {}),
    reports: r.reports.filter(keep).map((rep) => tuReportRow(ctx, r.cwd, rep)),
    total: r.reports.length,
  };
}

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Where a report is, and in which function: "in gz_read, analyzed from gzgetc_". */
function reportLine(w: TuReportRow, n: number): string {
  const where = w.function ? `; in ${w.function}${w.entry ? `, analyzed from ${w.entry} (inlined there)` : ''}` : '';
  return `${n}. ${w.loc} [${w.checker ?? 'warning'}] ${w.message}${where}`;
}

function pathLine(w: TuReportRow): string | undefined {
  if (!w.path.length) {
    return undefined;
  }
  const notes = w.path.slice(0, MAX_PATH_NOTES).map((p) => `${p.loc} ${p.message}`);
  return '   path: ' + notes.join('; ') + (w.path.length > MAX_PATH_NOTES ? `; … ${w.path.length - MAX_PATH_NOTES} more notes` : '');
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** The checkers most of these runs had: said once, so that only a run with others names its own. */
function commonCheckers(rows: TuRow[]): string[] | undefined {
  const seen = new Map<string, { list: string[]; n: number }>();
  for (const t of rows) {
    const k = [...t.checkers].sort().join(',');
    const e = seen.get(k) ?? { list: t.checkers, n: 0 };
    e.n++;
    seen.set(k, e);
  }
  return [...seen.values()].sort((a, b) => b.n - a.n)[0]?.list;
}

/**
 * A TU run's head line. In full (one file): when, how long, the checkers unless they are
 * `common`, what it found, and the functions a budget cut short. Brief (a list of
 * files): what it found and how many functions a budget cut short.
 */
function tuHead(t: TuRow, full: boolean, common?: string[]): string {
  const found = t.error ? `failed: ${t.error}` : count(t.total, 'report');
  const own = common && sameSet(t.checkers, common) ? '' : ` with ${t.checkers.join(', ')}`;
  const cut = t.budgetHit?.length ?? 0;
  if (!full) {
    const fns = t.functions !== undefined ? ` (${count(t.functions, 'function')}${cut ? `, ${cut} cut short by a budget` : ''})` : '';
    return `${t.file}: ${found}${fns}${own ? `; ran${own}` : ''}.${t.stale ? ' Changed since its run.' : ''}`;
  }
  const fns =
    t.functions !== undefined
      ? `; ${count(t.functions, 'function')} analyzed on ${t.functions === 1 ? 'its' : 'their'} own` +
        (cut ? `, a budget cut ${cut} short (some of their paths were not explored): ${t.budgetHit!.join(', ')}` : '')
      : '';
  return `${t.file}: analyzed ${when(t.analyzedAt)} in ${seconds(t.ms)}${own}; ${found}${fns}.${t.stale ? ' The file changed since: the reports may be out of date.' : ''}`;
}

/** A file named the way the model may name it: as the store keys it, a folder of it, or its end (gzread.c, src/gzread.c). */
function fileMatches(root: string, key: string, asked: string): boolean {
  const a = (path.isAbsolute(asked) ? fileKey(root, asked) : asked.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/+$/, '');
  return !a || a === '.' || key === a || key.startsWith(a + '/') || key.endsWith('/' + a);
}

const checkerMatches = (c: string | undefined, asked: string) => !!c && (c === asked || c.startsWith(asked + '.'));
const nameMatches = (n: string | undefined, asked: string) => !!n && (plain(n) === plain(asked) || plain(n).endsWith('::' + plain(asked)));

const reportsTool: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'reports',
      description:
        "The saved whole-TU runs: what the checkers reported in every function of a file, for each file the user analyzed (Analyze This File) and for the whole project (Analyze Project), from .vscode/csa-inspector-reports.json. Each report with its location, checker, path notes, the function it is in and the function its analysis started in (the bug may be in a callee inlined there); each file with when it was analyzed, its checkers, whether it changed since, and the functions a budget cut short. Reads a file: cheap. Filter by file or folder, checker or package, and function.",
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'A file or folder, relative to the workspace. Default: every saved file.' },
          checker: { type: 'string', description: 'A checker or package, e.g. "core.NullDereference" or "unix".' },
          function: { type: 'string', description: 'Reports in this function, or whose analysis started in it.' },
        },
      },
    },
  },
  async run(args, ctx) {
    const filter: ReportFilter = { file: str(args.file), checker: str(args.checker), function: str(args.function) };
    const where = [filter.file && `file ${filter.file}`, filter.checker && `checker ${filter.checker}`, filter.function && `function ${filter.function}`].filter(Boolean).join(', ');
    let store: ReportStore;
    try {
      store = ctx.savedReports();
    } catch (e) {
      return failed('Reports', where, `the saved reports could not be read: ${(e as Error).message}`);
    }
    const saved = relPath(ctx.root, reportsPath(ctx.root));
    const keys = Object.keys(store.files).sort();
    const sum = summarizeStore(store);
    const stale = keys.filter((k) => sourceChanged(ctx.root, k, store.files[k]));
    const totals = { files: sum.files, failed: sum.failed, reports: sum.reports, stale: stale.length };
    const empty = (summary: string, text: string): ToolOutcome => ({
      ok: true,
      text,
      title: 'Reports',
      subtitle: where || 'saved runs',
      summary,
      data: { kind: 'reports', filter, totals, byChecker: sum.byChecker, tus: [], quiet: 0, more: 0 },
    });
    if (!keys.length) {
      return empty(
        'No whole-TU run is saved yet.',
        `No whole-TU run is saved in this workspace yet (${saved}): the user has not run Analyze This File or Analyze Project. analyze_tu analyzes one file now; for every file of the project, ask the user to run "CSA Inspector: Analyze Project".`,
      );
    }
    const inFile = keys.filter((k) => !filter.file || fileMatches(ctx.root, k, filter.file));
    if (!inFile.length) {
      return empty(`No saved run of ${filter.file}.`, `No saved whole-TU run of ${filter.file} (${keys.length} files are saved in ${saved}). analyze_tu analyzes it now.`);
    }
    const keep = (rep: BugReport) =>
      (!filter.checker || checkerMatches(rep.checker, filter.checker)) && (!filter.function || nameMatches(rep.function, filter.function) || nameMatches(rep.entry, filter.function));
    const rows = inFile.map((k) => tuRow(ctx, k, store.files[k], keep));
    const matching = rows.reduce((n, t) => n + t.reports.length, 0);
    // A file of its own, or a few: each one, reports or not. Else the ones with reports, and the failures.
    const everyReport = !filter.checker && !filter.function;
    const narrow = !!filter.file && inFile.length <= 20 && everyReport;
    const shown = rows.filter((t) => t.reports.length > 0 || narrow || (everyReport && !!t.error));
    const quiet = rows.length - shown.length;
    // The files with the most reports first, then by name.
    shown.sort((a, b) => b.reports.length - a.reports.length || a.file.localeCompare(b.file));
    const full = matching <= REPORTS_WITH_PATHS;
    // One file, or a few: each in full. A list: a line each, and the checkers said once.
    const detail = !!filter.file && shown.length <= 3;
    const common = commonCheckers(rows);
    const others = common ? rows.filter((t) => !sameSet(t.checkers, common)).length : 0;
    const newest = Math.max(...rows.map((t) => t.analyzedAt));
    const lines = [
      `Saved whole-TU runs (${saved}): ${count(sum.files, 'file')}, ${count(sum.reports, 'report')}, ${sum.failed} failed; the last analyzed ${when(newest)}.` +
        (stale.length ? ` ${count(stale.length, 'file')} changed since ${stale.length === 1 ? 'its' : 'their'} run (the reports may be out of date): ${stale.slice(0, 10).join(', ')}${stale.length > 10 ? ' …' : ''}.` : ''),
    ];
    if (common && !detail) {
      lines.push(`Checkers: ${common.join(', ')}${others ? ` (${count(others, 'file')} ran with others, named below)` : ''}.`);
    }
    if (sum.byChecker.length) {
      lines.push(`By checker: ${sum.byChecker.map(([c, n]) => `${c} ${n}`).join(', ')}.`);
    }
    if (where) {
      lines.push(`Matching ${where}: ${count(matching, 'report')} in ${count(rows.filter((t) => t.reports.length).length, 'file')}.`);
    }
    let listed = 0;
    let more = 0;
    const tus: TuRow[] = [];
    for (const t of shown) {
      const room = Math.max(0, MAX_REPORTS_LISTED - listed);
      const part = t.reports.slice(0, room);
      more += t.reports.length - part.length;
      if (!part.length && t.reports.length) {
        continue;
      }
      tus.push({ ...t, reports: part });
      lines.push('', tuHead(t, detail, detail ? undefined : common));
      part.forEach((w, i) => {
        lines.push(reportLine(w, i + 1));
        const p = full ? pathLine(w) : undefined;
        if (p) {
          lines.push(p);
        }
      });
      listed += part.length;
    }
    if (quiet) {
      lines.push('', `${count(quiet, 'other file')} ${filter.checker || filter.function ? 'with no matching report' : 'without reports'}${quiet <= 15 ? `: ${rows.filter((t) => !shown.includes(t)).map((t) => t.file).join(', ')}` : ''}.`);
    }
    if (more) {
      lines.push('', `… ${count(more, 'more report')} not listed: narrow it with file, checker or function.`);
    } else if (!full && matching) {
      lines.push('', 'Path notes are left out of a list this long: ask for one file, checker or function to get them.');
    }
    if (matching) {
      lines.push('To see how a report comes about, run run_checkers (or taint_graph) on the function its analysis started in: after "analyzed from", else the function it is in.');
    }
    const top = shown.find((t) => t.reports.length)?.reports[0];
    return {
      ok: true,
      text: clip(lines.join('\n')),
      title: 'Reports',
      subtitle: where || `${count(sum.files, 'file')} saved`,
      summary:
        `${count(matching, 'report')}${where ? ' matching' : ''} in ${count(rows.filter((t) => t.reports.length).length, 'file')}` +
        (top ? `; the first at ${top.loc}: ${top.message}.` : '.') +
        (stale.length ? ` ${count(stale.length, 'file')} changed since ${stale.length === 1 ? 'its' : 'their'} run.` : ''),
      data: { kind: 'reports', filter, totals, byChecker: sum.byChecker, tus, quiet, more },
    };
  },
};

/** How many reports added or removed the comparisons tool lists per value. */
const COMPARE_REPORTS_LISTED = 25;

const comparisonsTool: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'comparisons',
      description:
        "The comparisons of analysis strategies the user ran (Options tab, Compare values, on a whole TU or on the project), from .vscode/csa-inspector-compare.json, newest first: for each value of one option (or checker preset), whole-TU runs lined up against the files' saved options: reports added and removed (with location, checker, function), functions a budget cut short, CFG blocks reached, failures, clang time, and the TUs that differ most. Reads a file: cheap; runs nothing. Use it when the user asks what an option, CTU, inlining mode, node budget or checker preset changes, or which strategy to keep.",
      parameters: {
        type: 'object',
        properties: {
          option: { type: 'string', description: 'The newest comparison of this option ("max-nodes", "ipa", "-analyzer-max-loop", "checker preset"). Default: the newest comparison.' },
        },
      },
    },
  },
  async run(args, ctx) {
    const asked = str(args.option);
    const all = loadComparisons(ctx.root).comparisons;
    const saved = relPath(ctx.root, comparePath(ctx.root));
    const name = (o: string) => (o === CHECKER_PRESET_OPTION ? 'checker preset' : o);
    const c = asked ? all.find((x) => x.option === asked || name(x.option) === asked) : all[0];
    if (!c) {
      return failed(
        'Comparisons',
        asked ?? 'newest',
        all.length
          ? `no comparison of ${asked} is saved; there are comparisons of ${[...new Set(all.map((x) => name(x.option)))].join(', ')}.`
          : `no comparison is saved yet (${saved}). Ask the user to run one: Options tab, Compare values, Whole TU or Project.`,
      );
    }
    const where = c.scope === 'tu' ? `the whole TU of ${c.file}` : `${count(c.files.length, 'TU')} of the project${c.planned > c.files.length ? ` (of ${c.planned} planned)` : ''}`;
    const lines = [
      `Comparison of ${name(c.option)} on ${where}, finished ${when(c.finishedAt)}: ${count(c.runs, 'clang run')}, ${c.baselineSaved} baseline(s) from the saved reports${c.stopped ? '; stopped early, only TUs done with every value are counted' : ''}.`,
      'The baseline is each TU with its own saved options; each other value overrides that option for every TU. Whole-TU runs: every function, no exploded graph.',
      ...c.rows.map((r) => describeRow(r)),
    ];
    for (const r of c.rows.slice(1)) {
      if (r.added.length || r.removed.length) {
        lines.push('', `${r.value}: reports the baseline lacks (${r.addedCount}) and baseline reports gone (${r.removedCount}):`);
        for (const x of r.added.slice(0, COMPARE_REPORTS_LISTED)) {
          lines.push(`+ ${x.file}:${x.line}:${x.column} [${x.checker ?? '?'}] ${x.label.replace(/ \([^)]*\)$/, '')}${x.function ? ` (analyzed from ${x.function})` : ''}`);
        }
        for (const x of r.removed.slice(0, COMPARE_REPORTS_LISTED)) {
          lines.push(`- ${x.file}:${x.line}:${x.column} [${x.checker ?? '?'}] ${x.label.replace(/ \([^)]*\)$/, '')}${x.function ? ` (analyzed from ${x.function})` : ''}`);
        }
        const more = r.addedCount + r.removedCount - Math.min(r.added.length, COMPARE_REPORTS_LISTED) - Math.min(r.removed.length, COMPARE_REPORTS_LISTED);
        if (more > 0) {
          lines.push(`… ${count(more, 'more')} not listed.`);
        }
      }
      if (r.newlyCut.length || r.noLongerCut.length) {
        lines.push(`${r.value}: newly cut short by a budget: ${r.newlyCut.slice(0, 15).join(', ') || 'none'}; no longer cut short: ${r.noLongerCut.slice(0, 15).join(', ') || 'none'}.`);
      }
      if (r.cutChanged?.length) {
        lines.push(`${r.value}: cut short by another limit than in the baseline: ${r.cutChanged.slice(0, 15).join(', ')}.`);
      }
    }
    if (c.scope === 'project') {
      lines.push('', c.diffs.length ? `TUs that differ (${c.diffs.length} of ${c.files.length}), most first:` : 'No TU differs between the values.');
      for (const d of c.diffs.slice(0, 15)) {
        lines.push(`${d.tu}: baseline ${d.baseline.reports}${d.baseline.error ? ' (failed)' : ''}; ` + d.values.map((v) => `${v.value} ${v.error ? 'failed' : `${v.reports} (+${v.added} −${v.removed})`}`).join('; '));
      }
    }
    const others = all.filter((x) => x !== c).map((x) => ({ option: name(x.option), scope: x.scope, values: x.rows.map((r) => r.value), finishedAt: x.finishedAt }));
    if (others.length) {
      lines.push('', `Other saved comparisons: ${others.map((o) => `${o.option} on ${o.scope === 'tu' ? 'a TU' : 'the project'} (${when(o.finishedAt)})`).join(', ')}.`);
    }
    const best = c.rows.slice(1).sort((a, b) => b.addedCount - b.removedCount - (a.addedCount - a.removedCount))[0];
    return {
      ok: true,
      text: clip(lines.join('\n')),
      title: 'Comparison',
      subtitle: `${name(c.option)} · ${c.scope === 'tu' ? c.file : count(c.files.length, 'TU')}`,
      summary:
        `${name(c.option)} on ${where}: baseline ${c.rows[0].value} ${count(c.rows[0].reports, 'report')}` +
        (best ? `; ${best.value} gives ${best.reports} (+${best.addedCount} −${best.removedCount})${coverageText(best)}.` : '.'),
      data: { kind: 'comparison', comparison: c, others },
    };
  },
};

const analyzeTuTool: AgentTool = {
  spec: {
    type: 'function',
    function: {
      name: 'analyze_tu',
      description:
        "Run the Clang Static Analyzer on a whole file (translation unit): every function, with the file's checkers or the ones given, no exploded graph. Gives each report with its path notes, the function it is in and the function its analysis started in, and the functions a budget cut short. With the file's own checkers the run is saved, for the reports tool and the user's CSA Reports view. Takes seconds to a minute on a large file: use reports first.",
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'The source file, relative to the workspace.' },
          checkers: { type: 'array', items: { type: 'string' }, description: "Checkers to turn on, e.g. [\"core\", \"security\", \"optin.taint\"]. Default: the file's own (the run is then saved). clang's default checkers (core, unix, deadcode…) run too, whatever is asked." },
        },
        required: ['file'],
      },
    },
  },
  async run(args, ctx, signal) {
    const fileArg = str(args.file);
    if (!fileArg) {
      return failed('Whole TU', '', 'analyze_tu needs "file"');
    }
    const file = path.resolve(ctx.root, fileArg);
    const rel = relPath(ctx.root, file);
    if (!fs.existsSync(file)) {
      return failed('Whole TU', rel, `there is no file ${rel}`);
    }
    const asked = checkerList(args.checkers);
    const unknown = await unknownCheckers(ctx, asked);
    if (unknown.length) {
      return failed('Whole TU', rel, `this clang has no checker or package ${unknown.join(', ')}`);
    }
    const run = await ctx.analyzeTu(file, { checkers: asked }, signal);
    if (!run) {
      return failed('Whole TU', rel, 'the run was stopped');
    }
    const key = fileKey(ctx.root, file);
    const t = tuRow(ctx, key.startsWith('..') ? rel : key, run.result);
    const data: StepData = { kind: 'tu', tu: t, saved: run.saved, ...(run.own ? { own: run.own } : {}) };
    const subtitle = `${path.basename(file)} · ${checkerLabel(t.checkers)}`;
    if (t.error) {
      return {
        ok: false,
        text: `Error: clang could not analyze ${rel}: ${t.error}`,
        title: 'Whole TU',
        subtitle,
        summary: `clang could not analyze it: ${t.error}`,
        data,
      };
    }
    const lines = [
      tuHead(t, true),
      run.saved
        ? `Saved with the other whole-TU runs (${relPath(ctx.root, reportsPath(ctx.root))}): the reports tool and the user's CSA Reports view have it.`
        : `Not saved: it ran with other checkers than the file's own (${(run.own ?? []).join(', ')}).`,
    ];
    t.reports.forEach((w, i) => {
      lines.push(reportLine(w, i + 1));
      const p = t.reports.length <= 30 ? pathLine(w) : undefined;
      if (p) {
        lines.push(p);
      }
    });
    if (t.reports.length) {
      lines.push('To see how a report comes about, run run_checkers (or taint_graph) on the function its analysis started in: after "analyzed from", else the function it is in.');
    }
    const first = t.reports[0];
    return {
      ok: true,
      text: clip(lines.join('\n')),
      title: 'Whole TU',
      subtitle,
      summary:
        (t.total === 0 ? '0 reports' : t.total === 1 ? `1 report at ${first.loc}: ${first.message}` : `${t.total} reports; the first at ${first.loc}: ${first.message}`) +
        (t.functions !== undefined ? ` · ${count(t.functions, 'function')}` : '') +
        (t.budgetHit?.length ? `, ${t.budgetHit.length} cut short by a budget` : '') +
        `. ${run.saved ? 'Saved.' : 'Not saved (other checkers).'}`,
      data,
    };
  },
};

export const AGENT_TOOLS: AgentTool[] = [callGraph, findDefinition, runCheckers, crossCfg, taintGraph, addTaintRule, projectIndexTool, reportsTool, analyzeTuTool, comparisonsTool];

export function toolByName(name: string): AgentTool | undefined {
  return AGENT_TOOLS.find((t) => t.spec.function.name === name);
}
