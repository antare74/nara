const $ = (id) => document.getElementById(id);
const log = $("log"), input = $("input"), form = $("form");
let port = null;
function onPortMessage(m) {
  if (m.type === "replay") {
    replaying = true;
    m.events.forEach(onEvent);
    replaying = false;
    flushMd();
    setBusy(m.busy);
    log.scrollTop = log.scrollHeight;
    updateJump();
  } else {
    onEvent(m);
  }
}
function sendPanelState() {
  if (!port) return;
  try {
    port.postMessage({ type: "panel_state", visible: !document.hidden, focused: document.hasFocus() });
  } catch {}
}
function ensurePort() {
  if (port) return port;
  const p = chrome.runtime.connect({ name: "panel" });
  p.onMessage.addListener(onPortMessage);
  p.onDisconnect.addListener(() => { if (port === p) port = null; });
  port = p;
  sendPanelState();
  return p;
}
function postBg(msg) {
  try {
    ensurePort().postMessage(msg);
  } catch {
    port = null;
    try { ensurePort().postMessage(msg); } catch {}
  }
}
ensurePort();
window.addEventListener("focus", sendPanelState);
window.addEventListener("blur", sendPanelState);
document.addEventListener("visibilitychange", sendPanelState);
const agentMsgs = new Map(), userMsgs = new Map(), thoughts = new Map(), tools = new Map(), cards = new Map();
const dirtyMsgs = new Set();
let busy = false, replaying = false, files = [], sessions = [], home = "", curSession = null;
let connState = { state: "checking", reason: null, detail: "" };
let gateOs = /Win/i.test(navigator.platform || navigator.userAgent) ? "win"
  : /Mac/i.test(navigator.platform || navigator.userAgent) ? "mac" : "linux";
let gatePollTimer = 0, gateManualOpen = false;
let typingEl = null, planEl = null, mdRaf = 0, toastTimer = 0, histFilter = "all", trustedSites = [], dragDepth = 0;

// ---------- toast & util ----------
function toast(msg, isErr = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (isErr ? " err-toast" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}

function copyText(text, btn) {
  navigator.clipboard?.writeText(text).then(() => {
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = "✓ Copied";
      setTimeout(() => { btn.textContent = orig; }, 1400);
    } else {
      toast("Copied to clipboard");
    }
  }).catch(() => toast("Failed to copy", true));
}

// ---------- markdown aman (escape dulu, baru format) ----------
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function inline(s) {
  const codes = [];
  let out = s.replace(/`([^`\n]+)`/g, (_, c) => {
    const idx = codes.push(c) - 1;
    return `\uE000C${idx}\uE000`;
  });
  out = out
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  return out.replace(/\uE000C(\d+)\uE000/g, (_, i) => `<code>${codes[i]}</code>`);
}

const isHr = (l) => /^\s*(?:[-*_]\s*){3,}$/.test(l);
const isList = (l) => /^(\s*)([-*•]|\d+[.)]) (.*)$/.test(l);
const isBq = (l) => /^\s*&gt;\s?/.test(l);
const isH = (l) => /^#{1,4} /.test(l);
const isTblSep = (l) => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+(?:\s*:?-{3,}:?\s*)?\|?\s*$/.test(l);
const splitRow = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => inline(c.trim()));

function parseList(lines, start, baseIndent = null) {
  const first = lines[start].match(/^(\s*)([-*•]|\d+[.)]) (.*)$/);
  if (!first) return { html: "", next: start };
  const minIndent = baseIndent ?? first[1].length;
  const ordered = /^\d/.test(first[2]);
  const tag = ordered ? "ol" : "ul";
  const items = [];
  let allTask = !ordered;
  let i = start;

  while (i < lines.length) {
    const m = lines[i].match(/^(\s*)([-*•]|\d+[.)]) (.*)$/);
    if (!m) break;
    const indent = m[1].length;
    if (indent < minIndent) break;
    if (indent > minIndent) {
      if (items.length) {
        const sub = parseList(lines, i, indent);
        items[items.length - 1].sub += sub.html;
        i = sub.next;
        continue;
      }
      break;
    }
    const itemOrd = /^\d/.test(m[2]);
    if (itemOrd !== ordered) break;
    const body = m[3];
    const tm = !ordered ? body.match(/^\[( |x|X)\] (.*)$/) : null;
    if (!tm) allTask = false;
    items.push({ tm, body, sub: "" });
    i++;
  }

  const lis = items.map((it) => {
    if (it.tm) {
      const checked = it.tm[1].toLowerCase() === "x";
      return `<li class="task-item"><span class="task-box${checked ? " checked" : ""}" aria-hidden="true">${checked ? "✓" : ""}</span><div class="task-body"><span${checked ? ' class="task-done"' : ""}>${inline(it.tm[2])}</span>${it.sub}</div></li>`;
    }
    return `<li>${inline(it.body)}${it.sub}</li>`;
  }).join("");
  const cls = allTask && items.length ? ' class="task-list"' : "";
  return { html: `<${tag}${cls}>${lis}</${tag}>`, next: i };
}

function mdBlocks(text) {
  const lines = text.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    if (isH(l)) {
      const m = l.match(/^(#{1,4}) (.*)$/);
      const lvl = m[1].length;
      out.push(`<h${lvl}>${inline(m[2])}</h${lvl}>`);
      i++; continue;
    }
    if (isHr(l)) { out.push("<hr>"); i++; continue; }
    if (isBq(l)) {
      const bq = [];
      while (i < lines.length && isBq(lines[i])) { bq.push(inline(lines[i].replace(/^\s*&gt;\s?/, ""))); i++; }
      out.push(`<blockquote>${bq.join("<br>")}</blockquote>`);
      continue;
    }
    if (isList(l)) {
      const res = parseList(lines, i);
      out.push(res.html);
      i = res.next;
      continue;
    }
    if (l.includes("|") && i + 1 < lines.length && isTblSep(lines[i + 1])) {
      const head = splitRow(l);
      i += 2;
      const body = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) { body.push(splitRow(lines[i])); i++; }
      const ths = head.map((c) => `<th>${c}</th>`).join("");
      const trs = body.map((r) => `<tr>${head.map((_, idx) => `<td>${r[idx] || ""}</td>`).join("")}</tr>`).join("");
      out.push(`<div class="tbl-wrap"><table><thead><tr>${ths}</tr></thead>${trs ? `<tbody>${trs}</tbody>` : ""}</table></div>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !isH(lines[i]) && !isHr(lines[i]) && !isBq(lines[i]) && !isList(lines[i]) && !(lines[i].includes("|") && i + 1 < lines.length && isTblSep(lines[i + 1]))) {
      para.push(inline(lines[i]));
      i++;
    }
    if (para.length) out.push(`<p>${para.join("<br>")}</p>`);
  }
  return out.join("");
}

