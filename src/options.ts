// Per-project and per-file analyzer options, stored in `.vscode/csa-inspector.json`:
//
// {
//   "compileCommands": "build/compile_commands.json",      // optional
//   "defaults": { "analyzerConfig": { "ipa": "dynamic-bifurcate" }, "extraArgs": [] },
//   "files": {
//     "src/parser.c": { "analyzerConfig": { "max-nodes": "500000" }, "extraArgs": ["-DDEBUG"] }
//   }
// }
//
// Keys under "files" are paths relative to the workspace folder (forward slashes).
// The effective options for a file are `defaults` overlaid with its `files` entry.

import * as fs from 'fs';
import * as path from 'path';

export interface OptionSet {
  analyzerConfig?: Record<string, string>;
  /** Extra -cc1 flags passed through -Xclang (e.g. "-analyzer-max-loop", "8"). */
  cc1Args?: string[];
  /** Extra driver flags (e.g. "-DFOO", "-std=c++20"). */
  extraArgs?: string[];
  /** Replaces csaInspector.pathSensitiveCheckers for this file when set. */
  checkers?: string[];
}

export interface OptionsFile {
  compileCommands?: string;
  defaults?: OptionSet;
  files?: Record<string, OptionSet>;
}

export function optionsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vscode', 'csa-inspector.json');
}

export function loadOptions(workspaceRoot: string): OptionsFile {
  const p = optionsPath(workspaceRoot);
  if (!fs.existsSync(p)) {
    return {};
  }
  try {
    return eachOptionSet(JSON.parse(fs.readFileSync(p, 'utf8')) as OptionsFile, liftFlagOptions);
  } catch (e) {
    throw new Error(`Could not parse ${p}: ${(e as Error).message}`);
  }
}

export function saveOptions(workspaceRoot: string, opts: OptionsFile) {
  const p = optionsPath(workspaceRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(eachOptionSet(opts, lowerFlagOptions), null, 2) + '\n');
}

function eachOptionSet(opts: OptionsFile, f: (s: OptionSet) => OptionSet): OptionsFile {
  return {
    ...opts,
    ...(opts.defaults ? { defaults: f(opts.defaults) } : {}),
    ...(opts.files ? { files: Object.fromEntries(Object.entries(opts.files).map(([k, s]) => [k, f(s)])) } : {}),
  };
}

// ---------- cc1 flags listed as options ----------

/**
 * cc1 flags with a value that the Options tab lists next to the analyzer-config
 * options: clang has no -analyzer-config option for them. A set in memory keeps
 * one under the flag's name in `analyzerConfig` ("-analyzer-max-loop": "8"), so
 * that it is set, inherited and compared like any option. On disk and in a setup
 * file it stays where clang's flags go and where a file written by hand has it:
 * in `cc1Args` ("-analyzer-max-loop", "8").
 */
export const FLAG_OPTIONS: AnalyzerConfigOption[] = [
  {
    name: '-analyzer-max-loop',
    type: 'unsigned',
    defaultValue: '4',
    description:
      'The maximum number of times the analyzer will go through a loop: a path that enters a block more often is dropped. A -cc1 flag; clang has no -analyzer-config option for it.',
  },
  {
    name: '-analyzer-inline-max-stack-depth',
    type: 'unsigned',
    defaultValue: '5',
    description:
      'Bound on stack depth while inlining: at this depth only small functions are still inlined. A -cc1 flag; clang has no -analyzer-config option for it.',
  },
];

/** The listed cc1 flag of that name, with its default. */
export function flagOption(name: string): AnalyzerConfigOption | undefined {
  return FLAG_OPTIONS.find((o) => o.name === name);
}

/** An option with a value, as clang takes it: "max-nodes=1000", and "-analyzer-max-loop 8" for a listed cc1 flag. */
export function optionText(name: string, value: string): string {
  return name.startsWith('-') ? `${name} ${value}` : `${name}=${value}`;
}

/** `args` without the flag `name` ("-f", "v" or "-f=v"), and the value its last use gave. */
function takeFlag(args: string[], name: string): { rest: string[]; value?: string } {
  const rest: string[] = [];
  let value: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && i + 1 < args.length) {
      value = args[++i];
    } else if (args[i].startsWith(name + '=')) {
      value = args[i].slice(name.length + 1);
    } else {
      rest.push(args[i]);
    }
  }
  return { rest, value };
}

