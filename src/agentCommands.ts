// The agent in VS Code: its API key, and the Agent mode of the panel, where a
// question is asked and its steps, answer and evidence are shown. The steps
// are also written to the "CSA Inspector Agent" output channel.
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ClangRunner, FileOptions } from './clangRunner';
import { stepView, type AgentStepView } from './agent/evidence';
import { DEFAULT_MAX_STEPS, runAgent, type AgentRun, type AgentScope } from './agent/loop';
import { listModels, type ProviderConfig } from './agent/provider';
import { addTurn, deleteSession, listSessions, newSession, plainUrl, readSession, saveSession, type AgentSession, type AgentTurn, type SessionSummary } from './agent/sessions';
import type { AgentToolContext } from './agent/tools';
import { formatEnd, formatStep } from './agent/transcript';
import { workspaceContext } from './agent/workspace';
import type { ProjectIndex } from './projectIndex';
import type { ToolchainReport } from './toolchain';

/** What the agent needs from the rest of the extension. */
export interface AgentHost {
  context: vscode.ExtensionContext;
  rootFor(file?: string): string | undefined;
  runner(file?: string): ClangRunner;
  fileOptions(file: string): FileOptions;
  /** The checkers of a file without its own list. */
  defaultCheckers(file?: string): string[];
  /** Debug checkers every run adds. */
  extraCheckers(): string[];
  compileCommands(file?: string): string | undefined;
  indexCacheDir(compileCommands: string): string;
  extdefPath(): string;
  jobs(): number;
  ctuDir(root: string): string;
  toolchain(file?: string): Promise<ToolchainReport>;
  checkerNames(): Promise<string[]>;
  /** The index the agent brought up to date: the panel uses it too. */
  keepIndex(cacheDir: string, index: ProjectIndex): void;
  /** What the user is looking at: the function at the cursor, or the one the panel shows. */
  scope(): Promise<AgentScope | undefined>;
  /** Settles which clang runs, as every command does first. */
  ready(): Promise<void>;
  /** Opens the panel (or brings it to the front). */
  showPanel(): void;
  /** A message to the panel's page, when the panel is open. */
  postToPanel(msg: unknown): void;
  /** Opens a function in the Inspector mode of the panel. */
  inspect(file: string, fn?: string): Promise<void>;
  /** The panel sizes the page saved. */
  layout(): Record<string, unknown> | undefined;
  /** The agent changed the taint rules a file's runs read: the panel shows them again. */
  taintRulesChanged?(file: string): void;
  /** The agent saved a whole-TU run of a file: the CSA Reports view shows it. */
  tuSaved?(file: string): void;
}

/** What the Agent mode of the panel shows. */
export interface AgentViewState {
  /** A model API is set: base URL, model, and a key unless the server is on this machine. */
  configured: boolean;
  /** What is missing when it is not. */
  setup?: string;
  model?: string;
  origin?: string;
  /** What a question is about by default. */
  scope?: { file?: string; fileName?: string; fn?: string };
  sessions: (SessionSummary & { current: boolean })[];
  /** The session a question continues. `continues` is false when it was asked of another model: a question then starts a new session. */
  session?: { id: string; title: string; model: string; continues: boolean; turns: (Omit<AgentTurn, 'steps'> & { steps: AgentStepView[] })[] };
  running?: { question: string; scope?: AgentScope; steps: AgentStepView[]; status: string; firstStep: number };
  /** Why the last question could not start. */
  error?: string;
  /** The panel sizes the page saved, for a page that has had no inspection yet. */
  layout?: Record<string, unknown>;
  /** What the settings of Agent mode show. Never the key: only whether one is kept for the base URL's origin. */
  settings: AgentSettingsView;
  /** The models the API lists, for the Model menu under the question box, once they are known. */
  models?: string[];
}

export interface AgentSettingsView {
  baseUrl: string;
  model: string;
  /** A key is kept for the origin of baseUrl. */
  hasKey: boolean;
  /** A server on this machine: it may take no key. */
  local: boolean;
  maxSteps: number;
  maxTokens: number;
  timeoutSeconds: number;
}

