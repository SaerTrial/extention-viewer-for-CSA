// A client for OpenAI-compatible chat completions with tool calls: OpenAI,
// DeepSeek, Kimi (Moonshot), a local server, and the like. No vscode import, so
// the agent runs in tests and on the command line too.
import * as http from 'http';
import * as https from 'https';

export interface ProviderConfig {
  /** The API's base URL, e.g. https://api.openai.com/v1; /chat/completions is added to it. */
  baseUrl: string;
  model: string;
  /** Sent as "Authorization: Bearer …"; none for a local server that takes no key. */
  apiKey?: string;
  /** Per request; default 120 s. A thinking model can take a while before its first tool call. */
  timeoutMs?: number;
  /** Sent as max_tokens when set: some thinking models need room for their reasoning. */
  maxTokens?: number;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/**
 * A message of the conversation. An assistant message goes back to the API as
 * the API sent it, with fields this type does not name (reasoning_content):
 * DeepSeek and Kimi refuse a tool-call turn without them.
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_content?: string;
  [extra: string]: unknown;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ChatResult {
  message: ChatMessage;
  finishReason?: string;
  usage?: Usage;
}

export type ProviderErrorKind = 'http' | 'network' | 'timeout' | 'format' | 'aborted' | 'config';

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderErrorKind,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** The chat completions URL of a base URL; a base URL that already ends in /chat/completions is kept. */
export function chatUrl(baseUrl: string): string {
  const b = baseUrl.trim().replace(/\/+$/, '');
  return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions';
}

/** The models URL of a base URL: {base}/models, also from a base URL that ends in /chat/completions. */
export function modelsUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '') + '/models';
}

/** The provider's own words from an error body: OpenAI and most others send {error: {message}}. */
function errorText(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    const e = typeof j.error === 'string' ? j.error : j.error?.message;
    if (e || j.message) {
      return String(e || j.message);
    }
  } catch {
    // not JSON
  }
  return body.replace(/\s+/g, ' ').trim().slice(0, 300);
}

function httpError(status: number, body: string, cfg: ProviderConfig): ProviderError {
  const said = errorText(body);
  const hint =
    status === 401 || status === 403
      ? ' Check the API key (CSA Inspector: Set Agent API Key).'
      : status === 404
        ? ` Check the base URL (${cfg.baseUrl}) and the model name (${cfg.model}).`
        : status === 429
          ? ' The provider limits requests or spending: try again later.'
          : '';
  return new ProviderError(`The model API answered ${status}${said ? ': ' + said : ''}.${hint}`, 'http', status, body.slice(0, 4000));
}

/** POST a JSON body (or GET without one) and read the answer, with node's http(s): it follows VS Code's proxy settings. */
function requestJson(
  method: 'GET' | 'POST',
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      reject(new ProviderError(`Not a URL: ${url}`, 'config'));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new ProviderError(`The base URL must start with http:// or https://: ${url}`, 'config'));
      return;
    }
    if (signal?.aborted) {
      reject(new ProviderError('Stopped.', 'aborted'));
      return;
    }
    const data = method === 'POST' ? Buffer.from(JSON.stringify(body)) : undefined;
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method,
        headers: { Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': String(data.length) } : {}), ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (e) => fail(e, 'The connection to %s broke'));
        // Closed before the whole answer came (a settled promise ignores this after 'end').
        res.on('close', () => !res.complete && fail(new Error('the answer was cut off'), 'The connection to %s broke'));
      },
    );
    let timedOut = false;
    /** Why the request ended without an answer: stopped, the timeout, or the network. */
    const fail = (e: Error, what: string) => {
      if (signal?.aborted) {
        reject(new ProviderError('Stopped.', 'aborted'));
      } else if (timedOut) {
        reject(new ProviderError(`No answer from ${u.host} within ${timeoutMs < 1000 ? `${timeoutMs} ms` : `${Math.round(timeoutMs / 1000)} s`}.`, 'timeout'));
      } else {
        reject(new ProviderError(`${what.replace('%s', u.host)}: ${e.message}`, 'network'));
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy();
    }, timeoutMs);
    const onAbort = () => req.destroy();
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => fail(e, 'Could not reach %s'));
    req.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    });
    req.end(data);
  });
}

