// Alat browser yang dipanggil agy (lewat browser_mcp.py → native host → sini).
// Klik/ketik/tombol pakai chrome.debugger (input "asli", isTrusted), baca halaman pakai chrome.scripting.

const attached = new Set();
const shotScale = new Map();   // tabId -> skala screenshot (px gambar / px CSS)
const glowing = new Set();

chrome.debugger.onDetach.addListener(({ tabId }) => attached.delete(tabId));
// Log console & network per tab (dicatat selama debugger nempel di tab itu)
const logs = new Map();   // tabId -> { console: [], net: Map(requestId -> entry) }
const logOf = (id) => logs.get(id) || (logs.set(id, { console: [], net: new Map() }), logs.get(id));
const cap = (arr, n = 300) => { if (arr.length > n) arr.splice(0, arr.length - n); };
const dialogs = new Map();   // tabId -> { type, message } dialog JS yang lagi kebuka
chrome.debugger.onEvent.addListener(({ tabId }, method, p) => {
  if (method === "Page.javascriptDialogOpening") dialogs.set(tabId, { type: p.type, message: p.message });
  if (method === "Page.javascriptDialogClosed") dialogs.delete(tabId);
  const L = logOf(tabId);
  if (method === "Runtime.consoleAPICalled") {
    L.console.push(`[${p.type}] ` + p.args.map((a) => a.value ?? a.description ?? a.type).join(" "));
    cap(L.console);
  } else if (method === "Runtime.exceptionThrown") {
    L.console.push("[exception] " + (p.exceptionDetails.exception?.description || p.exceptionDetails.text));
    cap(L.console);
  } else if (method === "Network.requestWillBeSent") {
    L.net.set(p.requestId, { method: p.request.method, url: p.request.url, type: p.type, status: "…" });
    if (L.net.size > 300) L.net.delete(L.net.keys().next().value);
  } else if (method === "Network.responseReceived") {
    const e = L.net.get(p.requestId); if (e) e.status = p.response.status;
  } else if (method === "Network.loadingFailed") {
    const e = L.net.get(p.requestId); if (e) e.status = "GAGAL " + p.errorText;
  }
});
chrome.tabs.onRemoved.addListener((id) => { attached.delete(id); logs.delete(id); dialogs.delete(id); glowing.delete(id); shotScale.delete(id); });

const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return t;
}

// ---------- grup tab "agy": agy cuma boleh nyentuh tab di grup ini (kayak grup "Claude") ----------
let groupId = null, lastTab = null;   // lastTab = tab yang terakhir dikerjain agy
chrome.storage.session.get(["groupId", "lastTab"]).then((s) => { groupId ??= s.groupId ?? null; lastTab ??= s.lastTab ?? null; });
const remember = () => chrome.storage.session.set({ groupId, lastTab });
// Tab yang masuk grup sendiri (mis. link dari tab grup) juga dapet panel
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (groupId != null && info.groupId === groupId) chrome.sidePanel.setOptions({ tabId, path: "panel.html", enabled: true }).catch(() => {});
});

async function group() {
  if (groupId == null) return null;
  try { await chrome.tabGroups.get(groupId); return groupId; } catch { groupId = null; return null; }
}
async function groupTabs() {
  const g = await group();
  return g == null ? [] : chrome.tabs.query({ groupId: g });
}

// Masukin tab ke grup agy (bikin grupnya kalau belum ada) dan jadiin target kerja
export async function adopt(tabId) {
  let g = await group();
  if (g == null) {
    g = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(g, { title: "Nara", color: "yellow" });
    groupId = g;
  } else if ((await chrome.tabs.get(tabId)).groupId !== g) {
    await chrome.tabs.group({ groupId: g, tabIds: [tabId] });
  }
  lastTab = tabId;
  remember();
  // Tab di grup agy ikut punya panel, jadi pas user pindah ke tab grup panelnya tetap ada
  chrome.sidePanel.setOptions({ tabId, path: "panel.html", enabled: true }).catch(() => {});
}

// Tab target alat: tabId yang diminta (wajib di grup), atau tab terakhir yang dikerjain agy
export async function targetTab(a = {}) {
  const tabs = await groupTabs();
  if (a.tabId) {
    const t = tabs.find((t) => t.id === a.tabId);
    if (t) return t;
    const exists = await chrome.tabs.get(a.tabId).catch(() => null);
    if (exists) throw new Error(`Tab ${a.tabId} di luar grup Nara, gak boleh disentuh. Kosongin tabId aja.`);
    // tab udah gak ada (tabId basi/ngarang) → anggap gak ngasih tabId
  }
  return tabs.find((t) => t.id === lastTab) || tabs.find((t) => t.active) || tabs[0] || null;
}

async function cdp(tabId, method, params = {}) {
  if (!attached.has(tabId)) {
    await chrome.debugger.attach({ tabId }, "1.3");
    attached.add(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable").catch(() => {});
    await chrome.debugger.sendCommand({ tabId }, "Network.enable").catch(() => {});
    await chrome.debugger.sendCommand({ tabId }, "Page.enable").catch(() => {});
  }
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function inPage(tabId, func, args = []) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return r?.result;
}

function waitLoad(tabId, ms = 20000) {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(fn); clearTimeout(t); resolve(); };
    const fn = (id, info) => { if (id === tabId && info.status === "complete") done(); };
    const t = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(fn);
  });
}

