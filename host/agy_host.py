#!/usr/bin/env python3
"""Native host for Nara (agy Panel).

Chrome  <-(native messaging)->  host  <-(stdio JSON-RPC)->  `agy acp`
                                  ^
                                  └─(unix socket / tcp)─ browser_mcp.py  (run by agy as an MCP server)

Messages to/from extension:
  ext -> host : {"t":"acp","msg":{...}}          forwarded to agy stdin
                {"t":"tool_result","id":..,"result":{...}}
  host -> ext : {"t":"ready","mcp":{...}}        once, after agy & socket are ready
                {"t":"acp","msg":{...}}          lines from agy stdout
                {"t":"tool","id":..,"name":..,"args":{...}}
                {"t":"error","text":..}
Host exits when Chrome closes the port (stdin EOF) -> agy is terminated too.
"""
import hmac, json, os, secrets, shutil, socket, struct, subprocess, sys, threading

HERE = os.path.dirname(os.path.abspath(__file__))
IS_WIN = sys.platform == "win32"
STATE_DIR = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "agy-panel") if IS_WIN else os.path.expanduser("~/.cache/agy-panel")
USE_TCP = IS_WIN or not hasattr(socket, "AF_UNIX") or os.environ.get("AGY_PANEL_TRANSPORT") == "tcp"
NO_WIN = getattr(subprocess, "CREATE_NO_WINDOW", 0) if IS_WIN else 0
out_lock = threading.Lock()


def send(obj):
    data = json.dumps(obj).encode()
    if len(data) > 1_000_000:  # Chrome native messaging host -> extension limit
        data = json.dumps({"t": "error", "text": "agy message too large (>1MB), dropped"}).encode()
    with out_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
        sys.stdout.buffer.flush()