/** A set as read from a file, for use in memory: the listed flags out of `cc1Args`, under their name in `analyzerConfig`. */
export function liftFlagOptions(s: OptionSet): OptionSet {
  let cc1Args = s.cc1Args ?? [];
  const lifted: Record<string, string> = {};
  for (const o of FLAG_OPTIONS) {
    const { rest, value } = takeFlag(cc1Args, o.name);
    if (value !== undefined) {
      cc1Args = rest;
      lifted[o.name] = value;
    }
  }
  if (!Object.keys(lifted).length) {
    return s;
  }
  const out: OptionSet = { ...s, analyzerConfig: { ...(s.analyzerConfig ?? {}), ...lifted }, cc1Args };
  if (!cc1Args.length) {
    delete out.cc1Args;
  }
  return out;
}

/** A set as it goes into a file: the listed flags out of `analyzerConfig`, at the end of `cc1Args`. */
export function lowerFlagOptions(s: OptionSet): OptionSet {
  const cfg = { ...(s.analyzerConfig ?? {}) };
  let cc1Args = s.cc1Args ?? [];
  let changed = false;
  for (const o of FLAG_OPTIONS) {
    if (!(o.name in cfg)) {
      continue;
    }
    changed = true;
    const value = String(cfg[o.name] ?? '').trim();
    delete cfg[o.name];
    cc1Args = takeFlag(cc1Args, o.name).rest;
    if (value) {
      cc1Args = [...cc1Args, o.name, value];
    }
  }
  if (!changed) {
    return s;
  }
  const out: OptionSet = { ...s, analyzerConfig: cfg, cc1Args };
  if (!Object.keys(cfg).length) {
    delete out.analyzerConfig;
  }
  if (!cc1Args.length) {
    delete out.cc1Args;
  }
  return out;
}

export function fileKey(workspaceRoot: string, file: string): string {
  return path.relative(workspaceRoot, file).split(path.sep).join('/');
}

export function mergeOptionSets(...sets: (OptionSet | undefined)[]): Required<Omit<OptionSet, 'checkers'>> & { checkers?: string[] } {
  const out: Required<Omit<OptionSet, 'checkers'>> & { checkers?: string[] } = {
    analyzerConfig: {},
    cc1Args: [],
    extraArgs: [],
  };
  for (const s of sets) {
    if (!s) {
      continue;
    }
    Object.assign(out.analyzerConfig, s.analyzerConfig ?? {});
    out.cc1Args.push(...(s.cc1Args ?? []));
    out.extraArgs.push(...(s.extraArgs ?? []));
    if (s.checkers) {
      out.checkers = [...s.checkers];
    }
  }
  return out;
}

export function effectiveOptions(opts: OptionsFile, workspaceRoot: string, file: string) {
  return mergeOptionSets(opts.defaults, opts.files?.[fileKey(workspaceRoot, file)]);
}

// ---------------------------------------------------------------------------
// Where a file's checkers come from: a project run says it before it starts
// ---------------------------------------------------------------------------

/** Where a file's checker list comes from: its own list, the project defaults, else csaInspector.pathSensitiveCheckers. */
export type CheckerSource = 'file' | 'project' | 'setting';

export const CHECKER_SOURCE_LABEL: Record<CheckerSource, string> = {
  file: 'its own list',
  project: 'the project defaults',
  setting: 'the csaInspector.pathSensitiveCheckers setting',
};

/** The checkers a run of `file` uses, and where they come from (the order of effectiveOptions()). */
export function checkersOf(opts: OptionsFile, workspaceRoot: string, file: string, setting: string[]): { source: CheckerSource; checkers: string[] } {
  const own = opts.files?.[fileKey(workspaceRoot, file)]?.checkers;
  if (own) {
    return { source: 'file', checkers: own };
  }
  if (opts.defaults?.checkers) {
    return { source: 'project', checkers: opts.defaults.checkers };
  }
  return { source: 'setting', checkers: setting };
}

/** One checker list of a project run and the files that use it. */
export interface CheckerGroup {
  source: CheckerSource;
  checkers: string[];
  files: string[];
}

