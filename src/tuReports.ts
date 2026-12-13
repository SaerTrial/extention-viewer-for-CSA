// Reports of a whole translation unit, and of every TU in compile_commands.json.
//
// The TU run analyzes every function of a file with the checkers of the file
// (no exploded graph), so a large project shows what the checkers report before
// anyone picks a function. clang's text output does not say which function a
// report is in, so the run writes a plist as well: each diagnostic there names
// the function the bug is in (`issue_context`), and its path says, through
// "Entered call from 'f'", the top-level function the analysis started in: the
// one to open, since a callee that was inlined is not analyzed on its own.
//
// Results are kept per file in `.vscode/csa-inspector-reports.json`, so the
// Reports view survives a reload, and a project run can skip what did not
// change. Nothing here may import 'vscode'.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { fileKey } from './options';
import { BugReport, Diagnostic, parseClangDiagnostics, parseStats, groupReports } from './parsers';
import { RunEnd, runFailure } from './runFailure';

// ---------------------------------------------------------------------------
// plist
// ---------------------------------------------------------------------------

export type PlistValue = string | number | boolean | PlistValue[] | { [k: string]: PlistValue };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (s: string) =>
  s.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (m, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENTITIES[e] ?? m),
  );

/** An XML property list as clang writes it (dict, array, string, integer, real, true, false). */
export function parsePlist(xml: string): PlistValue | undefined {
  const tag = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)(\w+)[^>]*?(\/?)>/g;
  type Frame = { kind: string; items: PlistValue[]; keys: string[]; text: string };
  const stack: Frame[] = [];
  let top: PlistValue | undefined;
  let last = 0;
  let m: RegExpExecArray | null;
  const put = (v: PlistValue) => {
    const parent = stack[stack.length - 1];
    if (!parent) {
      top = v;
    } else if (parent.kind === 'array' || parent.kind === 'dict' || parent.kind === 'plist') {
      parent.items.push(v);
    }
  };
  while ((m = tag.exec(xml))) {
    const text = xml.slice(last, m.index);
    last = tag.lastIndex;
    if (stack.length) {
      stack[stack.length - 1].text += text;
    }
    if (!m[2]) {
      continue; // comment, declaration, doctype
    }
    const [, close, name, selfClose] = m;
    if (!close) {
      if (selfClose) {
        put(name === 'true' ? true : name === 'false' ? false : name === 'array' ? [] : name === 'dict' ? {} : '');
      } else {
        stack.push({ kind: name, items: [], keys: [], text: '' });
      }
      continue;
    }
    const f = stack.pop();
    if (!f) {
      return undefined;
    }
    const raw = unescapeXml(f.text);
    switch (f.kind) {
      case 'key':
        // A key belongs to the dict around it, in the order values come.
        stack[stack.length - 1]?.keys.push(raw);
        break;
      case 'string':
      case 'date':
      case 'data':
        put(raw);
        break;
      case 'integer':
      case 'real':
        put(Number(raw.trim()));
        break;
      case 'array':
        put(f.items);
        break;
      case 'dict': {
        const o: { [k: string]: PlistValue } = {};
        f.keys.forEach((k, i) => {
          if (i < f.items.length) {
            o[k] = f.items[i];
          }
        });
        put(o);
        break;
      }
      case 'plist':
        top = f.items[0];
        break;
      case 'true':
        put(true);
        break;
      case 'false':
        put(false);
        break;
    }
  }
  return top;
}

type Dict = { [k: string]: PlistValue };
const isDict = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** The function an analysis of this report starts in: the caller named by the first "Entered call from" of the path, else the function of the bug. */
export function entryFunction(path: { depth: number; message: string }[], context?: string): string | undefined {
  if (!path.some((p) => p.depth > 0)) {
    return context;
  }
  const entered = path.find((p) => p.depth === 1 && /^Entered call from '(.+)'$/.test(p.message));
  return entered ? entered.message.replace(/^Entered call from '(.+)'$/, '$1') : context;
}

