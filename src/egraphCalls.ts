// Calls in an exploded graph: the stack frame of every node, where each inlined
// call starts, and which calls were evaluated without inlining.
//
// clang's dump gives a CallEnter point neither a callee nor a call site. What it
// does give:
//   - a node's program state prints its stack for the node's first program point
//     ("environment": lctx_id, calling, location of the call site), unless the
//     environment is empty; "constructing_objects" prints the same stack while an
//     object is under construction, which names a constructor that has no
//     expression of its own (an implicit one);
//   - a PostInitializer point with the type of a base class, after that base's
//     constructor has returned;
//   - CallEnter and CallExitEnd points, which push and pop a frame;
//   - the tag "ExprEngine : Conservative eval call" on the point after a call that
//     was not inlined (its result is a fresh symbol, what it could reach is invalidated).
// So frames are followed along the edges and named from the stacks the states
// print. A frame is clang's StackFrameContext: one call site in one caller frame
// (and one loop iteration), whatever path reached it.
import type { EGraph, ProgramPoint } from './parsers';

export interface SourceLoc {
  line: number;
  column: number;
  file: string;
}

export interface EGraphFrame {
  /** Index in `frames`; 0 is the function the analysis started in. */
  id: number;
  parent?: number;
  depth: number;
  /** Qualified name ("geo::Square::per_side"); undefined when no state inside printed its stack. */
  callee?: string;
  /** The call that entered it. */
  call?: { kind: string; text: string; loc?: SourceLoc };
  /** The first statement inside: where the body is. */
  body?: SourceLoc;
  /** The body came from another translation unit's AST (CTU). */
  foreign?: boolean;
  /** Nodes with its CallEnter. */
  enters: string[];
  /** Nodes inside (not counting nested calls). */
  nodes: number;
  /** Some block inside ends in a branch (an Edge point with a terminator). */
  branches?: boolean;
}

/** A call expression (or implicit call) and what the analyzer did with it on the paths of this graph. */
export interface EGraphCallSite {
  key: string;
  /** CallExpr, CXXMemberCallExpr, CXXConstructExpr, CXXNewExpr…, or "destructor" / "implicit call". */
  kind: string;
  /** The expression as clang prints it, or the declaration of an implicit call. */
  text: string;
  loc?: SourceLoc;
  /** The frame it was first seen in. */
  caller: number;
  /** Frames it was inlined as. */
  inlined: number[];
  /** Nodes where it was evaluated conservatively: not inlined. */
  opaque: string[];
  /** Nodes where it finished with neither: modeled by a checker or by the engine itself. */
  modeled: string[];
}

export interface EGraphCalls {
  frames: EGraphFrame[];
  /** Node id → frame: the deepest one among its program points. */
  nodeFrame: Record<string, number>;
  sites: EGraphCallSite[];
  /** CFG blocks of frame 0 that a BlockEntrance or Edge point of a path names. */
  reached: number[];
  /** Edges between blocks of frame 0 some path took. */
  blockEdges: [number, number][];
  /** Node id → the block of frame 0 the path is in at the end of the node. */
  nodeBlock: Record<string, number>;
  /** Node id → the block of the inlined function (a frame other than 0) the path is in at the end of the node, as that function's CFG numbers it. */
  nodeInnerBlock?: Record<string, number>;
  /**
   * Node id → where each of its program points is, for a node whose points are
   * not all in one place: the frame, and the block of that frame's function
   * (as its CFG numbers it). A node dumps a chain of points with one state, so
   * a statement, the edge after it and the next block can share a node; the
   * maps above say where the node ends.
   */
  pointPlaces?: Record<string, EGraphPlace[]>;
}

/** Where a program point is: its frame, and the block of that frame's function. */
export interface EGraphPlace {
  frame: number;
  block?: number;
}

/** Where a node's program point is (the last one when `point` is not given). */
export function placeOf(calls: EGraphCalls, node: string, point?: number): EGraphPlace {
  const at = point === undefined ? undefined : calls.pointPlaces?.[node]?.[point];
  if (at) {
    return at;
  }
  const frame = calls.nodeFrame[node] ?? 0;
  const block = frame === 0 ? calls.nodeBlock[node] : calls.nodeInnerBlock?.[node];
  return block === undefined ? { frame } : { frame, block };
}