/** The checker lists a project run of `files` uses: one group per source and list, the largest first. */
export function projectCheckerPlan(opts: OptionsFile, workspaceRoot: string, files: string[], setting: string[]): CheckerGroup[] {
  const groups = new Map<string, CheckerGroup>();
  for (const f of files) {
    const c = checkersOf(opts, workspaceRoot, f, setting);
    const key = c.source + '\0' + c.checkers.join(',');
    const g = groups.get(key) ?? { source: c.source, checkers: c.checkers, files: [] };
    g.files.push(f);
    groups.set(key, g);
  }
  const order: CheckerSource[] = ['project', 'setting', 'file'];
  return [...groups.values()].sort((a, b) => b.files.length - a.files.length || order.indexOf(a.source) - order.indexOf(b.source));
}

/**
 * The plan in one line: "the project defaults (14 checkers)" when every file
 * uses them, else "the project defaults (14 checkers) for 2160 files, their
 * own list for 5". Files with their own list are counted together.
 */
export function checkerPlanText(plan: CheckerGroup[]): string {
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;
  const shared = plan.filter((g) => g.source !== 'file');
  const own = plan.filter((g) => g.source === 'file').reduce((k, g) => k + g.files.length, 0);
  const parts = shared.map((g) => `${CHECKER_SOURCE_LABEL[g.source].replace(/^the csaInspector\.pathSensitiveCheckers setting$/, 'the checkers setting')} (${n(g.checkers.length, 'checker')})`);
  if (!own && parts.length === 1) {
    return parts[0];
  }
  const counted = shared.map((g, i) => `${parts[i]} for ${n(g.files.length, 'file')}`);
  if (own) {
    counted.push(shared.length ? `their own list for ${own}` : `each file's own list (${n(own, 'file')})`);
  }
  return counted.join(', ');
}

/** A set without its empty values; undefined when nothing is left. */
export function cleanOptionSet(s: OptionSet): OptionSet | undefined {
  const out: OptionSet = {};
  const cfg = Object.fromEntries(
    Object.entries(s.analyzerConfig ?? {}).filter(([, v]) => v !== undefined && String(v).trim() !== ''),
  );
  if (Object.keys(cfg).length) {
    out.analyzerConfig = cfg;
  }
  if (s.cc1Args?.length) {
    out.cc1Args = s.cc1Args;
  }
  if (s.extraArgs?.length) {
    out.extraArgs = s.extraArgs;
  }
  if (s.checkers?.length) {
    out.checkers = s.checkers;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------- Option setups: a set to hand to someone else ----------
//
// { "csaInspectorSetup": 1, "clang": "clang version 19.1.7", "options": { "analyzerConfig": { "ipa": "dynamic" } } }
//
// Export writes one (Options tab: Export setup…), Import loads one into the
// Options tab's form for a file or for the project defaults.

/** Options that name a place in one project: a setup leaves them out, and an import keeps the project's own. */
export const PROJECT_BOUND_OPTIONS = ['ctu-dir'];

export interface SetupFile {
  /** Format version. */
  csaInspectorSetup: number;
  /** The clang the setup was made with (its --version line), for the reader. */
  clang?: string;
  options: OptionSet;
}

/** "3 options, 2 flags, 1 checker": what a set sets, for messages. */
export function describeOptionSet(s: OptionSet): string {
  const n = (count: number, what: string) => (count ? `${count} ${what}${count === 1 ? '' : 's'}` : '');
  const parts = [
    n(Object.keys(s.analyzerConfig ?? {}).length, 'option'),
    n((s.extraArgs?.length ?? 0) + (s.cc1Args?.length ?? 0), 'flag'),
    n(s.checkers?.length ?? 0, 'checker'),
  ].filter(Boolean);
  return parts.join(', ') || 'no options';
}

/** The setup file for a set, and the project-bound options left out of it. */
export function makeSetup(set: OptionSet, clang?: string): { setup: SetupFile; leftOut: string[] } {
  const cfg = { ...(set.analyzerConfig ?? {}) };
  const leftOut = PROJECT_BOUND_OPTIONS.filter((n) => String(cfg[n] ?? '').trim() !== '');
  for (const n of PROJECT_BOUND_OPTIONS) {
    delete cfg[n];
  }
  const options = lowerFlagOptions(cleanOptionSet({ ...set, analyzerConfig: cfg }) ?? {});
  return { setup: { csaInspectorSetup: 1, ...(clang ? { clang } : {}), options }, leftOut };
}

/**
 * Reads a setup: an exported one, a `.vscode/csa-inspector.json` (its project
 * defaults), or a bare option set.
 */
export function parseSetup(text: string): { options: OptionSet; clang?: string } | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { error: `it is not JSON (${(e as Error).message})` };
  }
  const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
  if (!isObject(json)) {
    return { error: 'it is not a JSON object' };
  }
  const projectFile = !('options' in json) && ('defaults' in json || 'files' in json || 'compileCommands' in json);
  if (projectFile && !isObject(json.defaults)) {
    return { error: 'it is a csa-inspector.json with no project defaults' };
  }
  const raw = 'options' in json ? json.options : projectFile ? json.defaults : json;
  if (!isObject(raw)) {
    return { error: '"options" is not an object' };
  }
  const options: OptionSet = {};
  if (raw.analyzerConfig !== undefined) {
    if (!isObject(raw.analyzerConfig)) {
      return { error: '"analyzerConfig" is not an object of option names and values' };
    }
    options.analyzerConfig = {};
    for (const [k, v] of Object.entries(raw.analyzerConfig)) {
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        return { error: `the value of "${k}" is not a string, number or boolean` };
      }
      options.analyzerConfig[k] = String(v);
    }
  }
  for (const key of ['cc1Args', 'extraArgs', 'checkers'] as const) {
    const v = raw[key];
    if (v === undefined) {
      continue;
    }
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
      return { error: `"${key}" is not a list of strings` };
    }
    options[key] = v.map((x) => String(x).trim()).filter(Boolean);
  }
  const cleaned = cleanOptionSet(liftFlagOptions(options));
  if (!cleaned) {
    return { error: 'it sets no options' };
  }
  return { options: cleaned, ...(typeof json.clang === 'string' ? { clang: json.clang } : {}) };
}

