// The agent loop: the model asks for tools, the extension runs them, and the
// model answers from what they gave. Each tool call is a step the user can see,
// and the answer cites the steps it rests on.
import * as path from 'path';
import { fileKey } from '../options';
import { sourceChanged, summarizeStore, type ReportStore } from '../tuReports';
import { chat, ProviderError, type ChatMessage, type ProviderConfig, type Usage } from './provider';
import { AGENT_TOOLS, relPath, type AgentStep, type AgentTool, type AgentToolContext, type ToolOutcome } from './tools';

export const SYSTEM_PROMPT = `You answer questions about C, C++ and Objective-C code with the Clang Static Analyzer, through the tools of CSA Inspector, a VS Code extension.

Rules:
- Every fact about the code or the analysis comes from a tool result of this conversation. When the tools cannot tell, say so, and say which run would.
- Each tool result starts with [step N]. Cite the steps your answer rests on, like [step 2] or [step 1, 3].
- Start with the cheap tools: call_graph, find_definition and project_index read an index; reports reads the saved whole-TU runs. run_checkers, analyze_tu, cross_procedure_cfg and taint_graph run clang and take seconds.
- What the analyzer reports in a file or in the project: start with reports, the runs of every function of a file that the user saved (one file, or every file of the project). analyze_tu runs a file again when it has no saved run, it changed since, or other checkers are wanted.
- A report's analysis may start in another function than the one the bug is in (a callee inlined into it): run run_checkers or taint_graph on the function it started in to see its path.
- When the analyzer did not inline a call, do not guess what the callee does: say it was not inlined, and why.
- Change the taint rules (add_taint_rule) only when the user asks you to. After a change, run the checkers again (run_checkers or taint_graph) and say what the rule changed.
- Answer briefly: a few sentences or a short list. Name functions, files and lines as the tools do. Paths are relative to the workspace.`;

/** What the user is looking at when they ask. */
export interface AgentScope {
  file?: string;
  fn?: string;
}

export interface AgentRunOptions {
  question: string;
  scope?: AgentScope;
  provider: ProviderConfig;
  ctx: AgentToolContext;
  tools?: AgentTool[];
  /** Tool calls before the model must answer. */
  maxSteps?: number;
  /** The conversation so far: a follow-up question in the same session. */
  history?: ChatMessage[];
  /** Numbers the steps after the session's earlier ones. */
  firstStep?: number;
  signal?: AbortSignal;
  /** A step starts: its tool and arguments. */
  onStepStart?: (n: number, tool: string, args: Record<string, unknown>) => void;
  onStep?: (step: AgentStep) => void;
  /** The model is thinking (a request is out). */
  onWaiting?: (round: number) => void;
}

export interface AgentRun {
  steps: AgentStep[];
  answer: string;
  /** Step numbers the answer cites. */
  citations: number[];
  /** Why the run ended without the model's own answer. */
  stopped?: 'max-steps' | 'aborted' | 'error';
  error?: string;
  /** Model requests made. */
  rounds: number;
  usage: { prompt: number; completion: number; total: number };
  /** The whole conversation, for a follow-up. */
  messages: ChatMessage[];
}

export const DEFAULT_MAX_STEPS = 8;

/** The step numbers an answer cites: [step 2], [steps 1, 3], [step 2-4], [Step 1 and 2]. */
export function citedSteps(answer: string, steps: number[]): number[] {
  const known = new Set(steps);
  const out = new Set<number>();
  for (const m of answer.matchAll(/\[\s*steps?\s+([^\]]+)\]/gi)) {
    for (const part of m[1].split(/,|\band\b|;/)) {
      const range = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(part);
      if (!range) {
        continue;
      }
      const a = Number(range[1]);
      const b = range[2] ? Number(range[2]) : a;
      for (let i = Math.min(a, b); i <= Math.max(a, b) && i - Math.min(a, b) < 50; i++) {
        if (known.has(i)) {
          out.add(i);
        }
      }
    }
  }
  return [...out].sort((x, y) => x - y);
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * What the user is looking at, said after the question: a function, a whole TU (every
 * function of a file) or the project, and what the saved whole-TU runs have for it.
 */
