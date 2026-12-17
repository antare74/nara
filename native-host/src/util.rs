use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub const HOST_NAME: &str = "com.agypanel.host";
pub const EXT_ID: &str = "bnphldjahaddbdkgffnondpbjfidonha";

pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(p) = env::var("USERPROFILE") {
            if !p.is_empty() {
                return PathBuf::from(p);
            }
        }
        let drive = env::var("HOMEDRIVE").unwrap_or_default();
        let path = env::var("HOMEPATH").unwrap_or_default();
        if !drive.is_empty() || !path.is_empty() {
            return PathBuf::from(format!("{drive}{path}"));
        }
    }
    if let Ok(p) = env::var("HOME") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

#[cfg(windows)]
pub fn local_app_data() -> PathBuf {
    env::var("LOCALAPPDATA")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(home_dir)
}

pub fn state_dir() -> PathBuf {
    #[cfg(windows)]
    {
        local_app_data().join("agy-panel")
    }
    #[cfg(not(windows))]
    {
        home_dir().join(".cache").join("agy-panel")
    }
}

pub fn install_bin_path() -> PathBuf {
    #[cfg(windows)]
    {
        local_app_data().join("nara").join("nara-host.exe")
    }
    #[cfg(not(windows))]
    {
        home_dir().join(".local").join("bin").join("nara-host")
    }
}

pub fn use_tcp() -> bool {
    cfg!(windows) || env::var("AGY_PANEL_TRANSPORT").ok().as_deref() == Some("tcp")
}

#[cfg(windows)]
pub fn no_window(cmd: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000) // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
pub fn no_window(cmd: &mut Command) -> &mut Command {
    cmd
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    fs::metadata(p)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable(p: &Path) -> bool {
    p.is_file()
}

fn extra_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let home = home_dir();
    #[cfg(windows)]
    {
        let local = local_app_data();
        dirs.extend([
            home.join(".local").join("bin"),
            home.join(".gemini").join("antigravity-cli").join("bin"),
            local.join("Programs").join("antigravity-cli"),
            local.join("antigravity-cli").join("bin"),
            local.join("Microsoft").join("WinGet").join("Links"),
        ]);
    }
    #[cfg(not(windows))]
    {
        dirs.extend([
            home.join(".local").join("bin"),
            home.join(".gemini").join("antigravity-cli").join("bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/Applications/Antigravity.app/Contents/Resources/app/bin"),
        ]);
    }
    dirs
}

pub fn enriched_path() -> OsString {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|v| env::split_paths(&v).collect())
        .unwrap_or_default();
    for d in extra_bin_dirs() {
        if !d.as_os_str().is_empty() && !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    env::join_paths(dirs).unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
}

pub fn find_agy() -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|v| env::split_paths(&v).collect())
        .unwrap_or_default();
    dirs.extend(extra_bin_dirs());

    #[cfg(windows)]
    let names = ["agy.exe", "agy.cmd", "agy.bat", "agy"];
    #[cfg(not(windows))]
    let names = ["agy"];

    for d in dirs {
        if d.as_os_str().is_empty() {
            continue;
        }
        for n in names {
            let cand = d.join(n);
            if is_executable(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

pub fn check_login(agy: &Path) -> bool {
    let mut cmd = Command::new(agy);
    cmd.args(["login", "--status"])
        .env("PATH", enriched_path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    no_window(&mut cmd);

    let Ok(mut child) = cmd.spawn() else {
        return true;
    };

    let deadline = Instant::now() + Duration::from_secs(8);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return true;
            }
        }
    };

    if status.code() == Some(1) {
        let mut combined = String::new();
        if let Some(mut out) = child.stdout.take() {
            let _ = std::io::Read::read_to_string(&mut out, &mut combined);
        }
        if let Some(mut err) = child.stderr.take() {
            let _ = std::io::Read::read_to_string(&mut err, &mut combined);
        }
        let low = combined.to_lowercase();
        if !low.contains("unknown flag") && !low.contains("unknown command") {
            return false;
        }
    }
    true
}

pub fn random_hex(nbytes: usize) -> String {
    let mut buf = vec![0u8; nbytes];
    if getrandom::getrandom(&mut buf).is_err() {
        // Fallback entropy only if OS RNG fails unexpectedly
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for (i, b) in buf.iter_mut().enumerate() {
            *b = ((t >> ((i % 16) * 4)) & 0xff) as u8 ^ (std::process::id() as u8);
        }
    }
    let mut out = String::with_capacity(nbytes * 2);
    for b in buf {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn norm_path_str(p: &str) -> String {
    if cfg!(windows) {
        p.to_lowercase()
    } else {
        p.to_string()
    }
}