function md(src) {
  const out = [];
  esc(src.replace(/\uE000/g, "")).split(/```/).forEach((b, i) => {
    if (i % 2) {
      const m = b.match(/^([a-zA-Z0-9_+#.-]*)\n([\s\S]*)$/);
      const lang = m ? m[1] : "";
      const code = (m ? m[2] : b).replace(/\n$/, "");
      out.push(`<div class="codeblock"><div class="codehead"><span>${lang || "code"}</span><button type="button" class="copy-code">Copy</button></div><pre><code>${code}</code></pre></div>`);
      return;
    }
    const html = mdBlocks(b);
    if (html) out.push(html);
  });
  return out.join("");
}

// ---------- visualisasi /usage & kuota ----------
function fmtTok(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(2).replace(/\.?0+$/, "") + "M";
  if (num >= 1_000) return (num / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(Math.round(num));
}

function fmtReset(raw) {
  const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?:\s+([A-Za-z]+))?$/);
  if (!m) return "Resets " + raw;
  const [, y, mo, d, h, mi, tz] = m;
  const tzMap = { WIB: "+07:00", WITA: "+08:00", WIT: "+09:00", UTC: "Z", GMT: "Z" };
  const offset = tz ? tzMap[tz.toUpperCase()] : "";
  if (tz && !offset) return "Resets " + raw;
  const ts = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:00${offset || ""}`);
  if (Number.isNaN(ts)) return "Resets " + raw;
  const diff = ts - Date.now();
  if (diff <= 60_000) return "Resets " + raw;
  const mins = Math.round(diff / 60_000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const rem = mins % 60;
  const rel = days > 0 ? (hours > 0 ? `${days}d ${hours}h` : `${days}d`)
    : hours > 0 ? (rem > 0 ? `${hours}h ${rem}m` : `${hours}h`)
    : `${rem}m`;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const shortDate = `${Number(d)} ${months[Number(mo) - 1] || mo} ${h}:${mi}${tz ? " " + tz : ""}`;
  return `Resets in ${rel} · ${shortDate}`;
}

function quotaLevel(pct, invert = false) {
  if (invert) return pct >= 85 ? "err" : pct >= 65 ? "warn" : "";
  return pct >= 50 ? "ok" : pct >= 20 ? "warn" : "err";
}

function parseUsage(src) {
  const s = (src || "").trim();
  if (!/^#{2,3}\s+(Session|Quota|Credits|AI Credits)\b/i.test(s)) return null;
  const out = { context: null, total: null, sessionExtras: [], groups: [] };
  let sec = "", secTitle = "";
  let curGroup = null;

  for (const raw of s.split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const h = line.match(/^#{2,3}\s+(.+)$/);
    if (h) {
      secTitle = h[1].trim();
      sec = secTitle.toLowerCase();
      curGroup = null;
      continue;
    }
    const b = line.match(/^(\s*)[-*]\s+(.+)$/);
    if (!b) return null;   // bukan format /usage murni (ada prosa) -> pakai markdown biasa
    const indent = b[1].length;
    const text = b[2].replace(/\*\*/g, "").trim();

    if (sec === "session") {
      const ctx = text.match(/^Context:\s*([\d,]+)\s*\/\s*([\d,]+)\s*tokens?\s*\(([\d.]+)%\)/i);
      if (ctx) {
        out.context = {
          used: Number(ctx[1].replace(/,/g, "")),
          size: Number(ctx[2].replace(/,/g, "")),
          pct: Number(ctx[3]),
        };
        continue;
      }
      const tot = text.match(/^Total tokens:\s*([\d,]+)/i);
      if (tot) { out.total = Number(tot[1].replace(/,/g, "")); continue; }
      const kv = text.match(/^([^:]+):\s*(.+)$/);
      if (kv) out.sessionExtras.push({ label: kv[1].trim(), value: kv[2].trim() });
      else out.sessionExtras.push({ label: "", value: text });
    } else if (sec) {
      if (indent === 0 && !text.includes(":") && !/%/.test(text)) {
        curGroup = { name: text, items: [] };
        out.groups.push(curGroup);
        continue;
      }
      if (!curGroup) {
        curGroup = { name: sec === "quota" ? "Quota" : secTitle, items: [] };
        out.groups.push(curGroup);
      }
      const kv = text.match(/^([^:]+):\s*(.+)$/);
      const label = kv ? kv[1].trim() : text;
      const val = kv ? kv[2].trim() : text;
      const pm = val.match(/(\d+(?:\.\d+)?)%/);
      const rm = val.match(/\(resets?\s+([^)]+)\)/i);
      if (pm) {
        curGroup.items.push({ label, pct: Number(pm[1]), reset: rm ? rm[1].trim() : "" });
      } else {
        curGroup.items.push({ label, text: val });
      }
    }
  }

  const hasQuota = out.groups.some((g) => g.items.length > 0);
  if (!out.context && !hasQuota) return null;
  return out;
}

const QUOTA_LABEL = {
  "Weekly Limit Remaining": "Weekly Limit",
  "Five Hour Limit Remaining": "5-Hour Limit",
};
function renderUsageCard(u) {
  const parts = [`<div class="usage-card"><div class="usage-head"><span>✦ Usage &amp; Quota</span><button type="button" class="mini-act usage-refresh" title="Refresh usage data">↻ Refresh</button></div>`];

  if (u.context || u.total != null || u.sessionExtras.length) {
    parts.push(`<div class="usage-sec"><div class="usage-sec-title">Current Session</div>`);
    if (u.context) {
      const { used, size, pct } = u.context;
      const lvl = quotaLevel(pct, true);
      const w = Math.max(0, Math.min(100, pct));
      parts.push(
        `<div class="usage-metric"><span>Session context</span><strong>${fmtTok(used)} / ${fmtTok(size)} (${pct}%)</strong></div>` +
        `<div class="ubar"><div class="ubar-fill ${lvl}" style="width:${w}%"></div></div>`
      );
    }
    if (u.total != null || (u.context && u.context.used > 0)) {
      const compactBtn = u.context && u.context.used > 0
        ? `<button type="button" class="mini-act usage-compact" title="Compact chat history to free up context">🗜️ Compact</button>` : "";
      const totText = u.total != null ? `<span>Total tokens: <strong>${fmtTok(u.total)}</strong></span>` : "<span></span>";
      parts.push(`<div class="usage-foot">${totText}${compactBtn}</div>`);
    }
    if (u.sessionExtras.length) {
      parts.push(`<div class="usage-extras">${u.sessionExtras.map((e) =>
        `<span class="stat-pill">${e.label ? esc(e.label) + ": " : ""}${esc(e.value)}</span>`
      ).join("")}</div>`);
    }
    parts.push(`</div>`);
  }

  if (u.groups.some((g) => g.items.length)) {
    parts.push(`<div class="usage-sec"><div class="usage-sec-title">Account Quota</div>`);
    for (const g of u.groups) {
      if (!g.items.length) continue;
      parts.push(`<div class="quota-group"><div class="quota-gtitle">${esc(g.name)}</div>`);
      for (const it of g.items) {
        const lbl = QUOTA_LABEL[it.label] || it.label.replace(/\s+Remaining$/i, "");
        if (typeof it.pct === "number") {
          const lvl = quotaLevel(it.pct);
          const w = Math.max(0, Math.min(100, it.pct));
          parts.push(
            `<div class="quota-item"><div class="quota-top"><span>${esc(lbl)}</span><strong class="pct ${lvl}">${it.pct}%</strong></div>` +
            `<div class="ubar"><div class="ubar-fill ${lvl}" style="width:${w}%"></div></div>` +
            (it.reset ? `<div class="quota-reset" title="${esc(it.reset)}">${esc(fmtReset(it.reset))}</div>` : "") +
            `</div>`
          );
        } else {
          parts.push(`<div class="quota-top"><span>${esc(lbl)}</span><span>${esc(it.text || "")}</span></div>`);
        }
      }
      parts.push(`</div>`);
    }
    parts.push(`</div>`);
  }

  parts.push(`</div>`);
  return parts.join("");
}

const USAGE_CIRC = 2 * Math.PI * 5.5;
function updateUsagePill(used, size) {
  const btn = $("usageBtn");
  const pct = size > 0 ? Math.min(100, Math.round((used / size) * 100)) : 0;
  $("usageArc").style.strokeDashoffset = String(USAGE_CIRC * (1 - pct / 100));
  $("usagePct").textContent = pct + "%";
  btn.classList.toggle("warn", pct >= 65 && pct < 85);
  btn.classList.toggle("danger", pct >= 85);
  btn.title = size > 0
    ? `Context: ${fmtTok(used)} / ${fmtTok(size)} tokens (${pct}%) · Click to check /usage`
    : "Session context · Click to check /usage & quota";
}

function renderPlan(entries) {
  if (!entries?.length) return;
  hideTyping();
  const stick = atBottom();
  if (!planEl) planEl = add(div("plan-card"));
  const done = entries.filter((e) => e.status === "completed").length;
  const total = entries.length;
  const pct = Math.round((done / total) * 100);
  const ico = { completed: "✓", in_progress: "●", pending: "○" };
  planEl.innerHTML =
    `<div class="plan-head"><span>📋 Plan</span><span class="plan-stat">${done}/${total}</span></div>` +
    `<div class="ubar"><div class="ubar-fill ok" style="width:${pct}%"></div></div>` +
    `<ul class="plan-list">${entries.map((e) => {
      const st = ["completed", "in_progress"].includes(e.status) ? e.status : "pending";
      return `<li class="plan-item ${st}"><span class="plan-ico" aria-hidden="true">${ico[st]}</span><span>${esc(e.content || "")}</span></li>`;
    }).join("")}</ul>`;
  if (stick) log.scrollTop = log.scrollHeight;
  updateJump();
}

// ---------- render & streaming ----------
const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 60;
function updateJump() {
  $("jumpBottom").hidden = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
}
function add(el) {
  const stick = atBottom();
  $("empty")?.remove();
  log.appendChild(el);
  if (stick) log.scrollTop = log.scrollHeight;
  updateJump();
  return el;
}
function div(cls, html) { const d = document.createElement("div"); d.className = cls; if (html != null) d.innerHTML = html; return d; }
const stripCtx = (t) => t.replace(/\s*\[(Tab aktif|Active tab)[^\]]*\]\s*/g, "\n").trim();

function setUser(el, text, names) {
  el.textContent = text;
  if (names.length) { const a = document.createElement("span"); a.className = "att"; a.textContent = "📎 " + names.join(", "); el.appendChild(a); }
}

function showTyping() {
  if (replaying || typingEl) return;
  typingEl = add(div("typing", '<span class="dots"><span></span><span></span><span></span></span><span>Nara is thinking…</span>'));
}
function hideTyping() {
  if (!typingEl) return;
  typingEl.remove();
  typingEl = null;
}

function finishThoughts() {
  for (const t of thoughts.values()) {
    if (t.done) continue;
    t.done = true;
    const sec = t.startedAt ? Math.round((Date.now() - t.startedAt) / 1000) : 0;
    t.summary.textContent = sec >= 1 ? `Nara's thoughts · ${sec}s` : "Nara's thoughts";
  }
}

function flushMd() {
  if (mdRaf) { cancelAnimationFrame(mdRaf); mdRaf = 0; }
  if (!dirtyMsgs.size) return;
  const stick = atBottom();
  for (const m of dirtyMsgs) {
    const u = parseUsage(m.text);
    if (u) {
      m.body.innerHTML = renderUsageCard(u);
      if (!replaying && u.context) updateUsagePill(u.context.used, u.context.size);
    } else {
      m.body.innerHTML = md(m.text);
    }
  }
  dirtyMsgs.clear();
  if (stick) log.scrollTop = log.scrollHeight;
  updateJump();
}
function scheduleMd(m) {
  dirtyMsgs.add(m);
  if (replaying) return;
  if (!mdRaf) mdRaf = requestAnimationFrame(flushMd);
}

const LABEL = {
  read_page: () => "Read page", get_page_text: () => "Get page text", screenshot: () => "Screenshot",
  click: (a) => `Click ${a.text ? `"${a.text}"` : a.ref || `(${a.x}, ${a.y})`}`, fill: (a) => `Fill ${Object.keys(a.fields || {}).join(", ")}`, type: (a) => `Type "${(a.text || "").slice(0, 40)}"`,
  key: (a) => `Press ${a.keys}`, scroll: (a) => `Scroll ${a.direction}`, navigate: (a) => `Open ${a.url}`,
  new_tab: (a) => `New tab: ${a.url}`, switch_tab: (a) => `Switch to tab ${a.tabId}`, tabs_list: () => "List Nara group tabs",
  javascript: () => "Run JavaScript", wait: (a) => `Wait ${a.seconds}s`,
  sheet_read: (a) => `Read sheet${a.range ? " " + a.range : ""}`, sheet_write: (a) => `Write sheet at ${a.cell}`,
  find: (a) => `Find "${a.query}"`, form_input: (a) => `Set ${a.ref} = ${a.value}`, hover: (a) => `Hover ${a.ref || `(${a.x}, ${a.y})`}`,
  drag: (a) => `Drag ${a.ref || "point"} → ${a.to_ref || "point"}`, upload_file: (a) => `Upload ${(a.paths || []).map((p) => p.split(/[\\/]/).pop()).join(", ")}`,
  read_console: () => "Read console", read_network: () => "View network requests", close_tab: (a) => `Close tab ${a.tabId}`,
  resize_window: (a) => `Resize window ${a.width}x${a.height}`,
  batch: (a) => `Batch ${(a.actions || []).length} actions`,
  look: (a) => {
    const map = {
      page: "Read page", all: "Read entire page", find: a.query ? `Find "${a.query}"` : "Find elements",
      text: "Get page text", screenshot: "Screenshot", sheet: `Read sheet${a.range ? " " + a.range : ""}`,
      tabs: "List Nara group tabs", console: "Read console", network: "View network requests",
    };
    return map[a.what || "page"] || "Inspect page";
  },
  act: (a) => `Run ${Array.isArray(a.actions) ? a.actions.length : 1} actions`,
};
const toolLabel = (ev) => LABEL[ev.name]?.(ev.args || {}) ?? `${ev.name}${ev.args?.CommandLine ? ": " + ev.args.CommandLine : ""}`;

function onEvent(ev) {
  switch (ev.type) {
    case "user": planEl = null; setUser(add(div("msg user")), ev.text, ev.files || []); break;
    case "user_chunk": {   // dari sesi lama yang diputer ulang
      planEl = null;
      let u = userMsgs.get(ev.id);
      if (!u) { u = { el: add(div("msg user")), text: "", files: [] }; userMsgs.set(ev.id, u); }
      u.text += ev.text;
      if (ev.file) u.files.push(ev.file);
      setUser(u.el, stripCtx(u.text), u.files);
      break;
    }
    case "chunk": {
      hideTyping();
      finishThoughts();
      let m = agentMsgs.get(ev.id);
      if (!m) {
        const el = add(div("msg agent", `<div class="agent-body"></div><div class="msg-actions"><button type="button" class="copy-msg" title="Copy reply">Copy</button></div>`));
        el.dataset.msgId = ev.id;
        m = { el, body: el.querySelector(".agent-body"), text: "" };
        agentMsgs.set(ev.id, m);
      }
      m.text += ev.text;
      scheduleMd(m);
      break;
    }
    case "thought": {
      hideTyping();
      let t = thoughts.get(ev.id);
      if (!t) {
        const d = add(document.createElement("details"));
        d.className = "thought";
        d.innerHTML = "<summary>Thinking…</summary><div></div>";
        t = { details: d, summary: d.querySelector("summary"), body: d.querySelector("div"), startedAt: replaying ? null : Date.now(), done: false };
        thoughts.set(ev.id, t);
      }
      const stick = t.details.open && atBottom();
      t.body.textContent += ev.text;
      if (stick) log.scrollTop = log.scrollHeight;
      break;
    }
    case "tool": {
      hideTyping();
      finishThoughts();
      let rec = tools.get(ev.id);
      if (!rec) {
        const el = add(div("tool", '<div class="tool-head"><span class="dot"></span><span class="label"></span><span class="tool-dur"></span><span class="tool-chev" aria-hidden="true">›</span></div><pre class="tool-args"></pre>'));
        rec = { el, startedAt: replaying ? null : Date.now(), done: false };
        tools.set(ev.id, rec);
      }
      const t = rec.el;
      t.querySelector(".label").textContent = toolLabel(ev);
      const args = ev.args || {};
      const hasArgs = Object.keys(args).length > 0;
      t.classList.toggle("has-args", hasArgs);
      if (hasArgs) {
        let raw;
        if ((ev.name === "batch" || ev.name === "act") && Array.isArray(args.actions)) {
          raw = args.actions.map((x, i) => `${i + 1}. ${LABEL[x.name]?.(x.args || x) ?? x.name}`).join("\n");
        } else {
          raw = JSON.stringify(args, null, 2);
        }
        t.querySelector(".tool-args").textContent = raw.length > 1500 ? raw.slice(0, 1500) + "\n… (truncated)" : raw;
      }
      if ((ev.status === "completed" || ev.status === "failed") && rec.startedAt && !rec.done) {
        rec.done = true;
        const ms = Math.max(1, Date.now() - rec.startedAt);
        t.querySelector(".tool-dur").textContent = ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)}s`;
      }
      t.classList.remove("run", "ok", "fail");
      t.classList.add(ev.status === "completed" ? "ok" : ev.status === "failed" ? "fail" : "run");
      break;
    }
    case "perm": {
      hideTyping();
      const c = add(div("card", `<div class="q">Nara requests permission</div><div class="d"></div><div class="row"></div>`));
      c.querySelector(".d").textContent = ev.title;
      const row = c.querySelector(".row");
      for (const o of ev.options) {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = o.name;
        if (o.kind?.startsWith("allow")) b.className = "primary";
        b.onclick = () => postBg({ type: "perm", id: ev.id, optionId: o.optionId });
        row.appendChild(b);
      }
      cards.set("p" + ev.id, c);
      break;
    }
    case "perm_done": {
      const c = cards.get("p" + ev.id);
      if (!c) break;
      c.classList.add("answered");
      const dec = c.querySelector(".decision") || c.appendChild(div("decision"));
      dec.textContent = "✓ " + (ev.label || "Done");
      break;
    }
    case "site": {
      hideTyping();
      const c = add(div("card", `<div class="q"></div><div class="d"></div><div class="row">
        <button type="button" class="primary" data-c="once">Allow this action</button>
        <button type="button" data-c="always">Always allow on this site</button>
        <button type="button" data-c="deny">Deny</button></div>`));
      c.querySelector(".q").textContent = `Allow Nara to act on ${ev.host}?`;
      if (ev.action === "upload_file") c.querySelector('[data-c="always"]').remove();
      c.querySelector(".d").textContent = ev.action === "upload_file" ? `Nara wants to upload a local file to this site: ${ev.detail}`
        : ev.action === "javascript" ? "Nara wants to run JavaScript on this page."
        : "Nara wants to click, type, or scroll on this page. Switch to ⚡ Auto mode to stop asking.";
      c.querySelectorAll("button").forEach((b) => (b.onclick = () => postBg({ type: "site", id: ev.id, choice: b.dataset.c })));
      cards.set(ev.id, c);
      break;
    }
    case "site_done": {
      const c = cards.get(ev.id);
      if (!c) break;
      c.classList.add("answered");
      const dec = c.querySelector(".decision") || c.appendChild(div("decision"));
      dec.textContent = ev.choice === "always" ? "✓ Always allowed on this site"
        : ev.choice === "once" ? "✓ Allowed once" : "✕ Denied";
      break;
    }
    case "title": $("title").textContent = ev.text; break;
    case "loaded": add(div("sys")).textContent = "— session resumed —"; break;
    case "error": {
      hideTyping();
      const e = add(div("err"));
      const msg = document.createElement("span");
      msg.textContent = ev.text;
      e.appendChild(msg);
      if (ev.reconnect) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "retry-btn err-btn";
        b.textContent = "Reconnect";
        e.appendChild(b);
      }
      break;
    }
    case "conn": renderGate(ev); break;
    case "usage": updateUsagePill(ev.used, ev.size); break;
    case "plan": renderPlan(ev.entries); break;
    case "busy": setBusy(ev.busy); break;
    case "reset": resetUI(); break;
    case "config": showConfig(ev); break;
    case "sessions": sessions = ev.list; home = ev.home; curSession = ev.current; renderHist(); break;
    case "sessions_error": $("histList").innerHTML = `<div class="muted pad">Failed to load history: ${esc(ev.text || "error")}</div>`; break;
  }
}

function setBusy(b) {
  busy = b;
  $("send").hidden = b;
  $("stop").hidden = !b;
  if (b) showTyping();
  else { hideTyping(); finishThoughts(); flushMd(); }
  updateSendBtn();
}

function resetUI() {
  if (mdRaf) { cancelAnimationFrame(mdRaf); mdRaf = 0; }
  dirtyMsgs.clear();
  agentMsgs.clear();
  userMsgs.clear();
  thoughts.clear();
  tools.clear();
  cards.clear();
  typingEl = null;
  planEl = null;
  $("title").textContent = "Nara";
  updateUsagePill(0, 0);
  log.replaceChildren($("emptyTpl").content.cloneNode(true));
  $("jumpBottom").hidden = true;
  updateSendBtn();
  input.focus();
}

// Delegasi klik di area chat (contoh ide, salin kode, salin pesan, argumen tool, reconnect)
log.addEventListener("click", (e) => {
  const idea = e.target.closest("[data-idea]");
  if (idea) { submit(idea.dataset.idea); return; }

  const copyCode = e.target.closest(".copy-code");
  if (copyCode) {
    const code = copyCode.closest(".codeblock")?.querySelector("pre code")?.textContent || "";
    copyText(code, copyCode);
    return;
  }

  const copyMsg = e.target.closest(".copy-msg");
  if (copyMsg) {
    const id = copyMsg.closest(".msg.agent")?.dataset.msgId;
    const raw = agentMsgs.get(id)?.text ?? copyMsg.closest(".msg.agent")?.querySelector(".agent-body")?.innerText ?? "";
    copyText(raw, copyMsg);
    return;
  }

  const toolHead = e.target.closest(".tool.has-args .tool-head");
  if (toolHead) {
    toolHead.closest(".tool").classList.toggle("open");
    return;
  }

  const retry = e.target.closest(".retry-btn");
  if (retry) {
    retry.disabled = true;
    retry.textContent = "Connecting…";
    postBg({ type: "reconnect" });
    return;
  }

  const refresh = e.target.closest(".usage-refresh");
  if (refresh) {
    if (busy) toast("Wait for Nara to finish first", true);
    else sendCmd("/usage");
    return;
  }

  const compact = e.target.closest(".usage-compact");
  if (compact) {
    if (busy) toast("Wait for Nara to finish first", true);
    else sendCmd("/compact");
  }
});

log.addEventListener("scroll", updateJump);
$("jumpBottom").onclick = () => log.scrollTo({ top: log.scrollHeight, behavior: "smooth" });

// ---------- mandatory agy setup gate ----------
const GATE_TITLES = {
  no_agy: { badge: "agy not installed", title: "Install Antigravity CLI (agy)" },
  no_host: { badge: "Host not connected", title: "Connect Nara to agy" },
  need_login: { badge: "Not signed in", title: "Sign in to agy" },
  error: { badge: "Disconnected", title: "Failed to connect to agy" },
};
function probeGate() {
  if (connState.state === "blocked" && !document.hidden) {
    postBg({ type: "reconnect", silent: true });
  }
}
function syncGatePoll() {
  clearInterval(gatePollTimer);
  gatePollTimer = 0;
  if (connState.state === "blocked") {
    gatePollTimer = setInterval(probeGate, 4000);
  }
}
window.addEventListener("focus", probeGate);
document.addEventListener("visibilitychange", () => { if (!document.hidden) probeGate(); });

function cmdRow(cmd) {
  const row = div("gate-cmd");
  const code = document.createElement("code");
  code.textContent = cmd;
  const cp = document.createElement("button");
  cp.type = "button";
  cp.className = "gate-copy";
  cp.textContent = "Copy";
  cp.onclick = () => copyText(cmd, cp);
  row.append(code, cp);
  return row;
}
function renderGate(c = connState) {
  connState = c;
  syncGatePoll();
  const gate = $("setupGate");
  const ready = c.state === "ready";
  gate.hidden = ready;
  $("usageBtn").hidden = !ready;
  $("histBtn").hidden = !ready;
  $("new").hidden = !ready;
  if (!ready && !$("hist").hidden) setDrawer(null);
  updateSendBtn();
  if (ready) {
    gate.replaceChildren();
    return;
  }

  const inner = div("gate-inner");
  if (c.state === "checking") {
    inner.innerHTML =
      '<div class="gate-checking"><svg class="mark big" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 1.5c.6 5.6 4.9 9.9 10.5 10.5-5.6.6-9.9 4.9-10.5 10.5C11.4 16.9 7.1 12.6 1.5 12 7.1 11.4 11.4 7.1 12 1.5z" fill="currentColor"/></svg>' +
      '<h2>Checking Antigravity CLI (agy)…</h2>' +
      '<p class="muted">Verifying that agy is installed and ready.</p></div>';
    gate.replaceChildren(inner);
    return;
  }

  const info = GATE_TITLES[c.reason] || GATE_TITLES.error;
  const head = div("gate-head");
  const badge = div("gate-badge");
  badge.textContent = info.badge;
  const h2 = document.createElement("h2");
  h2.textContent = info.title;
  const desc = document.createElement("p");
  desc.className = "muted";
  desc.textContent = "Nara uses your local Antigravity CLI (agy) quota & models. Complete setup once and this panel connects automatically.";
  head.append(badge, h2, desc);

  const osSeg = div("seg gate-os");
  osSeg.setAttribute("role", "radiogroup");
  osSeg.setAttribute("aria-label", "Select operating system");
  for (const [v, lbl] of [["win", "Windows"], ["mac", "macOS"], ["linux", "Linux"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = lbl;
    b.setAttribute("aria-pressed", String(v === gateOs));
    b.onclick = () => { gateOs = v; renderGate(connState); };
    osSeg.appendChild(b);
  }

  const oneShot = c.reason === "need_login"
    ? {
      title: "Sign in to Antigravity (1 command)",
      note: "Run in Terminal/PowerShell and choose Google or Enterprise SSO. This panel connects automatically once signed in.",
      cmd: "agy login",
    }
    : gateOs === "win"
      ? {
        title: "Auto-install (no Python required)",
        note: "Download and double-click. Installs agy, registers the Chrome host, and opens Google / Enterprise SSO sign-in.",
        dlText: "⬇ Download nara-host.exe",
        dlUrl: "https://github.com/antare74/nara/releases/latest/download/nara-host-windows-x64.exe",
        cmdLabel: "Or copy 1 PowerShell command:",
        cmd: "irm https://raw.githubusercontent.com/antare74/nara/main/setup.ps1 | iex",
      }
      : {
        title: "1-command setup (Terminal)",
        note: "Paste anywhere in Terminal (no Python required). Installs agy and registers the Chrome bridge.",
        cmd: "curl -fsSL https://raw.githubusercontent.com/antare74/nara/main/setup.sh | bash",
      };

  const quick = div("gate-quick");
  const qTitle = document.createElement("strong");
  qTitle.className = "gate-quick-title";
  qTitle.textContent = oneShot.title;
  const qNote = document.createElement("small");
  qNote.className = "gate-quick-note muted";
  qNote.textContent = oneShot.note;
  quick.append(qTitle, qNote);

  if (oneShot.dlUrl) {
    const dl = document.createElement("a");
    dl.className = "gate-copy-main gate-dl";
    dl.href = oneShot.dlUrl;
    dl.target = "_blank";
    dl.rel = "noopener";
    dl.textContent = oneShot.dlText;
    quick.appendChild(dl);
    if (oneShot.cmdLabel) {
      const sub = document.createElement("small");
      sub.className = "gate-quick-sub muted";
      sub.textContent = oneShot.cmdLabel;
      quick.appendChild(sub);
    }
    quick.appendChild(cmdRow(oneShot.cmd));
  } else {
    const qCmd = div("gate-quick-cmd");
    const qCode = document.createElement("code");
    qCode.textContent = oneShot.cmd;
    qCmd.appendChild(qCode);
    const qCopy = document.createElement("button");
    qCopy.type = "button";
    qCopy.className = "gate-copy-main";
    qCopy.textContent = "📋 Copy Command";
    qCopy.onclick = () => copyText(oneShot.cmd, qCopy);
    quick.append(qCmd, qCopy);
  }

  const step1Done = c.reason === "need_login";
  const step3Done = c.reason === "no_agy" || c.reason === "need_login";
  const makeStep = (num, title, note, cmds, done) => {
    const st = div("gate-step" + (done ? " done" : ""));
    const numEl = div("gate-step-num");
    numEl.textContent = done ? "✓" : String(num);
    const body = div("gate-step-body");
    const t = document.createElement("strong");
    t.textContent = title;
    body.appendChild(t);
    if (note) {
      const p = document.createElement("small");
      p.className = "muted";
      p.textContent = note;
      body.appendChild(p);
    }
    for (const cmd of cmds) body.appendChild(cmdRow(cmd));
    st.append(numEl, body);
    return st;
  };

  const installCmds = gateOs === "win"
    ? ["irm https://antigravity.google/cli/install.ps1 | iex"]
    : gateOs === "mac"
      ? ["curl -fsSL https://antigravity.google/cli/install.sh | bash", "brew install --cask antigravity-cli"]
      : ["curl -fsSL https://antigravity.google/cli/install.sh | bash"];
  const setupCmd = gateOs === "win" ? ["powershell -ExecutionPolicy Bypass -File .\\setup.ps1"] : ["./setup.sh"];

  const manual = document.createElement("details");
  manual.className = "gate-manual";
  manual.open = gateManualOpen;
  manual.ontoggle = () => { gateManualOpen = manual.open; };
  const manualSum = document.createElement("summary");
  manualSum.textContent = "Or run manual / local repo steps";
  const steps = div("gate-steps");
  steps.append(
    makeStep(1, "Install Antigravity CLI (agy)", gateOs === "win" ? "Run in PowerShell." : gateOs === "mac" ? "Pick one (curl or Homebrew)." : "Run in terminal.", installCmds, step1Done),
    makeStep(2, "Sign in to Antigravity (uses your quota)", "Run once, choose Google or Enterprise SSO.", ["agy login"], false),
    makeStep(3, "Register Chrome bridge (from repo folder)", "Run from the Nara extension folder.", setupCmd, step3Done)
  );
  manual.append(manualSum, steps);

  const live = div("gate-live", '<span class="live-dot" aria-hidden="true"></span><span>Auto-connects once setup completes…</span>');

  inner.append(head, osSeg, quick, manual, live);

  if (c.detail) {
    const det = div("gate-detail");
    det.textContent = c.detail;
    inner.appendChild(det);
  }

  const recheck = document.createElement("button");
  recheck.type = "button";
  recheck.className = "gate-btn secondary";
  recheck.textContent = "↻ Check again now";
  recheck.onclick = () => {
    recheck.disabled = true;
    recheck.textContent = "Checking…";
    postBg({ type: "reconnect" });
  };
  const diagBtn = document.createElement("button");
  diagBtn.type = "button";
  diagBtn.className = "gate-btn secondary gate-diag";
  diagBtn.textContent = "Copy diagnostics";
  diagBtn.onclick = () => copyText(buildDiagnostics(c), diagBtn);
  const acts = div("gate-actions");
  acts.append(recheck, diagBtn);
  inner.appendChild(acts);
  gate.replaceChildren(inner);
}

function buildDiagnostics(c) {
  const m = chrome.runtime?.getManifest?.();
  const ua = navigator.userAgent || "";
  const chromeMatch = ua.match(/Chrome\/[\d.]+/);
  return [
    "Nara Diagnostics",
    `Extension: v${m?.version || "?"}`,
    `Platform: ${navigator.platform || "unknown"} (${gateOs})`,
    `State: ${c.state} (reason: ${c.reason || "none"})`,
    `Detail: ${c.detail || "none"}`,
    `Chrome: ${chromeMatch ? chromeMatch[0] : ua}`,
  ].join("\n");
}

// ---------- mode & model ----------
function showConfig(c) {
  const M = MODES[c.mode] || MODES.ask;
  const modeBtn = $("mode");
  modeBtn.textContent = M.label;
  modeBtn.title = M.title + " · click to switch";
  modeBtn.classList.toggle("auto", c.mode === "auto");
  modeBtn.classList.toggle("plan", c.mode === "plan");
  modeBtn.dataset.mode = c.mode;
  modeBtn.hidden = false;
  curSession = c.sessionId;
  commands = c.commands || commands;
  pk = { models: c.models || [], model: c.model, efforts: c.efforts || [], effort: c.effort };
  renderPicker();
  if (c.usage) updateUsagePill(c.usage.used, c.usage.size);
}
const MODES = {
  ask: { label: "✋ Ask first", title: "Nara asks before clicking or typing on a new site", next: "auto" },
  auto: { label: "⚡ Auto", title: "Nara clicks & types automatically (still asks for sensitive actions)", next: "plan" },
  plan: { label: "📋 Plan", title: "Nara drafts a plan first and waits for your approval", next: "ask" },
};
$("mode").onclick = () => postBg({ type: "mode", mode: (MODES[$("mode").dataset.mode] || MODES.ask).next });

// ---------- model picker (name + description, effort buttons) ----------
let pk = { models: [], model: null, efforts: [], effort: null };
const isOrch = (v) => /orchestrator/.test(v || "");
const HINT = {
  "claude-sonnet-5-5": "Fast & great for browser tasks · recommended",
  "claude-opus-5-5": "Most capable, for complex tasks",
  "gemini-4-neon": "Saves Claude quota",
  "gemini-4-carbon": "Slowest in our tests",
};
const EFFORT_ID = { low: "Low", medium: "Medium", high: "High", xhigh: "Max" };
const shortName = (m) => m.name.replace(/^(Gemini|Claude) /, "");
function renderPicker() {
  const btn = $("modelBtn"), box = $("modelMenu");
  if (!pk.models.length) return;
  const cur = pk.models.find((x) => x.value === pk.model);
  btn.hidden = false;
  btn.innerHTML = '<span class="mname"></span><span class="meff"></span><svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M6 9l6 6 6-6" stroke="currentColor" stroke-width="2" fill="none"/></svg>';
  btn.querySelector(".mname").textContent = cur ? shortName(cur) : "Model";
  btn.querySelector(".meff").textContent = !isOrch(pk.model) && pk.effort ? EFFORT_ID[pk.effort] || pk.effort : "";
  const row = (m) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "mrow"; b.setAttribute("role", "option");
    b.setAttribute("aria-selected", String(m.value === pk.model));
    b.innerHTML = '<span class="mt"><b></b><small></small></span><span class="ck" aria-hidden="true">✓</span>';
    b.querySelector("b").textContent = isOrch(m.value) ? m.name.replace(/^Orchestrator \((.*)\)$/, "Orchestrator $1") : m.name;
    b.querySelector("small").textContent = HINT[m.value] || "";
    b.onclick = () => { pk.model = m.value; postBg({ type: "option", id: "model", value: m.value }); renderPicker(); };
    return b;
  };
  const head = (t) => { const d = document.createElement("div"); d.className = "mhead"; d.textContent = t; return d; };
  const order = (v) => (/^claude-sonnet/.test(v) ? 0 : /^claude/.test(v) ? 1 : 2);
  const normal = pk.models.filter((m) => !isOrch(m.value)).sort((x, y) => order(x.value) - order(y.value));
  const orch = pk.models.filter((m) => isOrch(m.value));
  const parts = [head("Model"), ...normal.map(row)];
  if (orch.length) parts.push(head("Orchestrator · agy delegates tasks to multiple agents"), ...orch.map(row));
  const eff = document.createElement("div");
  eff.className = "meffort";
  if (isOrch(pk.model)) eff.innerHTML = '<div class="mhead">Effort</div><small class="muted">Managed automatically by Orchestrator.</small>';
  else if (pk.efforts.length) {
    eff.innerHTML = '<div class="mhead">Reasoning effort</div><div class="seg" role="radiogroup" aria-label="Effort"></div><small class="muted">Higher is more thorough, but slower & uses more quota.</small>';
    eff.querySelector(".seg").replaceChildren(...pk.efforts.map((x) => {
      const b = document.createElement("button");
      b.type = "button"; b.textContent = EFFORT_ID[x.value] || x.name;
      b.setAttribute("aria-pressed", String(x.value === pk.effort));
      b.onclick = () => { pk.effort = x.value; postBg({ type: "option", id: "thought_level", value: x.value }); renderPicker(); };
      return b;
    }));
  }
  box.replaceChildren(eff, ...parts);   // effort di atas biar gak perlu scroll
}
const openPicker = (open) => {
  $("modelMenu").hidden = !open;
  $("modelBtn").setAttribute("aria-expanded", String(open));
  if (open) { renderPicker(); $("modelMenu").querySelector('[aria-selected="true"]')?.focus(); }
};
$("modelBtn").onclick = (e) => { e.stopPropagation(); openPicker($("modelMenu").hidden); };
$("modelMenu").addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => openPicker(false));
$("modelMenu").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); openPicker(false); $("modelBtn").focus(); }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const rows = [...$("modelMenu").querySelectorAll(".mrow")], i = rows.indexOf(document.activeElement);
    rows[(i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
  }
});

// ---------- lampiran ----------
const TEXTY = /^(text\/|application\/(json|xml|javascript|x-sh|x-yaml|sql))|\.(md|txt|csv|json|js|ts|py|html|css|xml|yml|yaml|sh|sql|log)$/i;
function readFile(f) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    const text = TEXTY.test(f.type) || TEXTY.test(f.name);
    r.onload = () => resolve(text ? { name: f.name, mime: f.type || "text/plain", text: r.result }
      : { name: f.name, mime: f.type || "application/octet-stream", data: r.result.split(",")[1] });
    r.onerror = () => reject(r.error);
    text ? r.readAsText(f) : r.readAsDataURL(f);
  });
}
async function addFiles(list) {
  for (const f of list) {
    if (f.size > 20 * 1024 * 1024) { toast(`${f.name} is too large (max 20 MB).`, true); continue; }
    files.push(await readFile(f));
  }
  renderFiles();
  updateSendBtn();
}
function renderFiles() {
  const box = $("files");
  box.hidden = !files.length;
  box.replaceChildren(...files.map((f, i) => {
    const c = div("chip");
    if (f.mime.startsWith("image/")) { const img = document.createElement("img"); img.src = `data:${f.mime};base64,${f.data}`; img.alt = ""; c.appendChild(img); }
    const s = document.createElement("span"); s.textContent = f.name; c.appendChild(s);
    const x = document.createElement("button"); x.type = "button"; x.textContent = "✕"; x.setAttribute("aria-label", `Remove ${f.name}`);
    x.onclick = () => { files.splice(i, 1); renderFiles(); updateSendBtn(); };
    c.appendChild(x);
    return c;
  }));
}
const menu = $("plusMenu");
const toggleMenu = (open) => { menu.hidden = !open; $("plus").setAttribute("aria-expanded", String(open)); };
$("plus").onclick = (e) => { e.stopPropagation(); toggleMenu(menu.hidden); };
document.addEventListener("click", () => toggleMenu(false));
$("upload").onclick = () => $("fileIn").click();
$("fileIn").onchange = (e) => { addFiles([...e.target.files]); e.target.value = ""; };
$("shot").onclick = async () => {
  try {
    const url = await chrome.tabs.captureVisibleTab(undefined, { format: "jpeg", quality: 75 });
    files.push({ name: "screenshot.jpg", mime: "image/jpeg", data: url.split(",")[1] });
    renderFiles();
    updateSendBtn();
  } catch (e) { toast("Cannot screenshot this tab: " + e.message, true); }
};
input.addEventListener("paste", (e) => {
  const imgs = [...(e.clipboardData?.files || [])];
  if (imgs.length) { e.preventDefault(); addFiles(imgs); }
});

// Drag & drop seluruh panel
const hasFiles = (e) => e.dataTransfer?.types?.includes("Files");
document.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  $("dropZone").hidden = false;
});
document.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $("dropZone").hidden = true;
});
document.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $("dropZone").hidden = true;
  if (e.dataTransfer.files?.length) addFiles([...e.dataTransfer.files]);
});
addEventListener("blur", () => { dragDepth = 0; $("dropZone").hidden = true; });

// ---------- kirim ----------
function updateSendBtn() {
  $("send").disabled = connState.state !== "ready" || busy || (!input.value.trim() && !files.length);
}
function sendCmd(cmd) {
  if (connState.state !== "ready" || busy) return;
  postBg({ type: "send", text: cmd, files: [] });
}
function submit(text) {
  if (connState.state !== "ready" || busy || (!text.trim() && !files.length)) return;
  postBg({ type: "send", text, files });
  input.value = "";
  files = [];
  renderFiles();
  grow();
  updateSendBtn();
}
const grow = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 160) + "px"; };
input.addEventListener("input", () => { grow(); updateSendBtn(); });
input.addEventListener("keydown", (e) => {
  if (!$("scMenu").hidden && scHits.length) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); scSel = (scSel + (e.key === "ArrowDown" ? 1 : -1) + scHits.length) % scHits.length; renderSc(); return; }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); useSc(scHits[scSel]); return; }
    if (e.key === "Escape") { $("scMenu").hidden = true; return; }
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(input.value); }
});
form.addEventListener("submit", (e) => { e.preventDefault(); submit(input.value); });
$("stop").onclick = () => postBg({ type: "stop" });
$("new").onclick = () => postBg({ type: "new" });
$("usageBtn").onclick = () => {
  if (busy) toast("Wait for Nara to finish first", true);
  else sendCmd("/usage");
};

// ---------- voice (Web Speech API) ----------
const SR = self.SpeechRecognition || self.webkitSpeechRecognition;
let rec = null;
$("mic").hidden = !SR;
$("mic").onclick = () => {
  if (rec) { rec.stop(); return; }
  rec = new SR();
  rec.lang = navigator.language || "en-US";
  rec.interimResults = true;
  const base = input.value ? input.value.replace(/\s*$/, " ") : "";
  rec.onresult = (e) => { input.value = base + [...e.results].map((r) => r[0].transcript).join(""); grow(); updateSendBtn(); };
  rec.onerror = (e) => {
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      chrome.tabs.create({ url: chrome.runtime.getURL("mic.html") });
    } else if (e.error !== "no-speech" && e.error !== "aborted") {
      toast("Voice error: " + e.error, true);
    }
  };
  rec.onend = () => { rec = null; $("mic").classList.remove("rec"); input.focus(); };
  $("mic").classList.add("rec");
  rec.start();
};

// ---------- drawer & riwayat sesi (sesi panel + sesi agy CLI) ----------
function setDrawer(which) {
  const showHist = which === "hist", showSet = which === "set";
  $("hist").hidden = !showHist;
  $("set").hidden = !showSet;
  $("histBtn").setAttribute("aria-expanded", String(showHist));
  $("setBtn").setAttribute("aria-expanded", String(showSet));
}

const ago = (iso) => {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
};
function dateBucket(iso) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const d = new Date(iso).getTime();
  if (d >= today) return "Today";
  if (d >= today - 86400000) return "Yesterday";
  if (d >= today - 7 * 86400000) return "Last 7 days";
  return "Older";
}

const normPath = (p) => (p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function renderHist() {
  const q = $("histQ").value.toLowerCase();
  const homeNorm = normPath(home);
  const list = sessions.filter((s) => {
    const fromPanel = normPath(s.cwd) === homeNorm;
    if (histFilter === "panel" && !fromPanel) return false;
    if (histFilter === "cli" && fromPanel) return false;
    return !q || (s.title || "").toLowerCase().includes(q) || (s.cwd || "").toLowerCase().includes(q);
  });
  const box = $("histList");
  if (!list.length) { box.innerHTML = `<div class="muted pad">${sessions.length ? "No matches." : "No sessions yet."}</div>`; return; }

  const frag = document.createDocumentFragment();
  let lastGroup = "";
  for (const s of list) {
    const g = dateBucket(s.updatedAt);
    if (g !== lastGroup) {
      lastGroup = g;
      const hd = div("hgroup");
      hd.textContent = g;
      frag.appendChild(hd);
    }
    const row = div("hrow" + (s.sessionId === curSession ? " cur" : ""));
    const b = document.createElement("button");
    b.type = "button";
    b.className = "hitem";
    const fromPanel = normPath(s.cwd) === homeNorm;
    b.innerHTML = `<span class="t"></span><span class="m"><span class="tag"></span><span class="w"></span></span>`;
    b.querySelector(".t").textContent = s.title || "(untitled)";
    b.querySelector(".tag").textContent = fromPanel ? "panel" : "CLI";
    b.querySelector(".w").textContent = `${ago(s.updatedAt)}${fromPanel ? "" : " · " + (s.cwd || "").split(/[\\/]/).pop()}`;
    b.title = `${s.cwd}\nContinue in terminal: agy -r ${s.sessionId}`;
    b.onclick = () => {
      if (busy) { toast("Wait for Nara to finish or click Stop first", true); return; }
      setDrawer(null);
      postBg({ type: "load", id: s.sessionId, cwd: s.cwd });
    };

    const cp = document.createElement("button");
    cp.type = "button";
    cp.className = "hcopy";
    cp.textContent = "⌘";
    cp.title = `Copy terminal command: agy -r ${s.sessionId}`;
    cp.setAttribute("aria-label", `Copy command agy -r ${s.sessionId}`);
    cp.onclick = (e) => {
      e.stopPropagation();
      navigator.clipboard?.writeText(`agy -r ${s.sessionId}`).then(() => toast("Terminal command copied"))
        .catch(() => toast("Failed to copy", true));
    };

    row.append(b, cp);
    frag.appendChild(row);
  }
  box.replaceChildren(frag);
}

$("histFilter").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-f]");
  if (!btn) return;
  histFilter = btn.dataset.f;
  $("histFilter").querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
  renderHist();
});
$("histBtn").onclick = () => {
  const open = $("hist").hidden;
  setDrawer(open ? "hist" : null);
  if (open) { $("histList").innerHTML = '<div class="muted pad">Loading…</div>'; postBg({ type: "sessions" }); $("histQ").focus(); }
};
$("histClose").onclick = () => setDrawer(null);
$("histQ").oninput = renderHist;

// ---------- active tab chip ----------
$("ctxIcon").onerror = () => ($("ctxIcon").hidden = true);
async function showCtx() {
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const ctx = $("ctx");
  ctx.hidden = !t;
  if (!t) return;
  const url = t.url || "";
  const blocked = !/^(https?|file):/.test(url) || /chromewebstore\.google\.com|chrome\.google\.com\/webstore/i.test(url);
  ctx.classList.toggle("blocked", blocked);
  ctx.title = blocked ? "Browser system page — Nara cannot read or click this tab" : url;
  $("ctxTitle").textContent = (blocked ? "⚠ " : "") + (t.title || url);
  $("ctxIcon").src = t.favIconUrl || "";
  $("ctxIcon").hidden = !t.favIconUrl;
}
chrome.tabs.onActivated.addListener(showCtx);
chrome.tabs.onUpdated.addListener((_, i) => (i.title || i.favIconUrl || i.url) && showCtx());
chrome.windows.onFocusChanged.addListener(showCtx);
showCtx();

// ---------- Appearance & always-allowed sites ----------
const ACCENTS = { "Turmeric (Nara)": "#e3a21a", "Clay": "#d97757", "Blue": "#3b6fd8", "Green": "#2f8f5b", "Purple": "#7c5cc4", "Pink": "#c8487f", "Gray": "#6b6a64" };
let ui = { ...UI_DEFAULT, ...JSON.parse(localStorage.agyUI2 || "{}") };
function saveUI() { localStorage.agyUI2 = JSON.stringify(ui); applyUI(ui); renderSet(); }
function renderSet() {
  $("theme").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === ui.theme)));
  $("accent").querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === ui.accent)));
  $("font").value = ui.font;
  $("fontCustom").hidden = ui.font !== "custom";
  if (document.activeElement !== $("fontCustom")) $("fontCustom").value = ui.fontCustom;
  $("size").value = ui.size;
  $("sizeOut").textContent = ui.size + "px";
}
function renderSites() {
  const box = $("sitesList");
  if (!trustedSites.length) {
    box.innerHTML = '<span class="muted">No always-allowed sites yet.</span>';
    return;
  }
  box.replaceChildren(...trustedSites.map((host) => {
    const chip = div("site-chip");
    const label = document.createElement("span");
    label.textContent = host;
    const x = document.createElement("button");
    x.type = "button";
    x.textContent = "✕";
    x.setAttribute("aria-label", `Remove permission for ${host}`);
    x.onclick = () => {
      trustedSites = trustedSites.filter((h) => h !== host);
      chrome.storage.local.set({ sites: trustedSites });
      toast(`Removed permission for ${host}`);
    };
    chip.append(label, x);
    return chip;
  }));
}
chrome.storage.local.get("sites").then((r) => { trustedSites = r.sites || []; renderSites(); });

$("accent").replaceChildren(...Object.entries(ACCENTS).map(([name, v]) => {
  const b = document.createElement("button");
  b.type = "button"; b.dataset.v = v; b.style.background = v; b.title = name; b.setAttribute("aria-label", "Accent " + name);
  b.onclick = () => { ui.accent = v; saveUI(); };
  return b;
}));
$("theme").querySelectorAll("button").forEach((b) => (b.onclick = () => { ui.theme = b.dataset.v; saveUI(); }));
$("font").onchange = (e) => { ui.font = e.target.value; saveUI(); if (ui.font === "custom") $("fontCustom").focus(); };
$("fontCustom").oninput = (e) => { ui.fontCustom = e.target.value; saveUI(); };
$("size").oninput = (e) => { ui.size = Number(e.target.value); saveUI(); };
$("setReset").onclick = () => { ui = { ...UI_DEFAULT }; saveUI(); };
$("setBtn").onclick = () => setDrawer($("set").hidden ? "set" : null);
$("setClose").onclick = () => setDrawer(null);
// Sync appearance across other panel tabs
addEventListener("storage", (e) => { if (e.key === "agyUI2") { ui = JSON.parse(e.newValue || "{}"); ui = { ...UI_DEFAULT, ...ui }; applyUI(ui); renderSet(); } });
renderSet();

// ---------- shortcuts: saved prompts, optionally scheduled ----------
const EVERY = [0, 60, 1440];   // off, hourly, daily (minutes)
const EVERY_LABEL = { 0: "⏰ off", 60: "⏰ hourly", 1440: "⏰ daily" };
let shortcuts = [], commands = [], scHits = [], scSel = 0, scAll = false;
chrome.storage.local.get("shortcuts").then((r) => (shortcuts = r.shortcuts || []));
chrome.storage.onChanged.addListener((c) => {
  if (c.shortcuts) { shortcuts = c.shortcuts.newValue || []; if (!$("scMenu").hidden) showSc(); }
  if (c.sites) { trustedSites = c.sites.newValue || []; renderSites(); }
});
const saveSc = () => chrome.storage.local.set({ shortcuts });
const CORE_CMDS = {
  usage: "📊", compact: "🗜️", plan: "📋", goal: "🎯", schedule: "⏰",
  browser: "🌐", "grill-me": "💬", teamwork: "👥", learn: "🧠", boost: "🚀", swarm: "🐝",
};
function showSc() {
  const m = /^\/(\S*)$/.exec(input.value);
  if (!scAll && !m) { $("scMenu").hidden = true; return; }
  const q = (m?.[1] || "").toLowerCase();
  const userSc = shortcuts.filter((x) => x.name.toLowerCase().includes(q))
    .map((x) => ({ ...x, group: "Your shortcuts" }));
  const matchedCmds = commands.filter((x) => x.name.toLowerCase().includes(q) || (x.description || "").toLowerCase().includes(q));
  const core = matchedCmds.filter((x) => x.name in CORE_CMDS)
    .map((x) => ({ ...x, cmd: true, icon: CORE_CMDS[x.name], group: "Quick commands" }));
  const skills = matchedCmds.filter((x) => !(x.name in CORE_CMDS))
    .map((x) => ({ ...x, cmd: true, group: "Skills" }));
  scHits = [...userSc, ...core, ...skills];
  scSel = Math.min(scSel, Math.max(0, scHits.length - 1));
  renderSc();
}
function renderSc() {
  const box = $("scMenu");
  box.hidden = false;
  if (!scHits.length) { box.innerHTML = `<div class="muted pad">${shortcuts.length ? "No matches." : "No shortcuts yet. Type a prompt, then + → ⭐ Save."}</div>`; return; }
  const frag = document.createDocumentFragment();
  let lastGroup = "";
  scHits.forEach((x, i) => {
    if (x.group && x.group !== lastGroup) {
      lastGroup = x.group;
      const hd = div("scgroup");
      hd.textContent = lastGroup;
      frag.appendChild(hd);
    }
    const row = div("scitem" + (i === scSel ? " sel" : ""));
    row.setAttribute("role", "option");
    const go = document.createElement("button"); go.type = "button"; go.className = "go";
    go.innerHTML = "<b></b><small></small>";
    go.querySelector("b").textContent = (x.icon ? x.icon + " " : "") + "/" + x.name;
    go.querySelector("small").textContent = x.cmd ? x.description : x.text;
    go.onclick = () => useSc(x);
    if (x.cmd) { row.append(go); frag.appendChild(row); return; }
    const t = document.createElement("button"); t.type = "button"; t.className = "mini" + (x.every ? " on" : "");
    t.textContent = EVERY_LABEL[x.every || 0];
    t.title = "Run automatically on schedule (while Chrome is open)";
    t.onclick = (e) => { e.stopPropagation(); x.every = EVERY[(EVERY.indexOf(x.every || 0) + 1) % EVERY.length]; saveSc(); };
    const del = document.createElement("button"); del.type = "button"; del.className = "mini"; del.textContent = "✕";
    del.setAttribute("aria-label", "Delete shortcut " + x.name);
    del.onclick = (e) => { e.stopPropagation(); shortcuts = shortcuts.filter((y) => y !== x); saveSc(); };
    row.append(go, t, del);
    frag.appendChild(row);
  });
  box.replaceChildren(frag);
  box.querySelector(".scitem.sel")?.scrollIntoView({ block: "nearest" });
}
function useSc(x) {
  if (x.cmd && x.name === "usage" && !busy) {
    scAll = false; $("scMenu").hidden = true;
    input.value = ""; grow(); updateSendBtn();
    sendCmd("/usage");
    return;
  }
  input.value = x.cmd ? `/${x.name} ` : x.text; scAll = false; $("scMenu").hidden = true; grow(); updateSendBtn(); input.focus();
}
input.addEventListener("input", () => { scAll = false; showSc(); });
$("scSave").onclick = () => {
  const text = input.value.trim();
  if (!text) { toast("Type a prompt first before saving as a shortcut.", true); return; }
  const name = text.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter(Boolean).slice(0, 3).join("-") || "shortcut";
  shortcuts.push({ id: Date.now().toString(36), name, text, every: 0 });
  saveSc();
  toast(`Saved as /${name}`);
};
$("scList").onclick = () => { scAll = true; input.value = ""; showSc(); updateSendBtn(); input.focus(); };
document.addEventListener("click", (e) => { if (!e.target.closest("#scMenu, #scList")) { scAll = false; if (!/^\//.test(input.value)) $("scMenu").hidden = true; } });

// Global Escape buat nutup menu / drawer
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("scMenu").hidden) { scAll = false; $("scMenu").hidden = true; input.focus(); return; }
  if (!menu.hidden) { toggleMenu(false); $("plus").focus(); return; }
  if (!$("hist").hidden || !$("set").hidden) { setDrawer(null); input.focus(); }
});

// Mount empty state awal
resetUI();
