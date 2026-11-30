// Parsers for the textual output of the Clang Static Analyzer debug checkers.
// Formats were checked against clang 18. Older/newer clang versions may differ
// slightly; every parser is tolerant and keeps unknown lines out of the result
// instead of throwing.

export interface CfgBlock {
  id: number;
  label: string; // e.g. "B4", "B5 (ENTRY)"
  isEntry: boolean;
  isExit: boolean;
  stmts: string[]; // "1: a", "2: [B4.1] ..." (numbered elements)
  terminator?: string; // text after "T:"
  preds: number[];
  succs: (number | null)[]; // null = unreachable successor ("NULL")
}

export interface CfgFunction {
  signature: string;
  blocks: CfgBlock[];
}

/** Parse `debug.DumpCFG` output. One TU may contain several functions. */
export function parseCfgDump(text: string): CfgFunction[] {
  const fns: CfgFunction[] = [];
  let fn: CfgFunction | undefined;
  let blk: CfgBlock | undefined;
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line) {
      continue;
    }
    const blockHdr = /^ \[B(\d+)( \((ENTRY|EXIT)\))?\]/.exec(line);
    if (blockHdr) {
      if (!fn) {
        fn = { signature: '<unknown>', blocks: [] };
        fns.push(fn);
      }
      blk = {
        id: Number(blockHdr[1]),
        label: `B${blockHdr[1]}${blockHdr[2] ?? ''}`,
        isEntry: blockHdr[3] === 'ENTRY',
        isExit: blockHdr[3] === 'EXIT',
        stmts: [],
        preds: [],
        succs: [],
      };
      fn.blocks.push(blk);
      continue;
    }
    // A function header is any non-indented line (the pretty-printed decl).
    if (!/^\s/.test(line)) {
      fn = { signature: line.trim(), blocks: [] };
      fns.push(fn);
      blk = undefined;
      continue;
    }
    if (!blk) {
      continue;
    }
    const t = line.trim();
    const preds = /^Preds \(\d+\):(.*)$/.exec(t);
    if (preds) {
      blk.preds = parseBlockList(preds[1]).filter((x): x is number => x !== null);
      continue;
    }
    const succs = /^Succs \(\d+\):(.*)$/.exec(t);
    if (succs) {
      blk.succs = parseBlockList(succs[1]);
      continue;
    }
    const term = /^T: (.*)$/.exec(t);
    if (term) {
      blk.terminator = term[1];
      continue;
    }
    if (/^\d+: /.test(t)) {
      blk.stmts.push(t);
      continue;
    }
    // Continuation of a multi-line statement (e.g. a pretty-printed lambda).
    if (blk.stmts.length) {
      blk.stmts[blk.stmts.length - 1] += ' ' + t;
    }
  }
  return fns.filter((f) => f.blocks.length > 0);
}

function parseBlockList(s: string): (number | null)[] {
  return s
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => {
      // "B3", "NULL", or "B3(Unreachable)" style tokens.
      const m = /^B(\d+)/.exec(tok);
      return m ? Number(m[1]) : null;
    });
}

export interface CallGraphEdge {
  caller: string;
  callee: string;
}

/** Parse `debug.DumpCallGraph` output. */
export function parseCallGraphDump(text: string): { nodes: string[]; edges: CallGraphEdge[] } {
  const nodes = new Set<string>();
  const edges: CallGraphEdge[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*Function: (.+?) calls:(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    const caller = m[1].trim();
    nodes.add(caller);
    for (const callee of m[2].trim().split(/\s+/).filter(Boolean)) {
      nodes.add(callee);
      edges.push({ caller, callee });
    }
  }
  return { nodes: [...nodes], edges };
}

export interface LivenessEntry {
  block: number;
  items: { name: string; loc?: string }[];
}

/**
 * Parse `debug.DumpLiveVars` / `debug.DumpLiveExprs` output. Returns one list
 * per function, because the checker prints one section per analyzed body and
 * restarts block numbering each time.
 */
export function parseLivenessDump(text: string): LivenessEntry[][] {
  const out: LivenessEntry[][] = [];
  let cur: LivenessEntry[] | undefined;
  let entry: LivenessEntry | undefined;
  for (const line of text.split(/\r?\n/)) {
    const hdr = /^\[ B(\d+) \(live (?:variables|expressions) at block exit\) \]/.exec(line);
    if (hdr) {
      const block = Number(hdr[1]);
      // Block numbering is descending-sorted per function starting at B0;
      // a B0 header (or a smaller id than the last one) starts a new function.
      if (!cur || (entry && block <= entry.block)) {
        cur = [];
        out.push(cur);
      }
      entry = { block, items: [] };
      cur.push(entry);
      continue;
    }
    if (!entry || !line.trim()) {
      continue;
    }
    const v = /^\s*(.+?) <(.+)>\s*$/.exec(line);
    if (v) {
      entry.items.push({ name: v[1], loc: v[2] });
    } else {
      entry.items.push({ name: line.trim() });
    }
  }
  return out;
}

export interface TreePairs {
  title: string;
  pairs: [number, number][];
}

/**
 * Parse `debug.DumpDominators`, `debug.DumpPostDominators` and
 * `debug.DumpControlDependencies` output: a header line followed by "(a,b)" pairs.
 */
export function parsePairsDump(text: string): TreePairs[] {
  const out: TreePairs[] = [];
  let cur: TreePairs | undefined;
  for (const line of text.split(/\r?\n/)) {
    const pair = /^\((\d+),(\d+)\)\s*$/.exec(line.trim());
    if (pair) {
      if (!cur) {
        cur = { title: '', pairs: [] };
        out.push(cur);
      }
      cur.pairs.push([Number(pair[1]), Number(pair[2])]);
    } else if (/\(Node#/.test(line) || /:\s*$/.test(line)) {
      // e.g. "Immediate dominance tree (Node#,IDom#):"; other chatter is ignored.
      cur = { title: line.trim(), pairs: [] };
      out.push(cur);
    }
  }
  return out;
}

export interface Diagnostic {
  file: string;
  line: number;
  column: number;
  severity: string;
  message: string;
  checker?: string;
}

/** Parse clang's textual diagnostics (used for debug.ExprInspection etc.). */
export function parseClangDiagnostics(text: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const re = /^(.*?):(\d+):(\d+): (warning|error|note|remark): (.*?)(?: \[([\w.,-]+)\])?$/;
  for (const line of text.split(/\r?\n/)) {
    const m = re.exec(line);
    if (m) {
      out.push({
        file: m[1],
        line: Number(m[2]),
        column: Number(m[3]),
        severity: m[4],
        message: m[5],
        checker: m[6],
      });
    }
  }
  return out;
}

/** Parse `-analyzer-display-progress` lines into the analyzable function names. */
export function parseAnalyzedFunctions(text: string): string[] {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^ANALYZE \([^)]*\): (.+?) (.+) : [\d.]+ ms$/.exec(line.trim());
    if (m) {
      names.add(m[2]);
    }
  }
  return [...names];
}

