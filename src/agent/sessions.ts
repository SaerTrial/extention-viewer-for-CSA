// Agent sessions on disk: each question, its steps and the answer, in the
// workspace's .vscode folder, so a session can be read again and continued.
// The API key is never part of one.
import * as fs from 'fs';
import * as path from 'path';
import type { AgentRun, AgentScope } from './loop';
import type { ChatMessage } from './provider';
import type { AgentStep } from './tools';

export const SESSION_VERSION = 1;

export interface AgentTurn {
  question: string;
  /** When it was asked (ISO). */
  at: string;
  scope?: AgentScope;
  steps: AgentStep[];
  answer: string;
  citations: number[];
  stopped?: AgentRun['stopped'];
  error?: string;
  usage?: AgentRun['usage'];
}

export interface AgentSession {
  version: number;
  id: string;
  /** The first question, shortened. */
  title: string;
  created: string;
  updated: string;
  model: string;
  /** The API's base URL: not a secret. The key never is in a session. */
  baseUrl: string;
  turns: AgentTurn[];
  /** The conversation as the model saw it, for a follow-up. */
  messages: ChatMessage[];
}

export function sessionsDir(root: string): string {
  return path.join(root, '.vscode', 'csa-agent', 'sessions');
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'session'
  );
}

export function sessionTitle(question: string): string {
  const one = question.replace(/\s+/g, ' ').trim();
  return one.length > 80 ? one.slice(0, 77).replace(/\s+\S*$/, '') + '…' : one;
}

/** A base URL without a user name or password in it, and without a trailing slash. */
export function plainUrl(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    u.username = '';
    u.password = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return baseUrl;
  }
}

export function newSession(question: string, model: string, baseUrl: string, now = new Date()): AgentSession {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return {
    version: SESSION_VERSION,
    id: `${stamp}-${slug(question)}`,
    title: sessionTitle(question),
    created: now.toISOString(),
    updated: now.toISOString(),
    model,
    baseUrl: plainUrl(baseUrl),
    turns: [],
    messages: [],
  };
}

/** The session with one more question and what the run gave. */
export function addTurn(s: AgentSession, question: string, scope: AgentScope | undefined, run: AgentRun, now = new Date()): AgentSession {
  return {
    ...s,
    updated: now.toISOString(),
    turns: [
      ...s.turns,
      { question, at: now.toISOString(), scope, steps: run.steps, answer: run.answer, citations: run.citations, stopped: run.stopped, error: run.error, usage: run.usage },
    ],
    messages: run.messages,
  };
}

/** Keys and tokens have no place in a session: a value that looks like one is taken out of what is written. */
function redact(value: string, secrets: string[]): string {
  let out = value;
  for (const s of secrets) {
    if (s && s.length >= 8) {
      out = out.split(s).join('[redacted]');
    }
  }
  return out;
}

export function saveSession(root: string, s: AgentSession, secrets: string[] = []): string {
  const dir = sessionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${s.id}.json`);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, redact(JSON.stringify(s, null, 2), secrets) + '\n');
  fs.renameSync(tmp, file);
  return file;
}

export function readSession(root: string, id: string): AgentSession | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(sessionsDir(root), `${path.basename(id)}.json`), 'utf8')) as AgentSession;
    return s.version === SESSION_VERSION && Array.isArray(s.turns) ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Removes a session's file. False when there was none. */
export function deleteSession(root: string, id: string): boolean {
  const file = path.join(sessionsDir(root), `${path.basename(id)}.json`);
  try {
    fs.unlinkSync(file);
  } catch {
    return false;
  }
  summaries.delete(file);
  return true;
}

export interface SessionSummary {
  id: string;
  title: string;
  updated: string;
  turns: number;
  steps: number;
  /** The file the first question was about. */
  file?: string;
  fn?: string;
}

/** Summaries of session files by path, while the file is unchanged: the list is made again at each question. */
const summaries = new Map<string, { mtimeMs: number; size: number; summary: SessionSummary | undefined }>();

function summarize(s: AgentSession): SessionSummary {
  const scope = s.turns.find((t) => t.scope?.file || t.scope?.fn)?.scope;
  return {
    id: s.id,
    title: s.title,
    updated: s.updated,
    turns: s.turns.length,
    steps: s.turns.reduce((k, t) => k + t.steps.length, 0),
    file: scope?.file ? path.basename(scope.file) : undefined,
    fn: scope?.fn,
  };
}

/** The sessions of a workspace, newest first. */
export function listSessions(root: string): SessionSummary[] {
  const dir = sessionsDir(root);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: SessionSummary[] = [];
  for (const n of names) {
    const file = path.join(dir, n);
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    let known = summaries.get(file);
    if (!known || known.mtimeMs !== st.mtimeMs || known.size !== st.size) {
      const s = readSession(root, n.slice(0, -5));
      known = { mtimeMs: st.mtimeMs, size: st.size, summary: s && summarize(s) };
      summaries.set(file, known);
    }
    if (known.summary) {
      out.push(known.summary);
    }
  }
  return out.sort((a, b) => b.updated.localeCompare(a.updated));
}
