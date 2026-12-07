// Where the analysis stopped short: why a path ends at a sink, which blocks of
// the inspected function no path entered, and reports the analyzer found but
// never emitted as warnings.
//
// What clang (18, 19) does, from ExprEngine.cpp and BugReporterVisitors.cpp:
//   - `throw` is a sink: exceptions are not modeled, no path enters a handler;
//   - a statement ExprEngine has no transfer function for (typeid, noexcept(e),
//     co_await, SEH, OpenMP…) is a sink;
//   - a block entered more than -analyzer-max-loop times on a path is a sink
//     tagged "ExprEngine : Block count exceeded", and inside an inlined call the
//     call is evaluated again without inlining;
//   - a report whose error node is in std:: is dropped (suppress-c++-stdlib);
//   - NoStoreFuncVisitor, which every report that tracks a variable's value
//     registers (null dereference, division by zero, undefined value…), drops
//     the report when the path ran through an inlined function of a system
//     header that has a branch and did not write that variable.
import * as path from 'path';
import type { OptionFix } from './callGaps';
import { EGraphCalls, EGraphFrame, SourceLoc, frameName } from './egraphCalls';
import type { BugReport, CfgBlock, EGraph, EGraphNode, ProgramPoint } from './parsers';

export type PathEndKind = 'report' | 'loop' | 'throw' | 'unsupported' | 'noreturn' | 'null' | 'checker' | 'sink';

export interface PathEnd {
  kind: PathEndKind;
  /** A few words: "throw", "block visit limit", "typeid". */
  label: string;
  text: string;
  /** Expected: a report, a call that does not return. The others are paths the analyzer gave up on. */
  info?: boolean;
  /** Analyzer options to try; each list is one choice. */
  fixes?: OptionFix[][];
  /** The block of the inspected function the path was in. */
  block?: number;
}

export const LOOP_TAG = 'ExprEngine : Block count exceeded';
/** The cc1 flag of the block visit limit; the options keep it under this name (FLAG_OPTIONS). */
const MAX_LOOP = '-analyzer-max-loop';

/** Statements ExprEngine::Visit answers with a sink ("C++, OpenMP and ARC stuff we don't support yet"). */
const UNSUPPORTED: Record<string, string> = {
  CXXTypeidExpr: 'typeid',
  CXXNoexceptExpr: 'noexcept(…)',
  CXXUuidofExpr: '__uuidof',
  CXXFoldExpr: 'fold expressions',
  CXXTryStmt: 'try',
  CoroutineBodyStmt: 'coroutines',
  CoawaitExpr: 'co_await',
  DependentCoawaitExpr: 'co_await',
  CoreturnStmt: 'co_return',
  CoyieldExpr: 'co_yield',
  SEHTryStmt: '__try',
  SEHExceptStmt: '__except',
  SEHLeaveStmt: '__leave',
  SEHFinallyStmt: '__finally',
  ArrayTypeTraitExpr: 'array type traits',
  ExpressionTraitExpr: 'expression traits',
  MSPropertyRefExpr: '__declspec(property)',
  MSPropertySubscriptExpr: '__declspec(property)',
  PackExpansionExpr: 'pack expansions',
  CapturedStmt: 'captured statements',
};

function unsupported(kind: string | undefined): string | undefined {
  if (!kind) {
    return undefined;
  }
  return UNSUPPORTED[kind] ?? (/^OMP/.test(kind) ? 'OpenMP' : undefined);
}

/** "core.NullDereference" from a checker's tag ("core.CallAndMessage : …" has a message after the name). */
export function tagChecker(tag: string | null | undefined): string | undefined {
  return tag ? tag.split(' : ')[0] : undefined;
}

/** The point a sink node ends in. */
function lastPoint(n: EGraphNode): ProgramPoint | undefined {
  return [...n.points].reverse().find((p) => p.is_sink) ?? n.points[n.points.length - 1];
}

const unset = (config: Record<string, string>, fixes: OptionFix[]) => fixes.filter((f) => config[f.option] !== f.value);

export interface EndContext {
  /** The node is inside an inlined call. */
  inlined?: boolean;
  /** -analyzer-config of the run. */
  config?: Record<string, string>;
}

