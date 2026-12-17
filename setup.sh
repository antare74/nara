#!/usr/bin/env bash
# Nara - one-step setup (Linux & macOS).
# Run from the repo (./setup.sh) or directly via:
#   curl -fsSL https://raw.githubusercontent.com/antare74/nara/main/setup.sh | bash
set -euo pipefail

SRC="${BASH_SOURCE[0]:-}"
DIR=""
if [ -n "${SRC}" ] && [ -e "${SRC}" ]; then
  DIR="$(cd "$(dirname "${SRC}")" && pwd)"
fi

REPO="antare74/nara"
EXT_ID="bnphldjahaddbdkgffnondpbjfidonha"   # fixed extension ID from manifest.json "key"
HOST="com.agypanel.host"

export PATH="$HOME/.local/bin:$HOME/.gemini/antigravity-cli/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# 1. Use local Rust binary if available (or build if cargo is installed)
if [ -n "${DIR}" ] && [ -f "${DIR}/native-host/Cargo.toml" ]; then
  BIN="${DIR}/native-host/target/release/nara-host"
  if [ ! -x "${BIN}" ] && command -v cargo >/dev/null 2>&1; then
    echo "  -> building nara-host (Rust)..."
    cargo build --release --manifest-path "${DIR}/native-host/Cargo.toml"
  fi
  if [ -x "${BIN}" ]; then
    exec "${BIN}" setup
  fi
fi

# 2. Download official release binary (zero Python / Rust required)
OS="$(uname -s)"
ARCH="$(uname -m)"
ASSET=""
case "${OS}:${ARCH}" in
  Linux:x86_64|Linux:amd64) ASSET="nara-host-linux-x64" ;;
  Darwin:arm64|Darwin:aarch64) ASSET="nara-host-macos-arm64" ;;
  Darwin:x86_64) ASSET="nara-host-macos-x64" ;;
esac

extract_zip() {
  zip_file="$1"
  dest_dir="$2"
  mkdir -p "${dest_dir}"
  if command -v unzip >/dev/null 2>&1; then
    if unzip -oq "${zip_file}" -d "${dest_dir}" >/dev/null 2>&1 && [ -f "${dest_dir}/manifest.json" ]; then
      return 0
    fi
  fi
  if command -v bsdtar >/dev/null 2>&1; then
    if bsdtar -xf "${zip_file}" -C "${dest_dir}" >/dev/null 2>&1 && [ -f "${dest_dir}/manifest.json" ]; then
      return 0
    fi
  fi
  if command -v python3 >/dev/null 2>&1; then
    if python3 -m zipfile -e "${zip_file}" "${dest_dir}" >/dev/null 2>&1 && [ -f "${dest_dir}/manifest.json" ]; then
      return 0
    fi
  fi
  return 1
}

if [ -n "${ASSET}" ]; then
  TMP_BASE="${TMPDIR:-/tmp}"
  TMP_BASE="${TMP_BASE%/}"
  TMP="$(mktemp "${TMP_BASE}/nara-host.XXXXXX")"
  URL="https://github.com/${REPO}/releases/latest/download/${ASSET}"
  echo "  -> downloading ${ASSET}..."
  if curl -fsSL "${URL}" -o "${TMP}" 2>/dev/null && [ -s "${TMP}" ]; then
    chmod +x "${TMP}"
    rc=0
    if [ -r /dev/tty ]; then
      "${TMP}" setup </dev/tty || rc=$?
    else
      "${TMP}" setup || rc=$?
    fi
    rm -f "${TMP}"
    if [ "${rc}" -eq 0 ] && [ -z "${DIR}" ]; then
      EXT_DIR="${HOME}/nara-extension"
      EXT_URL="https://github.com/${REPO}/releases/latest/download/nara-extension.zip"
      if [ ! -f "${EXT_DIR}/manifest.json" ]; then
        ZIP_TMP="$(mktemp "${TMP_BASE}/nara-ext.XXXXXX")"
        echo "  -> downloading Chrome extension into ${EXT_DIR}..."
        if curl -fsSL "${EXT_URL}" -o "${ZIP_TMP}" 2>/dev/null && [ -s "${ZIP_TMP}" ]; then
          if extract_zip "${ZIP_TMP}" "${EXT_DIR}"; then
            echo "  [ok] extension ready at: ${EXT_DIR}"
          else
            echo "  [warn] could not extract Chrome extension automatically (no unzip/bsdtar/python3)."
          fi
        else
          echo "  [warn] could not download Chrome extension archive."
        fi
        rm -f "${ZIP_TMP}"
      fi
      echo ""
      echo "To finish loading Nara in Chrome:"
      echo "  1. Open chrome://extensions"
      if [ -f "${EXT_DIR}/manifest.json" ]; then
        echo "  2. Enable Developer mode (top-right) -> Load unpacked -> select: ${EXT_DIR}"
      else
        echo "  2. Download and unzip: ${EXT_URL}"
        echo "     Then enable Developer mode (top-right) -> Load unpacked -> select the extracted folder"
      fi
      echo "  3. Click the puzzle icon in Chrome toolbar -> Pin Nara -> click Nara icon"
    fi
    exit "${rc}"
  fi
  rm -f "${TMP}"
