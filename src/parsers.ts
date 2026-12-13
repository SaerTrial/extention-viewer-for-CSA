// Parsers for the textual output of the Clang Static Analyzer debug checkers.
// Formats were checked against clang 18. Older/newer clang versions may differ
// slightly; every parser is tolerant and keeps unknown lines out of the result
// instead of throwing.

import * as fs from 'fs';
import * as readline from 'readline';

export interface CfgBlock {
  id: number;
  label: string; // e.g. "B4", "B5 (ENTRY)", "B1 (NORETURN)"
  isEntry: boolean;
  isExit: boolean;
  stmts: string[]; // "1: a", "2: [B4.1] ..." (numbered elements)
  terminator?: string; // text after "T:"
  preds: number[];
  succs: (number | null)[]; // null = unreachable successor ("NULL")
  /** Successors on edges clang pruned as never taken ("B2(Unreachable)", e.g. `if (0)`). */
  pruned?: number[];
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
  // What a wrapped line continues: clang breaks Preds/Succs lists after 8 blocks,
  // and a range-for terminator prints its body on a second line.
  let last: 'stmt' | 'term' | 'preds' | 'succs' | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\s+$/, '');
    if (!line) {
      continue;
    }
    // " [B4]", " [B5 (ENTRY)]", " [B0 (EXIT)]", " [B1 (NORETURN)]", " [B9 (INDIRECT GOTO DISPATCH)]"
    const blockHdr = /^ \[B(\d+)( \(([A-Z][A-Z ]*)\))?\]$/.exec(line);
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
      last = undefined;
      continue;
    }
    // A function header is a non-indented line (the pretty-printed decl) followed
    // by the ENTRY block. Other non-indented lines end a multi-line element, such as
    // `int d = ({ ... });` or a lambda.
    if (!/^\s/.test(line) && (!blk || /^ \[B\d+/.test(lines.slice(i + 1).find((l) => l.trim()) ?? ''))) {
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
      blk.preds = parseBlockList(preds[1]).ids.filter((x): x is number => x !== null);
      last = 'preds';
      continue;
    }
    const succs = /^Succs \(\d+\):(.*)$/.exec(t);
    if (succs) {
      const list = parseBlockList(succs[1]);
      blk.succs = list.ids;
      if (list.pruned.length) {
        blk.pruned = list.pruned;
      }
      last = 'succs';
      continue;
    }
    if ((last === 'preds' || last === 'succs') && BLOCK_LIST.test(t)) {
      const list = parseBlockList(t);
      if (last === 'preds') {
        blk.preds.push(...list.ids.filter((x): x is number => x !== null));
      } else {
        blk.succs.push(...list.ids);
        if (list.pruned.length) {
          blk.pruned = [...(blk.pruned ?? []), ...list.pruned];
        }
      }
      continue;
    }
    const term = /^T: (.*)$/.exec(t);
    if (term) {
      blk.terminator = term[1];
      last = 'term';
      continue;
    }
    if (/^\d+: /.test(t)) {
      blk.stmts.push(t);
      last = 'stmt';
      continue;
    }
    // Continuation of a multi-line statement (e.g. a pretty-printed lambda) or terminator.
    if (last === 'term' && blk.terminator !== undefined) {
      blk.terminator += ' ' + t;
    } else if (last === 'stmt' && blk.stmts.length) {
      blk.stmts[blk.stmts.length - 1] += ' ' + t;
    }
  }
  return fns.filter((f) => f.blocks.length > 0);
}

const BLOCK_LIST = /^(?:(?:B\d+(?:\(Unreachable\))?|NULL)\s*)+$/;

function parseBlockList(s: string): { ids: (number | null)[]; pruned: number[] } {
  const pruned: number[] = [];
  const ids = s
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => {
      // "B3", "NULL", or "B3(Unreachable)" style tokens.
      const m = /^B(\d+)(\(Unreachable\))?/.exec(tok);
      if (m?.[2]) {
        pruned.push(Number(m[1]));
      }
      return m ? Number(m[1]) : null;
    });
  return { ids, pruned };
}

export interface CallGraphEdge {
  caller: string;
  callee: string;
}

/** Parse `debug.DumpCallGraph` output. */
const OPERATOR_SYMBOL = /^(\(\)|\[\]|->\*|->|<=>|<<=|>>=|<<|>>|&&|\|\||\+\+|--|[-+*/%^&|~!=<>]=?|,)/;
const OPERATOR_WORDS = /^ (?:(?:new|delete)(?:\[\])?|(?:(?:const|volatile|unsigned|signed|long|short|struct|class|enum) )*[\w:]+(?:<[^ ]*>)?(?: ?[*&]+)?)/;

/**
 * The callees of one line of the call graph dump. Names are separated by
 * spaces, and C++ names have spaces of their own: `std::map<int, int>::at`,
 * `f(int)::(anonymous class)::operator()`, `operator new`, `X::operator bool`.
 */