/**
 * The reports of a plist that clang wrote (`-analyzer-output=plist-multi-file`), as
 * BugReports with their path: each event a note. Files are relative to `cwd` as in
 * clang's text output.
 */
export function plistReports(xml: string): BugReport[] {
  const top = parsePlist(xml);
  if (!isDict(top)) {
    return [];
  }
  const files = Array.isArray(top.files) ? top.files.map((f) => str(f) ?? '') : [];
  const loc = (v: PlistValue | undefined) => {
    const d = isDict(v) ? v : {};
    return { file: files[Number(d.file ?? 0)] ?? '', line: Number(d.line ?? 0), column: Number(d.col ?? 0) };
  };
  const out: BugReport[] = [];
  for (const d of Array.isArray(top.diagnostics) ? top.diagnostics : []) {
    if (!isDict(d)) {
      continue;
    }
    const events = (Array.isArray(d.path) ? d.path : []).filter((p): p is Dict => isDict(p) && p.kind === 'event');
    const steps = events.map((e) => ({ ...loc(e.location), depth: Number(e.depth ?? 0), message: str(e.message) ?? str(e.extended_message) ?? '' }));
    const context = str(d.issue_context);
    const at = loc(d.location);
    const path: Diagnostic[] = steps.map((s) => ({ file: s.file, line: s.line, column: s.column, severity: 'note', message: s.message }));
    out.push({
      checker: str(d.check_name),
      severity: 'warning',
      message: str(d.description) ?? '',
      ...at,
      path,
      ...(context ? { function: context } : {}),
      ...(entryFunction(steps, context) ? { entry: entryFunction(steps, context) } : {}),
      ...(str(d.category) ? { category: str(d.category) } : {}),
    });
  }
  return out;
}

/**
 * The reports of a TU run: from its plist when there is one (with functions and
 * paths), else the warnings of its text output. The ranges of the text warnings
 * (-fdiagnostics-print-source-range-info) are joined to the plist's reports.
 */
export function tuReports(stderr: string, plist: string | undefined): BugReport[] {
  const text = groupReports(parseClangDiagnostics(stderr)).filter((r) => r.checker !== 'debug.Stats' && r.severity === 'warning');
  const fromPlist = plist ? plistReports(plist).filter((r) => r.checker !== 'debug.Stats') : [];
  if (!fromPlist.length) {
    return text;
  }
  for (const r of fromPlist) {
    const t = text.find((x) => x.line === r.line && x.column === r.column && x.checker === r.checker && path.basename(x.file) === path.basename(r.file));
    if (t?.ranges) {
      r.ranges = t.ranges;
    }
  }
  return fromPlist;
}

// ---------------------------------------------------------------------------
// Checker presets
// ---------------------------------------------------------------------------

export interface CheckerPreset {
  id: string;
  label: string;
  description: string;
  checkers: string[];
}

/** clang's default checkers for C on Linux (the driver adds them unless --analyzer-no-default-checks). */
export const CLANG_DEFAULT_CHECKERS = [
  'core',
  'apiModeling',
  'unix',
  'deadcode',
  'cplusplus',
  'nullability.NullPassedToNonnull',
  'nullability.NullReturnedFromNonnull',
  'security.insecureAPI.UncheckedReturn',
  'security.insecureAPI.getpw',
  'security.insecureAPI.gets',
  'security.insecureAPI.mktemp',
  'security.insecureAPI.mkstemp',
  'security.insecureAPI.vfork',
];

/** Checkers of the security package that flag every use of a function (strcpy, rand, memcpy…): noise on a large C project. */
const NOISY_SECURITY = /^security\.insecureAPI\.(strcpy|rand|DeprecatedOrUnsafeBufferHandling|bcmp|bcopy|bzero|decodeValueOfObjCType)$/;

