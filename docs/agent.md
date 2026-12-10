# The agent

Ask a question about the code in your own words: *why does `lookup_row` get no
warning?*, *where does `row_of` come from?*, *would CTU change this?* The agent
answers from what the extension and clang can show, and nothing else: the
project call graph, the analyzer's runs of one function, the CFGs. Each thing it
looks at is a numbered step you can read, and the answer cites the steps it
rests on, like `[step 3]`.

The model is yours: any API that speaks OpenAI's chat completions with tool
calls. OpenAI, DeepSeek, Kimi (Moonshot) and a server on your own machine all
do. The extension sends the model your question and what the tools return,
which includes function names, file paths and CFGs of your code. Nothing else
leaves the machine.

This is the first part: the commands below, with the steps and the answer in an
output channel. An *Agent* tab in the panel, which draws each step's call graph,
run and CFGs, comes next.

* [Setting it up](#setting-it-up)
* [Asking](#asking)
* [The tools](#the-tools)
* [Sessions](#sessions)
* [From the command line](#from-the-command-line)
* [Providers](#providers)
* [Settings](#settings)

## Setting it up

1. **CSA Inspector: Set Agent API Key…** asks for the API's base URL and the
   model when they are not set yet (`csaInspector.agent.baseUrl` and
   `csaInspector.agent.model`), then for the key.
2. The key goes to VS Code's secret storage (the system keychain), never to a
   settings file. It is kept for the base URL's origin (`https://api.deepseek.com`)
   and sent only there: point the base URL at another provider and the agent
   asks for that provider's key. **Clear Agent API Key** removes it.
3. A server on this machine (`localhost`, `127.0.0.1`) needs no key.

Under Remote-SSH the agent runs on the SSH host, next to clang, and the requests
to the model go out from there.

## Asking

**CSA Inspector: Ask the Agent…** asks about the function at the cursor (with a
C/C++ language server that names it) or the one the panel shows. The steps
appear in the *CSA Inspector Agent* output channel as they finish, then the
answer. On the demo it looks like this (the steps are what the tools give; the
answer is an illustration, each model words its own):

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
the steps go on from the last number. **New Agent Session…** starts over. The
notification has a *Cancel* button, which stops the model request or the clang
run in progress.

A question may take `csaInspector.agent.maxSteps` tool calls (8). At the limit
the model gets no more tools and answers from what it has, and says so.

## The tools

What the model can ask for. Each one is cheap to call again, and returns text
for the model and a step for you.

| Tool | What it gives | Runs |
| --- | --- | --- |
| `call_graph` | a function's callees and callers in the whole project, each call with where its body is: the same file, another file, no body in the project (a library function), or several candidates | the [project call graph](features.md#project-call-graph) |
| `find_definition` | the definition a call from a file refers to, by the linker's rules: `static` functions of other files never match, C++ overloads are narrowed by the number of arguments | the project call graph |
| `run_checkers` | the analyzer on one function: warnings with their path notes, how much it explored (blocks reached, a budget that ran out), the calls it did not inline and why, the functions CTU brought in from other files, the taint steps. Checkers and CTU can be set per call | `analyze()`, as the panel does |
| `cross_procedure_cfg` | the CFGs of a caller and of a callee in any file, and the caller's block with the call | `debug.DumpCFG` twice |
| `project_index` | the project in numbers, the calls that go into another file, the calls with several candidates, the files clang could not index | the project call graph |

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

The key is not a setting: see [Setting it up](#setting-it-up).
