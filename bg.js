import { runTool, activeTab, adopt, targetTab, clearGlow, snapshot, pageContext, normalize, ACTIONS, ALWAYS_ASK } from "./tools.js";

const HOST = "com.agypanel.host";
const SYSTEM = `You are Nara, an assistant in the user's Chrome side panel (powered by agy). You control the browser through the "browser" MCP server with 2 tools: look and act. Goal: complete tasks quickly in as few steps as possible.

RULES:
1. User messages already include the active tab and page summary. Act directly from it; only call look if more context is needed.
2. Only use tabIds from the current message or tool outputs in this session. NEVER reuse tabIds/sheets from memory of other sessions. Safest default: omit tabId.
3. Combine all clear sequential steps into ONE act call. act returns the updated page summary afterward, so no extra look is needed to verify.
4. Fill forms using the fill action with visible labels, and click using button text (no ref required). Example:
   act {actions:[{name:"fill", fields:[{label:"Full name", value:"Alice"}, {label:"Email", value:"alice@example.com"}, {label:"City", value:"Austin"}, {label:"I agree", value:"true"}]}, {name:"click", text:"Submit"}]}
5. Google Sheets: cell values appear in the prompt / look what=sheet (real A1 addresses). Write using {name:"sheet_write", cell:"B3", rows:[["6000000"],["=B3*2"]]} (multi-cell + formulas supported). Do not click cells one by one.
6. If an action fails, read the error and try a different approach (alternate label or ref from look). Do not repeat the same failing call. Avoid screenshots unless layout or visuals matter.
7. Only tabs in the "Nara" tab group can be accessed. Handle alert/confirm dialogs with {name:"dialog", accept:true/false}.

LIMITATIONS: never enter passwords or payment/card/bank details, never make purchases; ask the user to handle those themselves. Ask before irreversible submits/posts/deletions unless explicitly instructed.
Reply concisely in the user's language.`;

// Per-tab panel: only enabled on tabs where the icon/Alt+G was pressed or inside the Nara group.
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  chrome.sidePanel.setOptions({ enabled: false });   // default: mati di semua tab
});
chrome.action.onClicked.addListener((tab) => {
  // Dua-duanya dipanggil tanpa await: sidePanel.open harus masih dalam "gesture" klik user
  chrome.sidePanel.setOptions({ tabId: tab.id, path: "panel.html", enabled: true });
  chrome.sidePanel.open({ tabId: tab.id });
});

let port = null, ready = null, inited = null, mcpCfg = null, sessionId = null, rid = 1, busy = false;
let msgSeq = 0, activeKind = null, activeMsgId = null;
let conn = { state: "checking", reason: null, detail: "" };
let hostStatus = null;
const pending = new Map();      // id JSON-RPC -> resolve
const perms = new Map();        // id permintaan izin agy -> true
const siteAsk = new Map();      // id permintaan izin situs -> resolve
const hidden = new Set();       // toolCallId yang gak perlu ditampilin
const panels = new Set();
const panelState = new Map();   // port -> { visible, focused }
const confirmPorts = new Set();
const pendingPrompts = new Map(); // key -> { kind: "site" | "perm", ... }
let confirmWinId = null;
let history = [];
let cfg = { mode: "ask",   // "ask" (tanya dulu) | "auto" (langsung jalan) | "plan" (bikin rencana dulu)
  model: null, models: [], effort: null, efforts: [], commands: [], usage: null };
const cfgReady = chrome.storage.local.get(["mode", "model", "models", "effort", "efforts"]).then((s) => { cfg = { ...cfg, ...s }; });

