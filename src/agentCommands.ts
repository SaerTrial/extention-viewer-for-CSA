// The agent's commands in VS Code: its API key, and a question asked from the
// command palette, with the steps and the answer in an output channel. The
// Agent tab of the panel comes later; it will show the same session.
import * as path from 'path';
import * as vscode from 'vscode';
import type { ClangRunner, FileOptions } from './clangRunner';
import { DEFAULT_MAX_STEPS, runAgent, type AgentScope } from './agent/loop';
import type { ProviderConfig } from './agent/provider';
import { addTurn, newSession, saveSession, type AgentSession } from './agent/sessions';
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
  /** What the user is looking at: the function in the panel, or the one at the cursor. */
  scope(): Promise<AgentScope | undefined>;
  /** Settles which clang runs, as every command does first. */
  ready(): Promise<void>;
}

const SECTION = 'csaInspector.agent';
let channel: vscode.OutputChannel | undefined;
/** The session of this window: a question continues it, until New Agent Session. */
let current: { session: AgentSession; root: string; ctx: AgentToolContext; api: string } | undefined;
let running: AbortController | undefined;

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
          ignoreFocusOut: true,
          validateInput: (v) => (secretName(v) ? undefined : 'An http:// or https:// URL'),
        }
      : { title: 'CSA Inspector agent: the model', prompt: 'Model name, as the API names it', placeHolder: 'deepseek-flash · kimi-k3 · …', ignoreFocusOut: true, validateInput: (v) => (v.trim() ? undefined : 'A model name') },
  );
  if (value?.trim()) {
    await config().update(key, value.trim(), vscode.ConfigurationTarget.Global);
    return value.trim();
  }
  return undefined;
}

