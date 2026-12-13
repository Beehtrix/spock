//! End-to-end integration tests for `spockd`, `spock daemon`, `spock trace {check,gen,drive}`,
//! and hardened `spock mcp`.

use std::{
    fs,
    io::{BufRead as _, BufReader, Write as _},
    path::Path,
    process::{Command, Stdio},
};

use serde_json::{Value, json};
use spock_cli::daemon::{
    client::Client,
    protocol::{
        SessionChooseParams, SessionChooseResult, SessionFinishParams, SessionFinishResult,
        SessionOpenParams, SessionOpenResult, SessionPushParams, SessionPushResult,
        SessionStepsParams, SessionStepsResult, StatusInfo, TraceCheckParams, TraceCheckResult,
        TraceGenParams, TraceGenResult,
    },
};

const LEDGER_SPEC: &str = r#"
struct State {
    free: Int,
    held: Int,
    #ever_reserved: Bool,
}

impl State {
    action init() -> State {
        State { free: 2, held: 0, #ever_reserved: false }
    }

    action reserve(self) -> State {
        require self.free > 0;
        State {
            free: self.free - 1,
            held: self.held + 1,
            #ever_reserved: true,
        }
    }

    action release(self) -> State {
        require self.held > 0;
        State {
            ..self,
            free: self.free + 1,
            held: self.held - 1,
        }
    }

    action next(self) -> State {
        any {
            self.reserve(),
            self.release(),
        }
    }

    fn conserved(self) -> Bool {
        self.free >= 0
            && self.held >= 0
            && self.free + self.held == 2
            && (self.held > 0 ==> self.#ever_reserved)
    }
}

spec main {
    init = State::init;
    next = State::next;
}

model small {
    spec = main;
    invariants = [State::conserved];
}
"#;

fn spock_bin() -> &'static str {
    env!("CARGO_BIN_EXE_spock")
}

fn write_spec(dir: &Path) -> std::path::PathBuf {
    let p = dir.join("ledger.spock");
    fs::write(&p, LEDGER_SPEC).expect("write spec");
    p
}

#[test]
fn trace_gen_and_check_roundtrip_all_strategies() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let spec = write_spec(tmp.path());