// Bingkai kunyit + badge status di tab yang lagi dikontrol Nara
async function glow(tabId) {
  glowing.add(tabId);
  await inPage(tabId, () => {
    if (!document.getElementById("__agy_glow")) {
      const d = document.createElement("div");
      d.id = "__agy_glow";
      d.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;" +
        "box-shadow:inset 0 0 0 3px rgba(227,162,26,.9),inset 0 0 24px rgba(227,162,26,.28);border-radius:4px";
      document.documentElement.appendChild(d);
    }
    if (!document.getElementById("__agy_badge")) {
      const b = document.createElement("div");
      b.id = "__agy_badge";
      b.textContent = "✦ Nara lagi ngontrol tab ini";
      b.style.cssText = "position:fixed;left:50%;bottom:12px;transform:translateX(-50%);pointer-events:none;" +
        "z-index:2147483647;padding:5px 12px;border-radius:999px;background:rgba(41,38,27,.9);color:#faf9f5;" +
        "border:1px solid rgba(227,162,26,.7);font:500 12px/1.3 system-ui,-apple-system,sans-serif;" +
        "box-shadow:0 4px 14px rgba(0,0,0,.22);white-space:nowrap";
      document.documentElement.appendChild(b);
    }
  }).catch(() => {});
}
export async function clearGlow() {
  for (const id of glowing) {
    inPage(id, () => {
      document.getElementById("__agy_glow")?.remove();
      document.getElementById("__agy_badge")?.remove();
    }).catch(() => {});
    if (attached.has(id)) chrome.debugger.detach({ tabId: id }).catch(() => {});
  }
  glowing.clear();
}

// ---------- isi halaman ----------
function readPageInPage(all = false, cap = 150) {
  const SEL = "a[href],button,input,select,textarea,summary,[contenteditable=''],[contenteditable=true]," +
    "[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option]," +
    "[role=switch],[role=combobox],[role=textbox],[role=slider],[onclick],[tabindex]:not([tabindex='-1'])";
  let n = Number(document.documentElement.dataset.agyRefs || 0);
  const lines = [];
  const vh = innerHeight;
  const label = (el) => (el.getAttribute("aria-label") || el.innerText || el.value || el.placeholder ||
    el.title || el.alt || el.name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  // semua elemen, termasuk yang di dalam shadow DOM (open)
  const els = [];
  const walk = (root) => {
    els.push(...root.querySelectorAll(SEL));
    for (const h of root.querySelectorAll("*")) if (h.shadowRoot) walk(h.shadowRoot);
  };
  walk(document);
  let skipped = 0;
  for (const el of els) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || st.visibility === "hidden" || st.display === "none") continue;
    if (el.type === "hidden") continue;
    if (!el.dataset.agyRef) el.dataset.agyRef = "e" + (++n);
    const role = el.getAttribute("role") || (el.tagName === "INPUT" ? "input:" + (el.type || "text") : el.tagName.toLowerCase());
    let extra = "";
    if ("checked" in el && (el.type === "checkbox" || el.type === "radio")) extra += el.checked ? " [x]" : " [ ]";
    if (el.getAttribute("aria-checked")) extra += ` aria-checked=${el.getAttribute("aria-checked")}`;
    if ((el.tagName === "INPUT" || el.tagName === "TEXTAREA") && el.value && el.type !== "password") extra += ` value="${el.value.slice(0, 60)}"`;
    if (el.tagName === "SELECT") extra += ` selected="${el.selectedOptions[0]?.text || ""}"`;
    if (el.disabled) extra += " (disabled)";
    const off = r.bottom < 0 || r.top > vh ? " (di luar layar)" : "";
    if (off && !all) { skipped++; continue; }
    lines.push(`[${el.dataset.agyRef}] ${role} "${label(el)}"${extra}${off}`);
    if (lines.length >= cap) { lines.push(`… (dipotong, ${cap} elemen)`); break; }
  }
  document.documentElement.dataset.agyRefs = n;
  const heads = [...document.querySelectorAll("h1,h2,h3")].slice(0, 20)
    .map((h) => `${h.tagName}: ${h.innerText.replace(/\s+/g, " ").trim().slice(0, 100)}`);
  return `URL: ${location.href}\nJudul: ${document.title}\nScroll: ${Math.round(scrollY)}/${Math.round(document.documentElement.scrollHeight - innerHeight)}\n\n` +
    (heads.length ? "Heading:\n" + heads.join("\n") + "\n\n" : "") + "Elemen interaktif:\n" + lines.join("\n") +
    (skipped ? `\n(${skipped} elemen lain di luar layar: scroll, atau look what=all)` : "");
}

