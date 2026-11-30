// Rules for compile commands moving to clang, per toolchain: flags that are
// left out, rewritten or added before the clang driver is asked about the rest
// (adaptCompileFlags). tools/compile-db/rules/ holds a file per toolchain that
// names its compilers (gcc.json: gcc, g++, cc, c++ and cross gccs), and
// common.json for every compiler. A command gets a project's --rules files
// first, then its toolchain's file, then common.json; the first rule that
// matches a flag applies. Format and examples: tools/compile-db/README.md.
import * as fs from 'fs';
import * as path from 'path';

export interface FlagRule {
  flag?: string;
  prefix?: string;
  regex?: string;
  /** Arguments added at the end of every command (no flag is matched). */
  add?: string[];
  value?: boolean;
  replace?: string[];
  why?: string;
}

export type CompiledRule = FlagRule & {
  /** undefined when the rule doesn't match `a`, else $0, $1… for "replace". */
  test: (a: string) => string[] | undefined;
  /** "gcc.json #3", for reports. */
  where: string;
};

/** One rules file. */
export interface RuleSet {
  file: string;
  /** The toolchain it is for ("gcc"); undefined for every compiler. */
  toolchain?: string;
  /** Compiler file name patterns ("*-gcc"); undefined: the toolchain's, or every compiler. */
  compilers?: string[];
  /** Whether it applies to a compiler, by file name; undefined: to every one. */
  matches?: (compilerName: string) => boolean;
  rules: CompiledRule[];
}

export interface FlagRules {
  /** Files the rules came from, with their modification times: part of cache keys. */
  key: string;
  /** In the order they apply: --rules files, toolchain files, files for every compiler. */
  sets: RuleSet[];
}

export function defaultRulesDir(): string {
  // out/src/flagRules.js → <extension or checkout>/tools/compile-db/rules
  return path.join(__dirname, '..', '..', 'tools', 'compile-db', 'rules');
}

/** The compiler's file name as rules match it: "/opt/x/bin/arm-none-eabi-gcc.exe" → "arm-none-eabi-gcc". */
export function compilerName(compiler: string): string {
  return path.basename(compiler).replace(/\.exe$/i, '');
}

/** "*-gcc", "gcc-[0-9]*": * is any text, ? one character, [...] one of them. */
export function globMatcher(globs: string[]): (name: string) => boolean {
  const res = globs.map(
    (g) => new RegExp('^' + g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$'),
  );
  return (name) => res.some((re) => re.test(name));
}

/** Check and compile a list of rules; `where` names the file in error messages. */
export function compileRules(list: unknown, where: string): CompiledRule[] {
  if (!Array.isArray(list)) {
    throw new Error(`${where}: expected {"rules": [...]}`);
  }
  return list.map((r: FlagRule & { compilers?: unknown }, i) => {
    const at = `${where}: rule ${i + 1}`;
    if (r.compilers !== undefined) {
      throw new Error(`${at}: "compilers" belongs to the whole file now: {"toolchain": "gcc", "rules": [...]}`);
    }
    const kinds = [r.flag, r.prefix, r.regex, r.add].filter((x) => x !== undefined);
    if (kinds.length !== 1) {
      throw new Error(`${at} needs exactly one of "flag", "prefix", "regex", "add"`);
    }
    const args = (x: unknown) => Array.isArray(x) && x.every((y) => typeof y === 'string');
    if (r.add !== undefined) {
      if (!args(r.add) || !r.add.length) {
        throw new Error(`${at}: "add" must be a list of arguments`);
      }
    } else if (typeof kinds[0] !== 'string' || !kinds[0]) {
      throw new Error(`${at}: "${r.flag !== undefined ? 'flag' : r.prefix !== undefined ? 'prefix' : 'regex'}" must be a non-empty string`);
    }
    if (r.replace !== undefined && !args(r.replace)) {
      throw new Error(`${at}: "replace" must be a list of arguments`);
    }
    let test: (a: string) => string[] | undefined;
    if (r.add !== undefined) {
      test = () => undefined;
    } else if (r.regex !== undefined) {
      let re: RegExp;
      try {
        re = new RegExp(r.regex);
      } catch (e) {
        throw new Error(`${at}: ${(e as Error).message}`);
      }
      test = (a) => re.exec(a)?.map((g) => g ?? '');
    } else if (r.prefix !== undefined) {
      const p = r.prefix;
      test = (a) => (a.startsWith(p) ? [a, a.slice(p.length)] : undefined);
    } else {
      const f = r.flag;
      test = (a) => (a === f ? [a] : undefined);
    }
    return { ...r, test, where: `${path.basename(where)} #${i + 1}` };
  });
}

/**
 * Check and compile a rules file: {"toolchain"?, "compilers"?, "rules": [...]}, or a bare
 * list for every compiler. A "toolchain" without "compilers" is resolved by loadFlagRules.
 */
export function compileRuleSet(data: unknown, where: string): RuleSet {
  const d = (Array.isArray(data) ? { rules: data } : data ?? {}) as { toolchain?: unknown; compilers?: unknown; rules?: unknown };
  if (d.toolchain !== undefined && (typeof d.toolchain !== 'string' || !d.toolchain)) {
    throw new Error(`${where}: "toolchain" must be a name, such as "gcc"`);
  }
  if (d.compilers !== undefined && (!Array.isArray(d.compilers) || !d.compilers.length || d.compilers.some((c) => typeof c !== 'string' || !c))) {
    throw new Error(`${where}: "compilers" must be a list of compiler names, such as ["gcc", "*-gcc"]`);
  }
  const compilers = d.compilers as string[] | undefined;
  return {
    file: path.basename(where),
    toolchain: d.toolchain as string | undefined,
    compilers,
    matches: compilers ? globMatcher(compilers) : undefined,
    rules: compileRules(d.rules, where),
  };
}

const cache = new Map<string, { mtime: number; set: RuleSet }>();

function readRuleSet(f: string): { set: RuleSet; key: string } {
  let mtime: number;
  try {
    mtime = fs.statSync(f).mtimeMs;
  } catch {
    throw new Error(`can't read rules file ${f}`);
  }
  let hit = cache.get(f);
  if (!hit || hit.mtime !== mtime) {
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) {
      throw new Error(`${f}: ${(e as Error).message}`);
    }
    hit = { mtime, set: compileRuleSet(data, f) };
    cache.set(f, hit);
  }
  return { set: hit.set, key: `${f}@${mtime}` };
}