function emit(ev, keep = true) {
  if (keep) {
    history.push(ev);
    if (history.length > 1500) history = history.slice(-1500);
  }
  for (const p of panels) p.postMessage(ev);
}
const setBusy = (b) => { busy = b; emit({ type: "busy", busy: b }, false); if (!b) clearGlow(); };
const emitCfg = () => emit({ type: "config", ...cfg, sessionId }, false);
const emitConn = () => emit({ type: "conn", ...conn }, false);
function setConn(next, force = false) {
  const changed = force || conn.state !== next.state || conn.reason !== next.reason || conn.detail !== next.detail;
  conn = next;
  if (changed) emitConn();
}
function updateBadge() {
  const n = pendingPrompts.size;
  chrome.action.setBadgeText({ text: n > 0 ? "!" : "" }).catch(() => {});
  if (n > 0) chrome.action.setBadgeBackgroundColor({ color: "#e3a21a" }).catch(() => {});
}
async function isPanelInView() {
  const hasVisible = [...panelState.values()].some((s) => s.visible);
  if (!hasVisible) return false;
  const win = await chrome.windows.getLastFocused().catch(() => null);
  return Boolean(win?.focused);
}
function pushConfirmPrompt() {
  const next = pendingPrompts.values().next().value || null;
  for (const cp of confirmPorts) cp.postMessage({ type: "prompt", prompt: next });
  if (!next && confirmWinId != null) {
    const id = confirmWinId;
    confirmWinId = null;
    chrome.windows.remove(id).catch(() => {});
  }
}
async function notifyPrompt(key, promptObj) {
  pendingPrompts.set(key, promptObj);
  updateBadge();
  pushConfirmPrompt();
  if (await isPanelInView()) return;

  if (confirmWinId != null) {
    const focused = await chrome.windows.update(confirmWinId, { focused: true }).then(() => true, () => false);
    if (focused) return;
    confirmWinId = null;
  }

  const w = 420, h = 300;
  const lastWin = await chrome.windows.getLastFocused().catch(() => null);
  const pos = (lastWin && lastWin.width && lastWin.height)
    ? {
      left: Math.round((lastWin.left || 0) + Math.max(0, (lastWin.width - w) / 2)),
      top: Math.round((lastWin.top || 0) + Math.max(0, (lastWin.height - h) / 2)),
    }
    : {};
  const created = await chrome.windows.create({
    url: chrome.runtime.getURL("confirm.html"),
    type: "popup",
    focused: true,
    width: w,
    height: h,
    ...pos,
  }).catch(() => null);
  confirmWinId = created?.id ?? null;
}
function clearPrompt(key) {
  pendingPrompts.delete(key);
  updateBadge();
  pushConfirmPrompt();
}
function resolvePerm(id, optionId) {
  const opts = perms.get(id);
  if (!opts) return;
  perms.delete(id);
  const opt = opts.find((o) => o.optionId === optionId);
  send({ jsonrpc: "2.0", id, result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } } });
  emit({ type: "perm_done", id, label: opt?.name || (optionId ? "Allowed" : "Denied") });
  clearPrompt("p" + id);
}
function resolveSite(id, choice) {
  const resolve = siteAsk.get(id);
  if (!resolve) return;
  siteAsk.delete(id);
  resolve(choice || "deny");
  clearPrompt(id);
}
chrome.windows.onRemoved.addListener((winId) => {
  if (winId !== confirmWinId) return;
  confirmWinId = null;
  const hasVisible = [...panelState.values()].some((s) => s.visible);
  if (!hasVisible) {
    for (const id of [...siteAsk.keys()]) resolveSite(id, "deny");
    for (const id of [...perms.keys()]) resolvePerm(id, null);
  }
});
function resetActiveMsg() { activeKind = null; activeMsgId = null; }
function chunkId(u, kind) {
  if (u.messageId) {
    activeKind = kind;
    activeMsgId = u.messageId;
    return u.messageId;
  }
  if (activeKind !== kind || !activeMsgId) {
    activeKind = kind;
    activeMsgId = `${kind}_${++msgSeq}`;
  }
  return activeMsgId;
}

function withTimeout(promise, ms, label) {
  let id;
  return Promise.race([
    promise,
    new Promise((_, reject) => { id = setTimeout(() => reject(new Error(label)), ms); }),
  ]).finally(() => clearTimeout(id));
}

