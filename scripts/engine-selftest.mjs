#!/usr/bin/env node
/**
 * Engine self-test — proves the bridge works WITHOUT a Telegram token.
 *
 * Checks three things that, if broken, would make the bot silently unsafe:
 *   1. Claude Code really is wired to the Bailian endpoint and can execute tools.
 *   2. Two session keys cannot see each other's context (the multi-user promise).
 *   3. Long markdown answers split into Telegram-valid HTML chunks.
 *
 * Usage:  npm run selftest        (4 Claude calls, ~1-2 min, spends quota)
 *         npm run selftest -- quick   (skips the model calls, tests chunking only)
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { run, load } from '../src/engine.js';
import { splitForTelegram } from '../src/format.js';
import { config } from '../src/config.js';

const quick = process.argv.includes('quick');
let pass = 0;
let fail = 0;

function check(name, ok, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  ok ? pass++ : fail++;
  return ok;
}

/* ------------------------------------------------------------------ chunking */
console.log('\n[1] telegram transport');
{
  const md = [
    '# Heading',
    '',
    'Some **bold** and `inline code` and a [link](https://example.com "x").',
    '* item one',
    '  1. numbered',
    '> quoted line',
    '| a | b |',
    '| - | - |',
    '| 1 | 2 |',
    '',
    '```js',
    'const x = 1 < 2 && "<html>";',
    '```',
    '',
    '~~struck~~ and ***both***.',
  ].join('\n');
  const chunks = splitForTelegram(md);
  check('renders without throwing', chunks.length >= 1);
  check('under 4096 per chunk', chunks.every((c) => c.length <= 4096), `max ${Math.max(...chunks.map((c) => c.length))}`);
  check('code fence became <pre>', /<pre><code/.test(chunks.join('')), '');
  check('html in code is escaped', /&lt;html&gt;/.test(chunks.join('')));
  check('no stray markdown asterisks', !/\*\*[^*]+\*\*/.test(chunks.join('')));
  check('balanced <pre> tags',
    (chunks.join('').match(/<pre>/g) || []).length === (chunks.join('').match(/<\/pre>/g) || []).length);

  const block = '```python\n' + 'x'.repeat(500) + '\n```\n\n';
  const huge = 'intro paragraph\n\n' + block.repeat(20) + 'outro';
  const many = splitForTelegram(huge);
  check('huge input splits', many.length > 1 && many.every((c) => c.length <= 4096),
    `${many.length} chunks`);
  check('every chunk re-balances tags',
    many.every((c) => (c.match(/<pre>/g) || []).length === (c.match(/<\/pre>/g) || []).length));
  check('no content is silently dropped',
    many.join('\n\n').replace(/\(\d+\/\d+\)/g, '').split('x'.repeat(500)).length - 1 === 20,
    `${many.join('').split('x'.repeat(500)).length - 1}/20 blocks survived`);
}

/* -------------------------------------------------------------------- engine */
if (!quick) {
  console.log(`\n[2] claude + bailian (${config.claudeBin})`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bridge-'));
  const alice = path.join(base, 'alice');
  const bob = path.join(base, 'bob');
  fs.mkdirSync(alice, { recursive: true });
  fs.mkdirSync(bob, { recursive: true });
  const A = 'ZEPHYR-7712';
  const B = 'KOBOLD-3391';
  const tools = (ev) => (ev.kind === 'tool' ? 1 : 0);

  const r1 = await run({
    key: 'p:1001',
    cwd: alice,
    prompt: `Use the Write tool to create secret.txt in the current directory containing exactly ${A}. Then reply OK.`,
    onEvent: () => {},
  });
  check('turn 1 answered', !r1.isError && /OK/i.test(r1.text), JSON.stringify(r1.text).slice(0, 60));
  check('tool actually executed', r1.toolCalls >= 1 &&
    fs.existsSync(path.join(alice, 'secret.txt')) &&
    fs.readFileSync(path.join(alice, 'secret.txt'), 'utf8').includes(A));
  check('session id captured', Boolean(r1.sessionId), String(r1.sessionId).slice(0, 8));

  const r2 = await run({
    key: 'p:1002',
    cwd: bob,
    prompt: `Use the Write tool to create secret.txt in the current directory containing exactly ${B}. Then reply OK.`,
    onEvent: tools,
  });
  check('second user independent', !r2.isError && r2.sessionId && r2.sessionId !== r1.sessionId,
    `${String(r1.sessionId).slice(0, 4)} vs ${String(r2.sessionId).slice(0, 4)}`);

  const r3 = await run({
    key: 'p:1001',
    cwd: alice,
    resume: r1.sessionId,
    prompt: 'Without using any tools: what code did I earlier ask you to store? Reply with the code only.',
  });
  check('resume remembers its own user', r3.text.includes(A) && !r3.text.includes(B),
    JSON.stringify(r3.text).slice(0, 70));

  const r4 = await run({
    key: 'p:1002',
    cwd: bob,
    resume: r2.sessionId,
    prompt: 'Without using any tools: what code did I earlier ask you to store? Reply with the code only.',
  });
  check('other session cannot leak it', r4.text.includes(B) && !r4.text.includes(A),
    JSON.stringify(r4.text).slice(0, 70));

  const r5 = await run({
    key: 'p:1003',
    cwd: base,
    resume: '00000000-dead-beef-0000-000000000000',
    prompt: 'reply PONG',
  });
  check('dead session id degrades gracefully', r5.resumeFailed || !r5.isError,
    `resumeFailed=${r5.resumeFailed} err=${r5.isError}`);

  // Runaway guard: a hung claude must not hold a concurrency slot forever.
  const savedTimeout = config.timeoutMs;
  config.timeoutMs = 4000;
  const t0 = Date.now();
  const r6 = await run({
    key: 'p:1004',
    cwd: base,
    prompt: 'Use the Bash tool to run the shell command `sleep 90`, then reply SLEPT.',
  });
  const took = Date.now() - t0;
  check('timeout kills a runaway process', r6.isError && /timed out/.test(r6.text), `${took}ms`);
  check('timeout fires near the configured deadline, not after the model finishes',
    took < 25_000 && took > 3000, `${took}ms vs 4000ms budget`);
  config.timeoutMs = savedTimeout;

  const l = load();
  check('slot released after the kill', l.running === 0, JSON.stringify(l));

  fs.rmSync(base, { recursive: true, force: true });
} else {
  console.log('\n[2] skipped (quick mode)');
}

console.log(`\n${fail === 0 ? '✅' : '❌'} ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
