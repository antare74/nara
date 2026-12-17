use serde_json::json;
use std::env;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::util;

fn pause_if_needed(pause_on_win: bool) {
    if pause_on_win && cfg!(windows) {
        print!("\nPress Enter to close...");
        let _ = io::stdout().flush();
        let mut buf = String::new();
        let _ = io::stdin().lock().read_line(&mut buf);
    }
}

fn install_self() -> io::Result<PathBuf> {
    let target = util::install_bin_path();
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let current = env::current_exe()?;
    let same = match (fs::canonicalize(&current), fs::canonicalize(&target)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if !same {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let tmp = target.with_extension("tmp");
            fs::copy(&current, &tmp)?;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755));
            fs::rename(&tmp, &target)?;
        }
        #[cfg(not(unix))]
        if let Err(e) = fs::copy(&current, &target) {
            if cfg!(windows) && target.exists() {
                let backup = target.with_extension("exe.old");
                let _ = fs::remove_file(&backup);
                fs::rename(&target, &backup)?;
                fs::copy(&current, &target)?;
            } else {
                return Err(e);
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o755));
    }
    Ok(target)
}

fn ensure_agy() -> Option<PathBuf> {
    if let Some(p) = util::find_agy() {
        return Some(p);
    }
    println!("  -> Antigravity CLI (agy) is not installed, installing...");
    #[cfg(windows)]
    let status = Command::new("powershell")
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "irm https://antigravity.google/cli/install.ps1 | iex",
        ])
        .status();
    #[cfg(not(windows))]
    let status = Command::new("sh")
        .args(["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"])
        .status();

    if let Err(e) = status {
        eprintln!("Failed to run agy installer: {e}");
    }
    util::find_agy()
}

fn register_hosts(target: &Path) -> io::Result<()> {
    let manifest = json!({
        "name": util::HOST_NAME,
        "description": "agy Panel host",
        "path": target.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{}/", util::EXT_ID)]
    });
    let manifest_bytes = serde_json::to_string_pretty(&manifest)? + "\n";

    #[cfg(windows)]
    {
        let manifest_path = target
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(format!("{}.json", util::HOST_NAME));
        fs::write(&manifest_path, manifest_bytes)?;
        let manifest_str = manifest_path.to_string_lossy().to_string();
        let local = util::local_app_data();
        let browsers = [
            ("Google Chrome", "Google\\Chrome"),
            ("Google Chrome Beta", "Google\\Chrome Beta"),
            ("Chromium", "Chromium"),
            ("Brave", "BraveSoftware\\Brave-Browser"),
            ("Microsoft Edge", "Microsoft\\Edge"),
            ("Vivaldi", "Vivaldi"),
        ];
        let mut count = 0usize;
        for (label, rel) in browsers {
            if local.join(rel).join("User Data").is_dir() {
                let reg_key = format!("HKCU\\Software\\{rel}\\NativeMessagingHosts\\{}", util::HOST_NAME);
                let res = util::no_window(&mut Command::new("reg"))
                    .args(["add", &reg_key, "/ve", "/t", "REG_SZ", "/d", &manifest_str, "/f"])
                    .output();
                if res.map(|o| o.status.success()).unwrap_or(false) {
                    println!("  [ok] native host -> {label}");
                    count += 1;
                }
            }
        }
        if count == 0 {
            let reg_key = format!("HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\{}", util::HOST_NAME);
            let res = util::no_window(&mut Command::new("reg"))
                .args(["add", &reg_key, "/ve", "/t", "REG_SZ", "/d", &manifest_str, "/f"])
                .output();
            if res.map(|o| o.status.success()).unwrap_or(false) {
                println!("  [ok] native host -> Google Chrome (default)");
            }
        }
    }

    #[cfg(not(windows))]
    {
        let home = util::home_dir();
        let (base, browsers): (PathBuf, &[&str]) = if cfg!(target_os = "macos") {
            (
                home.join("Library").join("Application Support"),
                &[
                    "Google/Chrome",
                    "Google/Chrome Beta",
                    "Chromium",
                    "BraveSoftware/Brave-Browser",
                    "Microsoft Edge",
                    "Vivaldi",
                ],
            )
        } else {
            (
                home.join(".config"),
                &[
                    "google-chrome",
                    "google-chrome-beta",
                    "chromium",
                    "BraveSoftware/Brave-Browser",
                    "microsoft-edge",
                    "vivaldi",
                ],
            )
        };

        let mut count = 0usize;
        for b in browsers {
            let bdir = base.join(b);
            if bdir.is_dir() {
                let nh = bdir.join("NativeMessagingHosts");
                fs::create_dir_all(&nh)?;
                fs::write(nh.join(format!("{}.json", util::HOST_NAME)), &manifest_bytes)?;
                println!("  [ok] native host -> {b}");
                count += 1;
            }
        }
        if count == 0 {
            let def = browsers[0];
            let nh = base.join(def).join("NativeMessagingHosts");
            fs::create_dir_all(&nh)?;
            fs::write(nh.join(format!("{}.json", util::HOST_NAME)), &manifest_bytes)?;
            println!("  [ok] native host -> {def} (default)");
        }
    }

    Ok(())
}

