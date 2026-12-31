#!/usr/bin/env bash
# Back up everything that makes this bridge *you*, so it can be rebuilt on any
# Linux box with Node in minutes. The bot process is disposable; these four
# things are not:
#
#   .env                     bot token + allow-list (the only copy of the token)
#   data/                    sessions.json / chats.json  = which chat -> which session/cwd
#   ~/.claude/settings.json  Bailian base URL + Coding Plan key + model map
#   ~/.claude/projects/      the actual conversation transcripts (--resume reads these)
#
# Without the transcripts a restore "works" but every session restarts blank.
#
# Usage:
#   ./deploy/backup-state.sh                      -> ~/backups/ja-claudecode-telegram-<ts>.tar.gz
#   ./deploy/backup-state.sh --to /mnt/nas/cc     -> there
#   ./deploy/backup-state.sh --to user@backup-host:/srv/backups   -> pushed over ssh
#   ./deploy/backup-state.sh --transcript-days 14 --quiet
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${BACKUP_DEST:-${HOME}/backups}"
DAYS=30
QUIET=0

while [ $# -gt 0 ]; do
  case "$1" in
    --to) DEST="$2"; shift 2 ;;
    --transcript-days) DAYS="$2"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

say() { [ "$QUIET" = 1 ] || printf '\033[1m•\033[0m %s\n' "$*"; }
ts=$(date +%Y%m%d-%H%M%S)
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/state"

# --- repo-local state -------------------------------------------------------
[ -f "$REPO/.env" ] && install -m 600 "$REPO/.env" "$STAGE/state/env" \
  && say ".env staged (token included — this archive is secret material)" \
  || say "WARNING: no .env found"
if [ -d "$REPO/data" ]; then
  cp -a "$REPO/data" "$STAGE/state/data"
  say "data/ staged: $(find "$STAGE/state/data" -type f | wc -l) files"
fi

# --- Claude Code config + transcripts --------------------------------------
install -m 600 "$HOME/.claude/settings.json" "$STAGE/state/claude-settings.json" 2>/dev/null \
  && say "~/.claude/settings.json staged" \
  || say "WARNING: ~/.claude/settings.json missing (provider config not captured)"
[ -f "$HOME/.claude.json" ] && install -m 600 "$HOME/.claude.json" "$STAGE/state/claude-json" \
  && say "~/.claude.json staged (onboarding flag)"

if [ -d "$HOME/.claude/projects" ]; then
  mkdir -p "$STAGE/state/projects"
  find "$HOME/.claude/projects" -name '*.jsonl' -mtime "-${DAYS}" -print0 |
    while IFS= read -r -d '' f; do
      rel="${f#"$HOME"/.claude/projects/}"
      # Skip scratch transcripts (/tmp, /var/tmp) — Claude Code encodes the cwd
      # as the directory name, so those read as "-tmp-…".
      case "$rel" in -tmp-*|-var-tmp-*|-private-tmp-*) continue ;; esac
      # The "-tmp-" style names also make argv parsers see a flag; always use --.
      mkdir -p -- "$STAGE/state/projects/$(dirname -- "$rel")"
      cp -a -- "$f" "$STAGE/state/projects/$rel"
    done
  n=$(find "$STAGE/state/projects" -type f 2>/dev/null | wc -l)
  say "transcripts: ${n} session file(s) newer than ${DAYS}d"
  if [ "$n" = 0 ]; then say "WARNING: no transcripts matched (check --transcript-days)"; fi
fi

# --- manifest (no secrets inside) -----------------------------------------
{
  echo "created:  $(date -Is)"
  echo "host:     $(hostname) ($(ip -4 -o addr 2>/dev/null | awk '{print $4}' | paste -sd, -))"
  echo "repo:     $REPO @ $(cd "$REPO" && git rev-parse --short HEAD 2>/dev/null || echo 'no git')"
  echo "claude:   $("${HOME}/.npm-global/bin/claude" --version 2>/dev/null || echo unknown)"
  echo "node:     $(node -v 2>/dev/null || echo none)"
  echo "base_url: $(sed -nE 's/.*"ANTHROPIC_BASE_URL": *"([^"]+)".*/\1/p' "$HOME/.claude/settings.json" 2>/dev/null)"
  echo "tokens:   $(find "$STAGE" -name '*.jsonl' | wc -l) transcripts, $(wc -l < "$STAGE/state/env" 2>/dev/null || echo 0) .env lines"
} > "$STAGE/state/MANIFEST"

ARCHIVE="ja-claudecode-telegram-$ts.tar.gz"
tar -czf "$STAGE/$ARCHIVE" -C "$STAGE" state
chmod 600 "$STAGE/$ARCHIVE"
SIZE=$(du -h "$STAGE/$ARCHIVE" | cut -f1)

if echo "$DEST" | grep -q ':'; then
  say "pushing to $DEST"
  remote_dir="${DEST#*:}"
  timeout 30 ssh -o BatchMode=yes "${DEST%%:*}" "mkdir -p '$remote_dir'" || true
  timeout 300 scp -q "$STAGE/$ARCHIVE" "$DEST/$ARCHIVE" && say "✓ pushed ($SIZE)" || {
    say "push FAILED — keeping local copy"; cp "$STAGE/$ARCHIVE" "$HOME/$ARCHIVE"; exit 1; }
else
  mkdir -p "$DEST"
  mv "$STAGE/$ARCHIVE" "$DEST/$ARCHIVE"
  chmod 600 "$DEST/$ARCHIVE"
  say "✓ wrote $DEST/$ARCHIVE ($SIZE)"
fi

# rotate: keep the newest 10 local archives
if [ -d "$DEST" ]; then
  ls -1t "$DEST"/ja-claudecode-telegram-*.tar.gz 2>/dev/null | tail -n +11 |
    while read -r old; do rm -f "$old"; done
fi
echo "$DEST/$ARCHIVE"