const SECTION = 'csaInspector.agent';
let host: AgentHost | undefined;
let channel: vscode.OutputChannel | undefined;
/** The session of this window: a question continues it, until a new one is started or another is opened. */
let current: { session: AgentSession; root: string; ctx: AgentToolContext; api: string } | undefined;
/** The question being answered. */
let live: { question: string; scope?: AgentScope; steps: AgentStepView[]; status: string; firstStep: number; abort: AbortController } | undefined;
let lastError: string | undefined;
/** The models of the API in the settings (GET /models), asked for once per base URL; a failure is asked again after a while. */
let modelCache: { url: string; models?: string[]; at: number } | undefined;
let modelFetch: Promise<void> | undefined;
const MODEL_RETRY_MS = 5 * 60_000;
/** What a question is about by default: the function at the cursor or the one the Inspector opened, whichever was last. */
let scopeNow: AgentScope | undefined;

function config() {
  return vscode.workspace.getConfiguration(SECTION);
}

/** A key is kept for the origin of a base URL, and sent only there. */
export function secretName(baseUrl: string): string | undefined {
  try {
    const u = new URL(baseUrl.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? `${SECTION}.apiKey:${u.origin}` : undefined;
  } catch {
    return undefined;
  }
}

/** A server on this machine may take no key. */
function isLocal(baseUrl: string): boolean {
  try {
    return /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

function out(): vscode.OutputChannel {
  channel ??= vscode.window.createOutputChannel('CSA Inspector Agent');
  return channel;
}

async function askSetting(key: 'baseUrl' | 'model'): Promise<string | undefined> {
  const value = await vscode.window.showInputBox(
    key === 'baseUrl'
      ? {
          title: 'CSA Inspector agent: the model API',
          prompt: 'Base URL of an OpenAI-compatible chat completions API',
          placeHolder: 'https://api.openai.com/v1 · https://api.deepseek.com · https://api.moonshot.ai/v1',
          value: config().get<string>('baseUrl', '') || undefined,
          ignoreFocusOut: true,
          validateInput: (v) => (secretName(v) ? undefined : 'An http:// or https:// URL'),
        }
      : {
          title: 'CSA Inspector agent: the model',
          prompt: 'Model name, as the API names it',
          placeHolder: 'deepseek-flash · kimi-k3 · …',
          value: config().get<string>('model', '') || undefined,
          ignoreFocusOut: true,
          validateInput: (v) => (v.trim() ? undefined : 'A model name'),
        },
  );
  if (value?.trim()) {
    await config().update(key, value.trim(), vscode.ConfigurationTarget.Global);
    return value.trim();
  }
  return undefined;
}

/** Asks for what is missing of the model API: its base URL, the model, the key (always, to set or replace it). */
async function setApiKey(h: AgentHost): Promise<void> {
  const baseUrl = config().get<string>('baseUrl', '').trim() || (await askSetting('baseUrl'));
  if (!baseUrl) {
    return;
  }
  if (!secretName(baseUrl)) {
    vscode.window.showErrorMessage(`CSA Inspector: csaInspector.agent.baseUrl is not an http(s) URL: ${baseUrl}`);
    return;
  }
  if (!config().get<string>('model', '').trim()) {
    await askSetting('model');
  }
  await askKey(h, baseUrl);
}

async function askKey(h: AgentHost, baseUrl: string): Promise<void> {
  const name = secretName(baseUrl);
  if (!name) {
    return;
  }
  const origin = new URL(baseUrl).origin;
  const key = await vscode.window.showInputBox({
    title: 'CSA Inspector agent: API key',
    prompt: `API key for ${origin}. VS Code keeps it in its secret storage; the agent sends it only to ${origin}.`,
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'Paste the key'),
  });
  if (!key?.trim()) {
    return;
  }
  await h.context.secrets.store(name, key.trim());
  vscode.window.showInformationMessage(`CSA Inspector: the API key for ${origin} is saved.`);
}

async function clearApiKey(h: AgentHost): Promise<void> {
  const baseUrl = config().get<string>('baseUrl', '').trim();
  const name = secretName(baseUrl);
  if (!name) {
    vscode.window.showInformationMessage('CSA Inspector: no agent base URL is set, so there is no key to clear.');
    return;
  }
  await h.context.secrets.delete(name);
  vscode.window.showInformationMessage(`CSA Inspector: the API key for ${new URL(baseUrl).origin} is removed.`);
}

async function settingsView(h: AgentHost): Promise<AgentSettingsView> {
  const c = config();
  const baseUrl = c.get<string>('baseUrl', '').trim();
  const name = secretName(baseUrl);
  return {
    baseUrl,
    model: c.get<string>('model', '').trim(),
    hasKey: !!name && !!(await h.context.secrets.get(name)),
    local: isLocal(baseUrl),
    maxSteps: c.get<number>('maxSteps', DEFAULT_MAX_STEPS),
    maxTokens: c.get<number>('maxTokens', 0),
    timeoutSeconds: c.get<number>('timeoutSeconds', 120),
  };
}

/** A setting written where it is set now: the workspace's, when it has one, else the user's. */
async function writeSetting(key: string, value: unknown): Promise<void> {
  const c = config();
  const where = c.inspect(key)?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  if (c.get(key) !== value) {
    await c.update(key, value, where);
  }
}

const whole = (v: unknown, min: number, max: number): number | undefined => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};

/** The settings form of Agent mode: what is wrong with it, or nothing once it is saved. */
async function saveSettings(h: AgentHost, msg: Record<string, unknown>): Promise<string | undefined> {
  const baseUrl = typeof msg.baseUrl === 'string' ? msg.baseUrl.trim() : '';
  const model = typeof msg.model === 'string' ? msg.model.trim() : '';
  const apiKey = typeof msg.apiKey === 'string' ? msg.apiKey.trim() : '';
  const name = secretName(baseUrl);
  if (!name) {
    return 'The base URL must be an http:// or https:// URL, such as https://api.deepseek.com.';
  }
  if (!model) {
    return 'Choose a model, or type its name as the API names it.';
  }
  const maxSteps = whole(msg.maxSteps, 1, 40);
  const maxTokens = whole(msg.maxTokens, 0, 1_000_000);
  const timeoutSeconds = whole(msg.timeoutSeconds, 10, 3600);
  if (maxSteps === undefined) {
    return 'Max steps is a whole number from 1 to 40.';
  }
  if (maxTokens === undefined) {
    return 'Max tokens is a whole number, 0 to leave it to the API.';
  }
  if (timeoutSeconds === undefined) {
    return 'The timeout is a whole number of seconds, from 10 to 3600.';
  }
  if (!apiKey && !isLocal(baseUrl) && !(await h.context.secrets.get(name))) {
    return `Paste the API key for ${new URL(baseUrl).origin}.`;
  }
  await writeSetting('baseUrl', baseUrl);
  await writeSetting('model', model);
  await writeSetting('maxSteps', maxSteps);
  await writeSetting('maxTokens', maxTokens);
  await writeSetting('timeoutSeconds', timeoutSeconds);
  if (apiKey) {
    await h.context.secrets.store(name, apiKey);
  }
  return undefined;
}

/** The models the API at a base URL offers, with the key typed into the form or the one kept for its origin. */
async function modelsFor(h: AgentHost, msg: Record<string, unknown>): Promise<{ models?: string[]; error?: string; hasKey: boolean; local: boolean }> {
  const baseUrl = typeof msg.baseUrl === 'string' ? msg.baseUrl.trim() : '';
  const name = secretName(baseUrl);
  if (!name) {
    return { error: 'Type an http:// or https:// base URL first.', hasKey: false, local: false };
  }
  const saved = await h.context.secrets.get(name);
  const typed = typeof msg.apiKey === 'string' ? msg.apiKey.trim() : '';
  const local = isLocal(baseUrl);
  const apiKey = typed || saved;
  if (!apiKey && !local) {
    return { error: `Paste the API key for ${new URL(baseUrl).origin} to list its models.`, hasKey: false, local };
  }
  try {
    return { models: await listModels({ baseUrl, apiKey, timeoutMs: 15_000 }), hasKey: !!saved, local };
  } catch (e) {
    return { error: (e as Error).message, hasKey: !!saved, local };
  }
}

/** The Model menu's list: known, or asked for in the background (the state is sent again when it comes). */
function cachedModels(h: AgentHost, provider: ProviderConfig | undefined): string[] | undefined {
  if (!provider) {
    return undefined;
  }
  const url = plainUrl(provider.baseUrl);
  if (modelCache?.url === url && (modelCache.models || Date.now() - modelCache.at < MODEL_RETRY_MS)) {
    return modelCache.models;
  }
  if (!modelFetch) {
    modelFetch = listModels({ baseUrl: provider.baseUrl, apiKey: provider.apiKey, timeoutMs: 15_000 })
      .then(
        (models) => {
          modelCache = { url, models, at: Date.now() };
        },
        () => {
          modelCache = { url, at: Date.now() };
        },
      )
      .then(() => {
        modelFetch = undefined;
        return sendState(h);
      })
      .catch(() => undefined);
  }
  return undefined;
}

/** The model API from the settings and the secret storage, or what is missing. */
async function providerConfig(h: AgentHost): Promise<{ provider?: ProviderConfig; missing?: string }> {
  const c = config();
  const baseUrl = c.get<string>('baseUrl', '').trim();
  const model = c.get<string>('model', '').trim();
  if (!baseUrl || !model) {
    return { missing: 'Connect a model first: its base URL, its name and an API key.' };
  }
  const name = secretName(baseUrl);
  if (!name) {
    return { missing: `csaInspector.agent.baseUrl is not an http(s) URL: ${baseUrl}` };
  }
  const apiKey = await h.context.secrets.get(name);
  if (!apiKey && !isLocal(baseUrl)) {
    return { missing: `There is no API key for ${new URL(baseUrl).origin} yet.` };
  }
  return {
    provider: {
      baseUrl,
      model,
      apiKey,
      timeoutMs: Math.max(10, c.get<number>('timeoutSeconds', 120)) * 1000,
      maxTokens: c.get<number>('maxTokens', 0) || undefined,
    },
  };
}

function contextFor(h: AgentHost, root: string, file?: string): AgentToolContext {
  const cc = h.compileCommands(file);
  return workspaceContext({
    root,
    runner: h.runner(file),
    compileCommands: cc,
    indexCacheDir: cc ? h.indexCacheDir(cc) : undefined,
    extdefMapping: h.extdefPath(),
    jobs: h.jobs(),
    ctuDir: h.ctuDir(root),
    fileOptions: (f) => h.fileOptions(f),
    defaultCheckers: h.defaultCheckers(file),
    extraCheckers: h.extraCheckers(),
    toolchain: () => h.toolchain(file),
    checkerNames: () => h.checkerNames(),
    onIndex: (index) => cc && h.keepIndex(h.indexCacheDir(cc), index),
    onTaintRules: (f) => h.taintRulesChanged?.(f),
    onTuSaved: (f) => h.tuSaved?.(f),
  });
}

const apiKeyOf = (p: { baseUrl: string; model: string }) => `${plainUrl(p.baseUrl)}\0${p.model}`;

/** The scope as the page shows it: the file relative to the workspace folder. */
function viewScope(scope: AgentScope | undefined, root: string | undefined): AgentViewState['scope'] {
  return scope && { file: scope.file && root ? path.relative(root, scope.file) : scope.file, fileName: scope.file ? path.basename(scope.file) : undefined, fn: scope.fn };
}

const sameScope = (a?: AgentScope, b?: AgentScope) => a?.file === b?.file && a?.fn === b?.fn;

/** What Agent mode shows now. */
export async function agentViewState(h: AgentHost): Promise<AgentViewState> {
  const { provider, missing } = await providerConfig(h);
  scopeNow ??= await h.scope();
  const scope = scopeNow;
  const root = current?.root ?? h.rootFor(scope?.file);
  const sessions = root ? listSessions(root) : [];
  const c = config();
  let origin: string | undefined;
  try {
    origin = new URL(c.get<string>('baseUrl', '')).origin;
  } catch {
    origin = undefined;
  }
  return {
    configured: !!provider,
    setup: missing,
    model: c.get<string>('model', '') || undefined,
    origin,
    scope: viewScope(scope, h.rootFor(scope?.file) ?? root),
    sessions: sessions.map((s) => ({ ...s, current: s.id === current?.session.id })),
    session: current && {
      id: current.session.id,
      title: current.session.title,
      model: current.session.model,
      continues: !!provider && current.api === apiKeyOf(provider),
      turns: current.session.turns.map((t) => ({ ...t, steps: t.steps.map(stepView) })),
    },
    running: live && { question: live.question, scope: live.scope, steps: live.steps, status: live.status, firstStep: live.firstStep },
    error: lastError,
    layout: h.layout(),
    settings: await settingsView(h),
    models: cachedModels(h, provider),
  };
}

async function sendState(h: AgentHost): Promise<void> {
  h.postToPanel({ type: 'agent', state: await agentViewState(h) });
}

/** Opens the panel in Agent mode. */
async function openAgent(h: AgentHost): Promise<void> {
  if (vscode.window.activeTextEditor) {
    scopeNow = (await h.scope()) ?? scopeNow;
  }
  h.showPanel();
  h.postToPanel({ type: 'mode', mode: 'agent' });
  await sendState(h);
}

/** "Step 3: run_checkers lookup_row" while a tool runs. */
function describeCall(n: number, tool: string, args: Record<string, unknown>): string {
  const what = ['function', 'name', 'caller'].map((k) => args[k]).find((v) => typeof v === 'string');
  const kind = tool === 'add_taint_rule' && typeof args.kind === 'string' ? ' ' + args.kind : '';
  return `Step ${n}: ${tool}${kind}${what ? ' ' + String(what) : ''}${typeof args.callee === 'string' ? ' → ' + args.callee : ''}`;
}

/** A question from the panel: the agent answers it in the current session, or a new one. */
async function ask(h: AgentHost, question: string, scopeArg: unknown): Promise<void> {
  if (live || !question.trim()) {
    return;
  }
  lastError = undefined;
  const { provider, missing } = await providerConfig(h);
  if (!provider) {
    lastError = missing;
    await sendState(h);
    return;
  }
  try {
    await h.ready();
  } catch (e) {
    lastError = (e as Error).message;
    await sendState(h);
    return;
  }
  const sc = (scopeArg ?? {}) as { file?: unknown; fn?: unknown };
  const fallbackRoot = current?.root ?? h.rootFor(undefined);
  const file = typeof sc.file === 'string' && sc.file ? (path.isAbsolute(sc.file) || !fallbackRoot ? sc.file : path.resolve(fallbackRoot, sc.file)) : undefined;
  const fn = typeof sc.fn === 'string' && sc.fn ? sc.fn : undefined;
  const scope: AgentScope | undefined = file || fn ? { file, fn } : undefined;
  const root = h.rootFor(file) ?? fallbackRoot;
  if (!root) {
    lastError = 'Open the folder of a C/C++ project first.';
    await sendState(h);
    return;
  }
  // Another workspace folder or another model: a new session.
  const api = apiKeyOf(provider);
  if (!current || current.root !== root || current.api !== api) {
    current = { session: newSession(question, provider.model, provider.baseUrl), root, ctx: contextFor(h, root, file), api };
  }
  const session = current;
  const firstStep = session.session.turns.reduce((n, t) => n + t.steps.length, 0) + 1;
  const state = { question: question.trim(), scope, steps: [] as AgentStepView[], status: `Asking ${provider.model}…`, firstStep, abort: new AbortController() };
  live = state;
  await sendState(h);
  const progress = (text: string) => {
    state.status = text;
    h.postToPanel({ type: 'agentProgress', text });
  };
  const ch = out();
  ch.appendLine(`\n━━ ${state.question}`);
  if (scope) {
    ch.appendLine(`   (looking at ${scope.fn ?? ''}${scope.fn && scope.file ? ' in ' : ''}${scope.file ? path.relative(root, scope.file) : ''})`);
  }
  let run: AgentRun | undefined;
  try {
    run = await runAgent({
      question: state.question,
      scope,
      provider,
      ctx: session.ctx,
      maxSteps: config().get<number>('maxSteps', DEFAULT_MAX_STEPS),
      history: session.session.messages.length ? session.session.messages : undefined,
      firstStep,
      signal: state.abort.signal,
      onWaiting: (round) => progress(round === 1 ? `Asking ${provider.model}…` : `${provider.model} is reading the steps…`),
      onStepStart: (n, tool, args) => progress(describeCall(n, tool, args) + '…'),
      onStep: (s) => {
        const v = stepView(s);
        state.steps.push(v);
        ch.appendLine(formatStep(s));
        h.postToPanel({ type: 'agentStep', step: v });
      },
    });
  } catch (e) {
    lastError = (e as Error).message;
  } finally {
    live = undefined;
  }
  if (run) {
    ch.appendLine('');
    ch.appendLine(formatEnd(run));
    session.session = addTurn(session.session, state.question, scope, run);
    try {
      saveSession(root, session.session, provider.apiKey ? [provider.apiKey] : []);
    } catch (e) {
      lastError = `The session could not be saved: ${(e as Error).message}`;
    }
  }
  await sendState(h);
}

/** A saved session becomes the current one: the next question continues it. */
async function openSession(h: AgentHost, id: string): Promise<void> {
  if (live) {
    return;
  }
  const root = current?.root ?? h.rootFor((await h.scope())?.file);
  const s = root ? readSession(root, id) : undefined;
  if (!root || !s) {
    lastError = `There is no session ${id} any more.`;
  } else {
    lastError = undefined;
    current = { session: s, root, ctx: current?.root === root ? current.ctx : contextFor(h, root), api: apiKeyOf(s) };
  }
  await sendState(h);
}

/** Opens a file of the workspace at a line ("src/table.c", 11, 3). */
async function reveal(root: string | undefined, file: string, line?: number, column?: number): Promise<void> {
  const abs = path.isAbsolute(file) || !root ? file : path.resolve(root, file);
  if (!fs.existsSync(abs)) {
    vscode.window.showWarningMessage(`CSA Inspector: ${file} is not in this workspace.`);
    return;
  }
  const doc = await vscode.workspace.openTextDocument(abs);
  const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), Math.max(0, (column ?? 1) - 1));
  await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), viewColumn: vscode.ViewColumn.One, preserveFocus: false });
}

