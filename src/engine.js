/**
 * Claude Code runner.
 *
 * We drive the real `claude` CLI in print mode with stream-json output rather
 * than calling the model API ourselves. Two reasons:
 *   1. The Bailian credential in ~/.claude/settings.json is a *Coding Plan* key.
 *      Its terms permit use through AI coding tools (Claude Code is one); they do
 *      not permit building your own app against the endpoint. Going through the
 *      CLI keeps us inside what the plan is sold for.
 *   2. The CLI owns session transcripts, tool execution, and file editing —
 *      all of which we would otherwise have to reimplement badly.
 *
 * Isolation model: each Telegram session key gets its own Claude session id
 * (`--resume`) and its own working directory. Two users cannot see each other's
 * conversation or edit each other's tree.
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { config, envForClaude } from './config.js';

/** key -> { child, killed }  (so /stop can reach the live process) */
const active = new Map();
/** key -> promise chain       (serialises messages from the same chat) */
const chains = new Map();

let running = 0;
const slots = [];

/** Global concurrency gate so N users can't fork N heavy Claudes at once. */
function acquireSlot() {
  if (running < config.maxParallel) {
    running += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => slots.push(resolve));
}

function releaseSlot() {
  const next = slots.shift();
  if (next) next();
  else running -= 1;
}

export function load() {
  return { running, queued: slots.length, chats: active.size };
}

export function hasActive(key) {
  return active.has(key);
}

/** Interrupt whatever is running for this session key. */
export function abort(key, reason = 'stopped by user') {
  const entry = active.get(key);
  if (!entry) return false;
  entry.killed = reason;
  try {
    entry.child.kill('SIGTERM');
    setTimeout(() => {
      try { entry.child.kill('SIGKILL'); } catch { /* already gone */ }
    }, 5000).unref();
  } catch { /* ignore */ }
  return true;
}

/** Stop everything (used on shutdown so no orphaned claude keeps burning tokens). */
export function abortAll(reason = 'service stopping') {
  const keys = [...active.keys()];
  for (const key of keys) abort(key, reason);
  return keys;
}

export const activeKeys = () => [...active.keys()];