/** Why the path ends at this sink node. */
export function explainSink(n: EGraphNode, ctx: EndContext = {}): PathEnd {
  const p = lastPoint(n);
  const tag = p?.tag ?? undefined;
  const checker = tagChecker(tag);
  const config = ctx.config ?? {};
  // ExprEngine::processCFGBlockEntrance: in a callee, the call is replayed without inlining.
  const replay = ctx.inlined ? ' Inside an inlined call: the call is evaluated again without inlining.' : '';
  if (n.hasReport) {
    return { kind: 'report', label: 'a report', info: true, text: `Report${checker ? ` by ${checker}` : ''}: the path ends at the error.` };
  }
  if (tag === LOOP_TAG) {
    const set = Number(config[MAX_LOOP]);
    const limit = Number.isInteger(set) && set > 0 ? set : 4;
    const fixes = [
      ...unset(config, [
        { option: 'unroll-loops', value: 'true' },
        { option: 'widen-loops', value: 'true' },
      ]),
      { option: MAX_LOOP, value: String(limit * 2) },
    ].map((f) => [f]);
    return {
      kind: 'loop',
      label: 'the block visit limit',
      text: `Block visit limit: B${String(p?.block_id ?? '?')} was entered more often than ${MAX_LOOP} allows on this path (${limit}${limit === set ? '' : ' by default'}), so the path is dropped.${replay}`,
      fixes,
    };
  }
  const kind = p?.stmt_kind;
  if (kind === 'CXXThrowExpr' || kind === 'ObjCAtThrowStmt') {
    return { kind: 'throw', label: 'throw', text: 'Exceptions are not modeled: the path ends at throw, and no path enters a catch block.' };
  }
  const what = unsupported(kind);
  if (what && !tag) {
    return { kind: 'unsupported', label: `${what}, not modeled`, text: `The analyzer does not model ${what} (${kind}): the path ends here.` };
  }
  if (checker === 'core.builtin.NoReturnFunctions') {
    return { kind: 'noreturn', label: 'a call that does not return', info: true, text: 'The call does not return.' };
  }
  if (checker === 'core.NullDereference') {
    return {
      kind: 'null',
      label: 'a dropped null path',
      info: true,
      text: 'The path where this pointer is null, dropped without a report: a dereference is only reported when the pointer must be null.',
    };
  }
  if (checker && checker !== 'ExprEngine') {
    return { kind: 'checker', label: checker, info: true, text: `${checker} ended this path without a report.` };
  }
  return { kind: 'sink', label: 'a sink', text: `The analyzer ended this path here${tag ? ` (${tag})` : ''}.` };
}