/**
 * One-click sets of checkers, fitted to the checkers this clang has (`all`): a
 * package is listed only when one of its checkers is there, a checker only when it
 * is there. Developer checkers (debug.*) are never part of a preset; the Checkers
 * tab keeps the ones already chosen.
 */
export function checkerPresets(all: string[]): CheckerPreset[] {
  const has = (name: string) => all.some((c) => c === name || c.startsWith(name + '.'));
  const fit = (list: string[]) => [...new Set(list)].filter(has);
  const roots = [...new Set(all.map((c) => c.split('.')[0]))].filter((p) => p !== 'debug' && p !== 'apiModeling').sort();
  const security = all.filter((c) => c.startsWith('security.') && !NOISY_SECURITY.test(c));
  return [
    {
      id: 'default',
      label: 'Clang defaults',
      description: 'What clang --analyze runs by default: core, unix, deadcode, cplusplus, two nullability checkers and the quiet security.insecureAPI ones.',
      checkers: fit(CLANG_DEFAULT_CHECKERS),
    },
    {
      id: 'security',
      label: 'Security',
      description:
        'The defaults plus security (without the checkers that flag every strcpy, rand or memcpy), taint analysis, alpha.security (array bounds, return pointer range…) and alpha.unix.cstring.',
      checkers: fit([...CLANG_DEFAULT_CHECKERS, ...security, 'optin.taint', 'alpha.security', 'alpha.unix.cstring', 'alpha.core.CastSize', 'alpha.core.PointerArithm']),
    },
    {
      id: 'everything',
      label: 'Everything (incl. alpha)',
      description: 'Every package of this clang, alpha and optin included (not debug). Slow, and alpha checkers report false positives.',
      checkers: roots,
    },
  ];
}

// ---------------------------------------------------------------------------
// The store: .vscode/csa-inspector-reports.json
// ---------------------------------------------------------------------------

export interface TuResult {
  /** When the run ended (ms since epoch). */
  analyzedAt: number;
  /** The source's mtime when it was analyzed. */
  mtimeMs: number;
  /** The checkers and options it ran with (runKey()). */
  key: string;
  checkers: string[];
  /** Where the checkers came from: the file's own list, the project defaults, or csaInspector.pathSensitiveCheckers. */
  checkersFrom?: 'file' | 'project' | 'setting';
  /** How long clang took. */
  timeMs: number;
  /** clang's exit code; with an error, the first error it printed. */
  code: number | null;
  error?: string;
  reports: BugReport[];
  /** The compile command's directory: report files are relative to it. */
  cwd: string;
  /** The functions analyzed on their own (top level), when debug.Stats ran. */
  functions?: number;
  /** Of those, the ones whose exploration a budget cut short (debug.Stats). */
  budgetHit?: string[];
  /** Of those, what cut each one short: the block visit limit (-analyzer-max-loop), the node budget (max-nodes), or both. */
  cutBy?: Record<string, CutBy>;
  /** CFG blocks of those functions, and of them the ones the analysis never reached (debug.Stats). */
  blocks?: { total: number; unreachable: number };
}

export type CutBy = 'loop' | 'nodes' | 'both';

/** What cut a function short, from its debug.Stats line: a block visited too often (Exhausted Block), or work left when the node budget ran out (Empty WorkList: no). */
export function cutByOf(s: { exhausted: boolean; emptyWorkList: boolean }): CutBy | undefined {
  return s.exhausted && !s.emptyWorkList ? 'both' : s.exhausted ? 'loop' : !s.emptyWorkList ? 'nodes' : undefined;
}

export interface ReportStore {
  version: 1;
  /** Workspace-relative file → its last TU run. */
  files: Record<string, TuResult>;
}

export const reportsPath = (root: string) => path.join(root, '.vscode', 'csa-inspector-reports.json');

export function loadReports(root: string): ReportStore {
  try {
    const s = JSON.parse(fs.readFileSync(reportsPath(root), 'utf8')) as ReportStore;
    if (s && s.version === 1 && s.files && typeof s.files === 'object') {
      return s;
    }
  } catch {
    // missing or unreadable: start again
  }
  return { version: 1, files: {} };
}