fn register_mcp(agy: &Path, target: &Path) {
    let target_str = target.to_string_lossy().to_string();
    let _ = util::no_window(&mut Command::new(agy))
        .args(["mcp", "add", "browser", &target_str, "mcp"])
        .output();
    let _ = util::no_window(&mut Command::new(agy))
        .args(["mcp", "enable", "browser"])
        .output();
    println!("  [ok] agy CLI can now control Chrome via the browser MCP server");

    if let Ok(out) = util::no_window(&mut Command::new(agy))
        .args(["mcp", "list"])
        .output()
    {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let has_pw = stdout.lines().any(|l| {
            let low = l.to_lowercase();
            l.split_whitespace().next() == Some("chrome")
                && low.contains("enabled")
                && low.contains("playwright")
        });
        if has_pw {
            let _ = util::no_window(&mut Command::new(agy))
                .args(["mcp", "disable", "chrome"])
                .output();
            println!("  [ok] disabled legacy Playwright MCP (browser tools are now provided by Nara)");
        }
    }
}

pub fn run(pause_on_win: bool) -> i32 {
    println!("Nara Native Host Setup (v{})", env!("CARGO_PKG_VERSION"));

    let target = match install_self() {
        Ok(p) => {
            println!("  [ok] host installed: {}", p.display());
            p
        }
        Err(e) => {
            eprintln!("Failed to install nara-host: {e}");
            pause_if_needed(pause_on_win);
            return 1;
        }
    };

    let Some(agy) = ensure_agy() else {
        eprintln!("Antigravity CLI (agy) is not installed.");
        if cfg!(windows) {
            eprintln!("Install manually in PowerShell: irm https://antigravity.google/cli/install.ps1 | iex");
        } else {
            eprintln!("Install manually in Terminal: curl -fsSL https://antigravity.google/cli/install.sh | bash");
        }
        pause_if_needed(pause_on_win);
        return 1;
    };
    println!("  [ok] agy: {}", agy.display());

    if let Err(e) = register_hosts(&target) {
        eprintln!("Failed to register Native Messaging Host: {e}");
        pause_if_needed(pause_on_win);
        return 1;
    }

    register_mcp(&agy, &target);

    if util::check_login(&agy) {
        println!("  [ok] agy is signed in");
    } else {
        println!("  -> opening Antigravity (agy) sign-in...");
        let _ = Command::new(&agy).arg("login").status();
    }

    println!();
    println!("Setup complete!");
    println!("If the extension isn't loaded yet: chrome://extensions -> Developer mode -> Load unpacked");
    println!("The Nara panel in Chrome will connect automatically within a few seconds (Alt+G).");
    pause_if_needed(pause_on_win);
    0
}