/** One chat completion: the conversation so far and the tools; the model's next message. */
export async function chat(
  cfg: ProviderConfig,
  req: { messages: ChatMessage[]; tools?: ToolSpec[]; toolChoice?: 'auto' | 'none'; signal?: AbortSignal },
): Promise<ChatResult> {
  if (!cfg.baseUrl.trim()) {
    throw new ProviderError('No base URL for the model API: set csaInspector.agent.baseUrl.', 'config');
  }
  if (!cfg.model.trim()) {
    throw new ProviderError('No model name: set csaInspector.agent.model.', 'config');
  }
  // No temperature: thinking models fix their own and some refuse the parameter.
  const body: Record<string, unknown> = { model: cfg.model.trim(), messages: req.messages };
  if (req.tools?.length) {
    body.tools = req.tools;
    body.tool_choice = req.toolChoice ?? 'auto';
  }
  if (cfg.maxTokens && cfg.maxTokens > 0) {
    body.max_tokens = cfg.maxTokens;
  }
  const headers: Record<string, string> = {};
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }
  const res = await requestJson('POST', chatUrl(cfg.baseUrl), body, headers, cfg.timeoutMs ?? 120_000, req.signal);
  if (res.status < 200 || res.status >= 300) {
    throw httpError(res.status, res.text, cfg);
  }
  let json: { choices?: { message?: ChatMessage; finish_reason?: string }[]; usage?: Usage; error?: unknown };
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new ProviderError(`The model API sent something that is not JSON: ${res.text.slice(0, 200)}`, 'format', res.status, res.text.slice(0, 4000));
  }
  const choice = json.choices?.[0];
  if (!choice?.message) {
    throw new ProviderError(
      json.error ? `The model API sent an error: ${errorText(res.text)}` : 'The model API sent no message (no choices[0].message).',
      'format',
      res.status,
      res.text.slice(0, 4000),
    );
  }
  const message: ChatMessage = { ...choice.message, role: 'assistant', content: choice.message.content ?? null };
  if (!message.tool_calls?.length) {
    delete message.tool_calls;
  }
  return { message, finishReason: choice.finish_reason, usage: json.usage };
}

/**
 * The models the API offers, from GET {base}/models (OpenAI's list: {data: [{id}]}),
 * sorted. OpenAI, DeepSeek, Kimi and the usual local servers have it.
 */
export async function listModels(cfg: { baseUrl: string; apiKey?: string; timeoutMs?: number }, signal?: AbortSignal): Promise<string[]> {
  if (!cfg.baseUrl.trim()) {
    throw new ProviderError('No base URL for the model API.', 'config');
  }
  const url = modelsUrl(cfg.baseUrl);
  const res = await requestJson('GET', url, undefined, cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}, cfg.timeoutMs ?? 15_000, signal);
  if (res.status < 200 || res.status >= 300) {
    const said = errorText(res.text);
    const hint = res.status === 401 || res.status === 403 ? ' Check the API key.' : res.status === 404 ? ' This API lists no models there: type the model name.' : '';
    throw new ProviderError(`${url} answered ${res.status}${said ? ': ' + said : ''}.${hint}`, 'http', res.status, res.text.slice(0, 4000));
  }
  let json: { data?: unknown; models?: unknown };
  try {
    json = JSON.parse(res.text);
  } catch {
    throw new ProviderError(`${url} sent something that is not JSON: ${res.text.slice(0, 200)}`, 'format', res.status, res.text.slice(0, 4000));
  }
  const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : undefined;
  if (!list) {
    throw new ProviderError(`${url} sent no list of models (no data[]).`, 'format', res.status, res.text.slice(0, 4000));
  }
  const ids = list
    .map((m) => (typeof m === 'string' ? m : m && typeof m === 'object' ? (m as { id?: unknown; name?: unknown }).id ?? (m as { name?: unknown }).name : undefined))
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    .map((id) => id.trim());
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b)).slice(0, 1000);
}