export function splitCallGraphNames(list: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < list.length) {
    while (i < list.length && /\s/.test(list[i])) {
      i++;
    }
    const start = i;
    let depth = 0;
    while (i < list.length) {
      if (list.startsWith('operator', i) && (i === start || list.slice(i - 2, i) === '::') && !/\w/.test(list[i + 8] ?? '')) {
        i += 8;
        const rest = list.slice(i);
        i += (OPERATOR_SYMBOL.exec(rest) ?? OPERATOR_WORDS.exec(rest) ?? [''])[0].length;
        continue;
      }
      const c = list[i];
      if (c === '<' || c === '(') {
        depth++;
      } else if (c === '>' || c === ')') {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && /\s/.test(c)) {
        break;
      }
      i++;
    }
    if (i > start) {
      out.push(list.slice(start, i));
    }
  }
  return out;
}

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
    for (const callee of splitCallGraphNames(m[2])) {
      nodes.add(callee);
      edges.push({ caller, callee });
    }
  }
  return { nodes: [...nodes], edges };
}

export interface LivenessItem {
  /** Variable name, or an expression as short source-like text. */
  name: string;
  /** Where the variable is declared. */
  loc?: string;
  /** The AST dump of a live expression. */
  dump?: string;
}

export interface LivenessEntry {
  block: number;
  items: LivenessItem[];
}

interface AstNode {
  kind: string;
  rest: string;
  kids: AstNode[];
}

/** Read an AST dump (`Kind 0xADDR ...` lines with `|-` / `` `- `` children) into a tree. */
function parseAstDump(lines: string[]): AstNode | undefined {
  let root: AstNode | undefined;
  const stack: { depth: number; node: AstNode }[] = [];
  for (const line of lines) {
    const m = /^([ |`-]*)([A-Z<][\w<>]*)(?: 0x[0-9a-fA-F]+)?(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    const depth = m[1].length / 2;
    const node: AstNode = { kind: m[2], rest: m[3], kids: [] };
    while (stack.length && stack[stack.length - 1].depth >= depth) {
      stack.pop();
    }
    if (stack.length) {
      stack[stack.length - 1].node.kids.push(node);
    } else if (!root) {
      root = node;
    }
    stack.push({ depth, node });
  }
  return root;
}

/** Quoted strings of an AST dump line after its type ("'int'", "'size_t':'unsigned long'"). */
function afterType(rest: string): string[] {
  const body = rest.replace(/^ '[^']*'(?::'[^']*')?/, '');
  return [...body.matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

/** Short source-like text for an expression from its AST dump, e.g. "a && g(b)". */
function exprSource(n: AstNode | undefined): string {
  if (!n) {
    return '?';
  }
  const k = n.kids.map(exprSource);
  switch (n.kind) {
    case 'DeclRefExpr': {
      const m = / \w+ 0x[0-9a-fA-F]+ '([^']+)'/.exec(n.rest);
      return m ? m[1] : 'DeclRefExpr';
    }
    case 'IntegerLiteral':
    case 'FloatingLiteral':
    case 'CharacterLiteral':
    case 'CXXBoolLiteralExpr':
    case 'FixedPointLiteral':
      return n.rest.trim().split(/\s+/).pop() ?? n.kind;
    case 'StringLiteral':
      return /("(?:[^"\\]|\\.)*")\s*$/.exec(n.rest)?.[1] ?? 'StringLiteral';
    case 'CXXNullPtrLiteralExpr':
      return 'nullptr';
    case 'CXXThisExpr':
      return 'this';
    case 'GNUNullExpr':
      return 'NULL';
    case 'ParenExpr':
      return `(${k[0] ?? ''})`;
    case 'CStyleCastExpr':
    case 'CXXStaticCastExpr':
    case 'CXXFunctionalCastExpr': {
      const ty = /^ '([^']*)'/.exec(n.rest)?.[1] ?? '';
      return `(${ty})${k[0] ?? ''}`;
    }
    case 'BinaryOperator':
    case 'CompoundAssignOperator':
      return `${k[0] ?? '?'} ${afterType(n.rest)[0] ?? '?'} ${k[1] ?? '?'}`;
    case 'UnaryOperator': {
      const m = /(prefix|postfix) '([^']+)'/.exec(n.rest);
      return m ? (m[1] === 'prefix' ? m[2] + (k[0] ?? '') : (k[0] ?? '') + m[2]) : k[0] ?? '?';
    }
    case 'ConditionalOperator':
      return `${k[0] ?? '?'} ? ${k[1] ?? '?'} : ${k[2] ?? '?'}`;
    case 'ArraySubscriptExpr':
      return `${k[0] ?? '?'}[${k[1] ?? '?'}]`;
    case 'MemberExpr': {
      const m = / (\.|->)([~\w]+) 0x/.exec(n.rest);
      return m ? `${k[0] ?? ''}${m[1]}${m[2]}` : k[0] ?? 'MemberExpr';
    }
    case 'CallExpr':
    case 'CXXMemberCallExpr':
    case 'CXXOperatorCallExpr':
      return `${k[0] ?? '?'}(${k.slice(1).join(', ')})`;
    case 'UnaryExprOrTypeTraitExpr': {
      const m = / (sizeof|alignof|_Alignof|__alignof|vec_step) (?:'([^']*)')?/.exec(n.rest);
      return m ? `${m[1]}(${m[2] ?? k[0] ?? ''})` : n.kind;
    }
    case 'ImplicitCastExpr':
    case 'ConstantExpr':
    case 'ExprWithCleanups':
    case 'MaterializeTemporaryExpr':
    case 'CXXBindTemporaryExpr':
    case 'FullExpr':
    case 'OpaqueValueExpr':
      return k[0] ?? n.kind;
    default:
      return n.kind;
  }
}

/**
 * Parse `debug.DumpLiveVars` / `debug.DumpLiveExprs` output. Returns one list
 * per function, because the checker prints one section per analyzed body and
 * restarts block numbering each time. Only real entries count: ` name <loc>`
 * lines for variables, AST dumps for expressions. Anything else in the stream
 * (warnings and their source excerpts, clang's "skipped" notes) is ignored.
 */
export function parseLivenessDump(text: string): LivenessEntry[][] {
  const out: LivenessEntry[][] = [];
  let cur: LivenessEntry[] | undefined;
  let entry: LivenessEntry | undefined;
  let kind = '';
  let expr: string[] | undefined;
  const flush = () => {
    if (entry && expr) {
      let name: string;
      try {
        name = exprSource(parseAstDump(expr));
      } catch {
        name = expr[0].split(' ')[0];
      }
      entry.items.push({ name, dump: expr.join('\n') });
    }
    expr = undefined;
  };
  for (const line of text.split(/\r?\n/)) {
    const hdr = /^\[ B(\d+) \(live (variables|expressions) at block exit\) \]/.exec(line);
    if (hdr) {
      flush();
      const block = Number(hdr[1]);
      // Block numbering is descending-sorted per function starting at B0;
      // a B0 header (or a smaller id than the last one) starts a new function.
      if (!cur || (entry && block <= entry.block)) {
        cur = [];
        out.push(cur);
      }
      entry = { block, items: [] };
      kind = hdr[2];
      cur.push(entry);
      continue;
    }
    if (!entry) {
      continue;
    }
    if (kind === 'variables') {
      const v = /^ (\S.*?) <(.+)>$/.exec(line);
      if (v) {
        entry.items.push({ name: v[1], loc: v[2] });
      }
    } else if (/^[A-Z]\w* 0x[0-9a-fA-F]+\b/.test(line)) {
      flush();
      expr = [line];
    } else if (expr && /^[ |]*[|`]-/.test(line)) {
      expr.push(line);
    } else {
      flush();
    }
  }
  flush();
  return out;
}

