/**
 * Telegram surface.
 *
 * Everything user-visible is here; the Claude plumbing lives in engine.js and
 * the persistence in store.js. Each inbound message is turned into exactly one
 * queued Claude turn for that chat/user's session key.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Bot } from 'grammy';
import { config } from './config.js';
import { getState, setState, resetState, rememberChat, listChats, listSessions } from './store.js';
import { run, enqueue, abort, hasActive, load } from './engine.js';
import { splitForTelegram, escapeHtml as escape } from './format.js';

const startedAt = Date.now();

/* ----------------------------------------------------------------- helpers */

export function sessionKey(ctx) {
  const chatId = String(ctx.chat.id);
  const userId = String(ctx.from.id);
  if (ctx.chat.type === 'private') return `p:${chatId}`;
  return config.perUserInGroups ? `g:${chatId}:${userId}` : `g:${chatId}`;
}

export function isAllowed(ctx) {
  if (config.allowAllUsers) return true;
  const uid = ctx.from ? String(ctx.from.id) : '';
  const cid = ctx.chat ? String(ctx.chat.id) : '';
  return config.allowedUserIds.has(uid) || config.allowedChatIds.has(cid);
}

const isAdmin = (ctx) =>
  config.allowedUserIds.size > 0 && config.allowedUserIds.has(String(ctx.from.id));

const shortId = (sid) => (sid ? String(sid).slice(0, 8) : '—');

/** Which provider are we actually pointed at (read from ~/.claude/settings.json). */
export function backendSummary() {
  try {
    const p = path.join(process.env.HOME || '', '.claude', 'settings.json');
    const env = JSON.parse(fs.readFileSync(p, 'utf8')).env || {};
    const token = env.ANTHROPIC_AUTH_TOKEN || '';
    return {
      baseUrl: env.ANTHROPIC_BASE_URL || '(unset -> api.anthropic.com)',
      model: env.ANTHROPIC_MODEL || '(cli default)',
      key: token ? `${token.slice(0, 6)}…(masked)` : '(none)',
    };
  } catch {
    return { baseUrl: '(unreadable)', model: '?', key: '?' };
  }
}