export function scopeText(ctx: AgentToolContext, scope?: AgentScope): string {
  let store: ReportStore | undefined;
  try {
    store = ctx.savedReports?.();
  } catch {
    store = undefined;
  }
  const abs = scope?.file ? path.resolve(ctx.root, scope.file) : undefined;
  const file = abs ? relPath(ctx.root, abs) : undefined;
  const saved = abs && store ? store.files[fileKey(ctx.root, abs)] : undefined;
  const parts: string[] = [];
  if (scope?.fn) {
    parts.push(`The user is looking at function ${scope.fn}${file ? ` in ${file}` : ''}.`);
  } else if (file) {
    parts.push(`The user is looking at the whole TU of ${file}: every function of the file.`);
  }
  if (abs && saved) {
    const stale = sourceChanged(ctx.root, fileKey(ctx.root, abs), saved) ? ' (the file changed since)' : '';
    const inFn = scope?.fn ? saved.reports.filter((r) => r.function === scope.fn || r.entry === scope.fn).length : undefined;
    parts.push(
      saved.error
        ? `Its saved whole-TU run failed${stale}: ${saved.error}.`
        : saved.reports.length
          ? `Its saved whole-TU run${stale} has ${plural(saved.reports.length, 'report')}${inFn !== undefined ? `, ${inFn} in or from this function` : ''}: the reports tool lists them.`
          : `Its saved whole-TU run${stale} has no reports.`,
    );
  } else if (file && !scope?.fn) {
    parts.push('No whole-TU run of it is saved: analyze_tu runs one.');
  }
  if (!file && store && Object.keys(store.files).length) {
    const s = summarizeStore(store);
    parts.push(`The user asks about the project. Saved whole-TU runs: ${plural(s.reports, 'report')} in ${plural(s.files, 'file')}${s.failed ? ` (${s.failed} failed)` : ''}: the reports tool lists them.`);
  }
  return parts.length ? `\n\n(${parts.join(' ')})` : '';
}

