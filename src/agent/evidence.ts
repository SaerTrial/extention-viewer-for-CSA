// What the Agent tab draws for a step: the graph of a call graph step and of a
// cross-procedure CFG step, as dot the page lays out with Graphviz. The other
// steps are tables the page draws itself. No vscode import.
import { FONT, h, q } from '../dot';
import { ANNOTATION, MARKER, REF } from '../liveness';
import type { CfgFunction } from '../parsers';
import type { AgentStep, CallRow, StepData } from './tools';

/** A step with what the page draws for it. */
export interface AgentStepView extends AgentStep {
  dot?: string;
}

/** A CFG block as the Agent tab shows it: its statements as source, not clang's numbered elements. */
export interface CompactBlock {
  id: number;
  label: string;
  entry: boolean;
  exit: boolean;
  rows: string[];
  /** Rows left out to keep the block small. */
  more: number;
  succs: number[];
}

const clip = (s: string, width: number) => (s.length > width ? s.slice(0, width - 1) + '…' : s);

/**
 * The blocks of a CFG with their statements spelled as source: each element's
 * references ([B4.2]) replaced by what they refer to, implicit casts passed
 * through. A block shows its statements, the values no other element of the
 * block takes (atoi(s) in the arm of a ?:), and its terminator; a value a later
 * statement of the block spells out again is left out.
 */
export function compactCfg(cfg: CfgFunction, maxRows = 6, width = 56): CompactBlock[] {
  const bodies = new Map<string, string>();
  const elems = new Map<number, { key: string; raw: string; body: string }[]>();
  for (const b of cfg.blocks) {
    const list: { key: string; raw: string; body: string }[] = [];
    for (const s of b.stmts) {
      const m = /^(\d+):\s?(.*)$/s.exec(s);
      if (!m) {
        continue;
      }
      const text = m[2];
      const a = ANNOTATION.exec(text);
      const body = (a ? text.slice(0, a.index) : text).trim();
      const key = `${b.id}.${m[1]}`;
      bodies.set(key, body);
      list.push({ key, raw: text, body });
    }
    elems.set(b.id, list);
  }
  const memo = new Map<string, string>();
  const expand = (s: string, depth = 0): string =>
    s.replace(REF, (whole, blk: string, idx: string) => {
      const key = `${blk}.${idx}`;
      const known = memo.get(key);
      if (known !== undefined) {
        return known;
      }
      const body = bodies.get(key);
      const text = body === undefined || depth > 16 ? whole : expand(body, depth + 1);
      memo.set(key, text);
      return text;
    });
  return cfg.blocks.map((b) => {
    const own = elems.get(b.id) ?? [];
    const used = new Set<string>();
    for (const e of own) {
      for (const m of e.body.matchAll(REF)) {
        used.add(`${m[1]}.${m[2]}`);
      }
    }
    for (const m of (b.terminator ?? '').matchAll(REF)) {
      used.add(`${m[1]}.${m[2]}`);
    }
    // Scope and lifetime markers say nothing about the code; destructors do.
    let rows = own.filter((e) => !used.has(e.key) && !(MARKER.test(e.raw) && !/destructor\)$/.test(e.raw))).map((e) => expand(e.body).replace(/\s+/g, ' '));
    rows = rows.filter((r, i) => !rows.slice(i + 1).some((later) => later.includes(r)));
    if (b.terminator) {
      rows.push('T: ' + expand(b.terminator).replace(/\s+/g, ' '));
    }
    const shown = rows.length > maxRows ? [...rows.slice(0, maxRows - 1), rows[rows.length - 1]] : rows;
    return {
      id: b.id,
      label: b.label,
      entry: b.isEntry,
      exit: b.isExit,
      rows: shown.map((r) => clip(r, width)),
      more: rows.length - shown.length,
      succs: b.succs.filter((s): s is number => s !== null),
    };
  });
}

const BLUE = '#1e6fd9';

function blockNode(prefix: string, b: CompactBlock, hot: boolean): string {
  const head = b.entry ? `B${b.id} ENTRY` : b.exit ? `B${b.id} EXIT` : `B${b.id}`;
  const rows = [`<TR><TD ALIGN="LEFT"><B>${h(head)}</B></TD></TR>`];
  for (const r of b.rows) {
    rows.push(`<TR><TD ALIGN="LEFT">${h(r)}</TD></TR>`);
  }
  if (b.more) {
    rows.push(`<TR><TD ALIGN="LEFT"><FONT COLOR="#777777">… ${b.more} more</FONT></TD></TR>`);
  }
  const border = hot ? `BORDER="2" COLOR="${BLUE}"` : 'BORDER="1" COLOR="#555555"';
  return `    ${prefix}B${b.id} [id="ag-${prefix}-B${b.id}",label=<<TABLE ${border} CELLBORDER="0" CELLSPACING="0" CELLPADDING="3" BGCOLOR="white">${rows.join('')}</TABLE>>];`;
}

