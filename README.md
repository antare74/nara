# Nara — Antigravity CLI (`agy`) Chrome Side Panel

Chrome MV3 side-panel AI assistant powered 100% by your local **Antigravity CLI (`agy`)** quota & models — no external backend, no separate GCP API billing.

![How Nara Works](docs/how-it-works.gif)

Chrome Side Panel ↔ `nara-host` (Rust) ↔ `agy CLI` (local quota & models).

---

## Installation (2 Steps)

Chrome does not allow terminal scripts to install unpacked extensions automatically, so you run one setup command and load the downloaded extension folder once in Chrome.

### Step 1 — Run Setup (1 Command)
*(Standalone Rust binary — no Python required.)*

- **macOS & Linux:**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/antare74/nara/main/setup.sh | bash
  ```
- **Windows (PowerShell):**
  ```powershell
  irm https://raw.githubusercontent.com/antare74/nara/main/setup.ps1 | iex
  ```
  *(Or download [**`nara-host-windows-x64.exe`**](https://github.com/antare74/nara/releases/latest/download/nara-host-windows-x64.exe) and [**`nara-extension.zip`**](https://github.com/antare74/nara/releases/latest/download/nara-extension.zip) manually. If Windows SmartScreen warns on the unsigned `.exe`, click **More info → Run anyway**.)*

Step 1 automatically:
1. Installs `nara-host` (`~/.local/bin/nara-host` or `%LOCALAPPDATA%\nara\nara-host.exe`).
2. Downloads and extracts the Chrome extension into `~/nara-extension` (macOS/Linux) or `%USERPROFILE%\nara-extension` (Windows).
3. Installs **Antigravity CLI (`agy`)** if not already installed.
4. Registers Chrome Native Messaging Host `com.agypanel.host` and the `browser` MCP server.
5. Opens `agy login` if needed (supports Google personal, Google Workspace, and Enterprise SSO).

### Step 2 — Load the Extension in Chrome (Once)
1. Open `chrome://extensions` in Chrome, Brave, Edge, or Chromium.
2. Turn ON **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `~/nara-extension` (macOS/Linux) or `%USERPROFILE%\nara-extension` (Windows).
   *(Keep this `nara-extension` folder in place — do not delete or move it after loading.)*
4. Click the **Extensions (puzzle 🧩)** icon in Chrome's toolbar → click **Pin (📌)** next to **Nara**, then click the **Nara** icon to open the side panel.

Once loaded, the Nara side panel connects to `nara-host` automatically in a few seconds.

---

## Features

- **100% Local-First (`agy acp`)**: Uses your own `agy` login, models, and quota directly over Chrome Native Messaging.
- **Standalone Rust Native Host (`nara-host`)**: Single small binary with zero Python dependency (Unix sockets on Linux/macOS, token-authenticated localhost TCP on Windows).
- **2-Tool Browser MCP (`look` & `act`)**: Fast DOM snapshot + multi-step browser actions in one round-trip, isolated to the **Nara** tab group.
- **Focused Approval Popup**: Automatically opens a focused permission popup whenever Nara needs approval while the side panel is hidden or Chrome is unfocused.
- **Slash Commands & `/usage`**: Built-in context pill, visual quota cards, `/compact`, shortcuts, voice input, and theme customization.

---

## Uninstall

### 1. Remove the Chrome Extension
Open `chrome://extensions`, find **Nara**, and click **Remove**.

### 2. Remove Native Host & Cache (1 Command)

- **Windows (PowerShell):**
  ```powershell
  & "$env:LOCALAPPDATA\nara\nara-host.exe" uninstall
  ```
- **macOS & Linux:**
  ```bash
  ~/.local/bin/nara-host uninstall
  ```

### Manual Uninstall (if needed)

- **Windows (PowerShell):**
  ```powershell
  "Google\Chrome", "Google\Chrome Beta", "Chromium", "BraveSoftware\Brave-Browser", "Microsoft\Edge", "Vivaldi" | ForEach-Object {
    reg delete "HKCU\Software\$_\NativeMessagingHosts\com.agypanel.host" /f 2>$null
  }
  agy mcp remove browser 2>$null
  Remove-Item -Recurse -Force "$env:LOCALAPPDATA\nara", "$env:LOCALAPPDATA\agy-panel" -ErrorAction SilentlyContinue
  ```
- **macOS:**
  ```bash
  rm -f ~/Library/Application\ Support/{Google/Chrome,Google/Chrome\ Beta,Chromium,BraveSoftware/Brave-Browser,Microsoft\ Edge,Vivaldi}/NativeMessagingHosts/com.agypanel.host.json
  agy mcp remove browser || true
  rm -rf ~/.local/bin/nara-host ~/.cache/agy-panel ~/nara-extension
  ```
- **Linux:**
  ```bash
  rm -f ~/.config/{google-chrome,google-chrome-beta,chromium,BraveSoftware/Brave-Browser,microsoft-edge,vivaldi}/NativeMessagingHosts/com.agypanel.host.json
  agy mcp remove browser || true
  rm -rf ~/.local/bin/nara-host ~/.cache/agy-panel ~/nara-extension
  ```

### Optional: Sign Out of `agy`
```bash
agy logout
```

---

## Troubleshooting & Updating

- **Updating Nara:** Re-run the Step 1 command to update `nara-host` and `~/nara-extension` (or `%USERPROFILE%\nara-extension`), then open `chrome://extensions` and click **↻ Reload** on the **Nara** card.
- **Setup issues / stuck check:** Click **Copy diagnostics** on the Nara setup screen (or check the log paths shown on the screen) to inspect the exact native host and `agy` state.

---

## Building from Source (Rust)

```bash
cargo build --release --manifest-path native-host/Cargo.toml
./native-host/target/release/nara-host setup
```

> Legacy Python scripts (`host/agy_host.py` and `host/browser_mcp.py`) remain in `host/` as a fallback when running from a cloned repository without Rust/release binaries.

## License

[MIT](LICENSE)