/** The page's messages of Agent mode (their type starts with "agent"). */
export async function onAgentMessage(msg: { type: string; [k: string]: unknown }): Promise<void> {
  const h = host;
  if (!h) {
    return;
  }
  const root = () => current?.root ?? h.rootFor(undefined);
  switch (msg.type) {
    case 'agentState':
      await sendState(h);
      break;
    case 'agentAsk':
      await ask(h, String(msg.question ?? ''), msg.scope);
      break;
    case 'agentStop':
      live?.abort.abort();
      break;
    case 'agentNew':
      if (!live) {
        current = undefined;
        lastError = undefined;
      }
      await sendState(h);
      break;
    case 'agentOpen':
      await openSession(h, String(msg.id ?? ''));
      break;
    case 'agentSaveSettings': {
      const error = await saveSettings(h, msg);
      if (!error) {
        modelCache = undefined;
      }
      h.postToPanel(error ? { type: 'agentSettingsError', error } : { type: 'agentSettingsSaved' });
      if (!error) {
        lastError = undefined;
      }
      await sendState(h);
      break;
    }
    case 'agentModels': {
      const r = await modelsFor(h, msg);
      h.postToPanel({ type: 'agentModels', request: msg.request, ...r });
      if (r.models && typeof msg.baseUrl === 'string' && plainUrl(msg.baseUrl.trim()) === plainUrl(config().get<string>('baseUrl', '').trim()) && !msg.apiKey) {
        modelCache = { url: plainUrl(msg.baseUrl.trim()), models: r.models, at: Date.now() };
      }
      break;
    }
    case 'agentSetModel': {
      const model = typeof msg.model === 'string' ? msg.model.trim() : '';
      if (model) {
        await writeSetting('model', model);
      }
      await sendState(h);
      break;
    }
    case 'agentRemoveKey': {
      const name = secretName(config().get<string>('baseUrl', '').trim());
      if (name) {
        await h.context.secrets.delete(name);
      }
      modelCache = undefined;
      await sendState(h);
      break;
    }
    case 'agentDelete': {
      const id = String(msg.id ?? '');
      const r = root();
      if (live && current?.session.id === id) {
        lastError = 'The agent is answering in this session: stop it first.';
      } else if (r && deleteSession(r, id)) {
        lastError = undefined;
        if (current?.session.id === id) {
          current = undefined;
        }
      }
      await sendState(h);
      break;
    }
    case 'agentReveal':
      await reveal(root(), String(msg.file ?? ''), Number(msg.line) || 1, Number(msg.column) || 1);
      break;
    case 'agentInspect': {
      const file = String(msg.file ?? '');
      const r = root();
      await h.inspect(path.isAbsolute(file) || !r ? file : path.resolve(r, file), typeof msg.fn === 'string' ? msg.fn : undefined);
      break;
    }
  }
}

