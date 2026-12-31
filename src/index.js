#!/usr/bin/env node
/**
 * ja-claudecode-telegram-plugin — boot entry.
 *
 * Long polling only (no webhook), so this box needs no public address.
 * Note the "409 conflict" trap: one bot token can have exactly one poller.
 * This must never share a token with another Telegram bridge running elsewhere.
 */
import fs from 'node:fs';
import { config, assertUsable } from './config.js';
import { forceIPv4 } from './net.js';
import { createBot, backendSummary } from './bot.js';
import { abortAll, load } from './engine.js';

function fatal(msg, hint) {
  console.error(`\n✗ ${msg}`);
  if (hint) console.error(`  → ${hint}`);
  process.exit(1);
}

async function main() {
  // Must happen before the first Telegram request — see src/net.js.
  const net = forceIPv4(config.forceIPv4);
  console.log(`[net] dns=${net.dnsOrder} autoSelectFamily=${net.autoSelectFamily}`);

  const problems = assertUsable();
  if (problems.length) {
    console.error('\n✗ configuration not usable:');
    for (const p of problems) console.error(`   • ${p}`);
    console.error('\n   copy .env.example to .env and fill it in, then: npm run check:config\n');
    process.exit(1);
  }

  fs.mkdirSync(config.dataDir, { recursive: true });

  const bot = createBot();
  const me = await bot.api.getMe().catch((err) => {
    const why = /unauthorized/i.test(err.message)
      ? 'bad TELEGRAM_BOT_TOKEN'
      : /409/.test(err.message) ? 'another poller already holds this token (409)' : err.message;
    fatal(`cannot reach Telegram as this bot: ${why}`);
    return null;
  });

  const backend = backendSummary();
  console.log('─'.repeat(62));
  console.log(`  bot        @${me?.username} (id ${me?.id})`);
  console.log(`  backend    ${backend.baseUrl}`);
  console.log(`  model      ${backend.model}   key ${backend.key}`);
  console.log(`  claude     ${config.claudeBin}`);
  console.log(`  default cwd ${config.defaultCwd}`);
  console.log(`  allowed    ${[...config.allowedUserIds].join(', ') || '(chats only)'}` +
    (config.allowAllUsers ? '  [ALLOW_ALL_USERS=true — open to anyone!]' : ''));
  console.log(`  parallel   ${config.maxParallel} slots · timeout ${Math.round(config.timeoutMs / 60000)}min`);
  console.log(`  state      ${config.dataDir}`);
  console.log('─'.repeat(62));

  // Say the quiet part: unattended Claude Code with bypassPermissions can delete
  // anything this user can. Make it visible in every boot log.
  let mode = '(settings.json default)';
  try {
    const s = JSON.parse(fs.readFileSync(
      `${process.env.HOME}/.claude/settings.json`, 'utf8',
    ));
    mode = s.permissions?.defaultMode || mode;
  } catch { /* fine */ }
  if (config.permissionMode) mode = config.permissionMode;
  console.log(`  tools      permission mode: ${mode}` +
    (mode === 'bypassPermissions'
      ? '  ⚠️ no approval gate — Claude can write/delete anywhere this user can'
      : ''));

  bot.catch((err) => {
    console.error('[bot] update failed:', err.error?.message || err.message);
    err.ctx?.reply?.(`❌ internal error: ${String(err.error?.message || err.message).slice(0, 300)}`)
      .catch(() => {});
  });

  const shutdown = async (sig) => {
    console.log(`\n[shutdown] ${sig} — killing ${load().running} run(s)`);
    abortAll(`service stopping (${sig})`);
    await bot.stop().catch(() => {});
    setTimeout(() => process.exit(0), 1200).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await bot.start({
    drop_pending_updates: true,
    allowed_updates: ['message', 'edited_message', 'callback_query'],
  });

  console.log('[bot] polling…');
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