function toolSummary(name, input = {}) {
  const clip = (s, n = 90) => {
    s = String(s ?? '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  };
  switch (name) {
    case 'Bash': return clip(input.command);
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit':
      return clip(input.file_path || input.path);
    case 'Grep': case 'Glob': return clip(input.pattern);
    case 'WebFetch': case 'WebSearch': return clip(input.url || input.query);
    case 'Task': return clip(input.description || input.prompt);
    case 'TodoWrite': return `${(input.todos || []).length} todo items`;
    default: return clip(JSON.stringify(input));
  }
}

/**
 * One Claude turn.
 *
 * @returns {Promise<{text:string, sessionId:string|null, turns:number,
 *                    isError:boolean, resumeFailed:boolean, killed:string|null,
 *                    toolCalls:number, events:Array}>}
 */
async function invoke({ prompt, cwd, resume, model, onEvent }) {
  const args = [
    '-p', prompt,
    '--output-format', 'stream-json',
    '--verbose',
  ];
  if (resume) args.push('--resume', resume);
  if (model) args.push('--model', model);
  if (config.permissionMode) args.push('--permission-mode', config.permissionMode);
  if (config.maxTurns > 0) args.push('--max-turns', String(config.maxTurns));
  if (config.systemAppend) args.push('--append-system-prompt', config.systemAppend);

  const childEnv = envForClaude();
  // Belt and braces: the bot token must never reach a subprocess.
  delete childEnv.TELEGRAM_BOT_TOKEN;

  const child = spawn(config.claudeBin, args, {
    cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const out = {
    text: '',
    sessionId: resume || null,
    turns: 0,
    isError: false,
    resumeFailed: false,
    killed: null,
    toolCalls: 0,
    events: [],
  };

  const stderrTail = [];
  let timedOut = false;
  const killTree = () => {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 5000).unref();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killTree();
  }, config.timeoutMs);
  timer.unref();

  child.stderr.on('data', (buf) => {
    for (const line of String(buf).split('\n')) {
      if (!line.trim()) continue;
      stderrTail.push(line);
      if (stderrTail.length > 60) stderrTail.shift();
    }
  });

  child.on('error', (err) => {
    out.isError = true;
    out.text = out.text || `could not launch claude: ${err.message}`;
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const seen = [];

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;      // skip banner/warning noise
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    seen.push(msg);

    if (msg.type === 'system' && msg.subtype === 'init') {
      out.sessionId = msg.session_id || out.sessionId;
      onEvent?.({ kind: 'init', sessionId: out.sessionId, cwd: msg.cwd, model: msg.model });
    } else if (msg.type === 'assistant') {
      for (const block of msg.message?.content || []) {
        if (block.type === 'text' && block.text?.trim()) {
          onEvent?.({ kind: 'text', text: block.text.trim() });
        } else if (block.type === 'tool_use') {
          out.toolCalls += 1;
          onEvent?.({
            kind: 'tool',
            name: block.name,
            detail: toolSummary(block.name, block.input),
            n: out.toolCalls,
          });
        } else if (block.type === 'thinking' && block.thinking?.trim()) {
          onEvent?.({ kind: 'thinking', text: block.thinking.trim().slice(0, 300) });
        }
      }
    } else if (msg.type === 'result') {
      out.sessionId = msg.session_id || out.sessionId;
      out.turns = msg.num_turns ?? out.turns;
      out.isError = Boolean(msg.is_error);
      if (typeof msg.result === 'string') out.text = msg.result;
      onEvent?.({ kind: 'result', sessionId: out.sessionId, turns: out.turns });
    }
  });

  const exit = await new Promise((resolve) =>
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    }),
  );

  if (timedOut) {
    out.isError = true;
    out.text = `timed out after ${Math.round(config.timeoutMs / 60000)} min and was killed`;
    return out;
  }

  if (!out.text) {
    const blob = [...stderrTail, ...seen.map((m) => m?.result?.toString?.() || '').filter(Boolean)].join('\n');
    if (/no conversation found/i.test(blob) || /session id.*not found/i.test(blob)) {
      out.resumeFailed = true;
    }
    if (exit.code !== 0) {
      out.isError = true;
      out.text = out.text ||
        `claude exited ${exit.code ?? exit.signal}` +
        (stderrTail.length ? ` — ${stderrTail.slice(-3).join(' / ').slice(0, 500)}` : '');
    }
  }
  out._exit = exit;
  return out;
}

/**
 * Queue a turn for a session key. Messages from the same chat are strictly
 * serialised (Claude cannot resume one session twice in parallel); different
 * chats run in parallel up to MAX_PARALLEL_RUNS.
 */
export function enqueue(key, job) {
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.then(job, job);
  chains.set(key, next.catch(() => undefined));
  return next;
}

/** Full lifecycle for one user message: slot, run, resume-fallback, bookkeeping. */
export async function run({ key, prompt, cwd, resume, model, onEvent }) {
  await acquireSlot();
  try {
    let result = await tracked(key, { prompt, cwd, resume, model, onEvent });

    // A dead session id (cleared transcript, or cwd switched underneath us) must
    // not strand the user: start a fresh session and tell them via the flag.
    if (result.resumeFailed && resume) {
      onEvent?.({ kind: 'notice', text: 'previous session not found — starting fresh' });
      result = await tracked(key, { prompt, cwd, resume: null, model, onEvent });
      result.freshSession = true;
    }
    return result;
  } finally {
    releaseSlot();
  }
}

async function tracked(key, opts) {
  const entry = { killed: null };
  active.set(key, entry);
  try {
    const res = await invoke(opts);
    if (entry.killed) {
      res.killed = entry.killed;
      res.isError = false;
    }
    return res;
  } finally {
    active.delete(key);
  }
}