function cluster(out: string[], prefix: string, title: string, cfg: CfgFunction, hot: number[]): CompactBlock[] {
  const blocks = compactCfg(cfg);
  out.push(`  subgraph cluster_${prefix} {`);
  out.push(`    label=${q(title)}; labeljust=l; style="rounded,filled"; color="#9aa6b2"; fillcolor="#f4f6f9";`);
  for (const b of blocks) {
    out.push(blockNode(prefix, b, hot.includes(b.id)));
  }
  for (const b of blocks) {
    for (const s of b.succs) {
      const hl = hot.includes(b.id) || hot.includes(s);
      out.push(`    ${prefix}B${b.id} -> ${prefix}B${s} [id="ag-${prefix}-e${b.id}-${s}"${hl ? `,color="${BLUE}"` : ''}];`);
    }
  }
  out.push('  }');
  return blocks;
}

/** The caller's CFG and the callee's side by side, with the call and the return between them. */
export function crossCfgDot(d: Extract<StepData, { kind: 'cross_cfg' }>): string {
  const out = [
    'digraph CrossCFG {',
    `  graph [${FONT},nodesep=0.3,ranksep=0.35,newrank=true];`,
    `  node [shape=plaintext,${FONT}];`,
    `  edge [${FONT},color="#666666",arrowsize=0.7];`,
  ];
  cluster(out, 'a', `${d.caller.name} · ${d.caller.file}`, d.caller.cfg, d.callBlocks);
  const callee = cluster(out, 'b', `${d.callee.name} · ${d.callee.file}`, d.callee.cfg, []);
  const entry = callee.find((b) => b.entry);
  const exit = callee.find((b) => b.exit);
  for (const c of d.callBlocks) {
    if (entry) {
      out.push(`  aB${c} -> bB${entry.id} [id="ag-call-${c}",style=dashed,color="${BLUE}",constraint=false];`);
      // The callee's entry beside the call: the call goes across, not up.
      out.push(`  { rank=same; aB${c}; bB${entry.id}; }`);
    }
    if (exit) {
      out.push(`  bB${exit.id} -> aB${c} [id="ag-return-${c}",style=dashed,color="${BLUE}",constraint=false];`);
    }
  }
  out.push('}');
  return out.join('\n');
}

const MAX_NEIGHBOURS = 30;

function calleeStyle(c: CallRow): string {
  switch (c.how) {
    case 'other-file':
      return `style="rounded,filled",fillcolor="#e3eefc",color="${BLUE}"`;
    case 'no body':
      return 'style="rounded,dashed",color="#999999",fontcolor="#666666"';
    case 'ambiguous':
      return 'style="rounded,filled",fillcolor="#fff1d6",color="#d08a00"';
    default:
      return 'style="rounded"';
  }
}

function calleeNote(c: CallRow, ownFile: string): string {
  switch (c.how) {
    case 'other-file':
      return c.file ?? 'another file';
    case 'no body':
      return 'no body';
    case 'ambiguous':
      return `${c.candidates?.length ?? 'several'} candidates`;
    default:
      return c.file && c.file !== ownFile ? c.file : '';
  }
}

const twoLines = (name: string, note: string) => `<${h(clip(name, 40))}${note ? `<BR/><FONT POINT-SIZE="9" COLOR="#666666">${h(clip(note, 40))}</FONT>` : ''}>`;

/** A function, its callers on the left and its callees on the right, each callee styled by where its body is. */
export function callGraphDot(d: Extract<StepData, { kind: 'call_graph' }>): string {
  const out = [
    'digraph AgentCallGraph {',
    `  graph [rankdir=LR,${FONT},nodesep=0.15,ranksep=0.6];`,
    `  node [shape=box,${FONT}];`,
    `  edge [color="#666666",arrowsize=0.7];`,
    `  fn [id="ag-cg-fn",style="rounded,filled",fillcolor="#ffe08a",label=${twoLines(d.fn.name, d.fn.file)}];`,
  ];
  d.callers.slice(0, MAX_NEIGHBOURS).forEach((c, i) => {
    out.push(`  in${i} [id="ag-cg-in-${i}",style="rounded",label=${twoLines(c.name, c.file ?? '')}];`);
    out.push(`  in${i} -> fn;`);
  });
  if (d.callers.length > MAX_NEIGHBOURS) {
    out.push(`  inMore [shape=plaintext,label=${q(`+${d.callers.length - MAX_NEIGHBOURS} more callers`)}];`, '  inMore -> fn [style=invis];');
  }
  d.callees.slice(0, MAX_NEIGHBOURS).forEach((c, i) => {
    out.push(`  out${i} [id="ag-cg-out-${i}",${calleeStyle(c)},label=${twoLines(c.name, calleeNote(c, d.fn.file))}];`);
    out.push(`  fn -> out${i}${c.how === 'no body' ? ' [style=dashed]' : ''};`);
  });
  if (d.callees.length > MAX_NEIGHBOURS) {
    out.push(`  outMore [shape=plaintext,label=${q(`+${d.callees.length - MAX_NEIGHBOURS} more callees`)}];`, '  fn -> outMore [style=invis];');
  }
  out.push('}');
  return out.join('\n');
}

export function stepView(s: AgentStep): AgentStepView {
  const d = s.data;
  if (d?.kind === 'call_graph') {
    return { ...s, dot: callGraphDot(d) };
  }
  if (d?.kind === 'cross_cfg') {
    return { ...s, dot: crossCfgDot(d) };
  }
  return s;
}
