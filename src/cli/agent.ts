// csa-agent: ask the agent a question from the command line, with the same
// tools and session files as the extension. Run it through tools/agent/csa-agent.sh.
import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_MAX_STEPS, runAgent, type AgentScope } from '../agent/loop';
import type { ProviderConfig } from '../agent/provider';
import { addTurn, newSession, readSession, saveSession } from '../agent/sessions';
import { formatEnd, formatStep } from '../agent/transcript';
import { workspaceContext } from '../agent/workspace';
import { ClangRunner, findCompileCommands } from '../clangRunner';
import { defaultPathDebugCheckers } from '../debugCheckers';
import { findClang } from '../findClang';
import { effectiveOptions, loadOptions } from '../options';
import { parseCheckerHelp } from '../parsers';

const USAGE = `usage: csa-agent.sh [options] QUESTION

Asks the CSA Inspector agent a question about the C/C++ project in the current
folder. It answers from the project call graph index and Clang Static Analyzer
runs, and cites the steps it took.

  --root DIR        the workspace folder (default: the current folder)
  --file FILE       the file the question is about
  --function NAME   the function the question is about
  --session ID      a follow-up in a saved session (.vscode/csa-agent/sessions/ID.json)
  --max-steps N     tool calls before the model must answer (default ${DEFAULT_MAX_STEPS})
  --clang PATH      the clang to run (default: $CSA_CLANG, else the one the extension would find)
  --no-save         don't save the session
  --json            print the whole run as JSON

The model API comes from the environment:
  CSA_AGENT_BASE_URL   an OpenAI-compatible API, e.g. https://api.deepseek.com
  CSA_AGENT_MODEL      the model name
  CSA_AGENT_API_KEY    the key (never on the command line: other users of the
                       machine can read a command line)
  CSA_AGENT_MAX_TOKENS max_tokens of each request (default: not sent)
  CSA_AGENT_TIMEOUT    seconds per request (default 120)
Behind a proxy (HTTPS_PROXY), Node 22.21 or later needs NODE_USE_ENV_PROXY=1.
`;

function fail(msg: string): never {
  process.stderr.write(`csa-agent: ${msg}\n\n${USAGE}`);
  process.exit(2);
}

function stop(msg: string): never {
  process.stderr.write(`csa-agent: ${msg}\n`);
  process.exit(2);
}

/** What a slow step is doing: on a terminal one line that changes; else its start only. No text: clear that line. */
let shown = false;
function progress(text?: string): void {
  if (process.stderr.isTTY) {
    if (shown || text) {
      process.stderr.write('\r\x1b[K' + (text ? `  … ${text}` : ''));
    }
    shown = !!text;
  } else if (text && !/: \d+ of \d+ files$/.test(text)) {
    process.stderr.write(`  … ${text}\n`);
  }
}