export function saveReports(root: string, store: ReportStore) {
  const p = reportsPath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(store) + '\n');
}

/** What a TU run depends on besides the source: the clang (the binary itself, see clangIdentity()), the checkers, the options. */
export function runKey(input: { clang: string; checkers: string[]; options: unknown }): string {
  return crypto.createHash('sha1').update(JSON.stringify([clangIdentity(input.clang), [...input.checkers].sort(), input.options])).digest('hex').slice(0, 16);
}

const identities = new Map<string, { at: number; id: string }>();

/** Forget the cached identities: the next runKey() looks at the binaries again. */
export function forgetClangIdentities(): void {
  identities.clear();
}

/**
 * The clang a path names, so that a run of another clang is not taken for this one's:
 * the binary the path resolves to (PATH, symlinks) with its size and mtime. An upgrade
 * in place changes it: Homebrew's /opt/homebrew/opt/llvm/bin/clang is a link into
 * Cellar/llvm/<version>, and a package upgrade replaces the file. Cached for a few
 * seconds, since a project run asks for every file. The path itself when it can't be found.
 */
export function clangIdentity(clang: string): string {
  const hit = identities.get(clang);
  if (hit && Date.now() - hit.at < 5000) {
    return hit.id;
  }
  let id = clang;
  try {
    const found = path.isAbsolute(clang) || clang.includes(path.sep)
      ? clang
      : (process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d, clang)).find((p) => fs.existsSync(p));
    if (found) {
      const real = fs.realpathSync(found);
      const st = fs.statSync(real);
      id = `${clang}=${real}:${st.size}:${Math.round(st.mtimeMs)}`;
    }
  } catch {
    // not found: the path is all there is
  }
  identities.set(clang, { at: Date.now(), id });
  return id;
}

export function mtimeOf(file: string): number | undefined {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * A TU run as the store keeps it: its reports, the first error when it found none,
 * and (with debug.Stats among the checkers) how many functions it analyzed on
 * their own and which of them a budget cut short. `checkers` are the file's own,
 * without the debug ones every run adds.
 */
export function tuResultOf(input: {
  file: string;
  run: RunEnd & { cwd: string };
  reports: BugReport[];
  checkers: string[];
  checkersFrom?: 'file' | 'project' | 'setting';
  key: string;
  timeMs: number;
}): TuResult {
  const error = runFailure(input.run)?.message;
  const stats = parseStats(parseClangDiagnostics(input.run.stderr));
  // debug.Stats ran and said nothing: the TU has no function of its own to analyze (zero, not unknown).
  const statsRan = !error && !stats.length && !!input.run.args?.some((a) => a.startsWith('-analyzer-checker=') && a.split(/[=,]/).includes('debug.Stats'));
  return {
    analyzedAt: Date.now(),
    mtimeMs: mtimeOf(input.file) ?? 0,
    key: input.key,
    checkers: [...new Set(input.checkers)],
    ...(input.checkersFrom ? { checkersFrom: input.checkersFrom } : {}),
    timeMs: input.timeMs,
    code: input.run.code,
    ...(error && !input.reports.length ? { error } : {}),
    reports: input.reports,
    cwd: input.run.cwd,
    ...(stats.length
      ? {
          functions: stats.length,
          budgetHit: stats.filter((s) => s.budgetHit).map((s) => s.function),
          cutBy: Object.fromEntries(stats.filter((s) => s.budgetHit).map((s) => [s.function, cutByOf(s)!])),
          blocks: { total: stats.reduce((n, s) => n + s.totalBlocks, 0), unreachable: stats.reduce((n, s) => n + s.unreachableBlocks, 0) },
        }
      : statsRan
        ? { functions: 0, budgetHit: [], blocks: { total: 0, unreachable: 0 } }
        : {}),
  };
}

/** Keeps one file's TU run: the store is read again first, since a project run or the panel may have written to it meanwhile. */
export function storeTuResult(root: string, file: string, result: TuResult): void {
  const store = loadReports(root);
  store.files[fileKey(root, file)] = result;
  saveReports(root, store);
}

/** The source changed since its run: the reports may be out of date. */
export function sourceChanged(root: string, key: string, r: TuResult): boolean {
  const m = mtimeOf(path.resolve(root, key));
  return m !== undefined && m !== r.mtimeMs;
}

/** A run that is still good for the file: same checkers and options, and the source did not change since. */
export function upToDate(r: TuResult | undefined, mtimeMs: number | undefined, key: string): boolean {
  return !!r && r.key === key && mtimeMs !== undefined && r.mtimeMs === mtimeMs && r.error === undefined;
}

/** Why a run gave no reports: the first error clang printed (without its location), or how it ended (runFailure()). */
export function firstError(stderr: string, code: number | null): string | undefined {
  return runFailure({ stderr, code })?.message;
}

export interface ReportSummary {
  files: number;
  analyzed: number;
  failed: number;
  reports: number;
  byChecker: [string, number][];
}

export function summarizeStore(store: ReportStore): ReportSummary {
  const by = new Map<string, number>();
  let reports = 0;
  let failed = 0;
  const all = Object.values(store.files);
  for (const r of all) {
    if (r.error) {
      failed++;
    }
    for (const rep of r.reports) {
      reports++;
      by.set(rep.checker ?? '?', (by.get(rep.checker ?? '?') ?? 0) + 1);
    }
  }
  return { files: all.length, analyzed: all.length - failed, failed, reports, byChecker: [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])) };
}

