use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Stdout, Write};
use std::path::Path;
use std::process::{self, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use crate::ipc::{self, ClientWriter};
use crate::util;

const MAX_NATIVE_BYTES: usize = 1_000_000;
const MAX_READ_BYTES: usize = 16_000_000;

fn send_msg(out: &Mutex<Stdout>, val: &Value) {
    let mut data = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    if data.len() > MAX_NATIVE_BYTES {
        data = serde_json::to_vec(&json!({
            "t": "error",
            "text": "agy message too large (>1MB), dropped"
        }))
        .unwrap_or_else(|_| b"{}".to_vec());
    }
    let len = (data.len() as u32).to_le_bytes();
    let Ok(mut guard) = out.lock() else {
        return;
    };
    let _ = guard.write_all(&len);
    let _ = guard.write_all(&data);
    let _ = guard.flush();
}

fn read_msg(stdin: &mut impl Read) -> Option<Value> {
    let mut hdr = [0u8; 4];
    stdin.read_exact(&mut hdr).ok()?;
    let len = u32::from_le_bytes(hdr) as usize;
    if len > MAX_READ_BYTES {
        return None;
    }
    let mut buf = vec![0u8; len];
    stdin.read_exact(&mut buf).ok()?;
    serde_json::from_slice(&buf).ok()
}

fn ensure_mcp(agy: &Path) {
    let Ok(exe) = env::current_exe() else {
        return;
    };
    let exe_str = exe.to_string_lossy().to_string();
    let exe_norm = util::norm_path_str(&exe_str);
    let path_env = util::enriched_path();

    let mut list_cmd = Command::new(agy);
    list_cmd.args(["mcp", "list"]).env("PATH", &path_env);
    util::no_window(&mut list_cmd);
    if let Ok(output) = list_cmd.output() {
        let stdout = String::from_utf8_lossy(&output.stdout);
        let browser_line = stdout
            .lines()
            .find(|l| l.split_whitespace().next() == Some("browser"))
            .unwrap_or("");
        if util::norm_path_str(browser_line).contains(&exe_norm)
            && browser_line.to_lowercase().contains("enabled")
        {
            return;
        }
    }

    let mut add_cmd = Command::new(agy);
    add_cmd.args(["mcp", "add", "browser", &exe_str, "mcp"]).env("PATH", &path_env);
    util::no_window(&mut add_cmd);
    let _ = add_cmd.output();

    let mut en_cmd = Command::new(agy);
    en_cmd.args(["mcp", "enable", "browser"]).env("PATH", &path_env);
    util::no_window(&mut en_cmd);
    let _ = en_cmd.output();
}

fn strip_heavy_content(msg: &mut Value) {
    let Some(c) = msg
        .get_mut("params")
        .and_then(|p| p.get_mut("update"))
        .and_then(|u| u.get_mut("content"))
        .and_then(|c| c.as_object_mut())
    else {
        return;
    };
    c.remove("data");
    if let Some(res) = c.get_mut("resource").and_then(|r| r.as_object_mut()) {
        res.remove("blob");
        res.remove("text");
    }
}

pub fn run() -> i32 {
    let out = Arc::new(Mutex::new(io::stdout()));

    let Some(agy) = util::find_agy() else {
        send_msg(
            &out,
            &json!({
                "t": "status",
                "code": "no_agy",
                "text": "Antigravity CLI (agy) is not installed."
            }),
        );
        return 0;
    };

    if !util::check_login(&agy) {
        send_msg(
            &out,
            &json!({
                "t": "status",
                "code": "need_login",
                "text": "Antigravity CLI (agy) is not signed in."
            }),
        );
        return 0;
    }

    let state_dir = util::state_dir();
    if let Err(e) = fs::create_dir_all(&state_dir) {
        send_msg(
            &out,
            &json!({"t": "error", "text": format!("Failed to create state directory: {e}")}),
        );
        return 1;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700));
    }

    let waiting: Arc<Mutex<HashMap<u64, ClientWriter>>> = Arc::new(Mutex::new(HashMap::new()));
    let next_id = Arc::new(AtomicU64::new(0));

    let out_ipc = Arc::clone(&out);
    let waiting_ipc = Arc::clone(&waiting);
    let next_id_ipc = Arc::clone(&next_id);
    let server = match ipc::start_server(&state_dir, move |name, args, writer| {
        let rid = next_id_ipc.fetch_add(1, Ordering::Relaxed) + 1;
        if let Ok(mut map) = waiting_ipc.lock() {
            map.insert(rid, writer);
        }
        send_msg(
            &out_ipc,
            &json!({
                "t": "tool",
                "id": rid,
                "name": name,
                "args": args
            }),
        );
    }) {
        Ok(s) => s,
        Err(e) => {
            send_msg(
                &out,
                &json!({"t": "error", "text": format!("Failed to start host IPC: {e}")}),
            );
            return 1;
        }
    };

    let log_path = state_dir.join("agy-acp.log");
    let stderr_cfg = match File::create(&log_path) {
        Ok(f) => Stdio::from(f),
        Err(_) => Stdio::null(),
    };
    let home = util::home_dir();
    let mut cmd = Command::new(&agy);
    cmd.arg("acp")
        .current_dir(&home)
        .env("PATH", util::enriched_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(stderr_cfg);
    util::no_window(&mut cmd);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            send_msg(
                &out,
                &json!({"t": "error", "text": format!("Failed to start agy acp: {e}")}),
            );
            return 1;
        }
    };

    let mut child_stdin = child.stdin.take().expect("piped stdin");
    let child_stdout = child.stdout.take().expect("piped stdout");
    let child_arc = Arc::new(Mutex::new(child));
    let shutting_down = Arc::new(AtomicBool::new(false));

    let out_pump = Arc::clone(&out);
    let child_pump = Arc::clone(&child_arc);
    let shutdown_pump = Arc::clone(&shutting_down);
    let log_for_pump = log_path.clone();
    let endpoint_for_pump = server.endpoint.clone();
    thread::spawn(move || {
        let mut br = BufReader::new(child_stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match br.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(mut msg) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            strip_heavy_content(&mut msg);
            send_msg(&out_pump, &json!({"t": "acp", "msg": msg}));
        }
        if shutdown_pump.load(Ordering::Relaxed) {
            return;
        }
        let code_str = child_pump
            .lock()
            .ok()
            .and_then(|mut c| c.wait().ok())
            .and_then(|s| s.code())
            .map(|c| c.to_string())
            .unwrap_or_else(|| "?".to_string());
        let tail = fs::read_to_string(&log_for_pump)
            .ok()
            .map(|s| {
                let t = s.trim();
                let tail_start = t.char_indices().rev().nth(400).map(|(i, _)| i).unwrap_or(0);
                t[tail_start..].trim().to_string()
            })
            .filter(|s| !s.is_empty());
        let text = match tail {
            Some(snippet) => format!("agy exited (code {code_str}): {snippet}"),
            None => format!("agy exited (code {code_str}). Check {}", log_for_pump.display()),
        };
        send_msg(&out_pump, &json!({ "t": "error", "text": text }));
        let _ = fs::remove_file(&endpoint_for_pump);
        process::exit(1);
    });

    let exe_str = env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "nara-host".to_string());
    send_msg(
        &out,
        &json!({
            "t": "ready",
            "cwd": home.to_string_lossy(),
            "mcp": {
                "name": "browser",
                "command": exe_str,
                "args": ["mcp"],
                "env": [{"name": "AGY_PANEL_SOCK", "value": server.endpoint.to_string_lossy()}]
            }
        }),
    );

    let agy_bg = agy.clone();
    thread::spawn(move || ensure_mcp(&agy_bg));

    let mut stdin = io::stdin().lock();
    while let Some(msg) = read_msg(&mut stdin) {
        match msg.get("t").and_then(|v| v.as_str()) {
            Some("acp") => {
                if let Some(inner) = msg.get("msg") {
                    if let Ok(line) = serde_json::to_string(inner) {
                        let _ = child_stdin.write_all(line.as_bytes());
                        let _ = child_stdin.write_all(b"\n");
                        let _ = child_stdin.flush();
                    }
                }
            }
            Some("tool_result") => {
                if let Some(rid) = msg.get("id").and_then(|v| v.as_u64()) {
                    let writer = waiting.lock().ok().and_then(|mut m| m.remove(&rid));
                    if let Some(w) = writer {
                        if let Some(res) = msg.get("result") {
                            if let Ok(line) = serde_json::to_string(res) {
                                if let Ok(mut wg) = w.lock() {
                                    let _ = wg.write_all(line.as_bytes());
                                    let _ = wg.write_all(b"\n");
                                    let _ = wg.flush();
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    shutting_down.store(true, Ordering::Relaxed);
    if let Ok(mut c) = child_arc.lock() {
        let _ = c.kill();
        let _ = c.wait();
    }
    drop(server);
    0
}
