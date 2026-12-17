use serde_json::{json, Value};
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};

#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};

use crate::util;

pub type ClientWriter = Arc<Mutex<Box<dyn Write + Send>>>;

pub struct ServerHandle {
    pub endpoint: PathBuf,
}

impl Drop for ServerHandle {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.endpoint);
    }
}

fn serve_conn<R: Read>(
    reader: R,
    writer: Box<dyn Write + Send>,
    expected_token: Option<String>,
    on_req: Arc<dyn Fn(String, Value, ClientWriter) + Send + Sync>,
) {
    let writer: ClientWriter = Arc::new(Mutex::new(writer));
    let mut br = BufReader::new(reader);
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
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(tok) = expected_token.as_deref() {
            let got = req.get("token").and_then(|v| v.as_str()).unwrap_or("");
            if !util::ct_eq(got.as_bytes(), tok.as_bytes()) {
                return;
            }
        }
        let Some(name) = req.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let args = req.get("args").cloned().unwrap_or_else(|| json!({}));
        on_req(name.to_string(), args, Arc::clone(&writer));
    }
}

pub fn start_server<F>(state_dir: &Path, on_req: F) -> io::Result<ServerHandle>
where
    F: Fn(String, Value, ClientWriter) + Send + Sync + 'static,
{
    start_server_mode(state_dir, util::use_tcp(), on_req)
}

pub fn start_server_mode<F>(state_dir: &Path, use_tcp: bool, on_req: F) -> io::Result<ServerHandle>
where
    F: Fn(String, Value, ClientWriter) + Send + Sync + 'static,
{
    let cb: Arc<dyn Fn(String, Value, ClientWriter) + Send + Sync> = Arc::new(on_req);
    let pid = std::process::id();

    if use_tcp {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let token = util::random_hex(16);
        let endpoint = state_dir.join(format!("browser-{pid}.tcp"));
        let info = json!({
            "host": "127.0.0.1",
            "port": port,
            "token": token,
        });
        fs::write(&endpoint, serde_json::to_vec(&info)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&endpoint, fs::Permissions::from_mode(0o600));
        }

        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else {
                    continue;
                };
                let Ok(writer) = stream.try_clone() else {
                    continue;
                };
                let tok = token.clone();
                let cb_c = Arc::clone(&cb);
                thread::spawn(move || serve_conn(stream, Box::new(writer), Some(tok), cb_c));
            }
        });

        return Ok(ServerHandle { endpoint });
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let endpoint = state_dir.join(format!("browser-{pid}.sock"));
        let _ = fs::remove_file(&endpoint);
        let listener = UnixListener::bind(&endpoint)?;
        let _ = fs::set_permissions(&endpoint, fs::Permissions::from_mode(0o600));

        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else {
                    continue;
                };
                let Ok(writer) = stream.try_clone() else {
                    continue;
                };
                let cb_c = Arc::clone(&cb);
                thread::spawn(move || serve_conn(stream, Box::new(writer), None, cb_c));
            }
        });

        Ok(ServerHandle { endpoint })
    }

    #[cfg(not(unix))]
    {
        Err(io::Error::new(
            ErrorKind::Unsupported,
            "Unix sockets unavailable on this platform",
        ))
    }
}

pub fn connect_panel() -> io::Result<(Box<dyn Read + Send>, Box<dyn Write + Send>, Option<String>)>
{
    let cands: Vec<PathBuf> = if let Ok(sock) = env::var("AGY_PANEL_SOCK") {
        if !sock.is_empty() {
            vec![PathBuf::from(sock)]
        } else {
            discover_endpoints()
        }
    } else {
        discover_endpoints()
    };

    for path in cands {
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        if ext == "tcp" {
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(info) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(host) = info.get("host").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(port) = info.get("port").and_then(|v| v.as_u64()) else {
                continue;
            };
            let Some(token) = info.get("token").and_then(|v| v.as_str()) else {
                continue;
            };
            let Ok(addr) = format!("{host}:{port}").parse::<SocketAddr>() else {
                continue;
            };
            let Ok(stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(5)) else {
                continue;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(600)));
            let Ok(writer) = stream.try_clone() else {
                continue;
            };
            return Ok((Box::new(stream), Box::new(writer), Some(token.to_string())));
        }

        #[cfg(unix)]
        if ext == "sock" {
            let Ok(stream) = UnixStream::connect(&path) else {
                continue;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(600)));
            let Ok(writer) = stream.try_clone() else {
                continue;
            };
            return Ok((Box::new(stream), Box::new(writer), None));
        }
    }

    Err(io::Error::new(
        ErrorKind::NotFound,
        "Nara side panel in Chrome is not open. Open Chrome, press Alt+G once, then try again.",
    ))
}

fn discover_endpoints() -> Vec<PathBuf> {
    let dir = util::state_dir();
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut items: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let is_tcp = name.starts_with("browser-") && name.ends_with(".tcp");
        let is_sock = cfg!(unix) && name.starts_with("browser-") && name.ends_with(".sock");
        if !is_tcp && !is_sock {
            continue;
        }
        let mtime = entry
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        items.push((mtime, p));
    }
    items.sort_by(|a, b| b.0.cmp(&a.0));
    items.into_iter().map(|(_, p)| p).collect()
}
