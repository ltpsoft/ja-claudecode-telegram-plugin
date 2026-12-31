#!/usr/bin/env bash
# Rebuild the bridge on a new machine from a backup-state.sh archive.
#
#   ./deploy/restore-state.sh ~/backups/ja-claudecode-telegram-20261109-*.tar.gz [--dry] [--yes]
#
# Assumes the box already has: node >= 20, this repo cloned, deps installed, and
#   npm i -g @anthropic-ai/claude-code
# It does NOT install those, because a restore onto a half-provisioned host is
# how you end up blaming the archive for a missing binary.
set -euo pipefail

ARCHIVE="${1:?usage: restore-state.sh <archive.tar.gz> [--dry] [--yes]}"
shift || true
DRY=0; YES=0
for a in "$@"; do case "$a" in --dry) DRY=1;; --yes) YES=1;; *) echo "unknown arg $a" >&2; exit 2;; esac; done

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
tar -xzf "$ARCHIVE" -C "$TMP"
S="$TMP/state"
[ -d "$S" ] || { echo "✗ archive has no state/ directory — wrong format?" >&2; exit 1; }

echo "=== archive contents ==="
[ -f "$S/MANIFEST" ] && cat "$S/MANIFEST"
echo

# --- preconditions we can actually check ---
problems=()
command -v node >/dev/null || problems+=("node not installed")
[ -x "$HOME/.npm-global/bin/claude" ] || command -v claude >/dev/null || \
  problems+=("claude CLI missing: npm i -g @anthropic-ai/claude-code")
[ -d "$REPO/src" ] || problems+=("repo not populated at $REPO")
[ -f "$REPO/node_modules/.package-lock.json" ] || problems+=("deps missing: run npm ci")
if [ ${#problems[@]} -gt 0 ]; then
  echo "✗ host not ready:"; for p in "${problems[@]}"; do echo "    • $p"; done
  exit 1
fi
echo "✓ host looks ready"

plan() {
  local src="$1" dst="$2" mode="$3"
  [ -e "$src" ] || return 0
  if [ -e "$dst" ]; then echo "  ↻ $dst exists — will keep as $dst.pre-restore.$(basename "$ARCHIVE" .tar.gz)"; fi
  echo "  → $(basename "$src") → $dst ($mode)"
}

echo
echo "=== restore plan ==="
plan "$S/env"                    "$REPO/.env"                   "0600"
plan "$S/claude-settings.json"   "$HOME/.claude/settings.json"  "0600"
plan "$S/claude-json"            "$HOME/.claude.json"           "0600"
plan "$S/data"                   "$REPO/data"                   "dir"
if [ -d "$S/projects" ]; then
  echo "  → projects/ → $HOME/.claude/projects ($(find "$S/projects" -type f | wc -l) transcript(s))"
fi

if [ "$DRY" = 1 ]; then echo; echo "(dry run — nothing written)"; exit 0; fi
if [ "$YES" != 1 ]; then
  printf '\nOverwrite the above paths? [y/N] '; read -r r; [ "$r" = y ] || [ "$r" = Y ] || { echo aborted; exit 1; }
fi

stamp=$(basename "$ARCHIVE" .tar.gz)
place() { # src dst mode
  local src="$1" dst="$2" mode="$3"
  [ -e "$src" ] || return 0
  if [ -e "$dst" ]; then mv "$dst" "$dst.pre-restore.$stamp"; echo "  saved old $dst → $dst.pre-restore.$stamp"; fi
  mkdir -p "$(dirname "$dst")"
  cp -a "$src" "$dst"
  [ "$mode" = dir ] || chmod "$mode" "$dst"
  echo "  restored $dst"
}

place "$S/env"                  "$REPO/.env"                  600
place "$S/claude-settings.json" "$HOME/.claude/settings.json" 600
place "$S/claude-json"          "$HOME/.claude.json"          600
place "$S/data"                 "$REPO/data"                  dir
if [ -d "$S/projects" ]; then
  mkdir -p "$HOME/.claude/projects"
  cp -a "$S/projects/." "$HOME/.claude/projects/"
  echo "  merged transcripts into ~/.claude/projects"
fi

echo
echo "=== verify on the new host ==="
cd "$REPO"
node -e "import('./src/config.js').then(m=>{const p=m.assertUsable();console.log(p.length?('✗ '+p.join('; ')):'✓ config usable');})"
if node scripts/telegram-reachability.mjs --real; then
  echo "✓ bot reachable with the restored token"
else
  echo "✗ token probe failed — do NOT start two pollers on one token to work around this"
  exit 1
fi
echo
echo "Next:  npm run selftest -- quick     # transport layer"
echo "       ./deploy/install.sh           # start the service"
echo "Note:  a restored token must not be polled by two hosts at once (Telegram 409)."
echo "       Stop the old instance first, or give the standby its own bot."
