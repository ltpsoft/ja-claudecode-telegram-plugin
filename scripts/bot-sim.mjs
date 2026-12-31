#!/usr/bin/env node
/**
 * Bot-layer simulation — drives the REAL grammy middleware stack against a fake
 * Telegram, with no bot token and no polling.
 *
 * Why this exists: engine-selftest.mjs proves Claude + Bailian + session
 * isolation. It says nothing about the parts that decide *who* gets answered and
 * *which session* they land in — the auth gate, session-key derivation, group
 * mention gating, /cd allowlist, command routing, message chunking. Those are
 * exactly the multi-user guarantees the bridge is for, so they need a test that
 * cannot be satisfied by a human poking at it in Telegram once.
 *
 * Only the HTTP transport is faked (grammy's documented `client.fetch` hook).
 * The engine is real: scenarios marked LIVE spawn `claude` and cost quota.
 *
 * State is redirected to a temp dir before store.js loads, so a test run never
 * touches the live data/sessions.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-sim-'));
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bot-work-'));

// --- redirect persistence BEFORE store.js is imported (it loads files at import)
const cfg = await import('../src/config.js');
cfg.config.dataDir = DATA;
cfg.config.sessionsFile = path.join(DATA, 'sessions.json');
cfg.config.chatsFile = path.join(DATA, 'chats.json');
cfg.config.defaultCwd = WORK;
cfg.config.requireMentionInGroups = true;
// A second tenant for multi-user tests; process-local mutation, not a .env edit.
cfg.config.allowedUserIds.add('999000111');

const { createBot } = await import('../src/bot.js');
const { getState } = await import('../src/store.js');
const { splitForTelegram } = await import('../src/format.js');

const BOT = {
  id: 777000111,
  is_bot: true,
  username: 'claude_sim_bot',
  first_name: 'Claude Sim',
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_inline_queries: false,
};
const OPERATOR = process.env.TELEGRAM_ALLOWED_USER_ID || '1234567890';  // from .env
const OTHER = '999000111';          // added above
const STRANGER = '777000111222';    // never allowed
const GROUP = '-1005550011223';

let pass = 0; let fail = 0; const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${String(detail).slice(0, 120)}` : ''}`);
  if (ok) pass++;
  else {
    fail++; failures.push(name);
    // Print what Telegram was actually handed; guessing from a boolean is a waste.
    const last = sent.slice(-2).map((s) => `${s.method}:${String(s.text ?? '').replace(/\n/g, '⏎').slice(0, 90)}`);
    if (last.length) console.log(`      last outbound → ${last.join(' | ')}`);
  }
}

/* ------------------------------------------------------------- fake Telegram */
const sent = [];
let msgSeq = 1000;
function asMessage(chatId, extra = {}) {
  return {
    message_id: ++msgSeq, date: Math.floor(Date.now() / 1000),
    chat: { id: Number(chatId), type: String(chatId).startsWith('-') ? 'group' : 'private' },
    ...extra,
  };
}
async function fakeFetch(url, init) {
  const method = new URL(url).pathname.split('/').pop();
  let body = {};
  if (init?.body) { try { body = JSON.parse(init.body); } catch { body = { raw: String(init.body).slice(0, 80) }; } }
  sent.push({ method, ...body });
  let result;
  switch (method) {
    case 'getMe': result = BOT; break;
    case 'getUpdates': result = []; break;
    case 'sendMessage': result = asMessage(body.chat_id, { text: body.text }); break;
    case 'editMessageText': result = asMessage(body.chat_id, { text: body.text }); break;
    case 'deleteMessage': result = true; break;
    case 'sendChatAction': result = true; break;
    default: result = true;
  }
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}
const calls = (m) => sent.filter((s) => s.method === m);
const lastText = (m = 'sendMessage') => (calls(m).at(-1)?.text ?? '');
/**
 * The final answer usually *replaces* the progress bubble, so the last outbound
 * text is often an editMessageText, not a sendMessage. Reading only sends would
 * assert against a stale command reply — hence "whatever left the building last".
 */