export interface SetupFit {
  /** What goes into the form. */
  set: OptionSet;
  /** Options and checkers of the setup this clang doesn't list: left out, since clang stops on them. */
  unknownOptions: string[];
  unknownCheckers: string[];
  /** Project-bound options kept from the current set. */
  kept: string[];
}

/**
 * An imported setup made to fit here: without what this clang doesn't know
 * (`known`, when given), and with the project-bound options of `current`.
 */
export function fitSetup(imported: OptionSet, current: OptionSet | undefined, known: { options?: string[]; checkers?: string[] } = {}): SetupFit {
  const fit: SetupFit = { set: {}, unknownOptions: [], unknownCheckers: [], kept: [] };
  const knownOptions = known.options?.length ? new Set(known.options) : undefined;
  const cfg: Record<string, string> = {};
  for (const [k, v] of Object.entries(imported.analyzerConfig ?? {})) {
    if (PROJECT_BOUND_OPTIONS.includes(k)) {
      continue;
    }
    // A cc1 flag listed as an option is this extension's entry, not one of clang's lists.
    if (knownOptions && !knownOptions.has(k) && !flagOption(k)) {
      fit.unknownOptions.push(k);
    } else {
      cfg[k] = v;
    }
  }
  for (const n of PROJECT_BOUND_OPTIONS) {
    const own = String(current?.analyzerConfig?.[n] ?? '').trim();
    if (own) {
      cfg[n] = own;
      fit.kept.push(n);
    }
  }
  const knownChecker = (c: string) => !known.checkers?.length || isKnownChecker(c, known.checkers);
  const checkers = (imported.checkers ?? []).filter((c) => knownChecker(c) || (fit.unknownCheckers.push(c), false));
  fit.set = cleanOptionSet({ analyzerConfig: cfg, cc1Args: imported.cc1Args, extraArgs: imported.extraArgs, checkers }) ?? {};
  return fit;
}

