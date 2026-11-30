// The checked-in rules for compile commands moving to clang
// (tools/compile-db/rules.json): flags that are left out or rewritten before the
// clang driver is asked about the rest (adaptCompileFlags). A rule names what it
// matches with exactly one of:
//   "flag":   the whole argument               "-fconserve-stack"
//   "prefix": the start of the argument        "-mpreferred-stack-boundary="
//   "regex":  a JavaScript regular expression  "^-Werror(=.*)?$"
// and may have:
//   "value":     true when the flag takes the next argument as its value ("--param x=y")
//   "replace":   the arguments to put in its place ($1... from "regex"); without it, it is left out
//   "compilers": "gcc" to apply to gcc, g++, cc, c++ and cross gccs only
//   "why":       shown in reports
import * as fs from 'fs';
import * as path from 'path';

export interface FlagRule {
  flag?: string;
  prefix?: string;
  regex?: string;
  value?: boolean;
  replace?: string[];
  compilers?: 'gcc' | 'any';
  why?: string;
}

export interface FlagRules {
  /** Files the rules came from, with their modification times: part of cache keys. */
  key: string;
  rules: (FlagRule & { test: (a: string) => RegExpExecArray | boolean; where: string })[];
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
    const kinds = [r.flag, r.prefix, r.regex].filter((x) => x !== undefined);
    if (kinds.length !== 1 || kinds.some((k) => typeof k !== 'string' || !k)) {
      throw new Error(`${at} needs exactly one of "flag", "prefix", "regex"`);
    }
    if (r.replace !== undefined && (!Array.isArray(r.replace) || r.replace.some((x) => typeof x !== 'string'))) {
      throw new Error(`${at}: "replace" must be a list of arguments`);
    }
    let test: (a: string) => RegExpExecArray | boolean;
    if (r.regex !== undefined) {
      let re: RegExp;
      try {
        re = new RegExp(r.regex);
      } catch (e) {
        throw new Error(`${at}: ${(e as Error).message}`);
      }
      test = (a) => re.exec(a) ?? false;
    } else if (r.prefix !== undefined) {
      const p = r.prefix;
      test = (a) => a.startsWith(p);
    } else {
      const f = r.flag;
      test = (a) => a === f;
    }
    return { ...r, test, where: `${path.basename(where)} #${i + 1}` };
  });
}

const cache = new Map<string, { mtime: number; rules: FlagRules['rules'] }>();

/** The default rules plus `extra` files (a project's own), in that order. */
export function loadFlagRules(extra: string[] = []): FlagRules {
  const files = [defaultRulesPath(), ...extra];
  const rules: FlagRules['rules'] = [];
  const keys: string[] = [];
  for (const f of files) {
    let mtime: number;
    try {
      mtime = fs.statSync(f).mtimeMs;
    } catch {
      if (f === files[0]) {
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
  /** Each change: what was there, what replaced it (nothing: left out), and the rule's "why". */
  changes: { from: string; to: string[]; why: string }[];
}

export function applyFlagRules(flags: string[], compiler: string, rules: FlagRules): RuledFlags {
  const out: RuledFlags = { flags: [], dropped: [], added: [], changes: [] };
  const gcc = isGccFamily(compiler);
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    const rule = rules.rules.find((r) => (r.compilers !== 'gcc' || gcc) && r.test(a));
    if (!rule) {
      out.flags.push(a);
      continue;
    }
    const m = rule.test(a);
    const takes = rule.value && (rule.flag !== undefined || a === rule.prefix) && i + 1 < flags.length;
    const orig = takes ? `${a} ${flags[++i]}` : a;
    const repl = (rule.replace ?? []).map((x) => (typeof m === 'object' && m ? x.replace(/\$(\d)/g, (_, k) => m[Number(k)] ?? '') : x));
    out.flags.push(...repl);
    out.added.push(...repl);
    out.dropped.push(orig);
    out.changes.push({ from: orig, to: repl, why: rule.why ?? rule.where });
  }
  return out;
}