fi

# 3. Fallback to local Python host when running inside a cloned repo
if [ -z "${DIR}" ] || [ ! -f "${DIR}/host/agy_host.py" ]; then
  echo "Failed to download release binary (${REPO}) and local repo files were not found."
  echo "Clone the repo first: git clone https://github.com/${REPO}.git && cd nara && ./setup.sh"
  exit 1
fi

if ! command -v agy >/dev/null 2>&1; then
  echo "  -> Antigravity CLI (agy) is not installed, installing..."
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  export PATH="$HOME/.local/bin:$HOME/.gemini/antigravity-cli/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
fi
if ! command -v agy >/dev/null 2>&1; then
  echo "Failed to install Antigravity CLI (agy) automatically."
  echo "Install manually in Terminal:"
  echo "  curl -fsSL https://antigravity.google/cli/install.sh | bash"
  echo "Then re-run ./setup.sh"
  exit 1
fi
command -v python3 >/dev/null 2>&1 || { echo "python3 is not installed."; exit 1; }
chmod +x "${DIR}/host/agy_host.py"

MANIFEST=$(python3 -c 'import json,sys; print(json.dumps({"name":sys.argv[1],"description":"agy Panel host","path":sys.argv[2],"type":"stdio","allowed_origins":["chrome-extension://%s/" % sys.argv[3]]}, indent=2))' \
  "${HOST}" "${DIR}/host/agy_host.py" "${EXT_ID}")

n=0
if [ "${OS}" = "Darwin" ]; then
  BASE="$HOME/Library/Application Support"
  BROWSERS=("Google/Chrome" "Google/Chrome Beta" "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge" "Vivaldi")
else
  BASE="$HOME/.config"
  BROWSERS=("google-chrome" "google-chrome-beta" "chromium" "BraveSoftware/Brave-Browser" "microsoft-edge" "vivaldi")
fi

for b in "${BROWSERS[@]}"; do
  [ -d "${BASE}/${b}" ] || continue
  mkdir -p "${BASE}/${b}/NativeMessagingHosts"
  printf '%s\n' "${MANIFEST}" > "${BASE}/${b}/NativeMessagingHosts/${HOST}.json"
  echo "  [ok] native host -> ${b}"; n=$((n+1))
done
if [ "${n}" -eq 0 ]; then
  def="${BROWSERS[0]}"
  mkdir -p "${BASE}/${def}/NativeMessagingHosts"
  printf '%s\n' "${MANIFEST}" > "${BASE}/${def}/NativeMessagingHosts/${HOST}.json"
  echo "  [ok] native host -> ${def} (default)"
fi

agy mcp add browser python3 -I "${DIR}/host/browser_mcp.py" >/dev/null && echo "  [ok] agy CLI can now control Chrome via the browser MCP server"
if agy mcp list 2>/dev/null | grep -q '^chrome .*enabled.*playwright'; then
  agy mcp disable chrome >/dev/null && echo "  [ok] disabled legacy Playwright MCP (browser tools are now provided by Nara)"
fi

if agy login --status >/dev/null 2>&1; then
  echo "  [ok] agy is signed in"
else
  echo "  -> opening Antigravity (agy) sign-in..."
  agy login
fi

cat <<MSG

Setup complete!
If the extension isn't loaded yet: chrome://extensions -> Developer mode -> Load unpacked -> ${DIR}
The Nara panel in Chrome will connect automatically within a few seconds (Alt+G).
MSG
