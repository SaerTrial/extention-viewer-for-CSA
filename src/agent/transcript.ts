// A run as text: for the output channel and the command line.
import type { AgentRun } from './loop';
import type { AgentStep } from './tools';

const secs = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** "[2] Find definition · row_of · 12 ms", and the summary under it. */
export function formatStep(s: AgentStep): string {
  const head = `[${s.n}] ${s.title}${s.subtitle ? ' · ' + s.subtitle : ''} · ${secs(s.ms)}${s.ok ? '' : ' · failed'}`;
  return s.summary ? `${head}\n    ${s.summary}` : head;
}

export function formatEnd(run: AgentRun): string {
  const lines: string[] = [];
  if (run.answer) {
    lines.push(run.answer);
  }
  if (run.stopped === 'max-steps') {
    lines.push('(The step limit was reached: the answer rests on the steps so far.)');
  } else if (run.stopped === 'aborted') {
    lines.push('(Stopped.)');
  } else if (run.stopped === 'error') {
    lines.push(`(No answer: ${run.error ?? 'the model API failed'}.)`);
  }
  const tail = [
    run.citations.length ? `cites step${run.citations.length > 1 ? 's' : ''} ${run.citations.join(', ')}` : run.answer ? 'cites no step' : '',
    `${run.steps.length} step${run.steps.length === 1 ? '' : 's'}`,
    run.usage.total ? `${run.usage.total} tokens` : '',
  ].filter(Boolean);
  lines.push(`(${tail.join(' · ')})`);
  return lines.join('\n');
}
