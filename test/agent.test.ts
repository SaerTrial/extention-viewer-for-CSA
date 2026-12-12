// The agent (src/agent/): the model API client and the loop against a stand-in
// server that plays the model, and the tools with the real clang on the demo
// project. A live test asks a real model when CSA_AGENT_BASE_URL, CSA_AGENT_MODEL
// and CSA_AGENT_API_KEY are set.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import { callGraphDot, compactCfg, crossCfgDot, stepView } from '../src/agent/evidence';
import { citedSteps, runAgent, SYSTEM_PROMPT, type AgentRun } from '../src/agent/loop';
import { chat, chatUrl, listModels, modelsUrl, ProviderError, type ChatMessage, type ProviderConfig } from '../src/agent/provider';
import { addTurn, deleteSession, listSessions, newSession, readSession, saveSession, sessionsDir } from '../src/agent/sessions';
import { AGENT_TOOLS, callBlocks, toolByName, type AgentTool, type AgentToolContext, type StepData } from '../src/agent/tools';
import { formatEnd, formatStep } from '../src/agent/transcript';
import { agentRunOptions, workspaceContext } from '../src/agent/workspace';
import { ClangRunner } from '../src/clangRunner';
import { buildCtuIndex } from '../src/ctu';
import { effectiveOptions, loadOptions } from '../src/options';
import { parseCfgDump, parseCheckerHelp } from '../src/parsers';
import { checkToolchain } from '../src/toolchain';

const CLANG = process.env.CSA_CLANG || 'clang';
const EXTDEF = process.env.CSA_EXTDEF || 'clang-extdef-mapping';
const root = path.resolve(__dirname, '..', '..');

/** Graphviz as the page has it (media/graphviz.js is a copy): dot to SVG. */
let graphviz: Promise<{ dot(dot: string): string }> | undefined;
function layout(dot: string): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const dynImport = new Function('s', 'return import(s)') as (s: string) => Promise<{ Graphviz: { load(): Promise<{ dot(dot: string): string }> } }>;
  graphviz ??= dynImport(path.join(root, 'node_modules/@hpcc-js/wasm-graphviz/dist/index.js')).then((m) => m.Graphviz.load());
  return graphviz.then((gv) => gv.dot(dot));
}
const svgIds = (svg: string) => [...svg.matchAll(/<g id="([^"]+)" class="(?:node|edge|cluster)"/g)].map((m) => m[1].replace(/&#45;/g, '-'));

// ---------------------------------------------------------------------------
// A stand-in for the model API
// ---------------------------------------------------------------------------

interface Seen {
  headers: http.IncomingHttpHeaders;
  method: string;
  url: string;
  body: { model: string; messages: ChatMessage[]; tools?: { function: { name: string } }[]; tool_choice?: string; max_tokens?: number; temperature?: number };
}
interface Reply {
  status?: number;
  json?: unknown;
  raw?: string;
  delayMs?: number;
}

/** A server that answers the nth request with `script(request, n)`. */
async function stub(script: (req: Seen, n: number) => Reply): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const s: Seen = { headers: req.headers, method: req.method ?? '', url: req.url ?? '', body: text ? JSON.parse(text) : undefined! };
      seen.push(s);
      const r = script(s, seen.length - 1);
      const send = () => {
        if (res.destroyed) {
          return;
        }
        res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(r.raw ?? JSON.stringify(r.json));
      };
      r.delayMs ? setTimeout(send, r.delayMs) : send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

let callId = 0;
/** A model message that calls tools. */
function calls(...list: [string, Record<string, unknown> | string][]): Reply {
  return {
    json: {
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            reasoning_content: `thinking before ${list.map(([n]) => n).join(', ')}`,
            tool_calls: list.map(([name, args]) => ({ id: `call_${++callId}`, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } })),
          },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
    },
  };
}
function answer(text: string, finish = 'stop'): Reply {
  return { json: { choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: text } }], usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 } } };
}

const KEY = 'sk-test-0123456789abcdef';
const provider = (url: string, more: Partial<ProviderConfig> = {}): ProviderConfig => ({ baseUrl: url, model: 'stand-in', apiKey: KEY, timeoutMs: 5000, ...more });

/** Tools that need no clang: what the loop does with them. */
const echo: AgentTool = {
  spec: { type: 'function', function: { name: 'echo', description: 'Says it back', parameters: { type: 'object', properties: { text: { type: 'string' } } } } },
  async run(args) {
    if (args.text === 'boom') {
      throw new Error('it broke');
    }
    return { ok: true, text: `echo: ${String(args.text)}`, title: 'Echo', subtitle: String(args.text), summary: `said ${String(args.text)}` };
  },
};
const slow: AgentTool = {
  spec: { type: 'function', function: { name: 'slow', description: 'Takes a while', parameters: { type: 'object', properties: {} } } },
  run: (_args, _ctx, signal) =>
    new Promise((resolve) => {
      const t = setTimeout(() => resolve({ ok: true, text: 'done', title: 'Slow', subtitle: '', summary: 'done' }), 2000);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        resolve({ ok: false, text: 'stopped', title: 'Slow', subtitle: '', summary: 'stopped' });
      });
    }),
};
const noCtx = { root: '/work' } as AgentToolContext;