function classifyErr(msg = "") {
  if (hostStatus?.code === "no_agy") return "no_agy";
  if (hostStatus?.code === "need_login") return "need_login";
  if (/not found|forbidden/i.test(msg)) return "no_host";
  if (/login|auth|sign.?in|unauthenticated|credential/i.test(msg)) return "need_login";
  return "error";
}

// ---------- native host + ACP ----------
function resetPort() {
  if (port) {
    try { port.disconnect(); } catch {}
  }
  port = ready = inited = sessionId = null;
}

function connect({ silent = false } = {}) {
  if (ready) return ready;
  hostStatus = null;
  if (!silent) setConn({ state: "checking", reason: null, detail: "" });
  ready = new Promise((resolve, reject) => {
    const p = chrome.runtime.connectNative(HOST);
    port = p;
    let settled = false;
    const failStartup = (detail) => {
      if (port === p) resetPort();
      for (const r of pending.values()) r({ error: { message: detail } });
      pending.clear();
      if (busy) setBusy(false);
      if (!settled) { settled = true; reject(new Error(detail)); }
    };
    p.onMessage.addListener((m) => {
      if (port !== p) return;
      if (m.t === "ready") {
        if (!settled) { settled = true; resolve(m); }
      } else if (m.t === "status") {
        hostStatus = m;
      } else if (m.t === "acp") {
        onAcp(m.msg);
      } else if (m.t === "tool") {
        onTool(m);
      } else if (m.t === "error") {
        hostStatus = { code: "error", text: m.text };
        if (!sessionId) {
          setConn({ state: "blocked", reason: classifyErr(m.text), detail: m.text }, true);
          failStartup(m.text);
        } else {
          emit({ type: "error", text: m.text });
        }
      }
    });
    p.onDisconnect.addListener(() => {
      if (port !== p) return;
      const err = chrome.runtime.lastError?.message || "Native host disconnected.";
      const reason = classifyErr(err);
      const detail = hostStatus?.text || err;
      setConn({ state: "blocked", reason, detail });
      if (!silent && history.length > 0) {
        emit({ type: "error", text: reason === "no_host" ? "Native host is not registered. Run nara-host setup (or setup.sh / setup.ps1)." : detail, reconnect: true });
      }
      failStartup(detail);
    });
  });
  return ready;
}

const send = (msg) => {
  if (!port) throw new Error(hostStatus?.text || "Native host disconnected.");
  port.postMessage({ t: "acp", msg });
};
function rpc(method, params) {
  if (!port) return Promise.reject(new Error(hostStatus?.text || "Native host disconnected."));
  const id = rid++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((r) => pending.set(id, r)).then((m) => {
    if (m.error) throw new Error(m.error.message || JSON.stringify(m.error));
    return m.result;
  });
}

function init({ silent = false } = {}) {
  inited ||= withTimeout(connect({ silent }), 15000, "Timed out waiting for Nara native host.")
    .then(async (h) => {
      mcpCfg = h;
      await withTimeout(
        rpc("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agy-panel", version: "0.9.2" } }),
        15000,
        "Timed out initializing Antigravity CLI (agy)."
      );
    });
  return inited;
}

// Mode, model & effort (thought_level) ikut pilihan di panel
const PREFER = { model: "claude-sonnet-5-5" };
const OPTS = { model: ["model", "models"], thought_level: ["effort", "efforts"] };
async function applyCfg(sid, configOptions) {
  for (const [id, [key, listKey]] of Object.entries(OPTS)) {
    const o = configOptions?.find((x) => x.id === id);
    if (!o) continue;
    cfg[listKey] = o.options.map((x) => ({ value: x.value, name: x.name }));
    // Bawaan: Sonnet 5.5 (paling cepat & sedikit langkah di benchmark), kalau user belum milih sendiri
    const pref = PREFER[id] && cfg[listKey].some((x) => x.value === PREFER[id]) ? PREFER[id] : o.currentValue;
    if (!cfg[listKey].some((x) => x.value === cfg[key])) cfg[key] = pref;
    chrome.storage.local.set({ [listKey]: cfg[listKey] });
    if (cfg[key] !== o.currentValue) await rpc("session/set_config_option", { sessionId: sid, configId: id, value: cfg[key] }).catch(() => {});
  }
  await rpc("session/set_mode", { sessionId: sid, modeId: ({ auto: "auto", plan: "plan" }[cfg.mode] || "default") }).catch(() => {});
  emitCfg();
}

