#!/usr/bin/env bash
# Install + start the bridge as a *user* systemd service.
# Refuses to start if the token is already claimed by another bot on this host.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT=ja-claudecode-telegram
USER_UNIT_DIR="$HOME/.config/systemd/user"

say() { printf '\033[1m%s\033[0m %s\n' '•' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$1"; shift; for l in "$@"; do printf '    %s\n' "$l"; done; exit 1; }

[ -f "$REPO/.env" ] || die "no .env" "cp .env.example .env && chmod 600 .env, then set TELEGRAM_BOT_TOKEN"

# --- token sanity, without ever printing it ---
TOKEN=$(sed -nE 's/^TELEGRAM_BOT_TOKEN=//p' "$REPO/.env" | head -1 | tr -d '"\r')
[ -n "$TOKEN" ] || die "TELEGRAM_BOT_TOKEN is empty" "Create a bot with @BotFather and paste the token into $REPO/.env"
echo "$TOKEN" | grep -qE '^[0-9]+:[A-Za-z0-9_-]+$' || die "TELEGRAM_BOT_TOKEN malformed" "expected <botId>:<secret>"
say "token present (${#TOKEN} chars, bot id ${TOKEN%%:*})"

# --- collision check against the existing opencode bridge ---
for OTHER in "$HOME/.config/opencode-telegram-bot/.env" "$HOME/1-Projects/ja-opencode-telegram/.env"; do
  [ -f "$OTHER" ] || continue
  OT=$(sed -nE 's/^TELEGRAM_BOT_TOKEN=//p' "$OTHER" | head -1 | tr -d '"\r')
  if [ -n "$OT" ] && [ "$OT" = "$TOKEN" ]; then
    die "token is already used by another bridge" \
      "same token as $OTHER" \
      "Telegram allows one poller per token: it answers 409 Conflict and" \
      "terminates getUpdates — whichever bot starts last wins and the other goes dark." \
      "Fix: ask @BotFather for a new bot (/newbot) and use that token here."
  fi
  [ -n "$OT" ] && say "distinct from the token in ${OTHER/#$HOME/~} ✓"
done

# --- config gate ---
say "checking config"
cd "$REPO"
node -e "
import('./src/config.js').then(m=>{
  const p=m.assertUsable();
  if(p.length){console.error(p.map(x=>'    '+x).join('\n'));process.exit(1)}
  const d=m.describe();
  console.log('    allowed users :', d.allowedUserIds.join(', ')||'(none)');
  console.log('    default cwd   :', d.defaultCwd);
  console.log('    claude binary :', d.claudeBin);
  console.log('    ipv4 pin      :', d.forceIPv4);
})" || die "configuration not usable"

# --- transport + token probe (getMe only; no polling, so nothing is disturbed) ---
say "probing reachability to api.telegram.org"
node scripts/telegram-reachability.mjs >/dev/null || \
  die "cannot reach api.telegram.org from this host" \
    "IPv6 is dead here — see src/net.js and TELEGRAM_FORCE_IPV4 in .env"
say "validating the token"
node scripts/telegram-reachability.mjs --real || \
  die "Telegram rejected this token" "re-check what you pasted from @BotFather"

# --- install unit ---
mkdir -p "$USER_UNIT_DIR"
sed "s|%h|$HOME|g" "$REPO/deploy/$UNIT.service" > "$USER_UNIT_DIR/$UNIT.service"
say "wrote ${USER_UNIT_DIR#$HOME/}/$UNIT.service"

systemctl --user daemon-reload
systemctl --user enable --now "$UNIT"
sleep 2
systemctl --user --no-pager --full status "$UNIT" | head -12 || true

cat <<EOF

Next:
  systemctl --user status $UNIT
  journalctl --user -fu $UNIT          # live log
  /start                              # send to the bot in Telegram
  npm run selftest                    # engine + isolation re-check

Stop:
  systemctl --user stop $UNIT; systemctl --user disable $UNIT

EOF
