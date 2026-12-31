#!/usr/bin/env node
/**
 * Transport probe. Two different questions, both worth asking:
 *
 *   node scripts/telegram-reachability.mjs            # can this host reach Telegram at all?
 *   node scripts/telegram-reachability.mjs --real     # is MY token valid and unclaimed?
 *
 * With a placeholder token we only care about the failure *class*:
 *   GrammyError  -> bytes reached api.telegram.org, it answered (401/404) => routing OK
 *   HttpError    -> "Network request for ... failed" => DNS/route/IPv6 problem (see src/net.js)
 *
 * --real additionally confirms the token belongs to a live bot and prints which
 * one, so you can eyeball that it is not the opencode bridge's bot.
 */
import { Bot } from 'grammy';
import { forceIPv4 } from '../src/net.js';
import { config } from '../src/config.js';

const wantReal = process.argv.includes('--real');
console.log('[net]', forceIPv4(config.forceIPv4), 'via src/net.js');

const token = wantReal ? config.token : '123456:PLACEHOLDER_NOT_A_REAL_TOKEN';
if (wantReal && !token) {
  console.error('  ✗ --real needs TELEGRAM_BOT_TOKEN in .env');
  process.exit(2);
}

const bot = new Bot(token);
const t0 = Date.now();
try {
  const me = await bot.api.getMe();
  console.log(`  ✅ @${me.username} (id ${me.id}) answered in ${Date.now() - t0}ms`);
  if (!wantReal) console.log('     (unexpected: placeholder token should not authenticate)');
  process.exit(0);
} catch (e) {
  const reached = e.constructor.name === 'GrammyError';
  const code = e.error_code ?? e.message.match(/\((\d{3})/)?.[1];
  if (reached) {
    console.log(`  ✅ transport OK — Telegram answered ${code} in ${Date.now() - t0}ms`);
    if (wantReal) {
      console.log(`  ✗ but this token was rejected (${e.description})`);
      process.exit(1);
    }
    process.exit(0);
  }
  console.log(`  ❌ never reached Telegram in ${Date.now() - t0}ms — ${e.message}`);
  console.log('     This host has dead IPv6 to api.telegram.org; src/net.js should have fixed it.');
  console.log('     Check TELEGRAM_FORCE_IPV4 in .env and whether a proxy/CGNAT is involved.');
  process.exit(1);
}