describe('model API client', () => {
  it('makes the chat completions URL of a base URL', () => {
    assert.equal(chatUrl('https://api.deepseek.com'), 'https://api.deepseek.com/chat/completions');
    assert.equal(chatUrl('https://api.moonshot.ai/v1/'), 'https://api.moonshot.ai/v1/chat/completions');
    assert.equal(chatUrl('http://localhost:8080/v1/chat/completions'), 'http://localhost:8080/v1/chat/completions');
  });

  it('sends the model, the tools and the key, and keeps what the model sent back', async () => {
    const s = await stub(() => calls(['echo', { text: 'hi' }]));
    try {
      const r = await chat(provider(s.url), { messages: [{ role: 'user', content: 'hello' }], tools: [echo.spec] });
      const req = s.seen[0];
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, `Bearer ${KEY}`);
      assert.equal(req.body.model, 'stand-in');
      assert.equal(req.body.tool_choice, 'auto');
      assert.deepEqual(req.body.tools?.map((t) => t.function.name), ['echo']);
      assert.equal('temperature' in req.body, false);
      assert.equal('max_tokens' in req.body, false);
      assert.equal(r.finishReason, 'tool_calls');
      assert.equal(r.message.tool_calls?.[0].function.name, 'echo');
      assert.equal(r.message.reasoning_content, 'thinking before echo');
      assert.equal(r.usage?.total_tokens, 110);
    } finally {
      await s.close();
    }
  });

  it('sends max_tokens only when set, and no key header without a key', async () => {
    const s = await stub(() => answer('ok'));
    try {
      await chat(provider(s.url, { apiKey: undefined, maxTokens: 16000 }), { messages: [{ role: 'user', content: 'x' }] });
      assert.equal(s.seen[0].body.max_tokens, 16000);
      assert.equal(s.seen[0].headers.authorization, undefined);
      assert.equal('tools' in s.seen[0].body, false);
    } finally {
      await s.close();
    }
  });

  it("says what went wrong: the provider's words and what to check", async () => {
    const s = await stub((_r, n) =>
      n === 0
        ? { status: 401, json: { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } } }
        : n === 1
          ? { status: 404, json: { error: { message: 'Model Not Exist' } } }
          : n === 2
            ? { raw: '<html>gateway</html>' }
            : { json: { choices: [] } },
    );
    try {
      const cfg = provider(s.url);
      const msg = [{ role: 'user' as const, content: 'x' }];
      await assert.rejects(chat(cfg, { messages: msg }), (e: ProviderError) => e.kind === 'http' && e.status === 401 && /Incorrect API key provided/.test(e.message) && /Set Agent API Key/.test(e.message));
      await assert.rejects(chat(cfg, { messages: msg }), (e: ProviderError) => e.status === 404 && /Model Not Exist/.test(e.message) && /model name \(stand-in\)/.test(e.message));
      await assert.rejects(chat(cfg, { messages: msg }), (e: ProviderError) => e.kind === 'format' && /not JSON/.test(e.message));
      await assert.rejects(chat(cfg, { messages: msg }), (e: ProviderError) => e.kind === 'format' && /no message/.test(e.message));
      // The key is in no error.
      for (const e of await Promise.allSettled([chat(cfg, { messages: msg })])) {
        assert.ok(e.status === 'rejected' && !String((e.reason as Error).message).includes(KEY));
      }
    } finally {
      await s.close();
    }
  });

  it('lists the models of an API, with the key, and says why it could not', async () => {
    assert.equal(modelsUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/models');
    assert.equal(modelsUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/models');
    const s = await stub((_r, n) =>
      n === 0
        ? { json: { object: 'list', data: [{ id: 'kimi-k3-pro' }, { id: 'kimi-k3' }, { id: 'kimi-k3' }, { object: 'model' }] } }
        : n === 1
          ? { status: 401, json: { error: { message: 'Invalid Authentication' } } }
          : n === 2
            ? { status: 404, raw: 'Not Found' }
            : { json: { choices: [] } },
    );
    try {
      assert.deepEqual(await listModels({ baseUrl: s.url, apiKey: KEY }), ['kimi-k3', 'kimi-k3-pro']);
      assert.equal(s.seen[0].method, 'GET');
      assert.equal(s.seen[0].url, '/v1/models');
      assert.equal(s.seen[0].headers.authorization, `Bearer ${KEY}`);
      await assert.rejects(listModels({ baseUrl: s.url, apiKey: KEY }), (e: ProviderError) => e.status === 401 && /Invalid Authentication/.test(e.message) && /Check the API key/.test(e.message) && !e.message.includes(KEY));
      await assert.rejects(listModels({ baseUrl: s.url }), (e: ProviderError) => e.status === 404 && /type the model name/.test(e.message));
      await assert.rejects(listModels({ baseUrl: s.url }), (e: ProviderError) => e.kind === 'format' && /no list of models/.test(e.message));
      assert.equal(s.seen[2].headers.authorization, undefined);
    } finally {
      await s.close();
    }
  });

  it('stops at the timeout, when stopped, and on a bad URL', async () => {
    const s = await stub(() => ({ ...answer('late'), delayMs: 1500 }));
    try {
      await assert.rejects(chat(provider(s.url, { timeoutMs: 200 }), { messages: [] }), (e: ProviderError) => e.kind === 'timeout' && /^No answer from 127\.0\.0\.1:\d+ within 200 ms\.$/.test(e.message));
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 100);
      await assert.rejects(chat(provider(s.url), { messages: [], signal: abort.signal }), (e: ProviderError) => e.kind === 'aborted');
      await assert.rejects(chat(provider('ftp://x'), { messages: [] }), (e: ProviderError) => e.kind === 'config');
      await assert.rejects(chat(provider(''), { messages: [] }), (e: ProviderError) => e.kind === 'config' && /baseUrl/.test(e.message));
    } finally {
      await s.close();
    }
  });
});

