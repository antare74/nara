#!/usr/bin/env python3
"""MCP server (stdio) buat agy: alat ngontrol Chrome. Tiap panggilan diterusin lewat unix socket
ke agy_host.py → extension yang beneran ngejalanin di tab."""
import glob, json, os, socket, sys

SOCK = os.environ.get("AGY_PANEL_SOCK", "")
IS_WIN = sys.platform == "win32"
CACHE = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "agy-panel") if IS_WIN else os.path.expanduser("~/.cache/agy-panel")


def connect():
    """Socket dari panel (env), atau, kalau dipanggil dari agy di terminal, socket panel terbaru yang masih hidup."""
    if SOCK:
        cands = [SOCK]
    else:
        paths = glob.glob(os.path.join(CACHE, "browser-*.tcp"))
        if hasattr(socket, "AF_UNIX"):
            paths.extend(glob.glob(os.path.join(CACHE, "browser-*.sock")))
        cands = sorted(paths, key=os.path.getmtime, reverse=True)

    for path in cands:
        s = None
        try:
            if path.endswith(".tcp"):
                with open(path, encoding="utf-8") as fp:
                    info = json.load(fp)
                s = socket.create_connection((info["host"], int(info["port"])), timeout=5)
                return s, info["token"]
            if hasattr(socket, "AF_UNIX"):
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.connect(path)
                return s, None
        except (OSError, ValueError, KeyError, TypeError):
            if s:
                s.close()
    raise OSError("panel agy di Chrome belum kebuka. Buka Chrome, tekan Alt+G sekali, terus coba lagi")
TAB = {"tabId": {"type": "integer", "description": "ID tab. Kosongin = tab yang lagi aktif."}}


def tool(name, desc, props=None, required=()):
    return {"name": name, "description": desc,
            "inputSchema": {"type": "object", "properties": {**TAB, **(props or {})}, "required": list(required)}}


# Cuma 2 alat: agy wajib baca skema tiap alat sekali (1 putaran model per alat), jadi makin dikit makin cepat.
TOOLS = [
    tool("look", "Liat browser. what: page (elemen interaktif yang kelihatan + ref [eN], default) | all (seluruh halaman) | "
         "find (cari elemen, isi query) | text (teks halaman) | screenshot | sheet (isi sel Google Sheets: sheet?, range?) | "
         "tabs (tab di grup Nara) | console | network (pattern? = filter regex).",
         {"what": {"type": "string", "enum": ["page", "all", "find", "text", "screenshot", "sheet", "tabs", "console", "network"]},
          "query": {"type": "string"}, "sheet": {"type": "string"}, "range": {"type": "string"}, "pattern": {"type": "string"}}),
    tool("act", "Jalanin aksi berurutan (berhenti di yang gagal); hasilnya + ringkasan halaman sesudahnya. "
         "Gabungin semua langkah yang udah jelas dalam satu panggilan. Tiap aksi: name + argumen yang dipakai aja. "
         "fill {fields:[{label,value}]} isi form pakai label · click {text | ref | x,y; button?, count?} · type {text; field? | ref?} · "
         "key {keys:'Enter' / 'ctrl+a Backspace'} · form_input {field | ref, value} (select/checkbox) · hover {text|ref} · "
         "drag {ref|x,y → to_ref|to_x,to_y} · scroll {direction, amount?} · navigate {url | 'back' | 'forward'} · new_tab {url} · "
         "switch_tab / close_tab {tabId} · sheet_write {cell, rows} (Google Sheets, rows = baris berisi nilai) · upload_file {ref, paths} · "
         "dialog {accept} · javascript {code} · wait {seconds}. "
         "Contoh: actions=[{name:'fill', fields:[{label:'Email', value:'a@b.id'}]}, {name:'click', text:'Kirim'}]",
         {"actions": {"type": "array", "minItems": 1, "items": {"type": "object", "required": ["name"], "properties": {
             "name": {"type": "string", "enum": ["fill", "click", "type", "key", "form_input", "hover", "drag", "scroll", "navigate",
                                                  "new_tab", "switch_tab", "close_tab", "sheet_write", "upload_file", "dialog",
                                                  "javascript", "wait", "resize_window"]},
             "fields": {"type": "array", "items": {"type": "object", "required": ["label", "value"],
                        "properties": {"label": {"type": "string"}, "value": {"type": "string"}}}},
             "text": {"type": "string"}, "field": {"type": "string"}, "ref": {"type": "string"},
             "value": {"type": "string"}, "keys": {"type": "string"}, "url": {"type": "string"},
             "x": {"type": "number"}, "y": {"type": "number"}, "button": {"type": "string"}, "count": {"type": "integer"},
             "clear": {"type": "boolean"}, "direction": {"type": "string"}, "amount": {"type": "integer"},
             "to_ref": {"type": "string"}, "to_x": {"type": "number"}, "to_y": {"type": "number"},
             "cell": {"type": "string"}, "rows": {"type": "array", "items": {"type": "array", "items": {"type": "string"}}},
             "paths": {"type": "array", "items": {"type": "string"}}, "accept": {"type": "boolean"},
             "code": {"type": "string"}, "seconds": {"type": "number"}, "tabId": {"type": "integer"},
             "width": {"type": "integer"}, "height": {"type": "integer"}}}}}, ("actions",)),
]


def call_browser(name, args):
    s, token = connect()
    s.settimeout(600)   # bisa lama: nunggu user jawab izin di panel
    f = s.makefile("rwb")
    payload = {"name": name, "args": args}
    if token is not None:
        payload["token"] = token
    f.write((json.dumps(payload) + "\n").encode())
    f.flush()
    line = f.readline()
    s.close()
    if not line:
        return {"content": [{"type": "text", "text": "Extension gak ngejawab."}], "isError": True}
    return json.loads(line)


def send(o):
    sys.stdout.write(json.dumps(o) + "\n")
    sys.stdout.flush()


def main():
    for line in sys.stdin:
        m = json.loads(line)
        mid, method = m.get("id"), m.get("method")
        if mid is None:
            continue  # notifikasi (mis. notifications/initialized)
        if method == "initialize":
            res = {"protocolVersion": m["params"].get("protocolVersion", "2025-06-18"),
                   "capabilities": {"tools": {}}, "serverInfo": {"name": "agy-browser", "version": "0.2.0"}}
        elif method == "tools/list":
            res = {"tools": TOOLS}
        elif method == "tools/call":
            try:
                res = call_browser(m["params"]["name"], m["params"].get("arguments") or {})
            except OSError as e:
                res = {"content": [{"type": "text", "text": f"Gak nyambung ke Chrome: {e}"}], "isError": True}
        else:
            res = {}
        send({"jsonrpc": "2.0", "id": mid, "result": res})


if __name__ == "__main__":
    main()