let creating = null;
async function ensureSession({ silent = false } = {}) {
  if (sessionId) return sessionId;
  return (creating ||= (async () => {
    if (!silent) setConn({ state: "checking", reason: null, detail: "" });
    try {
      await init({ silent });
      const r = await withTimeout(
        rpc("session/new", {
          cwd: mcpCfg.cwd, mcpServers: []   /* server "browser" global, didaftarin native host */,
          systemPrompt: { mode: "append", content: [{ type: "text", text: SYSTEM }] },
        }),
        20000,
        "Timed out starting an agy session."
      );
      sessionId = r.sessionId;
      await applyCfg(sessionId, r.configOptions);
      setConn({ state: "ready", reason: null, detail: "" }, true);
      return sessionId;
    } catch (e) {
      const detail = hostStatus?.text || e.message;
      resetPort();
      for (const r of pending.values()) r({ error: { message: detail } });
      pending.clear();
      setConn({ state: "blocked", reason: classifyErr(detail), detail }, true);
      throw e;
    }
  })().finally(() => (creating = null)));
}

// ---------- pesan dari agy ----------
function toolView(u) {
  // agy manggil alat MCP lewat call_mcp_tool → tampilin nama alat aslinya
  const a = u.args || u.rawInput || {};
  if (u.name === "call_mcp_tool") return { name: a.ToolName, args: a.Arguments || {}, mcp: a.ServerName };
  return { name: u.name || u.title || u.kind || "alat", args: a };
}

function onAcp(m) {
  if (m.id !== undefined && !m.method) { pending.get(m.id)?.(m); pending.delete(m.id); return; }
  if (m.method === "session/update") {
    const u = m.params.update;
    const c = u.content || {};
    switch (u.sessionUpdate) {
      case "user_message_chunk":   // replayed when loading an older session
        emit({ type: "user_chunk", id: chunkId(u, "u"), text: c.text || "", file: c.type === "image" ? "image" : c.resource?.uri?.split(/[\\/]/).pop() });
        break;
      case "agent_message_chunk": if (c.text) emit({ type: "chunk", id: chunkId(u, "m"), text: c.text }); break;
      case "agent_thought_chunk": if (c.text) emit({ type: "thought", id: chunkId(u, "t"), text: c.text }); break;
      case "tool_call":
      case "tool_call_update": {
        // agy baca file skema alat MCP sebelum manggil — itu urusan dalem, gak usah ditampilin
        const path = u.args?.Path || "";
        if (hidden.has(u.toolCallId) || (u.name === "read_file" && path.replace(/\\/g, "/").includes("/antigravity-cli/mcp/"))) { hidden.add(u.toolCallId); break; }
        resetActiveMsg();
        emit({ type: "tool", id: u.toolCallId, status: u.status, ...toolView(u) });
        break;
      }
      case "session_info_update": if (u.title) emit({ type: "title", text: u.title }); break;
      case "available_commands_update":   // slash command + skill agy, buat menu "/" di panel
        cfg.commands = (u.availableCommands || []).map((x) => ({ name: x.name, description: x.description || "" }));
        emitCfg();
        break;
      case "usage_update":
        cfg.usage = { used: Number(u.used || 0), size: Number(u.size || 0) };
        emit({ type: "usage", ...cfg.usage }, false);
        break;
      case "plan":
        resetActiveMsg();
        if (Array.isArray(u.entries)) emit({ type: "plan", entries: u.entries });
        break;
      case "current_mode_update":
        cfg.mode = ["auto", "plan"].includes(u.currentModeId) ? u.currentModeId : "ask";
        chrome.storage.local.set({ mode: cfg.mode });
        emitCfg();
        break;
      case "config_option_update":
        if (Array.isArray(u.configOptions)) {
          for (const [id, [key, listKey]] of Object.entries(OPTS)) {
            const o = u.configOptions.find((x) => x.id === id);
            if (!o) continue;
            cfg[listKey] = o.options.map((x) => ({ value: x.value, name: x.name }));
            cfg[key] = o.currentValue;
            chrome.storage.local.set({ [listKey]: cfg[listKey], [key]: cfg[key] });
          }
          emitCfg();
        }
        break;
    }
  } else if (m.method === "session/request_permission") {
    const options = m.params.options || [];
    perms.set(m.id, options);
    const tc = m.params.toolCall || m.params.subject?.toolCall || {};
    const title = m.params.title || tc.title || toolView(tc).name;
    emit({ type: "perm", id: m.id, title, options });
    notifyPrompt("p" + m.id, { kind: "perm", id: m.id, title, options });
  } else if (m.id !== undefined && m.method) {
    send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not supported" } });
  }
}