export interface TreePairs {
  title: string;
  pairs: [number, number][];
  /** clang crashed while printing it. */
  incomplete?: boolean;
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
    } else if (/\(Node#/.test(line)) {
      // e.g. "Immediate dominance tree (Node#,IDom#):"; other chatter is ignored.
      cur = { title: line.trim(), pairs: [] };
      out.push(cur);
    } else if (/^Stack dump:|PLEASE submit a bug report/.test(line)) {
      // clang crashed in the middle of a tree
      if (cur) cur.incomplete = true;
      cur = undefined;
      break;
    }
  }
  return out;
}

/** What a diagnostic highlights, in its own file: from a line and column up to, not including, another. */
export interface DiagnosticRange {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface Diagnostic {
  file: string;
  line: number;
  column: number;
  severity: string;
  message: string;
  checker?: string;
  /** With -fdiagnostics-print-source-range-info: the ranges clang underlines. A report's are what its checker gave it, or else its statement. */
  ranges?: DiagnosticRange[];
}

/**
 * `file:line:column: ` in front of a diagnostic, with the ranges clang prints
 * behind the column under -fdiagnostics-print-source-range-info:
 * `q.c:5:65:{5:76-5:77}: warning: …`.
 */
const DIAGNOSTIC_AT = String.raw`:(\d+):(\d+):(?:((?:\{\d+:\d+-\d+:\d+\})+):)? `;
/** A line that is a located diagnostic of clang: not part of a checker's dump. */
export const DIAGNOSTIC_LINE = new RegExp(String.raw`^\S.*` + DIAGNOSTIC_AT + '(warning|error|note|remark): ');

/** Parse clang's textual diagnostics (used for debug.ExprInspection etc.). */
export function parseClangDiagnostics(text: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const re = new RegExp('^(.*?)' + DIAGNOSTIC_AT + String.raw`(warning|error|fatal error|note|remark): (.*?)(?: \[([\w.,-]+)\])?$`);
  for (const line of progressLines(text)) {
    const m = re.exec(line);
    if (m) {
      const ranges = [...(m[4] ?? '').matchAll(/\{(\d+):(\d+)-(\d+):(\d+)\}/g)].map((r) => ({
        line: Number(r[1]),
        column: Number(r[2]),
        endLine: Number(r[3]),
        endColumn: Number(r[4]),
      }));
      out.push({
        file: m[1],
        line: Number(m[2]),
        column: Number(m[3]),
        severity: m[5],
        message: m[6],
        checker: m[7],
        ...(ranges.length ? { ranges } : {}),
      });
    }
  }
  return out;
}

/** Compile errors: clang does not analyze a TU that has any. */
export function compileErrors(diags: Diagnostic[]): Diagnostic[] {
  return diags.filter((d) => (d.severity === 'error' || d.severity === 'fatal error') && !isCtuImportDiagnostic(d));
}

/**
 * `lib.cpp:21:33: error: cannot import unsupported AST node CXXParenListInitExpr`:
 * clang's ASTImporter could not bring a definition from another translation unit
 * into this one (CTU). The location is in the other file or in a header it
 * includes, the exit code stays 0, and the call is evaluated without inlining.
 */
export interface CtuImportError {
  /** The AST node kind the importer doesn't support. */
  node: string;
  file: string;
  line: number;
  column: number;
  count: number;
}

const CTU_IMPORT_ERROR = /^cannot import unsupported AST node (\S+)/;

/** `intmath.h:48: error: import of an external symbol for CTU failed: Failed to load external AST source.` */
const CTU_IMPORT_FAILED = /^import of an external symbol for CTU failed: /;

/**
 * A diagnostic of CTU's importer, not of the file under analysis: neither a compile error nor a
 * report. An unsupported AST node, or a definition CTU could not bring in at all (its AST does
 * not load, for one): the location is the call that needed it.
 */
export function isCtuImportDiagnostic(d: Diagnostic): boolean {
  return CTU_IMPORT_ERROR.test(d.message) || CTU_IMPORT_FAILED.test(d.message);
}

/** The CTU imports that failed as a whole, by why: "Failed to load external AST source." → how many calls. */
export function ctuImportFailures(diags: Diagnostic[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of diags) {
    if (CTU_IMPORT_FAILED.test(d.message)) {
      const why = d.message.replace(CTU_IMPORT_FAILED, '').trim();
      out.set(why, (out.get(why) ?? 0) + 1);
    }
  }
  return out;
}

/** The import failures of a run, each location once. */
export function ctuImportErrors(diags: Diagnostic[]): CtuImportError[] {
  const seen = new Map<string, CtuImportError>();
  for (const d of diags) {
    const m = CTU_IMPORT_ERROR.exec(d.message);
    if (!m) {
      continue;
    }
    const key = `${d.file}:${d.line}:${d.column}:${m[1]}`;
    const e = seen.get(key);
    if (e) {
      e.count++;
    } else {
      seen.set(key, { node: m[1], file: d.file, line: d.line, column: d.column, count: 1 });
    }
  }
  return [...seen.values()];
}

/**
 * Errors clang prints without a source location: a bad flag or analyzer option, a
 * checker name it doesn't know, or a CTU index it can't open. Each distinct message
 * once, with how often it appeared (the CTU error repeats for every call it tries
 * to import).
 */
export function unlocatedErrors(text: string): { message: string; count: number }[] {
  const seen = new Map<string, number>();
  for (const line of progressLines(text)) {
    // "error: ...", "fatal error: ...", "clang-18: error: ..." but not "file.c:3:4: error: ..."
    const m = /^(?:[^\s:]+: )?(?:fatal )?error: (.+)$/.exec(line.trim());
    if (m) {
      seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
    }
  }
  return [...seen].map(([message, count]) => ({ message, count }));
}

/**
 * The lines of clang's output, with what clang printed while it explored a
 * function on lines of its own. With `-analyzer-display-progress` clang prints
 * `ANALYZE (Path, …): file function` when it starts a function and ends the line
 * only when it is done (` : 1.6 ms`). Whatever it prints in between (a CTU
 * import error, `CTU loaded AST file: …`) starts on that line, and the time
 * comes after it on a line of its own. Here the first is split off and the time
 * is back behind the function.
 */
export function progressLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (!text.includes('ANALYZE')) {
    return lines;
  }
  const head = /^(ANALYZE(?: \([^)]*\))?: )(.+)$/;
  const timed = / : [\d.]+ ms$/;
  // "file function" of every complete line: the syntax pass names each function before the path pass.
  const known = new Set<string>();
  for (const l of lines) {
    const m = head.exec(l);
    if (m && timed.test(m[2])) {
      known.add(m[2].replace(timed, ''));
    }
  }
  const out: string[] = [];
  let open = -1; // index in `out` of a function line that waits for its time
  for (const l of lines) {
    const m = head.exec(l);
    if (m) {
      open = -1;
      if (!timed.test(l)) {
        let name = '';
        for (const k of known) {
          if (k.length > name.length && m[2].startsWith(k)) {
            name = k;
          }
        }
        // No complete line names the function: "CTU loaded AST file" still says where its line ends.
        const at = name ? m[1].length + name.length : l.indexOf('CTU loaded AST file: ');
        if (at > 0 && at < l.length) {
          open = out.length;
          out.push(l.slice(0, at), l.slice(at));
          continue;
        }
      }
    } else if (open >= 0 && /^ : [\d.]+ ms$/.test(l)) {
      out[open] += l;
      open = -1;
      continue;
    }
    out.push(l);
  }
  return out;
}

