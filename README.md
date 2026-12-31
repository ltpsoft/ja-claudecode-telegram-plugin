# ja-claudecode-telegram-plugin

Telegram bridge for **Claude Code**, with a separate isolated session per Telegram
user/chat. Sibling of [`ja-opencode-telegram`](../ja-opencode-telegram) — same shape,
different agent, and genuinely multi-user instead of single-owner.

Model backend is **Alibaba Bailian / Model Studio** (Qwen) through its
Anthropic-compatible endpoint, not the Anthropic API.

Status: engine verified end-to-end against the live endpoint, Telegram transport
verified, **waiting only for a bot token** — see *Bring it up*.

---

## How it works

```
Telegram update (long poll, grammy)
    └─ auth gate: TELEGRAM_ALLOWED_USER_IDS / _CHAT_IDS
         └─ session key       p:<chatId>            private chat
                              g:<chatId>:<userId>   each human in a group, separate
         └─ per-key FIFO queue  +  global MAX_PARALLEL_RUNS slots
              └─ spawn: claude -p <prompt> --output-format stream-json --resume <that key's session>
                        cwd = <that key's working directory>
                   └─ ~/.claude/settings.json ──> ANTHROPIC_BASE_URL = Bailian /apps/anthropic
                                                 ANTHROPIC_AUTH_TOKEN = Coding Plan key
```

Progress is delivered by editing one message as tool calls stream in; the final
answer replaces it. No webhook, so this box needs no public address.

Prompts are dispatched **fire-and-forget** from the update handler. grammy awaits
each update in sequence, so blocking inside a handler would freeze `getUpdates`
for every other chat for the length of the run — and `/stop` would queue behind
the very run it is meant to kill. Per-chat ordering is preserved by the FIFO in
`enqueue()`; cross-chat parallelism is capped by `MAX_PARALLEL_RUNS`.

### Why shell out to the `claude` CLI instead of calling the API

1. **The credential is a Coding Plan key** (`sk-sp-…`). Model Studio's terms allow
   those inside AI coding tools; Claude Code is one. A bespoke app calling
   `/apps/anthropic` directly is the "custom application" case they disallow.
2. The CLI already does the hard parts — transcript storage, `--resume`, tool
   execution, edits, permissions. Reimplementing those against a chat transport
   is how you end up with a worse Claude Code.

### Provider config