export const CONSERVATIVE_TAG = 'ExprEngine : Conservative eval call';
const CALL_STMT = /^(CallExpr|CXXMemberCallExpr|CXXOperatorCallExpr|UserDefinedLiteral|CXXConstructExpr|CXXTemporaryObjectExpr|CXXInheritedCtorInitExpr|ObjCMessageExpr)$/;

interface Frame {
  lctx?: number;
  parent?: Frame;
  /** Set when this frame turned out to be `same` (a stack printed later named it). */
  same?: Frame;
  callee?: string;
  call?: EGraphFrame['call'];
  enters: string[];
  /** The block of the calling frame at the call, when that frame is itself inlined. */
  callerBlock?: number;
}

interface EnvItem {
  lctx_id?: number;
  calling?: string;
  location?: SourceLoc | null;
}

/**
 * The stack a state prints, innermost frame first: with the expression values,
 * or else with one of the lists clang prints per frame in the same way.
 */
function printedStack(state: unknown): EnvItem[] | undefined {
  const s = state as { environment?: { items?: unknown } | null; [key: string]: unknown } | null;
  if (!s) {
    return undefined;
  }
  for (const list of [s.environment?.items, s.constructing_objects, s.index_of_element, s.pending_init_loops, s.pending_destructors]) {
    if (Array.isArray(list) && list.length && typeof (list[0] as EnvItem | null)?.lctx_id === 'number') {
      return list as EnvItem[];
    }
  }
  return undefined;
}

/** "geo::Shape" → "geo::Shape::Shape", "Box<int>" → "Box<int>::Box": the constructor of a class clang printed as a type. */
export function constructorOf(type: string): string | undefined {
  const t = type.replace(/^(?:struct|class)\s+/, '').trim();
  let depth = 0;
  let start = 0;
  let end = t.length;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '<') {
      if (depth++ === 0) {
        end = i;
      }
    } else if (t[i] === '>') {
      depth--;
    } else if (depth === 0 && t.startsWith('::', i)) {
      start = i + 2;
      end = t.length;
    }
  }
  const name = t.slice(start, end);
  return /^[A-Za-z_]\w*$/.test(name) ? `${t}::${name}` : undefined;
}

function find(f: Frame): Frame {
  while (f.same) {
    f = f.same;
  }
  return f;
}

function chain(f: Frame | undefined): Frame[] {
  const out: Frame[] = [];
  for (let x = f && find(f); x; x = x.parent && find(x.parent)) {
    out.unshift(x);
  }
  return out;
}

/** What a point says about the call it belongs to. */
function callRef(p: ProgramPoint | undefined): { key?: string; kind: string; text: string; loc?: SourceLoc } {
  if (!p) {
    return { kind: 'call', text: '' };
  }
  const loc = p.location ?? undefined;
  if (typeof p.decl === 'string') {
    // An implicit call (PreCall / PostCall): a destructor at the end of a scope, of a temporary, of a member.
    return {
      key: `d:${p.decl}@${loc ? `${loc.file}:${loc.line}:${loc.column}` : ''}`,
      kind: /~/.test(p.decl) ? 'destructor' : 'implicit call',
      text: p.decl,
      loc,
    };
  }
  if (p.kind === 'Statement' && p.stmt_id !== undefined) {
    return { key: `s:${String(p.stmt_id)}`, kind: String(p.stmt_kind ?? 'call'), text: String(p.pretty ?? '').replace(/\s+/g, ' '), loc };
  }
  return { kind: 'call', text: '', loc };
}

export interface CallOptions {
  /** Name of the function the analysis started in, when no state prints it. */
  top?: string;
  /** Whether a file's functions were imported from another translation unit (CTU). */
  foreign?: (file: string) => boolean;
}