// ---------------------------------------------------------------------------
// A run over many files
// ---------------------------------------------------------------------------

/** Run `work` on every item, `jobs` at a time, until done or aborted. */
/** A duration as a person says it: "45 s", "3 min 20 s", "18 min" (seconds left out from 10 min). */
export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) {
    return `${s} s`;
  }
  const m = Math.floor(s / 60);
  return s < 600 && s % 60 ? `${m} min ${s % 60} s` : `${Math.round(s / 60)} min`;
}

/** A TU a project run has started and not finished: since when, and its settings that can make it long (runFailure.ts slowSettings()). */
export interface RunningTu {
  file: string;
  since: number;
  slow?: string[];
}

/**
 * The line under a project run's notification: how many TUs are done, the reports,
 * the failures, and the TU the run waits for. That is the one running longest,
 * named once it has run 30 s, and always when no TU is left to start: the end of
 * a run waits for it. Not the TU that finished last: its name says nothing about
 * what is still going.
 */
export function projectProgressText(p: { done: number; total: number; found: number; failed: number; running: RunningTu[]; queued: number; now: number; limitMs?: number }): string {
  const parts = [`${p.done}/${p.total}`, `${p.found} report${p.found === 1 ? '' : 's'}`, ...(p.failed ? [`${p.failed} failed`] : [])];
  const oldest = [...p.running].sort((a, b) => a.since - b.since)[0];
  const tail = p.queued <= 0;
  if (oldest && (tail || p.now - oldest.since >= 30_000)) {
    const notes = [...(p.limitMs ? [`limit ${durationText(p.limitMs)}`] : []), ...(oldest.slow ?? [])];
    const more = tail && p.running.length > 1 ? ` and ${p.running.length - 1} more` : '';
    parts.push(`${tail ? 'waiting for' : 'slowest:'} ${path.basename(oldest.file)}, ${durationText(p.now - oldest.since)} so far${notes.length ? ` (${notes.join('; ')})` : ''}${more}`);
  }
  return parts.join(' · ');
}

export async function eachParallel<T>(items: T[], jobs: number, work: (item: T, index: number) => Promise<void>, signal?: AbortSignal): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal?.aborted) {
      const i = next++;
      await work(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, items.length)) }, worker));
}