function centerOf(ref) {
  const deep = (ref) => {
    const sel = `[data-agy-ref="${CSS.escape(ref)}"]`;
    const find = (root) => { const e = root.querySelector(sel); if (e) return e;
      for (const h of root.querySelectorAll("*")) if (h.shadowRoot) { const x = find(h.shadowRoot); if (x) return x; } return null; };
    return find(document);
  };
  const el = deep(ref);
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

// ---------- Google Sheets: isi sel gak ada di DOM (canvas), jadi dibaca lewat ekspor CSV ----------
async function sheetReadInPage(gid, sheet, range) {
  const m = location.pathname.match(/\/spreadsheets\/d\/([^/]+)/);
  if (!m) return "Tab ini bukan Google Sheets.";
  const base = `/spreadsheets/d/${m[1]}`;
  const cur = (location.hash.match(/gid=(\d+)/) || location.search.match(/gid=(\d+)/) || [])[1] || "0";
  const unesc = (x) => x.replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(.)/g, "$1");
  // daftar sheet (nama -> gid) dari halaman htmlview
  const idx = await (await fetch(`${base}/htmlview`, { credentials: "include" })).text();
  const tabs = [...idx.matchAll(/name:\s*"((?:[^"\\]|\\.)*)"[^}]*?gid:\s*"?(\d+)/g)].map((x) => ({ name: unesc(x[1]), gid: x[2] }));
  if (sheet) {
    const t = tabs.find((x) => x.name === sheet) || tabs.find((x) => x.name.toLowerCase().includes(sheet.toLowerCase()));
    if (!t) return `Sheet "${sheet}" gak ada. Pilihan: ${tabs.map((x) => x.name).join(" | ")}`;
    gid = t.gid;
  }
  gid = gid ?? cur;
  const r = await fetch(`${base}/htmlview/sheet?headers=true&gid=${gid}`, { credentials: "include" });
  if (!r.ok) return `Gagal baca sheet (HTTP ${r.status}).`;
  const html = await r.text();
  const dec = (h) => h.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").trim();
  const col = (n) => { let s = ""; for (n++; n; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; };
  const colNum = (L) => [...L.toUpperCase()].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  // filter range opsional, mis. "A1:D30" atau "B:B"
  const rg = range && range.toUpperCase().match(/^([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/);
  const c1 = rg ? colNum(rg[1]) : 0, c2 = rg ? colNum(rg[3] || rg[1]) : 1e9;
  const r1 = rg && rg[2] ? +rg[2] : 1, r2 = rg && rg[4] ? +rg[4] : rg && rg[2] && !rg[3] ? +rg[2] : 1e9;
  const lines = [];
  for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...tr[1].matchAll(/<(t[hd])([^>]*)>([\s\S]*?)<\/t[hd]>/g)];
    const row = Number(dec(cells[0]?.[3] || ""));
    if (!row || row < r1 || row > r2) continue;          // baris header kolom / di luar range
    let c = 0;
    const out = [];
    for (const [, , attrs, inner] of cells.slice(1)) {
      const v = dec(inner);
      if (v && c >= c1 && c <= c2) out.push(`${col(c)}${row}=${JSON.stringify(v)}`);
      c += Number((attrs.match(/colspan="?(\d+)/) || [, 1])[1]);
    }
    if (out.length) lines.push(out.join("  "));
  }
  const name = tabs.find((x) => x.gid === String(gid))?.name || gid;
  return `Sheet: ${name}${String(gid) === cur ? " (lagi dibuka)" : ""} · semua sheet: ${tabs.map((x) => x.name).join(" | ")}\n` +
    `Isi sel (alamat asli, nilai hasil hitung, sel kosong gak ditulis):\n` + (lines.join("\n").slice(0, 40000) || "(kosong)");
}

async function sheetWrite(tab, cell, rows) {
  // TSV: sel yang ada tab/enter/kutip dibungkus kutip
  const tsv = rows.map((r) => r.map((v) => {
    const x = v == null ? "" : String(v);
    return /[\t\n"]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x;
  }).join("\t")).join("\n");
  await chrome.tabs.update(tab.id, { active: true });         // clipboard butuh tab yang fokus
  await chrome.windows.update(tab.windowId, { focused: true });
  const w = await cdp(tab.id, "Runtime.evaluate", { expression: `navigator.clipboard.writeText(${JSON.stringify(tsv)}).then(() => "ok")`,
    awaitPromise: true, userGesture: true, returnByValue: true });
  if (w.exceptionDetails) throw new Error("Gak bisa nulis ke clipboard: " + (w.exceptionDetails.exception?.description || w.exceptionDetails.text));
  const box = await inPage(tab.id, () => {
    const el = document.querySelector("#t-name-box");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  if (!box) throw new Error("Name Box Google Sheets gak ketemu. Ini beneran tab Sheets?");
  await pressCombo(tab.id, "Escape");                          // keluar dari mode edit kalau lagi ngedit
  await clickAt(tab.id, box.x, box.y);
  await pressCombo(tab.id, "ctrl+a");
  await cdp(tab.id, "Input.insertText", { text: cell });
  await pressCombo(tab.id, "Enter");
  await sleep(200);
  await pressCombo(tab.id, "ctrl+v");
  await sleep(800);
  return rows.reduce((n, r) => n + r.filter((v) => v != null && v !== "").length, 0);
}

// ---------- input ----------
const KEYS = {
  enter: ["Enter", "Enter", 13, "\r"], tab: ["Tab", "Tab", 9], escape: ["Escape", "Escape", 27], esc: ["Escape", "Escape", 27],
  backspace: ["Backspace", "Backspace", 8], delete: ["Delete", "Delete", 46], space: [" ", "Space", 32, " "],
  arrowup: ["ArrowUp", "ArrowUp", 38], arrowdown: ["ArrowDown", "ArrowDown", 40], arrowleft: ["ArrowLeft", "ArrowLeft", 37],
  arrowright: ["ArrowRight", "ArrowRight", 39], up: ["ArrowUp", "ArrowUp", 38], down: ["ArrowDown", "ArrowDown", 40],
  left: ["ArrowLeft", "ArrowLeft", 37], right: ["ArrowRight", "ArrowRight", 39], home: ["Home", "Home", 36],
  end: ["End", "End", 35], pageup: ["PageUp", "PageUp", 33], pagedown: ["PageDown", "PageDown", 34],
};
const MODS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };

async function pressCombo(tabId, combo) {
  const parts = combo.split("+");
  let mods = 0;
  for (const p of parts.slice(0, -1)) mods |= MODS[p.toLowerCase()] || 0;
  const k = parts[parts.length - 1];
  let def = KEYS[k.toLowerCase()];
  if (!def && k.length === 1) {
    const up = k.toUpperCase();
    def = [k, /[a-z]/i.test(k) ? "Key" + up : /\d/.test(k) ? "Digit" + k : "", up.charCodeAt(0), k];
  }
  if (!def) throw new Error(`Tombol gak dikenal: ${k}`);
  const [key, code, keyCode, text] = def;
  const typing = text && !(mods & 2) && !(mods & 4);
  // Tanpa "commands", Chrome (Linux) gak ngejalanin ctrl+a/c/v/x/z dari input CDP → teks lama gak ke-select dsb.
  const cmd = (mods & 2 || mods & 4) && !(mods & 1) ? { a: "selectAll", c: "copy", v: "paste", x: "cut", z: mods & 8 ? "redo" : "undo", y: "redo" }[k.toLowerCase()] : null;
  await cdp(tabId, "Input.dispatchKeyEvent", { type: typing ? "keyDown" : "rawKeyDown", key, code,
    windowsVirtualKeyCode: keyCode, modifiers: mods, ...(typing ? { text, unmodifiedText: text } : {}), ...(cmd ? { commands: [cmd] } : {}) });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode, modifiers: mods });
}

async function clickAt(tabId, x, y, count = 1, button = "left") {
  await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  for (let c = 1; c <= count; c++) {
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: c });
    await cdp(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: c });
  }
}

