// The agent's tools: what it can ask of the extension. Each one reads the
// project call graph index or runs clang through analyze(), and gives back a
// text for the model and a step for the panel. No vscode import.
import * as path from 'path';
import type { Analysis } from '../analysis';
import type { CfgBlock, CfgFunction } from '../parsers';
import type { CallTarget, IndexedFunction, ProjectIndex } from '../projectIndex';
import type { ToolSpec } from './provider';

/** What the tools need from the extension, or from the command line. */
export interface AgentToolContext {
  /** The workspace folder: paths in the tools' answers are relative to it. */
  root: string;
  /** The project call graph index, brought up to date on first use; a note says how it was made. */
  index(signal?: AbortSignal): Promise<{ index?: ProjectIndex; note: string }>;
  /** analyze() of a function: its file's options, with these checkers and CTU on or off when given. */
  analyze(file: string, fn: string, opts: { checkers?: string[]; ctu?: boolean }, signal?: AbortSignal): Promise<Analysis | undefined>;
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
  | { kind: 'run'; file: string; fn: string; checkers: string[]; ctu: boolean; warnings: WarningRow[]; nodes?: number; blocks?: { total: number; unreachable: number }; budgetHit?: boolean; notInlined: NotInlinedRow[]; inlinedFrom: { callee: string; file: string; nodes: number }[]; taint: { kind: string; stmt: string; loc?: string; values: string[] }[] }
  | { kind: 'project'; summary: ReturnType<ProjectIndex['summary']>; crossFile: { from: string; caller: string; callee: string; to: string }[]; ambiguous: { from: string; caller: string; callee: string; why: string }[] }
  | { kind: 'cross_cfg'; caller: { name: string; file: string; cfg: CfgFunction }; callee: { name: string; file: string; cfg: CfgFunction }; callBlocks: number[] };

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

function runData(ctx: AgentToolContext, a: Analysis, fn: string, checkers: string[], ctu: boolean): Extract<StepData, { kind: 'run' }> {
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
    values: s.values.map((v) => (v.name ? (v.where ? `${v.name} (${v.where})` : v.name) : v.where ?? v.symbol)).filter((v) => !!v),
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
  };
}

function runText(d: Extract<StepData, { kind: 'run' }>, a: Analysis): string {
  const out = [`${d.fn} in ${d.file}; checkers: ${d.checkers.join(', ')}; CTU ${d.ctu ? 'on' : 'off'}.`];
  const failedRun = a.egraphRun && a.egraphRun.code !== 0 && !a.reports.length ? a.egraphRun : undefined;
  if (failedRun) {
    const errs = failedRun.stderr.split('\n').filter((l) => /error:/.test(l)).slice(0, 6);
    out.push(`clang failed (exit ${failedRun.code})${errs.length ? ':\n' + errs.join('\n') : ''}`);
  }
  if (a.egraphUnavailable) {
    out.push(`No exploded graph: ${a.egraphUnavailable}`);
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
  if (d.taint.length) {
    out.push('Taint, step by step:');
    out.push(...d.taint.map((t) => `- ${t.kind} ${t.stmt}${t.loc ? ` at ${t.loc}` : ''}${t.values.length ? ` → ${t.values.join(', ')}` : ''}`));
  }
  return out.join('\n');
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
          checkers: { type: 'array', items: { type: 'string' }, description: "Checkers to turn on, e.g. [\"core\", \"alpha.security.taint.TaintPropagation\"]. Default: the file's own." },
          ctu: { type: 'boolean', description: "Turn CTU on (true) or off (false). Default: as the file's options have it." },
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
    const asked = Array.isArray(args.checkers) ? args.checkers.filter((c): c is string => typeof c === 'string' && !!c.trim()).map((c) => c.trim()) : undefined;
    if (asked?.length) {
      const known = new Set(await ctx.checkerNames());
      const packages = [...known].map((k) => k.split('.').slice(0, -1).join('.'));
      const unknown = known.size ? asked.filter((c) => !known.has(c) && !packages.some((p) => p === c || p.startsWith(c + '.'))) : [];
      if (unknown.length) {
        return failed('Checker run', fnArg, `this clang has no checker or package ${unknown.join(', ')}`);
      }
    }
    const ctuArg = typeof args.ctu === 'boolean' ? args.ctu : undefined;
    const c = ctx.ctu();
    if (ctuArg && !c.ready) {
      return failed('Checker run', fnArg, `CTU needs the CTU index, and ${relPath(ctx.root, c.dir)} has none. Ask the user to run "CSA Inspector: Build CTU Index"`);
    }
    const checkers = asked?.length ? asked : ctx.fileCheckers(where.file);
    const a = await ctx.analyze(where.file, where.fn, { checkers: asked?.length ? asked : undefined, ctu: ctuArg }, signal);
    if (!a) {
      return failed('Checker run', fnArg, 'the run was stopped');
    }
    const ctu = ctuArg ?? (a.egraphOptions.analyzerConfig['experimental-enable-naive-ctu-analysis'] === 'true');
    const d = runData(ctx, a, where.fn, checkers, ctu);
    // Where the bodies of the calls it did not inline are: another file, or nowhere (a library).
    const { index } = d.notInlined.length ? await ctx.index(signal) : { index: undefined };
    for (const g of index ? d.notInlined : []) {
      const t = g.callee ? index!.resolveCall(where.file, g.callee) : undefined;
      if (t?.kind === 'external') {
        g.library = true;
      } else if (t?.kind === 'defined') {
        g.bodyIn = relPath(ctx.root, t.def.file);
      }
    }
    const w = d.warnings;
    const gaps = d.notInlined.filter((g) => !g.info && !g.library);
    const summary =
      (w.length === 0 ? '0 warnings.' : w.length === 1 ? `1 warning at ${w[0].loc}: ${w[0].message}.` : `${w.length} warnings; the first at ${w[0].loc}: ${w[0].message}.`) +
      (d.inlinedFrom.length ? ` Inlined from other files: ${d.inlinedFrom.map((f) => `${f.callee} (${f.file})`).join(', ')}.` : '') +
      (gaps.length ? ` Not inlined: ${gaps.map((g) => g.call + (g.bodyIn ? ` (body in ${g.bodyIn})` : '')).join(', ')}.` : '') +
      (d.budgetHit ? ' A budget ran out: some paths were not explored.' : '');
    return {
      ok: true,
      text: clip(runText(d, a)),
      title: 'Checker run',
      subtitle: `${plain(where.fn)} · ${checkers.filter((x) => x !== 'core').map((x) => x.split('.').pop()).join(', ') || 'core'} · CTU ${ctu ? 'on' : 'off'}`,
      summary,
      data: d,
    };
  },
};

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

/** Every tool, in the order the model sees them. */
export const AGENT_TOOLS: AgentTool[] = [callGraph, findDefinition, runCheckers, crossCfg, projectIndexTool];

export function toolByName(name: string): AgentTool | undefined {
  return AGENT_TOOLS.find((t) => t.spec.function.name === name);
}
