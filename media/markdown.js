// The model's answers in Agent mode: the Markdown models write, as blocks and
// inline pieces that main.js draws with the page's own elements. No HTML is
// made from an answer: a tag in it stays text (only <br> breaks a line).
// A plain script: the webview loads it before main.js, the tests require it.
//
// Blocks: paragraphs, headings, lists (nested, numbered from any number),
// GitHub's tables (alignment, \| in a cell), fenced code, quotes and rules.
// Inline: `code`, **bold**, *italic*, ~~struck~~, links to web pages, line
// breaks, and the steps an answer cites: [step 2], [steps 1, 3], [step 2-4].
// Where models (and C) bend Markdown, it reads them as meant: a table right
// under a line of text, a list nested by two spaces, a pipe inside `code` in a
// cell, and no italics in a*b*c, *p = *q, snake_case or __func__.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.csaMarkdown = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- blocks ----------

  const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
  const RULE = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
  const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
  const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
  // A list item at any depth: "- x", "* x", "+ x", "• x", "1. x", "1) x".
  const ITEM = /^( *)([-*+•]|(\d{1,9})[.)])(?:([ \t]+)(.*))?$/;
  const DELIMS = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

  /** The blocks of an answer. */
  function parse(text) {
    return blocks(String(text || '').replace(/\r\n?/g, '\n').split('\n').map(untab));
  }

  /** Tabs in a line's indentation, as spaces (tab stops of 4). */
  function untab(line) {
    const lead = /^[ \t]*/.exec(line)[0];
    if (!lead.includes('\t')) return line;
    let col = 0;
    for (const ch of lead) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
    return ' '.repeat(col) + line.slice(lead.length);
  }
  const indentOf = (line) => line.length - line.trimStart().length;

  /** An opening fence: its indentation, its marks (``` or ~~~) and the language. */
  function fence(line) {
    const m = FENCE.exec(line);
    if (!m || (m[2][0] === '`' && m[3].includes('`'))) return null;
    return { indent: m[1].length, mark: m[2], lang: m[3].trim().split(/\s+/)[0] || '' };
  }

  function listItem(line) {
    const m = ITEM.exec(line);
    if (!m || RULE.test(line)) return null;
    const indent = m[1].length;
    return {
      indent,
      ordered: m[3] !== undefined,
      start: m[3] !== undefined ? Number(m[3]) : 1,
      content: m[5] || '',
      // Where the item's text starts: lines indented as far belong to it.
      inner: indent + m[2].length + (m[5] ? Math.min(m[4].length, 4) : 1),
    };
  }
  /** Lines that end a paragraph, a table or the text of a list item. */
  const startsBlock = (line) => !!fence(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line);
  /** An item that starts a list right under a line of text: not an empty one, and not one numbered from 2019. */
  const interrupts = (item) => !!item.content.trim() && (!item.ordered || item.start === 1);

  function blocks(lines) {
    const out = [];
    let para = [];
    const flush = () => {
      if (para.length) out.push({ type: 'paragraph', inline: inline(para.join('\n').trimEnd()) });
      para = [];
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        flush();
        i++;
        continue;
      }
      // === or --- under a line of text makes it a heading.
      const under = para.length && SETEXT.exec(line);
      if (under) {
        out.push({ type: 'heading', level: under[1][0] === '=' ? 1 : 2, inline: inline(para.join('\n').trim()) });
        para = [];
        i++;
        continue;
      }
      const f = fence(line);
      if (f) {
        flush();
        const close = new RegExp(`^ {0,3}${f.mark[0] === '`' ? '`' : '~'}{${f.mark.length},}[ \\t]*$`);
        const strip = new RegExp(`^ {0,${f.indent}}`);
        const code = [];
        for (i++; i < lines.length; i++) {
          if (close.test(lines[i])) {
            i++;
            break;
          }
          code.push(lines[i].replace(strip, ''));
        }
        out.push({ type: 'code', lang: f.lang, text: code.join('\n') });
        continue;
      }
      const head = HEADING.exec(line);
      if (head) {
        flush();
        out.push({ type: 'heading', level: head[1].length, inline: inline((head[2] || '').replace(/(?:^|[ \t]+)#+$/, '')) });
        i++;
        continue;
      }
      if (RULE.test(line)) {
        flush();
        out.push({ type: 'rule' });
        i++;
        continue;
      }
      if (QUOTE.test(line)) {
        flush();
        const inner = [];
        for (; i < lines.length && QUOTE.test(lines[i]); i++) inner.push(QUOTE.exec(lines[i])[1]);
        out.push({ type: 'quote', blocks: blocks(inner) });
        continue;
      }
      const t = table(lines, i);
      if (t) {
        flush();
        out.push(t.block);
        i = t.next;
        continue;
      }
      const item = listItem(line);
      if (item && (!para.length || interrupts(item))) {
        flush();
        const l = list(lines, i, item);
        out.push(l.block);
        i = l.next;
        continue;
      }
      para.push(line.trimStart());
      i++;
    }
    flush();
    return out;
  }

  /**
   * The list that starts at lines[i]. Its items are the lines at the first
   * item's depth; a line indented past an item's mark is part of that item
   * (two spaces are enough to nest a list under "1. "), and so is text that
   * runs on from the item's last line.
   */
  function list(lines, i, first) {
    const block = { type: 'list', ordered: first.ordered, start: first.start, tight: true, items: [] };
    let it = first;
    for (;;) {
      const body = [it.content];
      let blank = false; // blank lines since the item's last line
      for (i++; i < lines.length; i++) {
        const l = lines[i];
        if (!l.trim()) {
          blank = true;
          body.push('');
          continue;
        }
        const ind = indentOf(l);
        if (ind > it.indent) {
          if (blank) block.tight = false;
          body.push(l.slice(Math.min(ind, it.inner)));
          blank = false;
          continue;
        }
        // The next item, a list or another block ends it; other text runs on.
        const li = listItem(l);
        if (blank || (li && (li.ordered === block.ordered || interrupts(li))) || startsBlock(l) || tableHead(lines, i)) break;
        body.push(l.trimStart());
      }
      while (body.length && !body[body.length - 1].trim()) body.pop();
      block.items.push({ blocks: blocks(body) });
      const next = i < lines.length ? listItem(lines[i]) : null;
      if (!next || next.ordered !== block.ordered) break;
      if (blank) block.tight = false;
      it = next;
    }
    return { block, next: i };
  }

  /** The cells of a table row: split at each | that is not escaped (\|) or inside `code`. */
  function cells(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const out = [];
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '\\' && s[i + 1] === '|') {
        cur += '|';
        i++;
      } else if (c === '\\' && i + 1 < s.length) {
        cur += c + s[i + 1];
        i++;
      } else if (c === '`') {
        const n = run(s, i, '`');
        const end = ticks(s, i + n, n);
        const to = end < 0 ? i + n : end + n;
        cur += s.slice(i, to).replace(/\\\|/g, '|');
        i = to - 1;
      } else if (c === '|') {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += c;
      }
    }
    out.push(cur.trim());
    return out;
  }

  /** "236", "1,191", "12.5%", "~40 ms", "1 each": a column of these lines up on the right. */
  const NUMBER = /^[~≈<>≤≥±+\-−]?\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:%|×|\p{L}{1,10}))?$/u;
  const NO_VALUE = /^(?:|-|–|—|n\/a|none)$/i;
  const PROSE = 40;
  const unwrap = (cell) => cell.replace(/^(\*\*|\*|`|~~)(.*)\1$/, '$2').trim();

  /** The header and the alignment row of a table at lines[i], or null. */
  function tableHead(lines, i) {
    const headLine = lines[i];
    const delimLine = lines[i + 1];
    if (delimLine === undefined || !(headLine.includes('|') || delimLine.includes('|')) || !DELIMS.test(delimLine)) return null;
    const head = cells(headLine);
    const marks = cells(delimLine);
    return marks.length === head.length ? { head, marks } : null;
  }

  /**
   * A table at lines[i]: a header row, a row of --- (with : for the alignment),
   * then the rows that have a |. A row with fewer cells is filled up; one with
   * more keeps the rest in its last cell. A column of numbers lines up on the
   * right unless the --- row says otherwise.
   */
  function table(lines, i) {
    const t = tableHead(lines, i);
    if (!t) return null;
    const n = t.head.length;
    const rows = [];
    let j = i + 2;
    for (; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || !l.includes('|') || startsBlock(l) || (listItem(l) && !l.trimStart().startsWith('|'))) break;
      if (DELIMS.test(l)) continue; // a row of --- again: nothing to show
      let row = cells(l);
      while (row.length > n && row[row.length - 1] === '') row.pop();
      if (row.length > n) row = [...row.slice(0, n - 1), row.slice(n - 1).join(' | ')];
      while (row.length < n) row.push('');
      rows.push(row);
    }
    const align = t.marks.map((m) => (m.startsWith(':') ? (m.endsWith(':') ? 'center' : 'left') : m.endsWith(':') ? 'right' : ''));
    for (let k = 0; k < n; k++) {
      if (align[k]) continue;
      const vals = rows.map((r) => unwrap(r[k])).filter((v) => !NO_VALUE.test(v));
      if (vals.length && vals.every((v) => NUMBER.test(v))) align[k] = 'right';
    }
    // A column of sentences (a checker's message): kept wide enough to read when the table is squeezed.
    const prose = t.head.map((_, k) => rows.some((r) => r[k].length > PROSE && r[k].split(/\s+/).length >= 6));
    return { block: { type: 'table', align, prose, head: t.head.map(inline), rows: rows.map((r) => r.map(inline)) }, next: j };
  }

  // ---------- inline ----------

  const ESCAPABLE = /[!-/:-@[-`{-~]/;
  const CITE = /\[\s*steps?\s+([^\]\n]+)\]/iy;
  const LINK = /\[([^[\]\n]+)\]\(\s*<?((?:https?:\/\/|mailto:)[^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"\n]*")?\s*\)/iy;
  const AUTOLINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/iy;
  const BR_TAG = /<br\s*\/?>/iy;
  const URL = /https?:\/\/[^\s<>[\]`]+/iy;
  const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
  const isSpace = (ch) => ch === undefined || /\s/.test(ch);
  const run = (s, i, ch) => {
    let n = 0;
    while (s[i + n] === ch) n++;
    return n;
  };
  /** Where a run of exactly n backticks starts, from `from` on; -1: none. */
  function ticks(s, from, n) {
    for (let j = s.indexOf('`', from); j >= 0; j = s.indexOf('`', j)) {
      const m = run(s, j, '`');
      if (m === n) return j;
      j += m;
    }
    return -1;
  }

  /** The step numbers of "[step 2]", "[steps 1, 3]", "[step 2-4]", "[Step 1 and 2]" (at most 20). */
  function citedNumbers(list) {
    const nums = [];
    for (const part of list.split(/,|\band\b|;/)) {
      const r = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(part);
      if (!r) continue;
      const a = Number(r[1]);
      const b = r[2] ? Number(r[2]) : a;
      for (let k = Math.min(a, b); k <= Math.max(a, b) && nums.length < 20; k++) nums.push(k);
    }
    return nums;
  }

  /** A web address as text has it: without the full stop after it, or a ) it is in. */
  function trimUrl(u) {
    const tail = /[.,:;!?'"*_~]+$/;
    let s = u.replace(tail, '');
    const count = (ch) => s.split(ch).length - 1;
    while (s.endsWith(')') && count('(') < count(')')) s = s.slice(0, -1).replace(tail, '');
    return s;
  }

  /**
   * The span that the run of * _ or ~ at i opens: **strong**, *em*, _em_,
   * ***both***, ~~struck~~. It closes at the next run as long, with no space
   * inside the marks; * and _ neither open nor close inside a word.
   */
  function emphasis(s, i) {
    const ch = s[i];
    const n = run(s, i, ch);
    if (ch === '~' ? n !== 2 : ch === '_' ? n !== 1 : n > 3) return null;
    const inWord = ch === '_' || n !== 2;
    if (isSpace(s[i + n]) || (inWord && isWord(s[i - 1]))) return null;
    for (let j = i + n; j < s.length; j++) {
      const c = s[j];
      if (c === '\\') {
        j++;
        continue;
      }
      if (c === '`') {
        const m = run(s, j, '`');
        const end = ticks(s, j + m, m);
        j = (end < 0 ? j + m : end + m) - 1;
        continue;
      }
      if (c !== ch) continue;
      const m = run(s, j, ch);
      if (m === n && j > i + n && !isSpace(s[j - 1]) && !(inWord && isWord(s[j + m]))) {
        const kids = inline(s.slice(i + n, j));
        const node = ch === '~' ? { type: 'del', children: kids }
          : n === 1 ? { type: 'em', children: kids }
            : n === 2 ? { type: 'strong', children: kids }
              : { type: 'strong', children: [{ type: 'em', children: kids }] };
        return { node, end: j + n };
      }
      j += m - 1;
    }
    return null;
  }

  /**
   * The inline pieces of a paragraph, a heading or a cell: strings, and
   * { type: 'code' | 'strong' | 'em' | 'del' | 'link' | 'br' | 'cite' }.
   * A line break in a paragraph is a space; two spaces or a \ before it, or
   * <br>, break the line.
   */
  function inline(text) {
    const out = [];
    let buf = '';
    const put = (node) => {
      if (buf) out.push(buf);
      buf = '';
      out.push(node);
    };
    const at = (re, i) => {
      re.lastIndex = i;
      return re.exec(text);
    };
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      let m;
      if (c === '\\') {
        const d = text[i + 1];
        if (d === '\n') {
          put({ type: 'br' });
          i += 2;
        } else if (d !== undefined && ESCAPABLE.test(d)) {
          buf += d;
          i += 2;
        } else {
          buf += c;
          i++;
        }
        continue;
      }
      if (c === '\n') {
        if (/ {2}$/.test(buf)) {
          buf = buf.trimEnd();
          put({ type: 'br' });
        } else {
          buf = buf.trimEnd() + ' ';
        }
        i++;
        continue;
      }
      if (c === '`') {
        const n = run(text, i, '`');
        const end = ticks(text, i + n, n);
        if (end < 0) {
          buf += text.slice(i, i + n);
          i += n;
          continue;
        }
        let code = text.slice(i + n, end).replace(/\n/g, ' ');
        if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
        put({ type: 'code', text: code });
        i = end + n;
        continue;
      }
      if (c === '[' && (m = at(CITE, i))) {
        const steps = citedNumbers(m[1]);
        if (steps.length) {
          put({ type: 'cite', steps });
          i += m[0].length;
          continue;
        }
      }
      if (c === '[' && (m = at(LINK, i))) {
        put({ type: 'link', href: m[2], children: inline(m[1]) });
        i += m[0].length;
        continue;
      }
      if (c === '<' && (m = at(AUTOLINK, i))) {
        put({ type: 'link', href: m[1], children: [m[1]] });
        i += m[0].length;
        continue;
      }
      if (c === '<' && (m = at(BR_TAG, i))) {
        put({ type: 'br' });
        i += m[0].length;
        continue;
      }
      if ((c === 'h' || c === 'H') && !isWord(text[i - 1]) && (m = at(URL, i))) {
        const href = trimUrl(m[0]);
        put({ type: 'link', href, children: [href] });
        i += href.length;
        continue;
      }
      if (c === '*' || c === '_' || c === '~') {
        const e = emphasis(text, i);
        if (e) {
          put(e.node);
          i = e.end;
        } else {
          const n = run(text, i, c);
          buf += text.slice(i, i + n);
          i += n;
        }
        continue;
      }
      buf += c;
      i++;
    }
    if (buf) out.push(buf);
    return out;
  }

  return { parse, inline, citedNumbers };
});