def read_exact(n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sys.stdin.buffer.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def read_msg():
    raw = read_exact(4)
    if not raw:
        return None
    length = struct.unpack("<I", raw)[0]
    body = read_exact(length)
    if not body:
        return None
    return json.loads(body)


def find_agy():
    # Chrome jalanin host dengan PATH minimal → cari juga di lokasi install umum
    if IS_WIN:
        local = os.environ.get("LOCALAPPDATA", "")
        candidates = [
            os.path.expanduser(r"~\.local\bin"),
            os.path.expanduser(r"~\.gemini\antigravity-cli\bin"),
            os.path.join(local, "Programs", "antigravity-cli") if local else "",
            os.path.join(local, "antigravity-cli", "bin") if local else "",
            os.path.join(local, "Microsoft", "WinGet", "Links") if local else "",
        ]
        extra = [p for p in candidates if p]
    else:
        extra = [os.path.expanduser(p) for p in ("~/.local/bin", "~/.gemini/antigravity-cli/bin", "/opt/homebrew/bin", "/usr/local/bin")]
    return shutil.which("agy", path=os.pathsep.join([os.environ.get("PATH", "")] + extra))


def check_login(agy):
    try:
        res = subprocess.run([agy, "login", "--status"], capture_output=True, text=True, timeout=8, creationflags=NO_WIN)
        if res.returncode == 1:
            msg = ((res.stdout or "") + "\n" + (res.stderr or "")).lower()
            if "unknown flag" not in msg and "unknown command" not in msg:
                return False
    except (OSError, subprocess.SubprocessError):
        pass
    return True


# ---------- jembatan alat browser (browser_mcp.py <-> extension) ----------
waiting = {}          # id permintaan -> koneksi socket browser_mcp yang nunggu jawaban
waiting_lock = threading.Lock()
next_id = [0]


def serve_conn(conn, expected_token=None):
    try:
        f = conn.makefile("rwb")
        for line in f:
            try:
                req = json.loads(line)
            except ValueError:
                continue
            if expected_token is not None and not hmac.compare_digest(str(req.get("token") or ""), expected_token):
                return
            with waiting_lock:
                next_id[0] += 1
                rid = next_id[0]
                waiting[rid] = f
            send({"t": "tool", "id": rid, "name": req["name"], "args": req.get("args") or {}})
    finally:
        conn.close()


def accept_loop(srv, expected_token=None):
    while True:
        try:
            conn, _ = srv.accept()
        except OSError:
            break
        threading.Thread(target=serve_conn, args=(conn, expected_token), daemon=True).start()


def start_server(state_dir):
    if USE_TCP:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen()
        token = secrets.token_hex(16)
        endpoint = os.path.join(state_dir, f"browser-{os.getpid()}.tcp")
        with open(endpoint, "w", encoding="utf-8") as fp:
            json.dump({"host": "127.0.0.1", "port": srv.getsockname()[1], "token": token}, fp)
        if not IS_WIN:
            os.chmod(endpoint, 0o600)
        threading.Thread(target=accept_loop, args=(srv, token), daemon=True).start()
        return endpoint, srv
    endpoint = os.path.join(state_dir, f"browser-{os.getpid()}.sock")
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(endpoint)
    os.chmod(endpoint, 0o600)
    srv.listen()
    threading.Thread(target=accept_loop, args=(srv, None), daemon=True).start()
    return endpoint, srv


def answer_tool(rid, result):
    with waiting_lock:
        f = waiting.pop(rid, None)
    if f:
        try:
            f.write((json.dumps(result) + "\n").encode())
            f.flush()
        except OSError:
            pass


# ---------- main ----------
def ensure_mcp(agy):
    """Server MCP "browser" didaftarin global sekali (dipakai panel + agy di terminal).
    Panel gak ngirim server sendiri lagi: dua server namanya sama bikin agy bingung."""
    script = os.path.join(HERE, "browser_mcp.py")
    try:
        lst = subprocess.run([agy, "mcp", "list"], capture_output=True, text=True, timeout=20, creationflags=NO_WIN).stdout
        line = next((l for l in lst.splitlines() if l.split()[:1] == ["browser"]), "")
        if os.path.normcase(script) in os.path.normcase(line) and "enabled" in line.lower():
            return
        subprocess.run([agy, "mcp", "add", "browser", sys.executable, "-I", script], capture_output=True, timeout=20, creationflags=NO_WIN)
        subprocess.run([agy, "mcp", "enable", "browser"], capture_output=True, timeout=20, creationflags=NO_WIN)
    except (OSError, subprocess.SubprocessError):
        pass


def main():
    if IS_WIN:
        import msvcrt
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)

    agy = find_agy()
    if not agy:
        send({"t": "status", "code": "no_agy", "text": "Antigravity CLI (agy) is not installed."})
        return
    if not check_login(agy):
        send({"t": "status", "code": "need_login", "text": "Antigravity CLI (agy) is not signed in."})
        return
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    endpoint, srv = start_server(STATE_DIR)

    ensure_mcp(agy)
    log_path = os.path.join(STATE_DIR, "agy-acp.log")
    log = open(log_path, "w")
    proc = subprocess.Popen([agy, "acp"], cwd=os.path.expanduser("~"), stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=log, bufsize=0, creationflags=NO_WIN)

    def pump_agy():
        for line in proc.stdout:
            line = line.strip()
            if line:
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                # Panel doesn't need raw image/file payloads during session replay; strip to stay under Chrome's 1MB limit
                c = (msg.get("params") or {}).get("update", {}).get("content")
                if isinstance(c, dict):
                    c.pop("data", None)
                    if isinstance(c.get("resource"), dict):
                        c["resource"].pop("blob", None)
                        c["resource"].pop("text", None)
                send({"t": "acp", "msg": msg})
        send({"t": "error", "text": f"agy exited (code {proc.wait()}). Check {log_path}"})

    threading.Thread(target=pump_agy, daemon=True).start()
    send({"t": "ready", "cwd": os.path.expanduser("~"), "mcp": {
        "name": "browser",
        "command": sys.executable,
        "args": ["-I", os.path.join(HERE, "browser_mcp.py")],
        "env": [{"name": "AGY_PANEL_SOCK", "value": endpoint}],
    }})

    try:
        while True:
            msg = read_msg()
            if msg is None:
                break
            if msg.get("t") == "acp":
                proc.stdin.write((json.dumps(msg["msg"]) + "\n").encode())
                proc.stdin.flush()
            elif msg.get("t") == "tool_result":
                answer_tool(msg["id"], msg["result"])
    finally:
        proc.terminate()
        try:
            srv.close()
        except OSError:
            pass
        try:
            os.unlink(endpoint)
        except OSError:
            pass


if __name__ == "__main__":
    main()