pub fn uninstall() -> i32 {
    println!("Nara Native Host Uninstall");

    #[cfg(windows)]
    {
        let browsers = [
            "Google\\Chrome",
            "Google\\Chrome Beta",
            "Chromium",
            "BraveSoftware\\Brave-Browser",
            "Microsoft\\Edge",
            "Vivaldi",
        ];
        for rel in browsers {
            let reg_key = format!("HKCU\\Software\\{rel}\\NativeMessagingHosts\\{}", util::HOST_NAME);
            let res = util::no_window(&mut Command::new("reg"))
                .args(["delete", &reg_key, "/f"])
                .output();
            if res.map(|o| o.status.success()).unwrap_or(false) {
                println!("  [ok] removed registry entry -> {rel}");
            }
        }
        let target = util::install_bin_path();
        if let Some(dir) = target.parent() {
            let manifest_path = dir.join(format!("{}.json", util::HOST_NAME));
            if manifest_path.exists() && fs::remove_file(&manifest_path).is_ok() {
                println!("  [ok] removed manifest -> {}", manifest_path.display());
            }
        }
    }

    #[cfg(not(windows))]
    {
        let home = util::home_dir();
        let (base, browsers): (PathBuf, &[&str]) = if cfg!(target_os = "macos") {
            (
                home.join("Library").join("Application Support"),
                &[
                    "Google/Chrome",
                    "Google/Chrome Beta",
                    "Chromium",
                    "BraveSoftware/Brave-Browser",
                    "Microsoft Edge",
                    "Vivaldi",
                ],
            )
        } else {
            (
                home.join(".config"),
                &[
                    "google-chrome",
                    "google-chrome-beta",
                    "chromium",
                    "BraveSoftware/Brave-Browser",
                    "microsoft-edge",
                    "vivaldi",
                ],
            )
        };
        for b in browsers {
            let mf = base
                .join(b)
                .join("NativeMessagingHosts")
                .join(format!("{}.json", util::HOST_NAME));
            if mf.exists() && fs::remove_file(&mf).is_ok() {
                println!("  [ok] removed native host -> {b}");
            }
        }
    }

    if let Some(agy) = util::find_agy() {
        let res = util::no_window(&mut Command::new(&agy))
            .args(["mcp", "remove", "browser"])
            .output();
        if res.map(|o| o.status.success()).unwrap_or(false) {
            println!("  [ok] removed browser MCP server from agy");
        }
    }

    let state = util::state_dir();
    if state.exists() && fs::remove_dir_all(&state).is_ok() {
        println!("  [ok] removed cache -> {}", state.display());
    }

    let target = util::install_bin_path();
    #[cfg(windows)]
    {
        if let Some(dir) = target.parent() {
            let old = target.with_extension("exe.old");
            if old.exists() {
                let _ = fs::remove_file(&old);
            }
            if target.exists() && fs::remove_file(&target).is_err() {
                let cmd_line = format!(
                    "ping 127.0.0.1 -n 2 > NUL & del /F /Q \"{}\" & rmdir \"{}\" 2>NUL",
                    target.display(),
                    dir.display()
                );
                let _ = util::no_window(&mut Command::new("cmd"))
                    .args(["/C", &cmd_line])
                    .spawn();
                println!("  [ok] binary scheduled for removal on exit: {}", target.display());
            } else {
                if !target.exists() {
                    println!("  [ok] removed binary -> {}", target.display());
                }
                let _ = fs::remove_dir(dir);
            }
        }
    }
    #[cfg(not(windows))]
    {
        if target.exists() && fs::remove_file(&target).is_ok() {
            println!("  [ok] removed binary -> {}", target.display());
        }
    }

    println!();
    println!("Uninstall complete!");
    println!("Optional cleanup:");
    println!("  1. Remove extension at chrome://extensions -> Nara -> Remove");
    println!("  2. Sign out of agy if desired: agy logout");
    0
}
