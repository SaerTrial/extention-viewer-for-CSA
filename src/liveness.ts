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
  /**
   * Every variable the statement writes, for data dependencies. More than
   * `def`, which follows clang's liveness: also `++x`, a write to one element,
   * field or pointee, and a call that is handed the variable to write to.
   */
  writes?: Write[];
  /**
   * The variables whose earlier definitions the statement reads, when not `use`:
   * `s.f = 1` and `a[i] = 1` read no value of s or a, and a read through
   * `T &r = x` reads x.
   */
  reads?: string[];
  /** Variable -> the fields read, when the statement reads only fields of it: `p->f + p->g`. */
  parts?: Record<string, string[]>;
  /** Variables in `reads` whose pointer is followed here: `*p`, `p[i]`, `p->f`, `f(p)`. */
  through?: string[];
  /** Variables in `reads` that are only handed to a call here (`f(&x)`): it may read them or fill them. */
  handed?: string[];
  /** Variables the statement makes an alias of (`&x` stored, `p = arr`, `[&x]`): later writes through it go unseen. */
  addr?: string[];
  /** The statement's value is an operand of an element in another block (`?:`, `&&`, `||`). */
  feeds?: { block: number; elem: number }[];
}

export interface Write {
  name: string;
  /**
   * Unset: the variable as a whole. Otherwise only part of it, or maybe: one
   * element, a field, what it points to, a call that gets the variable as a
   * non-const pointer, reference or object, or a lambda that captures it by
   * reference. A write through a reference bound in the function (`T &r = x`)
   * is a write to the variable it stands for.
   */
  via?: 'element' | 'field' | 'pointee' | 'call' | 'capture';
  /** The field written: `f` for `s.f`, `p->f`, `a[i].f`, `p->f.g`. Unset: any part. */
  part?: string;
  /** Into what the variable points to (`*p = 1`, `p[i] = 1`, `f(p)`): the pointer itself keeps its value. */
  deref?: boolean;
  /** Declared without a value. */
  uninit?: boolean;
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
  /** `const T v`, `const T &r`, `T *const p`: the object itself can't be written. */
  isConst: boolean;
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
export const REF = /\[B(\d+)\.(\d+)\]/g;
export const ANNOTATION = /(?:^|\s)\((?:OperatorCall|BindTemporary|CXXRecordTypedCall|CXXConstructExpr|[A-Z]\w*CastExpr, )/;
const ASSIGN = /^\(*\[B(\d+)\.(\d+)\]\)* (=|\*=|\/=|%=|\+=|-=|<<=|>>=|&=|\^=|\|=) /;
export const MARKER = /\((?:Implicit destructor|Lifetime ends|Temporary object destructor|Member object destructor|Base object destructor|LoopExit)\)$|^CFGScope(?:Begin|End)\(|^CleanupFunction \(|^CFGNewAllocator\(/;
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
    return { name: fp[2], isRef: fp[1].startsWith('&'), global, hasInit, isConst: false };
  }
  const flat = dropTemplateArgs(s).replace(/\[[^\]]*\]/g, ' ').replace(/[()]/g, ' ').trimEnd();
  const m = /([A-Za-z_$][\w$]*)$/.exec(flat);
  if (!m || TYPE_WORDS.has(m[1])) {
    return undefined;
  }
  const type = flat.slice(0, m.index);
  const before = type.replace(/(?:\b(?:const|volatile|restrict|__restrict)\b|\s)+$/, '');
  // const applies to the object when no `*` follows it
  const isConst = /\bconst\b[^*]*$/.test(type);
  return { name: m[1], isRef: /&$/.test(before), global, hasInit, isConst };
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

  // ---- Writes, for data dependencies (dataDeps.ts) ----
  const constVars = new Set<string>();
  for (const p of params) {
    if (p.isConst) constVars.add(p.name);
  }
  // Declarations a constructor element builds: they have a value without an `=`.
  const constructed = new Set<string>();
  for (const e of elems.values()) {
    if (e.decl?.isConst) constVars.add(e.decl.name);
    for (const k of e.consumers) constructed.add(k);
  }
  // The loop variable of a range-for is dumped as `int x;`: its value comes from the iterator.
  const rangeVars = new Set<string>();
  for (const b of fn.blocks) {
    const m = /^for \((.*?) : /s.exec(b.terminator ?? '');
    const d = m ? parseDecl(m[1]) : undefined;
    if (d) rangeVars.add(d.name);
  }
  interface Origin {
    name: string;
    via?: Write['via'];
    /** A pointer into the variable: its address, its elements, or what it points to. */
    handle?: boolean;
    /** The variable's value, loaded: nothing can be written through it. */
    rvalue?: boolean;
    /** Seen through a cast to const. */
    constView?: boolean;
    /** The variable's own value (a pointer) was loaded on the way. */
    loaded?: boolean;
    /** How many pointers were loaded on the way: 2 for `p->next->f`. */
    loads?: number;
    /** The element that names the variable. */
    key?: string;
    /** The first field taken from the variable: `f` in `p->f.g[i]`. */
    part?: string;
  }
  const INCDEC = /^(?:\+\+|--)\s*\(*\[B(\d+)\.(\d+)\]\)*$|^\(*\[B(\d+)\.(\d+)\]\)*\s*(?:\+\+|--)$/;
  const selfIn = (key: string) => `\\[B${key.replace('.', '\\.')}\\]`;
  const derefOf = (key: string) => new RegExp(`^\\(*${selfIn(key)}\\)*(?:\\[|->)|^\\*\\s*\\(*${selfIn(key)}\\)*$`);
  const POINTER = /\*\s*(?:const|volatile|restrict|__restrict|\s)*$|\(\*\)/;
  // A typedef that hides a pointer (`z_streamp`): known once a value of that type is dereferenced.
  const pointerTypes = new Set<string>();
  for (const e of elems.values()) {
    const type = /\(\w*CastExpr, LValueToRValue, (.*)\)$/.exec(e.annotation)?.[1];
    if (!type || POINTER.test(type) || pointerTypes.has(type)) continue;
    const deref = derefOf(e.key);
    if ((consumers.get(e.key) ?? []).some((c) => deref.test(elems.get(c)?.body ?? ''))) pointerTypes.add(type);
  }
  /** A reference is bound once: `T &r = x.f;` makes r another name for (part of) x. */
  const refTarget = new Map<string, Origin>();
  const one = (m: RegExpExecArray) => elems.get(keyOf(Number(m[1]), Number(m[2])));
  /** The tracked variable an lvalue or pointer expression is rooted at: `a[i]`, `s.f`, `*p`, `p->f`, `&x`. */
  const origin = (key: string): Origin | undefined => {
    const o: Origin = { name: '' };
    let cur = elems.get(key);
    for (let guard = 0; cur && guard < 40; guard++) {
      if (cur.varRef) {
        if (!tracked.has(cur.varRef)) return undefined;
        const t = refTarget.get(cur.varRef);
        o.name = t?.name ?? cur.varRef;
        o.key = cur.key;
        if (t) {
          // the step next to the variable names the write: `v[]` for `e.f = 1` with `T &e = v[i]`
          o.via = t.via ?? o.via;
          o.part = t.part ?? o.part;
          o.loaded = o.loaded || t.loaded;
          o.loads = (o.loads ?? 0) + (t.loads ?? 0);
          o.constView = o.constView || t.constView;
        }
        if (constVars.has(o.name) && !o.handle && !o.loaded) o.constView = true;
        return o;
      }
      if (cur.marker || cur.declStmt) return undefined;
      const b = cur.body;
      const cast = /\((\w*CastExpr), (\w+), (.*)\)$/.exec(cur.annotation);
      let m: RegExpExecArray | null;
      if (cast && refsIn(b).length === 1) {
        m = /\[B(\d+)\.(\d+)\]/.exec(b)!;
        const type = cast[3];
        const pointer = POINTER.test(type) || pointerTypes.has(type);
        if (cast[2] === 'LValueToRValue') {
          o.loaded = true;
          o.loads = (o.loads ?? 0) + 1;
          if (pointer) o.handle = true;
          else o.rvalue = true;
        } else if (cast[2] === 'ArrayToPointerDecay') {
          o.handle = true;
        }
        // `const T` (an object), or `const T *` (what the pointer points to)
        if (pointer ? /\bconst\b[^*]*\*[^*]*$/.test(type) : /\bconst\b/.test(type)) o.constView = true;
      } else if ((m = /^&\s*\(*\[B(\d+)\.(\d+)\]\)*$/.exec(b))) {
        o.handle = true;
      } else if ((m = /^\*\s*\(*\[B(\d+)\.(\d+)\]\)*$/.exec(b))) {
        o.via = 'pointee';
      } else if ((m = /^\(*\[B(\d+)\.(\d+)\]\)*\[/.exec(b))) {
        o.via = 'element';
      } else if ((m = /^\(*\[B(\d+)\.(\d+)\]\)*(\.|->)([A-Za-z_~$][\w$]*)/.exec(b))) {
        o.via = m[3] === '->' ? 'pointee' : 'field';
        o.part = m[4];
      } else if ((m = /^\(+\[B(\d+)\.(\d+)\]\)+$/.exec(b))) {
        // parentheses
      } else if ((m = /^\[B(\d+)\.(\d+)\] [+-] \[B\d+\.\d+\]$/.exec(b))) {
        // p + i: still a pointer into what p points to
      } else if ((m = INCDEC.exec(b))) {
        // *p++: the pointer p had
        o.loaded = true;
        o.loads = (o.loads ?? 0) + 1;
        o.handle = true;
        cur = elems.get(keyOf(Number(m[1] ?? m[3]), Number(m[2] ?? m[4])));
        continue;
      } else {
        return undefined;
      }
      cur = one(m);
    }
    return undefined;
  };
  /** Elements that name a variable only to write into it or to bind a reference: no value is read. */
  const writeBases = new Set<string>();
  /** Elements that name a pointer only to write to what it points to: `p` in `*p = 1`, `p->f = 1`. */
  const derefBases = new Set<string>();
  /** Elements that write through a reference to part of a variable: which part comes from the binding. */
  const bindingReads = new Set<string>();
  // Array loops whose variable is a non-const reference: the body can write the array.
  const writtenRanges = new Set<string>();
  for (const b of cfgOrder) {
    for (const e of byBlock.get(b.id) ?? []) {
      if (!e.decl?.isRef || !tracked.has(e.decl.name)) continue;
      const init = elems.get(keyOf(e.block, e.idx - 1));
      const o = init && !(consumers.get(init.key) ?? []).length ? origin(init.key) : undefined;
      if (!o || o.rvalue || o.name === e.decl.name) continue;
      refTarget.set(e.decl.name, { ...o, constView: o.constView || e.decl.isConst });
      if (init!.varRef) writeBases.add(init!.key);
      const range = /^__begin(\d*)$/.exec(o.name);
      if (range && !e.decl.isConst) writtenRanges.add(range[1]);
    }
  }
  const CALL = /^\(*\[B(\d+)\.(\d+)\]\)*\((.*)\)$/s;
  /** `[&](int a) {…}`: the capture list of a lambda element. */
  const LAMBDA = /^\[((?!B\d+\.\d+\])[^\]]*)\]\s*(?:\(|\{|<|mutable\b|noexcept\b|constexpr\b|->)/;
  const byReference = (captures: string, v: string) => {
    const items = captures.split(',').map((c) => c.trim());
    if (items.some((c) => c === `&${v}`)) return true;
    if (items.some((c) => c === v || new RegExp(`^${v.replace(/\$/g, '\\$')}\\s*[={(]`).test(c))) return false;
    return items.includes('&');
  };
  const aliases = new Map<string, string>();
  /** Elements that name a variable a call gets without its value being loaded: `f(&x)`, `f(arr)`, `x.m()`. */
  const handedKeys = new Set<string>();
  const sameWrite = (a: Write, b: Write) => a.name === b.name && a.via === b.via && a.part === b.part && !a.deref === !b.deref;
  const writesOf = (e: Elem): Write[] => {
    const out: Write[] = [];
    const push = (w: Write) => {
      if (!out.some((x) => sameWrite(x, w))) out.push(w);
    };
    const where = (o: Origin) => ({ ...(o.part ? { part: o.part } : {}), ...(o.loaded ? { deref: true } : {}) });
    /** The left side of an assignment, `++` or `--`. */
    const target = (key: string, plain: boolean) => {
      const o = origin(key);
      if (!o || o.constView) return;
      if (elems.get(key)?.varRef) {
        // the variable itself, or what a reference stands for
        push(o.via ? { name: o.name, via: o.via, ...where(o) } : { name: o.name });
        if (o.via) bindingReads.add(key);
        return;
      }
      push({ name: o.name, via: o.via ?? 'pointee', ...where(o) });
      if (!plain || !o.key) return;
      // `s.f = 1` reads no value of s, `p->f = 1` only the pointer p. Through a
      // reference, its binding says which object is written.
      if (!o.loaded) writeBases.add(o.key);
      if (o.loads === 1) derefBases.add(o.key);
      if (refTarget.has(elems.get(o.key)!.varRef!)) bindingReads.add(o.key);
    };
    /** Something a call gets: the object of a method call, or an argument. */
    const handed = (key: string) => {
      const o = origin(key);
      if (o && !o.loaded && o.key) handedKeys.add(o.key);
      // By value (loaded) or as const: the callee can't write it.
      if (o && !o.rvalue && !o.constView) push({ name: o.name, via: 'call', ...where(o) });
    };
    if (e.marker) return out;
    if (e.decl && !e.decl.global && tracked.has(e.decl.name)) {
      const valued = e.decl.hasInit || e.decl.isRef || constructed.has(e.key) || rangeVars.has(e.decl.name);
      push({ name: e.decl.name, ...(valued ? {} : { uninit: true }) });
    }
    const asg = ASSIGN.exec(e.body);
    const inc = INCDEC.exec(e.body);
    const lambda = LAMBDA.exec(e.body);
    if (asg) {
      target(keyOf(Number(asg[1]), Number(asg[2])), asg[3] === '=' && !/OperatorCall/.test(e.annotation));
    } else if (inc) {
      target(keyOf(Number(inc[1] ?? inc[3]), Number(inc[2] ?? inc[4])), false);
    } else if (lambda) {
      // The captured variables are the bare names right before the lambda.
      for (let k = e.idx - 1; k >= 1; k--) {
        const c = elems.get(keyOf(e.block, k));
        if (!c?.varRef || c.annotation || (consumers.get(c.key) ?? []).length) break;
        const o = origin(c.key);
        if (o && !o.constView && byReference(lambda[1], c.varRef)) {
          push({ name: o.name, via: 'capture' });
          aliases.set(c.key, o.name);
        }
      }
    } else if (!e.declStmt) {
      // The begin() and end() of a range-for don't change the range.
      const next = elems.get(keyOf(e.block, e.idx + 1));
      const call = /^__(?:begin|end)\d*$/.test(next?.decl?.name ?? '') ? null : CALL.exec(e.body);
      if (call) {
        // obj.method(…): the callee, behind its function-to-pointer cast, is a member of obj.
        let callee = one(call);
        for (let guard = 0; callee && guard < 5 && /^\(*\[B\d+\.\d+\]\)*$/.test(callee.body); guard++) {
          callee = one(/\[B(\d+)\.(\d+)\]/.exec(callee.body)!);
        }
        const member = callee ? /^\(*\[B(\d+)\.(\d+)\]\)*(?:\.|->)[A-Za-z_~$]/.exec(callee.body) : null;
        if (member) handed(keyOf(Number(member[1]), Number(member[2])));
        for (const k of refsIn(call[3])) handed(k);
      }
    }
    return out;
  };
  const passesOn = (user: Elem) =>
    /CastExpr, /.test(user.annotation) || /^\(+\[B\d+\.\d+\]\)+$/.test(user.body) || /^\[B\d+\.\d+\] [+-] \[B\d+\.\d+\]$/.test(user.body);
  /** A pointer into a variable that outlives the expression: stored, returned, compared. */
  const kept = (key: string, guard = 0): boolean => {
    const by = (consumers.get(key) ?? []).filter((c) => !c.startsWith('T'));
    if (!by.length) return true; // the value of a declaration or of the statement
    return by.some((c) => {
      const user = elems.get(c)!;
      const self = selfIn(key);
      // an argument or the object of a call: the call's own write stands for it
      if (CALL.test(user.body) && !new RegExp(`^\\(*${self}\\)*\\(`).test(user.body)) return false;
      // a[i], p->f, *p: used on the spot
      if (new RegExp(`^\\(*${self}\\)*(?:\\[|->)|^\\*\\s*\\(*${self}\\)*$`).test(user.body)) return false;
      return passesOn(user) ? guard < 12 && kept(c, guard + 1) : true;
    });
  };
  /** The pointer this element loads is followed: `*p`, `p[i]`, `p->f`, `*p++`, or a call gets it. */
  const followed = (key: string, guard = 0): boolean =>
    (consumers.get(key) ?? []).some((c) => {
      const user = elems.get(c);
      if (!user) return false;
      const self = selfIn(key);
      if (new RegExp(`^\\(*${self}\\)*(?:\\[|->)|^\\*\\s*\\(*${self}\\)*$`).test(user.body)) return true;
      if (CALL.test(user.body)) return true;
      // s.ptr->f: the pointer is a field of the variable
      const field = new RegExp(`^\\(*${self}\\)*\\.[A-Za-z_$]`).test(user.body);
      return (field || passesOn(user) || INCDEC.test(user.body)) && guard < 12 && followed(c, guard + 1);
    });
  /** The field a read of this element selects first: `f` for `p->f`, `(*p).f`, `a[i].f`, `s.f.g`. */
  const firstField = (key: string, guard = 0): string | undefined => {
    const by = consumers.get(key) ?? [];
    const user = by.length === 1 ? elems.get(by[0]) : undefined;
    if (!user) return undefined;
    const self = selfIn(key);
    const f = new RegExp(`^\\(*${self}\\)*(?:\\.|->)([A-Za-z_$][\\w$]*)$`).exec(user.body);
    if (f) {
      // a method: the call gets the whole object
      const called = (consumers.get(user.key) ?? []).some((c) => new RegExp(`^\\(*${selfIn(user.key)}\\)*\\(`).test(elems.get(c)?.body ?? ''));
      return called ? undefined : f[1];
    }
    const step = passesOn(user) || new RegExp(`^\\(*${self}\\)*\\[|^\\*\\s*\\(*${self}\\)*$`).test(user.body);
    return step && guard < 12 ? firstField(user.key, guard + 1) : undefined;
  };
  const writes = new Map<string, Write[]>();
  for (const e of elems.values()) {
    const w = writesOf(e);
    if (w.length) writes.set(e.key, w);
    // `&x`, or an array's name as a pointer
    if (/^&\s*\(*\[B\d+\.\d+\]\)*$/.test(e.body) || /CastExpr, ArrayToPointerDecay, /.test(e.annotation)) {
      const o = origin(e.key);
      if (!o || o.loaded || !kept(e.key)) continue;
      writeBases.add(o.key!); // the address, not the value
      const range = /^__range(\d*)$/.exec(elems.get(o.key!)!.varRef!);
      if (!o.constView && (!range || writtenRanges.has(range[1]))) aliases.set(e.key, o.name);
    }
  }
  /** The variables whose earlier definitions an element reads. */
  const readsOf = (e: Elem): { name: string; part?: string; through?: boolean; handed?: boolean }[] => {
    if (e.dtor) {
      const v = e.dtor.name ?? declName(e.dtor.key);
      return v && tracked.has(v) ? [{ name: v }] : [];
    }
    if (!e.varRef || !tracked.has(e.varRef)) return [];
    const t = refTarget.get(e.varRef);
    const value = !assigned.has(e.key) && !writeBases.has(e.key);
    const part = t?.part ?? firstField(e.key);
    const how = {
      ...(part ? { part } : {}),
      ...((followed(e.key) && !derefBases.has(e.key)) || t?.loaded ? { through: true } : {}),
      ...(handedKeys.has(e.key) ? { handed: true } : {}),
    };
    if (!t) return value ? [{ name: e.varRef, ...how }] : [];
    // through a reference: its binding (which object), and the object's value
    return [...(value || bindingReads.has(e.key) ? [{ name: e.varRef }] : []), ...(value ? [{ name: t.name, ...how }] : [])];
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
      const written: Write[] = [];
      const addr: string[] = [];
      const reads: string[] = [];
      const through: string[] = [];
      const fields = new Map<string, string[] | null>();
      const notHanded = new Set<string>();
      const set = new Set<string>();
      for (const x of list.slice(start, k + 1)) {
        for (const r of readsOf(x)) {
          if (set.has(r.name)) continue;
          if (!reads.includes(r.name)) reads.push(r.name);
          if (r.through && !through.includes(r.name)) through.push(r.name);
          if (!r.handed) notHanded.add(r.name);
          const f = fields.get(r.name);
          if (!r.part) fields.set(r.name, null);
          else if (f === undefined) fields.set(r.name, [r.part]);
          else if (f && !f.includes(r.part)) f.push(r.part);
        }
        for (const w of writes.get(x.key) ?? []) {
          if (!w.via) set.add(w.name);
          if (!written.some((y) => sameWrite(y, w))) written.push(w);
        }
        const a = aliases.get(x.key);
        if (a && !addr.includes(a)) addr.push(a);
      }
      const handed = reads.filter((v) => !notHanded.has(v));
      const parts = Object.fromEntries([...fields].filter((f): f is [string, string[]] => f[1] !== null));
      const sameReads = reads.length === use.length && reads.every((v) => use.includes(v));
      const feeds = by
        .filter((c) => !c.startsWith('T') && elems.get(c)!.block !== b.id)
        .map((c) => ({ block: elems.get(c)!.block, elem: elems.get(c)!.idx }));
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
        ...(written.length ? { writes: written } : {}),
        ...(sameReads ? {} : { reads: sorted(reads) }),
        ...(Object.keys(parts).length ? { parts } : {}),
        ...(through.length ? { through: sorted(through) } : {}),
        ...(handed.length ? { handed: sorted(handed) } : {}),
        ...(addr.length ? { addr } : {}),
        ...(feeds.length ? { feeds } : {}),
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