export function egraphCalls(g: EGraph, opts: CallOptions = {}): EGraphCalls {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const succs = new Map<string, string[]>();
  const hasPred = new Set<string>();
  for (const [a, b] of g.edges) {
    if (!succs.has(a)) {
      succs.set(a, []);
    }
    succs.get(a)!.push(b);
    hasPred.add(b);
  }

  const byLctx = new Map<number, Frame>();
  const top: Frame = { enters: [] };
  /** The frame a printed stack ends in, innermost first as clang prints it. */
  const fromEnv = (items: EnvItem[]): Frame | undefined => {
    let prev: Frame | undefined;
    for (let i = items.length - 1; i >= 0; i--) {
      const id = items[i].lctx_id;
      if (typeof id !== 'number') {
        return undefined;
      }
      let f = byLctx.get(id);
      if (!f) {
        f = { lctx: id, parent: prev, callee: items[i].calling, enters: [] };
        const loc = items[i].location;
        if (loc) {
          f.call = { kind: 'call', text: '', loc };
        }
        byLctx.set(id, f);
      }
      prev = f;
    }
    return prev;
  };
  /** A frame followed along the edges turns out to be the one a state names. */
  const unify = (followed: Frame, named: Frame) => {
    const a = chain(followed);
    const b = chain(named);
    // The bottom of the stack is always the function the analysis started in.
    const n = a.length === b.length ? a.length : 1;
    for (let i = 0; i < n; i++) {
      const x = a[i];
      const y = b[i];
      if (x === y || x.lctx !== undefined) {
        continue;
      }
      x.same = y;
      y.enters.push(...x.enters);
      y.callerBlock ??= x.callerBlock;
      // The CallEnter's own call (expression, kind) says more than the stack's location.
      if (x.call && (!y.call || !y.call.text)) {
        y.call = { ...x.call, loc: x.call.loc ?? y.call?.loc };
      }
    }
  };

  const sites = new Map<string, EGraphCallSite & { callerFrame: Frame; inlinedFrames: Frame[] }>();
  const site = (ref: ReturnType<typeof callRef>, fallbackKey: string, caller: Frame) => {
    const key = ref.key ?? fallbackKey;
    let s = sites.get(key);
    if (!s) {
      s = { key, kind: ref.kind, text: ref.text, loc: ref.loc, caller: 0, inlined: [], opaque: [], modeled: [], callerFrame: caller, inlinedFrames: [] };
      sites.set(key, s);
    }
    return s;
  };
  /** Calls that reached their PostStmt: "modeled" unless they were inlined or conservative. */
  const finished = new Map<string, { ref: ReturnType<typeof callRef>; nodes: string[]; caller: Frame }>();

  const entry = new Map<string, Frame>();
  const pointFrames = new Map<string, Frame[]>();
  const pointBlocks = new Map<string, (number | undefined)[]>();
  const order: string[] = [];
  const reached = new Set<number>();
  const blockEdges = new Map<string, [number, number]>();
  const nodeBlock: Record<string, number> = {};
  const nodeInnerBlock: Record<string, number> = {};
  // block: where the path is in frame 0; inner: where it is in the inlined function it is in, if any.
  const queue: { id: string; frame: Frame; prev?: ProgramPoint; block?: number; inner?: number; returned?: Frame }[] = g.nodes.filter((n) => !hasPred.has(n.id)).map((n) => ({ id: n.id, frame: top }));
  const visit = () => {
    for (let qi = 0; qi < queue.length; qi++) {
      const { id, frame } = queue[qi];
      let prev = queue[qi].prev;
      let block = queue[qi].block;
      let inner = queue[qi].inner;
      const n = byId.get(id);
      if (!n || entry.has(id)) {
        continue;
      }
      let cur = find(frame);
      let returned = queue[qi].returned;
      const stack = printedStack(n.state);
      const named = stack ? fromEnv(stack) : undefined;
      if (named) {
        unify(cur, named);
        cur = named;
      }
      entry.set(id, cur);
      order.push(id);
      const frames: Frame[] = [];
      const blocks: (number | undefined)[] = [];
      for (const p of n.points) {
        if (p.kind === 'CallEnter') {
          const ref = callRef(prev);
          const callee: Frame = { parent: cur, enters: [id], call: { kind: ref.kind, text: ref.text, loc: ref.loc }, callerBlock: find(cur) === find(top) ? undefined : inner };
          site(ref, `n:${String(p.node_id)}`, cur).inlinedFrames.push(callee);
          cur = callee;
          inner = undefined;
        }
        frames.push(cur);
        if (find(cur) === find(top)) {
          if (p.kind === 'BlockEntrance' && typeof p.block_id === 'number') {
            block = p.block_id;
            reached.add(block);
          } else if (p.kind === 'Edge' && typeof p.src_id === 'number' && typeof p.dst_id === 'number') {
            reached.add(p.src_id).add(p.dst_id);
            blockEdges.set(`${p.src_id}>${p.dst_id}`, [p.src_id, p.dst_id]);
            block = p.dst_id;
          }
        } else if (p.kind === 'BlockEntrance' && typeof p.block_id === 'number') {
          inner = p.block_id;
        } else if (p.kind === 'Edge' && typeof p.dst_id === 'number') {
          inner = p.dst_id;
        }
        blocks.push(find(cur) === find(top) ? block : inner);
        if (p.tag === CONSERVATIVE_TAG) {
          const s = site(callRef(p), `n:${String(p.node_id)}`, cur);
          if (!s.opaque.includes(id)) {
            s.opaque.push(id);
          }
        } else if (p.kind === 'Statement' && p.stmt_point_kind === 'PostStmt' && CALL_STMT.test(String(p.stmt_kind)) && p.stmt_id !== undefined) {
          const ref = callRef(p);
          const f = finished.get(ref.key!) ?? { ref, nodes: [], caller: cur };
          if (!f.nodes.includes(id)) {
            f.nodes.push(id);
          }
          finished.set(ref.key!, f);
        }
        if (p.kind === 'CallExitEnd') {
          returned = find(cur);
          cur = returned.parent ?? cur;
          cur = find(cur);
          inner = cur === find(top) ? undefined : returned.callerBlock;
        } else if (returned && p.kind === 'PostInitializer') {
          // A base (or delegating) initializer: the constructor that just returned is that class's.
          if (!returned.callee && typeof p.type === 'string' && /Construct|InheritedCtor/.test(returned.call?.kind ?? '')) {
            returned.callee = constructorOf(p.type);
          }
          returned = undefined;
        } else if (returned && !(p.kind === 'Statement' && /^PostStmt/.test(String(p.stmt_point_kind)))) {
          returned = undefined;
        }
        prev = p;
      }
      pointFrames.set(id, frames);
      pointBlocks.set(id, blocks);
      if (block !== undefined) {
        nodeBlock[id] = block;
      }
      if (inner !== undefined && find(cur) !== find(top)) {
        nodeInnerBlock[id] = inner;
      }
      for (const s of succs.get(id) ?? []) {
        if (!entry.has(s)) {
          queue.push({ id: s, frame: cur, prev, block, inner, returned });
        }
      }
    }
  };
  visit();
  // Nodes no root reaches (a cycle left by -trim-egraph): start from their printed stack.
  for (const n of g.nodes) {
    if (!entry.has(n.id)) {
      queue.push({ id: n.id, frame: top });
      visit();
    }
  }

  // Number the frames in the order the exploration meets them; 0 is the top-level function.
  const ids = new Map<Frame, number>();
  const frames: EGraphFrame[] = [];
  const idOf = (f: Frame): number => {
    f = find(f);
    const known = ids.get(f);
    if (known !== undefined) {
      return known;
    }
    const parent = f.parent ? idOf(f.parent) : undefined;
    const id = frames.length;
    ids.set(f, id);
    frames.push({
      id,
      parent,
      depth: parent === undefined ? 0 : frames[parent].depth + 1,
      callee: f.callee,
      call: f.call,
      enters: [...new Set(f.enters)],
      nodes: 0,
    });
    return id;
  };
  idOf(top);
  if (!frames[0].callee && opts.top) {
    frames[0].callee = opts.top;
  }
  const nodeFrame: Record<string, number> = {};
  const pointPlaces: Record<string, EGraphPlace[]> = {};
  for (const id of order) {
    const pf = pointFrames.get(id) ?? [];
    const pb = pointBlocks.get(id) ?? [];
    const places = pf.map((f, i) => (pb[i] === undefined ? { frame: idOf(f) } : { frame: idOf(f), block: pb[i] }));
    if (places.some((x) => x.frame !== places[0].frame || x.block !== places[0].block)) {
      pointPlaces[id] = places;
    }
    let deepest = idOf(entry.get(id)!);
    const points = byId.get(id)!.points;
    pf.forEach((f, i) => {
      const fid = idOf(f);
      if (frames[fid].depth > frames[deepest].depth) {
        deepest = fid;
      }
      const p = points[i];
      if (!frames[fid].body && p.kind === 'Statement' && p.location) {
        frames[fid].body = p.location;
      }
      if (p.kind === 'Edge' && p.terminator) {
        frames[fid].branches = true;
      }
    });
    nodeFrame[id] = deepest;
    frames[deepest].nodes++;
  }
  for (const f of frames) {
    if (f.id && f.body && opts.foreign?.(f.body.file)) {
      f.foreign = true;
    }
  }

  const out: EGraphCallSite[] = [];
  for (const s of sites.values()) {
    const { callerFrame, inlinedFrames, ...rest } = s;
    const inlined = [...new Set(inlinedFrames.map(idOf))];
    // The stack's call site says where; the CallEnter's own call says what.
    const first = inlined.length ? frames[inlined[0]] : undefined;
    out.push({ ...rest, caller: idOf(callerFrame), inlined, loc: rest.loc ?? first?.call?.loc });
  }
  for (const [key, f] of finished) {
    if (!sites.has(key)) {
      out.push({ key, kind: f.ref.kind, text: f.ref.text, loc: f.ref.loc, caller: idOf(f.caller), inlined: [], opaque: [], modeled: f.nodes });
    }
  }
  return { frames, nodeFrame, sites: out, reached: [...reached].sort((a, b) => a - b), blockEdges: [...blockEdges.values()], nodeBlock, nodeInnerBlock, pointPlaces };
}

