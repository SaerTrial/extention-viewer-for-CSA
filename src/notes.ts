// Analyst notes on graph nodes: CFG blocks, exploded graph nodes and call graph
// functions. They are kept per workspace in `.vscode/csa-inspector-notes.json`, so
// they can be versioned and shared like the options file:
//
// { "version": 1, "notes": [ { "id": "…", "file": "src/main.c", "function": "main",
//     "view": "egraph", "anchor": "39", "fingerprint": "…", "label": "#39",
//     "text": "why is argc > 3 assumed false here?", "created": "…", "updated": "…" } ] }
//
// A note is anchored by the node's id (block id, program point id, function name)
// plus a fingerprint of the node's content, so it is found again when the ids
// shift after an edit or with other analyzer options.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { summarizePoint, type CfgBlock, type CfgFunction, type EGraph, type EGraphNode } from './parsers';

export type NoteView = 'cfg' | 'egraph' | 'callgraph';

export interface Note {
  id: string;
  /** Source file, relative to the workspace folder, with forward slashes. */
  file: string;
  /** Analyzer name of the function; absent for call graph notes, which belong to the TU. */
  function?: string;
  view: NoteView;
  /** cfg: block id; egraph: program point id (the #n of the node); callgraph: function name. */
  anchor: string;
  /** Hash of the node's content when the note was written. */
  fingerprint?: string;
  /** How the node was shown when the note was written ("B3", "#39 PostStmt …", "fill_buffer"). */
  label: string;
  text: string;
  created: string;
  updated: string;
}

/**
 * Where a note's node is in the views now: `exact` (same id, same content),
 * `moved` (same content under another id), `changed` (a CFG block with the same
 * number and other content), `missing` (not in this run), `elsewhere` (another
 * file or function).
 */
export type NoteStatus = 'exact' | 'moved' | 'changed' | 'missing' | 'elsewhere';

export interface NoteState extends Note {
  status: NoteStatus;
  /** The node in the current views: block id, exploded graph node id (Node0x…), or function name. */
  at?: string;
}

export function notesPath(root: string): string {
  return path.join(root, '.vscode', 'csa-inspector-notes.json');
}

export function loadNotes(root: string): Note[] {
  const p = notesPath(root);
  if (!fs.existsSync(p)) {
    return [];
  }
  const data = JSON.parse(fs.readFileSync(p, 'utf8')) as { notes?: Note[] } | Note[];
  const notes = Array.isArray(data) ? data : data.notes ?? [];
  return notes.filter((n) => n && typeof n.text === 'string' && typeof n.file === 'string' && typeof n.view === 'string');
}

export function saveNotes(root: string, notes: Note[]) {
  const p = notesPath(root);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ version: 1, notes }, null, 2) + '\n');
}

const hash = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);

/** A block's elements and terminator, with block numbers taken out of `[B3.2]` references. */
export function cfgBlockFingerprint(b: CfgBlock): string {
  const norm = (s: string) => s.replace(/\[B\d+\.(\d+)\]/g, '[B.$1]');
  return hash([b.isEntry ? 'ENTRY' : b.isExit ? 'EXIT' : 'B', ...b.stmts.map(norm), 'T: ' + norm(b.terminator ?? '')].join('\n'));
}

/**
 * The node's program points without ids, states or source lines, which change
 * between runs. `blockKey` names the blocks of BlockEntrance and Edge points; with
 * the CFG it is the block's fingerprint, so renumbered blocks don't count.
 */
export function egraphNodeFingerprint(n: EGraphNode, blockKey: (id: number) => string = String): string {
  const blk = (id: number | undefined) => (id === undefined ? '' : blockKey(id));
  return hash(
    n.points
      .map((p) => [p.kind, p.stmt_point_kind ?? '', p.stmt_kind ?? '', p.pretty ?? '', blk(p.block_id), blk(p.src_id), blk(p.dst_id)].join('|'))
      .join('\n'),
  );
}

/** The program point id clang gives the node's first point (shown as #n). */
export function egraphNodeAnchor(n: EGraphNode): string | undefined {
  const id = n.points.find((p) => p.node_id !== undefined)?.node_id;
  return id === undefined ? undefined : String(id);
}

export interface NoteContext {
  /** The file of the current views, relative to the workspace folder. */
  file: string;
  functionName?: string;
  cfg?: CfgFunction;
  egraph?: EGraph;
  /** Function names in the TU's call graph. */
  callGraph?: string[];
}