The key is **not** in this repo. It lives in `~/.claude/settings.json`, so the bot
and your interactive `claude` always agree:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
    "ANTHROPIC_AUTH_TOKEN": "sk-sp-…",
    "ANTHROPIC_MODEL": "qwen3.8-max",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "qwen3.8-max",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "qwen3.8-flash",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "qwen3.6-flash",
    "CLAUDE_CODE_SUBAGENT_MODEL": "auto",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "262144"
  },
  "permissions": { "defaultMode": "bypassPermissions" }
}
```

Details that bite:

* Base URL must **not** end in `/v1` — Claude Code appends it. (opencode's entry
  in `~/.config/opencode/opencode.json` *does* carry `/v1`; they are not the same
  convention. Copying that string here gives you 404s.)
* `hasCompletedOnboarding: true` in `~/.claude.json`, or Claude Code opens by
  demanding an Anthropic login and the bot never runs.
* Use `ANTHROPIC_AUTH_TOKEN`, not `ANTHROPIC_API_KEY`.
* Model names pass through unvalidated; Claude Code logs
  `[claude-code:unrecognized_model]` for `qwen3.8-max` and still works. That line
  is cosmetic — `GET /v1/models` isn't served, so its catalogue check fails.
* To move to real Anthropic later: swap `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`
  in that one file. Nothing in this repo changes.

---

## Two host-specific landmines (already handled — don't remove them)

**1. IPv6 to `api.telegram.org` is dead on this VM.** grammy uses global `fetch`,
which fails here in ~280 ms. Measured:

| invocation | result |
|---|---|
| `node` defaults | ❌ `fetch failed` (281 ms) |
| `node --dns-result-order=ipv4first` | ❌ `fetch failed` (273 ms) — **the CLI flag is not enough** |
| `dns order ipv4first` + `autoSelectFamily=false` | ✅ Telegram answers (1130 ms) |

`src/net.js` does both calls and `index.js` runs it before the first request.
`ja-opencode-telegram` solves the same problem with `https.Agent({family: 4})`;
this is the fetch-era equivalent. Verify with `npm run check:telegram`.

**2. One token, one poller.** If two processes `getUpdates` the same token,
Telegram returns `409 Conflict: terminated by other getUpdates request` and the
other bridge goes dark. Your login shell **exports** `TELEGRAM_BOT_TOKEN`
belonging to the opencode bridge, and dotenv convention would have inherited it.
So `src/config.js` treats `.env` as authoritative and refuses to fall back to the
ambient value (unless you set `ALLOW_AMBIENT_TOKEN=true`), `assertUsable()` fails
when it's missing, and `deploy/install.sh` compares your token against the other
bots' env files before starting anything.

---

## Bring it up

### 1. Create the bot (only you can do this)

In Telegram, message **@BotFather**:

```
/newbot
name:       Claude Code
username:   something_unique_bot     # must end in "bot"
```

BotFather replies with a token like `1234567890:AAH…laceholder` — that is
`TELEGRAM_BOT_TOKEN`. It must be a **new** bot; do not reuse the opencode one.

You do **not** need a second Telegram account. One account may own many bots, and
a bot is not a user: separate token = separate identity, separate session store,
no polling conflict. (A second account is only needed if you want the bot to see
chats it can't join.)

If it will live in a group, also send BotFather `/setprivacy` → **Disable**,
otherwise the bot only receives @mentions and replies — which is exactly what
`REQUIRE_MENTION_IN_GROUPS` wants anyway.

### 2. Configure

```bash
cd ~/1-Projects/ja-claudecode-telegram-plugin
cp .env.example .env && chmod 600 .env
$EDITOR .env                  # TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_IDS
npm ci
npm run check:config
```

Your Telegram user id goes in `TELEGRAM_ALLOWED_USER_IDS` (see `.env.example`).
For another person: have them message the bot — it refuses and prints their id,
which you then add to `TELEGRAM_ALLOWED_USER_IDS` and restart.

### 3. Verify before it ever talks to Telegram

```bash
npm run check:telegram            # transport + token
npm run selftest                  # chunker, Claude+Bailian, tool exec, session isolation, timeout kill
npm run selftest -- quick         # chunker only, no model calls
npm run sim                       # whole bot layer vs a fake Telegram (live Claude, ~4 min)
```

`npm run sim` (scripts/bot-sim.mjs) is the one that tests *multi-user behaviour*
without a token: it injects updates into the real grammy middleware stack through
a fake `client.fetch`, so the auth gate, session-key derivation, group mention
gating, `/cd` allowlist, command routing, chunking and `/stop`-during-a-run are
all exercised, with the real Claude engine behind them.

Currently green: **19/19 selftest, 36/36 sim.** Covered by those numbers:

| guarantee | how |
|---|---|
| strangers get refused and learn their id | fake Telegram, no engine call |
| two users cannot recall each other's context | live Claude, different `--resume` ids |
| group members are isolated | key `g:<chat>:<user>` asserted |
| `/cd` cannot escape the allowlist | `/cd /etc` refused and cwd unchanged |
| `/stop` works *while* Claude is running | run in flight, killed, reported stopped |
| a hung Claude cannot hold a slot | `CLAUDE_TIMEOUT_MS` kill verified at 4.0 s |
| long answers split instead of 400ing | 20 code blocks survive as 20, `<pre>` balanced |

What is still **not** covered: real Telegram rate limits, photo/document captions,
callback buttons, and multi-instance failover.

### 4. Run

Foreground: `npm start`

Service:

```bash
./deploy/install.sh
journalctl --user -fu ja-claudecode-telegram
```

The unit is a **user** service (`WantedBy=default.target`), matching how
`ja-opencode-telegram.service` runs here; `loginctl show-user <user> -p Linger` is
already `yes`, so it survives logout. Budget `MemoryMax=4G` because spawned
`claude` children live in the service's cgroup.

---

## Multi-user model

State is keyed by the *session key*, and everything hangs off that key: the Claude
`--resume` id, the working directory, the model override, the turn counter.
Persisted in `data/sessions.json` (0600, atomic tmp+rename).

| context | key | effect |
|---|---|---|
| private chat | `p:<chatId>` | one session per person (Telegram chat id == their user id) |
| group, `PER_USER_IN_GROUPS=true` | `g:<chatId>:<userId>` | each member their own context **and** their own `/cd` |
| group, `false` | `g:<chatId>` | the group shares one conversation |

Self-test proves the part that matters: two keys each store a different secret,
and on resume neither can recall the other's (`ZEPHYR-7712` vs `KOBOLD-3391`).

This is the actual fix for the limitation found in the existing bridge, where
`settings.json` keeps a single global `currentProject` (`id: "global"`,
`worktree: "/"`) and `dist/config.js` reads a singular `TELEGRAM_ALLOWED_USER_ID`.

**Caveat worth stating plainly:** per-user sessions isolate *conversation* and
*working directory*, but every session runs as the same OS user. Alice in
`~/project-a` can `cd /home/you/project-b` if `ALLOWED_CWD_PREFIXES` lets her, and
`/chats` reveals who else is talking to the bot. For a genuine second-party setup
you want one service (and one bot token) per person, each with its own Unix user.
`ALLOWED_CWD_PREFIXES` is the boundary that actually means something here — set it.

---

## Commands

| | |
|---|---|
| `/start`, `/help` | intro + backend in use |
| `/id` | your user id, this chat id, your session key |
| `/new` | fresh session (keeps cwd) |
| `/status` | session id, cwd, model, backend, slot usage, uptime, rss |
| `/cd <path>` | move this session's working dir (resets session — transcripts are per-directory) |
| `/model <name>` | override model for this session |
| `/stop` | kill the in-flight `claude` |
| `/chats` | known chats + active sessions (first allowed user only) |

Any other text goes to Claude. `~` expands in `/cd`.

---

## Files

```
src/config.js   env parsing, .env-wins rule, assertUsable()
src/net.js      the IPv4 pin (read the comment before deleting anything)
src/engine.js   claude spawn, stream-json parse, per-key FIFO, global slots, abort
src/store.js    sessions.json / chats.json, atomic writes
src/format.js   markdown -> Telegram HTML, 4096 chunking that never splits a <pre>
src/bot.js      auth gate, commands, prompt flow, progress edits, delivery
src/index.js    boot: net pin, config gate, getMe, safety banner, polling, shutdown
scripts/        engine-selftest.mjs (engine + transport), bot-sim.mjs (bot layer),
              telegram-reachability.mjs (can this host reach Telegram at all?)