describe('agent loop', () => {
  it('runs the tools the model asks for and answers with the steps it cites', async () => {
    const s = await stub((_r, n) => [calls(['echo', { text: 'one' }]), calls(['echo', { text: 'two' }], ['echo', { text: 'three' }]), answer('It said one [step 1] and three [step 3].')][n]);
    try {
      const seenSteps: number[] = [];
      const run = await runAgent({ question: 'What does it say?', scope: { file: '/work/src/a.c', fn: 'f' }, provider: provider(s.url), ctx: noCtx, tools: [echo], onStep: (st) => seenSteps.push(st.n) });
      assert.equal(run.stopped, undefined);
      assert.equal(run.answer, 'It said one [step 1] and three [step 3].');
      assert.deepEqual(run.citations, [1, 3]);
      assert.deepEqual(seenSteps, [1, 2, 3]);
      assert.deepEqual(run.steps.map((st) => st.summary), ['said one', 'said two', 'said three']);
      assert.equal(run.rounds, 3);
      assert.equal(run.usage.total, 110 + 110 + 230);
      // The first request: the rules, then the question with what the user looks at.
      const first = s.seen[0].body.messages;
      assert.equal(first[0].content, SYSTEM_PROMPT);
      assert.match(String(first[1].content), /What does it say\?[\s\S]*function f in src\/a\.c/);
      // Later requests carry the model's messages as it sent them, and each result under its step.
      const last = s.seen[2].body.messages;
      const asked = last.filter((m) => m.role === 'assistant');
      assert.deepEqual(asked.map((m) => m.reasoning_content), ['thinking before echo', 'thinking before echo, echo']);
      assert.deepEqual(last.filter((m) => m.role === 'tool').map((m) => m.content), ['[step 1] echo: one', '[step 2] echo: two', '[step 3] echo: three']);
      assert.deepEqual(last.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), asked.flatMap((m) => m.tool_calls!.map((c) => c.id)));
    } finally {
      await s.close();
    }
  });

  it('tells the model about a wrong tool, bad arguments and a tool that fails, and goes on', async () => {
    const s = await stub((_r, n) => [calls(['grep', {}], ['echo', '{"text": '], ['echo', { text: 'boom' }]), answer('Nothing worked.')][n]);
    try {
      const run = await runAgent({ question: 'q', provider: provider(s.url), ctx: noCtx, tools: [echo] });
      assert.deepEqual(run.steps.map((st) => st.ok), [false, false, false]);
      const results = s.seen[1].body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
      assert.match(results[0], /^\[step 1\] Error: there is no tool named grep\. The tools are: echo\./);
      assert.match(results[1], /^\[step 2\] Error: the arguments are not valid JSON/);
      assert.match(results[2], /^\[step 3\] Error: it broke/);
      assert.equal(run.answer, 'Nothing worked.');
      assert.deepEqual(run.citations, []);
    } finally {
      await s.close();
    }
  });

  it('makes the model answer at the step limit', async () => {
    const s = await stub((r) => (r.body.tool_choice === 'none' ? answer('From [step 1] and [steps 1-2] only.') : calls(['echo', { text: 'a' }], ['echo', { text: 'b' }], ['echo', { text: 'c' }])));
    try {
      const run = await runAgent({ question: 'q', provider: provider(s.url), ctx: noCtx, tools: [echo], maxSteps: 2 });
      assert.equal(run.stopped, 'max-steps');
      assert.equal(run.steps.length, 2);
      assert.deepEqual(run.citations, [1, 2]);
      const last = s.seen[s.seen.length - 1].body;
      assert.equal(last.tool_choice, 'none');
      // The third call of the message gets an answer too, or the API would refuse the next request.
      assert.deepEqual(last.messages.filter((m) => m.role === 'tool').map((m) => String(m.content).slice(0, 12)), ['[step 1] ech', '[step 2] ech', 'Not run: the']);
      assert.match(String(last.messages[last.messages.length - 1].content), /last tool call/);
    } finally {
      await s.close();
    }
  });

  it('stops when told to, with every call answered', async () => {
    const s = await stub(() => calls(['slow', {}], ['echo', { text: 'x' }]));
    try {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 150);
      const run = await runAgent({ question: 'q', provider: provider(s.url), ctx: noCtx, tools: [slow, echo], signal: abort.signal });
      assert.equal(run.stopped, 'aborted');
      const asked = run.messages.filter((m) => m.role === 'assistant').flatMap((m) => m.tool_calls ?? []).map((c) => c.id);
      const answered = run.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
      assert.deepEqual(answered, asked);
    } finally {
      await s.close();
    }
  });

  it('ends with the error when the API fails or the model gives no answer', async () => {
    const s = await stub((_r, n) => (n === 0 ? { status: 401, json: { error: { message: 'Authentication Fails' } } } : answer('', 'length')));
    try {
      const a = await runAgent({ question: 'q', provider: provider(s.url), ctx: noCtx, tools: [echo] });
      assert.equal(a.stopped, 'error');
      assert.match(a.error ?? '', /401: Authentication Fails/);
      const b = await runAgent({ question: 'q', provider: provider(s.url), ctx: noCtx, tools: [echo] });
      assert.equal(b.stopped, 'error');
      assert.match(b.error ?? '', /finish reason: length.*maxTokens/);
    } finally {
      await s.close();
    }
  });

  it('continues a session: the conversation so far, and the step numbers after its own', async () => {
    const s = await stub((_r, n) => [calls(['echo', { text: 'one' }]), answer('One [step 1].'), calls(['echo', { text: 'two' }]), answer('Two [step 2], after [step 1].')][n]);
    try {
      const first = await runAgent({ question: 'first', provider: provider(s.url), ctx: noCtx, tools: [echo] });
      const second = await runAgent({ question: 'second', provider: provider(s.url), ctx: noCtx, tools: [echo], history: first.messages, firstStep: 2 });
      assert.deepEqual(second.steps.map((st) => st.n), [2]);
      assert.deepEqual(second.citations, [2]); // step 1 is not one of this run's
      const sent = s.seen[2].body.messages;
      assert.equal(sent.filter((m) => m.role === 'system').length, 1);
      assert.deepEqual(sent.filter((m) => m.role === 'user').map((m) => m.content), ['first', 'second']);
    } finally {
      await s.close();
    }
  });

  it('reads the steps an answer cites', () => {
    assert.deepEqual(citedSteps('See [step 2], [Step 1 and 4] and [steps 5–6]; not [step 9] or [note 3].', [1, 2, 3, 4, 5, 6]), [1, 2, 4, 5, 6]);
    assert.deepEqual(citedSteps('no citations', [1]), []);
  });

  it('writes a run as text', () => {
    const run: AgentRun = {
      steps: [{ n: 1, tool: 'echo', args: {}, title: 'Echo', subtitle: 'hi', summary: 'said hi', ok: true, ms: 12 }],
      answer: 'Hi [step 1].',
      citations: [1],
      rounds: 2,
      usage: { prompt: 10, completion: 5, total: 15 },
      messages: [],
    };
    assert.equal(formatStep(run.steps[0]), '[1] Echo · hi · 12 ms\n    said hi');
    assert.equal(formatEnd(run), 'Hi [step 1].\n(cites step 1 · 1 step · 15 tokens)');
    assert.match(formatEnd({ ...run, answer: '', stopped: 'error', error: 'no key' }), /No answer: no key/);
  });
});