/** Fingerprints of the views, computed once per context. */
interface Index {
  blocks: { block: CfgBlock; fp: string }[];
  nodes: { node: EGraphNode; anchor?: string; fp: string }[];
}
const indexes = new WeakMap<NoteContext, Index>();

function indexOf(ctx: NoteContext): Index {
  let idx = indexes.get(ctx);
  if (!idx) {
    const blocks = (ctx.cfg?.blocks ?? []).map((block) => ({ block, fp: cfgBlockFingerprint(block) }));
    const byId = new Map(blocks.map((b) => [b.block.id, b.fp]));
    const blockKey = (id: number) => byId.get(id) ?? 'B' + id;
    const nodes = (ctx.egraph?.nodes ?? []).map((node) => ({ node, anchor: egraphNodeAnchor(node), fp: egraphNodeFingerprint(node, blockKey) }));
    idx = { blocks, nodes };
    indexes.set(ctx, idx);
  }
  return idx;
}

/** Of the candidates with the right content, the one whose id is closest to the old one. */
function closest<T>(cands: T[], idOf: (c: T) => number, want: number): T | undefined {
  let best: T | undefined;
  for (const c of cands) {
    if (!best || Math.abs(idOf(c) - want) < Math.abs(idOf(best) - want)) {
      best = c;
    }
  }
  return best;
}

export function resolveNote(note: Note, ctx: NoteContext): NoteState {
  if (note.file !== ctx.file) {
    return { ...note, status: 'elsewhere' };
  }
  if (note.view === 'callgraph') {
    return ctx.callGraph?.includes(note.anchor) ? { ...note, status: 'exact', at: note.anchor } : { ...note, status: 'missing' };
  }
  if (note.function !== ctx.functionName) {
    return { ...note, status: 'elsewhere' };
  }
  const idx = indexOf(ctx);
  if (note.view === 'cfg') {
    // A block number is a place in the function: same number, other content is the same block edited.
    const same = idx.blocks.find((b) => String(b.block.id) === note.anchor);
    if (same && (!note.fingerprint || same.fp === note.fingerprint)) {
      return { ...note, status: 'exact', at: String(same.block.id) };
    }
    const moved = closest(idx.blocks.filter((b) => b.fp === note.fingerprint), (b) => b.block.id, Number(note.anchor));
    if (moved) {
      return { ...note, status: 'moved', at: String(moved.block.id) };
    }
    return same ? { ...note, status: 'changed', at: String(same.block.id) } : { ...note, status: 'missing' };
  }
  // Exploded graph node ids only count nodes as they are created, so a node with
  // the old id and other content is another node: without the content, it is gone.
  const same = idx.nodes.find((n) => n.anchor === note.anchor);
  if (same && (!note.fingerprint || same.fp === note.fingerprint)) {
    return { ...note, status: 'exact', at: same.node.id };
  }
  const moved = closest(idx.nodes.filter((n) => n.fp === note.fingerprint), (n) => Number(n.anchor ?? Infinity), Number(note.anchor));
  return moved ? { ...note, status: 'moved', at: moved.node.id } : { ...note, status: 'missing' };
}

export function resolveNotes(notes: Note[], ctx: NoteContext): NoteState[] {
  return notes.map((n) => resolveNote(n, ctx));
}

/**
 * A new note on a node of the current views. `key` is what the webview selected:
 * a block id, an exploded graph node id (Node0x…) or a function name.
 */
export function newNote(view: NoteView, key: string, text: string, ctx: NoteContext, now = new Date()): Note | undefined {
  const base = { id: crypto.randomBytes(6).toString('hex'), file: ctx.file, view, text, created: now.toISOString(), updated: now.toISOString() };
  if (view === 'callgraph') {
    return { ...base, anchor: key, label: key };
  }
  if (view === 'cfg') {
    const b = ctx.cfg?.blocks.find((x) => String(x.id) === key);
    if (!b) {
      return undefined;
    }
    return { ...base, function: ctx.functionName, anchor: String(b.id), fingerprint: cfgBlockFingerprint(b), label: b.label };
  }
  const entry = indexOf(ctx).nodes.find((x) => x.node.id === key);
  if (!entry || entry.anchor === undefined) {
    return undefined;
  }
  const { node, anchor, fp } = entry;
  const last = node.points[node.points.length - 1];
  return {
    ...base,
    function: ctx.functionName,
    anchor,
    fingerprint: fp,
    // The node's last point, as the graph shows it.
    label: `#${anchor}${last ? ' ' + summarizePoint(last) : ''}`,
  };
}