async function main(argv: string[]): Promise<number> {
  let root = process.cwd();
  let file: string | undefined;
  let fn: string | undefined;
  let sessionId: string | undefined;
  let maxSteps = DEFAULT_MAX_STEPS;
  let named: string | undefined;
  let save = true;
  let json = false;
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => (i + 1 < argv.length ? argv[++i] : fail(`${a} needs a value`));
    if (a === '-h' || a === '--help') {
      process.stdout.write(USAGE);
      return 0;
    } else if (a === '--root') {
      root = path.resolve(value());
    } else if (a === '--file') {
      file = value();
    } else if (a === '--function') {
      fn = value();
    } else if (a === '--session') {
      sessionId = value();
    } else if (a === '--max-steps') {
      maxSteps = Number(value());
      if (!(maxSteps >= 1)) {
        fail('--max-steps takes a number');
      }
    } else if (a === '--clang') {
      named = value();
    } else if (a === '--no-save') {
      save = false;
    } else if (a === '--json') {
      json = true;
    } else if (a.startsWith('-') && a !== '-') {
      fail(`unknown option ${a}`);
    } else {
      words.push(a);
    }
  }
  const question = words.join(' ').trim();
  if (!question) {
    fail('ask a question');
  }
  const env = process.env;
  const provider: ProviderConfig = {
    baseUrl: env.CSA_AGENT_BASE_URL?.trim() || fail('set CSA_AGENT_BASE_URL'),
    model: env.CSA_AGENT_MODEL?.trim() || fail('set CSA_AGENT_MODEL'),
    apiKey: env.CSA_AGENT_API_KEY?.trim() || undefined,
    timeoutMs: (Number(env.CSA_AGENT_TIMEOUT) || 120) * 1000,
    maxTokens: Number(env.CSA_AGENT_MAX_TOKENS) || undefined,
  };

  const choice = await findClang(named ? { named: { clang: named, from: '--clang' } } : {});
  if (!choice) {
    stop('no clang found: name one with --clang or $CSA_CLANG');
  }
  let opts: ReturnType<typeof loadOptions> = {};
  try {
    opts = loadOptions(root);
  } catch (e) {
    stop((e as Error).message);
  }
  const pathCheckers = ['core', 'debug.ExprInspection'];
  const runnerCfg = { clangPath: choice.clang, extraArgs: [], pathCheckers, compileCommands: opts.compileCommands, workspaceRoots: [root], timeoutMs: 120_000, tuTimeoutMs: 600_000 };
  const cc = findCompileCommands(runnerCfg);
  const runner = new ClangRunner(runnerCfg);
  let names: Promise<string[]> | undefined;
  // Read again for each run: the agent may point a file's taint checker at new rules.
  const currentOptions = () => {
    try {
      return loadOptions(root);
    } catch {
      return opts;
    }
  };
  const ctx = workspaceContext({
    root,
    runner,
    compileCommands: cc,
    indexCacheDir: cc ? path.join(os.tmpdir(), 'csa-inspector', 'project-index', createHash('sha1').update(path.resolve(cc)).digest('hex').slice(0, 12)) : undefined,
    extdefMapping: choice.extdef,
    jobs: os.cpus().length,
    ctuDir: path.resolve(root, '.csa-ctu'),
    fileOptions: (f) => effectiveOptions(currentOptions(), root, f),
    defaultCheckers: pathCheckers,
    extraCheckers: defaultPathDebugCheckers(true),
    toolchain: async () => choice.report,
    checkerNames: () =>
      (names ??= runner.checkerHelp().then((h) => [...new Set([h.stable, h.alpha, h.developer].flatMap((t) => parseCheckerHelp(t).map((c) => c.name)))])),
    onProgress: json ? undefined : progress,
  });

  let session = sessionId ? readSession(root, sessionId) : newSession(question, provider.model, provider.baseUrl);
  if (!session) {
    stop(`no session ${sessionId} in ${path.join(root, '.vscode', 'csa-agent', 'sessions')}`);
  }
  const scope: AgentScope | undefined = file || fn ? { file: file ? path.resolve(root, file) : undefined, fn } : undefined;
  const abort = new AbortController();
  process.on('SIGINT', () => abort.abort());
  try {
    const run = await runAgent({
      question,
      scope,
      provider,
      ctx,
      maxSteps,
      history: session.messages.length ? session.messages : undefined,
      firstStep: session.turns.reduce((n, t) => n + t.steps.length, 0) + 1,
      signal: abort.signal,
      onStep: json
        ? undefined
        : (s) => {
            progress();
            process.stderr.write(formatStep(s) + '\n');
          },
    });
    progress();
    session = addTurn(session, question, scope, run);
    const saved = save ? saveSession(root, session, provider.apiKey ? [provider.apiKey] : []) : undefined;
    if (json) {
      process.stdout.write(JSON.stringify({ ...run, messages: undefined, session: saved }, null, 2) + '\n');
    } else {
      process.stdout.write(formatEnd(run) + '\n');
      if (saved) {
        process.stderr.write(`(session ${session.id}: --session ${session.id} asks a follow-up)\n`);
      }
    }
    return run.stopped === 'error' ? 1 : run.stopped === 'aborted' ? 130 : 0;
  } finally {
    runner.dispose();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`csa-agent: ${(e as Error).stack ?? e}\n`);
    process.exit(2);
  },
);
