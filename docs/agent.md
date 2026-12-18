# The agent

Ask a question about the code in your own words: *why does `lookup_row` get no
warning?*, *where does `row_of` come from?*, *would CTU change this?*, *what
does the analyzer report in this file, or in the project?* The agent answers
from what the extension and clang can show, and nothing else: the project call
graph, the reports of the whole TUs you analyzed, the analyzer's runs of one
function, the CFGs, the path of the taint from call to call. Each thing it looks at is a numbered step you can read, and
the answer cites the steps it rests on, like `[step 3]`. Asked to, it also adds
a rule to the taint checker's rules and runs it again: see
[Taint rules and the taint graph](#taint-rules-and-the-taint-graph).

The model is yours: any API that speaks OpenAI's chat completions with tool
calls. OpenAI, DeepSeek, Kimi (Moonshot) and a server on your own machine all
do. The extension sends the model your question and what the tools return,
which includes function names, file paths and CFGs of your code. Nothing else
leaves the machine.

![Agent mode: the sessions on the left, a question with its four steps and the answer in the middle, step 2's cross-procedure CFG of lookup_row and row_of on the right](images/agent-mode.png)

*Agent mode on the demo. The steps are what the tools found; the answer is an
illustration from a scripted stand-in for the model, as each model words its own.*

* [Setting it up](#setting-it-up)
* [Asking](#asking)
* [What each step shows](#what-each-step-shows)
* [The tools](#the-tools)
* [Reports of a whole TU and of the project](#reports-of-a-whole-tu-and-of-the-project)
* [Taint rules and the taint graph](#taint-rules-and-the-taint-graph)
* [Sessions](#sessions)
* [From the command line](#from-the-command-line)
* [Providers](#providers)
* [Settings](#settings)

## Setting it up

1. Open Agent mode: **CSA Inspector: Ask the Agent** (also in the editor's
   context menu), or the **Agent** switch next to the panel's title.
2. **Set up…** (later, **⚙ Settings** in the header) opens the agent's
   settings:
   * **Provider** fills in the base URL of OpenAI, DeepSeek, Kimi or a local
     server; any other OpenAI-compatible URL can be typed into **Base URL**.
   * **API key**: paste it once. With a key kept, leave the field empty to keep
     it, or *Remove it*.
   * **Model**: the models the API lists (`GET /models`), or *Another model* to
     type a name. *Refresh* asks the API again, with the key in the field if
     one was typed.
   * **Limits**: max steps, max tokens and the timeout of a request.

   **Save** writes the base URL, the model and the limits to your settings
   (`csaInspector.agent.*`). **CSA Inspector: Set Agent API Key…** asks for the
   same from the command palette.
3. The key goes to VS Code's secret storage (the system keychain), never to a
   settings file. It is kept for the base URL's origin (`https://api.deepseek.com`)
   and sent only there: point the base URL at another provider and the agent
   asks for that provider's key. The page never gets a key back, only whether
   one is kept. **Clear Agent API Key** removes it too.
4. A server on this machine (`localhost`, `127.0.0.1`) needs no key.

Under Remote-SSH the agent runs on the SSH host, next to clang, and the requests
to the model go out from there.

## Asking

Agent mode has three columns:

* **Sessions**, on the left: *+ New session*, a search, and the sessions of this
  workspace, today's first. A click opens one: the next question continues it.
  The **×** of a session deletes it and its file, after you confirm.
  *Hide sessions* in the header gives the space back (a narrow panel starts
  without them).
* **The conversation**, in the middle. Type the question and press **Send**
  (⌘/Ctrl+Enter). **Model**, under the question box, lists the models of your
  API: a pick is the model of the next question (a session asked of another
  model does not continue: the next question starts a new one). *Settings…* at
  its end opens the settings. **Scope** says what it is about: the function, its
  whole TU (every function of the file), or the project. The function is the
  one at the cursor in the editor (with a C/C++ language server that names it),
  or the one the Inspector opened last, whichever came last; after *Analyze This
  File* it is that whole TU, and after *Analyze Project* the project, until the
  cursor moves to a function. The header shows it. With the question the model
  is told what the scope is and what the saved whole-TU runs have of it (*its
  saved whole-TU run has 3 reports, 1 in or from this function*), so it knows
  where to start. Each tool call becomes a
  numbered card as soon as it ends, with what it found in one line. The answer
  follows, with `[step 3]` as links, and the evidence it rests on: the steps it
  cites and the warnings they found. **Stop** ends the model request and the
  clang run in progress. See [How an answer is laid out](#how-an-answer-is-laid-out).
* **The step**, on the right: the one clicked, else the newest while the agent
  works, else the first one the answer cites. See
  [What each step shows](#what-each-step-shows). The button at its top right
  gives it the whole panel, and its graph is fitted again to show all of it; a
  second click brings the sessions and the conversation back. Like the panel
  sizes, it stays as you left it.

![Agent mode with the step pane expanded to the whole panel: step 2's cross-procedure CFG of lookup_row and row_of, and the button that brings the conversation back at the top right](images/agent-expand-after.png)

The steps and the answer are also written as text to the *CSA Inspector Agent*
output channel. On the demo (the steps are what the tools give; the answer is an
illustration, each model words its own):

```
━━ Why is there no warning in lookup_row?
   (looking at lookup_row in src/taint_flow.c)
[1] Call graph · lookup_row · project index · 2.3 s
    lookup_row calls getenv, atoi, row_of. row_of is in src/table.c. No body in the project: getenv, atoi.
[2] Checker run · lookup_row · TaintPropagation, ArrayBoundV2 · CTU off · 167 ms
    0 warnings. Not inlined: row_of(i) (body in src/table.c).
[3] Checker run · lookup_row · TaintPropagation, ArrayBoundV2 · CTU on · 162 ms
    1 warning at src/taint_flow.c:49:10: Potential out of bound access to 'table' with tainted index. Inlined from other files: row_of (src/table.c).

The index is tainted by getenv and reaches table[row_of(i)] [step 2]. Without CTU,
row_of is not inlined, its result is a new value and the taint stops there
[step 2]. With CTU, row_of comes in from src/table.c and ArrayBoundV2 reports
the access at 49:10 [step 3].
(cites steps 2, 3 · 3 steps · 4100 tokens)
```

The next question continues the session: the model keeps what it has seen, and
the steps go on from the last number. *+ New session* (or **New Agent
Session**) starts over. A session asked of another model, or another API, is
not continued: the next question starts a new one, and the question box says so.

A question may take `csaInspector.agent.maxSteps` tool calls (8). At the limit
the model gets no more tools and answers from what it has, and says so.

### How an answer is laid out

Models answer in Markdown, and Agent mode lays it out: tables, lists (nested,
numbered from any number), headings, code blocks, quotes, **bold**, *italics*
and `code`. A table is as wide as it needs to be: its numbers line up on the
right, a column of sentences (a checker's message) keeps room to be read, and a
table wider than the conversation scrolls sideways in its own frame. `[step 3]`
is a link wherever it is, in a table cell too. The text stays text: HTML in an
answer is shown as written, and a link opens only a web page (`https://`),
outside the panel. C reads as C: `*p = *q`, `a*b*c`, `snake_case` and
`__func__` are not italics.

![Agent mode on FFmpeg after Analyze Project, asked how many findings each checker has: the answer cites step 1 and counts the reports of each checker in a table, the numbers lined up on the right](images/agent-table.png)

*Agent mode on FFmpeg. The step is what the tool found; the answer is an
illustration from a scripted stand-in for the model, which put the step's counts
in a Markdown table.*

## What each step shows

| Step | On the right |
| --- | --- |
| Call graph | the function, its callers on the left and callees on the right: blue, a body in another file; dashed, no body in the project (a library function); orange, several candidates. Double-click one to open it in the Inspector. Below, the same as tables |
| Cross-procedure CFG | the caller's and the callee's CFGs side by side, each block with its statements as they read in the source (`int i = s ? atoi(s) : 0;`, not clang's numbered elements), the block with the call in blue, and dashed lines for the call and the return |
| Checker run | the warnings with their locations and path notes, how far the analyzer got, the calls it did not inline (with where their body is), what CTU brought in, the taint steps and the rules file the taint checker read; *Open in the Inspector* shows the whole run, exploded graph included |
| Taint graph | the taint as a flow, a node per step: its statement, line and CFG block, and what it does to which value (source and sink red, propagation orange, sanitizer green, a call that does not carry the taint grey, with why), and red lines for the taint from step to step. A box per file, so a function from another file is in a box of its own, and a dashed box per function when a file has several. A function the taint goes through with no step of its own is a node for its call. Below, the steps: a click on one marks its node, and a click on a node its step |
| Taint rule | the rule added or replaced, the rules file with a button that opens it, whether the file's taint checker reads it from now on, and all of its rules, the new one marked |
| Find definition | the file and linkage of the definition, or the candidates |
| Project index | the totals, the calls that go into another file, the calls with several candidates |
| Reports | the saved whole-TU runs that match: the totals and the count by checker, the checkers said once, then each file with its reports (where, the checker, the function it is in and the one its analysis started in, its path notes, *Inspect* opens that function); *Show in CSA Reports* opens the view |
| Whole TU | the file's new run: when, how long, the checkers, the functions a budget cut short (a click opens one), whether it was saved, and its reports as above |

A location opens the file at that line. A step that failed shows why; the model
was told the same and can try another way.


## The tools

What the model can ask for. Each one is cheap to call again, and returns text
for the model and a step for you.

| Tool | What it gives | Runs |
| --- | --- | --- |
| `call_graph` | a function's callees and callers in the whole project, each call with where its body is: the same file, another file, no body in the project (a library function), or several candidates | the [project call graph](features.md#project-call-graph) |
| `find_definition` | the definition a call from a file refers to, by the linker's rules: `static` functions of other files never match, C++ overloads are narrowed by the number of arguments | the project call graph |
| `run_checkers` | the analyzer on one function: warnings with their path notes, how much it explored (blocks reached, a budget that ran out), the calls it did not inline and why, the functions CTU brought in from other files, the taint steps. Checkers and CTU can be set per call | `analyze()`, as the panel does |
| `cross_procedure_cfg` | the CFGs of a caller and of a callee in any file, and the caller's block with the call | `debug.DumpCFG` twice |
| `taint_graph` | the taint propagation graph of one function: each taint step (where it starts, the calls that carry it on, where it is cleaned, where it reaches a report, the calls that do not carry it and why), in the function it happened in (the analyzed one, or one inlined on the way, from another file with CTU) and on its CFG block, and the warnings. The taint checker is turned on if the file's checkers have none; CTU can be set per call | `analyze()` |
| `add_taint_rule` | adds a source, propagation, sanitizer or sink to the rules the file's taint checker reads, and points it at them. Only when you ask for it | writes the rules file and `.vscode/csa-inspector.json` |
| `project_index` | the project in numbers, the calls that go into another file, the calls with several candidates, the files clang could not index | the project call graph |
| `reports` | the saved whole-TU runs of the files you analyzed (*Analyze This File*) or of the whole project (*Analyze Project*): each report with its location, checker, path notes, the function it is in and the function its analysis started in; each file with when it ran, whether it changed since, and the functions a budget cut short. Filtered by file or folder, checker or package, and function | reads `.vscode/csa-inspector-reports.json` |
| `comparisons` | the comparisons of option values or checker presets you ran on a whole TU or on the project (Options tab, *Compare values*): each value against the baseline, the reports it adds and removes, the functions a budget cuts short, blocks reached, time, and the TUs that differ most. Runs nothing | reads `.vscode/csa-inspector-compare.json` |
| `analyze_tu` | the analyzer on a whole file: every function, with the file's checkers or the ones given, no exploded graph. With the file's own checkers the run is saved, as *Analyze This File* saves it | `analyzeTu()` |

The project call graph is brought up to date on the first tool that needs it:
only the files that changed since the last build run clang again. The exploded
graph itself never goes to the model: it is too big. `run_checkers` gives what
the panel derives from it.

For a call the analyzer did not inline, `run_checkers` adds what the project
call graph knows: *the body is in src/table.c* (CTU would bring it in) or *no
body in the project* (a library function). With CTU off and no CTU index, clang's
own reason can't tell the two apart.

`run_checkers` with `ctu: true` needs the CTU index: without one it tells the
model to ask you to run **CSA Inspector: Build CTU Index**, and does not build it
itself (that takes a while on a large project, and writes to the workspace).

The calls not inlined, the functions CTU brought in and the taint steps come
from the function's exploded graph, which `run_checkers` and `taint_graph` dump
only when it can be read. A function whose node budget ran out, or whose
exploration took more than 150 ms, has a graph of hundreds of megabytes to
gigabytes: on FFmpeg, `filter_channel` of `af_afftdn.c` dumps 4.6 GB in 89
seconds, for a node count. Its run says *no exploded graph: too big to read*,
keeps the warnings with their path notes, and takes 2.6 s; the model can ask
for the graph anyway (`exploded_graph: true`), and *Open in the Inspector*
shows the function in the panel.

## Reports of a whole TU and of the project

**Analyze This File** and **Analyze Project** ([Reports first](features.md#reports-first-a-whole-tu-or-the-project))
keep each file's whole-TU run in `.vscode/csa-inspector-reports.json`: its
reports, each with the function it is in, the function its analysis started
in and its path notes, the checkers, when it ran and the functions a budget cut
short. The agent reads the same file, so it knows what was analyzed:

* Looking at a whole TU (the Inspector shows a file without a function), the
  model is told so, and how many reports its saved run has; for the project,
  the totals of every saved run.
* `reports` lists them: the project in a line per file (the checkers said once,
  path notes left out of a long list), or one file, checker or function in
  full. A file that changed since its run is marked: its reports may be out of
  date.
* `analyze_tu` analyzes a file that has no saved run, or changed, and saves it
  (with the file's own checkers): the CSA Reports view shows it at once.
* To explain a report, the model runs `run_checkers` or `taint_graph` on the
  function its analysis started in: a callee that clang inlined is not
  analyzed on its own.

![Agent mode on the whole TU of zlib's gzread.c: the scope is Whole TU: gzread.c; step 1 reads its saved run (3 reports), step 2 runs gzgetc_, where the overflow in gz_read starts, without its exploded graph (the node budget ran out); on the right, the three reports with their functions and Inspect links](images/agent-tu-reports.png)

After **Analyze Project** the scope is the project, and the model starts from
every saved run:

![Agent mode after Analyze Project: the scope is Project, step 3 reads the saved runs of 17 files (8 reports), and the right pane lists crc32.c's four reports in crc32_z, each analyzed from crc32, with the 21 checkers folded into one line](images/agent-project-reports.png)

*zlib with clang 18 and the Security preset, in VS Code. The steps are real; the
answers are from a scripted stand-in for the model.*

*What does the analyzer report in libavfilter, and which report should I look
at first?* on the 32 FFmpeg files of the [project run](features.md#the-project-the-csa-reports-view)
is one `reports` step of 22 reports in 11 files, about 5,000 characters for the
model, and no clang run. The command line reads the same file: run
`csa-agent.sh` with `--file` and no `--function` for a whole TU.

## Taint rules and the taint graph

**The taint graph.** Ask *show me how the input from getenv() reaches the index
of table in lookup_row* and the agent calls `taint_graph`: the analyzer runs the
function with the taint checker, and the step draws the taint as a flow, a node
per step: where it starts (source), the calls that carry it on (propagation),
where it is cleaned (sanitizer), where it reaches a report (sink), and the calls
that do not carry it, with why. Each node has the statement, its line and CFG
block, and what it does to which value. The nodes are in a box per file, so a
function from another file is in a box of its own; when a file has several
functions, each has a dashed box in it. With CTU on, `row_of` comes in from
`src/table.c`, the taint goes through it, and ArrayBoundV2 reports the index:

![The taint graph of lookup_row with CTU on, the step pane expanded: getenv in B4 is the source, atoi in B2 carries the taint into row_of, in a box of its own for src/table.c, and the index of table in B1 is the sink](images/agent-taint-graph.png)

A step is in the function it happened in, on the block of its own statement
(`atoi(s)` in B2, the arm of the `?:`): a propagation inside an inlined helper
is in the helper's box, and a function inlined at two calls has a box for each.
A function the taint goes through with no step of its own, like `row_of` here,
is a node for its call. Without CTU the taint stops at `row_of(i)`, and its grey
node says why: not inlined, its body is in `src/table.c` and CTU is off. The
CFGs themselves are a click away: *Open in the Inspector*.

**Adding a rule.** Ask *add a propagation rule for row_of, from its argument to
its result, and re-run lookup_row*: the agent calls `add_taint_rule`, then
`taint_graph` or `run_checkers` again, and says what changed. The rule goes into
the rules file the file's taint checker reads: the one its `Config` option
names, else `.vscode/csa-taint-rules.yaml`. When the option is not set, it sets
it for the file, in `.vscode/csa-inspector.json`, as *Save rules & re-run* in
the Checkers tab does; the [rules editor](features.md#taint-rules) shows the
same file. A rule of the same kind for the same function replaces the one
there.

![Agent mode, asked to add a rule and re-run: the taint graph before (it stops at row_of), the rule step selected on the right with the rules file and its rules, and the graph after (it reaches the sink)](images/agent-taint-rule.png)

*The steps are real clang results; the answer is from a scripted stand-in for
the model.*

The model is told to change the rules only when you ask it to, and each change
is a step you can read. A rule clang would refuse (a sanitizer of the return
value: it cleans as the call starts) is refused with clang's reason, and a
rules file that cannot be read is never written over. Arguments count from 0;
-1 is the return value.

The taint checker takes one rule per call: the file's sanitizers come first,
then its sinks, then its propagations and sources, and its own rules for the C
library (`getenv`, `atoi`, `strcpy`…) before all of them. So a sink and a
propagation for one function report the argument but do not carry the taint on,
and a rule for `atoi` does nothing. The rule step says so when the function has
rules of another kind (seen with clang 18).

## Sessions

Each session is a file in the workspace, `.vscode/csa-agent/sessions/<time>-<question>.json`:
the questions, each one's steps with what they found, the answers, the token
counts, and the conversation as the model saw it (to continue it). The key is
not in it: a string that is the key is replaced by `[redacted]` before the file
is written. Add `.vscode/csa-agent/` to `.gitignore` if the sessions should not
be shared.

## From the command line

`tools/agent/csa-agent.sh` runs the same loop, tools and session files without
VS Code, in a built checkout (`npm install && npm run compile`):

```sh
export CSA_AGENT_BASE_URL=https://api.deepseek.com CSA_AGENT_MODEL=deepseek-flash
read -rs CSA_AGENT_API_KEY && export CSA_AGENT_API_KEY    # not echoed, not in the shell history
cd csa-inspector-demo
/path/to/checkout/tools/agent/csa-agent.sh --file src/taint_flow.c --function lookup_row \
  "Why is there no warning in lookup_row?"
```

The steps go to standard error, the answer to standard output. `--session ID`
asks a follow-up in a saved session, `--json` prints the whole run, `--help`
lists the rest. The key is read from the environment only: a command line can
be read by other users of the machine. Behind a proxy (`HTTPS_PROXY`), Node.js
22.21 or later needs `NODE_USE_ENV_PROXY=1`.

## Providers

| Provider | Base URL | Notes |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | |
| DeepSeek | `https://api.deepseek.com` | a thinking model sends `reasoning_content`, which must come back with the next request: the agent sends every message back as the model sent it |
| Kimi (Moonshot) | `https://api.moonshot.ai/v1` (`.cn` in China) | the same for `reasoning_content`; set `csaInspector.agent.maxTokens` to 16000 or more |
| A local server (llama.cpp, vLLM, Ollama's OpenAI API) | e.g. `http://localhost:8080/v1` | no key needed; the model must support tool calls |

The agent sends no `temperature` (thinking models fix their own, and some
refuse it), and `max_tokens` only when `csaInspector.agent.maxTokens` is set
(OpenAI's reasoning models refuse it). A base URL that already ends in
`/chat/completions` is used as it is.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `csaInspector.agent.baseUrl` | | the model API, see [Providers](#providers) |
| `csaInspector.agent.model` | | the model, as the API names it |
| `csaInspector.agent.maxSteps` | `8` | tool calls for one question before the model must answer |
| `csaInspector.agent.timeoutSeconds` | `120` | per request to the model API |
| `csaInspector.agent.maxTokens` | `0` (not sent) | `max_tokens` of each request |

The agent's settings dialog writes them all (see [Setting it up](#setting-it-up)).
The key is not a setting: it is in VS Code's secret storage.
