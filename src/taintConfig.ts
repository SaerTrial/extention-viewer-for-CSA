// Rules for clang's taint checker, as its `Config` option reads them: a YAML
// file with three lists (clang/lib/StaticAnalyzer/Checkers/GenericTaintChecker.cpp):
//
//   Propagations:            # SrcArgs tainted → DstArgs tainted after the call
//     - Name: decode
//       Scope: "proto::"     # optional, the qualifier of a C++ name
//       SrcArgs: [0]         # no SrcArgs: a source, DstArgs are always tainted
//       DstArgs: [-1]        # -1 is the return value
//       VariadicType: Dst    # optional: None, Src, Dst
//       VariadicIndex: 1     # optional: the first variadic argument
//   Filters:                 # Args, and what they point to, are no longer tainted (a sanitizer)
//     - Name: sanitize
//       Args: [0]
//   Sinks:                   # a tainted value in Args is reported
//     - Name: run_query
//       Args: [0]
//
// The checker applies a filter or a sink as the call starts, on its arguments:
// -1 there names a return value that is not there yet, and does nothing.
//
// The panel shows a propagation without SrcArgs as a *source* of its own, the
// way a security analyst thinks of it; it is written back as a propagation.

import * as fs from 'fs';
import * as path from 'path';

export type TaintRuleKind = 'source' | 'propagation' | 'filter' | 'sink';

export interface TaintRule {
  kind: TaintRuleKind;
  name: string;
  /** The qualifier, `std::` or `ns::inner`; clang splits it at `::`. */
  scope?: string;
  /** propagation: the arguments whose taint is taken. */
  srcArgs?: number[];
  /** source, propagation: what is tainted after the call (-1: the return value). */
  dstArgs?: number[];
  /** filter: what is no longer tainted. sink: what is reported when tainted. */
  args?: number[];
  variadicType?: 'None' | 'Src' | 'Dst';
  variadicIndex?: number;
}

/** The taint checker that owns the `Config` option in this clang (every checker name), if any. */
export function taintConfigChecker(available: string[]): string | undefined {
  return available.find((n) => /(^|\.)taint\.TaintPropagation$/.test(n));
}

/** `<checker>:Config` for the taint checker of this clang; the name clang 18 and older use otherwise. */
export function taintConfigOption(available: string[]): string {
  return `${taintConfigChecker(available) ?? 'alpha.security.taint.TaintPropagation'}:Config`;
}

/** Any analyzer option that is a taint checker's `Config`, whichever clang it is for. */
export function isTaintConfigOption(name: string): boolean {
  return /(^|\.)taint\.TaintPropagation:Config$/.test(name);
}

/** Where the panel keeps the rules it writes when the file has none of its own. */
export function defaultRulesPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.vscode', 'csa-taint-rules.yaml');
}

// ---------- YAML ----------

const KEY_OF: Record<TaintRuleKind, 'Propagations' | 'Filters' | 'Sinks'> = {
  source: 'Propagations',
  propagation: 'Propagations',
  filter: 'Filters',
  sink: 'Sinks',
};

function quote(s: string): string {
  return /^[A-Za-z_][\w]*$/.test(s) ? s : JSON.stringify(s);
}

const list = (xs: number[]) => `[${xs.join(', ')}]`;

/** The rules as the taint checker reads them. */
export function rulesToYaml(rules: TaintRule[], header?: string): string {
  const out: string[] = [];
  if (header) {
    out.push(...header.split('\n').map((l) => `# ${l}`.trimEnd()));
  }
  for (const key of ['Propagations', 'Filters', 'Sinks'] as const) {
    const of = rules.filter((r) => KEY_OF[r.kind] === key && r.name.trim());
    if (!of.length) {
      continue;
    }
    out.push(`${key}:`);
    for (const r of of) {
      const kind = r.kind === 'source' ? '  # source' : '';
      out.push(`  - Name: ${quote(r.name.trim())}${kind}`);
      if (r.scope?.trim()) {
        out.push(`    Scope: ${quote(r.scope.trim())}`);
      }
      if (key === 'Propagations') {
        if (r.kind === 'propagation' && r.srcArgs?.length) {
          out.push(`    SrcArgs: ${list(r.srcArgs)}`);
        }
        out.push(`    DstArgs: ${list(r.dstArgs ?? [])}`);
        if (r.variadicType && r.variadicType !== 'None') {
          out.push(`    VariadicType: ${r.variadicType}`);
        }
        if (r.variadicIndex !== undefined && r.variadicType && r.variadicType !== 'None') {
          out.push(`    VariadicIndex: ${r.variadicIndex}`);
        }
      } else {
        out.push(`    Args: ${list(r.args ?? [])}`);
      }
    }
  }
  return out.join('\n') + '\n';
}

function scalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s) as string;
      } catch {
        /* fall through */
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function stripComment(line: string): string {
  let q: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) {
        q = undefined;
      }
    } else if (c === '"' || c === "'") {
      q = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function numbers(raw: string, where: string): number[] {
  const s = raw.trim();
  if (!s.startsWith('[') || !s.endsWith(']')) {
    throw new Error(`${where}: expected a list such as [0, -1], got "${s}"`);
  }
  const body = s.slice(1, -1).trim();
  if (!body) {
    return [];
  }
  return body.split(',').map((x) => {
    const n = Number(x.trim());
    if (!Number.isInteger(n)) {
      throw new Error(`${where}: "${x.trim()}" is not an argument index`);
    }
    return n;
  });
}

/**
 * Reads a taint config: the subset of YAML these files use (block lists of
 * mappings; argument lists in flow `[0, 1]` or block `- 0` style). Throws with
 * the line number on anything else.
 */
export function parseRulesYaml(text: string): TaintRule[] {
  const lines = text.split(/\r?\n/);
  const rules: TaintRule[] = [];
  let section: 'Propagations' | 'Filters' | 'Sinks' | undefined;
  let item: Record<string, string> | undefined;
  let itemLine = 0;
  let blockKey: string | undefined;
  let blockIndent = -1;
  const items: { section: string; fields: Record<string, string>; line: number }[] = [];
  const flush = () => {
    if (item && section) {
      items.push({ section, fields: item, line: itemLine });
    }
    item = undefined;
    blockKey = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const line = stripComment(lines[i]).replace(/\s+$/, '');
    if (!line.trim() || line.trim() === '---' || line.trim() === '...') {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (indent === 0) {
      flush();
      const m = /^(\w+)\s*:\s*(.*)$/.exec(t);
      if (!m) {
        throw new Error(`line ${n}: expected Propagations:, Filters: or Sinks:`);
      }
      if (!['Propagations', 'Filters', 'Sinks'].includes(m[1])) {
        throw new Error(`line ${n}: "${m[1]}" is not a list the taint checker reads (Propagations, Filters, Sinks)`);
      }
      section = m[1] as typeof section;
      if (m[2] && m[2] !== '[]') {
        throw new Error(`line ${n}: put each rule of ${m[1]} on its own lines`);
      }
      continue;
    }
    if (!section) {
      throw new Error(`line ${n}: a rule outside Propagations, Filters or Sinks`);
    }
    // A number of a block list under SrcArgs: and the like.
    if (blockKey && indent > blockIndent && /^-\s*-?\d+$/.test(t)) {
      const prev = item![blockKey];
      const v = t.replace(/^-\s*/, '');
      item![blockKey] = prev === '[]' ? `[${v}]` : `${prev.slice(0, -1)}, ${v}]`;
      continue;
    }
    blockKey = undefined;
    let rest = t;
    if (t.startsWith('-')) {
      flush();
      item = {};
      itemLine = n;
      rest = t.replace(/^-\s*/, '');
      if (!rest) {
        continue;
      }
    }
    if (!item) {
      throw new Error(`line ${n}: expected "- Name: …"`);
    }
    const m = /^(\w+)\s*:\s*(.*)$/.exec(rest);
    if (!m) {
      throw new Error(`line ${n}: expected "Key: value"`);
    }
    if (m[2] === '') {
      item[m[1]] = '[]';
      blockKey = m[1];
      blockIndent = indent;
    } else {
      item[m[1]] = m[2];
    }
  }
  flush();

  for (const { section: sec, fields, line } of items) {
    const where = `${sec} rule at line ${line}`;
    if (!fields.Name) {
      throw new Error(`${where}: Name is required`);
    }
    const name = scalar(fields.Name);
    const scope = fields.Scope !== undefined ? scalar(fields.Scope) : undefined;
    const base = { name, ...(scope ? { scope } : {}) };
    if (sec === 'Propagations') {
      const srcArgs = fields.SrcArgs !== undefined ? numbers(fields.SrcArgs, `${where}, SrcArgs`) : [];
      const dstArgs = fields.DstArgs !== undefined ? numbers(fields.DstArgs, `${where}, DstArgs`) : [];
      const vt = fields.VariadicType !== undefined ? scalar(fields.VariadicType) : undefined;
      if (vt !== undefined && !['None', 'Src', 'Dst'].includes(vt)) {
        throw new Error(`${where}: VariadicType is None, Src or Dst, not "${vt}"`);
      }
      const vi = fields.VariadicIndex !== undefined ? Number(scalar(fields.VariadicIndex)) : undefined;
      if (vi !== undefined && !Number.isInteger(vi)) {
        throw new Error(`${where}: VariadicIndex is a number`);
      }
      rules.push({
        kind: srcArgs.length || vt === 'Src' ? 'propagation' : 'source',
        ...base,
        ...(srcArgs.length ? { srcArgs } : {}),
        dstArgs,
        ...(vt ? { variadicType: vt as TaintRule['variadicType'] } : {}),
        ...(vi !== undefined ? { variadicIndex: vi } : {}),
      });
    } else {
      if (fields.Args === undefined) {
        throw new Error(`${where}: Args is required`);
      }
      rules.push({ kind: sec === 'Filters' ? 'filter' : 'sink', ...base, args: numbers(fields.Args, `${where}, Args`) });
    }
  }
  return rules;
}

/** What is wrong with a rule before clang sees it, or undefined. */
export function ruleProblem(r: TaintRule): string | undefined {
  if (!/^[A-Za-z_~][\w~]*$|^operator\S+$/.test(r.name.trim())) {
    return `"${r.name}" is not a function name (put a qualifier under Scope)`;
  }
  const bad = [...(r.srcArgs ?? []), ...(r.dstArgs ?? []), ...(r.args ?? [])].find((x) => !Number.isInteger(x) || x < -1);
  if (bad !== undefined) {
    return `${bad} is not an argument index (0 is the first argument, -1 the return value)`;
  }
  if ((r.kind === 'source' || r.kind === 'propagation') && !(r.dstArgs ?? []).length && r.variadicType !== 'Dst') {
    return 'nothing becomes tainted: add a destination (-1 for the return value)';
  }
  if (r.kind === 'propagation' && !(r.srcArgs ?? []).length && r.variadicType !== 'Src') {
    return 'a propagation takes the taint of an argument: add one, or make it a source';
  }
  if ((r.kind === 'filter' || r.kind === 'sink') && !(r.args ?? []).length) {
    return 'add the arguments it applies to';
  }
  // clang applies a filter or a sink as the call starts (checkPreCall): the
  // return value is not there yet, and -1 is accepted and does nothing.
  if (r.kind === 'filter' && (r.args ?? []).includes(-1)) {
    return 'a sanitizer clears arguments as the call starts, before there is a return value, so -1 does nothing: clear the argument the result is computed from instead (0 is the first)';
  }
  if (r.kind === 'sink' && (r.args ?? []).includes(-1)) {
    return 'a sink checks arguments as the call starts, before there is a return value, so -1 never reports';
  }
  return undefined;
}

export interface TaintRulesFile {
  /** Absolute path of the YAML file. */
  path: string;
  exists: boolean;
  rules: TaintRule[];
  /** Why the file could not be read; `rules` is empty then. */
  error?: string;
}

export function readRulesFile(p: string): TaintRulesFile {
  if (!fs.existsSync(p)) {
    return { path: p, exists: false, rules: [] };
  }
  try {
    return { path: p, exists: true, rules: parseRulesYaml(fs.readFileSync(p, 'utf8')) };
  } catch (e) {
    return { path: p, exists: true, rules: [], error: (e as Error).message };
  }
}

export function writeRulesFile(p: string, rules: TaintRule[]) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    rulesToYaml(rules, "Taint rules for clang's taint checker (its Config option), written by CSA Inspector.\nA propagation without SrcArgs is a source; -1 is the return value."),
  );
}

/** A name as the panel shows it, `ns::f`, split into clang's Scope and Name. */
export function splitQualified(callee: string): { name: string; scope?: string } {
  const s = callee.replace(/\s+/g, '').replace(/\(.*$/, '');
  const i = s.lastIndexOf('::');
  if (i < 0) {
    return { name: s };
  }
  const scope = s.slice(0, i).replace(/^::/, '');
  return scope ? { name: s.slice(i + 2), scope } : { name: s.slice(i + 2) };
}