// ---------------------------------------------------------------------------
// Exploded graph (`-analyzer-dump-egraph=<file>`, or debug.ViewExplodedGraph)
// ---------------------------------------------------------------------------

export interface ProgramPoint {
  kind: string;
  node_id?: number;
  is_sink?: number;
  has_report?: number;
  stmt_kind?: string;
  stmt_point_kind?: string;
  pretty?: string | null;
  tag?: string | null;
  location?: { line: number; column: number; file: string } | null;
  block_id?: number;
  src_id?: number;
  dst_id?: number;
  [k: string]: unknown;
}

export interface EGraphNode {
  id: string; // "Node0x..."
  stateId?: number;
  points: ProgramPoint[];
  state: unknown; // program_state JSON
  isSink: boolean;
  hasReport: boolean;
  raw?: string; // label text when JSON parsing failed
}

export interface EGraph {
  nodes: EGraphNode[];
  edges: [string, string][];
}

/** Undo the escaping the analyzer applies when writing JSON into a dot record label. */
export function unescapeEGraphLabel(label: string): string {
  let s = label;
  // Record labels are wrapped in "{...}".
  if (s.startsWith('{') && s.endsWith('}')) {
    s = s.slice(1, -1);
  }
  return s
    .replace(/\\l/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/\\([{}<>|"])/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

export function parseExplodedGraphDot(dot: string): EGraph {
  const nodes: EGraphNode[] = [];
  const edges: [string, string][] = [];
  const nodeRe = /^\s*(Node0x[0-9a-fA-F]+) \[(.*)\];\s*$/;
  const edgeRe = /^\s*(Node0x[0-9a-fA-F]+) -> (Node0x[0-9a-fA-F]+)/;
  for (const line of dot.split(/\r?\n/)) {
    const e = edgeRe.exec(line);
    if (e) {
      edges.push([e[1], e[2]]);
      continue;
    }
    const n = nodeRe.exec(line);
    if (!n) {
      continue;
    }
    const attrs = n[2];
    const labelMatch = /label="((?:[^"\\]|\\.)*)"/.exec(attrs);
    const text = labelMatch ? unescapeEGraphLabel(labelMatch[1]) : '';
    let parsed: { state_id?: number; program_points?: ProgramPoint[]; program_state?: unknown } | undefined;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const points = parsed?.program_points ?? [];
    const colorAttr = /color="?(\w+)"?/.exec(attrs)?.[1];
    nodes.push({
      id: n[1],
      stateId: parsed?.state_id,
      points,
      state: parsed?.program_state ?? null,
      isSink: points.some((p) => p.is_sink) || colorAttr === 'red',
      hasReport: points.some((p) => p.has_report),
      raw: parsed ? undefined : text,
    });
  }
  return { nodes, edges };
}

/** One-line summary of a program point for graph labels. */
export function summarizePoint(p: ProgramPoint): string {
  switch (p.kind) {
    case 'Statement': {
      const pretty = (p.pretty ?? '').toString().replace(/\s+/g, ' ');
      const short = pretty.length > 40 ? pretty.slice(0, 37) + '...' : pretty;
      return `${p.stmt_point_kind ?? 'Stmt'} ${p.stmt_kind ?? ''}: ${short}`;
    }
    case 'Edge':
      return `Edge B${p.src_id} -> B${p.dst_id}`;
    case 'BlockEntrance':
      return `BlockEntrance B${p.block_id}`;
    default:
      return String(p.kind);
  }
}
