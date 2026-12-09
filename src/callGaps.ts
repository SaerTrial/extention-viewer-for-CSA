// Why a call in the exploded graph was not inlined, and which option changes it.
//
// The analyzer doesn't say. What the extension has: the call's kind and text
// (egraphCalls), the callee's qualified name (the TU call graph lists each
// function's callees), the functions with a body in this file, the CTU index and
// what CTU loaded and failed to import in this run, and the two files' compile
// commands. explainCall() goes from the reasons that can be checked to the ones
// that are only what is left, and words the latter as such ("probably").
import type { CtuIndex } from './ctu';
import type { EGraphCallSite, EGraphFrame, SourceLoc } from './egraphCalls';
import type { CallGraphEdge, CtuImportError } from './parsers';

export interface OptionFix {
  option: string;
  value: string;
}

export type CallReasonKind =
  | 'ctu-phase1'
  | 'bifurcated'
  | 'some-paths'
  | 'allocator'
  | 'ctu-off'
  | 'ctu-language'
  | 'ctu-dialect'
  | 'ctu-target'
  | 'ctu-import'
  | 'ctu-threshold'
  | 'ctu-not-loaded'
  | 'container'
  | 'stdlib'
  | 'c++-inlining'
  | 'ipa'
  | 'pointer'
  | 'builtin'
  | 'construction'
  | 'ambiguous'
  | 'variadic'
  | 'limits'
  | 'no-body';