/** The default scope moved: the page's header and Scope menu follow. */
function setScope(h: AgentHost, scope: AgentScope | undefined): void {
  if (!scope || sameScope(scope, scopeNow)) {
    return;
  }
  scopeNow = scope;
  h.postToPanel({ type: 'agentScope', scope: viewScope(scope, h.rootFor(scope.file) ?? current?.root) });
}

/**
 * The Inspector opened a function, or a whole TU (no `fn`), or the project was analyzed (no
 * `file`): it is what the next question is about, until the cursor moves to a function.
 */
export function noteAgentScope(file?: string, fn?: string): void {
  if (host) {
    setScope(host, file ? { file, fn } : {});
  }
}

export function registerAgent(h: AgentHost): vscode.Disposable[] {
  host = h;
  // The function at the cursor, once the cursor rests. A click in the panel leaves no text editor
  // active: that keeps the scope as it was.
  let timer: NodeJS.Timeout | undefined;
  const follow = (ed: vscode.TextEditor | undefined) => {
    if (!ed || ed.document.uri.scheme !== 'file') {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const scope = await h.scope();
      if (scope?.file === ed.document.uri.fsPath) {
        setScope(h, scope);
      }
    }, 400);
  };
  return [
    vscode.window.onDidChangeTextEditorSelection((e) => follow(e.textEditor)),
    vscode.window.onDidChangeActiveTextEditor(follow),
    { dispose: () => clearTimeout(timer) },
    vscode.commands.registerCommand('csaInspector.agentAsk', () => openAgent(h)),
    vscode.commands.registerCommand('csaInspector.agentNewSession', async () => {
      if (!live) {
        current = undefined;
      }
      await openAgent(h);
    }),
    vscode.commands.registerCommand('csaInspector.agentSetApiKey', async () => {
      await setApiKey(h);
      lastError = undefined;
      await sendState(h);
    }),
    vscode.commands.registerCommand('csaInspector.agentClearApiKey', async () => {
      await clearApiKey(h);
      await sendState(h);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(SECTION)) {
        void sendState(h);
      }
    }),
    { dispose: () => live?.abort.abort() },
    { dispose: () => channel?.dispose() },
  ];
}