// ---------- alat browser ----------
const LOOK = { page: "read_page", all: "read_page", find: "find", text: "get_page_text", screenshot: "screenshot",
  sheet: "sheet_read", tabs: "tabs_list", console: "read_console", network: "read_network" };

async function executeBrowserTool(id, name, args) {
  let result;
  const tabId = args.tabId != null ? { tabId: args.tabId } : {};
  if (name === "look") {
    const what = args.what || "page";
    result = await guarded(id, LOOK[what] || "read_page", { ...args, all: what === "all" });
  } else if (name === "act" || name === "batch") {
    const out = [];
    let failed = false;
    // model kecil kadang ngirim actions sebagai string JSON, atau 1 objek aja
    let acts = args.actions;
    if (typeof acts === "string") try { acts = JSON.parse(acts); } catch { acts = []; }
    if (acts && !Array.isArray(acts)) acts = [acts];
    acts = (acts || []).filter((x) => x && (typeof x === "string" || typeof x === "object")).map((x) => (typeof x === "string" ? { name: x } : { name: x.name || x.action || x.type, args: x.args || x.arguments || x.params || x.input || Object.fromEntries(Object.entries(x).filter(([k]) => !["name", "action", "type"].includes(k))) }));
    acts = acts.filter((x) => x.name);
    if (!acts.length) {
      return { content: [{ type: "text", text:
        'act requires at least 1 action. Format: {"actions":[{"name":"fill","fields":[{"label":"Name","value":"Alice"}]},{"name":"click","text":"Submit"}]}' }], isError: true };
    }
    for (const [i, x] of acts.entries()) {
      const r = await guarded(`${id}.${i}`, x.name, { ...tabId, ...(x.args || {}) });
      out.push(`${i + 1}. ${x.name}: ${r.content.filter((c) => c.type === "text").map((c) => c.text).join(" ")}`);
      if (r.isError) { failed = true; out.push("(stopped here)"); break; }
    }
    const after = await snapshot(tabId);
    result = { content: [{ type: "text", text: (out.join("\n") || "No actions executed.") + after }], ...(failed ? { isError: true } : {}) };
  } else result = await guarded(id, name, args);
  return result;
}

async function onTool({ id, name, args }) {
  const result = await executeBrowserTool(id, name, args || {});
  port?.postMessage({ t: "tool_result", id, result });
}