export interface CallReason {
  kind: CallReasonKind;
  /** One line for the Calls list. */
  text: string;
  /** Not a gap: the call is inlined on another path of this graph, or never has a body. */
  info?: boolean;
  /** Analyzer options that change it; all of them together. */
  fixes?: OptionFix[];
  /** Places to look at: where an import failed. */
  links?: SourceLoc[];
  /** The callee's qualified name, when the call graph or the call itself gives one. */
  callee?: string;
  /** Something the panel can do about it. */
  action?: 'buildCtu';
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** "std::vector<int>::operator[]" → ["std", "vector<int>", "operator[]"]: `::` outside <> and (). */
export function nameParts(name: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < name.length; i++) {
    if (depth === 0 && i === start && name.startsWith('operator', i) && !/\w/.test(name[i + 8] ?? '')) {
      // The rest is an operator's name: operator<, operator(), operator[], operator int
      break;
    }
    const c = name[i];
    if (c === '<' || c === '(') {
      depth++;
    } else if (c === '>' || c === ')') {
      depth = Math.max(0, depth - 1);
    } else if (c === ':' && name[i + 1] === ':' && depth === 0) {
      parts.push(name.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  parts.push(name.slice(start));
  return parts.filter(Boolean);
}

/** "vector<int>" → "vector"; an operator name is kept as it is. */
function bare(part: string): string {
  return /^operator\b/.test(part) ? part : part.replace(/<.*$/, '');
}

/** A qualified name without template arguments, to compare names from different sources. */
export function plainName(name: string): string {
  return nameParts(name).map(bare).join('::');
}

const lastPart = (name: string) => bare(nameParts(name).pop() ?? name);

function isConstructorName(name: string): boolean {
  const p = nameParts(name).map(bare);
  return p.length >= 2 && p[p.length - 1] === p[p.length - 2];
}

// Classes clang takes for containers (they have begin(), iterator or iterator_category) in the standard library.
const STD_CONTAINER =
  /^(std|__gnu_cxx)::(__\w+::)*(vector|deque|list|forward_list|array|basic_string|basic_string_view|span|set|multiset|map|multimap|unordered_set|unordered_map|unordered_multiset|unordered_multimap|initializer_list|valarray|stack|queue|priority_queue|_Rb_tree\w*|_Hashtable\w*|_Deque_\w+|_List_\w+|_Fwd_list_\w+|_Bit_\w+|\w*iterator\w*)::/;

/** "geo::scale(mode)" → "geo::scale": the text before the call's argument list. */
export function calleeText(text: string): string {
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text[i];
    if (c === '"' || c === "'") {
      // skip a literal backwards
      let j = i - 1;
      while (j >= 0 && (text[j] !== c || text[j - 1] === '\\')) {
        j--;
      }
      i = j;
    } else if (c === ')') {
      depth++;
    } else if (c === '(') {
      depth--;
      if (depth === 0) {
        return text.slice(0, i).trim();
      }
    }
  }
  return text.trim();
}

const IMPLICIT = /^(destructor|implicit call)$/;
const CTOR_KIND = /^(CXXConstructExpr|CXXTemporaryObjectExpr|CXXInheritedCtorInitExpr)$/;
const MEMBER_KIND = /^(CXXMemberCallExpr|CXXOperatorCallExpr|destructor)$/;

export interface Callee {
  /** Qualified name: unique among the caller's callees in the call graph, or what the call itself names. */
  name?: string;
  /** With no single name: the callees of the caller this call could be. */
  candidates?: string[];
  /** The call expression names a function (not a variable or another expression). */
  direct: boolean;
}

/**
 * Who a call site calls. The dump has only the expression ("c.step()"), so the
 * name comes from the callees the call graph lists for the calling function.
 */
export function resolveCallee(site: Pick<EGraphCallSite, 'kind' | 'text'>, caller: string | undefined, edges: CallGraphEdge[]): Callee {
  if (IMPLICIT.test(site.kind)) {
    return { name: site.text, direct: true };
  }
  if (site.kind === 'CXXNewExpr') {
    return { name: 'operator new', direct: true };
  }
  if (site.kind === 'CXXDeleteExpr') {
    return { name: 'operator delete', direct: true };
  }
  const callees = [...new Set(edges.filter((e) => e.caller === caller).map((e) => e.callee))];
  const pick = (list: string[]): Callee => {
    if (list.length === 1 || (list.length > 1 && new Set(list.map(plainName)).size === 1)) {
      return { name: list[0], direct: true };
    }
    // Among standard library candidates the allocator's are trivial and inlined: the container's is the one left out.
    const containers = list.filter((c) => STD_CONTAINER.test(plainName(c)));
    if (containers.length === 1 && list.every((c) => /^(std|__gnu_cxx)::/.test(c))) {
      return { name: containers[0], direct: true };
    }
    return { candidates: list.length ? list : undefined, direct: true };
  };
  if (CTOR_KIND.test(site.kind)) {
    return pick(callees.filter(isConstructorName));
  }
  if (site.kind === 'CXXOperatorCallExpr') {
    return pick(callees.filter((c) => /^operator\b/.test(lastPart(c))));
  }
  let expr = calleeText(site.text);
  if (!/operator/.test(expr)) {
    expr = expr.replace(/<[^<>]*(<[^<>]*>[^<>]*)*>$/, '');
  }
  const member = /(?:\.|->)\s*(~?[A-Za-z_]\w*)$/.exec(expr);
  const plain = /^(?:::)?(?:[A-Za-z_]\w*::)*~?[A-Za-z_]\w*$/.test(expr);
  if (!member && !plain) {
    // (*fp)(x), table[i](x), make()(x)
    return { direct: false };
  }
  const simple = member ? member[1] : lastPart(expr);
  let found = callees.filter((c) => lastPart(c) === simple);
  if (!member && found.length > 1) {
    const q = plainName(expr.replace(/^::/, ''));
    const exact = found.filter((c) => plainName(c) === q || plainName(c).endsWith('::' + q));
    found = exact.length ? exact : found;
  }
  if (found.length) {
    return pick(found);
  }
  if (!member && /^(::)?__builtin_/.test(expr)) {
    return { name: expr.replace(/^::/, ''), direct: true };
  }
  // No edge: the call graph has direct calls only, so a plain name here is a variable (a function pointer).
  return member ? { direct: true } : { name: undefined, direct: false };
}

// ---------------------------------------------------------------------------
// Two translation units
// ---------------------------------------------------------------------------

function language(file: string, flags: string[]): 'c' | 'c++' | 'objc' | undefined {
  const x = flags.lastIndexOf('-x');
  const lang = x >= 0 ? flags[x + 1] : flags.map((f) => /^-x(.+)$/.exec(f)?.[1]).filter(Boolean).pop();
  if (lang) {
    return /objective/.test(lang) ? 'objc' : /\+\+/.test(lang) ? 'c++' : /^c\b|^c-/.test(lang) ? 'c' : undefined;
  }
  if (/\.(cc|cpp|cxx|c\+\+|C|CPP|cp|ii)$/.test(file)) {
    return 'c++';
  }
  if (/\.(c|i)$/.test(file)) {
    return 'c';
  }
  return /\.mm?$/.test(file) ? 'objc' : undefined;
}

/** Whether a translation unit is C++, from its file name and `-x`. */
export function isCxxUnit(file: string, flags: string[]): boolean {
  return language(file, flags) === 'c++';
}

function stdFlag(flags: string[]): string | undefined {
  return flags.map((f) => /^--?std=(.+)$/.exec(f)?.[1]).filter(Boolean).pop();
}

/** The C++ levels clang's CTU compares (CPlusPlus11, 14, 17, 20): 0, 11, 14, 17 or 20. */
function cxxLevel(std: string | undefined, clangMajor?: number): number {
  if (!std) {
    // clang's default: gnu++17 since 16, gnu++14 before
    return clangMajor !== undefined && clangMajor < 16 ? 14 : 17;
  }
  const v = /(\d\w)$/.exec(std)?.[1] ?? '';
  const map: Record<string, number> = { '98': 0, '03': 0, '11': 11, '0x': 11, '14': 14, '1y': 14, '17': 17, '1z': 17 };
  return v in map ? map[v] : 20;
}

function targetFlag(flags: string[]): string | undefined {
  for (let i = flags.length - 1; i >= 0; i--) {
    const m = /^--target=(.+)$/.exec(flags[i]);
    if (m) {
      return m[1];
    }
    if ((flags[i] === '-target' || flags[i] === '--target') && flags[i + 1]) {
      return flags[i + 1];
    }
  }
  return flags.filter((f) => /^-m(32|64|x32)$/.test(f)).pop();
}

export interface CompileUnit {
  file: string;
  flags: string[];
}

/**
 * Why CTU won't import from `other` into `self`, from their compile commands:
 * clang refuses, without a diagnostic, when one is C and the other C++, when
 * their C++ standards differ, or when their targets do.
 */
export function compileMismatch(self: CompileUnit, other: CompileUnit, clangMajor?: number): { kind: CallReasonKind; text: string } | undefined {
  const base = (f: string) => f.replace(/^.*[\\/]/, '');
  const [la, lb] = [language(self.file, self.flags), language(other.file, other.flags)];
  if (la && lb && (la === 'c++') !== (lb === 'c++')) {
    return { kind: 'ctu-language', text: `${base(other.file)} is ${lb === 'c++' ? 'C++' : 'C'}, this file is ${la === 'c++' ? 'C++' : 'C'}: CTU doesn't import across the two` };
  }
  if (la === 'c++' && lb === 'c++') {
    const [sa, sb] = [stdFlag(self.flags), stdFlag(other.flags)];
    if (cxxLevel(sa, clangMajor) !== cxxLevel(sb, clangMajor)) {
      const show = (s?: string) => (s ? `-std=${s}` : "clang's default standard");
      return { kind: 'ctu-dialect', text: `${base(other.file)} is compiled with ${show(sb)}, this file with ${show(sa)}: CTU doesn't import across C++ standards` };
    }
  }
  const [ta, tb] = [targetFlag(self.flags), targetFlag(other.flags)];
  if (ta !== tb) {
    return { kind: 'ctu-target', text: `${base(other.file)} is compiled for ${tb ?? 'the default target'}, this file for ${ta ?? 'the default target'}: CTU doesn't import across targets` };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Reasons
// ---------------------------------------------------------------------------

export interface GapContext {
  /** The function the graph starts in, without its parameter list. */
  top?: string;
  frames: EGraphFrame[];
  /** The TU call graph. */
  edges: CallGraphEdge[];
  /** Functions with a body in this translation unit, as the analyzer names them: "geo::area(int)". */
  bodies: string[];
  /** analyzer-config values in effect; an option that isn't here has clang's default. */
  config: Record<string, string>;
  /** The file is C++. */
  cxx: boolean;
  ctu: {
    on: boolean;
    /** Where the index is (ctu-dir), for the option that turns CTU on. */
    dir?: string;
    index?: CtuIndex;
    /** How many sources of compile_commands.json the index was built without (sourcesNotInIndex). */
    notIndexed?: number;
    /** Sources whose AST CTU loaded in this run (ctuLoadedSources). */
    loaded: string[];
    importErrors: CtuImportError[];
    /** compileMismatch() of this file and the source a definition is in. */
    mismatch?: (source: string) => { kind: CallReasonKind; text: string } | undefined;
  };
}

const DEFAULTS: Record<string, string> = {
  ipa: 'dynamic-bifurcate',
  'c++-inlining': 'destructors',
  'c++-container-inlining': 'false',
  'c++-stdlib-inlining': 'true',
  'c++-template-inlining': 'true',
  'ctu-import-threshold': '24',
  'ctu-import-cpp-threshold': '8',
  'ctu-phase1-inlining': 'small',
  'max-inlinable-size': '100',
  '-analyzer-inline-max-stack-depth': '5',
};

const baseName = (f: string) => f.replace(/^.*[\\/]/, '');

function isLoaded(source: string, loaded: string[]): boolean {
  const norm = (f: string) => f.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1');
  const s = norm(source);
  return loaded.some((l) => norm(l).endsWith(s.startsWith('/') ? s : '/' + s) || norm(l) === s);
}

/** What stops a function that has a body: the inlining limits, which the dump can't tell apart. */
function limits(callee: string | undefined, where: string, depth: number, ctx: GapContext, variadic = false): CallReason {
  const opt = (k: string) => ctx.config[k] ?? DEFAULTS[k];
  if (variadic) {
    return { kind: 'variadic', callee, text: `${where}; it takes "...", and the analyzer never inlines a variadic function` };
  }
  const maxDepth = Number(opt('-analyzer-inline-max-stack-depth'));
  if (Number.isFinite(maxDepth) && depth + 1 >= maxDepth) {
    return {
      kind: 'limits',
      callee,
      text: `${where}; probably the stack depth: ${depth + 1} calls deep here, and beyond -analyzer-inline-max-stack-depth ${maxDepth} only small functions are inlined`,
      fixes: [{ option: '-analyzer-inline-max-stack-depth', value: String(maxDepth * 2) }],
    };
  }
  const size = opt('max-inlinable-size');
  return {
    kind: 'limits',
    callee,
    text: `${where}; probably an inlining limit: more than ${size} CFG blocks (max-inlinable-size), or a large function inlined too often (max-times-inline-large)`,
    fixes: [{ option: 'max-inlinable-size', value: String(Math.max(Number(size) * 4 || 400, 400)) }],
  };
}

/**
 * Why `site` was not inlined (on the paths where it was not), or undefined for
 * a call that was never evaluated conservatively.
 */
export function explainCall(site: EGraphCallSite, ctx: GapContext): CallReason | undefined {
  if (!site.opaque.length) {
    return undefined;
  }
  const opt = (k: string) => ctx.config[k] ?? DEFAULTS[k];
  const callerFrame = ctx.frames[site.caller];
  const caller = callerFrame?.callee ?? (site.caller === 0 ? ctx.top : undefined);
  const callee = resolveCallee(site, caller, ctx.edges);
  const name = callee.name;

  if (site.inlined.length) {
    const into = site.inlined.map((i) => ctx.frames[i]).filter(Boolean);
    if (into.some((f) => f.foreign)) {
      return {
        kind: 'ctu-phase1',
        info: true,
        callee: name,
        text: `CTU's first phase doesn't inline a function from another file with more than ${ctx.config['ipa-always-inline-size'] ?? '3'} CFG blocks; the second phase did`,
        fixes: opt('ctu-phase1-inlining') === 'all' ? undefined : [{ option: 'ctu-phase1-inlining', value: 'all' }],
      };
    }
    if (MEMBER_KIND.test(site.kind)) {
      return { kind: 'bifurcated', info: true, callee: name, text: 'dynamic type not known: the path is split, inlined on one side (ipa=dynamic-bifurcate)' };
    }
    return { kind: 'some-paths', info: true, callee: name, text: 'inlined on other paths of this graph' };
  }

  if (name && /^__builtin_/.test(name)) {
    return { kind: 'builtin', info: true, callee: name, text: 'a compiler builtin: it has no body, and the engine evaluates the ones it knows' };
  }
  if (opt('ipa') === 'none') {
    return { kind: 'ipa', callee: name, text: 'ipa=none: nothing is inlined', fixes: [{ option: 'ipa', value: 'dynamic-bifurcate' }] };
  }
  if (name && /^operator (new|delete)\b/.test(lastPart(name)) && !ctx.bodies.some((b) => plainName(b.replace(/\(.*$/, '')) === plainName(name))) {
    return { kind: 'allocator', info: true, callee: name, text: `${name} has no body: the engine and the allocation checkers model it` };
  }

  // A definition in another translation unit.
  const defs = name ? ctx.ctu.index?.find(name) ?? [] : [];
  if (defs.length) {
    const def = defs[0];
    const src = baseName(def.source);
    if (!ctx.ctu.on) {
      return {
        kind: 'ctu-off',
        callee: name,
        text: `its body is in ${src}; CTU is off for this file`,
        fixes: ctx.ctu.dir ? [{ option: 'experimental-enable-naive-ctu-analysis', value: 'true' }, { option: 'ctu-dir', value: ctx.ctu.dir }] : undefined,
      };
    }
    const mismatch = ctx.ctu.mismatch?.(def.source);
    if (mismatch) {
      return { ...mismatch, callee: name };
    }
    if (!isLoaded(def.source, ctx.ctu.loaded)) {
      const key = ctx.cxx ? 'ctu-import-cpp-threshold' : 'ctu-import-threshold';
      const limit = Number(opt(key));
      if (Number.isFinite(limit) && ctx.ctu.loaded.length >= limit) {
        return {
          kind: 'ctu-threshold',
          callee: name,
          text: `its body is in ${src}, which CTU did not load: it had already loaded ${limit} translation unit${limit === 1 ? '' : 's'}, the limit (${key}=${limit})`,
          fixes: [{ option: key, value: String(Math.max(limit * 4, 32)) }],
        };
      }
      return { kind: 'ctu-not-loaded', callee: name, text: `its body is in ${src}, but CTU did not load that AST in this run` };
    }
    const errs = ctx.ctu.importErrors;
    if (errs.length) {
      const inSource = errs.filter((e) => baseName(e.file) === src);
      const shown = inSource.length ? inSource : errs;
      const nodes = [...new Set(shown.map((e) => e.node))];
      return {
        kind: 'ctu-import',
        callee: name,
        text:
          `${inSource.length ? '' : 'probably '}CTU could not import its body from ${src}: clang's ASTImporter doesn't support ` +
          `${nodes.slice(0, 3).join(', ')}${nodes.length > 3 ? ` and ${nodes.length - 3} more node kinds` : ''}`,
        links: shown.slice(0, 4).map((e) => ({ file: e.file, line: e.line, column: e.column })),
      };
    }
    return limits(name, `its body is in ${src}, which CTU loaded without an import error`, callerFrame?.depth ?? 0, ctx, defs.every((d) => d.variadic));
  }

  if (!name && callee.candidates) {
    const c = callee.candidates;
    return { kind: 'ambiguous', text: `one of ${c.slice(0, 3).join(', ')}${c.length > 3 ? ` (${c.length} candidates)` : ''}: the dump doesn't say which` };
  }

  // The analyzer inlines a constructor or destructor only when it has modeled the object.
  const construction = (where: string): CallReason => ({
    kind: 'construction',
    callee: name,
    text:
      `${where}; a ${site.kind === 'destructor' ? 'destructor' : 'constructor'} is inlined only for an object the analyzer modeled ` +
      '(not for temporaries in default arguments, array elements, some copies)',
  });

  if (name && /^(std|__gnu_cxx)::/.test(name)) {
    if (STD_CONTAINER.test(plainName(name))) {
      if (opt('c++-container-inlining') !== 'true') {
        return {
          kind: 'container',
          callee: name,
          text: 'a method of a standard container: not inlined while c++-container-inlining=false',
          fixes: [{ option: 'c++-container-inlining', value: 'true' }],
        };
      }
    }
    if (opt('c++-stdlib-inlining') === 'false') {
      return { kind: 'stdlib', callee: name, text: 'a standard library function: c++-stdlib-inlining=false', fixes: [{ option: 'c++-stdlib-inlining', value: 'true' }] };
    }
    if (CTOR_KIND.test(site.kind) || site.kind === 'destructor') {
      return construction('a standard library class');
    }
    return limits(name, 'a standard library function', callerFrame?.depth ?? 0, ctx);
  }

  if (ctx.cxx && opt('c++-inlining') !== 'destructors') {
    const mode = opt('c++-inlining');
    const blocked =
      mode === 'none'
        ? /^CXX|^destructor$/.test(site.kind)
        : mode === 'methods'
          ? CTOR_KIND.test(site.kind) || site.kind === 'destructor'
          : mode === 'constructors' && site.kind === 'destructor';
    if (blocked) {
      return { kind: 'c++-inlining', callee: name, text: `c++-inlining=${mode} leaves this kind of call out`, fixes: [{ option: 'c++-inlining', value: 'destructors' }] };
    }
  }

  if (!callee.direct) {
    return { kind: 'pointer', text: 'a call through a pointer or another expression: its target is not known on this path' };
  }

  const here = name === undefined ? [] : ctx.bodies.filter((b) => plainName(b.replace(/\(.*$/, '')) === plainName(name));
  const hasBody = name !== undefined && (here.length > 0 || ctx.edges.some((e) => e.caller === name));
  if (hasBody) {
    if (here.length && here.every((b) => /\.\.\.\)$/.test(b))) {
      return limits(name, 'has a body in this file', callerFrame?.depth ?? 0, ctx, true);
    }
    if (CTOR_KIND.test(site.kind) || site.kind === 'destructor') {
      return construction('has a body in this file');
    }
    if (MEMBER_KIND.test(site.kind)) {
      return {
        kind: 'limits',
        callee: name,
        text: 'has a body here; for a virtual call the dynamic type is not known, otherwise an inlining limit (max-inlinable-size, stack depth)',
        fixes: opt('ipa') === 'dynamic-bifurcate' ? undefined : [{ option: 'ipa', value: 'dynamic-bifurcate' }],
      };
    }
    return limits(name, 'has a body in this file', callerFrame?.depth ?? 0, ctx);
  }

  const checked = ctx.ctu.index ? "this file's functions and the CTU index" : "this file's functions";
  // An index older than the project: the body may be in a file it does not have yet.
  const added = ctx.ctu.index ? ctx.ctu.notIndexed ?? 0 : 0;
  return {
    kind: 'no-body',
    callee: name,
    text:
      `no body found in ${checked}` +
      (!ctx.ctu.index
        ? '; if it is defined in another file, build the CTU index'
        : added
          ? `; the index was built without ${added} file${added === 1 ? '' : 's'} that compile_commands.json has now`
          : ': a library function, or a file that is not in compile_commands.json'),
    action: !ctx.ctu.index || added ? 'buildCtu' : undefined,
  };
}

/**
 * Whether the reason says the callee has a body the analyzer could have gone into:
 * one in another file, or one it left out for an option or a limit. Not a call
 * that is inlined on other paths, and not one whose body nothing knows of.
 */
export function hasBodyElsewhere(r: CallReason | undefined): boolean {
  return !!r && !r.info && !['no-body', 'pointer', 'ambiguous', 'builtin', 'allocator'].includes(r.kind);
}

/** explainCall() for every call site that was not inlined somewhere, by site key. */
export function explainCalls(sites: EGraphCallSite[], ctx: GapContext): Record<string, CallReason> {
  const out: Record<string, CallReason> = {};
  for (const s of sites) {
    const r = explainCall(s, ctx);
    if (r) {
      out[s.key] = r;
    }
  }
  return out;
}