/** Every sink node of the graph, by node id. */
export function pathEnds(g: EGraph, calls: EGraphCalls, config: Record<string, string> = {}): Record<string, PathEnd> {
  const out: Record<string, PathEnd> = {};
  for (const n of g.nodes) {
    if (!n.isSink) {
      continue;
    }
    const end = explainSink(n, { inlined: (calls.nodeFrame[n.id] ?? 0) > 0, config });
    const block = calls.nodeBlock[n.id];
    out[n.id] = block === undefined ? end : { ...end, block };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Blocks no path entered
// ---------------------------------------------------------------------------

export type BlockGapKind = 'no-cfg-path' | 'paths-end' | 'budget' | 'not-taken';

export interface BlockGap {
  kind: BlockGapKind;
  text: string;
  /** Reached blocks where the paths toward it stopped. */
  from?: number[];
  /** The sink nodes there. */
  nodes?: string[];
}

export interface Coverage {
  /** Blocks of the inspected function some path entered, plus its entry and exit (as debug.Stats counts). */
  reached: number[];
  /** Why each of the others was not. */
  gaps: Record<number, BlockGap>;
}

const names = (ids: number[]) => ids.map((i) => `B${i}`).join(', ');

/**
 * Which blocks of the inspected function the path-sensitive analysis entered, and
 * for each of the others what kept it out: no path in the CFG, paths that ended
 * before it, a branch never taken, or the node budget.
 */
export function blockCoverage(
  blocks: CfgBlock[],
  calls: Pick<EGraphCalls, 'reached' | 'blockEdges' | 'nodeBlock'>,
  ends: Record<string, PathEnd>,
  opts: { budget?: boolean } = {},
): Coverage {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const reached = new Set(calls.reached.filter((id) => byId.has(id)));
  // Like debug.Stats: the entry and the exit have no BlockEntrance, and count as reached.
  for (const b of blocks) {
    if (b.isEntry || b.isExit) {
      reached.add(b.id);
    }
  }
  const live = (b: CfgBlock) => b.succs.filter((s): s is number => s !== null && !(b.pruned ?? []).includes(s));
  // What clang's CFG itself connects to the entry.
  const inCfg = new Set<number>();
  const todo = blocks.filter((b) => b.isEntry).map((b) => b.id);
  while (todo.length) {
    const id = todo.pop()!;
    if (inCfg.has(id)) {
      continue;
    }
    inCfg.add(id);
    todo.push(...live(byId.get(id)!));
  }
  const taken = new Set(calls.blockEdges.map(([a, b]) => `${a}>${b}`));
  const leaves = new Set(calls.blockEdges.map(([a]) => a));
  const sinksIn = new Map<number, string[]>();
  for (const [node, end] of Object.entries(ends)) {
    if (end.block !== undefined) {
      sinksIn.set(end.block, [...(sinksIn.get(end.block) ?? []), node]);
    }
  }

  const gaps: Record<number, BlockGap> = {};
  for (const b of blocks) {
    if (reached.has(b.id)) {
      continue;
    }
    // Back from the block through blocks that were not entered either.
    const behind = new Set<number>([b.id]);
    const frontier = new Map<number, number>(); // reached block → the successor toward b it did not go to
    const stack = [b.id];
    while (stack.length) {
      const id = stack.pop()!;
      for (const p of byId.get(id)?.preds ?? []) {
        const pb = byId.get(p);
        if (!pb || !live(pb).includes(id)) {
          continue;
        }
        if (reached.has(p)) {
          if (!frontier.has(p)) {
            frontier.set(p, id);
          }
        } else if (!behind.has(p)) {
          behind.add(p);
          stack.push(p);
        }
      }
    }
    if (!inCfg.has(b.id)) {
      const all = [...behind].map((id) => byId.get(id)!);
      const handler = all.some((x) => /^try\b/.test(x.terminator ?? '') || /^\d+: catch\b/.test(x.stmts[0] ?? ''));
      const pruned = blocks.some((x) => (x.pruned ?? []).some((s) => behind.has(s)));
      gaps[b.id] = {
        kind: 'no-cfg-path',
        text:
          "No path from the entry in clang's CFG" +
          (handler ? ': it has no edge from a call that may throw to the handler.' : pruned ? ': the branch into it is constant, and clang pruned the edge.' : '.'),
      };
      continue;
    }
    const from = [...frontier.keys()].sort((x, y) => y - x);
    // A frontier block explains it with the paths that ended there, or with the branch it never took.
    const endsAt: number[] = [];
    const nodes: string[] = [];
    const untaken: string[] = [];
    let gaveUp = false;
    for (const p of from) {
      const sinks = sinksIn.get(p) ?? [];
      const gave = sinks.filter((n) => !ends[n].info);
      if (gave.length) {
        gaveUp = true;
        endsAt.push(p);
        nodes.push(...gave);
      } else if (sinks.length && !leaves.has(p)) {
        endsAt.push(p);
        nodes.push(...sinks);
      } else {
        untaken.push(`B${p} → B${frontier.get(p)!}`);
      }
    }
    const parts: string[] = [];
    if (endsAt.length) {
      parts.push(`The paths toward it end in ${names(endsAt)}: ${[...new Set(nodes.map((n) => ends[n].label))].join(', ')}.`);
    }
    if (untaken.length) {
      parts.push(
        opts.budget
          ? 'Not reached before the node budget ran out (max-nodes).'
          : `${untaken.length > 1 ? 'Branches' : 'Branch'} ${untaken.join(', ')} never taken: the condition did not hold on any explored path.`,
      );
    }
    gaps[b.id] = {
      kind: gaveUp || !untaken.length ? 'paths-end' : opts.budget ? 'budget' : 'not-taken',
      text: parts.join(' '),
      from,
      nodes: nodes.length ? nodes : undefined,
    };
  }
  return { reached: [...reached].sort((x, y) => x - y), gaps };
}

// ---------------------------------------------------------------------------
// Reports found but not emitted
// ---------------------------------------------------------------------------

/** 'z3': the crosscheck was on, so Z3 may have refuted it; which of the two is not known from one run. */
export type DroppedKind = 'std' | 'std-known' | 'system-call' | 'z3' | 'unknown';

export interface DroppedReport {
  /** The node with the report. */
  node: string;
  /** From the node's tag: the checker, or its modeling part ("unix.DynamicMemoryModeling"). */
  checker?: string;
  loc?: SourceLoc;
  kind: DroppedKind;
  text: string;
  fixes?: OptionFix[][];
}

export interface ReportContext {
  /** The warnings clang printed for this run. */
  reports: BugReport[];
  config?: Record<string, string>;
  /** Whether clang takes a file for a system header: outside the project, or under -isystem. */
  system?: (file: string) => boolean;
  /** One spelling per file: diagnostics and program points can name it differently. */
  resolve?: (file: string) => string;
}

/** Points whose location is not where clang puts the report (a leak is reported where the path ends). */
function endOfPath(p: ProgramPoint): boolean {
  return p.kind !== 'Statement' || /PurgeDeadSymbols/.test(String(p.stmt_point_kind ?? ''));
}

const inStd = (f: EGraphFrame | undefined) => !!f && /^std::/.test(frameName(f));
/** "std::allocator<std::pair<int, int>>::allocate" → "std::allocator<…>::allocate". */
function short(name: string): string {
  let out = '';
  let depth = 0;
  for (let i = 0; i < name.length; i++) {
    const c = name[i];
    // "operator<", "operator<<", "operator->" are not template brackets.
    const op = /operator\s*[<>=-]*$/.test(name.slice(0, i));
    if (c === '<' && !op) {
      if (depth++ === 0) {
        out += '<…>';
      }
    } else if (c === '>' && !op && depth > 0) {
      depth--;
    } else if (depth === 0) {
      out += c;
    }
  }
  return out;
}
/** "std::list<int>::pop_front" → "list". */
function className(f: EGraphFrame): string | undefined {
  const m = /(?:^|::)([A-Za-z_]\w*)(?:<[^:]*>)?::[^:]+$/.exec(frameName(f).replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, ''));
  return m?.[1];
}

/**
 * Nodes that carry a report for which clang printed no warning: the report was
 * created, then dropped while the bug path was built.
 */
export function droppedReports(g: EGraph, calls: EGraphCalls, ctx: ReportContext): DroppedReport[] {
  const resolve = ctx.resolve ?? ((f: string) => f);
  const config = ctx.config ?? {};
  const at = (file: string, line: number) => `${resolve(file)}:${line}`;
  const emitted = new Map<string, BugReport[]>();
  for (const r of ctx.reports) {
    emitted.set(at(r.file, r.line), [...(emitted.get(at(r.file, r.line)) ?? []), r]);
  }
  const claimed = new Set<BugReport>();
  const loose: { n: EGraphNode; p: ProgramPoint; loc?: SourceLoc }[] = [];
  for (const n of g.nodes) {
    if (!n.hasReport) {
      continue;
    }
    const i = n.points.map((p) => !!p.has_report).lastIndexOf(true);
    const p = n.points[i < 0 ? n.points.length - 1 : i];
    if (!p) {
      continue;
    }
    const loc = p.location ?? [...n.points.slice(0, i < 0 ? undefined : i)].reverse().find((x) => x.location)?.location ?? undefined;
    const same = loc ? emitted.get(at(loc.file, loc.line)) : undefined;
    if (same) {
      same.forEach((r) => claimed.add(r));
    } else {
      loose.push({ n, p, loc });
    }
  }
  const free = ctx.reports.filter((r) => !claimed.has(r));
  const firstPred = new Map<string, string>();
  for (const [a, b] of g.edges) {
    if (!firstPred.has(b)) {
      firstPred.set(b, a);
    }
  }
  const out: DroppedReport[] = [];
  for (const { n, p, loc } of loose) {
    const checker = tagChecker(p.tag);
    // A warning on another line can still be this report: a leak is reported at the end of
    // the path, an operator on its own line. Then say nothing.
    if (free.some((r) => endOfPath(p) || (checker !== undefined && r.checker === checker))) {
      continue;
    }
    const frames = calls.frames;
    const own = new Set<number>();
    for (let f: EGraphFrame | undefined = frames[calls.nodeFrame[n.id] ?? 0]; f; f = f.parent === undefined ? undefined : frames[f.parent]) {
      own.add(f.id);
    }
    const here = frames[calls.nodeFrame[n.id] ?? 0];
    const base = { node: n.id, checker, loc };
    if (inStd(here)) {
      if (config['suppress-c++-stdlib'] !== 'false') {
        out.push({
          ...base,
          kind: 'std',
          text: `The error is inside ${short(frameName(here))}: clang drops reports located in std:: (suppress-c++-stdlib).`,
          fixes: [[{ option: 'suppress-c++-stdlib', value: 'false' }]],
        });
        continue;
      }
      const stack = [...own].map((id) => frames[id]);
      const known = ['list', '__independent_bits_engine'].includes(className(here) ?? '') || stack.some((f) => ['basic_string', 'shared_ptr'].includes(className(f) ?? ''));
      if (known) {
        out.push({ ...base, kind: 'std-known', text: `The error is inside ${short(frameName(here))}: clang always drops reports in std::list, std::basic_string and std::shared_ptr methods.` });
        continue;
      }
    }
    // The calls the path went through and came back from.
    const done = new Set<number>();
    const seen = new Set<string>();
    for (let id: string | undefined = n.id; id && !seen.has(id); id = firstPred.get(id)) {
      seen.add(id);
      for (let f: EGraphFrame | undefined = frames[calls.nodeFrame[id] ?? 0]; f && !own.has(f.id) && !done.has(f.id); f = f.parent === undefined ? undefined : frames[f.parent]) {
        done.add(f.id);
      }
    }
    const sys = [...done]
      .sort((a, b) => a - b)
      .map((id) => frames[id])
      .filter((f) => f.branches && f.body && ctx.system?.(f.body.file));
    if (sys.length && (!checker || /^core\./.test(checker))) {
      const shown = [...new Set(sys.map((f) => short(frameName(f))))];
      // The report sits in a call std:: itself makes (a callback of std::function, of an
      // algorithm): without the inlining of std:: that call is gone, and the report with it.
      const via = [...own].map((id) => frames[id]).filter(inStd).pop();
      const fix = sys.every(inStd) && !via && config['c++-stdlib-inlining'] !== 'false';
      out.push({
        ...base,
        kind: 'system-call',
        text:
          `Probably dropped by clang's NoStoreFuncVisitor: the path runs through ${shown.length === 1 ? 'a system-header function' : `${shown.length} system-header functions`} with branches ` +
          `(${shown.slice(0, 2).join(', ')}${shown.length > 2 ? ', …' : ''}) that did not write the tracked value.` +
          (via && sys.every(inStd) ? ` No option keeps it: the report is in code called from ${short(frameName(via))}, and c++-stdlib-inlining=false would stop inlining that.` : ''),
        fixes: fix ? [[{ option: 'c++-stdlib-inlining', value: 'false' }]] : undefined,
      });
      continue;
    }
    // The two visitors that drop reports behind an option: a null returned by an inlined
    // function (ReturnVisitor), a null an inlined function checked for (SuppressInlineDefensiveChecksVisitor).
    const visitors = unset(config, [
      { option: 'suppress-null-return-paths', value: 'false' },
      { option: 'suppress-inlined-defensive-checks', value: 'false' },
    ]).map((f) => [f]);
    // With the crosscheck on, Z3 is one more: it runs after the visitors, on the reports they kept.
    const z3 = config['crosscheck-with-z3'] === 'true';
    const fixes = [...(z3 ? [[{ option: 'crosscheck-with-z3', value: 'false' }]] : []), ...visitors];
    out.push({
      ...base,
      kind: z3 ? 'z3' : 'unknown',
      text:
        (z3
          ? "No warning for this report: clang's Z3 crosscheck or one of its report visitors dropped it. \"Z3 crosscheck\" on this node says which"
          : "No warning for this report: one of clang's report visitors dropped it") +
        (visitors.length ? `. Two of ${z3 ? 'the visitors' : 'them'} can be turned off: a null an inlined function returned, a null an inlined function checked for.` : '.'),
      fixes: fixes.length ? fixes : undefined,
    });
  }
  return out;
}

/**
 * The checkers each report node belongs to, the one clang names in its warning
 * first. The tag of the node names who made it, and for a checker with a
 * modeling part that is not the name the user enabled: unix.Malloc reports on
 * nodes tagged "unix.DynamicMemoryModeling" and "MallocChecker : DeadSymbolsLeak".
 * So the warnings are matched by line as in droppedReports(), and the tag's
 * name comes second. A node nothing names is under "(unnamed)".
 */
export function reportOwners(g: EGraph, ctx: Pick<ReportContext, 'reports' | 'resolve'>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(matchReports(g, ctx)).map(([id, m]) => [id, m.names]));
}