describe('agent sessions', () => {
  it('saves a session without the key, and reads and lists it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-agent-sessions-'));
    try {
      let s = newSession('Why is there no warning in lookup_row?', 'm', 'https://api.example.com', new Date('2026-12-10T09:30:00.123Z'));
      assert.equal(s.id, '20261210T093000Z-why-is-there-no-warning-in-lookup-row');
      const run: AgentRun = {
        steps: [{ n: 1, tool: 'echo', args: { text: KEY }, title: 'Echo', subtitle: '', summary: `leaked ${KEY}`, ok: true, ms: 1 }],
        answer: 'a',
        citations: [],
        rounds: 1,
        usage: { prompt: 1, completion: 1, total: 2 },
        messages: [{ role: 'user', content: `key ${KEY}` }],
      };
      s = addTurn(s, 'Why is there no warning in lookup_row?', { fn: 'lookup_row' }, run, new Date('2026-12-10T09:31:00Z'));
      const file = saveSession(dir, s, [KEY]);
      assert.equal(path.dirname(file), sessionsDir(dir));
      assert.equal(fs.readFileSync(file, 'utf8').includes(KEY), false);
      const back = readSession(dir, s.id);
      assert.equal(back?.turns.length, 1);
      assert.equal(back?.turns[0].steps[0].summary, 'leaked [redacted]');
      assert.equal(newSession('q', 'm', 'https://user:secret@api.example.com/v1/').baseUrl, 'https://api.example.com/v1');
      const older = newSession('older', 'm', 'u', new Date('2026-12-01T00:00:00Z'));
      saveSession(dir, older);
      assert.deepEqual(listSessions(dir).map((x) => x.id), [s.id, older.id]);
      // What the sessions list shows: the steps so far, and what the first question was about.
      assert.deepEqual(listSessions(dir)[0], { id: s.id, title: 'Why is there no warning in lookup_row?', updated: '2026-12-10T09:31:00.000Z', turns: 1, steps: 1, file: undefined, fn: 'lookup_row' });
      s = addTurn(s, 'And row_of?', { file: path.join(dir, 'src', 'table.c'), fn: 'row_of' }, run, new Date('2026-12-10T09:40:00Z'));
      saveSession(dir, s);
      // A question about the project (no scope) names nothing: the first one that has a scope does.
      let p = newSession('Which calls go into another file?', 'm', 'u', new Date('2026-12-09T00:00:00Z'));
      p = addTurn(p, 'Which calls go into another file?', undefined, { ...run, steps: [] }, new Date('2026-12-09T00:00:00Z'));
      p = addTurn(p, 'And from table.c?', { file: path.join(dir, 'src', 'table.c') }, run, new Date('2026-12-09T00:01:00Z'));
      saveSession(dir, p);
      assert.deepEqual(
        listSessions(dir).map((x) => [x.steps, x.file, x.fn]),
        [[2, undefined, 'lookup_row'], [1, 'table.c', undefined], [0, undefined, undefined]],
      );
      assert.equal(readSession(dir, '../../etc/passwd'), undefined);
      // Deleting: the file goes, once; a path is no session id.
      assert.equal(deleteSession(dir, older.id), true);
      assert.equal(deleteSession(dir, older.id), false);
      assert.equal(deleteSession(dir, '../../etc/passwd'), false);
      assert.deepEqual(listSessions(dir).map((x) => x.id), [s.id, p.id]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agent tools without clang', () => {
  it('turns CTU on or off and sets the checkers of a run', () => {
    const fo = { analyzerConfig: { 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': '/old', mode: 'deep' }, cc1Args: [], extraArgs: [], checkers: ['core'] };
    assert.deepEqual(agentRunOptions(fo, { ctu: false }, '/w/.csa-ctu').analyzerConfig, { mode: 'deep' });
    assert.deepEqual(agentRunOptions({ ...fo, analyzerConfig: {} }, { ctu: true }, '/w/.csa-ctu').analyzerConfig, { 'experimental-enable-naive-ctu-analysis': 'true', 'ctu-dir': '/w/.csa-ctu' });
    assert.deepEqual(agentRunOptions(fo, { checkers: ['core', 'unix'] }, '/x').checkers, ['core', 'unix']);
    assert.deepEqual(agentRunOptions(fo, {}, '/x'), fo);
  });

  it('finds the blocks of a call in a CFG', () => {
    const [cfg] = parseCfgDump(
      [
        'int lookup_row(void)',
        ' [B2 (ENTRY)]',
        '   Succs (1): B1',
        '',
        ' [B1]',
        '   1: row_of',
        '   2: [B1.1] (ImplicitCastExpr, FunctionToPointerDecay, int (*)(int))',
        '   3: i',
        '   4: [B1.2]([B1.3])',
        '   5: return table[[B1.4]];',
        '   Preds (1): B2',
        '   Succs (1): B0',
        '',
        ' [B0 (EXIT)]',
        '   Preds (1): B1',
      ].join('\n'),
    );
    assert.deepEqual(callBlocks(cfg, 'row_of'), [1]);
    assert.deepEqual(callBlocks(cfg, 'row'), []);
  });

  it('draws a call graph step: callers on the left, callees on the right, styled by where their body is', async () => {
    const callees = [
      { name: 'getenv', how: 'no body' as const, why: 'no body in the project' },
      { name: 'row_of', file: 'src/table.c', how: 'other-file' as const, linkage: 'external' },
      { name: 'pick', how: 'ambiguous' as const, candidates: ['src/a.c', 'src/b.c'] },
      ...Array.from({ length: 31 }, (_, i) => ({ name: `f${i}`, file: 'src/x.c', how: 'same-file' as const })),
    ];
    const d = { kind: 'call_graph' as const, fn: { name: 'lookup_row', file: 'src/taint_flow.c' }, callees, callers: [{ name: 'main', file: 'src/main.c', how: 'other-file' as const }] };
    const dot = callGraphDot(d);
    assert.match(dot, /ag-cg-out-0".*style="rounded,dashed"/);
    assert.match(dot, /ag-cg-out-1".*fillcolor="#e3eefc"/);
    assert.match(dot, /ag-cg-out-2".*fillcolor="#fff1d6"/);
    assert.match(dot, /\+4 more callees/);
    const ids = svgIds(await layout(dot));
    assert.ok(['ag-cg-fn', 'ag-cg-in-0', 'ag-cg-out-0', 'ag-cg-out-29'].every((id) => ids.includes(id)), ids.join(' '));
    assert.equal(ids.includes('ag-cg-out-30'), false);
    // The page gets the dot with the step; steps it draws as tables get none.
    assert.equal(stepView({ n: 1, tool: 'call_graph', args: {}, title: '', subtitle: '', summary: '', ok: true, ms: 1, data: d }).dot, dot);
    assert.equal(stepView({ n: 2, tool: 'project_index', args: {}, title: '', subtitle: '', summary: '', ok: true, ms: 1 }).dot, undefined);
  });

  it('offers the five tools, each with a JSON schema', () => {
    assert.deepEqual(AGENT_TOOLS.map((t) => t.spec.function.name), ['call_graph', 'find_definition', 'run_checkers', 'cross_procedure_cfg', 'project_index']);
    for (const t of AGENT_TOOLS) {
      assert.equal((t.spec.function.parameters as { type: string }).type, 'object');
      assert.ok(t.spec.function.description.length > 40);
    }
  });
});

// ---------------------------------------------------------------------------
// The tools with clang, on the demo project
// ---------------------------------------------------------------------------

describe('agent tools on the demo', () => {
  let dir: string;
  let demo: string;
  let runner: ClangRunner | undefined;
  let ctx: AgentToolContext;
  let skip: string | undefined;
  let ctuSkip: string | undefined;

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-agent-demo-'));
    demo = path.join(dir, 'demo');
    const clang = CLANG.includes('/') ? path.resolve(CLANG) : spawnSync('bash', ['-c', 'command -v "$0"', CLANG], { encoding: 'utf8' }).stdout.trim();
    const setup = spawnSync('bash', [path.join(root, 'examples', 'demo', 'setup.sh'), '--clang', clang, demo], { encoding: 'utf8' });
    if (setup.status !== 0) {
      skip = `demo setup failed: ${setup.stderr.slice(0, 300)}`;
      return;
    }
    const db = path.join(demo, 'compile_commands.json');
    const r = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: db, workspaceRoots: [demo], timeoutMs: 60_000 });
    runner = r;
    const ctuDir = path.join(demo, '.csa-ctu');
    const ctu = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: db, ctuDir, jobs: 8 });
    if (ctu.toolMissing || !ctu.mappedSymbols) {
      ctuSkip = ctu.toolMissing ?? 'the CTU index is empty';
    }
    const toolchain = checkToolchain(CLANG, EXTDEF);
    const opts = loadOptions(demo);
    let names: Promise<string[]> | undefined;
    ctx = workspaceContext({
      root: demo,
      runner: r,
      compileCommands: db,
      indexCacheDir: path.join(dir, 'index'),
      extdefMapping: EXTDEF,
      jobs: 8,
      ctuDir,
      fileOptions: (f) => effectiveOptions(opts, demo, f),
      defaultCheckers: ['core'],
      extraCheckers: ['debug.Stats'],
      toolchain: () => toolchain,
      checkerNames: () => (names ??= r.checkerHelp().then((h) => [h.stable, h.alpha, h.developer].flatMap((t) => parseCheckerHelp(t).map((c) => c.name)))),
    });
  });

  after(() => {
    runner?.dispose();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const use = async (name: string, args: Record<string, unknown>) => {
    const out = await toolByName(name)!.run(args, ctx);
    return out;
  };
  const data = <K extends StepData['kind']>(d: StepData | undefined, kind: K) => {
    assert.equal(d?.kind, kind);
    return d as Extract<StepData, { kind: K }>;
  };

  it("call_graph: lookup_row's callees, and where their bodies are", async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('call_graph', { function: 'lookup_row' });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'call_graph');
    assert.equal(d.fn.file, 'src/taint_flow.c');
    const by = Object.fromEntries(d.callees.map((c) => [c.name, c]));
    assert.equal(by.row_of.how, 'other-file');
    assert.equal(by.row_of.file, 'src/table.c');
    assert.equal(by.getenv.how, 'no body');
    assert.match(out.summary, /row_of is in src\/table\.c/);
    assert.match(out.text, /row_of: defined in another file, src\/table\.c \(external linkage\)/);
  });

  it('call_graph: names the candidates of a name with several bodies', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('call_graph', { function: 'geo::area' });
    assert.equal(out.ok, false);
    assert.match(out.text, /2 functions are named geo::area: geo::area\(int, int\) in src\/shapes\.cpp, geo::area\(int\) in src\/shapes\.cpp/);
    const one = await use('call_graph', { function: 'geo::area(int)' });
    assert.equal(one.ok, true, one.text);
  });

  it('find_definition: the row_of a call in taint_flow.c refers to', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('find_definition', { name: 'row_of', from: 'src/taint_flow.c' });
    assert.equal(out.ok, true);
    const d = data(out.data, 'definition');
    assert.deepEqual(d.target, { how: 'other-file', file: 'src/table.c', name: 'row_of', linkage: 'external' });
    assert.equal(out.summary, 'row_of is defined in src/table.c, with external linkage.');
    const lib = await use('find_definition', { name: 'getenv', from: 'src/taint_flow.c' });
    assert.equal(data(lib.data, 'definition').target.how, 'no body');
  });

  it('run_checkers: no warning without CTU, and why: row_of is not inlined', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('run_checkers', { function: 'lookup_row', ctu: false });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'run');
    assert.equal(d.ctu, false);
    assert.deepEqual(d.checkers, ['core', 'alpha.security.taint.TaintPropagation', 'alpha.security.ArrayBoundV2']);
    assert.equal(d.warnings.length, 0);
    const row = d.notInlined.find((c) => /row_of/.test(c.call));
    assert.ok(row, JSON.stringify(d.notInlined));
    assert.ok(!row.info);
    assert.match(row.why ?? '', /CTU/);
    // The project index tells a call into another file from a library call.
    assert.equal(row.bodyIn, 'src/table.c');
    assert.equal(d.notInlined.find((c) => /getenv/.test(c.call))?.library, true);
    assert.ok(d.taint.some((s) => s.kind === 'source' && /getenv/.test(s.stmt)), JSON.stringify(d.taint));
    assert.equal(out.summary, '0 warnings. Not inlined: row_of(i) (body in src/table.c).');
    assert.match(out.text, /- row_of\(i\) at 49:16: .*\. Project index: the body is in src\/table\.c/);
    assert.equal(out.subtitle, 'lookup_row · TaintPropagation, ArrayBoundV2 · CTU off');
  });

  it("run_checkers: with CTU, row_of comes in from table.c and the tainted index is reported", async (t: TestContext) => {
    if (skip || ctuSkip) {
      return t.skip(skip ?? ctuSkip);
    }
    const out = await use('run_checkers', { function: 'lookup_row', file: 'src/taint_flow.c', ctu: true });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'run');
    assert.equal(d.warnings.length, 1, out.text);
    assert.equal(d.warnings[0].checker, 'alpha.security.ArrayBoundV2');
    assert.equal(d.warnings[0].loc, 'src/taint_flow.c:49:10');
    assert.ok(d.warnings[0].path.length >= 3);
    assert.deepEqual(d.inlinedFrom.map((f) => [f.callee, f.file]), [['row_of', 'src/table.c']]);
    assert.match(out.text, /Inlined from other files \(CTU\):\n- row_of from src\/table\.c/);
  });

  it('run_checkers: refuses a checker this clang does not have, and a function that is not there', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const bad = await use('run_checkers', { function: 'lookup_row', checkers: ['core', 'nosuch.Checker'] });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /no checker or package nosuch\.Checker/);
    const pkg = await use('run_checkers', { function: 'lookup_row', checkers: ['core', 'alpha.security'], ctu: false });
    assert.equal(pkg.ok, true, pkg.text);
    const none = await use('run_checkers', { function: 'nosuch', file: 'src/taint_flow.c' });
    assert.equal(none.ok, false);
    assert.match(none.text, /src\/taint_flow\.c has no function nosuch that clang analyzes\. Its functions: .*lookup_row/);
  });

  it('cross_procedure_cfg: lookup_row into row_of in table.c', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('cross_procedure_cfg', { caller: 'lookup_row', callee: 'row_of' });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'cross_cfg');
    assert.equal(d.caller.file, 'src/taint_flow.c');
    assert.equal(d.callee.file, 'src/table.c');
    assert.equal(d.callBlocks.length, 1);
    assert.match(out.text, new RegExp(`B${d.callBlocks[0]}  <- the call`));
    assert.match(out.text, /Callee row_of in src\/table\.c \(another file\):\nint row_of\(int key\)/);
    // Every element, so that [B1.6] names one that is there.
    assert.match(out.text, /\n {2}6: \[B1\.5\] \(ImplicitCastExpr, FunctionToPointerDecay/);
  });

  it('the Agent tab draws lookup_row and row_of as source, joined at the call', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('cross_procedure_cfg', { caller: 'lookup_row', callee: 'row_of' });
    const d = data(out.data, 'cross_cfg');
    const rows = (cfg: typeof d.caller.cfg) => Object.fromEntries(compactCfg(cfg).filter((b) => b.rows.length).map((b) => [`B${b.id}`, b.rows]));
    // The statements as they read in the source; the arms of the ?: in blocks of their own.
    assert.deepEqual(rows(d.caller.cfg), {
      B1: ['int i = s ? atoi(s) : 0;', 'return table[row_of(i)];'],
      B2: ['atoi(s)'],
      B3: ['0'],
      B4: ['const char *s = getenv("DEMO_ROW");', 'T: s ? ... : ...'],
    });
    assert.deepEqual(rows(d.callee.cfg), { B1: ['return key * 2;'] });
    const dot = crossCfgDot(d);
    const call = d.callBlocks[0];
    assert.match(dot, new RegExp(`aB${call} \\[id="ag-a-B${call}",label=<<TABLE BORDER="2" COLOR="#1e6fd9"`));
    const svg = await layout(dot);
    const ids = svgIds(svg);
    for (const id of [`ag-a-B${call}`, 'ag-b-B1', `ag-call-${call}`, `ag-return-${call}`]) {
      assert.ok(ids.includes(id), `${id} in ${ids.join(' ')}`);
    }
    // One box per function.
    assert.equal(svg.match(/class="cluster"/g)?.length, 2);
  });

  it('project_index: the calls that go into another file', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('project_index', {});
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'project');
    assert.ok(d.crossFile.some((c) => c.caller === 'lookup_row' && c.callee === 'row_of' && c.to === 'src/table.c'));
    assert.equal(d.summary.crossFile, d.crossFile.length);
    assert.equal(d.summary.ambiguous, d.ambiguous.length);
  });

  it('the loop, with a stand-in model that asks the way a model would', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const s = await stub((_r, n) =>
      [
        calls(['call_graph', { function: 'lookup_row' }]),
        calls(['find_definition', { name: 'row_of', from: 'src/taint_flow.c' }], ['run_checkers', { function: 'lookup_row', ctu: false }]),
        answer('row_of is in src/table.c [step 2], and without CTU it is not inlined, so the analyzer reports nothing [step 3].'),
      ][n],
    );
    try {
      const steps: string[] = [];
      const run = await runAgent({ question: 'Why is there no warning in lookup_row?', scope: { file: path.join(demo, 'src', 'taint_flow.c'), fn: 'lookup_row' }, provider: provider(s.url), ctx, onStep: (st) => steps.push(st.title) });
      assert.equal(run.stopped, undefined, run.error);
      assert.deepEqual(steps, ['Call graph', 'Find definition', 'Checker run']);
      assert.deepEqual(run.citations, [2, 3]);
      const results = s.seen[2].body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
      assert.match(results[0], /^\[step 1\] lookup_row, defined in src\/taint_flow\.c/);
      assert.match(results[2], /^\[step 3\] lookup_row in src\/taint_flow\.c; checkers: .*; CTU off\.\nWarnings: 0/);
      assert.match(String(s.seen[0].body.messages[1].content), /function lookup_row in src\/taint_flow\.c/);
    } finally {
      await s.close();
    }
  });

  it('the command line: a question, its steps, and the session', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const s = await stub((_r, n) => [calls(['find_definition', { name: 'row_of', from: 'src/taint_flow.c' }]), answer('In src/table.c [step 1].')][n]);
    try {
      const cli = path.join(root, 'out', 'src', 'cli', 'agent.js');
      const env = { ...process.env, CSA_AGENT_BASE_URL: s.url, CSA_AGENT_MODEL: 'stand-in', CSA_AGENT_API_KEY: KEY, CSA_CLANG: CLANG, CSA_EXTDEF: EXTDEF };
      const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const p = spawn(process.execPath, [cli, '--root', demo, '--function', 'lookup_row', 'Where is row_of?'], { env });
        let stdout = '';
        let stderr = '';
        p.stdout.on('data', (c) => (stdout += c));
        p.stderr.on('data', (c) => (stderr += c));
        p.on('close', (code) => resolve({ code, stdout, stderr }));
      });
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stdout, 'In src/table.c [step 1].\n(cites step 1 · 1 step · 340 tokens)\n');
      assert.match(res.stderr, /\[1\] Find definition · row_of · [\d.]+ m?s\n {4}row_of is defined in src\/table\.c, with external linkage\./);
      const saved = listSessions(demo);
      assert.equal(saved.length, 1);
      const text = fs.readFileSync(path.join(sessionsDir(demo), `${saved[0].id}.json`), 'utf8');
      assert.equal(text.includes(KEY), false);
      assert.equal(readSession(demo, saved[0].id)?.turns[0].citations[0], 1);
    } finally {
      await s.close();
    }
  });

  it('live: a real model answers from the tools (CSA_AGENT_BASE_URL, CSA_AGENT_MODEL, CSA_AGENT_API_KEY)', async (t: TestContext) => {
    const env = process.env;
    if (!env.CSA_AGENT_BASE_URL || !env.CSA_AGENT_MODEL || !env.CSA_AGENT_API_KEY) {
      return t.skip('set CSA_AGENT_BASE_URL, CSA_AGENT_MODEL and CSA_AGENT_API_KEY to ask a real model');
    }
    if (skip) {
      return t.skip(skip);
    }
    const run = await runAgent({
      question: 'Why does lookup_row get no warning from the analyzer, and would it with CTU on?',
      scope: { file: path.join(demo, 'src', 'taint_flow.c'), fn: 'lookup_row' },
      provider: { baseUrl: env.CSA_AGENT_BASE_URL, model: env.CSA_AGENT_MODEL, apiKey: env.CSA_AGENT_API_KEY, timeoutMs: 180_000, maxTokens: Number(env.CSA_AGENT_MAX_TOKENS) || undefined },
      ctx,
      onStep: (st) => t.diagnostic(formatStep(st)),
    });
    t.diagnostic(formatEnd(run));
    assert.notEqual(run.stopped, 'error', run.error);
    assert.ok(run.steps.length >= 1, 'the model used no tool');
    assert.ok(run.steps.some((st) => st.ok));
    assert.ok(run.answer.length > 0);
    assert.ok(run.citations.length >= 1, `the answer cites no step:\n${run.answer}`);
  });
});
