/**
 * Durable state for the bridge.
 *
 * Two things are persisted, both keyed by an opaque "session key":
 *   sessions.json : key -> the Claude session id + working dir + model
 *   chats.json    : every Telegram chat/user that has ever talked to us
 *
 * The key is the isolation unit:
 *   private chat  -> "p:<chatId>"      (chatId == that user's own id)
 *   group chat    -> "g:<chatId>:<userId>" when perUserInGroups, else "g:<chatId>"
 *
 * Writes are atomic (tmp file + rename) because a crash mid-write during a
 * long Claude run would otherwise corrupt the whole map.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const ensureDir = () => fs.mkdirSync(config.dataDir, { recursive: true });

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[store] ${path.basename(file)} unreadable (${err.message}); starting clean`);
      try {
        fs.renameSync(file, `${file}.corrupt.${Date.now()}`);
      } catch { /* ignore */ }
    }
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir();
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** key -> { claudeSessionId, cwd, model, lastUsed, turns, label } */
const sessions = new Map(Object.entries(readJson(config.sessionsFile, {})));
/** chat/user registry, for /chats and for resolving names */
const chats = new Map(Object.entries(readJson(config.chatsFile, {})));

export function saveAll() {
  writeJson(config.sessionsFile, Object.fromEntries(sessions));
  writeJson(config.chatsFile, Object.fromEntries(chats));
}

export function getState(key) {
  if (!sessions.has(key)) {
    sessions.set(key, {
      claudeSessionId: null,
      cwd: config.defaultCwd,
      model: config.defaultModel || null,
      lastUsed: null,
      turns: 0,
    });
  }
  return sessions.get(key);
}

export function setState(key, patch) {
  const cur = getState(key);
  Object.assign(cur, patch, { lastUsed: new Date().toISOString() });
  saveAll();
  return cur;
}

export function resetState(key) {
  const fresh = {
    claudeSessionId: null,
    cwd: getState(key).cwd,
    model: config.defaultModel || null,
    lastUsed: new Date().toISOString(),
    turns: 0,
  };
  sessions.set(key, fresh);
  saveAll();
  return fresh;
}

export function listSessions() {
  return [...sessions.entries()].map(([key, val]) => ({ key, ...val }));
}

export function rememberChat(info) {
  const id = String(info.chatId);
  const prev = chats.get(id) || {};
  chats.set(id, {
    id,
    type: info.type || prev.type || 'unknown',
    title: info.title || prev.title || null,
    userName: info.userName || prev.userName || null,
    userId: info.userId ? String(info.userId) : prev.userId || null,
    firstSeen: prev.firstSeen || new Date().toISOString(),
    lastSeen: new Date().toISOString(),
  });
  saveAll();
}

export function listChats() {
  return [...chats.values()].sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
}
