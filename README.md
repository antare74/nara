# Nara — Antigravity CLI (`agy`) Chrome Side Panel

Chrome MV3 side-panel AI assistant powered 100% by your local **Antigravity CLI (`agy`)** quota & models — no external backend, no separate GCP API billing.

![How Nara Works](docs/how-it-works.gif)

Chrome Side Panel ↔ `nara-host` (Rust) ↔ `agy CLI` (local quota & models).

---

## Installation (2 Steps)

Chrome does not allow terminal scripts to install unpacked extensions automatically, so you load the extension once in Chrome and run one setup command.

### Step 1 — Load the Extension in Chrome
1. Download [**`nara-extension.zip`**](https://github.com/antare74/nara/releases/latest/download/nara-extension.zip) and unzip it into a folder (e.g. `nara-extension`).
   *(If you run the setup command in Step 2 first, it automatically downloads and extracts it to `~/nara-extension` on macOS/Linux or `%USERPROFILE%\nara-extension` on Windows.)*
2. Open `chrome://extensions` in Chrome, Brave, Edge, or Chromium.
3. Turn ON **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the extracted `nara-extension` folder.
5. Click the **Extensions (puzzle 🧩)** icon in Chrome's toolbar → click **Pin (📌)** next to **Nara**, then click the **Nara** icon to open the side panel.

### Step 2 — Install the Local Bridge (`nara-host`) & `agy`
*(Standalone Rust binary — no Python required.)*

- **macOS & Linux:**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/antare74/nara/main/setup.sh | bash
  ```
- **Windows:**
  Download [**`nara-host-windows-x64.exe`**](https://github.com/antare74/nara/releases/latest/download/nara-host-windows-x64.exe) and **double-click** it, or run in PowerShell:
  ```powershell
  irm https://raw.githubusercontent.com/antare74/nara/main/setup.ps1 | iex
  ```

Step 2 automatically:
1. Installs `nara-host` (`~/.local/bin/nara-host` or `%LOCALAPPDATA%\nara\nara-host.exe`).
2. Installs **Antigravity CLI (`agy`)** if not already installed.
3. Registers Chrome Native Messaging Host `com.agypanel.host` and the `browser` MCP server.
4. Opens `agy login` if needed (supports Google personal, Google Workspace, and Enterprise SSO).

Once Step 2 finishes, the Nara side panel connects automatically in a few seconds.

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

## Building from Source (Rust)

```bash
cargo build --release --manifest-path native-host/Cargo.toml
./native-host/target/release/nara-host setup
```

> Legacy Python scripts (`host/agy_host.py` and `host/browser_mcp.py`) remain in `host/` as a fallback when running from a cloned repository without Rust/release binaries.

## License

[MIT](LICENSE)