const lastOut = () =>
  (sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').at(-1)?.text ?? '');

function update(text, { userId = OPERATOR, chatId = userId, type = 'private', title, entities, replyToBot } = {}) {
  // grammy's command filter is `:entities:bot_command`-gated (context.js:23) — a
  // text that merely starts with "/" is NOT a command as far as grammy is
  // concerned. Telegram always attaches this entity, so the fixture must too.
  const autoEntities = text.startsWith('/')
    ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }]
    : undefined;
  const u = {
    update_id: Math.floor(Math.random() * 1e9),
    message: {
      message_id: Math.floor(Math.random() * 1e6),
      date: Math.floor(Date.now() / 1000),
      from: { id: Number(userId), is_bot: false, first_name: type === 'private' ? 'the operator' : `User${userId}`, username: userId === OPERATOR ? 'operator' : `u${userId}` },
      chat: { id: Number(chatId), type, ...(title ? { title } : {}) },
      text,
    },
  };
  const ents = entities || autoEntities;
  if (ents) u.message.entities = ents;
  if (replyToBot) u.message.reply_to_message = { from: BOT, text: 'earlier answer' };
  return u;
}
const cmd = (name) => [{ type: 'bot_command', offset: 0, length: name.length + 1 }];

const bot = createBot({ token: '777000111:SIMULATED_NO_REAL_TOKEN', botInfo: BOT, fetch: fakeFetch });
const say = (text, opts) => bot.handleUpdate(update(text, opts));
const { load: queueLoad, hasActive } = await import('../src/engine.js');

/**
 * Prompts are fire-and-forget now (so /stop can act during a run), which means
 * the test must wait for the queue to drain rather than assuming `await say()`
 * implied completion.
 */
