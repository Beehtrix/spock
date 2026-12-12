//! JSON-RPC 2.0 client for talking to `spockd` over a Unix domain socket.

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use crate::daemon::default_socket_path;

#[cfg(unix)]
use std::{
    io::{BufRead as _, BufReader, Write as _},
    os::unix::net::UnixStream,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(6);
const IO_TIMEOUT: Duration = Duration::from_secs(120);

pub struct Client {
    #[cfg(unix)]
    stream: UnixStream,
    #[cfg(not(unix))]
    _unsupported: (),
    next_id: u64,
}

impl Client {
    /// Connects to an already-running `spockd` daemon without spawning one.
    pub fn connect(socket: Option<&Path>) -> Result<Self, String> {
        #[cfg(unix)]
        {
            let path = socket.map(Path::to_path_buf).unwrap_or_else(default_socket_path);
            let stream = UnixStream::connect(&path)
                .map_err(|e| format!("failed to connect to spockd at {}: {e}", path.display()))?;
            let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
            let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
            Ok(Self { stream, next_id: 1 })
        }
        #[cfg(not(unix))]
        {
            let _ = socket;
            Err("spockd Unix domain sockets are only supported on Unix platforms (use `spock daemon serve --stdio`)".into())
        }
    }

    /// Connects to `spockd`, auto-spawning a detached daemon via the current `spock` executable
    /// (`spock daemon serve --socket ...`) if none is running yet.
    pub fn connect_or_start(socket: Option<&Path>) -> Result<Self, String> {
        let path = socket.map(Path::to_path_buf).unwrap_or_else(default_socket_path);
        if let Ok(client) = Self::connect(Some(&path)) {
            return Ok(client);
        }
        spawn_detached(&path)?;
        let deadline = Instant::now() + CONNECT_TIMEOUT;
        let mut backoff = Duration::from_millis(15);
        while Instant::now() < deadline {
            if let Ok(client) = Self::connect(Some(&path)) {
                return Ok(client);
            }
            std::thread::sleep(backoff);
            backoff = (backoff * 2).min(Duration::from_millis(150));
        }
        Self::connect(Some(&path))
            .map_err(|e| format!("timed out waiting for spockd to start: {e}"))
    }

    /// Sends one JSON-RPC 2.0 request and parses the typed result.
    pub fn call<P: Serialize, R: DeserializeOwned>(
        &mut self,
        method: &str,
        params: &P,
    ) -> Result<R, String> {
        #[cfg(unix)]
        {
            let id = self.next_id;
            self.next_id += 1;
            let params_val =
                serde_json::to_value(params).map_err(|e| format!("serialize params: {e}"))?;
            let req = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params_val,
            });
            let mut line =
                serde_json::to_string(&req).map_err(|e| format!("serialize req: {e}"))?;
            line.push('\n');
            self.stream.write_all(line.as_bytes()).map_err(|e| format!("write to spockd: {e}"))?;
            self.stream.flush().map_err(|e| format!("flush to spockd: {e}"))?;

            let mut reader = BufReader::new(&self.stream);
            let mut resp_line = String::new();
            let n =
                reader.read_line(&mut resp_line).map_err(|e| format!("read from spockd: {e}"))?;
            if n == 0 {
                return Err("spockd closed the connection unexpectedly".into());
            }
            let resp: Value = serde_json::from_str(&resp_line)
                .map_err(|e| format!("invalid JSON-RPC response from spockd: {e}"))?;
            if let Some(err) = resp.get("error") {
                let msg =
                    err.get("message").and_then(Value::as_str).unwrap_or("unknown daemon error");
                return Err(msg.to_owned());
            }
            let result = resp.get("result").cloned().unwrap_or(Value::Null);
            serde_json::from_value(result)
                .map_err(|e| format!("decode spockd result for `{method}`: {e}"))
        }
        #[cfg(not(unix))]
        {
            let _ = (method, params);
            Err("spockd client is only supported on Unix platforms".into())
        }
    }
}

/// Spawns a detached `spockd` daemon bound to `socket`.
///
/// Prefers invoking the current executable if it is `spock` (`<exe> daemon serve`), or sibling
/// `spockd` / `spock` binaries so auto-start always works in `cargo test`, `cargo install`,
/// standalone binaries, and `npm/spock-cli`.
pub fn spawn_detached(socket: &Path) -> Result<(), String> {
    let mut cmd = build_daemon_command(socket)?;
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    cmd.spawn().map_err(|e| format!("failed to spawn spockd: {e}"))?;
    Ok(())
}

fn build_daemon_command(socket: &Path) -> Result<Command, String> {
    if let Ok(exe) = std::env::current_exe() {
        let stem = exe.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if stem == "spockd" {
            let mut cmd = Command::new(&exe);
            cmd.arg("--socket").arg(socket);
            return Ok(cmd);
        }
        if stem == "spock" {
            let mut cmd = Command::new(&exe);
            cmd.arg("daemon").arg("serve").arg("--socket").arg(socket);
            return Ok(cmd);
        }
        // Running inside an integration test binary (`target/debug/deps/...`): look for sibling
        // `spockd` or `spock` in parent (`target/debug/`).
        if let Some(dir) = exe.parent() {
            for d in [Some(dir), dir.parent()].into_iter().flatten() {
                let spockd = d.join(if cfg!(windows) { "spockd.exe" } else { "spockd" });
                if spockd.is_file() {
                    let mut cmd = Command::new(spockd);
                    cmd.arg("--socket").arg(socket);
                    return Ok(cmd);
                }
                let spock = d.join(if cfg!(windows) { "spock.exe" } else { "spock" });
                if spock.is_file() {
                    let mut cmd = Command::new(spock);
                    cmd.arg("daemon").arg("serve").arg("--socket").arg(socket);
                    return Ok(cmd);
                }
            }
        }
    }
    let mut cmd = Command::new(PathBuf::from("spock"));
    cmd.arg("daemon").arg("serve").arg("--socket").arg(socket);
    Ok(cmd)
}
