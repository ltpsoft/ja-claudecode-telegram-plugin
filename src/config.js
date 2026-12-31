/**
 * Configuration for the Claude Code <-> Telegram bridge.
 *
 * Two sources, with one strict rule: the repo's `.env` wins over the ambient
 * environment. That inversion of normal dotenv precedence exists for a reason —
 * see the token comment below (shared-token 409 hazard on this host).
 *
 * The model backend itself is NOT configured here. It lives in
 * ~/.claude/settings.json (ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN) so the bot
 * and an interactive `claude` session can never disagree about the provider.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Parse a .env file into a plain object. Does not touch process.env. */
function parseDotEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const fileEnv = parseDotEnv(path.join(ROOT, '.env'));

/** .env value if present (even if empty), else ambient, else fallback. */
export const pick = (name, fallback = '') =>
  name in fileEnv ? fileEnv[name] : (process.env[name] ?? fallback);

/**
 * Environment for spawned `claude` processes.
 *
 * Only provider knobs are forwarded, and the .env value wins. This lets an
 * operator override ANTHROPIC_MODEL per deployment without ever leaking
 * TELEGRAM_BOT_TOKEN (or unrelated shell state) into a subprocess whose tool
 * calls may echo its environment.
 */
export function envForClaude() {
  const out = { ...process.env };
  for (const [k, v] of Object.entries(fileEnv)) {
    if (/^(ANTHROPIC|CLAUDE)_/.test(k)) out[k] = v;
  }
  return out;
}

const AMBIENT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const OWN_TOKEN = (pick('TELEGRAM_BOT_TOKEN') || '').trim();

/**
 * The bot token comes from .env, never from the ambient shell.
 *
 * On this host an interactive shell already exports TELEGRAM_BOT_TOKEN holding
 * the ja-opencode-telegram token. Inheriting it would start a second
 * getUpdates() poller on the same token; Telegram answers
 * `409 Conflict: terminated by other getUpdates request` and the *existing*
 * bridge goes offline. One token, one poller — so a bot must opt in explicitly.
 * Set ALLOW_AMBIENT_TOKEN=true if you genuinely mean to inject it by env.
 */
const ALLOW_AMBIENT = String(pick('ALLOW_AMBIENT_TOKEN') || '').toLowerCase();
const token = OWN_TOKEN || (ALLOW_AMBIENT === 'true' ? AMBIENT_TOKEN.trim() : '');
if (AMBIENT_TOKEN && OWN_TOKEN && AMBIENT_TOKEN !== OWN_TOKEN) {
  console.warn('[config] TELEGRAM_BOT_TOKEN differs between .env and the environment.');
  console.warn('[config] using the .env value and ignoring the ambient one.');
}

const ints = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : d;
};
const bools = (v, d) =>
  v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