deploy/         ja-claudecode-telegram.service, install.sh,
              backup-state.sh + restore-state.sh + ja-claudecode-backup.{service,timer}
```

---

## Troubleshooting

| symptom | cause / fix |
|---|---|
| `HttpError: Network request for 'x' failed` | IPv6 hole. `npm run check:telegram`; don't unset `TELEGRAM_FORCE_IPV4` |
| `409 Conflict: terminated by other getUpdates` | token shared with another bridge. New bot, or stop the other service |
| `401 Unauthorized` on getMe | token typo |
| `Unable to connect to Anthropic services` / login prompt | `hasCompletedOnboarding` missing in `~/.claude.json` |
| `404 … /v1/models` | base URL ended in `/v1`, or wrong plan URL for the key type |
| Claude stalls asking for approval | `permissions.defaultMode` isn't `bypassPermissions` — print mode has no human to answer |
| answer truncated mid-code | check `src/format.js` chunker; `npm run selftest -- quick` |
| `session not found` after `/cd` | expected: transcripts are keyed by directory |
| two users see the same answers | `PER_USER_IN_GROUPS=false`, or they're in the same private chat |
| bench VM: no `node`, disk 98% | that box cannot host this today — see below |

## Redundancy and relocation

The bridge is close to stateless, so it is designed to be rebuildable elsewhere
in minutes rather than carefully guarded in place. Four things are the state:

| what | why it hurts to lose |
|---|---|
| `.env` | only copy of the bot token |
| `data/sessions.json` | which chat maps to which Claude session + cwd |
| `~/.claude/settings.json` | Bailian base URL + Coding Plan key + model map |
| `~/.claude/projects/**/*.jsonl` | the actual transcripts — `--resume` reads these |

```bash
./deploy/backup-state.sh                       # -> ~/backups/*.tar.gz (0600)
./deploy/backup-state.sh --to user@host:/srv/backups
./deploy/restore-state.sh <archive> --dry      # shows plan, checks host readiness
./deploy/restore-state.sh <archive> --yes
```

Verified, not assumed (2026-11-09): archived a live session, restored onto a clean
HOME, and `claude --resume` on the restored copy recalled the passphrase it had
been given — so transcripts *and* provider config survive a host move. Old copies
are kept as `<file>.pre-restore.<stamp>`; rotation keeps 10 archives.

Timer (defaults to on-box until you point it off-box — an archive next to the
disaster is a ritual object):

```bash
printf 'BACKUP_DEST=user@backup-host:/srv/backups/claude-telegram\n' > .env-backup
cp deploy/ja-claudecode-backup.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now ja-claudecode-backup.timer
```

### Where it should run

Checked on a representative setup: **two QEMU guests on one virtualisation
host** (`systemd-detect-virt=kvm`) — same power supply, same host kernel, same
reboot. **Moving the bot between two guests on the same host therefore buys no
redundancy against a host event**, only against guest-level breakage (config rot,
disk fill, a reimage), and it costs a Node install on the target box.

What actually buys something, cheapest first:

1. **Reproducible state off-box** — done, see above. This is the redundancy that
   pays on day one, because recovery is a `restore-state.sh` away on any box.
2. **A second guest on the same host** — shields the primary guest's config
   churn; still dies with the host.
3. **A genuinely separate physical host** — the one that keeps *an agent*
   reachable when the primary guest is broken. Note a standby needs its **own**
   bot token: one token, one poller. Failover is "point Telegram at the standby
   bot", not automatic.

The real prize in option 3 is not uptime for the bot — it is that an agent
running *outside* the bot's own guest can SSH in and repair the service/opencode
when they are the thing that is broken. While it shares the box it can fix
everything except itself.