/**
 * The functions `-analyzer-display-progress` names, with the file of each body:
 * `ANALYZE (Syntax): file function : 0.1 ms` (with ipa=none, `ANALYZE: file …`;
 * older clangs print no time).
 *
 * An entry in path mode alone is left out: a lambda's call operator or an
 * implicit member, which the AST visitor never gets to, so no dump has its CFG.
 * Without a path-sensitive checker clang 18 prints those entries on one line,
 * without their time, and the rule of its timer table right behind the last.
 */
function analyzedEntries(text: string): { file: string; name: string }[] {
  const entries: { file: string; name: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('ANALYZE')) {
      continue;
    }
    for (const part of line.trim().split(/(?=ANALYZE(?: \(|: ))/)) {
      const m = /^ANALYZE(?: \(([^)]*)\))?: (.+?) (.+?)(?: : [\d.]+ ms)?$/.exec(part.replace(/===-+=*$/, '').trimEnd());
      if (m && !/^Path\b/.test(m[1] ?? '')) {
        entries.push({ file: m[2], name: m[3] });
      }
    }
  }
  return entries;
}

/** Parse `-analyzer-display-progress` lines into the analyzable function names. */
export function parseAnalyzedFunctions(text: string): string[] {
  return [...new Set(analyzedEntries(text).map((e) => e.name))];
}