/** Whether this clang has `name`: one of its checkers (`known`), or a package one of them is in ("core", "alpha.unix"). */
export function isKnownChecker(name: string, known: Iterable<string>): boolean {
  for (const k of known) {
    if (k === name || k.startsWith(name + '.')) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a run loads a plugin (`-load lib.so` among the -cc1 flags, `-fplugin=` among the
 * driver's): its checkers are not in clang's own lists.
 */
export function loadsPlugin(o: { cc1Args?: string[]; extraArgs?: string[] }): boolean {
  return [...(o.cc1Args ?? []), ...(o.extraArgs ?? [])].some((a) => a === '-load' || a.startsWith('-fplugin=') || a.startsWith('-fpass-plugin='));
}

/**
 * The checkers of a list this clang runs, and those it doesn't have (`leftOut`), which clang
 * would stop on ("no analyzer checkers or packages are associated with ..."): a list from
 * another clang names checkers a newer one removed or renamed. Without `known` (clang's lists
 * could not be read), or with a plugin loaded, every checker runs.
 */
export function splitCheckers(checkers: string[], known: Set<string> | undefined, o: { cc1Args?: string[]; extraArgs?: string[] } = {}): { run: string[]; leftOut: string[] } {
  if (!known?.size || loadsPlugin(o)) {
    return { run: checkers, leftOut: [] };
  }
  const run: string[] = [];
  const leftOut: string[] = [];
  for (const c of checkers) {
    (isKnownChecker(c, known) ? run : leftOut).push(c);
  }
  return { run, leftOut };
}

/**
 * The checker lists of an options file without `remove`, and with `add` in their place: the
 * project defaults' and every file's. Which lists changed, by "defaults" or file key.
 */
export function replaceCheckers(opts: OptionsFile, remove: string[], add: string[] = []): string[] {
  const changed: string[] = [];
  const fix = (set: OptionSet | undefined, name: string) => {
    if (!set?.checkers?.some((c) => remove.includes(c))) {
      return;
    }
    const kept = set.checkers.filter((c) => !remove.includes(c));
    set.checkers = [...new Set([...kept, ...add.filter((a) => !kept.includes(a))])];
    changed.push(name);
  };
  fix(opts.defaults, 'defaults');
  for (const [key, set] of Object.entries(opts.files ?? {})) {
    fix(set, key);
  }
  return changed;
}

/**
 * Render analyzer-config as cc1 flags, dropping empty values (empty = "use clang's default").
 * A name that starts with "-" is a cc1 flag with a value (FLAG_OPTIONS) and goes as that flag.
 */
export function analyzerConfigFlags(cfg: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(cfg)) {
    if (v === undefined || v === null || String(v).trim() === '') {
      continue;
    }
    if (k.startsWith('-')) {
      out.push(k, String(v).trim());
    } else {
      out.push('-analyzer-config', `${k}=${String(v).trim()}`);
    }
  }
  return out;
}

export interface AnalyzerConfigOption {
  name: string;
  type: string; // bool, string, unsigned, int, ...
  description: string;
  defaultValue?: string;
  /** The values the help lists (`Value: "dfs", "bfs", …`); the panel offers them in a dropdown. */
  values?: string[];
  /** For a checker option (`unix.DynamicMemoryModeling:Optimistic`), the checker or package. */
  checker?: string;
  /** clang marks the option "(Enable only for development!)". */
  developmentOnly?: boolean;
}

/** `Value: "a", "b", "c".` (or `Values:`) in an option's description. */
export function enumValues(description: string): string[] | undefined {
  const m = /\bValues?:\s*((?:"[^"]*"\s*,?\s*)+)/.exec(description);
  // clang 19 words cplusplus.Move:WarnOn as prose: 'With setting "KnownsOnly" warn only on ...'.
  const values = m
    ? [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1])
    : [...new Set([...description.matchAll(/\bsetting\s+"([^"]+)"/gi)].map((x) => x[1]))];
  return values.length >= 2 ? values : undefined;
}

/**
 * Parse `clang -cc1 -analyzer-config-help`, or one of the
 * `-analyzer-checker-option-help*` lists (same layout), so the UI matches the
 * user's clang.
 */
export function parseAnalyzerConfigHelp(text: string): AnalyzerConfigOption[] {
  const out: AnalyzerConfigOption[] = [];
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^OPTIONS:/.test(l));
  if (start < 0) {
    return out;
  }
  let cur: { name: string; body: string[] } | undefined;
  const flush = () => {
    if (!cur) {
      return;
    }
    let body = cur.body.join(' ').replace(/\s+/g, ' ').trim();
    const dev = /^\(Enable only for development!\)\s*/.exec(body);
    if (dev) {
      body = body.slice(dev[0].length);
    }
    const t = /^\((\w+)\)\s*(.*)$/.exec(body);
    // clang 18 prints the type of `mode` twice: "(string) (string) Controls …".
    const desc = t ? t[2].replace(new RegExp(`^\\(${t[1]}\\)\\s*`), '') : body;
    const def = /\(default: (.*)\)\s*$/.exec(desc);
    const description = def ? desc.slice(0, def.index).trim() : desc;
    const type = t ? t[1] : 'string';
    let defaultValue = def ? def[1].replace(/^"(.*)"$/, '$1') : undefined;
    if (defaultValue && (type === 'unsigned' || type === 'int')) {
      defaultValue = defaultValue.replace(/^(\d+)[uU]$/, '$1'); // "24u"
    }
    const colon = cur.name.indexOf(':');
    const o: AnalyzerConfigOption = { name: cur.name, type, description, defaultValue };
    const values = enumValues(description);
    if (values) {
      o.values = values;
    }
    if (colon > 0) {
      o.checker = cur.name.slice(0, colon);
    }
    if (dev) {
      o.developmentOnly = true;
    }
    out.push(o);
    cur = undefined;
  };
  for (const line of lines.slice(start + 1)) {
    const m = /^ {2}(\S+)(\s+(.*))?$/.exec(line);
    if (m) {
      flush();
      cur = { name: m[1], body: m[3] ? [m[3]] : [] };
    } else if (cur && /^\s{3,}\S/.test(line)) {
      cur.body.push(line.trim());
    } else if (!line.trim()) {
      flush();
    }
  }
  flush();
  return out;
}

/**
 * The default as a number, for suggesting values to compare. Mode-dependent
 * defaults ("75000 in shallow mode, 225000 in deep mode") use deep mode, the
 * analyzer's default.
 */
export function numericDefault(o: AnalyzerConfigOption): number | undefined {
  const d = o.defaultValue ?? '';
  const m = /^(\d+)$/.exec(d) ?? /(\d+) in deep mode/.exec(d);
  return m ? Number(m[1]) : undefined;
}

/** Options shown at the top of the options UI, by topic, because they are the usual knobs. */
export const FEATURED_GROUPS: { title: string; names: string[] }[] = [
  {
    title: 'Inlining',
    names: [
      'mode',
      'ipa',
      'max-inlinable-size',
      'ipa-always-inline-size',
      'max-times-inline-large',
      'min-cfg-size-treat-functions-as-large',
      'c++-inlining',
      'c++-stdlib-inlining',
      'c++-container-inlining',
      'inline-lambdas',
      '-analyzer-inline-max-stack-depth',
    ],
  },
  {
    title: 'Budget and exploration',
    names: ['max-nodes', '-analyzer-max-loop', 'exploration_strategy', 'unroll-loops', 'widen-loops', 'max-symbol-complexity', 'graph-trim-interval'],
  },
  {
    title: 'Paths and reports',
    names: [
      'prune-paths',
      'track-conditions',
      'suppress-null-return-paths',
      'suppress-inlined-defensive-checks',
      'suppress-c++-stdlib',
      'avoid-suppressing-null-argument-paths',
      'crosscheck-with-z3',
      'silence-checkers',
    ],
  },
  {
    title: 'Modeling',
    names: [
      'eagerly-assume',
      'support-symbolic-integer-casts',
      'aggressive-binary-operation-simplification',
      'assume-controlled-environment',
      'region-store-small-struct-limit',
      'region-store-small-array-limit',
    ],
  },
  {
    title: 'CTU',
    names: [
      'experimental-enable-naive-ctu-analysis',
      'ctu-dir',
      'ctu-index-name',
      'ctu-import-threshold',
      'ctu-import-cpp-threshold',
      'ctu-max-nodes-pct',
      'ctu-max-nodes-min',
      'ctu-phase1-inlining',
      'display-ctu-progress',
    ],
  },
];

export const FEATURED_OPTIONS = FEATURED_GROUPS.flatMap((g) => g.names);