async function sendOne(api, chatId, html, replyTo) {
  const opts = { parse_mode: 'HTML' };
  if (replyTo) opts.reply_parameters = replyTo;
  try {
    return await api.sendMessage(chatId, html, opts);
  } catch (err) {
    if (!/can't parse|bad entities|unexpected/i.test(err.message)) throw err;
    // A single unparseable construct must not eat the whole answer.
    return api.sendMessage(chatId, html.replace(/<[^>]+>/g, ''), { reply_parameters: replyTo });
  }
}

async function sendChunks(api, chatId, text, replyTo) {
  const chunks = splitForTelegram(text);
  let last = null;
  for (const chunk of chunks) last = await sendOne(api, chatId, chunk, replyTo);
  return last;
}

/** Keep the "typing…" indicator alive while Claude works. */
function keepTyping(api, chatId) {
  const tick = () => api.sendChatAction(chatId, 'typing').catch(() => {});
  tick();
  const h = setInterval(tick, 4500);
  return () => clearInterval(h);
}

const fmtElapsed = (ms) => {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(s % 60).padStart(2, '0')}s`;
};

const HELP = () => {
  const backend = backendSummary();
  return [
    '<b>Claude Code on Telegram</b>',
    `backend ${backend.baseUrl}`,
    `model ${backend.model}`,
    '',
    '<b>Sessions</b>',
    '/new — start a fresh Claude session (context cleared)',
    '/status — session id, working dir, load',
    '/cd &lt;path&gt; — move this session to another directory',
    '/model &lt;name&gt; — switch model for this session',
    '/stop — kill the run in progress',
    '',
    '<b>Identity</b>',
    '/id — your user id and this chat id',
    '/chats — every chat that has talked to me (admin)',
    '',
    'Just send text and it goes to Claude in your working directory.',
    'Tool calls stream into a single edited progress message.',
  ].join('\n');
};

/* -------------------------------------------------------------------- main */

export function createBot(overrides = {}) {
  // `fetch` and `botInfo` are official grammy injection points: scripts/bot-sim.mjs
  // drives the whole middleware stack against a fake Telegram without a token.
  const client = {};
  if (overrides.fetch) client.fetch = overrides.fetch;
  const options = { client };
  if (overrides.botInfo) options.botInfo = overrides.botInfo;
  const bot = new Bot(overrides.token || config.token, options);

  /* ---- auth gate ---- */
  const nagged = new Set();
  bot.use(async (ctx, next) => {
    if (isAllowed(ctx)) return next();

    const uid = ctx.from ? String(ctx.from.id) : 'unknown';
    const cid = ctx.chat ? String(ctx.chat.id) : 'unknown';
    const name = ctx.from?.username ? `@${ctx.from.username}` : (ctx.from?.first_name || 'anon');
    console.warn(`[auth] rejected ${name} user=${uid} chat=${cid}`);

    if (!nagged.has(uid)) {
      nagged.add(uid);
      await ctx.reply(
        `🔒 You are not on the allow-list.\n\n` +
        `your user id: <code>${uid}</code>\nthis chat: <code>${cid}</code>\n\n` +
        `Ask the owner to add that id to TELEGRAM_ALLOWED_USER_IDS and restart the bot.`,
        { parse_mode: 'HTML' },
      ).catch(() => {});
    }
    return undefined;
  });

  /* ---- commands ---- */
  bot.command('start', async (ctx) => {
    rememberChat({
      chatId: ctx.chat.id, type: ctx.chat.type, userId: ctx.from.id,
      userName: ctx.from.username, title: ctx.chat.title,
    });
    await ctx.reply(HELP(), { parse_mode: 'HTML' });
  });

  bot.command('help', async (ctx) => ctx.reply(HELP(), { parse_mode: 'HTML' }));

  bot.command('id', async (ctx) => {
    rememberChat({
      chatId: ctx.chat.id, type: ctx.chat.type, userId: ctx.from.id,
      userName: ctx.from.username, title: ctx.chat.title,
    });
    await ctx.reply(
      `user id  <code>${ctx.from.id}</code>\n` +
      `chat id  <code>${ctx.chat.id}</code> (${ctx.chat.type})\n` +
      `session  <code>${sessionKey(ctx)}</code>`,
      { parse_mode: 'HTML' },
    );
  });

  bot.command('new', async (ctx) => {
    const key = sessionKey(ctx);
    if (hasActive(key)) abort(key, 'reset requested');
    const fresh = resetState(key);
    await ctx.reply(
      `♻️ New session for <code>${key}</code>.\n` +
      `working dir: <code>${escape(fresh.cwd)}</code>`,
      { parse_mode: 'HTML' },
    );
  });

  bot.command('status', async (ctx) => {
    const key = sessionKey(ctx);
    const st = getState(key);
    const backend = backendSummary();
    const l = load();
    const mem = Math.round(process.memoryUsage().rss / 1048576);
    await ctx.reply(
      [
        `session    <code>${escape(key)}</code>`,
        `claude id  <code>${shortId(st.claudeSessionId)}</code> (${st.turns || 0} turns)`,
        `cwd        <code>${escape(st.cwd)}</code>`,
        `model      <code>${escape(st.model || backend.model)}</code>`,
        `backend    <code>${escape(backend.baseUrl)}</code>`,
        `key        <code>${escape(backend.key)}</code>`,
        `busy       ${hasActive(key) ? '▶ running now' : 'idle'}`,
        `global     ${l.running}/${config.maxParallel} slots, ${l.queued} queued`,
        `uptime     ${fmtElapsed(Date.now() - startedAt)}, rss ${mem}MB`,
      ].join('\n'),
      { parse_mode: 'HTML' },
    );
  });

  bot.command('cd', async (ctx) => {
    const key = sessionKey(ctx);
    const arg = (ctx.match || '').toString().trim();
    if (!arg) {
      const st = getState(key);
      return ctx.reply(`current cwd:\n<code>${escape(st.cwd)}</code>`, { parse_mode: 'HTML' });
    }
    const target = path.resolve(arg.replace(/^~/, process.env.HOME || ''));
    if (config.cwdPrefixAllowlist.length &&
        !config.cwdPrefixAllowlist.some((p) => target === p || target.startsWith(p + path.sep))) {
      return ctx.reply(
        `⛔ <code>${escape(target)}</code> is outside the allowed roots:\n` +
        config.cwdPrefixAllowlist.map((p) => `• <code>${escape(p)}</code>`).join('\n'),
        { parse_mode: 'HTML' },
      );
    }
    let st;
    try {
      const stat = fs.statSync(target);
      if (!stat.isDirectory()) throw new Error('not a directory');
      st = setState(key, { cwd: target, claudeSessionId: null, turns: 0 });
    } catch (err) {
      return ctx.reply(`❌ ${escape(err.message)}`, { parse_mode: 'HTML' });
    }
    await ctx.reply(
      `📁 cwd → <code>${escape(st.cwd)}</code>\n` +
      `Claude transcripts are per-directory, so the session was reset.`,
      { parse_mode: 'HTML' },
    );
  });

  bot.command('model', async (ctx) => {
    const key = sessionKey(ctx);
    const arg = (ctx.match || '').toString().trim();
    if (!arg) {
      return ctx.reply(`current model: <code>${escape(getState(key).model || '(settings default)')}</code>`,
        { parse_mode: 'HTML' });
    }
    const st = setState(key, { model: arg, claudeSessionId: null, turns: 0 });
    await ctx.reply(
      `🧠 model → <code>${escape(st.model)}</code> (new session)\n` +
      `the endpoint must actually serve that name, or Claude will error.`,
      { parse_mode: 'HTML' },
    );
  });

  bot.command('stop', async (ctx) => {
    const key = sessionKey(ctx);
    await ctx.reply(abort(key, 'stopped by /stop') ? '🛑 stopping…' : 'nothing running for this session.');
  });

  bot.command('chats', async (ctx) => {
    if (!isAdmin(ctx)) return ctx.reply('admin only.');
    const rows = listChats().slice(0, 20).map((c) =>
      `${c.type} · <code>${c.id}</code> ${escape(c.title || c.userName || '')} · last ${c.lastSeen?.slice(0, 16) || '?'}`,
    );
    const sess = listSessions().filter((s) => s.claudeSessionId)
      .map((s) => `<code>${escape(s.key)}</code> → ${shortId(s.claudeSessionId)} in ${escape(path.basename(s.cwd))}`);
    await ctx.reply(
      [`<b>chats</b>`, ...(rows.length ? rows : ['(none)']), '', '<b>sessions</b>',
       ...(sess.length ? sess : ['(none)'])].join('\n'),
      { parse_mode: 'HTML' },
    );
  });

  /* ---- everything else is a prompt ---- */
  bot.on('message', async (ctx) => {
    if (ctx.chat.type === 'private' && ctx.message.text?.startsWith('/')) {
      return ctx.reply(`unknown command ${ctx.message.text.split(' ')[0]} — try /help`);
    }

    const text = ctx.message.text || ctx.message.caption;
    if (!text?.trim()) {
      return ctx.reply('I only take text for now (photos/files are not forwarded to Claude).');
    }

    // Group etiquette: don't let Claude answer every line of a group chat.
    if (ctx.chat.type !== 'private' && config.requireMentionInGroups) {
      const botName = (ctx.me?.username || '').toLowerCase();
      const mentioned = botName && ctx.message.entities?.some(
        (e) => e.type === 'mention' &&
          ctx.message.text.slice(e.offset, e.offset + e.length).toLowerCase() === `@${botName}`,
      );
      const repliedToBot = ctx.message.reply_to_message?.from?.username?.toLowerCase() === botName;
      const lowered = text.toLowerCase();
      const triggered = config.groupTriggers.some((w) => lowered.includes(w));
      if (!(mentioned || repliedToBot || triggered)) return undefined;
    }

    rememberChat({
      chatId: ctx.chat.id, type: ctx.chat.type, userId: ctx.from.id,
      userName: ctx.from.username, title: ctx.chat.title,
    });

    const key = sessionKey(ctx);

    // Fire-and-forget. grammy's poll loop does `await handleUpdate()` for every
    // update in sequence (bot.js:191 handleUpdates), so awaiting a 2-minute
    // Claude run here would stall getUpdates for everyone: other chats go dark,
    // and /stop — the whole reason to have a kill switch — would queue behind
    // the run it is trying to kill. Ordering per chat is still guaranteed, by
    // the per-key FIFO inside enqueue().
    enqueue(key, () => handlePrompt(ctx, key, text.trim())).catch((err) => {
      console.error('[queue] unexpected failure', key, err?.message ?? err);
    });
    return undefined;
  });

  bot.on('edited_message', async () => undefined);

  return bot;
}

async function handlePrompt(ctx, key, prompt) {
  const st = getState(key);
  const api = ctx.api;
  const chatId = ctx.chat.id;
  const stopTyping = keepTyping(api, chatId);

  if (!fs.existsSync(st.cwd)) {
    stopTyping();
    return sendChunks(api, chatId, `❌ working directory is gone: <code>${escape(st.cwd)}</code>\nuse /cd &lt;path&gt; to point me somewhere real.`);
  }

  let progressId = null;
  const toolTrail = [];
  let lastPaint = 0;
  let paintTimer = null;

  const paint = async (text, force = false) => {
    const now = Date.now();
    if (!force && now - lastPaint < config.progressThrottleMs) return;
    lastPaint = now;
    try {
      if (progressId === null) {
        const sent = await api.sendMessage(chatId, text, { parse_mode: 'HTML' });
        progressId = sent.message_id;
      } else {
        await api.editMessageText(chatId, progressId, text, { parse_mode: 'HTML' });
      }
    } catch (err) {
      if (!/message is not modified/i.test(err.message)) console.error('[progress]', err.message);
    }
  };

  // Don't show a spinner for a two-second answer: arm it, fire after 900ms.
  paintTimer = setTimeout(() => {
    paint(`⏳ <code>${escape(key)}</code> · thinking…`, true);
  }, 900);

  const onEvent = (ev) => {
    if (!config.showToolCalls) return;
    if (ev.kind === 'tool') {
      toolTrail.push(`${ev.name}${ev.detail ? ` · ${ev.detail}` : ''}`);
      if (toolTrail.length > 4) toolTrail.shift();
      clearTimeout(paintTimer);
      const head = `⚙️ <code>${escape(key)}</code> · ${ev.n} tool call${ev.n > 1 ? 's' : ''}`;
      paint(`${head}\n${toolTrail.map((t) => `  ▸ ${escape(t)}`).join('\n')}`);
    } else if (ev.kind === 'notice') {
      clearTimeout(paintTimer);
      paint(`ℹ️ ${escape(ev.text)}`, true);
    }
  };

  try {
    const res = await run({
      key,
      prompt,
      cwd: st.cwd,
      resume: st.claudeSessionId,
      model: st.model,
      onEvent,
    });

    setState(key, {
      claudeSessionId: res.sessionId || st.claudeSessionId,
      turns: (st.turns || 0) + 1,
    });

    clearTimeout(paintTimer);
    const status = res.killed ? '🛑 stopped' : res.isError ? '⚠️ error' : '✅ done';
    const note = `${status} · session <code>${shortId(res.sessionId)}</code> · ${res.toolCalls} tool call(s)`;
    const body = res.text?.trim() || (res.isError ? 'Claude returned nothing.' : '(no output)');
    const chunks = splitForTelegram(`${body}\n\n———\n${note}`);

    // One-part answer -> rewrite the progress bubble in place (no thread spam).
    if (progressId !== null && chunks.length === 1) {
      try {
        await api.editMessageText(chatId, progressId, chunks[0], { parse_mode: 'HTML' });
        return res;
      } catch { /* fall through and just send it */ }
    } else if (progressId !== null) {
      // Multi-part -> collapse the bubble to the status line, then stream the parts.
      await api.editMessageText(chatId, progressId, note, { parse_mode: 'HTML' }).catch(() => {});
    }

    const replyTo = ctx.message?.message_id
      ? { chat_id: ctx.chat.id, message_id: ctx.message.message_id }
      : undefined;
    for (const chunk of chunks) await sendOne(api, chatId, chunk, replyTo);
    return res;
  } catch (err) {
    clearTimeout(paintTimer);
    console.error('[run] failed', key, err);
    if (progressId !== null) {
      await api.editMessageText(chatId, progressId, `❌ ${escape(err.message)}`, { parse_mode: 'HTML' })
        .catch(() => {});
    } else {
      await sendChunks(api, chatId, `❌ ${escape(err.message)}`);
    }
    return { isError: true, text: err.message };
  } finally {
    stopTyping();
  }
}
