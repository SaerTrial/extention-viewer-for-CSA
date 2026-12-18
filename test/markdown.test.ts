// The Markdown of the model's answers in Agent mode (media/markdown.js): the
// blocks and inline pieces the panel draws. A plain script, as the webview
// loads it; no clang needed.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';

const root = path.resolve(__dirname, '..', '..');

type Inline = string | { type: string; text?: string; href?: string; steps?: number[]; children?: Inline[] };
interface Block {
  type: string;
  level?: number;
  lang?: string;
  text?: string;
  inline?: Inline[];
  ordered?: boolean;
  start?: number;
  tight?: boolean;
  items?: { blocks: Block[] }[];
  blocks?: Block[];
  align?: string[];
  prose?: boolean[];
  head?: Inline[][];
  rows?: Inline[][][];
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const md = require(path.join(root, 'media', 'markdown.js')) as { parse(text: string): Block[]; inline(text: string): Inline[] };

/** The text of inline pieces, with each kind marked: **b**, *i*, ~~s~~, `c`, [step 1, 2], <a href>, ⏎. */
function show(pieces: Inline[]): string {
  return pieces
    .map((p) => {
      if (typeof p === 'string') return p;
      switch (p.type) {
        case 'code': return '`' + p.text + '`';
        case 'strong': return '**' + show(p.children!) + '**';
        case 'em': return '*' + show(p.children!) + '*';
        case 'del': return '~~' + show(p.children!) + '~~';
        case 'link': return `<${p.href}|${show(p.children!)}>`;
        case 'br': return '⏎';
        case 'cite': return `[step ${p.steps!.join(', ')}]`;
        default: return `?${p.type}?`;
      }
    })
    .join('');
}
/** Each block as a line: its type and text; lists and quotes indented, a table as rows of cells. */
function outline(blocks: Block[], pad = ''): string[] {
  return blocks.flatMap((b) => {
    switch (b.type) {
      case 'paragraph': return [`${pad}p: ${show(b.inline!)}`];
      case 'heading': return [`${pad}h${b.level}: ${show(b.inline!)}`];
      case 'code': return [`${pad}code${b.lang ? ' ' + b.lang : ''}: ${b.text!.replace(/\n/g, '⏎')}`];
      case 'rule': return [`${pad}rule`];
      case 'quote': return [`${pad}quote:`, ...outline(b.blocks!, pad + '  ')];
      case 'list':
        return [
          `${pad}${b.ordered ? `ol${b.start !== 1 ? ' from ' + b.start : ''}` : 'ul'}${b.tight ? '' : ' loose'}:`,
          ...b.items!.flatMap((it) => outline(it.blocks, pad + '  ').map((l, i) => (i ? '  ' + l : l.replace(/^(\s*)/, '$1- ')))),
        ];
      case 'table':
        return [
          `${pad}table [${b.align!.map((a) => a || '-').join(' ')}]${b.prose!.some(Boolean) ? ` prose [${b.prose!.map((x) => (x ? 'y' : '-')).join(' ')}]` : ''}:`,
          `${pad}  | ${b.head!.map(show).join(' | ')} |`,
          ...b.rows!.map((r) => `${pad}  | ${r.map(show).join(' | ')} |`),
        ];
      default: return [`${pad}?${b.type}?`];
    }
  });
}
const parsed = (text: string) => outline(md.parse(text));

describe('Markdown of the agent answers', () => {
  it('draws the table of an answer about FFmpeg as a table', () => {
    // As DeepSeek answered "Can you count how many findings for which checker?" on FFmpeg:
    // before, the table showed as one paragraph of pipes.
    const answer = [
      'From the saved runs [step 1]:',
      '',
      '**Whole project** (2165 files, 1191 reports):',
      '',
      '| checker | reports |',
      '|---|---|',
      '| core.NullDereference | 236 |',
      '| deadcode.DeadStores | 233 |',
      '| core.UndefinedBinaryOperatorResult | 154 |',
      '| unix.Malloc | 21 |',
      '| alpha.security.ReturnPtrRange, unix.StdCLibraryFunctions, unix.Stream | 1 each |',
      '',
      '**In libswscale/swscale_unscaled.c** (29): core.NullDereference 28, core.CallAndMessage 1 (line 676 in `palToGbrpWrapper`).',
    ].join('\n');
    assert.deepEqual(parsed(answer), [
      'p: From the saved runs [step 1]:',
      'p: **Whole project** (2165 files, 1191 reports):',
      'table [- right]:',
      '  | checker | reports |',
      '  | core.NullDereference | 236 |',
      '  | deadcode.DeadStores | 233 |',
      '  | core.UndefinedBinaryOperatorResult | 154 |',
      '  | unix.Malloc | 21 |',
      '  | alpha.security.ReturnPtrRange, unix.StdCLibraryFunctions, unix.Stream | 1 each |',
      'p: **In libswscale/swscale_unscaled.c** (29): core.NullDereference 28, core.CallAndMessage 1 (line 676 in `palToGbrpWrapper`).',
    ]);
  });

  it('reads tables as models write them', () => {
    // Without the outer pipes, aligned by the --- row, right under a line of text, ended by a line without a pipe.
    assert.deepEqual(parsed('Reports by file:\nfile | reports | note\n:--- | :---: | ---:\na.c | 3 | x\nb.c | 12 | y\nThat is all.'), [
      'p: Reports by file:',
      'table [left center right]:',
      '  | file | reports | note |',
      '  | a.c | 3 | x |',
      '  | b.c | 12 | y |',
      'p: That is all.',
    ]);
    // A pipe escaped, or inside `code`, stays in its cell; cells can cite steps, break lines and hold code.
    assert.deepEqual(parsed('| expr | meaning |\n|---|---|\n| `a || b` | either [step 2] |\n| x \\| y | one<br>two |\n| `p\\|q` | `|` |'), [
      'table [- -]:',
      '  | expr | meaning |',
      '  | `a || b` | either [step 2] |',
      '  | x | y | one⏎two |',
      '  | `p|q` | `|` |',
    ]);
    // A short row is filled up, a long one keeps the rest in its last cell, a --- row between rows is left out.
    assert.deepEqual(parsed('| a | b | c |\n|---|---|---|\n| 1 |\n|---|---|---|\n| 1 | 2 | 3 | 4 |\n| 5 | 6 | 7 | |'), [
      'table [right right -]:',
      '  | a | b | c |',
      '  | 1 |  |  |',
      '  | 1 | 2 | 3 | 4 |',
      '  | 5 | 6 | 7 |',
    ]);
    // Not a table: the --- row has another number of cells, or nothing has a pipe (a heading then).
    assert.deepEqual(parsed('| a | b |\n|---|\n| 1 | 2 |'), ['p: | a | b | |---| | 1 | 2 |']);
    assert.deepEqual(parsed('Totals\n---'), ['h2: Totals']);
  });

  it('lines up numbers on the right, and keeps sentences readable', () => {
    const t = md.parse('| checker | reports | share | runs | message |\n|---|---|---|---|---|\n| core.NullDereference | 1,191 | 12.5% | ~40 ms | Dereference of null pointer (loaded from variable \'s\') |\n| unix.Malloc | 21 | — | 2x | Potential leak |')[0];
    assert.deepEqual(t.align, ['', 'right', 'right', 'right', '']);
    assert.deepEqual(t.prose, [false, false, false, false, true]);
    // A number with words, or a range, is text: the column stays on the left.
    assert.deepEqual(md.parse('| line |\n|---|\n| 676 |\n| 729–811 |')[0].align, ['']);
    // The --- row decides when it says.
    assert.deepEqual(md.parse('| n |\n|:--|\n| 1 |')[0].align, ['left']);
  });

  it('nests lists as models indent them', () => {
    assert.deepEqual(
      parsed('1. `memchr` finds no zero byte [step 1]\n2. `len + 1` wraps:\n  - two spaces under "2. "\n    - and deeper\n3. three\n   runs on here\nand here'),
      [
        'ol:',
        '  - p: `memchr` finds no zero byte [step 1]',
        '  - p: `len + 1` wraps:',
        '    ul:',
        '      - p: two spaces under "2. "',
        '        ul:',
        '          - p: and deeper',
        '  - p: three runs on here and here',
      ],
    );
    // Numbered from 3, bullets of any kind, blank lines between items.
    assert.deepEqual(parsed('3. c\n4. d\n\n* e\n\n+ f\n• g'), ['ol from 3:', '  - p: c', '  - p: d', 'ul loose:', '  - p: e', '  - p: f', '  - p: g']);
    // A paragraph and code in an item; a list right under a line of text; "2019." in a sentence is no list.
    assert.deepEqual(parsed('Steps:\n- run it\n\n  It takes a while.\n\n  ```sh\n  make\n  ```\n- done\nIn\n2019. it changed'), [
      'p: Steps:',
      'ul loose:',
      '  - p: run it',
      '    p: It takes a while.',
      '    code sh: make',
      '  - p: done In 2019. it changed',
    ]);
    // A heading, a table or a rule after the last item is not part of it.
    assert.deepEqual(parsed('- a\n## Next\n- b\n| x | y |\n|---|---|\n- c\n***'), [
      'ul:', '  - p: a', 'h2: Next', 'ul:', '  - p: b', 'table [- -]:', '  | x | y |', 'ul:', '  - p: c', 'rule',
    ]);
  });

  it('keeps code as it is', () => {
    assert.deepEqual(parsed('```c\nchar *p = *q;  /* **not bold** | no table */\n|---|\n```\n~~~\n# not a heading\n~~~'), [
      'code c: char *p = *q;  /* **not bold** | no table */⏎|---|',
      'code: # not a heading',
    ]);
    // An unclosed fence runs to the end; a fence of four closes only with four.
    assert.deepEqual(parsed('````\n```\nstill code'), ['code: ```⏎still code']);
    // `` with a ` inside, and the space around it.
    assert.deepEqual(parsed('Use `` `x` `` and ``a`b``.'), ['p: Use ``x`` and `a`b`.']);
  });

  it('reads headings, quotes and rules', () => {
    assert.deepEqual(parsed('# One\n## Two ##\n###### Six\n#include <stdio.h>\n#1 issue\n\nTitle\n===\n\n> The analyzer did not inline `memchr` [step 1].\n> It has no body.\n\n---\n___'), [
      'h1: One',
      'h2: Two',
      'h6: Six',
      'p: #include <stdio.h> #1 issue',
      'h1: Title',
      'quote:',
      '  p: The analyzer did not inline `memchr` [step 1]. It has no body.',
      'rule',
      'rule',
    ]);
  });

  it('reads emphasis, but not in C', () => {
    const line = (text: string) => show(md.inline(text));
    assert.equal(line('**bold**, *em*, _em_, ***both***, ~~gone~~ and **bold with *em* in it**'), '**bold**, *em*, *em*, ***both***, ~~gone~~ and **bold with *em* in it**');
    assert.equal(line('*p = *q, a*b*c, char **argv, snake_case_name, __func__, (*p)->x, ~0'), '*p = *q, a*b*c, char **argv, snake_case_name, __func__, (*p)->x, ~0');
    assert.equal(line('\\*not em\\* and \\[step 1\\] and \\`x\\`'), '*not em* and [step 1] and `x`');
    assert.equal(line('**`code` inside** and `**not bold**`'), '**`code` inside** and `**not bold**`');
  });

  it('cites steps as links, and links only to web pages', () => {
    const line = (text: string) => show(md.inline(text));
    assert.equal(line('[step 2], [steps 1, 3], [step 2-4], [Step 1 and 2], [step one], `[step 5]`'), '[step 2], [step 1, 3], [step 2, 3, 4], [step 1, 2], [step one], `[step 5]`');
    assert.equal(line('See [the docs](https://clang.llvm.org/docs/analyzer/checkers.html).'), 'See <https://clang.llvm.org/docs/analyzer/checkers.html|the docs>.');
    assert.equal(line('Bare: https://ffmpeg.org/doxygen/trunk/mem_8c.html, or (https://en.wikipedia.org/wiki/C_(language)).'), 'Bare: <https://ffmpeg.org/doxygen/trunk/mem_8c.html|https://ffmpeg.org/doxygen/trunk/mem_8c.html>, or (<https://en.wikipedia.org/wiki/C_(language)|https://en.wikipedia.org/wiki/C_(language)>).');
    assert.equal(line('<https://llvm.org> and <mailto:a@b.c>'), '<https://llvm.org|https://llvm.org> and <mailto:a@b.c|mailto:a@b.c>');
    // Anything else stays text: a file, a script, a call through an array of pointers, HTML.
    assert.equal(line('[mem.c](libavutil/mem.c) [x](javascript:alert(1)) fns[i](arg) <script>alert(1)</script> <b>no</b>'), '[mem.c](libavutil/mem.c) [x](javascript:alert(1)) fns[i](arg) <script>alert(1)</script> <b>no</b>');
  });

  it('joins the lines of a paragraph, and breaks them where asked', () => {
    assert.deepEqual(parsed('one\ntwo  \nthree\\\nfour<br/>five'), ['p: one two⏎three⏎four⏎five']);
    assert.deepEqual(parsed('\r\n\r\n  indented\r\n\ttabbed\r\n'), ['p: indented tabbed']);
    assert.deepEqual(parsed(''), []);
  });

  it('is loaded by the panel before main.js', () => {
    const panel = fs.readFileSync(path.join(root, 'src', 'panel.ts'), 'utf8');
    assert.ok(panel.indexOf("uri('markdown.js')") > 0 && panel.indexOf("uri('markdown.js')") < panel.indexOf("uri('main.js')"));
  });
});
