// Live variables as a backward dataflow problem, in textbook form:
//   OUT[B] = ∪ IN[S] for S in succ(B)        IN[B] = use[B] ∪ (OUT[B] − def[B])
// debug.DumpLiveVars prints only OUT (live at block exit). IN, use and def are
// derived here from the CFG dump, with the transfer rules of clang's
// LiveVariables in the mode the analyzer uses (killAtAssign):
//   - a reference to a variable uses it, unless it is the left side of a plain `=`
//   - `x = …` and `x op= …` kill x, unless x is a reference
//   - a declaration kills its variable
//   - `++x` and `--x` only use x
//   - an implicit destructor uses its variable
//   - globals and static locals are always live, so clang doesn't track them
// The result is checked against clang: the derived IN of each block's
// successors must add up to clang's OUT for that block.

import type { CfgBlock, CfgFunction, LivenessEntry } from './parsers';

export interface StmtFacts {
  /** CFG elements of this statement in the block (1-based, inclusive). */
  from: number;
  to: number;
  /** The statement as source text. */
  text: string;
  /**
   * 'condition': evaluated for the block's terminator.
   * 'part': a piece of a statement that ends in another block (`of`).
   */
  kind?: 'condition' | 'part';
  of?: string;
  use: string[];
  def: string[];
  in: string[];
  out: string[];
}

export interface BlockFacts {
  block: number;
  /** Read in the block before any write to them. */
  use: string[];
  /** Written in the block. */
  def: string[];
  in: string[];
  out: string[];
  stmts: StmtFacts[];
  /** Set when the derived ∪ IN[succ] is not clang's OUT. */
  mismatch?: { extra: string[]; missing: string[] };
}

export interface LivenessFacts {
  /** 'clang': OUT is debug.DumpLiveVars' output. 'derived': that dump was missing, so OUT was computed here too. */
  outFrom: 'clang' | 'derived';
  /** Blocks in CFG order: ENTRY first, EXIT last. */
  blocks: BlockFacts[];
  mismatches: number;
}

interface Decl {
  name: string;
  isRef: boolean;
  /** static, extern or thread-local: always live, not tracked. */
  global: boolean;
  hasInit: boolean;
}