function parseArgs(raw: string): Record<string, unknown> | string {
  if (!raw.trim()) {
    return {};
  }
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : 'the arguments are not a JSON object';
  } catch (e) {
    return `the arguments are not valid JSON (${(e as Error).message})`;
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function runAgent(o: AgentRunOptions): Promise<AgentRun> {
  const tools = o.tools ?? AGENT_TOOLS;
  const specs = tools.map((t) => t.spec);
  const maxSteps = Math.max(1, o.maxSteps ?? DEFAULT_MAX_STEPS);
  const first = o.firstStep ?? 1;
  const messages: ChatMessage[] = o.history?.length
    ? [...o.history, { role: 'user', content: o.question + scopeText(o.ctx, o.scope) }]
    : [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: o.question + scopeText(o.ctx, o.scope) },
      ];
  const steps: AgentStep[] = [];
  const usage = { prompt: 0, completion: 0, total: 0 };
  const addUsage = (u?: Usage) => {
    usage.prompt += u?.prompt_tokens ?? 0;
    usage.completion += u?.completion_tokens ?? 0;
    usage.total += u?.total_tokens ?? (u?.prompt_tokens ?? 0) + (u?.completion_tokens ?? 0);
  };
  let rounds = 0;
  const end = (answer: string, extra: Partial<AgentRun> = {}): AgentRun => ({
    steps,
    answer,
    citations: citedSteps(answer, steps.map((s) => s.n)),
    rounds,
    usage,
    messages,
    ...extra,
  });

  for (;;) {
    if (o.signal?.aborted) {
      return end('', { stopped: 'aborted' });
    }
    // At the limit the model gets no more tools: it answers from the steps it has.
    const mustAnswer = steps.length >= maxSteps;
    if (mustAnswer) {
      messages.push({
        role: 'user',
        content: `That was the last tool call this question may make (${maxSteps}). Answer now from the steps above, and say what is still unknown.`,
      });
    }
    rounds++;
    o.onWaiting?.(rounds);
    let res;
    try {
      res = await chat(o.provider, { messages, tools: specs, toolChoice: mustAnswer ? 'none' : 'auto', signal: o.signal });
    } catch (e) {
      if (e instanceof ProviderError && e.kind === 'aborted') {
        return end('', { stopped: 'aborted' });
      }
      return end('', { stopped: 'error', error: errorText(e) });
    }
    addUsage(res.usage);
    // As the model sent it: some providers need their own fields back (reasoning_content).
    // Calls it was told not to make are left out: nothing would answer them.
    if (mustAnswer && res.message.tool_calls?.length) {
      const { tool_calls: _dropped, ...rest } = res.message;
      messages.push(rest as ChatMessage);
    } else {
      messages.push(res.message);
    }
    const calls = mustAnswer ? [] : (res.message.tool_calls ?? []);
    if (!calls.length) {
      const answer = typeof res.message.content === 'string' ? res.message.content.trim() : '';
      if (!answer) {
        return end('', {
          stopped: 'error',
          error: `the model gave no answer${res.finishReason ? ` (finish reason: ${res.finishReason})` : ''}${res.finishReason === 'length' ? '; raise csaInspector.agent.maxTokens' : ''}`,
        });
      }
      return end(answer, mustAnswer ? { stopped: 'max-steps' } : {});
    }
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      const name = call.function?.name ?? '';
      // Every call of the message needs its answer, or the next request is refused.
      if (o.signal?.aborted) {
        for (const rest of calls.slice(i)) {
          messages.push({ role: 'tool', tool_call_id: rest.id, content: 'Not run: stopped by the user.' });
        }
        return end('', { stopped: 'aborted' });
      }
      if (steps.length >= maxSteps) {
        messages.push({ role: 'tool', tool_call_id: call.id, content: `Not run: the step limit (${maxSteps}) is reached.` });
        continue;
      }
      const n = first + steps.length;
      const args = parseArgs(call.function?.arguments ?? '');
      const tool = tools.find((t) => t.spec.function.name === name);
      const argObj = typeof args === 'string' ? {} : args;
      o.onStepStart?.(n, name, argObj);
      const t0 = Date.now();
      let out: ToolOutcome;
      if (typeof args === 'string') {
        out = { ok: false, text: `Error: ${args}. Call ${name} again with a JSON object.`, title: name, subtitle: '', summary: args };
      } else if (!tool) {
        out = { ok: false, text: `Error: there is no tool named ${name}. The tools are: ${specs.map((s) => s.function.name).join(', ')}.`, title: name || 'Unknown tool', subtitle: '', summary: `No tool named ${name}.` };
      } else {
        try {
          out = await tool.run(args, o.ctx, o.signal);
        } catch (e) {
          out = { ok: false, text: `Error: ${errorText(e)}`, title: tool.spec.function.name, subtitle: '', summary: errorText(e) };
        }
      }
      if (o.signal?.aborted) {
        for (const rest of calls.slice(i)) {
          messages.push({ role: 'tool', tool_call_id: rest.id, content: 'Not run: stopped by the user.' });
        }
        return end('', { stopped: 'aborted' });
      }
      const step: AgentStep = { n, tool: name, args: argObj, title: out.title, subtitle: out.subtitle, summary: out.summary, ok: out.ok, ms: Date.now() - t0, data: out.data };
      steps.push(step);
      o.onStep?.(step);
      messages.push({ role: 'tool', tool_call_id: call.id, content: `[step ${n}] ${out.text}` });
    }
  }
}