    for strategy in ["coverage", "random", "bfs"] {
        let out = Command::new(spock_bin())
            .args([
                "trace",
                "gen",
                spec.to_str().unwrap(),
                "--strategy",
                strategy,
                "--count",
                "1",
                "--steps",
                "10",
                "--seed",
                "42",
                "--no-daemon",
            ])
            .output()
            .expect("run spock trace gen");
        assert!(
            out.status.success(),
            "trace gen ({strategy}) failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let ndjson = String::from_utf8(out.stdout).expect("utf8");
        assert!(ndjson.lines().count() >= 2, "expected >=2 events for {strategy}, got:\n{ndjson}");
        // Ghost `#ever_reserved` must be omitted by default so traces match real implementations.
        assert!(!ndjson.contains("#ever_reserved"), "ghost field leaked into trace:\n{ndjson}");

        // Pipe generated NDJSON into `spock trace check <spec> -` and verify 100% conformance!
        let mut child = Command::new(spock_bin())
            .args(["trace", "check", spec.to_str().unwrap(), "-", "--no-daemon"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn spock trace check");
        child.stdin.as_mut().unwrap().write_all(ndjson.as_bytes()).unwrap();
        let check_out = child.wait_with_output().expect("wait check");
        assert!(
            check_out.status.success(),
            "generated trace ({strategy}) did not conform!\nndjson:\n{ndjson}\nstdout:\n{}\nstderr:\n{}",
            String::from_utf8_lossy(&check_out.stdout),
            String::from_utf8_lossy(&check_out.stderr),
        );
    }

    // Legacy `spock trace <spec> <trace>` (without `check` subcommand) must keep working.
    let trace_file = tmp.path().join("legacy.ndjson");
    fs::write(
        &trace_file,
        "{\"action\":\"State::init\",\"state\":{\"free\":2,\"held\":0}}\n\
         {\"action\":\"State::reserve\",\"state\":{\"free\":1,\"held\":1}}\n\
         {\"action\":\"State::release\",\"state\":{\"free\":2,\"held\":0}}\n",
    )
    .unwrap();
    let legacy = Command::new(spock_bin())
        .args([
            "trace",
            spec.to_str().unwrap(),
            trace_file.to_str().unwrap(),
            "--require-all-actions",
            "--no-daemon",
        ])
        .output()
        .expect("legacy spock trace");
    assert!(
        legacy.status.success(),
        "legacy `spock trace` failed: {}",
        String::from_utf8_lossy(&legacy.stderr)
    );
}

#[test]
fn trace_drive_passes_on_valid_driver_and_shrinks_buggy_driver() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let spec = write_spec(tmp.path());

    // Valid Python SUT driver speaking Spock's JSON stdio protocol.
    let ok_driver = tmp.path().join("ok_driver.py");
    fs::write(
        &ok_driver,
        r#"
import json, sys
free, held = 2, 0
for raw in sys.stdin:
    msg = json.loads(raw)
    op = msg["op"]
    if op == "quit":
        break
    if op == "reset":
        free, held = 2, 0
        print(json.dumps({"state": {"free": free, "held": held}}), flush=True)
    elif op == "step":
        act = msg["action"]
        if act.endswith("reserve") and free > 0:
            free -= 1; held += 1
        elif act.endswith("release") and held > 0:
            free += 1; held -= 1
        print(json.dumps({"state": {"free": free, "held": held}}), flush=True)
"#,
    )
    .unwrap();

    let ok_out = Command::new(spock_bin())
        .args([
            "trace",
            "drive",
            spec.to_str().unwrap(),
            "--runs",
            "4",
            "--steps",
            "12",
            "--seed",
            "7",
            "--require-all-actions",
            "--json",
            "--",
            "python3",
            ok_driver.to_str().unwrap(),
        ])
        .output()
        .expect("run spock trace drive (ok)");
    assert!(
        ok_out.status.success(),
        "valid driver failed:\nstdout={}\nstderr={}",
        String::from_utf8_lossy(&ok_out.stdout),
        String::from_utf8_lossy(&ok_out.stderr),
    );
    let ok_json: Value = serde_json::from_slice(&ok_out.stdout).expect("valid drive JSON");
    assert_eq!(ok_json["passed"], true);
    assert_eq!(ok_json["covered_actions"].as_array().unwrap().len(), 2);

    // Buggy driver: forgets to decrement `free` on the 2nd consecutive `reserve` (held == 1 -> 2).
    let bug_driver = tmp.path().join("bug_driver.py");
    fs::write(
        &bug_driver,
        r#"
import json, sys
free, held = 2, 0
for raw in sys.stdin:
    msg = json.loads(raw)
    op = msg["op"]
    if op == "quit":
        break
    if op == "reset":
        free, held = 2, 0
        print(json.dumps({"state": {"free": free, "held": held}}), flush=True)
    elif op == "step":
        act = msg["action"]
        if act.endswith("reserve") and free > 0:
            if held == 1:
                held += 1  # BUG: forgot to decrement free!
            else:
                free -= 1; held += 1
        elif act.endswith("release") and held > 0:
            free += 1; held -= 1
        print(json.dumps({"state": {"free": free, "held": held}}), flush=True)
"#,
    )
    .unwrap();

    let saved = tmp.path().join("repro.ndjson");
    let bug_out = Command::new(spock_bin())
        .args([
            "trace",
            "drive",
            spec.to_str().unwrap(),
            "--runs",
            "10",
            "--steps",
            "20",
            "--seed",
            "3",
            "--strategy",
            "random",
            "--save-trace",
            saved.to_str().unwrap(),
            "--json",
            "--",
            "python3",
            bug_driver.to_str().unwrap(),
        ])
        .output()
        .expect("run spock trace drive (buggy)");
    assert!(!bug_out.status.success(), "expected buggy driver to fail");
    let bug_json: Value = serde_json::from_slice(&bug_out.stdout).expect("buggy drive JSON");
    assert_eq!(bug_json["passed"], false);
    // Minimal reproducer for this bug is exactly 2 steps (reserve, reserve)!
    let fail_steps = bug_json["failure"]["steps"].as_u64().unwrap();
    assert!(fail_steps <= 2, "expected shrunk failure <= 2 steps, got {fail_steps}: {bug_json}");
    assert!(saved.is_file(), "expected --save-trace to write repro.ndjson");

    // Re-checking the saved failing trace via `spock trace check` must reproduce the failure!
    let recheck = Command::new(spock_bin())
        .args(["trace", "check", spec.to_str().unwrap(), saved.to_str().unwrap(), "--no-daemon"])
        .output()
        .expect("recheck saved trace");
    assert!(!recheck.status.success(), "saved failing trace should fail `spock trace check`");
}

#[cfg(unix)]
#[test]
fn spockd_warm_cache_live_drive_session_and_permissions() {
    use std::os::unix::fs::PermissionsExt as _;

    let tmp = tempfile::tempdir().expect("tempdir");
    let spec = write_spec(tmp.path());
    let sock = tmp.path().join("spockd-test.sock");

    // Start daemon via `spock daemon start`.
    let start = Command::new(spock_bin())
        .args(["daemon", "start", "--socket", sock.to_str().unwrap(), "--json"])
        .output()
        .expect("spock daemon start");
    assert!(start.status.success(), "start failed: {}", String::from_utf8_lossy(&start.stderr));

    // Verify hardened 0o600 socket permissions.
    let mode = fs::metadata(&sock).expect("stat socket").permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "spockd socket must be 0o600, got {:o}", mode);

    let mut client = Client::connect(Some(&sock)).expect("connect spockd");

    // 1. trace.check miss -> hit on warm JIT cache.
    let ndjson = "{\"action\":\"State::init\",\"state\":{\"free\":2,\"held\":0}}\n\
                  {\"action\":\"State::reserve\",\"state\":{\"free\":1,\"held\":1}}\n";
    let params = TraceCheckParams {
        spec: spec.to_str().unwrap().into(),
        model: None,
        root: None,
        trace_path: None,
        ndjson: ndjson.into(),
        require_all_actions: false,
        require_actions: Vec::new(),
        require_all_fields: false,
        require_fields: Vec::new(),
        max_stutters: None,
        max_states: None,
        want_json_report: false,
    };
    let r1: TraceCheckResult = client.call("trace.check", &params).expect("trace.check 1");
    assert!(r1.passed && !r1.cache_hit);
    let r2: TraceCheckResult = client.call("trace.check", &params).expect("trace.check 2");
    assert!(r2.passed && r2.cache_hit);

    // 2. trace.gen reuses warm cache.
    let gen_res: TraceGenResult = client
        .call(
            "trace.gen",
            &TraceGenParams {
                spec: spec.to_str().unwrap().into(),
                model: None,
                root: None,
                strategy: Some("coverage".into()),
                count: Some(2),
                steps: Some(8),
                seed: Some(11),
                max_states: None,
                include_ghost: false,
            },
        )
        .expect("trace.gen");
    assert!(gen_res.cache_hit);
    assert_eq!(gen_res.traces.len(), 2);
    assert_eq!(gen_res.covered_actions.len(), 2);

    // 3. Full interactive drive session: open -> push init -> steps -> choose -> push -> finish.
    let opened: SessionOpenResult = client
        .call(
            "session.open",
            &SessionOpenParams {
                spec: spec.to_str().unwrap().into(),
                model: None,
                root: None,
                name: Some("drive-test".into()),
            },
        )
        .expect("session.open");
    assert!(opened.cache_hit);

    let p0: SessionPushResult = client
        .call(
            "session.push",
            &SessionPushParams {
                session_id: opened.session_id.clone(),
                event_json: "{\"action\":\"State::init\",\"state\":{\"free\":2,\"held\":0}}".into(),
            },
        )
        .expect("push init");
    assert!(p0.accepted && p0.matched == 1);

    let steps: SessionStepsResult = client
        .call(
            "session.steps",
            &SessionStepsParams {
                session_id: opened.session_id.clone(),
                limit: Some(16),
                include_next_state: true,
                include_ghost: false,
            },
        )
        .expect("session.steps");
    assert!(!steps.deadlock);
    assert_eq!(steps.steps.len(), 1);
    assert_eq!(steps.steps[0].action, "State::reserve");

    let chosen: SessionChooseResult = client
        .call(
            "session.choose",
            &SessionChooseParams {
                session_id: opened.session_id.clone(),
                strategy: Some("coverage".into()),
                seed: Some(1),
                include_next_state: true,
            },
        )
        .expect("session.choose");
    let next = chosen.step.expect("chosen step");
    assert_eq!(next.action, "State::reserve");
    let p1: SessionPushResult = client
        .call(
            "session.push",
            &SessionPushParams {
                session_id: opened.session_id.clone(),
                event_json: json!({
                    "action": next.action,
                    "state": next.next_state.unwrap(),
                })
                .to_string(),
            },
        )
        .expect("push reserve");
    assert!(p1.accepted && p1.matched == 2);

    let fin: SessionFinishResult = client
        .call(
            "session.finish",
            &SessionFinishParams {
                session_id: opened.session_id,
                require_all_actions: false,
                require_actions: Vec::new(),
                require_all_fields: true,
                require_fields: Vec::new(),
                max_stutters: None,
            },
        )
        .expect("session.finish");
    assert!(fin.passed && fin.matched == 2, "unexpected finish result: {fin:?}");

    let status: StatusInfo = client.call("status", &json!({})).expect("status");
    assert_eq!(status.active_sessions, 0);
    assert_eq!(status.cached_models.len(), 1);

    // Stop daemon cleanly.
    let stop = Command::new(spock_bin())
        .args(["daemon", "stop", "--socket", sock.to_str().unwrap()])
        .output()
        .expect("spock daemon stop");
    assert!(stop.status.success());
}

#[cfg(unix)]
#[test]
fn spock_mcp_hardened_stdio_protocol_and_root_containment() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let workspace = tmp.path().join("ws");
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&workspace).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let spec = write_spec(&workspace);
    let outside_spec = write_spec(&outside);
    let sock = tmp.path().join("mcp-spockd.sock");

    let mut child = Command::new(spock_bin())
        .args(["mcp", "--socket", sock.to_str().unwrap(), "--root", workspace.to_str().unwrap()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn spock mcp");

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    fn rpc(
        stdin: &mut std::process::ChildStdin,
        stdout: &mut BufReader<std::process::ChildStdout>,
        msg: Value,
    ) -> Value {
        writeln!(stdin, "{}", serde_json::to_string(&msg).unwrap()).unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        let n = stdout.read_line(&mut line).expect("read MCP response");
        assert!(n > 0, "MCP server closed stdout unexpectedly");
        serde_json::from_str(&line).expect("valid MCP JSON")
    }

    // 1. Initialize handshake.
    let init = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "test-client", "version": "0.1.0" }
            }
        }),
    );
    assert_eq!(init["result"]["serverInfo"]["name"], "spock-mcp");
    assert!(init["result"]["instructions"].as_str().unwrap().contains("spockd"));

    // Send initialized notification (no response expected).
    writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .unwrap();
    stdin.flush().unwrap();

    // 2. Verify all 14 tools are listed.
    let list = rpc(
        &mut stdin,
        &mut stdout,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    );
    let tools = list["result"]["tools"].as_array().expect("tools array");
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    for expected in [
        "spock_daemon_status",
        "spock_watch",
        "spock_check",
        "spock_prove",
        "spock_lint",
        "spock_fmt",
        "spock_trace_check",
        "spock_trace_gen",
        "spock_session_open",
        "spock_session_steps",
        "spock_session_choose",
        "spock_session_push",
        "spock_session_finish",
        "spock_session_list",
        "spock_violations",
    ] {
        assert!(names.contains(&expected), "missing MCP tool `{expected}` in {names:?}");
    }

    // 3. Call `spock_check` inside workspace root -> succeeds.
    let check = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "spock_check",
                "arguments": { "spec": spec.to_str().unwrap() }
            }
        }),
    );
    assert_ne!(check["result"]["isError"], json!(true), "spock_check errored: {check}");
    let check_text = check["result"]["content"][0]["text"].as_str().unwrap();
    let check_val: Value = serde_json::from_str(check_text).unwrap();
    assert_eq!(check_val["passed"], true);

    // 4. Security: path outside `--root` must be refused cleanly.
    let escape = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "spock_check",
                "arguments": { "spec": outside_spec.to_str().unwrap() }
            }
        }),
    );
    let escape_is_err = escape.get("error").is_some() || escape["result"]["isError"] == json!(true);
    assert!(escape_is_err, "expected root containment error, got: {escape}");
    let escape_msg = escape.to_string();
    assert!(
        escape_msg.contains("escapes workspace root"),
        "expected workspace root message, got: {escape_msg}"
    );

    // 5. Call `spock_trace_gen` -> `spock_trace_check` over MCP.
    let gen_resp = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "spock_trace_gen",
                "arguments": { "spec": "ledger.spock", "count": 1, "steps": 6 }
            }
        }),
    );
    assert_ne!(gen_resp["result"]["isError"], json!(true), "spock_trace_gen errored: {gen_resp}");
    let gen_val: Value =
        serde_json::from_str(gen_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let ndjson = gen_val["traces"][0]["ndjson"].as_str().unwrap();

    let tc_resp = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "spock_trace_check",
                "arguments": { "spec": "ledger.spock", "ndjson": ndjson }
            }
        }),
    );
    assert_ne!(tc_resp["result"]["isError"], json!(true), "spock_trace_check errored: {tc_resp}");
    let tc_val: Value =
        serde_json::from_str(tc_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(tc_val["passed"], true);
    assert_eq!(tc_val["cache_hit"], true);

    // 6. Call `spock_lint` over MCP on a spec with a dead action.
    let lint_spec = workspace.join("lint_dead.spock");
    std::fs::write(
        &lint_spec,
        r#"
struct State { n: Int }
impl State {
    action init() -> State { State { n: 0 } }
    action inc(self) -> State {
        require self.n < 2;
        Self { n: self.n + 1 }
    }
    action never_runs(self) -> State {
        require self.n > 5;
        Self { n: 0 }
    }
    action next(self) -> State {
        any {
            self.inc(),
            self.never_runs(),
        }
    }
}
model m {
    init = State::init;
    next = State::next;
    deadlock = false;
}
"#,
    )
    .unwrap();
    let lint_resp = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "spock_lint",
                "arguments": { "spec": "lint_dead.spock" }
            }
        }),
    );
    assert_ne!(lint_resp["result"]["isError"], json!(true), "spock_lint errored: {lint_resp}");
    let lint_val: Value =
        serde_json::from_str(lint_resp["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let codes: Vec<&str> =
        lint_val["lints"].as_array().unwrap().iter().filter_map(|l| l["code"].as_str()).collect();
    assert!(codes.contains(&"dead-action"), "expected dead-action lint via MCP, got: {lint_val}");

    // 7. Security: `spock_lint` must also enforce workspace root containment.
    let lint_escape = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "spock_lint",
                "arguments": { "spec": outside_spec.to_str().unwrap() }
            }
        }),
    );
    let lint_escape_err =
        lint_escape.get("error").is_some() || lint_escape["result"]["isError"] == json!(true);
    assert!(lint_escape_err, "expected root containment error from spock_lint, got: {lint_escape}");

    // Tear down MCP client & daemon cleanly.
    drop(stdin);
    let _ = child.wait();
    let _ = Command::new(spock_bin())
        .args(["daemon", "stop", "--socket", sock.to_str().unwrap()])
        .output();
}
