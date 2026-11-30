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
    return JSON.parse(fs.readFileSync(p, 'utf8')) as OptionsFile;
  } catch (e) {
    throw new Error(`Could not parse ${p}: ${(e as Error).message}`);
  }
}

export function saveOptions(workspaceRoot: string, opts: OptionsFile) {
  const p = optionsPath(workspaceRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(opts, null, 2) + '\n');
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

/** Render analyzer-config as cc1 flags, dropping empty values (empty = "use clang's default"). */
export function analyzerConfigFlags(cfg: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(cfg)) {
    if (v === undefined || v === null || String(v).trim() === '') {
      continue;
    }
    out.push('-analyzer-config', `${k}=${String(v).trim()}`);
  }
  return out;
}

export interface AnalyzerConfigOption {
  name: string;
  type: string; // bool, string, unsigned, int, ...
  description: string;
  defaultValue?: string;
}

/** Parse `clang -cc1 -analyzer-config-help`, so the UI matches the user's clang. */
export function parseAnalyzerConfigHelp(text: string): AnalyzerConfigOption[] {
  const out: AnalyzerConfigOption[] = [];
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^OPTIONS:/.test(l));
  let cur: { name: string; body: string[] } | undefined;
  const flush = () => {
    if (!cur) {
      return;
    }
    const body = cur.body.join(' ').replace(/\s+/g, ' ').trim();
    const t = /^\((\w+)\)\s*(.*)$/.exec(body);
    const desc = t ? t[2] : body;
    const def = /\(default: (.*)\)\s*$/.exec(desc);
    out.push({
      name: cur.name,
      type: t ? t[1] : 'string',
      description: def ? desc.slice(0, def.index).trim() : desc,
      defaultValue: def ? def[1].replace(/^"(.*)"$/, '$1') : undefined,
    });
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

/** Options shown at the top of the options UI because they are the usual knobs. */
export const FEATURED_OPTIONS = [
  'mode',
  'ipa',
  'max-inlinable-size',
  'ipa-always-inline-size',
  'max-times-inline-large',
  'min-cfg-size-treat-functions-as-large',
  'c++-inlining',
  'max-nodes',
  'exploration_strategy',
  'unroll-loops',
  'widen-loops',
  'experimental-enable-naive-ctu-analysis',
  'ctu-dir',
  'ctu-index-name',
  'ctu-import-threshold',
  'ctu-import-cpp-threshold',
  'ctu-max-nodes-pct',
  'ctu-max-nodes-min',
  'ctu-phase1-inlining',
  'display-ctu-progress',
];