// Isi select / checkbox / radio / input langsung, plus event biar framework (React dll) ngeh
function setValueInPage(ref, value) {
  const deep = (ref) => {
    const sel = `[data-agy-ref="${CSS.escape(ref)}"]`;
    const find = (root) => { const e = root.querySelector(sel); if (e) return e;
      for (const h of root.querySelectorAll("*")) if (h.shadowRoot) { const x = find(h.shadowRoot); if (x) return x; } return null; };
    return find(document);
  };
  const el = deep(ref);
  if (!el) return `Ref ${ref} gak ketemu. Panggil read_page lagi.`;
  const v = String(value);
  if (el.tagName === "SELECT") {
    const opt = [...el.options].find((o) => o.value === v) || [...el.options].find((o) => o.text.trim().toLowerCase() === v.toLowerCase())
      || [...el.options].find((o) => o.text.toLowerCase().includes(v.toLowerCase()));
    if (!opt) return `Opsi "${v}" gak ada. Pilihan: ${[...el.options].map((o) => o.text.trim()).join(" | ")}`;
    el.value = opt.value;
  } else if (el.type === "checkbox" || el.type === "radio") {
    el.checked = !/^(false|0|no|off|tidak)$/i.test(v);
  } else if ("value" in el) {
    const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
    set ? set.call(el, v) : (el.value = v);
  } else return `Elemen ${ref} bukan input/select.`;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return `Diisi ${ref} = ${el.tagName === "SELECT" ? el.selectedOptions[0]?.text : el.type === "checkbox" || el.type === "radio" ? el.checked : v}`;
}