// Cek izin situs dulu (kecuali mode Otomatis), baru jalanin
async function guarded(id, name, args) {
  [name, args] = normalize(name, args || {});   // alias (press→key dst.) dicek izinnya juga
  if (ACTIONS.has(name) && (cfg.mode !== "auto" || ALWAYS_ASK.has(name))) {
    const tab = await targetTab(args).catch(() => null);
    const host = tab?.url ? new URL(tab.url).host : "";
    const { sites = [] } = await chrome.storage.local.get("sites");
    if (host && (ALWAYS_ASK.has(name) || !sites.includes(host))) {
      if (tab?.id) chrome.sidePanel.setOptions({ tabId: tab.id, path: "panel.html", enabled: true }).catch(() => {});
      const key = `s${id}`;
      const detail = name === "upload_file" ? (args.paths || []).join(", ") : "";
      emit({ type: "site", id: key, host, action: name, detail });
      notifyPrompt(key, { kind: "site", id: key, host, action: name, detail });
      const choice = await new Promise((r) => siteAsk.set(key, r));
      clearPrompt(key);
      emit({ type: "site_done", id: key, choice });
      if (choice === "always") await chrome.storage.local.set({ sites: [...new Set([...sites, host])] });
      if (choice === "deny") return { content: [{ type: "text", text: `User denied action on ${host}. Do not retry; ask the user.` }], isError: true };
    }
  }
  return runTool(name, args);
}

// ---------- aksi dari panel ----------
function fileBlock(f) {
  if (f.mime.startsWith("image/")) return { type: "image", mimeType: f.mime, data: f.data };
  const uri = "file:///" + encodeURIComponent(f.name);
  return { type: "resource", resource: f.text != null ? { uri, mimeType: f.mime || "text/plain", text: f.text } : { uri, mimeType: f.mime || "application/octet-stream", blob: f.data } };
}

async function prompt(text, files = []) {
  await cfgReady;
  resetActiveMsg();
  emit({ type: "user", text, files: files.map((f) => f.name) });
  setBusy(true);
  try {
    const sid = await ensureSession();
    const tab = await activeTab();
    if (tab) await adopt(tab.id).catch(() => {});
    const ctx = tab ? `[Active tab (in Nara group): "${tab.title}" — ${tab.url} (tabId ${tab.id})]\n${await pageContext(tab)}\n` : "";
    // Slash commands (/usage, /plan, skills) must be sent plain without tab context prefix
    const blocks = [{ type: "text", text: text.startsWith("/") ? text : ctx + (text || "(see attachments)") }];
    const r = await rpc("session/prompt", { sessionId: sid, prompt: [...blocks, ...files.map(fileBlock)] });
    emit({ type: "done", stopReason: r.stopReason });
  } catch (e) {
    emit({ type: "error", text: e.message });
  } finally {
    setBusy(false);
  }
}

function stop() {
  if (sessionId && port) send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  for (const id of [...perms.keys()]) resolvePerm(id, null);
  for (const id of [...siteAsk.keys()]) resolveSite(id, "deny");
  pendingPrompts.clear();
  updateBadge();
  pushConfirmPrompt();
}

function reset() {
  stop();
  resetActiveMsg();
  sessionId = null;
  cfg.usage = null;
  history = [];
  hidden.clear();
  emit({ type: "reset" }, false);
}

async function listSessions(p) {
  try {
    await init();
    const r = await rpc("session/list", {});
    const list = (r.sessions || []).sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")).slice(0, 200);
    p.postMessage({ type: "sessions", list, home: mcpCfg.cwd, current: sessionId });
  } catch (e) {
    p.postMessage({ type: "sessions_error", text: e.message });
  }
}

async function loadSession(id, cwd) {
  if (busy) return;
  reset();
  resetActiveMsg();
  setBusy(true);
  try {
    await init();
    // Sesi lama diputer ulang lewat session/update (user_message_chunk, agent_message_chunk, tool_call, ...)
    const r = await rpc("session/load", { sessionId: id, cwd: cwd || mcpCfg.cwd, mcpServers: []   /* server "browser" global, didaftarin native host */ });
    sessionId = id;
    await applyCfg(id, r.configOptions);
    emit({ type: "loaded", id });
  } catch (e) {
    emit({ type: "error", text: "Failed to load session: " + e.message });
  } finally {
    setBusy(false);
  }
}

