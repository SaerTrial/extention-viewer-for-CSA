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

/** How the blocks a step marks look: the colour of their border, rows added under their statements, and whether their edges take the colour. */
interface Marks {
  color: string;
  rows?: Map<number, string[]>;
  edges: boolean;
}

function blockNode(prefix: string, b: CompactBlock, hot: boolean, marks: Marks): string {
  const head = b.entry ? `B${b.id} ENTRY` : b.exit ? `B${b.id} EXIT` : `B${b.id}`;
  const rows = [`<TR><TD ALIGN="LEFT"><B>${h(head)}</B></TD></TR>`];
  for (const r of b.rows) {
    rows.push(`<TR><TD ALIGN="LEFT">${h(r)}</TD></TR>`);
  }
  if (b.more) {
    rows.push(`<TR><TD ALIGN="LEFT"><FONT COLOR="#777777">… ${b.more} more</FONT></TD></TR>`);
  }
  rows.push(...(marks.rows?.get(b.id) ?? []));
  const border = hot ? `BORDER="2" COLOR="${marks.color}"` : 'BORDER="1" COLOR="#555555"';
  return `    ${prefix}B${b.id} [id="ag-${prefix}-B${b.id}",label=<<TABLE ${border} CELLBORDER="0" CELLSPACING="0" CELLPADDING="3" BGCOLOR="white">${rows.join('')}</TABLE>>];`;
}