const list = (v) =>
  String(v ?? '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Telegram ids stay strings. They exceed 32 bits and a float round-trip
 * (or a BigInt/Number mismatch) is a silent auth bug waiting to happen.
 */
const idSet = (v) => new Set(list(v).map(String));

const dataDir = path.resolve(pick('DATA_DIR') || path.join(ROOT, 'data'));

export const config = {
  // --- Telegram -----------------------------------------------------------
  token,
  tokenSource: OWN_TOKEN ? '.env' : (token ? 'environment (ALLOW_AMBIENT_TOKEN)' : 'unset'),
  allowedUserIds: idSet(pick('TELEGRAM_ALLOWED_USER_IDS')),
  allowedChatIds: idSet(pick('TELEGRAM_ALLOWED_CHAT_IDS')),
  // Open to anyone. For a private test group only; never ship it.
  allowAllUsers: bools(pick('ALLOW_ALL_USERS'), false),

  // --- Session isolation --------------------------------------------------
  // In group chats, true = every member gets their own Claude session.
  perUserInGroups: bools(pick('PER_USER_IN_GROUPS'), true),
  // /cd may only land inside these prefixes. Empty list = unrestricted.
  cwdPrefixAllowlist: (pick('ALLOWED_CWD_PREFIXES') || '')
    .split(':')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s)),
  defaultCwd: path.resolve(pick('DEFAULT_CWD') || ROOT),
  defaultModel: pick('CLAUDE_MODEL') || '',

  // --- Claude Code invocation ---------------------------------------------
  claudeBin:
    pick('CLAUDE_BIN') ||
    (fs.existsSync(`${process.env.HOME}/.npm-global/bin/claude`)
      ? `${process.env.HOME}/.npm-global/bin/claude`
      : 'claude'),
  permissionMode: pick('CLAUDE_PERMISSION_MODE'),
  timeoutMs: ints(pick('CLAUDE_TIMEOUT_MS'), 15 * 60 * 1000),
  maxTurns: ints(pick('CLAUDE_MAX_TURNS'), 0),
  systemAppend:
    pick('CLAUDE_SYSTEM_APPEND') ||
    'You are answering over Telegram. Be concise. Prefer prose over long code dumps; ' +
    'keep code blocks short. Never use markdown tables.',

  // --- Concurrency --------------------------------------------------------
  maxParallel: ints(pick('MAX_PARALLEL_RUNS'), 3),

  // --- Telegram delivery --------------------------------------------------
  progressThrottleMs: ints(pick('PROGRESS_THROTTLE_MS'), 1500),
  showToolCalls: bools(pick('SHOW_TOOL_CALLS'), true),
  messageLimit: 4096,
  // In groups, only answer when @mentioned, replied to, or a keyword matches.
  requireMentionInGroups: bools(pick('REQUIRE_MENTION_IN_GROUPS'), true),
  groupTriggers: list(pick('GROUP_TRIGGERS') || 'claude').map((s) => s.toLowerCase()),

  // --- Transport ----------------------------------------------------------
  // See src/net.js: IPv6 to api.telegram.org is broken on this host.
  forceIPv4: bools(pick('TELEGRAM_FORCE_IPV4'), true),

  // --- Paths --------------------------------------------------------------
  dataDir,
  sessionsFile: path.join(dataDir, 'sessions.json'),
  chatsFile: path.join(dataDir, 'chats.json'),
};

export function assertUsable() {
  const problems = [];
  if (!config.token) {
    problems.push(
      'TELEGRAM_BOT_TOKEN is empty in .env ' +
      '(create a bot with @BotFather, paste its token into .env). ' +
      'The ambient environment value is ignored on purpose — a shared token 409s the other poller.',
    );
  }
  if (!/^\d+:[\w-]+$/.test(config.token)) {
    problems.push(`TELEGRAM_BOT_TOKEN does not look like "<botId>:<secret>" (got length ${config.token.length})`);
  }
  if (!config.allowedUserIds.size && !config.allowedChatIds.size && !config.allowAllUsers) {
    problems.push('nobody is allowed: set TELEGRAM_ALLOWED_USER_IDS=<id>,<id> or ALLOW_ALL_USERS=true');
  }
  if (!fs.existsSync(config.claudeBin) && config.claudeBin.includes('/')) {
    problems.push(`claude binary missing at ${config.claudeBin}`);
  }
  if (!fs.existsSync(config.defaultCwd)) {
    problems.push(`DEFAULT_CWD does not exist: ${config.defaultCwd}`);
  }
  return problems;
}

export function describe() {
  return {
    tokenSource: config.tokenSource,
    allowedUserIds: [...config.allowedUserIds],
    allowedChatIds: [...config.allowedChatIds],
    allowAllUsers: config.allowAllUsers,
    perUserInGroups: config.perUserInGroups,
    requireMentionInGroups: config.requireMentionInGroups,
    defaultCwd: config.defaultCwd,
    cwdPrefixAllowlist: config.cwdPrefixAllowlist,
    claudeBin: config.claudeBin,
    maxParallel: config.maxParallel,
    timeoutMs: config.timeoutMs,
    forceIPv4: config.forceIPv4,
    dataDir: config.dataDir,
  };
}