/**
 * The sources of the ASTs the analyzer says it loaded for CTU (with
 * display-ctu-progress): "CTU loaded AST file: <ctu-dir>/ast/<source>.ast", or the
 * source itself with on-demand parsing. clang 18 and 19 print that line after an AST
 * they could not load too (another clang version wrote it), right after "error: unable
 * to load PCH file": such an AST is not counted.
 */
export function ctuLoadedSources(output: string): string[] {
  const out = new Set<string>();
  let failed = false;
  for (const line of output.split(/\r?\n/)) {
    // Not only at the start of a line: with -analyzer-display-progress the first one of a function
    // follows "ANALYZE (Path, …): file function" on the same line.
    const m = /CTU loaded AST file: (.+?)\s*$/.exec(line);
    if (m) {
      if (!failed) {
        out.add(m[1].replace(/\.ast$/, ''));
      }
      failed = false;
    } else if (/error: unable to load (?:PCH|precompiled) file/.test(line)) {
      failed = true;
    }
  }
  return [...out];
}

/** Whether `file` (as a program point names it, relative to `cwd`) is one of the loaded sources. */
export function isCtuSource(file: string, cwd: string, loaded: string[]): boolean {
  if (!loaded.length || !file) {
    return false;
  }
  const norm = (f: string) => f.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1');
  const abs = norm(/^([A-Za-z]:)?[\\/]/.test(file) ? file : `${cwd}/${file}`).replace(/\/\.\//g, '/');
  // The index keeps a source at <ctu-dir>/ast/<absolute path>.ast.
  return loaded.some((l) => norm(l).endsWith(abs.startsWith('/') ? abs : '/' + abs));
}

/** "geo::Square::per_side", or what the call says when clang never named the frame. */
export function frameName(f: EGraphFrame): string {
  if (f.callee) {
    return f.callee;
  }
  const c = f.call;
  if (!c) {
    return '(call)';
  }
  if (c.kind === 'destructor' || c.kind === 'implicit call') {
    return c.text;
  }
  if (/Construct|TemporaryObject|InheritedCtor/.test(c.kind)) {
    // In brackets: not a function of that name.
    return '(constructor)';
  }
  return c.text || '(call)';
}