/**
 * Where each listed function's body is, as `-analyzer-display-progress` prints
 * it (relative to the compile directory): the file itself, or a header it
 * includes. clang lists the functions of user headers, not of system headers.
 */
export function analyzedFunctionFiles(text: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const e of analyzedEntries(text)) {
    if (!(e.name in files)) {
      files[e.name] = e.file;
    }
  }
  return files;
}

/**
 * Time the analyzer spent exploring paths, in ms, from the output of a run with
 * `-analyzer-display-progress` on one function. clang 18 prints an "Analyzer
 * timers" table whose "Path exploration time" covers the function and everything
 * inlined into it; otherwise use the function's `ANALYZE (Path, …): f.c fn : 1.6 ms`
 * line. (With ipa=none, clang 18 prints that line without the mode, broken in two.)
 */
export function analysisTimeMs(text: string, fn: string): number | undefined {
  const lines = progressLines(text);
  const timer = lines.find((l) => /\bPath exploration time\s*$/.test(l));
  if (timer) {
    // Columns: [user] [system] [user+system] wall, each "0.0024 ( 94.4%)"; wall is always last.
    const cols = [...timer.matchAll(/([\d.]+) \(\s*[\d.]+%\)/g)];
    if (cols.length) {
      return Math.round(Number(cols[cols.length - 1][1]) * 1e4) / 10;
    }
  }
  let total: number | undefined;
  for (const line of lines) {
    const m = /^ANALYZE \(Path[^)]*\): (.+?) (.+) : ([\d.]+) ms$/.exec(line.trim());
    if (m && m[2] === fn) {
      total = (total ?? 0) + Number(m[3]);
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// Exploded graph (`-analyzer-dump-egraph=<file>`, or debug.ViewExplodedGraph)
// ---------------------------------------------------------------------------

/**
 * Node, sink and CallEnter counts of an exploded graph dot file, without
 * decoding the labels: fast enough for graphs too big to parse, and the same
 * numbers parseExplodedGraphDot() gives.
 */
export function countExplodedGraph(dot: string): { nodes: number; sinks: number; calls: number } {
  const counts = { nodes: 0, sinks: 0, calls: 0 };
  for (const line of dot.split('\n')) {
    countEGraphLine(line, counts);
  }
  return counts;
}

function countEGraphLine(line: string, counts: { nodes: number; sinks: number; calls: number }) {
  if (!/^\s*Node0x[0-9a-fA-F]+ \[/.test(line)) {
    return;
  }
  counts.nodes++;
  if (/is_sink\\": 1/.test(line) || /\bcolor="?red\b/.test(line)) {
    counts.sinks++;
  }
  counts.calls += line.match(/\\"kind\\": \\"CallEnter\\"/g)?.length ?? 0;
}

/**
 * countExplodedGraph() on a dot file, read line by line: with the default node
 * budget clang can write more than a gigabyte, more than one string can hold.
 *
 * `watch.progress` gets the bytes read so far, a few times a second (every
 * `watch.everyMs`), and `watch.signal` stops the reading (the counts are then of
 * the part read).
 */
export async function countExplodedGraphFile(
  file: string,
  watch: { progress?: (read: number, total: number) => void; signal?: AbortSignal; everyMs?: number } = {},
): Promise<{ nodes: number; sinks: number; calls: number }> {
  const counts = { nodes: 0, sinks: 0, calls: 0 };
  const total = watch.progress ? fs.statSync(file).size : 0;
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  const every = watch.everyMs ?? 250;
  let told = Date.now();
  let n = 0;
  for await (const line of lines) {
    countEGraphLine(line, counts);
    if (++n % 256 === 0 && Date.now() - told >= every) {
      told = Date.now();
      if (watch.signal?.aborted) {
        break;
      }
      watch.progress?.(input.bytesRead, total);
    }
  }
  input.destroy();
  return counts;
}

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

/**
 * Undo the escaping clang applies when it writes a node's JSON into a dot record
 * label (llvm::DOT::EscapeString): `\\ \" \{ \} \< \> \|` stand for the character,
 * `\l` is the line break the analyzer puts between JSON lines, `\n` is a newline,
 * and `&nbsp;` is its indentation. Decoded in one left-to-right pass, so that an
 * escaped backslash never pairs with the character after it (a string literal such
 * as "%d\n" reaches the label as `\"\\\"%d\\\\n\\\"\"`).
 *
 * EscapeString leaves `\l` alone, so inside a JSON string `\l` is a backslash
 * followed by "l" (C:\lib, "\\l"), not a line break; it is kept as one.
 */
export function unescapeEGraphLabel(label: string): string {
  let s = label;
  // Record labels are wrapped in "{...}".
  if (s.startsWith('{') && s.endsWith('}')) {
    s = s.slice(1, -1);
  }
  s = s.replace(/&nbsp;/g, ' ');
  let out = '';
  let inString = false;
  let escaping = false; // inside a string, the last character was an escaping backslash
  const put = (c: string) => {
    out += c;
    if (escaping) {
      escaping = false;
    } else if (c === '"') {
      inString = !inString;
    } else if (c === '\\' && inString) {
      escaping = true;
    }
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const next = s[i + 1];
    if (c !== '\\' || next === undefined) {
      put(c);
    } else if (next === 'l' || next === 'n') {
      i++;
      if (!inString) {
        put('\n');
      } else if (next === 'n') {
        put('\\');
        put('n'); // a raw newline inside a string: write it as the JSON escape
      } else {
        if (!escaping) {
          put('\\'); // a lone backslash before "l": escape it so the JSON stays valid
        }
        put('\\');
        put('l');
      }
    } else if ('\\"{}<>|'.includes(next)) {
      i++;
      put(next);
    } else {
      put(c);
    }
  }
  return out;
}

type LabelJson = { state_id?: number; program_points?: ProgramPoint[]; program_state?: unknown };

/**
 * Parse a decoded node label. Some state printers write names unescaped (a
 * checker message or a store cluster that contains a quote), which breaks the
 * program state but not the program points before it: keep those when that
 * happens, so the node still gets its id, kind and source location.
 */
function parseNodeLabel(text: string): { json?: LabelJson; complete: boolean } {
  try {
    return { json: JSON.parse(text) as LabelJson, complete: true };
  } catch {
    // fall through
  }
  const cut = text.indexOf('"program_state"');
  if (cut > 0) {
    try {
      return { json: JSON.parse(text.slice(0, cut).replace(/,\s*$/, '') + '}') as LabelJson, complete: false };
    } catch {
      // fall through
    }
  }
  const id = /"state_id":\s*(\d+)/.exec(text);
  return { json: id ? { state_id: Number(id[1]) } : undefined, complete: false };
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
    const { json, complete } = parseNodeLabel(text);
    const points = json?.program_points ?? [];
    const colorAttr = /color="?(\w+)"?/.exec(attrs)?.[1];
    nodes.push({
      id: n[1],
      stateId: json?.state_id,
      points,
      state: complete ? json?.program_state ?? null : null,
      isSink: points.some((p) => p.is_sink) || colorAttr === 'red',
      hasReport: points.some((p) => p.has_report),
      raw: complete ? undefined : text,
    });
  }
  return { nodes, edges };
}

/**
 * Why -analyzer-dump-egraph wrote no file, when clang says so. Release builds of
 * clang 14 and older print this warning instead of dumping the graph.
 */
export function egraphDumpProblem(output: string): string | undefined {
  if (/dumping graph requires assertions/.test(output)) {
    return (
      'This clang cannot dump the exploded graph: it was built without assertions, and clang 14 and older ' +
      'need them for the dump. Reports, stats and the other views still work. For the exploded graph and ' +
      'the checker timelines, use clang 15 or newer, or a clang built with LLVM_ENABLE_ASSERTIONS=ON.'
    );
  }
  return undefined;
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

// ---------------------------------------------------------------------------
// Checker catalog (`clang -cc1 -analyzer-checker-help[-alpha|-developer]`)
// ---------------------------------------------------------------------------

export interface CheckerInfo {
  name: string;
  description: string;
}

export function parseCheckerHelp(text: string): CheckerInfo[] {
  const out: CheckerInfo[] = [];
  let inList = false;
  let cur: CheckerInfo | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^CHECKERS:/.test(line)) {
      inList = true;
      continue;
    }
    if (!inList) {
      continue;
    }
    const m = /^ {2}(\S+)(?:\s+(.*))?$/.exec(line);
    if (m) {
      cur = { name: m[1], description: (m[2] ?? '').trim() };
      out.push(cur);
    } else if (cur && /^\s{3,}\S/.test(line)) {
      cur.description = (cur.description + ' ' + line.trim()).trim();
    } else if (!line.trim()) {
      cur = undefined;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bug reports with their path notes (`-analyzer-output=text`)
// ---------------------------------------------------------------------------

export interface BugReport {
  checker?: string;
  severity: string;
  message: string;
  file: string;
  line: number;
  column: number;
  /** What the warning highlights (Diagnostic.ranges). */
  ranges?: DiagnosticRange[];
  /** Path notes in order; with -analyzer-output=text the last one repeats the message at the bug location. */
  path: Diagnostic[];
  /** Of a whole-TU run (its plist): the function the bug is in (unqualified in C++). */
  function?: string;
  /** Of a whole-TU run: the top-level function the analysis started in, to open the report in (the caller when the bug is in an inlined callee). */
  entry?: string;
  /** The plist's category (Logic error, Memory error, Security…). */
  category?: string;
}

/** Group a flat diagnostics list: each warning/error owns the notes that follow it. */
export function groupReports(diags: Diagnostic[]): BugReport[] {
  const out: BugReport[] = [];
  let cur: BugReport | undefined;
  for (const d of diags) {
    if (d.severity === 'note') {
      cur?.path.push(d);
      continue;
    }
    if (d.severity === 'remark' || isCtuImportDiagnostic(d)) {
      continue;
    }
    cur = {
      checker: d.checker,
      severity: d.severity,
      message: d.message,
      file: d.file,
      line: d.line,
      column: d.column,
      ...(d.ranges ? { ranges: d.ranges } : {}),
      path: [],
    };
    out.push(cur);
  }
  return out;
}

// ---------------------------------------------------------------------------
// debug.Stats
// ---------------------------------------------------------------------------

export interface FunctionStats {
  function: string;
  totalBlocks: number;
  unreachableBlocks: number;
  /** Some block hit the visit limit (-analyzer-max-loop); see sinkPoints. */
  exhausted: boolean;
  /** False when exploration stopped with work left, i.e. the node budget (max-nodes) ran out. */
  emptyWorkList: boolean;
  /** Either limit was hit, so some paths were not explored. */
  budgetHit: boolean;
  /** Where debug.Stats says the analyzer generated a sink because it gave up. */
  sinkPoints: { file: string; line: number; column: number }[];
}

export function parseStats(diags: Diagnostic[]): FunctionStats[] {
  const out: FunctionStats[] = [];
  for (const d of diags) {
    if (d.checker !== 'debug.Stats') {
      continue;
    }
    const m =
      /^(.*) -> Total CFGBlocks: (\d+) \| Unreachable CFGBlocks: (\d+) \| Exhausted Block: (yes|no) \| Empty WorkList: (yes|no)/.exec(
        d.message,
      );
    if (m) {
      out.push({
        function: m[1],
        totalBlocks: Number(m[2]),
        unreachableBlocks: Number(m[3]),
        exhausted: m[4] === 'yes',
        emptyWorkList: m[5] === 'yes',
        budgetHit: m[4] === 'yes' || m[5] === 'no',
        sinkPoints: [],
      });
      continue;
    }
    const s = /^\((.*)\): The analyzer generated a sink at this point/.exec(d.message);
    if (s) {
      const fs = out.find((x) => x.function === s[1]);
      const loc = { file: d.file, line: d.line, column: d.column };
      if (fs) {
        fs.sinkPoints.push(loc);
      } else {
        out.push({ function: s[1], totalBlocks: 0, unreachableBlocks: 0, exhausted: true, emptyWorkList: true, budgetHit: true, sinkPoints: [loc] });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// debug.ConfigDumper
// ---------------------------------------------------------------------------

export function parseConfigDump(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    const sec = /^\[(\w+)\]\s*$/.exec(line.trim());
    if (sec) {
      section = sec[1];
      continue;
    }
    if (section !== 'config') {
      continue;
    }
    const kv = /^(\S+) = (.*)$/.exec(line.trim());
    if (kv) {
      out[kv[1]] = kv[2].replace(/^"(.*)"$/, '$1');
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// clang_analyzer_printState() output: `"program_state": {...}` blocks on stderr
// ---------------------------------------------------------------------------

/** Spans of `"program_state": {...}` blocks: [start of the key, index after the closing brace]. */
function printStateSpans(text: string): { keyStart: number; start: number; end: number }[] {
  const spans: { keyStart: number; start: number; end: number }[] = [];
  const re = /"program_state": \{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length - 1;
    let depth = 0;
    let inStr = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (c === '\\') {
          i++;
        } else if (c === '"') {
          inStr = false;
        }
      } else if (c === '"') {
        inStr = true;
      } else if (c === '{') {
        depth++;
      } else if (c === '}' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end < 0) {
      break;
    }
    spans.push({ keyStart: m.index, start, end });
    re.lastIndex = end;
  }
  return spans;
}

export function parsePrintStateDumps(text: string): unknown[] {
  return printStateSpans(text).map(({ start, end }) => {
    try {
      return JSON.parse(text.slice(start, end));
    } catch {
      return text.slice(start, end);
    }
  });
}

/** Remove clang_analyzer_printState() output, keeping line breaks around it. */
export function stripPrintStates(text: string): string {
  let out = '';
  let pos = 0;
  for (const { keyStart, end } of printStateSpans(text)) {
    out += text.slice(pos, keyStart) + '\n';
    pos = end;
  }
  return out + text.slice(pos);
}

// ---------------------------------------------------------------------------
// Engine traces: debug.DumpCalls, debug.DumpTraversal, debug.AnalysisOrder
// ---------------------------------------------------------------------------

export interface TraceLine {
  text: string;
  depth: number;
  /** Source line for debug.DumpTraversal entries ("13 IfStmt"). */
  line?: number;
}

const TRACE_NOISE = [
  /^Every top-level function was skipped\.$/,
  /^Pass the -analyzer-display-progress/,
  /^writing to the newly created file /,
  /^ ?done\.\s*$/,
  /^\d+ (warnings?|errors?)( and \d+ \w+)? generated\.$/,
  DIAGNOSTIC_LINE,
  /^\s*\d* \|/, // caret / source excerpt lines
];

export function parseTrace(checker: string, text: string): TraceLine[] {
  const out: TraceLine[] = [];
  for (const raw of stripPrintStates(text).split(/\r?\n/)) {
    if (!raw.trim() || TRACE_NOISE.some((re) => re.test(raw))) {
      continue;
    }
    if (checker === 'debug.DumpCalls') {
      // PreCall prints the call without a newline; PostCall then prints "Returning <SVal>".
      const indent = /^ */.exec(raw)![0].length;
      const parts = raw.trim().split(/(?<=\S)(?=Returning )/);
      for (const p of parts) {
        out.push({ text: p, depth: indent });
      }
    } else if (checker === 'debug.DumpTraversal') {
      const m = /^(\d+) (\w+)$/.exec(raw.trim());
      out.push(m ? { text: m[2], depth: 0, line: Number(m[1]) } : { text: raw.trim(), depth: 0 });
    } else {
      out.push({ text: raw.replace(/\s+$/, ''), depth: /^ */.exec(raw)![0].length });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Checker activity in the exploded graph
// ---------------------------------------------------------------------------

export interface CheckerEvent {
  nodeId: string;
  order: number; // first node_id of the node, roughly the exploration order
  kind: 'tag' | 'state';
  detail: string;
  location?: { line: number; column: number; file: string };
  before?: string[];
  after?: string[];
}

export interface CheckerActor {
  name: string;
  taggedNodes: number;
  stateChanges: number;
  events: CheckerEvent[];
}

interface CheckerMessages {
  checker: string;
  messages: string[];
}

function stateMessages(state: unknown): Map<string, string[]> {
  const m = new Map<string, string[]>();
  const cm = (state as { checker_messages?: CheckerMessages[] | null } | null)?.checker_messages;
  for (const e of cm ?? []) {
    m.set(e.checker, (e.messages ?? []).filter((x) => x !== ''));
  }
  return m;
}

/**
 * Who did what in an exploded graph: transitions tagged by a checker
 * ("unix.DynamicMemoryModeling", "MallocChecker : DeadSymbolsLeak") and changes
 * of each checker's own state (program_state.checker_messages) relative to the
 * node's predecessor. The engine itself ("ExprEngine : ...") is left out.
 */
export function checkerActivity(g: EGraph): CheckerActor[] {
  const preds = new Map<string, string>();
  for (const [a, b] of g.edges) {
    if (!preds.has(b)) {
      preds.set(b, a);
    }
  }
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const actors = new Map<string, CheckerActor>();
  const actor = (name: string) => {
    let a = actors.get(name);
    if (!a) {
      a = { name, taggedNodes: 0, stateChanges: 0, events: [] };
      actors.set(name, a);
    }
    return a;
  };
  const order = (n: EGraphNode) => n.points.find((p) => p.node_id !== undefined)?.node_id ?? 0;
  const loc = (n: EGraphNode) => [...n.points].reverse().find((p) => p.location)?.location ?? undefined;

  for (const n of g.nodes) {
    const seenTags = new Set<string>();
    for (const p of n.points) {
      if (!p.tag) {
        continue;
      }
      const [owner, ...rest] = String(p.tag).split(' : ');
      if (owner === 'ExprEngine' || seenTags.has(String(p.tag))) {
        continue;
      }
      seenTags.add(String(p.tag));
      const a = actor(owner);
      a.taggedNodes++;
      a.events.push({
        nodeId: n.id,
        order: p.node_id ?? order(n),
        kind: 'tag',
        detail: [rest.join(' : '), summarizePoint(p)].filter(Boolean).join(' — '),
        location: p.location ?? loc(n),
      });
    }
    const mine = stateMessages(n.state);
    const predId = preds.get(n.id);
    const theirs = predId ? stateMessages(byId.get(predId)?.state) : new Map<string, string[]>();
    for (const name of new Set([...mine.keys(), ...theirs.keys()])) {
      const after = mine.get(name);
      const before = theirs.get(name);
      if (JSON.stringify(after ?? null) === JSON.stringify(before ?? null)) {
        continue;
      }
      const a = actor(name);
      a.stateChanges++;
      a.events.push({
        nodeId: n.id,
        order: order(n),
        kind: 'state',
        detail: !before ? 'state created' : !after ? 'state removed' : 'state changed',
        location: loc(n),
        before,
        after,
      });
    }
  }
  for (const a of actors.values()) {
    a.events.sort((x, y) => x.order - y.order || (x.kind === 'tag' ? -1 : 1));
  }
  return [...actors.values()].sort((x, y) => y.taggedNodes + y.stateChanges - (x.taggedNodes + x.stateChanges));
}