async function setApiKey(host: AgentHost): Promise<void> {
  const baseUrl = config().get<string>('baseUrl', '').trim() || (await askSetting('baseUrl'));
  if (!baseUrl) {
    return;
  }
  const name = secretName(baseUrl);
  if (!name) {
    vscode.window.showErrorMessage(`CSA Inspector: csaInspector.agent.baseUrl is not an http(s) URL: ${baseUrl}`);
    return;
  }
  if (!config().get<string>('model', '').trim()) {
    await askSetting('model');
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
  await host.context.secrets.store(name, key.trim());
  vscode.window.showInformationMessage(`CSA Inspector: the API key for ${origin} is saved.`);
}

async function clearApiKey(host: AgentHost): Promise<void> {
  const baseUrl = config().get<string>('baseUrl', '').trim();
  const name = secretName(baseUrl);
  if (!name) {
    vscode.window.showInformationMessage('CSA Inspector: no agent base URL is set, so there is no key to clear.');
    return;
  }
  await host.context.secrets.delete(name);
  vscode.window.showInformationMessage(`CSA Inspector: the API key for ${new URL(baseUrl).origin} is removed.`);
}

/** The model API from the settings and the secret storage; undefined after telling the user what is missing. */
async function providerConfig(host: AgentHost): Promise<ProviderConfig | undefined> {
  const c = config();
  const baseUrl = c.get<string>('baseUrl', '').trim();
  const model = c.get<string>('model', '').trim();
  if (!baseUrl || !model) {
    const pick = await vscode.window.showWarningMessage(
      'CSA Inspector: the agent needs a model API. Set its base URL, model and key first.',
      'Set Up…',
    );
    if (pick) {
      await setApiKey(host);
    }
    return undefined;
  }
  const name = secretName(baseUrl);
  if (!name) {
    vscode.window.showErrorMessage(`CSA Inspector: csaInspector.agent.baseUrl is not an http(s) URL: ${baseUrl}`);
    return undefined;
  }
  const apiKey = await host.context.secrets.get(name);
  if (!apiKey && !isLocal(baseUrl)) {
    const pick = await vscode.window.showWarningMessage(`CSA Inspector: there is no API key for ${new URL(baseUrl).origin}.`, 'Set API Key…');
    if (pick) {
      await setApiKey(host);
    }
    return undefined;
  }
  return {
    baseUrl,
    model,
    apiKey,
    timeoutMs: Math.max(10, c.get<number>('timeoutSeconds', 120)) * 1000,
    maxTokens: c.get<number>('maxTokens', 0) || undefined,
  };
}

function contextFor(host: AgentHost, root: string, file?: string): AgentToolContext {
  const cc = host.compileCommands(file);
  return workspaceContext({
    root,
    runner: host.runner(file),
    compileCommands: cc,
    indexCacheDir: cc ? host.indexCacheDir(cc) : undefined,
    extdefMapping: host.extdefPath(),
    jobs: host.jobs(),
    ctuDir: host.ctuDir(root),
    fileOptions: (f) => host.fileOptions(f),
    defaultCheckers: host.defaultCheckers(file),
    extraCheckers: host.extraCheckers(),
    toolchain: () => host.toolchain(file),
    checkerNames: () => host.checkerNames(),
    onIndex: (index) => cc && host.keepIndex(host.indexCacheDir(cc), index),
  });
}

async function ask(host: AgentHost): Promise<void> {
  if (running) {
    vscode.window.showInformationMessage('CSA Inspector: the agent is still on the last question.');
    return;
  }
  const provider = await providerConfig(host);
  if (!provider) {
    return;
  }
  await host.ready();
  const scope = await host.scope();
  const root = host.rootFor(scope?.file);
  if (!root) {
    vscode.window.showWarningMessage('CSA Inspector: open the folder of a C/C++ project first.');
    return;
  }
  const about = scope?.fn ? ` about ${scope.fn}` : scope?.file ? ` about ${path.basename(scope.file)}` : '';
  const question = await vscode.window.showInputBox({
    title: `Ask the agent${about}`,
    prompt: current && current.root === root ? `A follow-up in "${current.session.title}" (New Agent Session starts over)` : 'The agent answers from the call graph index and analyzer runs, and cites each step.',
    placeHolder: 'Why does this function get no warning? Where does row_of come from?',
    ignoreFocusOut: true,
  });
  if (!question?.trim()) {
    return;
  }
  // Another workspace folder or another model: a new session.
  const api = `${provider.baseUrl}\0${provider.model}`;
  if (!current || current.root !== root || current.api !== api) {
    current = { session: newSession(question, provider.model, provider.baseUrl), root, ctx: contextFor(host, root, scope?.file), api };
  }
  const session = current;
  const ch = out();
  ch.show(true);
  ch.appendLine(`\n━━ ${question.trim()}`);
  if (scope?.fn || scope?.file) {
    ch.appendLine(`   (looking at ${scope.fn ?? ''}${scope.fn && scope.file ? ' in ' : ''}${scope.file ? path.relative(root, scope.file) : ''})`);
  }
  const abort = new AbortController();
  running = abort;
  const firstStep = session.session.turns.reduce((n, t) => n + t.steps.length, 0) + 1;
  try {
    const run = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'CSA Inspector agent', cancellable: true },
      (progress, token) => {
        token.onCancellationRequested(() => abort.abort());
        return runAgent({
          question: question.trim(),
          scope,
          provider,
          ctx: session.ctx,
          maxSteps: config().get<number>('maxSteps', DEFAULT_MAX_STEPS),
          history: session.session.messages.length ? session.session.messages : undefined,
          firstStep,
          signal: abort.signal,
          onWaiting: (round) => progress.report({ message: round === 1 ? `asking ${provider.model}` : `${provider.model} is reading the steps` }),
          onStepStart: (n, tool) => progress.report({ message: `step ${n}: ${tool}` }),
          onStep: (s) => ch.appendLine(formatStep(s)),
        });
      },
    );
    ch.appendLine('');
    ch.appendLine(formatEnd(run));
    session.session = addTurn(session.session, question.trim(), scope, run);
    try {
      const file = saveSession(root, session.session, provider.apiKey ? [provider.apiKey] : []);
      ch.appendLine(`(session: ${path.relative(root, file)})`);
    } catch (e) {
      ch.appendLine(`(the session could not be saved: ${(e as Error).message})`);
    }
    if (run.stopped === 'error') {
      const pick = await vscode.window.showErrorMessage(`CSA Inspector agent: ${run.error}`, ...(/\b40[13]\b/.test(run.error ?? '') ? ['Set API Key…'] : []));
      if (pick) {
        await setApiKey(host);
      }
    }
  } finally {
    running = undefined;
  }
}

export function registerAgent(host: AgentHost): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand('csaInspector.agentAsk', () => ask(host)),
    vscode.commands.registerCommand('csaInspector.agentNewSession', async () => {
      current = undefined;
      await ask(host);
    }),
    vscode.commands.registerCommand('csaInspector.agentSetApiKey', () => setApiKey(host)),
    vscode.commands.registerCommand('csaInspector.agentClearApiKey', () => clearApiKey(host)),
    { dispose: () => running?.abort() },
    { dispose: () => channel?.dispose() },
  ];
}