function cluster(out: string[], prefix: string, title: string, cfg: CfgFunction, hot: number[], marks: Marks = { color: BLUE, edges: true }): CompactBlock[] {
  const blocks = compactCfg(cfg);
  out.push(`  subgraph cluster_${prefix} {`);
  out.push(`    label=${q(title)}; labeljust=l; style="rounded,filled"; color="#9aa6b2"; fillcolor="#f4f6f9";`);
  for (const b of blocks) {
    out.push(blockNode(prefix, b, hot.includes(b.id), marks));
  }
  for (const b of blocks) {
    for (const s of b.succs) {
      const hl = marks.edges && (hot.includes(b.id) || hot.includes(s));
      out.push(`    ${prefix}B${b.id} -> ${prefix}B${s} [id="ag-${prefix}-e${b.id}-${s}"${hl ? `,color="${marks.color}"` : ''}];`);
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

/** The colour of the taint: its path, and the blocks it is in. */
export const TAINT = '#d92d20';

/** A taint step's row in its block: background, text colour and the word for its kind. */
export const TAINT_STEP_STYLE: Record<string, { bg: string; fg: string; word: string }> = {
  source: { bg: '#fee4e2', fg: '#b42318', word: 'source' },
  propagation: { bg: '#fef0c7', fg: '#b54708', word: 'propagation' },
  filter: { bg: '#dcfae6', fg: '#067647', word: 'sanitizer' },
  sink: { bg: '#fee4e2', fg: '#b42318', word: 'sink' },
  stop: { bg: '#f2f4f7', fg: '#667085', word: 'not carried' },
};

/**
 * The taint propagation graph: the CFG of the analyzed function and of each
 * function inlined on the way, the call and the return between them, each taint
 * step as a row of its block, and the taint going from step to step.
 */
export function taintGraphDot(d: Extract<StepData, { kind: 'taint_graph' }>): string {
  const out = [
    'digraph TaintGraph {',
    `  graph [${FONT},nodesep=0.3,ranksep=0.35,newrank=true];`,
    `  node [shape=plaintext,${FONT}];`,
    `  edge [${FONT},color="#666666",arrowsize=0.7];`,
  ];
  const num = new Map(d.steps.map((s, i) => [s.id, i + 1]));
  const drawn = d.steps.filter((s) => s.fn >= 0 && s.block !== undefined && d.functions[s.fn]?.cfg);
  const blocksOf = new Map<number, CompactBlock[]>();
  d.functions.forEach((f, fi) => {
    const prefix = `f${fi}`;
    const title = `${f.name} · ${f.file}${fi ? ` · inlined${f.foreign ? ' by CTU' : ''}${f.call ? ` at ${clip(f.call, 30)}` : ''}` : ''}`;
    if (!f.cfg) {
      out.push(`  subgraph cluster_${prefix} {`, `    label=${q(title)}; labeljust=l; style="rounded,dashed"; color="#9aa6b2";`);
      out.push(`    ${prefix}none [id="ag-${prefix}-none",shape=box,style=dashed,color="#999999",fontcolor="#666666",label=${q(clip(`No CFG: ${f.error ?? 'clang printed none'}`, 60))}];`, '  }');
      return;
    }
    const rows = new Map<number, string[]>();
    for (const s of drawn.filter((x) => x.fn === fi)) {
      const st = TAINT_STEP_STYLE[s.kind] ?? TAINT_STEP_STYLE.stop;
      const what = !s.values.length ? '' : ` → ${s.kind === 'stop' ? 'untainted: ' : ''}${clip(s.values.join(', '), 28)}`;
      const row = `<TR><TD ALIGN="LEFT" BGCOLOR="${st.bg}"><FONT COLOR="${st.fg}"><B>${num.get(s.id)} · ${h(st.word)}</B> ${h(clip(s.stmt, 40))}${h(what)}</FONT></TD></TR>`;
      rows.set(s.block!, [...(rows.get(s.block!) ?? []), row]);
    }
    blocksOf.set(fi, cluster(out, prefix, title, f.cfg, [...rows.keys()], { color: TAINT, rows, edges: false }));
  });
  // The calls: from the blocks of the caller where the call is to the entry of the callee, and back from its exit.
  d.functions.forEach((f, fi) => {
    if (!fi || f.parent === undefined || !d.functions[f.parent]?.cfg) {
      return;
    }
    const blocks = blocksOf.get(fi);
    const entry = blocks ? `f${fi}B${blocks.find((b) => b.entry)?.id}` : `f${fi}none`;
    const exit = blocks ? `f${fi}B${blocks.find((b) => b.exit)?.id}` : undefined;
    const color = f.onPath ? TAINT : BLUE;
    f.callBlocks.forEach((c, i) => {
      out.push(`  f${f.parent}B${c} -> ${entry} [id="ag-call-${fi}-${c}",style=dashed,color="${color}",constraint=false];`);
      if (!i) {
        out.push(`  { rank=same; f${f.parent}B${c}; ${entry}; }`);
      }
      if (exit) {
        out.push(`  ${exit} -> f${f.parent}B${c} [id="ag-return-${fi}-${c}",style=dashed,color="${color}",constraint=false];`);
      }
    });
  });
  // The taint, from the block of each step to the blocks of the steps it goes on to.
  const edges = new Map<string, { from: string; to: string; what: Set<string> }>();
  const byId = new Map(drawn.map((s) => [s.id, s]));
  for (const s of drawn) {
    for (const p of s.from.map((x) => byId.get(x)).filter((x) => !!x)) {
      const a = `f${p!.fn}B${p!.block}`;
      const b = `f${s.fn}B${s.block}`;
      if (a === b) {
        continue;
      }
      const e = edges.get(`${a}>${b}`) ?? { from: a, to: b, what: new Set<string>() };
      p!.values.forEach((v) => e.what.add(v));
      edges.set(`${a}>${b}`, e);
    }
  }
  [...edges.values()].forEach((e, i) => {
    const label = clip([...e.what].join(', '), 28);
    out.push(`  ${e.from} -> ${e.to} [id="ag-taint-${i}",color="${TAINT}",fontcolor="${TAINT}",penwidth=2,constraint=false${label ? `,label=${q(label)}` : ''}];`);
  });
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
  if (d?.kind === 'taint_graph') {
    return { ...s, dot: taintGraphDot(d) };
  }
  return s;
}
