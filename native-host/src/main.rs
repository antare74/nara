mod host;
mod ipc;
mod mcp;
mod setup;
mod util;

use std::env;
use std::io::IsTerminal;
use std::process;

fn print_help() {
    println!(
        "nara-host {}\n\nUsage:\n  nara-host             Setup interaktif (atau native host saat dipanggil Chrome)\n  nara-host setup       Pasang native host, install agy jika belum ada, & cek login\n  nara-host uninstall   Hapus native host, cache, & MCP browser\n  nara-host mcp         Jalankan server MCP browser (dipanggil agy)\n  nara-host host        Jalankan Chrome Native Messaging host\n  nara-host --version   Tampilkan versi",
        env!("CARGO_PKG_VERSION")
    );
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let code = match args.get(1).map(|s| s.as_str()) {
        Some("setup") => setup::run(false),
        Some("uninstall") => setup::uninstall(),
        Some("mcp") => mcp::run(),
        Some("host") => host::run(),
        Some("--version") | Some("-V") => {
            println!("nara-host {}", env!("CARGO_PKG_VERSION"));
            0
        }
        Some("--help") | Some("-h") => {
            print_help();
            0
        }
        _ => {
            let from_chrome = args.iter().any(|a| a.starts_with("chrome-extension://"));
            if from_chrome || !std::io::stdin().is_terminal() {
                host::run()
            } else {
                setup::run(true)
            }
        }
    };
    process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::fs;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::sync::mpsc;
    use std::time::Duration;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let base = if cfg!(unix) && std::path::Path::new("/tmp").is_dir() {
            std::path::PathBuf::from("/tmp")
        } else {
            env::temp_dir()
        };
        let dir = base.join(format!("nt-{tag}-{}", process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ct_eq_and_random_hex_work() {
        assert!(util::ct_eq(b"abc123", b"abc123"));
        assert!(!util::ct_eq(b"abc123", b"abc124"));
        assert!(!util::ct_eq(b"abc", b"abcd"));

        let h = util::random_hex(16);
        assert_eq!(h.len(), 32);
        assert!(h.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn mcp_tools_schema_contains_look_and_act() {
        let schema = mcp::tools_schema();
        let arr = schema.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["name"], "look");
        assert_eq!(arr[1]["name"], "act");
        assert_eq!(arr[1]["inputSchema"]["required"], json!(["actions"]));
    }

    #[test]
    fn tcp_ipc_valid_and_invalid_token() {
        let dir = temp_dir("tcp");
        let (tx, rx) = mpsc::channel();
        let srv = ipc::start_server_mode(&dir, true, move |name, args, writer| {
            let _ = tx.send((name, args));
            let mut w = writer.lock().unwrap();
            let _ = w.write_all(b"{\"ok\":true}\n");
            let _ = w.flush();
        })
        .unwrap();

        let info: Value = serde_json::from_str(&fs::read_to_string(&srv.endpoint).unwrap()).unwrap();
        let addr: SocketAddr = format!("{}:{}", info["host"].as_str().unwrap(), info["port"].as_u64().unwrap())
            .parse()
            .unwrap();
        let token = info["token"].as_str().unwrap();

        // Invalid token must be rejected without invoking handler
        let mut bad = TcpStream::connect(addr).unwrap();
        bad.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        bad.write_all(b"{\"name\":\"look\",\"args\":{},\"token\":\"wrong\"}\n")
            .unwrap();
        bad.flush().unwrap();
        let mut bad_buf = String::new();
        let _ = BufReader::new(bad).read_line(&mut bad_buf);
        assert!(bad_buf.is_empty());
        assert!(rx.try_recv().is_err());

        // Valid token succeeds
        let mut good = TcpStream::connect(addr).unwrap();
        good.write_all(format!("{{\"name\":\"look\",\"args\":{{\"what\":\"page\"}},\"token\":\"{token}\"}}\n").as_bytes())
            .unwrap();
        good.flush().unwrap();
        let (name, args) = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(name, "look");
        assert_eq!(args, json!({"what": "page"}));

        let mut resp = String::new();
        BufReader::new(good).read_line(&mut resp).unwrap();
        assert_eq!(resp.trim(), "{\"ok\":true}");

        drop(srv);
        assert!(!dir.join("browser-missing.tcp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn unix_ipc_roundtrip() {
        use std::os::unix::net::UnixStream;
        let dir = temp_dir("unix");
        let srv = ipc::start_server_mode(&dir, false, |name, _args, writer| {
            let mut w = writer.lock().unwrap();
            let _ = w.write_all(format!("{{\"got\":\"{name}\"}}\n").as_bytes());
            let _ = w.flush();
        })
        .unwrap();

        let mut s = UnixStream::connect(&srv.endpoint).unwrap();
        s.write_all(b"{\"name\":\"act\",\"args\":{\"actions\":[]}}\n")
            .unwrap();
        s.flush().unwrap();
        let mut resp = String::new();
        BufReader::new(s).read_line(&mut resp).unwrap();
        assert_eq!(resp.trim(), "{\"got\":\"act\"}");

        drop(srv);
        let _ = fs::remove_dir_all(&dir);
    }
}