// Cari 1 elemen terbaik pakai teks/label. kind: "field" (input/select/textarea) | "click" | "any"
function matchInPage(query, kind) {
  const norm = (t) => (t || "").toLowerCase().replace(/[*:]/g, " ").replace(/\s+/g, " ").trim();
  const q = norm(query);
  if (!q) return null;
  const FIELD = "input:not([type=hidden]):not([type=submit]):not([type=button]),select,textarea,[contenteditable=''],[contenteditable=true],[role=textbox],[role=combobox],[role=checkbox],[role=radio],[role=switch]";
  const CLICK = "a[href],button,summary,input[type=submit],input[type=button],input[type=checkbox],input[type=radio],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick],label";
  const sel = kind === "field" ? FIELD : kind === "click" ? CLICK : FIELD + "," + CLICK;
  const els = [];
  const walk = (root) => { els.push(...root.querySelectorAll(sel)); for (const h of root.querySelectorAll("*")) if (h.shadowRoot) walk(h.shadowRoot); };
  walk(document);
  const labelsOf = (el) => {
    const L = [el.getAttribute("aria-label"), el.placeholder, el.title, el.name, el.id, el.value && el.type && /submit|button/.test(el.type) ? el.value : ""];
    const lb = el.getAttribute("aria-labelledby");
    if (lb) L.push(lb.split(/\s+/).map((i) => document.getElementById(i)?.innerText).join(" "));
    if (el.labels) for (const l of el.labels) L.push(l.innerText);
    if (kind !== "field") L.push(el.innerText);
    if (el.tagName === "SELECT") L.push(el.options[0]?.text);   // "Pilih kota" sering jadi satu-satunya label
    // teks tepat sebelum input (pola umum: <div>Nama</div><input>)
    let prev = el.previousElementSibling || el.parentElement?.previousElementSibling;
    if (prev && prev.innerText && prev.innerText.length < 80) L.push(prev.innerText);
    return L.filter(Boolean).map(norm);
  };
  let best = null;
  for (const el of els) {
    const r = el.getBoundingClientRect(), st = getComputedStyle(el);
    if ((r.width < 2 || r.height < 2) && !(el.type === "checkbox" || el.type === "radio")) continue;
    if (st.visibility === "hidden" || st.display === "none" || el.disabled) continue;
    let score = 0;
    for (const l of labelsOf(el)) {
      if (!l) continue;
      let sc = l === q ? 100 : l.startsWith(q) ? 85 : l.includes(q) ? 70 : q.includes(l) && l.length > 2 ? 55 : 0;
      if (!sc) { const w = q.split(" ").filter((x) => x.length > 1); const hit = w.filter((x) => l.includes(x)).length; sc = w.length ? (hit / w.length) * 50 : 0; }
      score = Math.max(score, sc);
    }
    if (r.bottom > 0 && r.top < innerHeight) score += 5;   // yang kelihatan dulu
    if (score > (best?.score || 30)) best = { el, score };
  }
  if (!best) return null;
  let n = Number(document.documentElement.dataset.agyRefs || 0);
  if (!best.el.dataset.agyRef) { best.el.dataset.agyRef = "e" + (++n); document.documentElement.dataset.agyRefs = n; }
  return { ref: best.el.dataset.agyRef, tag: best.el.tagName, type: best.el.type || best.el.getAttribute("role") || "" };
}

// Cari elemen pakai kata kunci (skor = jumlah kata yang cocok)
function findInPage(text, query) {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  return text.split("\n").filter((l) => /^\[e\d+\]/.test(l))
    .map((l) => [words.filter((w) => l.toLowerCase().includes(w)).length, l])
    .filter(([n]) => n).sort((a, b) => b[0] - a[0]).slice(0, 15).map(([, l]) => l);
}

async function point(tab, a) {
  if (a.ref) {
    const p = await inPage(tab.id, centerOf, [a.ref]);
    if (!p) throw new Error(`Ref ${a.ref} gak ketemu. Panggil read_page lagi.`);
    await sleep(150);
    return p;
  }
  if (typeof a.x === "number" && typeof a.y === "number") {
    const s = shotScale.get(tab.id) || 1;
    return { x: a.x / s, y: a.y / s };
  }
  throw new Error("Kasih ref, atau x dan y.");
}

