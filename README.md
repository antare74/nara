# Nara — Antigravity CLI (`agy`) Chrome Side Panel

Chrome MV3 side-panel assistant powered 100% by your local **Antigravity CLI (`agy`)** quota & models — no external backend, no separate GCP API billing.

Nara reads the active tab, clicks, fills forms, edits Google Sheets, captures screenshots, switches models/effort, streams `/usage` quota cards, and keeps your session history synced with `agy` in the terminal.

## Features

- **100% Local-First (`agy acp`)**: Uses your own `agy` login, models, and quota directly over Chrome Native Messaging.
- **Standalone Rust Native Host (`nara-host`)**: Zero runtime dependencies (no Python required) with cross-platform IPC (Unix sockets on Linux/macOS, token-authenticated localhost TCP on Windows).
- **2-Tool Browser MCP (`look` & `act`)**: Fast DOM snapshot + multi-step browser actions in a single round-trip, isolated to the **Nara** Chrome tab group.
- **Mandatory Onboarding Gate**: Detects missing `agy`, missing host, or signed-out state, guides setup in 1 click, and auto-connects silently once ready.
- **Slash Commands & `/usage`**: Built-in context pill, visual quota cards, `/compact`, shortcuts, voice input, and theme customization.

## Architecture

### Component Overview

```mermaid
flowchart LR
  subgraph Chrome["Chrome / Chromium Browser"]
    Panel["panel.html / panel.js\n(Side Panel UI & Setup Gate)"]
    Confirm["confirm.html / confirm.js\n(Focused Permission Popup)"]
    BG["bg.js\n(Service Worker MV3)"]
    Tools["tools.js\n(CDP Debugger + Scripting)"]
    Tab["Tab in 'Nara' Group"]

    Panel <-->|"chrome.runtime.Port"| BG
    Confirm <-->|"chrome.runtime.Port"| BG
    BG --> Tools
    Tools <-->|"chrome.debugger / scripting"| Tab
  end

  subgraph Local["Local Machine (Linux / macOS / Windows)"]
    Host["nara-host (mode: host)\nNative Messaging Host"]
    MCP["nara-host (mode: mcp)\nMCP Server: look & act"]
    ACP["agy acp\n(Antigravity CLI)"]
    Term["agy in Terminal\n(Optional)"]

    BG <-->|"Native Messaging\n4-byte LE JSON stdio"| Host
    Host <-->|"ACP JSON-RPC\nstdio"| ACP
    ACP <-->|"MCP JSON-RPC\nstdio"| MCP
    Term -.->|"MCP JSON-RPC\nstdio"| MCP
    MCP <-->|"Unix Socket (.sock)\nor TCP 127.0.0.1 + Token (.tcp)"| Host
  end

  ACP <-->|"Google / Enterprise SSO\nagy Quota & Models"| Cloud["Antigravity Cloud"]
```

### End-to-End Execution Flow

```mermaid
sequenceDiagram
  actor User
  participant Panel as Side Panel (panel.js)
  participant BG as Service Worker (bg.js)
  participant Popup as Permission Popup (confirm.js)
  participant Host as nara-host (host)
  participant AGY as agy acp
  participant MCP as nara-host (mcp)
  participant Tab as Chrome Tab (tools.js)

  Note over Panel,AGY: 1. Startup & Preflight
  Panel->>BG: connect("panel")
  BG->>Host: connectNative("com.agypanel.host")
  Host->>AGY: check agy & "agy login --status"
  alt Missing agy or not signed in
    Host-->>BG: status (no_agy / need_login)
    BG-->>Panel: conn = blocked (Setup Gate + auto-poll)
  else Ready
    Host->>AGY: spawn "agy acp" & open IPC (.sock / .tcp)
    Host-->>BG: ready (cwd, endpoint)
    BG->>AGY: initialize + session/new
    BG-->>Panel: conn = ready
  end

  Note over User,Tab: 2. Prompt & Browser Action Execution
  User->>Panel: Send prompt (e.g. "Fill form & submit")
  Panel->>BG: send(text, files)
  BG->>Tab: pageContext(activeTab) + add to "Nara" group
  BG->>Host: acp(session/prompt + page context)
  Host->>AGY: JSON-RPC session/prompt

  AGY->>MCP: tools/call ("act", actions)
  MCP->>Host: IPC request (name, args, token?)
  Host->>BG: tool(id, "act", args)

  alt Ask mode & site not trusted yet
    BG->>Panel: site(host, action)
    opt Side panel closed / hidden / Chrome unfocused
      BG->>Popup: windows.create("confirm.html", focused=true)
      User->>Popup: Allow (click or Enter)
      Popup->>BG: site(id, "once" / "always")
    end
  end

  BG->>Tab: runTool via chrome.debugger / scripting
  Tab-->>BG: action result + updated page snapshot
  BG->>Host: tool_result(id, result)
  Host-->>MCP: IPC response
  MCP-->>AGY: JSON-RPC tool result

  AGY-->>Host: session/update (agent_message_chunk)
  Host-->>BG: acp(chunk)
  BG-->>Panel: stream Markdown response /usage card
```

## Quick Setup

### 1. Load the Chrome Extension
1. Download & extract the extension (or clone this repo).
2. Open `chrome://extensions` in Chrome / Brave / Edge / Chromium.
3. Enable **Developer mode** → **Load unpacked** → select this repository folder.
4. Click the **Nara** toolbar icon (or press `Alt+G`).

### 2. Install the Native Host (`nara-host`) & `agy`

#### Windows (No Python required)
- **Easiest:** Download [`nara-host-windows-x64.exe`](https://github.com/antare74/nara/releases/latest/download/nara-host-windows-x64.exe) and **double-click** it.
- **Or via PowerShell:**
  ```powershell
  irm https://raw.githubusercontent.com/antare74/nara/main/setup.ps1 | iex
  ```

#### macOS & Linux
```bash
curl -fsSL https://raw.githubusercontent.com/antare74/nara/main/setup.sh | bash
```

What `nara-host setup` does automatically:
1. Installs `nara-host` into your local bin/AppData directory.
2. Installs **Antigravity CLI (`agy`)** if not already installed.
3. Registers the `com.agypanel.host` Chrome Native Messaging Host manifest/registry entry.
4. Registers the `browser` MCP server with `agy` so terminal `agy` sessions can control Chrome too.
5. Opens `agy login` if you are not signed in yet (supports Google accounts, Google Workspace, and Enterprise SSO).

The Nara side panel checks automatically every few seconds and unlocks as soon as setup finishes.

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

This removes the Chrome/Edge/Brave Native Messaging Host registration, clears `nara-host` and its cache directory, and unregisters the `browser` MCP server from `agy`.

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
  rm -rf ~/.local/bin/nara-host ~/.cache/agy-panel
  ```
- **Linux:**
  ```bash
  rm -f ~/.config/{google-chrome,google-chrome-beta,chromium,BraveSoftware/Brave-Browser,microsoft-edge,vivaldi}/NativeMessagingHosts/com.agypanel.host.json
  agy mcp remove browser || true
  rm -rf ~/.local/bin/nara-host ~/.cache/agy-panel
  ```

### Optional: Sign Out of `agy`
If you also want to sign out your Antigravity CLI session:
```bash
agy logout
```

## Building from Source (Rust)

```bash
cargo build --release --manifest-path native-host/Cargo.toml
./native-host/target/release/nara-host setup
```

> Legacy Python scripts (`host/agy_host.py` and `host/browser_mcp.py`) remain in `host/` as a fallback when running from a cloned repository without Rust/release binaries.

## License

[MIT](LICENSE)
