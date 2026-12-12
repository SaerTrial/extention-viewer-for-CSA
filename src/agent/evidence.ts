// What the Agent tab draws for a step: the graph of a call graph step, of a
// cross-procedure CFG step and of a taint graph step, as dot the page lays out
// with Graphviz. The other steps are tables the page draws itself. No vscode import.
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

/** The colour of the taint: its path from step to step. */
export const TAINT = '#d92d20';

/** A taint step's colours (background, text and border) and the word for its kind. */
export const TAINT_STEP_STYLE: Record<string, { bg: string; fg: string; word: string; does: string }> = {
  source: { bg: '#fee4e2', fg: '#b42318', word: 'source', does: 'taints' },
  propagation: { bg: '#fef0c7', fg: '#b54708', word: 'propagation', does: 'taints' },
  filter: { bg: '#dcfae6', fg: '#067647', word: 'sanitizer', does: 'cleans' },
  sink: { bg: '#fee4e2', fg: '#b42318', word: 'sink', does: 'tainted:' },
  stop: { bg: '#f2f4f7', fg: '#667085', word: 'not carried', does: 'untainted:' },
};
const GREY = '#98a2b3';
const plainName = (name: string) => name.replace(/\(.*$/, '');

type TaintGraph = Extract<StepData, { kind: 'taint_graph' }>;

/** A taint step: its number and kind, where it is, the statement, and what it does to which value. */
function stepNode(i: number, s: TaintGraph['steps'][number]): string {
  const st = TAINT_STEP_STYLE[s.kind] ?? TAINT_STEP_STYLE.stop;
  const where = [s.loc, s.block !== undefined ? `B${s.block}` : ''].filter(Boolean).join(' · ');
  const small = (text: string, color = '#667085') => `<FONT COLOR="${color}" POINT-SIZE="9">${h(text)}</FONT>`;
  const rows = [
    `<TR><TD ALIGN="LEFT"><FONT COLOR="${st.fg}"><B>${i + 1} · ${h(st.word)}</B></FONT>${where ? '  ' + small(where) : ''}</TD></TR>`,
    `<TR><TD ALIGN="LEFT">${h(clip(s.stmt, 44))}</TD></TR>`,
  ];
  if (s.values.length) {
    rows.push(`<TR><TD ALIGN="LEFT"><FONT COLOR="${st.fg}">${h(`${st.does} ${clip(s.values.join(', '), 40)}`)}</FONT></TD></TR>`);
  }
  if (s.message) {
    rows.push(`<TR><TD ALIGN="LEFT">${small(clip(s.message, 52), '#475467')}</TD></TR>`);
  }
  if (s.note) {
    rows.push(`<TR><TD ALIGN="LEFT">${small(clip(s.note, 60))}</TD></TR>`);
  }
  return `s${i} [id="ag-tg-s${i}",label=<<TABLE BORDER="1" COLOR="${st.fg}" BGCOLOR="${st.bg}" CELLBORDER="0" CELLSPACING="0" CELLPADDING="3" STYLE="rounded">${rows.join('')}</TABLE>>];`;
}

/** What a function is in the graph: "lookup_row", "row_of · inlined by CTU"; the call too when it was inlined at two ("to_int · inlined at to_int(a)"). */
function fnTitle(d: TaintGraph, fi: number): string {
  const f = d.functions[fi];
  const twice = d.functions.filter((g) => g.name === f.name).length > 1;
  return fi ? `${plainName(f.name)} · inlined${f.foreign ? ' by CTU' : ''}${twice && f.call ? ` at ${clip(f.call, 30)}` : ''}` : plainName(f.name);
}

/**
 * The taint propagation graph: a node per taint step, with its statement and
 * what it does to which value, and the taint going from step to step. The
 * steps are in a box per file, and in a dashed box per function when a file has
 * several, so a function from another file is in a box of its own. A function
 * the taint goes through without a step of its own (inlined, and its result
 * keeps the tainted symbol) is a node between the steps around its call.
 */
export function taintGraphDot(d: TaintGraph): string {
  const out = [
    'digraph TaintGraph {',
    `  graph [${FONT},nodesep=0.35,ranksep=0.4,newrank=true];`,
    `  node [shape=plaintext,${FONT}];`,
    `  edge [${FONT},color="${TAINT}",penwidth=1.6,arrowsize=0.8];`,
  ];
  const at = new Map(d.steps.map((s, i) => [s.id, i]));
  const withSteps = new Set(d.steps.map((s) => s.fn));
  // The functions the taint goes through with no step of their own: a node for the call.
  const passes = d.functions.map((f, fi) => (fi && f.onPath && f.call && !withSteps.has(fi) ? fi : -1)).filter((fi) => fi >= 0);
  const drawn = (fi: number) => withSteps.has(fi) || passes.includes(fi);
  const nodesOf = (fi: number) => [
    ...d.steps.flatMap((s, i) => (s.fn === fi ? [stepNode(i, s)] : [])),
    ...(passes.includes(fi)
      ? [
          `f${fi} [id="ag-tg-f${fi}",label=<<TABLE BORDER="1" COLOR="${TAINT}" BGCOLOR="white" CELLBORDER="0" CELLSPACING="0" CELLPADDING="3" STYLE="rounded">` +
            `<TR><TD ALIGN="LEFT"><B>${h(clip(d.functions[fi].call!, 44))}</B></TD></TR>` +
            `<TR><TD ALIGN="LEFT"><FONT COLOR="#667085" POINT-SIZE="9">the taint goes through it</FONT></TD></TR></TABLE>>];`,
        ]
      : []),
  ];
  const files = [...new Set(d.functions.map((f) => f.file))];
  files.forEach((file, k) => {
    const fns = d.functions.map((f, fi) => (f.file === file && drawn(fi) ? fi : -1)).filter((fi) => fi >= 0);
    if (!fns.length) {
      return;
    }
    const other = k > 0 || d.functions.some((f, fi) => f.file === file && f.foreign && drawn(fi));
    const title = fns.length === 1 ? `${fnTitle(d, fns[0])} · ${file}` : `${file}${other ? ' · another file' : ''}`;
    out.push(`  subgraph cluster_file${k} {`, `    label=${q(title)}; labeljust=l; style="rounded,filled"; color="#9aa6b2"; fillcolor="${other ? '#eef4ff' : '#f4f6f9'}";`);
    for (const fi of fns) {
      if (fns.length > 1) {
        out.push(`    subgraph cluster_fn${fi} {`, `      label=${q(fnTitle(d, fi))}; labeljust=l; style="rounded,dashed"; color="#9aa6b2";`);
        out.push(...nodesOf(fi).map((n) => '      ' + n), '    }');
      } else {
        out.push(...nodesOf(fi).map((n) => '    ' + n));
      }
    }
    out.push('  }');
  });
  // Steps in a function the graph does not draw (past the limit of functions).
  d.steps.forEach((s, i) => {
    if (s.fn < 0 || !d.functions[s.fn]) {
      out.push('  ' + stepNode(i, s));
    }
  });
  // The taint, from each step to the steps it goes on to; through the node of a function it passes on the way.
  const edges: string[] = [];
  const edge = (a: string, b: string, stop: boolean) => edges.push(`  ${a} -> ${b} [id="ag-taint-${edges.length}"${stop ? `,color="${GREY}",style=dashed` : ''}];`);
  const routed = new Set<string>();
  // A function's node is beside the step it takes the taint from: the line goes across into its box, not through the box's title.
  const beside: string[] = [];
  for (const fi of passes) {
    const f = d.functions[fi];
    for (const [i, s] of d.steps.entries()) {
      if (s.fn !== f.parent || !s.stmt.includes(f.call!)) {
        continue;
      }
      const from = s.from.map((x) => at.get(x)).filter((x): x is number => x !== undefined);
      from.forEach((p) => {
        if (!routed.has(`${p}>f${fi}`)) {
          edge(`s${p}`, `f${fi}`, false);
          if (!beside.some((b) => b.includes(` f${fi} `))) {
            beside.push(`  { rank=same; s${p}; f${fi} }`);
          }
        }
        routed.add(`${p}>f${fi}`).add(`${p}>${i}`);
      });
      if (from.length) {
        edge(`f${fi}`, `s${i}`, s.kind === 'stop');
      }
    }
  }
  d.steps.forEach((s, i) => {
    for (const p of s.from.map((x) => at.get(x)).filter((x): x is number => x !== undefined)) {
      if (!routed.has(`${p}>${i}`)) {
        edge(`s${p}`, `s${i}`, s.kind === 'stop');
      }
    }
  });
  out.push(...edges, ...beside, '}');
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
  if (d?.kind === 'taint_graph') {
    return { ...s, dot: taintGraphDot(d) };
  }
  return s;
}