// ---------- screenshot ----------
async function screenshot(tab) {
  const vp = await inPage(tab.id, () => ({ w: innerWidth, h: innerHeight }));
  const { data } = await cdp(tab.id, "Page.captureScreenshot", { format: "jpeg", quality: 70 });
  const bmp = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob());
  const s = Math.min(1, 1024 / vp.w);                // gambar dalam px CSS (maks lebar 1024: hemat token)
  const W = Math.round(vp.w * s), H = Math.round(vp.h * s);
  const cv = new OffscreenCanvas(W, H);
  cv.getContext("2d").drawImage(bmp, 0, 0, W, H);
  const blob = await cv.convertToBlob({ type: "image/jpeg", quality: 0.6 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const b64 = btoa(bin);
  shotScale.set(tab.id, s);
  return { content: [{ type: "image", data: b64, mimeType: "image/jpeg" },
    { type: "text", text: `Screenshot ${W}x${H}. Koordinat di gambar ini bisa langsung dipakai click x,y.` }] };
}

// ---------- dispatcher ----------
export const ACTIONS = new Set(["fill", "dialog", "click", "type", "key", "scroll", "javascript", "form_input", "hover", "drag", "upload_file", "sheet_write"]);   // butuh izin situs
export const ALWAYS_ASK = new Set(["upload_file"]);   // ngirim file lokal ke situs: selalu ditanya, mode apa pun

const NAME_ALIAS = { press: "key", keys: "key", keypress: "key", input: "type", write: "type", enter_text: "type", fill_form: "fill",
  select: "form_input", set: "form_input", check: "form_input", goto: "navigate", open: "navigate", go: "navigate", sleep: "wait",
  tap: "click", press_button: "click", screenshot_page: "screenshot", read: "read_page", js: "javascript", evaluate: "javascript", write_sheet: "sheet_write" };
// Model kecil sering salah nama argumen: rapihin di sini daripada gagal
export function normalize(name, a) {
  name = NAME_ALIAS[name] || name;
  a = { ...a };
  if (name === "type") a.text ??= a.value ?? a.content;
  if (name === "form_input") a.value ??= a.text ?? a.option ?? a.checked;
  if (name === "key") a.keys ??= a.key ?? a.text;
  if (name === "navigate") a.url ??= a.href ?? a.link;
  if (name === "wait") a.seconds ??= a.time ?? (a.ms ? a.ms / 1000 : undefined);
  if (["click", "hover"].includes(name)) a.text ??= a.label ?? a.name ?? a.target;
  if (["type", "form_input"].includes(name)) a.field ??= a.label ?? a.name ?? a.target;
  if (Array.isArray(a.fields)) a.fields = Object.fromEntries(a.fields.filter((f) => f && f.label).map((f) => [f.label, f.value]));   // [{label,value}] -> {label: value}
  if (name === "sheet_write" && Array.isArray(a.rows) && a.rows.length && !Array.isArray(a.rows[0])) a.rows = a.rows.map((v) => [v]);   // [1,2] -> [[1],[2]]
  if (name === "sheet_write" && !a.rows && a.value !== undefined) a.rows = [[a.value]];
  if (a.ref && !/^e\d+$/.test(a.ref)) { a.text ??= a.ref; delete a.ref; }   // "ref":"Kirim" -> cari pakai teks
  return [name, a];
}

export async function runTool(name, a) {
  try {
    [name, a] = normalize(name, a || {});
    if (name === "wait") { await sleep(Math.min(10, a.seconds || 1) * 1000); return ok("Udah nunggu."); }
    if (name === "tabs_list") {
      const tabs = await groupTabs();
      if (!tabs.length) return ok("Grup Nara masih kosong.");
      return ok("Tab di grup Nara (* = yang lagi dikerjain):\n" +
        tabs.map((t) => `${t.id === lastTab ? "* " : "  "}[${t.id}] ${t.title} — ${t.url}`).join("\n"));
    }
    if (name === "new_tab") {
      const url = /^[a-z]+:/i.test(a.url) ? a.url : "https://" + a.url;
      const cur = await targetTab();
      const t = await chrome.tabs.create({ url, active: true, ...(cur ? { windowId: cur.windowId, index: cur.index + 1 } : {}) });
      await adopt(t.id);
      await waitLoad(t.id);
      return ok(`Tab baru [${t.id}] kebuka: ${url}`);
    }
    if (name === "close_tab") {
      await targetTab(a);   // cuma tab grup
      await chrome.tabs.remove(a.tabId);
      return ok(`Tab [${a.tabId}] ditutup.`);
    }
    if (name === "resize_window") {
      const cur = await targetTab();
      if (!cur) return fail("Grup Nara kosong.");
      await chrome.windows.update(cur.windowId, { state: "normal", width: a.width, height: a.height });
      return ok(`Jendela diubah ke ${a.width}x${a.height}.`);
    }
    if (name === "switch_tab") {
      await targetTab(a);   // nolak kalau di luar grup
      const t = await chrome.tabs.update(a.tabId, { active: true });
      lastTab = t.id;
      remember();
      await chrome.windows.update(t.windowId, { focused: true });
      return ok(`Pindah ke tab [${t.id}] ${t.title}`);
    }

    const tab = await targetTab(a);
    if (!tab) return fail("Grup Nara kosong. Minta user buka halamannya dulu, atau pakai new_tab.");
    lastTab = tab.id;
    remember();
    if (!/^(https?|file):/.test(tab.url || "")) return fail(`Tab ini (${tab.url}) gak bisa dikontrol. Buka halaman web biasa dulu.`);
    const dlg = dialogs.get(tab.id);
    if (dlg && name !== "dialog") return fail(`Ada dialog ${dlg.type} kebuka: "${dlg.message}". Tanganin dulu pakai aksi dialog {accept:true/false}.`);
    await glow(tab.id);

    // target pakai teks/label kalau gak ada ref/koordinat
    if (!a.ref && a.x == null && ["click", "hover", "type", "form_input", "upload_file"].includes(name)) {
      const q = ["type", "form_input"].includes(name) ? a.field : a.text;
      if (q) {
        const hit = await inPage(tab.id, matchInPage, [String(q), ["type", "form_input", "upload_file"].includes(name) ? "field" : "click"]);
        if (!hit) return fail(`Gak nemu elemen "${q}". Panggil look what=page buat liat daftar elemen.`);
        a = { ...a, ref: hit.ref };
      }
    }

    switch (name) {
      case "fill": {   // {fields: {"Label": nilai}} — isi banyak kolom pakai label
        const done = [];
        for (const [label, value] of Object.entries(a.fields || {})) {
          const hit = await inPage(tab.id, matchInPage, [label, "field"]);
          if (!hit) { done.push(`✗ "${label}": gak ketemu`); continue; }
          if (hit.tag === "SELECT" || /checkbox|radio|switch/.test(hit.type)) {
            done.push(`✓ ${label}: ${await inPage(tab.id, setValueInPage, [hit.ref, value])}`);
          } else {
            const p = await point(tab, { ref: hit.ref });
            await clickAt(tab.id, p.x, p.y);
            await pressCombo(tab.id, "ctrl+a");
            await pressCombo(tab.id, "Backspace");
            await cdp(tab.id, "Input.insertText", { text: String(value) });
            done.push(`✓ ${label} [${hit.ref}] = ${String(value).slice(0, 60)}`);
          }
        }
        return done.some((x) => x.startsWith("✗")) ? { ...ok(done.join("\n")), isError: true } : ok(done.join("\n"));
      }
      case "dialog": {
        if (!dlg) return ok("Gak ada dialog yang kebuka.");
        await cdp(tab.id, "Page.handleJavaScriptDialog", { accept: !!a.accept, ...(a.text != null ? { promptText: String(a.text) } : {}) });
        dialogs.delete(tab.id);
        return ok(`Dialog ${dlg.type} di${a.accept ? "terima" : "batalin"}.`);
      }
      case "navigate": {
        if (a.url === "back") await chrome.tabs.goBack(tab.id);
        else if (a.url === "forward") await chrome.tabs.goForward(tab.id);
        else await chrome.tabs.update(tab.id, { url: /^[a-z]+:/i.test(a.url) ? a.url : "https://" + a.url });
        await sleep(300);
        await waitLoad(tab.id);
        const t = await chrome.tabs.get(tab.id);
        await glow(tab.id);
        return ok(`Kebuka: ${t.title} — ${t.url}`);
      }
      case "read_page": return ok(await inPage(tab.id, readPageInPage, [!!a.all, a.all ? 400 : 150]));
      case "get_page_text": {
        const t = await inPage(tab.id, () => document.body.innerText.replace(/\n{3,}/g, "\n\n"));
        return ok(t.length > 30000 ? t.slice(0, 30000) + "\n… (dipotong)" : t);
      }
      case "screenshot": return await screenshot(tab);
      case "click": {
        const p = await point(tab, a);
        await clickAt(tab.id, p.x, p.y, a.count || (a.double ? 2 : 1), a.button || "left");
        await sleep(400);
        return ok(`Diklik di (${Math.round(p.x)}, ${Math.round(p.y)}).`);
      }
      case "type": {
        if (a.ref) { const p = await point(tab, a); await clickAt(tab.id, p.x, p.y); }
        if (a.clear ?? !!a.ref) { await pressCombo(tab.id, "ctrl+a"); await pressCombo(tab.id, "Backspace"); }   // ngetik ke kolom = ganti isinya
        await cdp(tab.id, "Input.insertText", { text: a.text });
        return ok(`Diketik: ${a.text.length > 80 ? a.text.slice(0, 80) + "…" : a.text}`);
      }
      case "key": {
        for (const k of a.keys.trim().split(/\s+/)) await pressCombo(tab.id, k);
        await sleep(300);
        return ok(`Ditekan: ${a.keys}`);
      }
      case "scroll": {
        const p = a.ref ? await point(tab, a) : await inPage(tab.id, () => ({ x: innerWidth / 2, y: innerHeight / 2 }));
        const d = (a.amount || 3) * 120;
        const [dx, dy] = { up: [0, -d], down: [0, d], left: [-d, 0], right: [d, 0] }[a.direction] || [0, d];
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseWheel", x: p.x, y: p.y, deltaX: dx, deltaY: dy });
        await sleep(400);
        return ok(`Di-scroll ${a.direction}.`);
      }
      case "sheet_read": return ok(await inPage(tab.id, sheetReadInPage, [a.gid ?? null, a.sheet ?? null, a.range ?? null]));
      case "sheet_write": {
        const n = await sheetWrite(tab, a.cell, a.rows);
        const [, L, R] = a.cell.toUpperCase().match(/^([A-Z]+)(\d+)$/) || [];
        let check = "";
        if (L) {
          const w = Math.max(...a.rows.map((r) => r.length)), endC = [...L].reduce((x, ch) => x * 26 + ch.charCodeAt(0) - 64, 0) + w - 1;
          let e = ""; for (let k = endC; k; k = Math.floor((k - 1) / 26)) e = String.fromCharCode(65 + (k - 1) % 26) + e;
          check = await inPage(tab.id, sheetReadInPage, [null, null, `${L}${R}:${e}${+R + a.rows.length - 1}`]);
        }
        return ok(`Dipaste ${n} sel mulai ${a.cell}. Hasil di sheet sekarang:\n${check.split("\n").slice(2).join("\n")}`);
      }
      case "find": {
        const hits = findInPage(await inPage(tab.id, readPageInPage, [true, 1000]), a.query);
        return ok(hits.length ? hits.join("\n") : `Gak ada elemen yang cocok sama "${a.query}". Coba read_page atau screenshot.`);
      }
      case "form_input": return ok(await inPage(tab.id, setValueInPage, [a.ref, a.value]));
      case "hover": {
        const p = await point(tab, a);
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
        await sleep(500);
        return ok(`Kursor di (${Math.round(p.x)}, ${Math.round(p.y)}).`);
      }
      case "drag": {
        const from = await point(tab, a);
        const to = await point(tab, { ref: a.to_ref, x: a.to_x, y: a.to_y });
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 });
        for (let i = 1; i <= 10; i++) {   // gerak bertahap biar drag & drop JS ngeh
          await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", button: "left", buttons: 1,
            x: from.x + (to.x - from.x) * i / 10, y: from.y + (to.y - from.y) * i / 10 });
          await sleep(20);
        }
        await cdp(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", clickCount: 1 });
        await sleep(300);
        return ok("Di-drag.");
      }
      case "upload_file": {
        const r = await cdp(tab.id, "Runtime.evaluate", { expression: `(${(r) => { const sel = `[data-agy-ref="${r}"]`; const f = (root) => root.querySelector(sel) || [...root.querySelectorAll("*")].filter((h) => h.shadowRoot).map((h) => f(h.shadowRoot)).find(Boolean) || null; return f(document); }})(${JSON.stringify(a.ref.replace(/[^\w-]/g, ""))})` });
        if (!r.result?.objectId) return fail(`Ref ${a.ref} gak ketemu. Panggil read_page lagi.`);
        await cdp(tab.id, "DOM.setFileInputFiles", { files: a.paths, objectId: r.result.objectId });
        return ok(`Diupload: ${a.paths.join(", ")}`);
      }
      case "read_console": {
        await cdp(tab.id, "Runtime.enable");   // pastiin nyatet
        const c = logOf(tab.id).console.filter((l) => !a.pattern || new RegExp(a.pattern, "i").test(l));
        if (a.clear) logOf(tab.id).console = [];
        return ok(c.length ? c.slice(-100).join("\n") : "Belum ada log console (dicatat sejak Nara mulai ngontrol tab ini; reload halaman kalau perlu dari awal).");
      }
      case "read_network": {
        await cdp(tab.id, "Network.enable");
        const n = [...logOf(tab.id).net.values()].filter((e) => !a.pattern || new RegExp(a.pattern, "i").test(e.url))
          .map((e) => `${e.status} ${e.method} ${e.type || ""} ${e.url.slice(0, 200)}`);
        if (a.clear) logOf(tab.id).net.clear();
        return ok(n.length ? n.slice(-100).join("\n") : "Belum ada request (dicatat sejak Nara mulai ngontrol tab ini; reload halaman kalau perlu dari awal).");
      }
      case "javascript": {
        const r = await cdp(tab.id, "Runtime.evaluate", { expression: a.code, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) return fail("Error JS: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
        const v = r.result?.value;
        const s = v === undefined ? "undefined" : typeof v === "string" ? v : JSON.stringify(v);
        return ok(s.length > 20000 ? s.slice(0, 20000) + "… (dipotong)" : s);
      }
    }
    return fail(`Alat gak dikenal: ${name}`);
  } catch (e) {
    return fail(String(e?.message || e));
  }
}

