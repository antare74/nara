#!/usr/bin/env bash
# Nara — setup sekali jalan (Linux & macOS).
# Bisa dijalankan dari repo (./setup.sh) atau langsung via:
#   curl -fsSL https://raw.githubusercontent.com/antare74/nara/main/setup.sh | bash
set -euo pipefail

SRC="${BASH_SOURCE[0]:-}"
DIR=""
if [ -n "$SRC" ] && [ -e "$SRC" ]; then
  DIR="$(cd "$(dirname "$SRC")" && pwd)"
fi

REPO="antare74/nara"
EXT_ID="bnphldjahaddbdkgffnondpbjfidonha"   # tetap, dari "key" di manifest.json
HOST="com.agypanel.host"

export PATH="$HOME/.local/bin:$HOME/.gemini/antigravity-cli/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# 1. Pakai binary Rust lokal jika tersedia (atau build jika cargo terpasang)
if [ -n "$DIR" ] && [ -f "$DIR/native-host/Cargo.toml" ]; then
  BIN="$DIR/native-host/target/release/nara-host"
  if [ ! -x "$BIN" ] && command -v cargo >/dev/null 2>&1; then
    echo "  → membangun nara-host (Rust)…"
    cargo build --release --manifest-path "$DIR/native-host/Cargo.toml"
  fi
  if [ -x "$BIN" ]; then
    exec "$BIN" setup
  fi
fi

# 2. Download binary release resmi (tanpa butuh Python / Rust)
OS="$(uname -s)"
ARCH="$(uname -m)"
ASSET=""
case "$OS:$ARCH" in
  Linux:x86_64|Linux:amd64) ASSET="nara-host-linux-x64" ;;
  Darwin:arm64|Darwin:aarch64) ASSET="nara-host-macos-arm64" ;;
  Darwin:x86_64) ASSET="nara-host-macos-x64" ;;
esac

if [ -n "$ASSET" ]; then
  TMP="$(mktemp "${TMPDIR:-/tmp}/nara-host.XXXXXX")"
  URL="https://github.com/$REPO/releases/latest/download/$ASSET"
  echo "  → mengunduh $ASSET…"
  if curl -fsSL "$URL" -o "$TMP" 2>/dev/null && [ -s "$TMP" ]; then
    chmod +x "$TMP"
    "$TMP" setup
    rc=$?
    rm -f "$TMP"
    exit "$rc"
  fi
  rm -f "$TMP"
fi

# 3. Fallback ke host Python lokal jika berjalan di dalam repo
if [ -z "$DIR" ] || [ ! -f "$DIR/host/agy_host.py" ]; then
  echo "Gagal mengunduh binary release ($REPO) dan file repo lokal tidak ditemukan."
  echo "Clone repo dulu: git clone https://github.com/$REPO.git && cd nara && ./setup.sh"
  exit 1
fi

if ! command -v agy >/dev/null 2>&1; then
  echo "  → Antigravity CLI (agy) belum terpasang, memasang…"
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  export PATH="$HOME/.local/bin:$HOME/.gemini/antigravity-cli/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
fi
if ! command -v agy >/dev/null 2>&1; then
  echo "Antigravity CLI (agy) gagal dipasang otomatis."
  echo "Pasang manual lewat terminal:"
  echo "  curl -fsSL https://antigravity.google/cli/install.sh | bash"
  echo "Lalu ulangi ./setup.sh"
  exit 1
fi
command -v python3 >/dev/null 2>&1 || { echo "python3 belum terpasang."; exit 1; }
chmod +x "$DIR/host/agy_host.py"

MANIFEST=$(python3 -c 'import json,sys; print(json.dumps({"name":sys.argv[1],"description":"agy Panel host","path":sys.argv[2],"type":"stdio","allowed_origins":["chrome-extension://%s/" % sys.argv[3]]}, indent=2))' \
  "$HOST" "$DIR/host/agy_host.py" "$EXT_ID")

n=0
if [ "$OS" = "Darwin" ]; then
  BASE="$HOME/Library/Application Support"
  BROWSERS=("Google/Chrome" "Google/Chrome Beta" "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge" "Vivaldi")
else
  BASE="$HOME/.config"
  BROWSERS=("google-chrome" "google-chrome-beta" "chromium" "BraveSoftware/Brave-Browser" "microsoft-edge" "vivaldi")
fi

for b in "${BROWSERS[@]}"; do
  [ -d "$BASE/$b" ] || continue
  mkdir -p "$BASE/$b/NativeMessagingHosts"
  printf '%s\n' "$MANIFEST" > "$BASE/$b/NativeMessagingHosts/$HOST.json"
  echo "  ✓ native host → $b"; n=$((n+1))
done
if [ "$n" -eq 0 ]; then
  def="${BROWSERS[0]}"
  mkdir -p "$BASE/$def/NativeMessagingHosts"
  printf '%s\n' "$MANIFEST" > "$BASE/$def/NativeMessagingHosts/$HOST.json"
  echo "  ✓ native host → $def (default)"
fi

agy mcp add browser python3 -I "$DIR/host/browser_mcp.py" >/dev/null && echo "  ✓ agy di terminal bisa pakai alat browser"
if agy mcp list 2>/dev/null | grep -q '^chrome .*enabled.*playwright'; then
  agy mcp disable chrome >/dev/null && echo "  ✓ MCP Playwright lama dimatiin (alat browser sekarang dari agy Panel)"
fi

if agy login --status >/dev/null 2>&1; then
  echo "  ✓ agy sudah login"
else
  echo "  → membuka login akun Antigravity (agy)…"
  agy login
fi

cat <<MSG

Setup selesai!
Kalau belum load extension: chrome://extensions → Developer mode → Load unpacked → $DIR
Panel Nara di Chrome akan otomatis tersambung dalam beberapa detik (Alt+G buat buka panel).
MSG