async function settle(maxMs = 240_000) {
  const t0 = Date.now();
  for (;;) {
    const l = queueLoad();
    if (l.running === 0 && l.queued === 0) {
      await new Promise((r) => setTimeout(r, 150));
      const l2 = queueLoad();
      if (l2.running === 0 && l2.queued === 0) return true;
    }
    if (Date.now() - t0 > maxMs) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

/* ------------------------------------------------------------------- run it */
console.log(`\nja-claudecode-telegram-plugin — bot-layer simulation`);
console.log(`state → ${DATA}   workspace → ${WORK}\n`);

console.log('[A] auth gate');
{
  const before = calls('sendMessage').length;
  await say('hello, are you there?', { userId: STRANGER, chatId: STRANGER });
  const msgs = calls('sendMessage').slice(before);
  check('stranger is refused', msgs.length === 1 && /not on the allow-list/i.test(msgs[0].text));
  check('refusal teaches how to get added (prints their id)',
    msgs[0]?.text?.includes(STRANGER) && msgs[0]?.text?.includes('TELEGRAM_ALLOWED_USER_IDS'));
  check('stranger gets no Claude session', getState(`p:${STRANGER}`).turns === 0);
  check('engine never invoked for stranger', calls('sendChatAction').length === 0);
}

console.log('\n[B] commands route correctly');
await say('/start', { userId: OPERATOR, chatId: OPERATOR });
check('/start answers with the backend in use',
  /Claude Code on Telegram/i.test(lastText()) && /apps\/anthropic/.test(lastText()));
await say('/id', { userId: OPERATOR, chatId: OPERATOR });
check('/id returns user id, chat id and session key',
  lastText().includes(OPERATOR) && new RegExp(`p:${OPERATOR}`).test(lastText()));
await say('/bogus', { userId: OPERATOR, chatId: OPERATOR });
check('unknown command is answered, not passed to Claude',
  /unknown command/.test(lastText()));

console.log('\n[C] /cd allowlist is enforced');
// The allowed root must be read from THIS box's config. Hardcoding the build
// box's home made the suite box-dependent: on a bench box (different user,
// ALLOWED_CWD_PREFIXES=/home/other) the bridge correctly refused the cd and
// the test failed — a fixture bug masquerading as a product bug.
const DENIED_ROOT = '/etc';
const ALLOWED_ROOT = (cfg.config.cwdPrefixAllowlist || []).find(p => fs.existsSync(p)) || WORK;
await say(`/cd ${DENIED_ROOT}`, { userId: OPERATOR, chatId: OPERATOR });
if (cfg.config.cwdPrefixAllowlist.length > 0) {
  check(`/cd ${DENIED_ROOT} outside the allowed roots is refused`,
    /outside the allowed roots/.test(lastText()));
  check('refused /cd did not move the session', getState(`p:${OPERATOR}`).cwd !== DENIED_ROOT);
} else {
  console.log('  (allowlist is empty — /cd is unrestricted here, skipping the refusal checks)');
}
await say(`/cd ${ALLOWED_ROOT}`, { userId: OPERATOR, chatId: OPERATOR });
check(`/cd into an allowed root works (${ALLOWED_ROOT})`,
  /cwd →/.test(lastText()) && getState(`p:${OPERATOR}`).cwd === ALLOWED_ROOT);

console.log('\n[D] group chat gating');
{
  const mark = () => sent.length;
  let m = mark();
  await say('anyone seen the new qwen release?', { userId: OTHER, chatId: GROUP, type: 'group', title: 'Home Ops' });
  await settle(5000);
  check('idle group chatter is ignored (no reply)', sent.slice(m).length === 0);
  check('idle group chatter starts no session', getState(`g:${GROUP}:${OTHER}`).turns === 0);

  m = mark();
  await say('@claude_sim_bot reply with the single word PONG', {
    userId: OTHER, chatId: GROUP, type: 'group', title: 'Home Ops',
    entities: [{ type: 'mention', offset: 0, length: '@claude_sim_bot'.length }],
  });
  const settledA = await settle();
  check('@mention in group does get answered',
    settledA && sent.slice(m).some((s) => s.method === 'editMessageText' || s.method === 'sendMessage'));

  m = mark();
  await say('reply with the single word PONG', { userId: OTHER, chatId: GROUP, type: 'group', title: 'Home Ops', replyToBot: true });
  const settledB = await settle();
  check('reply-to-the-bot also counts as addressed',
    settledB && sent.slice(m).some((s) => s.method === 'editMessageText' || s.method === 'sendMessage'));

  await say('/new', { userId: OTHER, chatId: GROUP, type: 'group', title: 'Home Ops' });
  check('group command routes to the per-user key, not the group',
    /New session/.test(lastText()) && /g:-1005550011223:999000111/.test(lastText()));
}

console.log('\n[E] per-user isolation (private chats, LIVE claude)');
{
  const keyA = `p:${OPERATOR}`; const keyB = `p:${OTHER}`;
  getState(keyA).cwd = WORK; getState(keyB).cwd = WORK;

  await say('Create sim-a.txt containing exactly ALPHA-4242 using the Write tool, then reply OK.', { userId: OPERATOR, chatId: OPERATOR });
  await settle();
  check('tenant A completed a tool-using turn', getState(keyA).turns === 1 && Boolean(getState(keyA).claudeSessionId));
  check('A actually wrote the file', fs.existsSync(path.join(WORK, 'sim-a.txt')),
    fs.readFileSync(path.join(WORK, 'sim-a.txt'), 'utf8').trim());

  await say('Create sim-b.txt containing exactly BRAVO-99 using the Write tool, then reply OK.', { userId: OTHER, chatId: OTHER });
  await settle();
  check('tenant B got a DIFFERENT claude session id',
    getState(keyB).claudeSessionId &&
    getState(keyB).claudeSessionId !== getState(keyA).claudeSessionId,
    `${String(getState(keyA).claudeSessionId).slice(0, 4)} vs ${String(getState(keyB).claudeSessionId).slice(0, 4)}`);

  await say('Without using tools: which passphrase did I have you store? Answer with it only.', { userId: OPERATOR, chatId: OPERATOR });
  await settle();
  const aText = lastOut();
  check('A recalls its own passphrase', aText.includes('ALPHA-4242'), aText.replace(/\n/g, ' ').slice(0, 60));
  check('A cannot see B\'s passphrase', !aText.includes('BRAVO-99'));

  await say('Without using tools: which passphrase did I have you store? Answer with it only.', { userId: OTHER, chatId: OTHER });
  await settle();
  const bText = lastOut();
  check('B recalls its own passphrase', bText.includes('BRAVO-99'), bText.replace(/\n/g, ' ').slice(0, 60));
  check('B cannot see A\'s passphrase', !bText.includes('ALPHA-4242'));
}

console.log('\n[H] /stop during a live run (polling must not be blocked)');
{
  const keyStop = `p:${OPERATOR}`;
  getState(keyStop).cwd = WORK;
  const mark = sent.length;
  await say('Use the Bash tool to run the shell command `sleep 60`, then reply SLEPT.', { userId: OPERATOR, chatId: OPERATOR });

  // Wait for the child to actually exist (the model may think for a few seconds).
  let inflight = false;
  for (let i = 0; i < 40 && !inflight; i++) {
    inflight = hasActive(keyStop);
    if (!inflight) await new Promise((r) => setTimeout(r, 250));
  }
  check('a run is actually in flight', inflight);

  // The regression this covers: if handleUpdate awaited the run, this /stop
  // would still be sitting in grammy's sequential poll queue and could never
  // interrupt the very run it is trying to kill.
  await say('/stop', { userId: OPERATOR, chatId: OPERATOR });
  const stopReply = sent.slice(mark).find((s) => /stopping/i.test(String(s.text ?? '')));
  check('/stop answered while the run was still going', Boolean(stopReply));

  const drained = await settle(120_000);
  const out = sent.slice(mark).map((s) => String(s.text ?? ''));
  check('killed run reported as stopped, not hung', out.some((t) => /stopped/i.test(t)));
  check('no orphaned claude process for that session', !hasActive(keyStop));
  check('queue drained afterwards', drained && queueLoad().running === 0);
}

console.log('\n[F] delivery mechanics');
{
  const prog = calls('editMessageText').length;
  check('progress is delivered by editing, not spamming new bubbles', prog >= 1, `${prog} edits`);
  const outbound = [...calls('sendMessage'), ...calls('editMessageText')];
  check('markup-bearing messages declare HTML (never send raw < to Telegram)',
    outbound.every((c) => !/[<>]/.test(c.text ?? '') || c.parse_mode === 'HTML'));
  check('nothing exceeded Telegram\'s 4096 limit',
    outbound.every((c) => (c.text ?? '').length <= 4096));
  // NB: the whole block must be inside the parens — 'a' + 'b'.repeat(6) repeats
  // only 'b', which is how the first version of this test produced a single
  // well-formed code block and "failed" the chunker for no good reason.
  const huge = 'para\n\n' + ('```python\n' + 'x'.repeat(900) + '\n```\n\n').repeat(6);
  const chunks = splitForTelegram(huge);
  check('an oversized answer splits instead of 400ing',
    chunks.length > 1 && chunks.every((c) => c.length <= 4096), `${chunks.length} chunks`);
  check('split chunks keep balanced <pre> tags',
    chunks.every((c) => (c.match(/<pre>/g) || []).length === (c.match(/<\/pre>/g) || []).length));
}

console.log('\n[G] state survives a restart');
{
  const written = JSON.parse(fs.readFileSync(cfg.config.sessionsFile, 'utf8'));
  check('sessions persisted to disk', Object.keys(written).length >= 3, Object.keys(written).join(' '));
  check('stranger never acquired a persisted session', !written[`p:${STRANGER}`]?.claudeSessionId);
  check('state file is not group/world readable',
    (fs.statSync(cfg.config.sessionsFile).mode & 0o077) === 0);
  const chats = JSON.parse(fs.readFileSync(cfg.config.chatsFile, 'utf8'));
  check('group chat recorded with its title once addressed', chats[GROUP]?.title === 'Home Ops');
}

fs.rmSync(DATA, { recursive: true, force: true });
fs.rmSync(WORK, { recursive: true, force: true });

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} passed, ${fail} failed`);
if (failures.length) console.log('  failed: ' + failures.join(', '));
process.exit(fail === 0 ? 0 : 1);