// Isi halaman buat ditempel di pesan user: model langsung "liat" tanpa panggil look dulu
export async function pageContext(tab) {
  try {
    if (!/^(https?|file):/.test(tab.url || "")) return "";
    const isSheet = /docs\.google\.com\/spreadsheets/.test(tab.url);
    const run = isSheet ? inPage(tab.id, sheetReadInPage, [null, null, null]) : inPage(tab.id, readPageInPage, [false, 80]);
    const t = await Promise.race([run, sleep(4000).then(() => "")]);
    return t ? `[Isi halaman sekarang${isSheet ? " (Google Sheets)" : ""}]\n${t.slice(0, 6000)}\n` : "";
  } catch { return ""; }
}

// Ringkasan halaman setelah aksi, biar model gak perlu putaran tambahan buat ngecek
export async function snapshot(a = {}) {
  try {
    const tab = await targetTab(a);
    if (!tab || !/^(https?|file):/.test(tab.url || "")) return "";
    const dlg = dialogs.get(tab.id);
    if (dlg) return `\n\nDialog ${dlg.type} kebuka: "${dlg.message}" → pakai aksi dialog.`;
    if (/docs\.google\.com\/spreadsheets/.test(tab.url)) return `\n\nTab: ${tab.title} (Google Sheets: cek isi pakai look what=sheet)`;
    const page = await Promise.race([inPage(tab.id, readPageInPage, [false, 60]), sleep(3000).then(() => "")]);
    return page ? "\n\nHalaman sekarang:\n" + page : "";
  } catch { return ""; }
}
