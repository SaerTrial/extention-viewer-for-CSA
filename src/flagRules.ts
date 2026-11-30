// The rules for compile commands moving to clang: flags that are left out,
// rewritten or added before the clang driver is asked about the rest
// (adaptCompileFlags). A project's own --rules files come first, then the
// checked-in tools/compile-db/rules.json; the first rule that matches a flag
// applies. Format and examples: tools/compile-db/README.md.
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
  compilers?: 'gcc' | 'any';
  why?: string;
}

export interface FlagRules {
  /** Files the rules came from, with their modification times: part of cache keys. */
  key: string;
  /** test: undefined when the rule doesn't match `a`, else $0, $1… for "replace". */
  rules: (FlagRule & { test: (a: string) => string[] | undefined; where: string })[];
}

export function defaultRulesPath(): string {
  // out/src/flagRules.js → <extension or checkout>/tools/compile-db/rules.json
  return path.join(__dirname, '..', '..', 'tools', 'compile-db', 'rules.json');
}

export function isGccFamily(compiler: string): boolean {
  return /(^|-)(gcc|g\+\+|cc|c\+\+)(-[\d.]+)?$/.test(path.basename(compiler).replace(/\.exe$/i, ''));
}

/** Check and compile rules; `where` names the file in error messages. */
export function compileRules(data: unknown, where: string): FlagRules['rules'] {
  const list = Array.isArray(data) ? data : (data as { rules?: unknown })?.rules;
  if (!Array.isArray(list)) {
    throw new Error(`${where}: expected {"rules": [...]}`);
  }
  return list.map((r: FlagRule, i) => {
    const at = `${where}: rule ${i + 1}`;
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

const cache = new Map<string, { mtime: number; rules: FlagRules['rules'] }>();

/** `extra` files (a project's own), then the checked-in rules: the first match wins. */
export function loadFlagRules(extra: string[] = []): FlagRules {
  const files = [...extra, defaultRulesPath()];
  const rules: FlagRules['rules'] = [];
  const keys: string[] = [];
  for (const f of files) {
    let mtime: number;
    try {
      mtime = fs.statSync(f).mtimeMs;
    } catch {
      if (f === defaultRulesPath()) {
        continue; // a build without the tools folder: probing alone
      }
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
      hit = { mtime, rules: compileRules(data, f) };
      cache.set(f, hit);
    }
    rules.push(...hit.rules);
    keys.push(`${f}@${mtime}`);
  }
  return { key: keys.join('|'), rules };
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
  const gcc = isGccFamily(compiler);
  const applies = rules.rules.filter((r) => r.compilers !== 'gcc' || gcc);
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