/**
 * The warnings clang printed for each report node: those of its first owner in
 * reportOwners(). None when the report was dropped.
 */
export function reportWarnings(g: EGraph, ctx: Pick<ReportContext, 'reports' | 'resolve'>): Record<string, BugReport[]> {
  return Object.fromEntries(Object.entries(matchReports(g, ctx)).map(([id, m]) => [id, m.warnings]));
}

function matchReports(g: EGraph, ctx: Pick<ReportContext, 'reports' | 'resolve'>): Record<string, { names: string[]; warnings: BugReport[] }> {
  const resolve = ctx.resolve ?? ((f: string) => f);
  const at = (file: string, line: number) => `${resolve(file)}:${line}`;
  const emitted = new Map<string, BugReport[]>();
  for (const r of ctx.reports) {
    emitted.set(at(r.file, r.line), [...(emitted.get(at(r.file, r.line)) ?? []), r]);
  }
  const found: { id: string; p: ProgramPoint; tag?: string; same?: BugReport[] }[] = [];
  const claimed = new Set<BugReport>();
  for (const n of g.nodes) {
    if (!n.hasReport) {
      continue;
    }
    const i = n.points.map((p) => !!p.has_report).lastIndexOf(true);
    const p = n.points[i < 0 ? n.points.length - 1 : i];
    if (!p) {
      continue;
    }
    const loc = p.location ?? [...n.points.slice(0, i < 0 ? undefined : i)].reverse().find((x) => x.location)?.location ?? undefined;
    const same = loc ? emitted.get(at(loc.file, loc.line)) : undefined;
    same?.forEach((r) => claimed.add(r));
    const tag = tagChecker(p.tag);
    found.push({ id: n.id, p, tag: tag === 'ExprEngine' ? undefined : tag, same });
  }
  // A checker that tags its own error nodes is matched by that tag, so its warning is not another node's.
  const taggers = new Set(found.map((f) => f.tag));
  const free = ctx.reports.filter((r) => !claimed.has(r));
  const out: Record<string, { names: string[]; warnings: BugReport[] }> = {};
  for (const f of found) {
    // On the node's line; else, as a leak is reported where the path ends, a warning no node's line accounts for.
    const pool = f.same ?? (endOfPath(f.p) ? free : free.filter((r) => r.checker === f.tag));
    const names = [...new Set(pool.map((r) => r.checker).filter((c): c is string => !!c))];
    const mine = f.tag !== undefined && names.includes(f.tag) ? [f.tag] : names.filter((name) => !taggers.has(name));
    const all = [...new Set([...mine, ...(f.tag === undefined ? [] : [f.tag])])];
    out[f.id] = {
      names: all.length ? all : ['(unnamed)'],
      // A warning that names no checker is still the node's when nothing else is on its line.
      warnings: mine.length ? pool.filter((r) => r.checker !== undefined && mine.includes(r.checker)) : pool.filter((r) => r.checker === undefined),
    };
  }
  return out;
}

/**
 * Whether clang takes a file for a system header, as far as the compile command
 * tells: under an -isystem directory, or outside both the project and the
 * directory the file is compiled in (the compiler's own include directories).
 */
export function systemHeaderTest(opts: { cwd: string; roots: string[]; flags: string[] }): (file: string) => boolean {
  const dirs: string[] = [];
  opts.flags.forEach((f, i) => {
    const m = /^(?:-isystem|-idirafter|-cxx-isystem|-internal-isystem|-internal-externc-isystem)(.*)$/.exec(f);
    const dir = m ? m[1].replace(/^=/, '') || opts.flags[i + 1] : undefined;
    if (dir) {
      dirs.push(path.resolve(opts.cwd, dir));
    }
  });
  const under = (file: string, dir: string) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  const inside = [opts.cwd, ...opts.roots].filter(Boolean).map((d) => path.resolve(d));
  return (file) => {
    const abs = path.resolve(opts.cwd, file);
    return dirs.some((d) => under(abs, d)) || !inside.some((d) => under(abs, d));
  };
}
