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
import { callGraphDot, compactCfg, crossCfgDot, stepView, taintGraphDot } from '../src/agent/evidence';
import { citedSteps, runAgent, scopeText, SYSTEM_PROMPT, type AgentRun } from '../src/agent/loop';
import { chat, chatUrl, listModels, modelsUrl, ProviderError, type ChatMessage, type ProviderConfig } from '../src/agent/provider';
import { addTurn, deleteSession, listSessions, newSession, readSession, saveSession, sessionsDir } from '../src/agent/sessions';
import { AGENT_TOOLS, callBlocks, ruleInEffect, ruleText, toolByName, type AgentTool, type AgentToolContext, type StepData } from '../src/agent/tools';
import { formatEnd, formatStep } from '../src/agent/transcript';
import { AGENT_EGRAPH_MAX_MS, agentRunOptions, egraphTooBig, workspaceContext } from '../src/agent/workspace';
import { ClangRunner } from '../src/clangRunner';
import { buildCtuIndex } from '../src/ctu';
import { effectiveOptions, loadOptions } from '../src/options';
import { parseCfgDump, parseCheckerHelp } from '../src/parsers';
import { parseRulesYaml, writeRulesFile } from '../src/taintConfig';
import { keepComparison, type ScopeCompareResult, type ScopeRow } from '../src/scopeCompare';
import { checkToolchain } from '../src/toolchain';
import { loadReports, reportsPath, saveReports, type ReportStore, type TuResult } from '../src/tuReports';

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

  it('draws a taint graph step: a node per step, a box per file, and the taint from step to step', async () => {
    const d: Extract<StepData, { kind: 'taint_graph' }> = {
      kind: 'taint_graph',
      file: 'src/taint_flow.c',
      fn: 'lookup_row',
      checkers: ['core', 'alpha.security.taint.TaintPropagation'],
      ctu: true,
      functions: [
        { name: 'lookup_row', file: 'src/taint_flow.c', callBlocks: [], onPath: true },
        { name: 'row_of', file: 'src/table.c', parent: 0, callBlocks: [1], call: 'row_of(clamp(i))', foreign: true, onPath: true },
        { name: 'clamp', file: 'src/table.c', parent: 0, callBlocks: [1], call: 'clamp(i)', foreign: true, onPath: true },
      ],
      steps: [
        { id: 0, kind: 'source', stmt: 'getenv("X")', loc: '47:19', values: ['return value'], fn: 0, block: 1, from: [] },
        { id: 1, kind: 'propagation', stmt: 'atoi(s)', values: ['return value'], fn: 0, block: 1, from: [0] },
        { id: 2, kind: 'propagation', stmt: 'atoi(k)', values: ['return value'], fn: 2, block: 1, from: [1] },
        { id: 3, kind: 'sink', stmt: 'table[row_of(clamp(i))]', values: ['row_of(clamp(i))'], fn: 0, block: 1, from: [2], message: 'tainted index', checker: 'alpha.security.ArrayBoundV2' },
        { id: 4, kind: 'stop', stmt: 'opaque(x)', values: ['return value'], fn: 0, block: 1, from: [3], note: 'not inlined: its body is in src/x.c, and CTU is off' },
        { id: 5, kind: 'propagation', stmt: 'deep(y)', values: ['return value'], fn: -1, from: [0] },
      ],
      warnings: [],
    };
    const dot = taintGraphDot(d);
    // A node per step, in the colours of its kind: what it is, where, the statement, and what it does to which value.
    assert.match(dot, /\n {4}s0 \[id="ag-tg-s0",label=<<TABLE BORDER="1" COLOR="#b42318" BGCOLOR="#fee4e2"[^\n]*<B>1 · source<\/B><\/FONT>  <FONT COLOR="#667085" POINT-SIZE="9">47:19 · B1<\/FONT>/);
    assert.match(dot, /s0 \[[^\n]*getenv\(&quot;X&quot;\)[^\n]*taints return value/);
    assert.match(dot, /s1 \[id="ag-tg-s1",label=<<TABLE BORDER="1" COLOR="#b54708" BGCOLOR="#fef0c7"[^\n]*<B>2 · propagation<\/B>/);
    assert.match(dot, /s3 \[[^\n]*<B>4 · sink<\/B>[^\n]*table&#91;row_of\(clamp\(i\)\)&#93;[^\n]*tainted: row_of\(clamp\(i\)\)[^\n]*tainted index/);
    assert.match(dot, /s4 \[[^\n]*BGCOLOR="#f2f4f7"[^\n]*<B>5 · not carried<\/B>[^\n]*untainted: return value[^\n]*not inlined: its body is in src\/x\.c, and CTU is off/);
    // A box per file: the analyzed function's file, and src/table.c (another file, blue) with a dashed box per function.
    assert.match(dot, /subgraph cluster_file0 \{\n {4}label="lookup_row · src\/taint_flow\.c";[^\n]*fillcolor="#f4f6f9"/);
    assert.match(dot, /subgraph cluster_file1 \{\n {4}label="src\/table\.c · another file";[^\n]*fillcolor="#eef4ff"/);
    assert.match(dot, /subgraph cluster_fn1 \{\n {6}label="row_of · inlined by CTU"; labeljust=l; style="rounded,dashed"/);
    assert.match(dot, /subgraph cluster_fn2 \{\n {6}label="clamp · inlined by CTU"/);
    assert.match(dot, /\n {6}s2 \[id="ag-tg-s2"/);
    // row_of has no step of its own, and the taint goes through it: a node for its call, between the steps around it.
    assert.match(dot, /\n {6}f1 \[id="ag-tg-f1",label=<<TABLE[^\n]*<B>row_of\(clamp\(i\)\)<\/B>[^\n]*the taint goes through it/);
    // A step in a function the graph does not draw is outside the boxes.
    assert.match(dot, /\n {2}s5 \[id="ag-tg-s5"/);
    // The taint: red from step to step, through row_of; grey and dashed into the call that does not carry it.
    assert.deepEqual(dot.split('\n').filter((l) => l.includes(' -> ')).map((l) => l.trim()), [
      's2 -> f1 [id="ag-taint-0"];',
      'f1 -> s3 [id="ag-taint-1"];',
      's0 -> s1 [id="ag-taint-2"];',
      's1 -> s2 [id="ag-taint-3"];',
      's3 -> s4 [id="ag-taint-4",color="#98a2b3",style=dashed];',
      's0 -> s5 [id="ag-taint-5"];',
    ]);
    assert.match(dot, /edge \[[^\]]*color="#d92d20",penwidth=1\.6/);
    // row_of's node is beside the step it takes the taint from, so the line goes across into its box.
    assert.match(dot, /\n {2}\{ rank=same; s2; f1 \}\n\}$/);
    const svg = await layout(dot);
    const ids = svgIds(svg);
    for (const id of ['ag-tg-s0', 'ag-tg-s1', 'ag-tg-s2', 'ag-tg-s3', 'ag-tg-s4', 'ag-tg-s5', 'ag-tg-f1', 'ag-taint-0', 'ag-taint-5']) {
      assert.ok(ids.includes(id), `${id} in ${ids.join(' ')}`);
    }
    assert.equal(svg.match(/class="cluster"/g)?.length, 4);
    assert.equal(stepView({ n: 1, tool: 'taint_graph', args: {}, title: '', subtitle: '', summary: '', ok: true, ms: 1, data: d }).dot, dot);
  });

  it('writes a taint rule in a line, and knows which rule of a function clang goes by', () => {
    assert.equal(ruleText({ kind: 'propagation', name: 'row_of', srcArgs: [0], dstArgs: [-1] }), 'propagation row_of: from [0] to [-1]');
    assert.equal(ruleText({ kind: 'source', name: 'read_input', dstArgs: [-1] }), 'source read_input: taints [-1]');
    assert.equal(ruleText({ kind: 'filter', name: 'clean', scope: 'util', args: [0] }), 'sanitizer util::clean: cleans [0]');
    assert.equal(ruleText({ kind: 'sink', name: 'run', scope: 'proc::', args: [0, 1] }), 'sink proc::run: reports [0, 1]');
    const prop = { kind: 'propagation' as const, name: 'row_of', srcArgs: [0], dstArgs: [-1] };
    const sink = { kind: 'sink' as const, name: 'row_of', args: [0] };
    const clean = { kind: 'filter' as const, name: 'row_of', args: [0] };
    // One rule a call: sanitizers, then sinks, then propagations and sources, whatever the order of the file.
    assert.equal(ruleInEffect([prop, sink], prop), sink);
    assert.equal(ruleInEffect([prop, sink, clean], sink), clean);
    assert.equal(ruleInEffect([prop, { kind: 'sink', name: 'other', args: [0] }], prop), prop);
    assert.equal(ruleInEffect([{ ...prop, scope: 'a' }], prop), undefined);
  });

  it('offers the ten tools, each with a JSON schema', () => {
    assert.deepEqual(AGENT_TOOLS.map((t) => t.spec.function.name), ['call_graph', 'find_definition', 'run_checkers', 'cross_procedure_cfg', 'taint_graph', 'add_taint_rule', 'project_index', 'reports', 'analyze_tu', 'comparisons']);
    for (const t of AGENT_TOOLS) {
      assert.equal((t.spec.function.parameters as { type: string }).type, 'object');
      assert.ok(t.spec.function.description.length > 40);
    }
  });
});

// ---------------------------------------------------------------------------
// Reports of whole TUs: the saved runs the agent reads, and what it is told of them
// ---------------------------------------------------------------------------

describe('agent and the saved comparisons', () => {
  let dir: string;
  const row = (over: Partial<ScopeRow>): ScopeRow => ({
    value: '', baseline: false, files: 2, failed: 0, reports: 0, added: [], removed: [], addedCount: 0, removedCount: 0, newlyCut: [], noLongerCut: [], timeMs: 1000, reused: 0, ...over,
  });
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-agent-cmp-'));
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const use = (args: Record<string, unknown>) => toolByName('comparisons')!.run(args, { root: dir } as AgentToolContext);

  it('says when nothing is saved, and reads the newest comparison or the one asked for', async () => {
    const none = await use({});
    assert.equal(none.ok, false);
    assert.match(none.text, /no comparison is saved yet/);
    const base: ScopeCompareResult = {
      scope: 'project', option: 'ipa', files: ['a.c', 'b.c'], planned: 2, rows: [], diffs: [], baselineSaved: 2, runs: 2, wallMs: 3000, finishedAt: Date.UTC(2026, 11, 12, 15, 0),
    };
    keepComparison(dir, {
      ...base,
      rows: [
        row({ value: 'dynamic-bifurcate', baseline: true, reports: 6, functions: 15, budgetHit: 12, totalBlocks: 100, unreachableBlocks: 60 }),
        row({ value: 'none', reports: 1, removedCount: 5, functions: 41, budgetHit: 31, newlyCut: ['a.c: f'], removed: [{ tu: 'a.c', label: 'Garbage (a.c:538)', file: 'a.c', line: 538, column: 7, checker: 'core.uninitialized.Assign', function: 'g' }], totalBlocks: 100, unreachableBlocks: 45 }),
      ],
      diffs: [{ tu: 'a.c', baseline: { reports: 6, budgetHit: 12 }, values: [{ value: 'none', reports: 1, added: 0, removed: 5, budgetHit: 31, same: false }] }],
    });
    keepComparison(dir, { ...base, option: 'max-nodes', rows: [row({ value: '225000', baseline: true, reports: 3 }), row({ value: '20000', reports: 3 })] });
    const newest = await use({});
    assert.ok(newest.ok);
    assert.match(newest.text, /^Comparison of max-nodes on 2 TUs of the project/);
    assert.match(newest.text, /Other saved comparisons: ipa on the project/);
    const ipa = await use({ option: 'ipa' });
    assert.match(ipa.text, /none: 1 report\(s\) \(\+0 −5\), 31 cut short \(\+1 −0\), 55% of blocks reached/);
    assert.match(ipa.text, /- a\.c:538:7 \[core\.uninitialized\.Assign\] Garbage \(analyzed from g\)/);
    assert.match(ipa.text, /a\.c: baseline 6; none 1 \(\+0 −5\)/);
    assert.equal(ipa.data?.kind, 'comparison');
    assert.equal((await use({ option: 'unroll-loops' })).ok, false);
  });
});

describe('agent and the saved whole-TU runs', () => {
  let dir: string;
  let ctx: AgentToolContext;
  const at = (file: string, line: number, column: number) => ({ file, line, column, severity: 'note', message: '' });
  const run = (over: Partial<TuResult>): TuResult => ({ analyzedAt: Date.UTC(2026, 11, 12, 14, 0), mtimeMs: 0, key: 'k', checkers: ['core', 'unix'], timeMs: 1200, code: 0, reports: [], cwd: dir, ...over });

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-agent-store-'));
    fs.mkdirSync(path.join(dir, 'src', 'filters'), { recursive: true });
    for (const f of ['src/filters/echo.c', 'src/filters/mix.c', 'src/broken.c', 'src/old.c']) {
      fs.writeFileSync(path.join(dir, f), 'int x;\n');
    }
    const mtime = (f: string) => fs.statSync(path.join(dir, f)).mtimeMs;
    const store: ReportStore = {
      version: 1,
      files: {
        'src/filters/echo.c': run({
          mtimeMs: mtime('src/filters/echo.c'),
          functions: 8,
          budgetHit: ['init', 'config_output'],
          reports: [
            {
              checker: 'core.NullDereference',
              severity: 'warning',
              message: "Access to field 'pts' results in a dereference of a null pointer",
              file: 'src/filters/echo.c',
              line: 241,
              column: 19,
              function: 'try_push_frame',
              entry: 'activate',
              path: [
                { ...at('src/filters/echo.c', 293, 15), message: "Calling 'try_push_frame'" },
                { ...at('src/filters/echo.c', 222, 23), message: 'Initializing to a null pointer value' },
                { ...at('src/filters/echo.c', 241, 19), message: "Access to field 'pts' results in a dereference of a null pointer" },
              ],
            },
            { checker: 'deadcode.DeadStores', severity: 'warning', message: "Value stored to 'i' is never read", file: 'src/filters/echo.c', line: 308, column: 5, function: 'find_index', entry: 'find_index', path: [] },
          ],
        }),
        'src/filters/mix.c': run({ mtimeMs: mtime('src/filters/mix.c'), functions: 5 }),
        'src/broken.c': run({ mtimeMs: mtime('src/broken.c'), code: 1, error: "'config.h' file not found" }),
        // Changed since its run.
        'src/old.c': run({ mtimeMs: 1, reports: [{ checker: 'unix.Malloc', severity: 'warning', message: 'Potential memory leak', file: 'src/old.c', line: 3, column: 1, function: 'make', entry: 'make', path: [] }] }),
      },
    };
    saveReports(dir, store);
    ctx = { root: dir, savedReports: () => loadReports(dir) } as AgentToolContext;
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const use = (args: Record<string, unknown>) => toolByName('reports')!.run(args, ctx);
  const reportsData = (d: StepData | undefined) => {
    assert.equal(d?.kind, 'reports');
    return d as Extract<StepData, { kind: 'reports' }>;
  };

  it('reports: the project in a line a file, the checkers said once, the function a report starts in', async () => {
    const out = await use({});
    assert.equal(out.ok, true);
    const lines = out.text.split('\n');
    assert.equal(lines[0], `Saved whole-TU runs (.vscode/csa-inspector-reports.json): 4 files, 3 reports, 1 failed; the last analyzed 2026-12-12 14:00 UTC. 1 file changed since its run (the reports may be out of date): src/old.c.`);
    assert.equal(lines[1], 'Checkers: core, unix.');
    assert.equal(lines[2], 'By checker: core.NullDereference 1, deadcode.DeadStores 1, unix.Malloc 1.');
    assert.ok(lines.includes('src/filters/echo.c: 2 reports (8 functions, 2 cut short by a budget).'), out.text);
    assert.ok(lines.includes("1. src/filters/echo.c:241:19 [core.NullDereference] Access to field 'pts' results in a dereference of a null pointer; in try_push_frame, analyzed from activate (inlined there)"), out.text);
    assert.ok(lines.includes("src/broken.c: failed: 'config.h' file not found."), out.text);
    assert.ok(lines.includes('src/old.c: 1 report. Changed since its run.'), out.text);
    assert.ok(lines.includes('1 other file without reports: src/filters/mix.c.'), out.text);
    // Three reports: each with its path.
    assert.ok(lines.some((l) => l === "   path: 293:15 Calling 'try_push_frame'; 222:23 Initializing to a null pointer value; 241:19 Access to field 'pts' results in a dereference of a null pointer"), out.text);
    assert.equal(out.summary, "3 reports in 2 files; the first at src/filters/echo.c:241:19: Access to field 'pts' results in a dereference of a null pointer. 1 file changed since its run.");
    const d = reportsData(out.data);
    assert.deepEqual(d.totals, { files: 4, failed: 1, reports: 3, stale: 1 });
    assert.deepEqual(d.tus.map((t) => t.file), ['src/filters/echo.c', 'src/old.c', 'src/broken.c']);
    assert.equal(d.tus[0].reports[0].entry, 'activate');
    assert.equal(d.tus[0].reports[1].entry, undefined, 'the entry is said only when it is another function');
    assert.equal(d.quiet, 1);
  });

  it('reports: one file in full, by its name, a folder, a checker or package, a function or the one a report starts in', async () => {
    const one = await use({ file: 'echo.c' });
    assert.match(one.text, /\nsrc\/filters\/echo\.c: analyzed 2026-12-12 14:00 UTC in 1\.2 s with core, unix; 2 reports; 8 functions analyzed on their own, a budget cut 2 short \(some of their paths were not explored\): init, config_output\.\n/);
    assert.deepEqual(reportsData(one.data).tus.map((t) => t.file), ['src/filters/echo.c']);
    const folder = reportsData((await use({ file: 'src/filters/' })).data);
    assert.deepEqual(folder.tus.map((t) => t.file), ['src/filters/echo.c', 'src/filters/mix.c'], 'a folder of a few files: each one, reports or not');
    const pkg = await use({ checker: 'core' });
    assert.deepEqual(reportsData(pkg.data).tus.flatMap((t) => t.reports.map((r) => r.checker)), ['core.NullDereference']);
    assert.match(pkg.text, /\n3 other files with no matching report: /);
    assert.deepEqual(reportsData((await use({ function: 'activate' })).data).tus.flatMap((t) => t.reports.map((r) => r.function)), ['try_push_frame']);
    assert.deepEqual(reportsData((await use({ function: 'find_index' })).data).tus.flatMap((t) => t.reports.map((r) => r.function)), ['find_index']);
    const none = await use({ file: 'src/nothere.c' });
    assert.equal(none.ok, true);
    assert.match(none.text, /^No saved whole-TU run of src\/nothere\.c \(4 files are saved in \.vscode\/csa-inspector-reports\.json\)\. analyze_tu analyzes it now\.$/);
  });

  it("run_checkers and taint_graph: say when the CTU index is another clang's, instead of running without its imports", async () => {
    const stale = 'The CTU index in .csa-ctu was built with clang version 19.1.7. This clang (clang version 23.1.7) can\'t load ASTs another clang version wrote, so a CTU run would import nothing from other files. Rebuild the CTU index with this clang.';
    const ctx = {
      root: '/work',
      functions: async () => ['f'],
      checkerNames: async () => [],
      fileCheckers: () => ['core'],
      ctu: () => ({ dir: '/work/.csa-ctu', ready: true }),
      ctuStale: async () => stale,
    } as unknown as AgentToolContext;
    for (const tool of ['run_checkers', 'taint_graph']) {
      const out = await toolByName(tool)!.run({ function: 'f', file: 'src/a.c', ctu: true }, ctx);
      assert.equal(out.ok, false, tool);
      assert.match(out.text, /built with clang version 19\.1\.7\..*Rebuild CTU index above the panel.*or run with ctu false\.$/, tool);
    }
  });

  it('reports: says how to get them when nothing is saved', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'csa-agent-nostore-'));
    try {
      const out = await toolByName('reports')!.run({}, { root: empty, savedReports: () => loadReports(empty) } as AgentToolContext);
      assert.equal(out.ok, true);
      assert.equal(out.summary, 'No whole-TU run is saved yet.');
      assert.match(out.text, /analyze_tu analyzes one file now; for every file of the project, ask the user to run "CSA Inspector: Analyze Project"\.$/);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });

  it('tells the model what the user looks at: a function, a whole TU or the project, and what is saved of it', () => {
    const f = (rel: string) => path.join(dir, rel);
    assert.equal(
      scopeText(ctx, { file: f('src/filters/echo.c'), fn: 'activate' }),
      '\n\n(The user is looking at function activate in src/filters/echo.c. Its saved whole-TU run has 2 reports, 1 in or from this function: the reports tool lists them.)',
    );
    assert.equal(scopeText(ctx, { file: f('src/filters/mix.c') }), '\n\n(The user is looking at the whole TU of src/filters/mix.c: every function of the file. Its saved whole-TU run has no reports.)');
    assert.equal(scopeText(ctx, { file: f('src/old.c') }), '\n\n(The user is looking at the whole TU of src/old.c: every function of the file. Its saved whole-TU run (the file changed since) has 1 report: the reports tool lists them.)');
    assert.equal(scopeText(ctx, { file: f('src/new.c') }), '\n\n(The user is looking at the whole TU of src/new.c: every function of the file. No whole-TU run of it is saved: analyze_tu runs one.)');
    assert.equal(scopeText(ctx, {}), '\n\n(The user asks about the project. Saved whole-TU runs: 3 reports in 4 files (1 failed): the reports tool lists them.)');
    assert.equal(scopeText(noCtx, {}), '');
    assert.match(SYSTEM_PROMPT, /start with reports/);
  });

  it("dumps a function's exploded graph only when it can be read", () => {
    const stats = (wl: string) => `f.c:3:1: warning: big -> Total CFGBlocks: 36 | Unreachable CFGBlocks: 0 | Exhausted Block: yes | Empty WorkList: ${wl} [debug.Stats]\n`;
    const progress = (ms: number) => `ANALYZE (Syntax): f.c big : 0.4 ms\nANALYZE (Path,  Inline_Regular): f.c big : ${ms} ms\n`;
    assert.match(egraphTooBig(progress(20) + stats('no'), 'big') ?? '', /^the analyzer's node budget ran out on big: /);
    assert.match(egraphTooBig(progress(AGENT_EGRAPH_MAX_MS + 100) + stats('yes'), 'big') ?? '', /^exploring big took 250 ms: /);
    assert.equal(egraphTooBig(progress(12) + stats('yes'), 'big'), undefined);
    assert.equal(egraphTooBig('', 'big'), undefined, 'nothing to go by: dump it');
  });
});

// ---------------------------------------------------------------------------
// The tools with clang, on the demo project
// ---------------------------------------------------------------------------

/**
 * A copy of the demo project (examples/demo/setup.sh), its CTU index, and the
 * tools' context as the extension makes it: options read again on every run.
 * `more` adds files to the copy and to its compile_commands.json.
 */
async function demoWorkspace(tag: string, more: Record<string, string> = {}): Promise<{ dir: string; demo: string; runner?: ClangRunner; ctx: AgentToolContext; skip?: string; ctuSkip?: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), tag));
  const demo = path.join(dir, 'demo');
  const clang = CLANG.includes('/') ? path.resolve(CLANG) : spawnSync('bash', ['-c', 'command -v "$0"', CLANG], { encoding: 'utf8' }).stdout.trim();
  const setup = spawnSync('bash', [path.join(root, 'examples', 'demo', 'setup.sh'), '--clang', clang, demo], { encoding: 'utf8' });
  if (setup.status !== 0) {
    return { dir, demo, ctx: noCtx, skip: `demo setup failed: ${setup.stderr.slice(0, 300)}` };
  }
  const db = path.join(demo, 'compile_commands.json');
  if (Object.keys(more).length) {
    const entries = JSON.parse(fs.readFileSync(db, 'utf8')) as { directory: string; file: string; arguments: string[] }[];
    for (const [rel, from] of Object.entries(more)) {
      fs.copyFileSync(from, path.join(demo, rel));
      entries.push({ directory: demo, file: rel, arguments: ['cc', '-std=c11', '-O0', '-g', '-c', rel, '-o', rel.replace(/\.c$/, '.o')] });
    }
    fs.writeFileSync(db, JSON.stringify(entries, null, 1));
  }
  const r = new ClangRunner({ clangPath: CLANG, extraArgs: [], pathCheckers: ['core'], compileCommands: db, workspaceRoots: [demo], timeoutMs: 60_000 });
  const ctuDir = path.join(demo, '.csa-ctu');
  const ctu = await buildCtuIndex({ clangPath: CLANG, extdefMappingPath: EXTDEF, compileCommands: db, ctuDir, jobs: 8 });
  const toolchain = checkToolchain(CLANG, EXTDEF);
  let names: Promise<string[]> | undefined;
  const ctx = workspaceContext({
    root: demo,
    runner: r,
    compileCommands: db,
    indexCacheDir: path.join(dir, 'index'),
    extdefMapping: EXTDEF,
    jobs: 8,
    ctuDir,
    fileOptions: (f) => effectiveOptions(loadOptions(demo), demo, f),
    defaultCheckers: ['core'],
    extraCheckers: ['debug.Stats'],
    toolchain: () => toolchain,
    checkerNames: () => (names ??= r.checkerHelp().then((h) => [h.stable, h.alpha, h.developer].flatMap((t) => parseCheckerHelp(t).map((c) => c.name)))),
  });
  return { dir, demo, runner: r, ctx, ctuSkip: ctu.toolMissing || !ctu.mappedSymbols ? (ctu.toolMissing ?? 'the CTU index is empty') : undefined };
}

describe('agent tools on the demo', () => {
  let dir: string;
  let demo: string;
  let runner: ClangRunner | undefined;
  let ctx: AgentToolContext;
  let skip: string | undefined;
  let ctuSkip: string | undefined;

  before(async () => {
    ({ dir, demo, runner, ctx, skip, ctuSkip } = await demoWorkspace('csa-agent-demo-'));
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

// ---------------------------------------------------------------------------
// Taint: the rules the agent adds, and the taint graph, with clang, on a copy
// of the demo of their own (the rules change the copy's options)
// ---------------------------------------------------------------------------

describe('agent taint tools on the demo', () => {
  let dir: string;
  let demo: string;
  let runner: ClangRunner | undefined;
  let ctx: AgentToolContext;
  let skip: string | undefined;
  let ctuSkip: string | undefined;
  const options = () => path.join(demo, '.vscode', 'csa-inspector.json');
  const rulesFile = () => path.join(demo, '.vscode', 'csa-taint-rules.yaml');
  let pristine = '';

  before(async () => {
    ({ dir, demo, runner, ctx, skip, ctuSkip } = await demoWorkspace('csa-agent-taint-', { 'src/flows.c': path.join(root, 'test', 'fixtures', 'taint', 'flows.c') }));
    if (!skip) {
      pristine = fs.readFileSync(options(), 'utf8');
    }
  });

  after(() => {
    runner?.dispose();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Back to the demo's own options and no rules file. */
  const reset = () => {
    fs.writeFileSync(options(), pristine);
    fs.rmSync(rulesFile(), { force: true });
  };
  const use = (name: string, args: Record<string, unknown>) => toolByName(name)!.run(args, ctx);
  const data = <K extends StepData['kind']>(d: StepData | undefined, kind: K) => {
    assert.equal(d?.kind, kind);
    return d as Extract<StepData, { kind: K }>;
  };
  const where = (d: Extract<StepData, { kind: 'taint_graph' }>) => d.steps.map((s) => `${s.kind} ${s.stmt} @${s.fn >= 0 ? d.functions[s.fn].name.replace(/\(.*$/, '') : '-'}:B${s.block ?? '?'}`);

  it('taint_graph: without CTU the taint stops at row_of, each step on the block of its statement', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    reset();
    const out = await use('taint_graph', { function: 'lookup_row', ctu: false });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'taint_graph');
    assert.equal(d.file, 'src/taint_flow.c');
    assert.deepEqual(d.checkers, ['core', 'alpha.security.taint.TaintPropagation', 'alpha.security.ArrayBoundV2']);
    assert.equal(d.functions.length, 1);
    // atoi(s) is the arm of the ?: in B2, though its node ends on the edge into B1.
    assert.deepEqual(where(d), ['source getenv("DEMO_ROW") @lookup_row:B4', 'propagation atoi(s) @lookup_row:B2', 'stop row_of(i) @lookup_row:B1']);
    assert.deepEqual(d.steps.map((s) => s.from), [[], [0], [1]]);
    assert.equal(d.warnings.length, 0);
    assert.equal(out.summary, '3 taint steps; no sink; it stops at row_of(i).');
    // Why row_of does not carry it: its body is in another file, and CTU is off.
    assert.equal(d.steps[2].note, 'not inlined: its body is in src/table.c, and CTU is off');
    assert.match(out.text, /\n3\. stops at row_of\(i\) at 49:16, in lookup_row B1, from 2 → untainted: return value \(not inlined: its body is in src\/table\.c, and CTU is off\)\n/);
    // The page draws it: the three steps, in one box, and the taint between them.
    const dot = stepView({ n: 1, tool: 'taint_graph', args: {}, title: out.title, subtitle: out.subtitle, summary: out.summary, ok: true, ms: 1, data: d }).dot!;
    const ids = svgIds(await layout(dot));
    for (const id of ['ag-tg-s0', 'ag-tg-s1', 'ag-tg-s2', 'ag-taint-0', 'ag-taint-1']) {
      assert.ok(ids.includes(id), `${id} in ${ids.join(' ')}`);
    }
    assert.match(dot, /s1 -> s2 \[id="ag-taint-1",color="#98a2b3",style=dashed\]/);
    assert.equal(dot.includes('cluster_file1'), false);
  });

  it('taint_graph: with CTU, row_of comes in from table.c and the taint reaches the sink', async (t: TestContext) => {
    if (skip || ctuSkip) {
      return t.skip(skip ?? ctuSkip);
    }
    reset();
    const out = await use('taint_graph', { function: 'lookup_row', ctu: true });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'taint_graph');
    assert.equal(d.ctu, true);
    assert.deepEqual(
      d.functions.map((f) => [f.name, f.file, f.foreign ?? false, f.onPath, f.callBlocks]),
      [
        ['lookup_row', 'src/taint_flow.c', false, true, []],
        ['row_of', 'src/table.c', true, true, [1]],
      ],
    );
    assert.deepEqual(where(d), ['source getenv("DEMO_ROW") @lookup_row:B4', 'propagation atoi(s) @lookup_row:B2', 'sink table[row_of(i)] @lookup_row:B1']);
    assert.equal(d.steps[2].checker, 'alpha.security.ArrayBoundV2');
    assert.equal(out.summary, '3 taint steps, through row_of (from src/table.c); it reaches table[row_of(i)] at 49:10.');
    assert.equal(d.warnings.length, 1);
    assert.match(out.text, /\nFunctions: lookup_row \(src\/taint_flow\.c\); row_of \(src\/table\.c; inlined from another file by CTU at row_of\(i\) in lookup_row B1; the taint goes through it\)\.\n/);
    // The page draws row_of in a box of its own, src/table.c's, and the taint goes from atoi(s) through it to the sink.
    const dot = stepView({ n: 1, tool: 'taint_graph', args: {}, title: out.title, subtitle: out.subtitle, summary: out.summary, ok: true, ms: 1, data: d }).dot!;
    assert.match(dot, /subgraph cluster_file1 \{\n {4}label="row_of · inlined by CTU · src\/table\.c";[^\n]*fillcolor="#eef4ff"/);
    assert.match(dot, /s1 -> f1 \[id="ag-taint-0"\];\n {2}f1 -> s2 \[id="ag-taint-1"\];\n {2}s0 -> s1 \[id="ag-taint-2"\];\n {2}\{ rank=same; s1; f1 \}\n\}$/);
    const ids = svgIds(await layout(dot));
    for (const id of ['ag-tg-s0', 'ag-tg-s1', 'ag-tg-s2', 'ag-tg-f1', 'ag-taint-0', 'ag-taint-1', 'ag-taint-2']) {
      assert.ok(ids.includes(id), `${id} in ${ids.join(' ')}`);
    }
  });

  it('taint_graph: a propagation inside an inlined helper is on the block of the helper', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    reset();
    const out = await use('taint_graph', { function: 't_sites', file: 'src/flows.c' });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'taint_graph');
    // to_int is inlined at both calls: a frame each, one CFG.
    assert.deepEqual(d.functions.map((f) => [f.name, f.call ?? '', f.onPath]), [['t_sites', '', true], ['to_int', 'to_int(a)', true], ['to_int', 'to_int(b)', true]]);
    const props = d.steps.filter((s) => s.kind === 'propagation');
    assert.deepEqual(props.map((s) => [s.stmt, s.fn, s.block]), [['atoi(s)', 1, 1], ['atoi(s)', 2, 1]]);
    assert.match(out.text, /propagation atoi\(s\) at 93:43, in to_int B1, from 1 → return value/);
    // One file, three functions: a dashed box each, the two calls of to_int told apart by the call.
    const dot = stepView({ n: 1, tool: 'taint_graph', args: {}, title: out.title, subtitle: out.subtitle, summary: out.summary, ok: true, ms: 1, data: d }).dot!;
    assert.match(dot, /subgraph cluster_file0 \{\n {4}label="src\/flows\.c";/);
    assert.deepEqual([...dot.matchAll(/subgraph cluster_fn\d+ \{\n\s+label="([^"]*)"/g)].map((m) => m[1]), ['t_sites', 'to_int · inlined at to_int(a)', 'to_int · inlined at to_int(b)']);
    // opaque is declared in flows.c and defined nowhere: the taint stops there.
    assert.deepEqual(d.steps.filter((s) => s.kind === 'stop').map((s) => [s.stmt, s.note]), [['opaque(x)', 'not inlined: no body in the project'], ['opaque(y)', 'not inlined: no body in the project']]);
  });

  it('add_taint_rule: adds a propagation, points the file at the rules, and the next run carries the taint to the sink', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    reset();
    const out = await use('add_taint_rule', { kind: 'propagation', function: 'row_of', from: [0], to: [-1], file: 'src/taint_flow.c' });
    assert.equal(out.ok, true, out.text);
    const d = data(out.data, 'taint_rule');
    assert.deepEqual([d.change, d.applied, d.rulesFile, d.option], ['added', 'now', '.vscode/csa-taint-rules.yaml', 'alpha.security.taint.TaintPropagation:Config']);
    assert.equal(out.summary, 'Added to .vscode/csa-taint-rules.yaml (1 rule). src/taint_flow.c uses the rules from its next run.');
    assert.match(out.text, /^Added to \.vscode\/csa-taint-rules\.yaml: propagation row_of: from \[0\] to \[-1\]\.\n/);
    // The YAML clang reads, and the file's options pointing at it.
    assert.deepEqual(parseRulesYaml(fs.readFileSync(rulesFile(), 'utf8')), [{ kind: 'propagation', name: 'row_of', srcArgs: [0], dstArgs: [-1] }]);
    const opts = loadOptions(demo);
    assert.equal(opts.files?.['src/taint_flow.c']?.analyzerConfig?.['alpha.security.taint.TaintPropagation:Config'], rulesFile());
    assert.deepEqual(opts.files?.['src/taint_flow.c']?.checkers, ['core', 'alpha.security.taint.TaintPropagation', 'alpha.security.ArrayBoundV2']);
    // Without CTU, row_of now carries the taint, and the index is reported.
    const g = await use('taint_graph', { function: 'lookup_row', ctu: false });
    const gd = data(g.data, 'taint_graph');
    assert.deepEqual(where(gd), ['source getenv("DEMO_ROW") @lookup_row:B4', 'propagation atoi(s) @lookup_row:B2', 'propagation row_of(i) @lookup_row:B1', 'sink table[row_of(i)] @lookup_row:B1']);
    assert.deepEqual(gd.rules, { file: '.vscode/csa-taint-rules.yaml', rules: 1, error: undefined });
    assert.match(g.text, /\nTaint rules: \.vscode\/csa-taint-rules\.yaml \(1 rule\)\.\n/);
    const run = await use('run_checkers', { function: 'lookup_row', ctu: false });
    assert.deepEqual(data(run.data, 'run').warnings.map((w) => [w.checker, w.loc]), [['alpha.security.ArrayBoundV2', 'src/taint_flow.c:49:10']]);
  });

  it('add_taint_rule: keeps a rule it has, replaces one of the same kind, and says which rule of a function clang goes by', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    reset();
    const prop = { kind: 'propagation', function: 'row_of', from: [0], to: [-1], file: 'src/taint_flow.c' };
    await use('add_taint_rule', prop);
    const again = await use('add_taint_rule', prop);
    assert.deepEqual([data(again.data, 'taint_rule').change, data(again.data, 'taint_rule').applied], ['unchanged', 'already']);
    assert.match(again.text, /^\.vscode\/csa-taint-rules\.yaml already has this rule: propagation row_of: from \[0\] to \[-1\]\.\n/);
    // Argument numbers as a model may write them.
    const other = await use('add_taint_rule', { ...prop, from: '0', to: ['ret'] });
    assert.equal(data(other.data, 'taint_rule').change, 'unchanged', other.text);
    const replaced = await use('add_taint_rule', { ...prop, to: [0] });
    assert.equal(data(replaced.data, 'taint_rule').change, 'replaced');
    assert.match(replaced.text, /^Replaced in \.vscode\/csa-taint-rules\.yaml: propagation row_of: from \[0\] to \[0\] \(it was: propagation row_of: from \[0\] to \[-1\]\)\./);
    await use('add_taint_rule', prop);
    // A sink for the same function: clang takes one rule a call, and the sink comes first.
    const sink = await use('add_taint_rule', { kind: 'sink', function: 'row_of', to: [0], file: 'src/taint_flow.c' });
    const sd = data(sink.data, 'taint_rule');
    assert.deepEqual([sd.change, sd.others, sd.inEffect, sd.rules.length], ['added', ['propagation'], 'sink', 2]);
    assert.match(sink.text, /row_of has a propagation rule too\. The checker takes one rule per function \(sanitizers first, then sinks, then propagations and sources\): it goes by the sink rule, this one\./);
    const run = await use('run_checkers', { function: 'lookup_row', ctu: false });
    const rd = data(run.data, 'run');
    assert.deepEqual(rd.warnings.map((w) => [w.checker, w.message]), [['alpha.security.taint.TaintPropagation', 'Untrusted data is passed to a user-defined sink']]);
    // The propagation is not taken: what row_of returns is not tainted.
    assert.ok(rd.taint.some((s) => s.kind === 'stop' && s.stmt === 'row_of(i)'), JSON.stringify(rd.taint));
    // A qualified C++ name goes into Scope.
    const scoped = await use('add_taint_rule', { kind: 'sanitizer', function: 'util::clean', to: [0], file: 'src/taint_flow.c' });
    assert.deepEqual(data(scoped.data, 'taint_rule').rule, { kind: 'filter', name: 'clean', scope: 'util', args: [0] });
  });

  it('add_taint_rule: refuses a rule clang would not take, a file that is not there, and a rules file it cannot read', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    reset();
    const bad = await use('add_taint_rule', { kind: 'sanitizer', function: 'row_of', to: [-1], file: 'src/taint_flow.c' });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /^Error: the rule is not valid: a sanitizer clears arguments as the call starts/);
    assert.equal(fs.existsSync(rulesFile()), false);
    assert.match((await use('add_taint_rule', { kind: 'taint', function: 'f', to: [0], file: 'src/taint_flow.c' })).text, /kind is one of source, propagation, sanitizer and sink/);
    assert.match((await use('add_taint_rule', { kind: 'sink', function: 'f', to: [0] })).text, /needs "file"/);
    assert.match((await use('add_taint_rule', { kind: 'sink', function: 'f', to: [0], file: 'src/nosuch.c' })).text, /there is no file src\/nosuch\.c in the workspace/);
    assert.match((await use('add_taint_rule', { kind: 'sink', function: 'f', to: ['first'], file: 'src/taint_flow.c' })).text, /argument numbers are integers/);
    // A rules file it cannot read is never written over.
    writeRulesFile(rulesFile(), [{ kind: 'sink', name: 'mine', args: [0] }]);
    fs.appendFileSync(rulesFile(), 'not a rule\n');
    const before = fs.readFileSync(rulesFile(), 'utf8');
    const refused = await use('add_taint_rule', { kind: 'sink', function: 'row_of', to: [0], file: 'src/taint_flow.c' });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /^Error: \.vscode\/csa-taint-rules\.yaml could not be read \(.+\): fix it in the Checkers tab, or by hand, first$/);
    assert.equal(fs.readFileSync(rulesFile(), 'utf8'), before);
    assert.equal(fs.readFileSync(options(), 'utf8'), pristine);
  });

  it('the loop: asked to add a rule and re-run, the model adds it and runs again', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    reset();
    const s = await stub((_r, n) =>
      [
        calls(['add_taint_rule', { kind: 'propagation', function: 'row_of', from: [0], to: [-1], file: 'src/taint_flow.c' }]),
        calls(['taint_graph', { function: 'lookup_row', ctu: false }]),
        answer('With the propagation rule for row_of [step 1], the taint reaches table[row_of(i)] and ArrayBoundV2 reports it [step 2].'),
      ][n],
    );
    try {
      const steps: string[] = [];
      const run = await runAgent({ question: 'Add a propagation rule for row_of, from its argument to its result, and re-run lookup_row.', scope: { file: path.join(demo, 'src', 'taint_flow.c'), fn: 'lookup_row' }, provider: provider(s.url), ctx, onStep: (st) => steps.push(`${st.title}: ${st.subtitle}`) });
      assert.equal(run.stopped, undefined, run.error);
      assert.deepEqual(steps, ['Taint rule: propagation row_of', 'Taint graph: lookup_row · CTU off']);
      assert.deepEqual(run.citations, [1, 2]);
      const results = s.seen[2].body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
      assert.match(results[0], /^\[step 1\] Added to \.vscode\/csa-taint-rules\.yaml: propagation row_of: from \[0\] to \[-1\]\./);
      assert.match(results[1], /\n4\. sink table\[row_of\(i\)\] at 49:10, in lookup_row B1, from 3 → row_of\(i\): alpha\.security\.ArrayBoundV2: /);
      // The model is told to change the rules only when asked.
      assert.match(String(s.seen[0].body.messages[0].content), /Change the taint rules \(add_taint_rule\) only when the user asks you to/);
    } finally {
      await s.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Whole TUs with clang: analyze_tu saves the run, reports reads it, the loop knows the TU
// ---------------------------------------------------------------------------

describe('agent whole-TU tools on the demo', () => {
  let dir: string;
  let demo: string;
  let runner: ClangRunner | undefined;
  let ctx: AgentToolContext;
  let skip: string | undefined;

  before(async () => {
    ({ dir, demo, runner, ctx, skip } = await demoWorkspace('csa-agent-tu-'));
  });

  after(() => {
    runner?.dispose();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const use = (name: string, args: Record<string, unknown>) => toolByName(name)!.run(args, ctx);

  it("analyze_tu: every function of buffer.c with its own checkers, saved for reports and the CSA Reports view", async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const out = await use('analyze_tu', { file: 'src/buffer.c' });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.title, 'Whole TU');
    assert.match(out.text, /^src\/buffer\.c: analyzed .+ with core, unix\.Malloc, debug\.ExprInspection; 2 reports; \d+ functions? analyzed on (its|their) own\.\nSaved with the other whole-TU runs \(\.vscode\/csa-inspector-reports\.json\)/);
    assert.match(out.text, /\n1\. src\/buffer\.c:19:13 \[unix\.Malloc\] Potential leak of memory pointed to by 'buf'; in fill_buffer\n {3}path: 15:15 Calling 'make_buffer'; /);
    assert.match(out.text, /\n2\. src\/buffer\.c:22:10 \[unix\.Malloc\] Use of memory after it is freed; in fill_buffer\n/);
    assert.equal(out.data?.kind, 'tu');
    const saved = loadReports(demo).files['src/buffer.c'];
    assert.equal(saved?.reports.length, 2);
    assert.deepEqual(saved?.checkers, ['core', 'unix.Malloc', 'debug.ExprInspection']);
    assert.ok(fs.existsSync(reportsPath(demo)));
    // reports reads what it saved, path notes and all.
    const listed = await use('reports', { file: 'src/buffer.c' });
    assert.match(listed.text, /\n1\. src\/buffer\.c:19:13 \[unix\.Malloc\] Potential leak of memory pointed to by 'buf'; in fill_buffer\n {3}path: 15:15 /);
  });

  it('analyze_tu: other checkers run, but the saved run stays the one of the file\'s own', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const before = fs.readFileSync(reportsPath(demo), 'utf8');
    const out = await use('analyze_tu', { file: 'src/buffer.c', checkers: ['core', 'security.insecureAPI.strcpy'] });
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /^src\/buffer\.c: analyzed .+ with core, security\.insecureAPI\.strcpy; 2 reports;/, "clang's default checkers (unix.Malloc among them) run too");
    assert.match(out.text, /\nNot saved: it ran with other checkers than the file's own \(core, unix\.Malloc, debug\.ExprInspection\)\./);
    assert.equal(fs.readFileSync(reportsPath(demo), 'utf8'), before);
    assert.match((await use('analyze_tu', { file: 'src/nothere.c' })).text, /^Error: there is no file src\/nothere\.c$/);
    assert.match((await use('analyze_tu', { file: 'src/buffer.c', checkers: ['core', 'no.SuchChecker'] })).text, /^Error: this clang has no checker or package no\.SuchChecker$/);
  });

  it('the loop: asked about the TU the user looks at, the model reads its saved run and runs the function a report starts in', async (t: TestContext) => {
    if (skip) {
      return t.skip(skip);
    }
    const s = await stub((_r, n) =>
      [
        calls(['reports', { file: 'src/buffer.c' }]),
        calls(['run_checkers', { function: 'fill_buffer', file: 'src/buffer.c' }]),
        answer('buffer.c has two unix.Malloc reports, both in fill_buffer [step 1]: buf leaks when fail_early is set, and is used after free otherwise [step 2].'),
      ][n],
    );
    try {
      const steps: string[] = [];
      const run = await runAgent({ question: 'What does the analyzer report in this file?', scope: { file: path.join(demo, 'src', 'buffer.c') }, provider: provider(s.url), ctx, onStep: (st) => steps.push(`${st.title}: ${st.subtitle}`) });
      assert.equal(run.stopped, undefined, run.error);
      assert.deepEqual(steps, ['Reports: file src/buffer.c', 'Checker run: fill_buffer · Malloc, ExprInspection · CTU off']);
      // The model is told which TU the user looks at, and what is saved of it.
      assert.equal(
        String(s.seen[0].body.messages[1].content),
        'What does the analyzer report in this file?\n\n(The user is looking at the whole TU of src/buffer.c: every function of the file. Its saved whole-TU run has 2 reports: the reports tool lists them.)',
      );
      const results = s.seen[2].body.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
      assert.match(results[0], /^\[step 1\] Saved whole-TU runs \(\.vscode\/csa-inspector-reports\.json\): 1 file, 2 reports, 0 failed;/);
      // A small function: its exploded graph is read (the calls it did not inline come from it).
      assert.match(results[1], /\nExploded graph: \d+ nodes;/);
    } finally {
      await s.close();
    }
  });
});