chrome.runtime.onConnect.addListener((p) => {
  if (p.name === "confirm") {
    confirmPorts.add(p);
    p.postMessage({ type: "prompt", prompt: pendingPrompts.values().next().value || null });
    p.onDisconnect.addListener(() => confirmPorts.delete(p));
    p.onMessage.addListener((m) => {
      if (m.type === "perm") resolvePerm(m.id, m.optionId);
      else if (m.type === "site") resolveSite(m.id, m.choice);
    });
    return;
  }
  if (p.name !== "panel") return;
  panels.add(p);
  panelState.set(p, { visible: true, focused: false });
  p.postMessage({ type: "replay", events: history, busy });
  p.postMessage({ type: "conn", ...conn });
  // Daftar model & effort baru ketahuan dari sesi agy, jadi sesi langsung disiapin pas panel kebuka
  cfgReady.then(() => {
    emitCfg();
    if (!sessionId && !creating) {
      ensureSession().catch(() => {});
    }
  });
  p.onDisconnect.addListener(() => { panels.delete(p); panelState.delete(p); });
  p.onMessage.addListener(async (m) => {
    await cfgReady;
    switch (m.type) {
      case "panel_state": panelState.set(p, { visible: !!m.visible, focused: !!m.focused }); break;
      case "send": if (conn.state === "ready" && !busy && (m.text.trim() || m.files?.length)) prompt(m.text.trim(), m.files || []); break;
      case "stop": stop(); break;
      case "new": reset(); emitCfg(); break;
      case "reconnect":
        if (m.silent && (conn.state === "ready" || creating)) break;
        resetPort();
        creating = hostStatus = null;
        ensureSession({ silent: !!m.silent }).catch(() => {});
        break;
      case "sessions": listSessions(p); break;
      case "load": loadSession(m.id, m.cwd); break;
      case "mode":
        cfg.mode = ["auto", "plan"].includes(m.mode) ? m.mode : "ask";
        chrome.storage.local.set({ mode: cfg.mode });
        if (sessionId) rpc("session/set_mode", { sessionId, modeId: ({ auto: "auto", plan: "plan" }[cfg.mode] || "default") }).catch(() => {});
        emitCfg();
        break;
      case "option": {   // m.id: "model" | "thought_level"
        const key = OPTS[m.id]?.[0];
        if (!key) break;
        cfg[key] = m.value;
        chrome.storage.local.set({ [key]: m.value });
        if (sessionId) rpc("session/set_config_option", { sessionId, configId: m.id, value: m.value }).catch(() => {});
        emitCfg();
        break;
      }
      case "perm": resolvePerm(m.id, m.optionId); break;
      case "site": resolveSite(m.id, m.choice); break;
    }
  });
});

// ---------- shortcut terjadwal (chrome.alarms) ----------
// shortcuts: [{ id, name, text, every }]  every: 0 | menit
async function syncAlarms() {
  const { shortcuts = [] } = await chrome.storage.local.get("shortcuts");
  await chrome.alarms.clearAll();
  for (const sc of shortcuts) if (sc.every) chrome.alarms.create("sc:" + sc.id, { periodInMinutes: sc.every });
}
chrome.storage.onChanged.addListener((c) => { if (c.shortcuts) syncAlarms(); });
chrome.alarms.onAlarm.addListener(async (al) => {
  const { shortcuts = [] } = await chrome.storage.local.get("shortcuts");
  const sc = shortcuts.find((x) => "sc:" + x.id === al.name);
  if (!sc || busy) return;   // skip scheduled run if agy is busy
  reset();
  prompt(`[Scheduled task "${sc.name}"] ${sc.text}`);
});