interface Elem {
  key: string;
  block: number;
  idx: number;
  /** The element as dumped, without its "N: " prefix. */
  text: string;
  /** `text` without clang's trailing annotation, e.g. "(ImplicitCastExpr, LValueToRValue, int)". */
  body: string;
  annotation: string;
  /** Elements this one consumes. */
  operands: string[];
  /** Later elements named in the annotation (construction contexts): they consume this one. */
  consumers: string[];
  varRef?: string;
  assign?: { op: string; lhs: string };
  /** A declaration statement; `decl` is unset when it declares no plain variable (structured binding, VLA typedef). */
  declStmt: boolean;
  decl?: Decl;
  /** Implicit destructor of a variable: the declaration's element, or the name. */
  dtor?: { key?: string; name?: string };
  /** Destructors, lifetime and scope markers: not an expression. */
  marker: boolean;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const REF = /\[B(\d+)\.(\d+)\]/g;
const ANNOTATION = /(?:^|\s)\((?:OperatorCall|BindTemporary|CXXRecordTypedCall|CXXConstructExpr|[A-Z]\w*CastExpr, )/;
const ASSIGN = /^\(*\[B(\d+)\.(\d+)\]\)* (=|\*=|\/=|%=|\+=|-=|<<=|>>=|&=|\^=|\|=) /;
const MARKER = /\((?:Implicit destructor|Lifetime ends|Temporary object destructor|Member object destructor|Base object destructor|LoopExit)\)$|^CFGScope(?:Begin|End)\(|^CleanupFunction \(|^CFGNewAllocator\(/;
const DTOR = /^(?:\[B(\d+)\.(\d+)\]|\[Parm: ([\w$]+)\]|([A-Za-z_$][\w$]*))\.~.*\(Implicit destructor\)$/;
const STORAGE = /\b(?:static|extern|thread_local|_Thread_local|__thread)\b/;
const TYPE_WORDS = new Set([
  'void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'bool', '_Bool',
  '_Complex', 'auto', 'const', 'volatile', 'restrict', '__restrict', 'struct', 'union', 'enum',
  'class', 'typename', 'wchar_t', 'char8_t', 'char16_t', 'char32_t', 'register', 'constexpr',
]);

const keyOf = (block: number, idx: number) => `${block}.${idx}`;

function refsIn(s: string): string[] {
  return [...s.matchAll(REF)].map((m) => keyOf(Number(m[1]), Number(m[2])));
}

const ATTRIBUTES = /\b(?:__attribute__|alignas|_Alignas|__declspec)\s*\(/g;
const TYPE_OPERATORS = /\b(?:typeof|__typeof__|__typeof|typeof_unqual|__typeof_unqual__|decltype|_Atomic|__underlying_type)\s*\(/g;

/** Replace `keyword(…)` (balanced parentheses) with `by`. */
function dropParenthesized(s: string, keyword: RegExp, by: string): string {
  let out = '';
  let from = 0;
  for (const m of s.matchAll(keyword)) {
    if (m.index! < from) continue;
    let depth = 0;
    let end = s.length;
    for (let i = m.index! + m[0].length - 1; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    out += s.slice(from, m.index) + by;
    from = end;
  }
  return out + s.slice(from);
}

/** Drop template arguments, so commas and `=` inside them don't count. */
function dropTemplateArgs(s: string): string {
  let prev;
  do {
    prev = s;
    s = s.replace(/<[^<>]*>/g, ' ');
  } while (s !== prev);
  return s;
}

/**
 * The variable a declaration (a DeclStmt element, or a parameter) introduces.
 * `int *p = f(c);`, `Foo a(n);`, `int (*fp)(int) = g;`, `auto &&r = v;`, `int a[4] = {…};`
 */
export function parseDecl(text: string): Decl | undefined {
  let s = dropParenthesized(text.replace(/;\s*$/, ''), ATTRIBUTES, ' ');
  // `typeof (*p) *q`: the type's own parentheses are not the declarator's.
  s = dropParenthesized(s, TYPE_OPERATORS, ' T ').replace(/\[\[.*?\]\]/g, ' ');
  if (/^\s*(?:typedef|using)\b/.test(s) || /\bauto\b[\s&]*\[/.test(s)) {
    return undefined; // VLA typedef, or a structured binding (not a plain variable)
  }
  // Cut off the initializer: the first top-level `=`, `{`, or `(` right after the name.
  let depth = 0;
  let angle = 0;
  let cut = -1;
  for (let i = 0; i < s.length && cut < 0; i++) {
    const c = s[i];
    if (depth === 0 && angle === 0 && (c === '=' || c === '{')) {
      cut = i;
    } else if (depth === 0 && angle === 0 && c === '(') {
      const before = dropTemplateArgs(s.slice(0, i)).trim();
      const words = before.match(/[A-Za-z_$][\w$]*/g) ?? [];
      const lastWord = words[words.length - 1];
      if (/[\w$]$/.test(before) && words.length >= 2 && !TYPE_WORDS.has(lastWord)) {
        cut = i; // `Foo a(n)`: constructor arguments
      } else {
        depth++; // `int (*fp)(int)`: part of the declarator
      }
    } else if (c === '(' || c === '[' || c === '{') {
      depth++;
    } else if (c === ')' || c === ']' || c === '}') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && c === '<') {
      angle++;
    } else if (depth === 0 && c === '>') {
      angle = Math.max(0, angle - 1);
    }
  }
  const hasInit = cut >= 0;
  if (hasInit) {
    s = s.slice(0, cut);
  }
  const global = STORAGE.test(s);
  const fp = /\(\s*([*&^]+)\s*(?:(?:const|volatile|restrict|__restrict)\s+)*([A-Za-z_$][\w$]*)\s*\)/.exec(s);
  if (fp) {
    return { name: fp[2], isRef: fp[1].startsWith('&'), global, hasInit };
  }
  const flat = dropTemplateArgs(s).replace(/\[[^\]]*\]/g, ' ').replace(/[()]/g, ' ').trimEnd();
  const m = /([A-Za-z_$][\w$]*)$/.exec(flat);
  if (!m || TYPE_WORDS.has(m[1])) {
    return undefined;
  }
  const before = flat.slice(0, m.index).replace(/(?:\b(?:const|volatile|restrict|__restrict)\b|\s)+$/, '');
  return { name: m[1], isRef: /&$/.test(before), global, hasInit };
}

/** Parameters of the function, from the CFG dump's signature line. */
export function parseParams(signature: string): Decl[] {
  const s = signature.replace(/\boperator\s*(?:\(\)|\[\]|[^\s(]+)/g, 'operator_');
  let open = -1;
  for (let i = 0, angle = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '<') angle++;
    else if (c === '>') angle = Math.max(0, angle - 1);
    else if (c === '(' && angle === 0 && /[\w$>]\s*$/.test(s.slice(0, i))) {
      open = i;
      break;
    }
  }
  if (open < 0) {
    return [];
  }
  const params: string[] = [];
  let depth = 0;
  let cur = '';
  for (let i = open + 1; i < s.length; i++) {
    const c = s[i];
    if (c === '(' || c === '[' || c === '{' || c === '<') depth++;
    if (c === ')' || c === ']' || c === '}' || c === '>') {
      if (depth === 0 && c === ')') {
        params.push(cur);
        break;
      }
      depth--;
    }
    if (c === ',' && depth === 0) {
      params.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  return params
    .map((p) => p.trim())
    .filter((p) => p && p !== 'void' && p !== '...')
    .map((p) => parseDecl(p))
    .filter((d): d is Decl => d !== undefined && !d.global);
}

function parseElem(block: number, raw: string): Elem | undefined {
  const m = /^(\d+):\s?(.*)$/s.exec(raw);
  if (!m) {
    return undefined;
  }
  const idx = Number(m[1]);
  const text = m[2];
  const a = ANNOTATION.exec(text);
  const body = (a ? text.slice(0, a.index) : text).trim();
  const annotation = a ? text.slice(a.index).trim() : '';
  const marker = MARKER.test(text);
  const e: Elem = {
    key: keyOf(block, idx),
    block,
    idx,
    text,
    body,
    annotation,
    // Destructors and lifetime markers name the declaration; they don't consume it.
    operands: marker ? [] : refsIn(body),
    consumers: refsIn(annotation),
    marker,
    declStmt: false,
  };
  if (marker) {
    const d = DTOR.exec(text);
    if (d) {
      e.dtor = d[1] ? { key: keyOf(Number(d[1]), Number(d[2])) } : { name: d[3] ?? d[4] };
    }
    return e;
  }
  if (IDENT.test(body)) {
    e.varRef = body;
  }
  const asg = ASSIGN.exec(body);
  if (asg && !/OperatorCall/.test(annotation)) {
    e.assign = { op: asg[3], lhs: keyOf(Number(asg[1]), Number(asg[2])) };
  }
  if (/;$/.test(body) && !/^(?:return\b|co_return\b|asm\b|__asm|@)/.test(body)) {
    e.declStmt = true;
    e.decl = parseDecl(body);
  }
  return e;
}

/** Ends a statement row in the per-statement view (vs. a value that feeds the next statement). */
function isStatement(e: Elem): boolean {
  return (
    e.marker ||
    e.declStmt ||
    /\((?:Member|Base|Delegating) initializer\)$/.test(e.body) ||
    /^(?:return\b|co_return\b|delete\b|throw\b|\(void\))/.test(e.body) ||
    e.assign !== undefined ||
    /OperatorCall/.test(e.annotation) ||
    /^(?:\+\+|--)\[B\d+\.\d+\]$|^\[B\d+\.\d+\](?:\+\+|--)$/.test(e.body) ||
    /^\[B\d+\.\d+\]\(/.test(e.body)
  );
}

interface Effect {
  use: string[];
  def: string[];
}

/**
 * use/def of a run of elements in gen/kill form: use = variables read before any
 * write in the run, def = every variable written. Then IN = use ∪ (OUT − def),
 * and `sum += x` reads as use {sum, x}, def {sum}, as in Tai-e.
 */
function compose(effects: Effect[]): Effect {
  const use = new Set<string>();
  const def = new Set<string>();
  for (const e of effects) {
    for (const v of e.use) {
      if (!def.has(v)) use.add(v);
    }
    for (const v of e.def) def.add(v);
  }
  return { use: [...use], def: [...def] };
}

/** Live before a run of elements, given what is live after it. */
function before(effects: Effect[], after: Set<string>): Set<string> {
  const live = new Set(after);
  for (let k = effects.length - 1; k >= 0; k--) {
    for (const v of effects[k].def) live.delete(v);
    for (const v of effects[k].use) live.add(v);
  }
  return live;
}

const CLIP = 160;
const clip = (s: string) => (s.length > CLIP ? s.slice(0, CLIP - 1) + '…' : s);

export function deriveLiveness(fn: CfgFunction, liveVars: LivenessEntry[] | undefined): LivenessFacts {
  const blocks = new Map<number, CfgBlock>(fn.blocks.map((b) => [b.id, b]));
  const elems = new Map<string, Elem>();
  const byBlock = new Map<number, Elem[]>();
  for (const b of fn.blocks) {
    const list: Elem[] = [];
    for (const raw of b.stmts) {
      const e = parseElem(b.id, raw);
      if (e) {
        elems.set(e.key, e);
        list.push(e);
      }
    }
    byBlock.set(b.id, list);
  }

  // Variables clang tracks: parameters and non-static locals, plus anything its
  // dump lists (lambda captures, implicit variables).
  const params = parseParams(fn.signature);
  const order: string[] = [];
  const tracked = new Set<string>();
  const refs = new Set<string>();
  const track = (name: string) => {
    if (!tracked.has(name)) {
      tracked.add(name);
      order.push(name);
    }
  };
  for (const p of params) {
    track(p.name);
    if (p.isRef) refs.add(p.name);
  }
  const cfgOrder = [...fn.blocks].sort((a, b) => b.id - a.id);
  for (const b of cfgOrder) {
    for (const e of byBlock.get(b.id) ?? []) {
      if (e.decl && !e.decl.global) {
        track(e.decl.name);
        if (e.decl.isRef) refs.add(e.decl.name);
      }
    }
  }
  for (const entry of liveVars ?? []) {
    for (const item of entry.items) track(item.name);
  }
  const rank = new Map(order.map((v, i) => [v, i]));
  const sorted = (vars: Iterable<string>) => [...new Set(vars)].sort((a, b) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9) || a.localeCompare(b));

  // The left side of a plain `=` is not a use.
  const assigned = new Set<string>();
  for (const e of elems.values()) {
    if (e.assign?.op === '=') assigned.add(e.assign.lhs);
  }
  const declName = (key: string | undefined) => (key ? elems.get(key)?.decl?.name : undefined);
  const effectOf = (e: Elem): Effect => {
    const use: string[] = [];
    const def: string[] = [];
    if (e.varRef && tracked.has(e.varRef) && !assigned.has(e.key)) {
      use.push(e.varRef);
    }
    if (e.assign) {
      const v = elems.get(e.assign.lhs)?.varRef;
      if (v && tracked.has(v) && !refs.has(v)) def.push(v);
    }
    if (e.decl && !e.decl.global && tracked.has(e.decl.name)) {
      def.push(e.decl.name);
    }
    if (e.dtor) {
      const v = e.dtor.name ?? declName(e.dtor.key);
      if (v && tracked.has(v)) use.push(v);
    }
    return { use, def };
  };
  const effects = new Map<number, Effect[]>();
  for (const [id, list] of byBlock) {
    effects.set(id, list.map(effectOf));
  }
  const succsOf = (b: CfgBlock) => b.succs.filter((s): s is number => s !== null && !(b.pruned ?? []).includes(s) && blocks.has(s));

  // OUT from clang, or computed here when its dump is missing.
  const clangOut = new Map<number, Set<string>>();
  for (const entry of liveVars ?? []) {
    clangOut.set(entry.block, new Set(entry.items.map((i) => i.name)));
  }
  const outFrom: LivenessFacts['outFrom'] = fn.blocks.every((b) => clangOut.has(b.id)) ? 'clang' : 'derived';
  const out = new Map<number, Set<string>>();
  const inOf = new Map<number, Set<string>>();
  if (outFrom === 'clang') {
    for (const b of fn.blocks) {
      out.set(b.id, clangOut.get(b.id)!);
      inOf.set(b.id, before(effects.get(b.id) ?? [], out.get(b.id)!));
    }
  } else {
    for (const b of fn.blocks) {
      inOf.set(b.id, new Set());
      out.set(b.id, new Set());
    }
    for (let changed = true, rounds = 0; changed && rounds < 1000; rounds++) {
      changed = false;
      for (const b of fn.blocks) {
        const o = new Set(succsOf(b).flatMap((s) => [...inOf.get(s)!]));
        const i = before(effects.get(b.id) ?? [], o);
        if (i.size !== inOf.get(b.id)!.size || o.size !== out.get(b.id)!.size) {
          changed = true;
        }
        out.set(b.id, o);
        inOf.set(b.id, i);
      }
    }
  }

  // Who consumes each element: later elements naming it, or a terminator.
  const consumers = new Map<string, string[]>();
  const consume = (key: string, by: string) => {
    if (!consumers.has(key)) consumers.set(key, []);
    consumers.get(key)!.push(by);
  };
  for (const e of elems.values()) {
    for (const k of e.operands) consume(k, e.key);
    for (const k of e.consumers) {
      const c = elems.get(k);
      if (c && (c.block !== e.block || c.idx > e.idx)) consume(e.key, k);
    }
  }
  for (const b of fn.blocks) {
    // Only a block's own condition elements belong to its terminator; a range-for
    // terminator also names its body, which is not evaluated there.
    for (const k of refsIn(b.terminator ?? '')) {
      if (elems.get(k)?.block === b.id) consume(k, `T${b.id}`);
    }
  }

  const resolving = new Set<string>();
  const memo = new Map<string, string>();
  const resolve = (key: string): string => {
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    const e = elems.get(key);
    if (!e || resolving.has(key)) return `[B${key}]`;
    resolving.add(key);
    let s: string;
    if (e.declStmt) {
      s = e.body;
    } else if (e.dtor) {
      s = `${e.dtor.name ?? declName(e.dtor.key) ?? '?'}.~${/\.~(.*)\(Implicit destructor\)$/.exec(e.text)?.[1].trim() ?? '()'}`;
    } else {
      s = substitute(e.marker ? e.text : e.body);
    }
    resolving.delete(key);
    s = clip(s.replace(/^\.\.\. , /, '…, ').replace(/\({ \.\.\. ; /, '({ …; '));
    memo.set(key, s);
    return s;
  };
  const substitute = (s: string) =>
    s.replace(REF, (_m, b: string, k: string) => {
      const target = elems.get(keyOf(Number(b), Number(k)));
      return target?.decl?.name ?? resolve(keyOf(Number(b), Number(k)));
    });
  const terminatorText = (t: string) => {
    const s = substitute(t).replace(/\.\.\./g, '…');
    const m = /^(if|while|switch) (.*)$/.exec(s) ?? /^(do … while) (.*)$/.exec(s);
    return clip(m ? `${m[1]} (${m[2]})` : s);
  };
  /** The whole statement an element belongs to, followed across blocks. */
  const statementOf = (key: string): string => {
    let cur = key;
    for (let guard = 0; guard < 200; guard++) {
      const next = (consumers.get(cur) ?? []).find((c) => !c.startsWith('T'));
      if (!next) break;
      cur = next;
    }
    const e = elems.get(cur);
    if (e && !e.declStmt) {
      const after = elems.get(keyOf(e.block, e.idx + 1));
      if (after?.declStmt && (after.decl?.hasInit ?? true)) return after.body;
    }
    return resolve(cur);
  };

  const facts: BlockFacts[] = [];
  for (const b of cfgOrder.filter((x) => !x.isExit).concat(cfgOrder.filter((x) => x.isExit))) {
    const list = byBlock.get(b.id) ?? [];
    const eff = effects.get(b.id) ?? [];
    const blockOut = out.get(b.id)!;
    const blockIn = inOf.get(b.id)!;

    // Live after each element, walking backward from OUT.
    const liveAfter: Set<string>[] = new Array(list.length);
    let live = new Set(blockOut);
    for (let k = list.length - 1; k >= 0; k--) {
      liveAfter[k] = live;
      live = before([eff[k]], live);
    }
    const liveBefore = (k: number) => (k === 0 ? blockIn : liveAfter[k - 1]);

    // Group elements into statements: a run ends at an element nothing later in
    // the block consumes.
    const stmts: StmtFacts[] = [];
    let start = 0;
    for (let k = 0; k < list.length; k++) {
      const e = list[k];
      const by = consumers.get(e.key) ?? [];
      if (by.some((c) => !c.startsWith('T') && elems.get(c)!.block === b.id)) {
        continue;
      }
      let kind: StmtFacts['kind'];
      if (by.includes(`T${b.id}`)) {
        kind = 'condition';
      } else if (by.length) {
        kind = 'part';
      } else {
        const next = list[k + 1];
        const feedsDecl = next?.declStmt && (next.decl?.hasInit ?? true) && !e.declStmt && !e.marker;
        if (k + 1 < list.length && (feedsDecl || !isStatement(e))) {
          continue; // the initializer or operand of the next statement
        }
      }
      const run = eff.slice(start, k + 1);
      const { use, def } = compose(run);
      const text =
        kind === 'condition' && refsIn(b.terminator ?? '').includes(e.key)
          ? terminatorText(b.terminator!)
          : resolve(e.key);
      stmts.push({
        from: list[start].idx,
        to: e.idx,
        text,
        ...(kind ? { kind } : {}),
        ...(kind === 'part' ? { of: statementOf(e.key) } : {}),
        use: sorted(use),
        def: sorted(def),
        in: sorted(liveBefore(start)),
        out: sorted(liveAfter[k]),
      });
      start = k + 1;
    }

    const { use, def } = compose(eff);
    const f: BlockFacts = {
      block: b.id,
      use: sorted(use),
      def: sorted(def),
      in: sorted(blockIn),
      out: sorted(blockOut),
      stmts,
    };
    if (outFrom === 'clang') {
      const derived = new Set(succsOf(b).flatMap((s) => [...inOf.get(s)!]));
      const extra = [...derived].filter((v) => !blockOut.has(v));
      const missing = [...blockOut].filter((v) => !derived.has(v));
      if (extra.length || missing.length) {
        f.mismatch = { extra: sorted(extra), missing: sorted(missing) };
      }
    }
    facts.push(f);
  }
  return { outFrom, blocks: facts, mismatches: facts.filter((f) => f.mismatch).length };
}