/**
 * `extra` files (a project's own), then the checked-in toolchain files, then the
 * checked-in files for every compiler. A file that names a toolchain without its
 * compilers gets that toolchain's.
 */
export function loadFlagRules(extra: string[] = [], dir = defaultRulesDir()): FlagRules {
  let builtin: string[] = [];
  try {
    builtin = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => path.join(dir, f));
  } catch {
    // a build without the tools folder: probing alone
  }
  const read = [...extra, ...builtin].map(readRuleSet);
  const own = read.slice(0, extra.length).map((r) => r.set);
  const shipped = read.slice(extra.length).map((r) => r.set);
  const sets = [...own, ...shipped.filter((s) => s.matches), ...shipped.filter((s) => !s.matches)].map((s) => {
    if (s.matches || !s.toolchain) {
      return s;
    }
    const def = [...own, ...shipped].find((t) => t.toolchain === s.toolchain && t.matches);
    if (!def) {
      throw new Error(`${s.file}: no rules file says which compilers toolchain "${s.toolchain}" is; add "compilers": [...]`);
    }
    return { ...s, compilers: def.compilers, matches: def.matches };
  });
  return { key: read.map((r) => r.key).join('|'), sets };
}

/** The toolchain whose rules a compiler gets ("gcc"), if any. */
export function toolchainOf(compiler: string, rules: FlagRules): string | undefined {
  const name = compilerName(compiler);
  return rules.sets.find((s) => s.toolchain && s.matches?.(name))?.toolchain;
}

export interface RuledFlags {
  flags: string[];
  /** Arguments left out (a flag and its value count as one, "--param x=y"). */
  dropped: string[];
  /** Arguments put in by "replace". */
  added: string[];
  /** Each change: what was there (nothing: added), what replaced it (nothing: left out), and the rule's "why". */
  changes: { from: string; to: string[]; why: string }[];
}

function hasRun(flags: string[], run: string[]): boolean {
  return flags.some((_, i) => run.every((x, k) => flags[i + k] === x));
}

export function applyFlagRules(flags: string[], compiler: string, rules: FlagRules): RuledFlags {
  const out: RuledFlags = { flags: [], dropped: [], added: [], changes: [] };
  const name = compilerName(compiler);
  const applies = rules.sets.filter((s) => !s.matches || s.matches(name)).flatMap((s) => s.rules);
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    let m: string[] | undefined;
    const rule = applies.find((r) => (m = r.test(a)));
    if (!rule || !m) {
      out.flags.push(a);
      continue;
    }
    // "value": the next argument is the flag's value ("--param x=y", "-include a.h"), and $1
    const takes = rule.value && (rule.flag !== undefined || a === rule.prefix) && i + 1 < flags.length;
    const orig = takes ? `${a} ${flags[++i]}` : a;
    if (takes) {
      m = [m[0], flags[i]];
    }
    const groups = m;
    const repl = (rule.replace ?? []).map((x) => x.replace(/\$(\d)/g, (_, k) => groups[Number(k)] ?? ''));
    out.flags.push(...repl);
    out.added.push(...repl);
    out.dropped.push(orig);
    out.changes.push({ from: orig, to: repl, why: rule.why ?? rule.where });
  }
  for (const rule of applies) {
    // once: a command that already has them (transformed before) gets nothing new
    if (rule.add && !hasRun(out.flags, rule.add)) {
      out.flags.push(...rule.add);
      out.added.push(...rule.add);
      out.changes.push({ from: '', to: rule.add, why: rule.why ?? rule.where });
    }
  }
  return out;
}
