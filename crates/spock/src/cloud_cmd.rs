//! `spock cloud`: connect to and dispatch `test`, `check`, and `prove` workloads to a
//! remote Cloudflare Workers + Containers deployment (`./cloud/`).

use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Write as _,
    path::{Component, Path, PathBuf},
    process::{Command, ExitCode},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

use crate::{SPEC_ERROR, specs};

/// Shared `--cloud` / `--local` flags embedded in `spock test`, `spock check`, and `spock prove`.
#[derive(clap::Args, Clone, Copy, Debug, Default)]
pub(crate) struct CloudTargetArgs {
    /// Run remotely on the connected `spock cloud` endpoint.
    #[arg(long, conflicts_with = "local")]
    pub(crate) cloud: bool,
    /// Force local execution even when `spock cloud` is enabled by default.
    #[arg(long, conflicts_with = "cloud")]
    pub(crate) local: bool,
}

#[derive(clap::Args)]
pub struct CloudArgs {
    #[command(subcommand)]
    command: CloudCommand,
}

#[derive(clap::Subcommand)]
enum CloudCommand {
    /// Connect to a `spock cloud` Worker (auto-authenticates via Cloudflare Access / `cloudflared`
    /// when no `--token` is given) and save config to `~/.config/spock/cloud.json` (0600).
    Connect {
        /// Base URL of the `spock cloud` Worker (e.g. `https://spock.example.com`).
        url: String,
        /// Optional static Bearer auth token (falls back to `$SPOCK_CLOUD_TOKEN`; omit to use Cloudflare Access).
        #[arg(long, value_name = "TOKEN")]
        token: Option<String>,
        /// Force Cloudflare Access authentication via `cloudflared access token/login`.
        #[arg(long, conflicts_with = "token")]
        access: bool,
        /// Automatically route `spock test`, `spock check`, and `spock prove` to the cloud by default.
        #[arg(long)]
        default: bool,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show the connected cloud endpoint, live health, available runtimes, and default mode.
    Status {
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Clear the saved cloud connection configuration.
    Disconnect {
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// List running and recent cloud jobs from KeystoneDB.
    Jobs {
        /// Show only currently running jobs.
        #[arg(long)]
        running: bool,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show logs for a cloud job by ID.
    Logs {
        /// Job ID from `spock cloud jobs`.
        job_id: String,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Cancel a running cloud job by ID.
    Cancel {
        /// Job ID from `spock cloud jobs`.
        job_id: String,
        /// Optional cancellation reason recorded in job logs.
        #[arg(long)]
        reason: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// List R2-backed DST WASI state & `.cwasm` snapshots.
    Snapshots {
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Upload a `.wasm` (WASI P1 module or WASI P2 component) and pre-compile it into an R2 `.cwasm` snapshot.
    Precompile {
        /// Path to the `.wasm` module or component.
        wasm: PathBuf,
        /// Container instance type for Cranelift compilation (e.g. `standard-1`, `standard-2`).
        #[arg(long, value_name = "TYPE")]
        instance_type: Option<String>,
        /// Optional human-readable label stored with the R2 snapshot metadata.
        #[arg(long, value_name = "LABEL")]
        label: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// View or update live KeystoneDB runner configuration (limits, shards, instance type, timeout).
    Config {
        /// Max concurrent container instances, or `unlimited` (stored as null in DB).
        #[arg(long, value_name = "N|unlimited")]
        max_instances: Option<String>,
        /// Default number of shards when `--shards` is not passed.
        #[arg(long, value_name = "N")]
        default_shards: Option<u64>,
        /// Default Cloudflare Container instance type (`lite`, `basic`, `standard-1`..`standard-4`).
        #[arg(long, value_name = "TYPE")]
        default_instance_type: Option<String>,
        /// Container inactivity timeout in milliseconds (>= 5000).
        #[arg(long, value_name = "MS")]
        inactivity_timeout_ms: Option<u64>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Start a local peer-to-peer `spockd` mesh node (zero Cloudflare / zero broker required).
    Serve {
        /// Listen address for peer-to-peer HTTP gossip & shard execution.
        #[arg(long, default_value = "0.0.0.0:7420", value_name = "ADDR")]
        listen: String,
        /// Reachable URL advertised to other peers (e.g. `http://mac-studio.local:7420`).
        #[arg(long, value_name = "URL")]
        advertise: Option<String>,
        /// Shared cluster token (defaults to `$SPOCK_MESH_TOKEN` or freshly generated).
        #[arg(long, value_name = "TOKEN")]
        token: Option<String>,
        /// Custom node ID (defaults to sanitized hostname).
        #[arg(long, value_name = "ID")]
        node_id: Option<String>,
        /// Max concurrent shard slots advertised by this machine.
        #[arg(long, value_name = "N")]
        slots: Option<u32>,
        /// Extra capability tags (repeatable, e.g. `--tag fast --tag gpu`).
        #[arg(long = "tag", value_name = "TAG")]
        tags: Vec<String>,
        /// Optional seed peer URL(s) to gossip-join on startup.
        #[arg(long = "join", value_name = "URL")]
        join: Vec<String>,
        /// Also set this local mesh node as the default `spock cloud` endpoint.
        #[arg(long)]
        default: bool,
    },
    /// Join an existing P2P `spockd` cluster via *any* living peer (gossip discovers the rest).
    Join {
        /// URL of any living peer in the cluster (e.g. `http://mac-studio.local:7420`).
        peer_url: String,
        /// Shared cluster bearer token (falls back to `$SPOCK_MESH_TOKEN` or saved `cloud.json`).
        #[arg(long, value_name = "TOKEN")]
        token: Option<String>,
        /// Listen address if starting a new local mesh node on this machine.
        #[arg(long, default_value = "0.0.0.0:7420", value_name = "ADDR")]
        listen: String,
        /// Reachable URL advertised to peers (e.g. `http://laptop.local:7420`).
        #[arg(long, value_name = "URL")]
        advertise: Option<String>,
        /// Custom node ID (defaults to sanitized hostname).
        #[arg(long, value_name = "ID")]
        node_id: Option<String>,
        /// Max concurrent shard slots advertised by this machine.
        #[arg(long, value_name = "N")]
        slots: Option<u32>,
        /// Extra capability tags (repeatable).
        #[arg(long = "tag", value_name = "TAG")]
        tags: Vec<String>,
        /// Local running `spockd` mesh URL to inject the peer into instead of starting a new node.
        #[arg(long, default_value = "http://127.0.0.1:7420", value_name = "URL")]
        local_url: String,
        /// Also set the local node as the default `spock cloud` endpoint.
        #[arg(long)]
        default: bool,
    },
    /// List all peers in the connected P2P cluster (with `spock` versions, slots, status, and tags).
    Nodes {
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Stop scheduling new shards onto a cluster node.
    Drain {
        /// Node ID from `spock cloud nodes`.
        node_id: String,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Resume scheduling shards onto a drained cluster node.
    Undrain {
        /// Node ID from `spock cloud nodes`.
        node_id: String,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Submit, inspect, verify, and triage 2-commit DST bug findings on spock cloud.
    Findings {
        #[command(subcommand)]
        command: FindingsCommand,
    },
}

#[derive(clap::Subcommand, Debug)]
pub enum FindingsCommand {
    /// List findings stored in spock cloud KeystoneDB.
    List {
        /// Optional status filter (pending_verify, verified, rejected, review, pr_opened, merged, dismissed).
        #[arg(long)]
        status: Option<String>,
        /// Optional substring filter on repository name.
        #[arg(long)]
        repo: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show full details (report, 2-commit patches, verifier log) for a finding ID.
    Show {
        /// Finding ID.
        finding_id: String,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Submit a 2-commit finding (01-repro.patch + 02-fix.patch) and optionally run mechanical verification.
    Submit(Box<SubmitFindingArgs>),
    /// Trigger mechanical 2-commit verification in VerifierSandbox for an existing finding.
    Verify {
        /// Finding ID.
        finding_id: String,
        /// Optional Cloudflare Container instance type override (e.g. standard-2, standard-3, standard-4).
        #[arg(long)]
        instance_type: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Update triage status (review, dismissed, pr_opened, merged).
    Triage {
        /// Finding ID.
        finding_id: String,
        /// New triage status.
        #[arg(long)]
        status: String,
        /// Optional PR URL when marking pr_opened / merged.
        #[arg(long)]
        pr_url: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(clap::Args, Debug)]
pub struct SubmitFindingArgs {
    /// Target repository (e.g. `owner/repo`).
    #[arg(long)]
    repo: String,
    /// Pinned base commit SHA.
    #[arg(long)]
    base_sha: String,
    /// Branch slug for the 2-commit branch (lowercase alphanumeric/._-).
    #[arg(long)]
    bug_slug: String,
    /// Short bug title (used for Commit 2 message `fix: <title>`).
    #[arg(long)]
    title: String,
    /// Path to Commit 1 standalone reproduction test patch (`01-repro.patch`).
    #[arg(long)]
    repro_patch: PathBuf,
    /// Path to Commit 2 minimal surgical fix patch (`02-fix.patch`).
    #[arg(long)]
    fix_patch: PathBuf,
    /// Command executed to verify Commit 1 FAILS on base_sha and PASSES after Commit 2.
    #[arg(long)]
    repro_cmd: String,
    /// Optional upstream test suite command that must PASS after Commit 2.
    #[arg(long)]
    suite_cmd: Option<String>,
    /// Optional path to markdown report (`report.md`).
    #[arg(long)]
    report: Option<PathBuf>,
    /// Optional local repository directory to pack (sans .git/secrets) and upload for verification.
    #[arg(long)]
    repo_dir: Option<PathBuf>,
    /// Optional pre-packed repo tarball (.tar / .tar.gz) to upload for verification.
    #[arg(long)]
    repo_tar: Option<PathBuf>,
    /// Optional offline dependency vendor tarball (.tar / .tar.gz) to upload for verification.
    #[arg(long)]
    vendor_tar: Option<PathBuf>,
    /// Severity: critical, high, medium, or low.
    #[arg(long, default_value = "high")]
    severity: String,
    /// Ecosystem (rust, go, python, ruby, js, beam).
    #[arg(long, default_value = "rust")]
    ecosystem: String,
    /// Visibility: public or private.
    #[arg(long, default_value = "public")]
    visibility: String,
    /// Optional Spock DST failing seed number.
    #[arg(long)]
    seed: Option<u64>,
    /// Optional Spock DST seed replay command.
    #[arg(long)]
    replay_cmd: Option<String>,
    /// Bypass deduplication and create a fresh finding record.
    #[arg(long)]
    force: bool,
    /// Immediately execute mechanical 2-commit verification in VerifierSandbox.
    #[arg(long)]
    verify: bool,
    /// Emit machine-readable JSON.
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum AuthMode {
    #[default]
    Bearer,
    Access,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct CloudConfig {
    pub(crate) endpoint: String,
    #[serde(default)]
    pub(crate) auth_mode: AuthMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) user: Option<String>,
    #[serde(default)]
    pub(crate) default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ContainerPoolInfo {
    #[serde(default)]
    pub(crate) max_instances: Option<u64>,
    #[serde(default)]
    pub(crate) default_instance_type: String,
    #[serde(default)]
    pub(crate) default_shards: Option<u64>,
    #[serde(default)]
    pub(crate) scheduling_policy: String,
    #[serde(default)]
    pub(crate) inactivity_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct HealthResponse {
    pub(crate) ok: bool,
    #[serde(default)]
    pub(crate) service: String,
    #[serde(default)]
    pub(crate) version: String,
    #[serde(default)]
    pub(crate) protocol_version: u32,
    #[serde(default)]
    pub(crate) runtimes: Vec<String>,
    #[serde(default)]
    pub(crate) auth_required: bool,
    #[serde(default)]
    pub(crate) authenticated: bool,
    #[serde(default)]
    pub(crate) container_pool: Option<ContainerPoolInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ArtifactRef {
    pub(crate) path: String,
    pub(crate) hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) kind: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) extract: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct LocalArtifact {
    pub(crate) rel_path: String,
    pub(crate) disk_path: PathBuf,
    pub(crate) kind: &'static str,
    pub(crate) extract: bool,
    pub(crate) bytes: Option<Vec<u8>>,
}

#[derive(Debug, Deserialize)]
struct ArtifactCheckResponse {
    #[allow(dead_code)]
    present: Vec<String>,
    missing: Vec<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct CloudTestRequest {
    pub(crate) files: Vec<ArtifactRef>,
    pub(crate) spec: String,
    pub(crate) test_name: String,
    pub(crate) runtime: String,
    pub(crate) mode: String,
    pub(crate) seed_start: u64,
    pub(crate) seed_end: u64,
    pub(crate) steps: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) root: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) shards: Option<u64>,
    pub(crate) stop_on_fail: bool,
    pub(crate) expect: String,
    pub(crate) coverage: String,
    pub(crate) single_seed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) snapshot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) instance_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pool: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) entry_bins: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) runtime_cmds: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) node: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) min_spock_version: Option<String>,
    #[serde(rename = "async", skip_serializing_if = "std::ops::Not::not")]
    pub(crate) r#async: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudTestMeta {
    #[allow(dead_code)]
    pub(crate) shards_requested: u64,
    #[allow(dead_code)]
    pub(crate) shards_completed: u64,
    #[allow(dead_code)]
    pub(crate) stopped_early: bool,
    #[allow(dead_code)]
    pub(crate) wall_ms: u64,
    #[allow(dead_code)]
    pub(crate) runner_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CloudTestResponse {
    pub(crate) result: serde_json::Value,
    #[allow(dead_code)]
    pub(crate) cloud: CloudTestMeta,
}

#[derive(Debug, Serialize)]
pub(crate) struct CloudCheckRequest {
    pub(crate) files: Vec<ArtifactRef>,
    pub(crate) paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) root: Option<String>,
    pub(crate) json: bool,
    pub(crate) quiet: bool,
    pub(crate) ignore_expect: bool,
    pub(crate) no_cache: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) workers: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) max_distinct: Option<u64>,
    pub(crate) symbolic: bool,
    pub(crate) depth: usize,
    pub(crate) solver: String,
    pub(crate) timeout: u64,
    pub(crate) dump_smt: bool,
    pub(crate) no_coi: bool,
    pub(crate) no_por: bool,
    pub(crate) exact: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct CloudProveRequest {
    pub(crate) files: Vec<ArtifactRef>,
    pub(crate) paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) root: Option<String>,
    pub(crate) json: bool,
    pub(crate) quiet: bool,
    pub(crate) ignore_expect: bool,
    pub(crate) no_cache: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) workers: Option<u64>,
    pub(crate) solver: String,
    pub(crate) timeout: u64,
    pub(crate) no_vacuity: bool,
    pub(crate) dump_smt: bool,
    pub(crate) triage_depth: usize,
}

#[derive(Debug, Deserialize)]
pub(crate) struct CommandRunResponse {
    pub(crate) exit_code: i32,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    #[allow(dead_code)]
    pub(crate) elapsed_ms: u64,
    #[allow(dead_code)]
    pub(crate) runner_id: String,
}

/// Where a command (`test`, `check`, `prove`) should run.
pub(crate) enum Target {
    Local,
    Cloud(CloudConfig),
}

pub(crate) fn resolve_target(args: CloudTargetArgs) -> Result<Target, String> {
    if args.local {
        return Ok(Target::Local);
    }
    let saved = load_config()?;
    if args.cloud {
        let Some(cfg) = saved else {
            return Err(
                "not connected to spock cloud (run `spock cloud connect <URL> --token <TOKEN>`)"
                    .into(),
            );
        };
        return Ok(Target::Cloud(cfg));
    }
    if let Some(cfg) = saved
        && cfg.default
    {
        return Ok(Target::Cloud(cfg));
    }
    Ok(Target::Local)
}

pub fn run(args: CloudArgs) -> ExitCode {
    match args.command {
        CloudCommand::Connect { url, token, access, default, json } => {
            run_connect(url, token, access, default, json)
        }
        CloudCommand::Status { json } => run_status(json),
        CloudCommand::Disconnect { json } => run_disconnect(json),
        CloudCommand::Jobs { running, json } => run_jobs(running, json),
        CloudCommand::Logs { job_id, json } => run_logs(&job_id, json),
        CloudCommand::Cancel { job_id, reason, json } => run_cancel(&job_id, reason, json),
        CloudCommand::Snapshots { json } => run_snapshots(json),
        CloudCommand::Precompile { wasm, instance_type, label, json } => {
            run_precompile(&wasm, instance_type, label, json)
        }
        CloudCommand::Config {
            max_instances,
            default_shards,
            default_instance_type,
            inactivity_timeout_ms,
            json,
        } => run_config(
            max_instances,
            default_shards,
            default_instance_type,
            inactivity_timeout_ms,
            json,
        ),
        CloudCommand::Serve {
            listen,
            advertise,
            token,
            node_id,
            slots,
            tags,
            join,
            default,
        } => run_mesh_serve(listen, advertise, token, node_id, slots, tags, join, default),
        CloudCommand::Join {
            peer_url,
            token,
            listen,
            advertise,
            node_id,
            slots,
            tags,
            local_url,
            default,
        } => run_mesh_join(
            peer_url, token, listen, advertise, node_id, slots, tags, local_url, default,
        ),
        CloudCommand::Nodes { json } => run_mesh_nodes(json),
        CloudCommand::Drain { node_id, json } => run_mesh_drain(&node_id, true, json),
        CloudCommand::Undrain { node_id, json } => run_mesh_drain(&node_id, false, json),
        CloudCommand::Findings { command } => run_findings(command),
    }
}

fn is_loopback_url(endpoint: &str) -> bool {
    let rest = endpoint
        .strip_prefix("http://")
        .or_else(|| endpoint.strip_prefix("https://"))
        .unwrap_or(endpoint);
    let host = rest.split('/').next().unwrap_or("");
    let host_only = host.split(':').next().unwrap_or("").to_ascii_lowercase();
    matches!(host_only.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

fn cloudflared_bin() -> String {
    std::env::var("SPOCK_CLOUDFLARED_BIN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "cloudflared".to_owned())
}

fn has_cloudflared() -> bool {
    let bin = cloudflared_bin();
    if bin.contains('/') {
        return Path::new(&bin).is_file();
    }
    std::env::var_os("PATH")
        .is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(&bin).is_file()))
}

fn fetch_cloudflared_access_token(origin: &str) -> Result<String, String> {
    let bin = cloudflared_bin();
    let out = Command::new(&bin)
        .args(["access", "token", &format!("-app={origin}")])
        .output()
        .map_err(|e| format!("failed to run `{bin} access token`: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(format!("cloudflared access token failed: {stderr}"));
    }
    let tok = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if tok.is_empty() {
        return Err("cloudflared returned an empty Access token".into());
    }
    Ok(tok)
}

fn run_cloudflared_login(origin: &str) -> Result<(), String> {
    let bin = cloudflared_bin();
    let status = Command::new(&bin)
        .args(["access", "login", origin])
        .status()
        .map_err(|e| format!("failed to run `{bin} access login`: {e}"))?;
    if !status.success() {
        return Err(format!("cloudflared access login exited with {status}"));
    }
    Ok(())
}

fn normalize_endpoint(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(format!("invalid cloud URL `{raw}`: expected http:// or https:// scheme"));
    }
    if trimmed.len() <= "https://".len() {
        return Err(format!("invalid cloud URL `{raw}`: missing host"));
    }
    Ok(trimmed.to_owned())
}

fn run_connect(
    url: String,
    token: Option<String>,
    force_access: bool,
    default: bool,
    as_json: bool,
) -> ExitCode {
    let endpoint = match normalize_endpoint(&url) {
        Ok(u) => u,
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(2);
        }
    };
    let explicit_token =
        token.or_else(|| std::env::var("SPOCK_CLOUD_TOKEN").ok().filter(|v| !v.trim().is_empty()));
    let has_service_token =
        std::env::var("CF_ACCESS_CLIENT_ID").ok().is_some_and(|v| !v.trim().is_empty())
            && std::env::var("CF_ACCESS_CLIENT_SECRET").ok().is_some_and(|v| !v.trim().is_empty());

    let use_access = force_access
        || (explicit_token.is_none()
            && !has_service_token
            && !is_loopback_url(&endpoint)
            && has_cloudflared());

    if use_access && fetch_cloudflared_access_token(&endpoint).is_err() {
        if !as_json {
            eprintln!("Opening Cloudflare Access sign-in for {endpoint}...");
        }
        if let Err(e) = run_cloudflared_login(&endpoint) {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    }

    let auth_mode = if use_access {
        AuthMode::Access
    } else if explicit_token.is_some() {
        AuthMode::Bearer
    } else {
        AuthMode::None
    };

    let mut cfg = CloudConfig { endpoint, auth_mode, token: explicit_token, user: None, default };
    let mut client = CloudClient::new(&cfg);

    // Exchange Cloudflare Access JWT for a scoped device token stored in KeystoneDB.
    let health = if use_access {
        match client.exchange_access_login() {
            Ok((minted_token, user, health)) => {
                if let Some(tok) = minted_token {
                    cfg.token = Some(tok);
                }
                cfg.user = user;
                health
            }
            Err(_) => match client.health() {
                Ok(h) => h,
                Err(e) => {
                    emit_error(as_json, &format!("failed to connect to {}: {e}", cfg.endpoint));
                    return ExitCode::from(1);
                }
            },
        }
    } else {
        match client.health() {
            Ok(h) => h,
            Err(e) => {
                emit_error(as_json, &format!("failed to connect to {}: {e}", cfg.endpoint));
                return ExitCode::from(1);
            }
        }
    };

    if !health.ok {
        emit_error(as_json, &format!("endpoint {} reported ok=false", cfg.endpoint));
        return ExitCode::from(1);
    }
    if health.auth_required && !health.authenticated {
        emit_error(
            as_json,
            "endpoint requires authentication; run with Cloudflare Access (`cloudflared`) or pass `--token <TOKEN>`",
        );
        return ExitCode::from(1);
    }

    let path = match save_config(&cfg) {
        Ok(p) => p,
        Err(e) => {
            emit_error(as_json, &format!("failed to save cloud config: {e}"));
            return ExitCode::from(1);
        }
    };

    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "connected": true,
                "endpoint": cfg.endpoint,
                "default": cfg.default,
                "config_path": path.display().to_string(),
                "health": health,
            }))
            .expect("serialize connect json")
        );
    } else {
        println!("Connected to {}", cfg.endpoint);
        println!("  version:  {}", health.version);
        if let Some(user) = &cfg.user {
            println!("  user:     {user}");
        }
        println!("  runtimes: {}", health.runtimes.join(", "));
        if let Some(pool) = &health.container_pool {
            let cap =
                pool.max_instances.map_or_else(|| "unlimited".to_owned(), |n| format!("up to {n}"));
            println!(
                "  pool:     {cap} containers ({}, {})",
                pool.default_instance_type, pool.scheduling_policy
            );
        }
        println!("  admin:    {}/admin", cfg.endpoint);
        println!("  mcp:      {}/mcp", cfg.endpoint);
        println!(
            "  default:  {}",
            if cfg.default { "enabled (auto-cloud)" } else { "off (use --cloud)" }
        );
        println!("  config:   {} (mode 0600)", path.display());
    }
    ExitCode::SUCCESS
}

fn run_status(as_json: bool) -> ExitCode {
    let path = match config_path() {
        Ok(p) => p,
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "connected": false,
                        "config_path": path.display().to_string(),
                    }))
                    .expect("serialize status json")
                );
            } else {
                println!("spock cloud: not connected");
                println!("  connect: spock cloud connect <URL> --token <TOKEN> [--default]");
            }
            return ExitCode::SUCCESS;
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };

    let mut client = CloudClient::new(&cfg);
    match client.health() {
        Ok(health) => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "connected": true,
                        "healthy": health.ok,
                        "endpoint": cfg.endpoint,
                        "default": cfg.default,
                        "has_token": cfg.token.is_some(),
                        "config_path": path.display().to_string(),
                        "health": health,
                    }))
                    .expect("serialize status json")
                );
            } else {
                println!("spock cloud: connected");
                println!("  endpoint: {}", cfg.endpoint);
                println!("  health:   {}", if health.ok { "ok" } else { "unhealthy" });
                println!("  version:  {}", health.version);
                println!("  runtimes: {}", health.runtimes.join(", "));
                if let Some(pool) = &health.container_pool {
                    let cap = pool
                        .max_instances
                        .map_or_else(|| "unlimited".to_owned(), |n| n.to_string());
                    println!(
                        "  pool:     max_instances={cap}, instance_type={}, policy={}",
                        pool.default_instance_type, pool.scheduling_policy
                    );
                }
                println!(
                    "  auth:     {}",
                    if !health.auth_required {
                        "none"
                    } else if health.authenticated {
                        "authenticated"
                    } else {
                        "unauthenticated"
                    }
                );
                println!("  default:  {}", if cfg.default { "enabled" } else { "disabled" });
            }
            if health.ok { ExitCode::SUCCESS } else { ExitCode::from(1) }
        }
        Err(e) => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "connected": true,
                        "healthy": false,
                        "endpoint": cfg.endpoint,
                        "default": cfg.default,
                        "error": e,
                    }))
                    .expect("serialize status json")
                );
            } else {
                println!("spock cloud: unreachable");
                println!("  endpoint: {}", cfg.endpoint);
                println!("  default:  {}", if cfg.default { "enabled" } else { "disabled" });
                println!("  error:    {e}");
            }
            ExitCode::from(1)
        }
    }
}

fn run_disconnect(as_json: bool) -> ExitCode {
    let path = match config_path() {
        Ok(p) => p,
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let existed = path.exists();
    if existed && let Err(e) = fs::remove_file(&path) {
        emit_error(as_json, &format!("failed to remove {}: {e}", path.display()));
        return ExitCode::from(1);
    }
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "disconnected": true,
                "was_connected": existed,
                "config_path": path.display().to_string(),
            }))
            .expect("serialize disconnect json")
        );
    } else if existed {
        println!("Disconnected from spock cloud (removed {})", path.display());
    } else {
        println!("spock cloud: already disconnected");
    }
    ExitCode::SUCCESS
}

fn run_jobs(running_only: bool, as_json: bool) -> ExitCode {
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(as_json, "not connected to spock cloud");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);
    let path = if running_only { "/v1/jobs?status=running" } else { "/v1/jobs" };
    match client.get_json(path) {
        Ok(val) => {
            if as_json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap());
            } else if let Some(jobs) = val["jobs"].as_array() {
                if jobs.is_empty() {
                    println!("no jobs found");
                }
                for j in jobs {
                    println!(
                        "{:<8}  {:<6}  {}  ({}/{} shards)  {}",
                        j["status"].as_str().unwrap_or("?"),
                        j["kind"].as_str().unwrap_or("?"),
                        j["spec"].as_str().unwrap_or("?"),
                        j["shardsCompleted"].as_u64().unwrap_or(0),
                        j["shardsRequested"].as_u64().unwrap_or(0),
                        j["id"].as_str().unwrap_or(""),
                    );
                }
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(as_json, &e);
            ExitCode::from(1)
        }
    }
}

fn run_logs(job_id: &str, as_json: bool) -> ExitCode {
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(as_json, "not connected to spock cloud");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);
    match client.get_json(&format!("/v1/jobs/{job_id}/logs")) {
        Ok(val) => {
            if as_json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap());
            } else if let Some(logs) = val["logs"].as_array() {
                for entry in logs {
                    println!(
                        "[{}] [{}] {}",
                        entry["level"].as_str().unwrap_or("info"),
                        entry["runnerId"].as_str().unwrap_or("runner"),
                        entry["message"].as_str().unwrap_or(""),
                    );
                }
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(as_json, &e);
            ExitCode::from(1)
        }
    }
}

fn run_cancel(job_id: &str, reason: Option<String>, as_json: bool) -> ExitCode {
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(as_json, "not connected to spock cloud");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);
    let payload = match reason {
        Some(r) => serde_json::json!({ "reason": r }),
        None => serde_json::json!({}),
    };
    match client.post_json(&format!("/v1/jobs/{job_id}/cancel"), &payload) {
        Ok(val) => {
            if as_json {
                println!("{val}");
            } else {
                let status = val["job"]["status"].as_str().unwrap_or("unknown");
                let cancelled = val["cancelled"].as_bool().unwrap_or(false);
                if cancelled {
                    println!("Cancelled job {job_id} (status: {status}).");
                } else {
                    println!("Job {job_id} is not running (status: {status}).");
                }
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(as_json, &e);
            ExitCode::from(1)
        }
    }
}

fn run_snapshots(as_json: bool) -> ExitCode {
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(as_json, "not connected to spock cloud");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);
    match client.get_json("/v1/snapshots") {
        Ok(val) => {
            if as_json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap());
            } else if let Some(snaps) = val["snapshots"].as_array() {
                if snaps.is_empty() {
                    println!("no R2 snapshots found");
                }
                for s in snaps {
                    println!(
                        "{:<10}  {}  ({} bytes)  wasm={}",
                        s["kind"].as_str().unwrap_or("?"),
                        s["id"].as_str().unwrap_or("?"),
                        s["size"].as_u64().unwrap_or(0),
                        s["wasmHash"].as_str().unwrap_or("").chars().take(12).collect::<String>(),
                    );
                }
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(as_json, &e);
            ExitCode::from(1)
        }
    }
}

fn run_precompile(
    wasm_path: &Path,
    instance_type: Option<String>,
    label: Option<String>,
    as_json: bool,
) -> ExitCode {
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(as_json, "not connected to spock cloud");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    if !wasm_path.is_file() {
        emit_error(as_json, &format!("wasm file not found: {}", wasm_path.display()));
        return ExitCode::from(2);
    }
    let file_name =
        wasm_path.file_name().and_then(|n| n.to_str()).unwrap_or("module.wasm").to_owned();
    let art = LocalArtifact {
        rel_path: file_name.clone(),
        disk_path: wasm_path.to_path_buf(),
        kind: "wasm",
        extract: false,
        bytes: None,
    };
    let mut client = CloudClient::new(&cfg);
    let refs = match client.sync_artifacts(&[art]) {
        Ok(r) => r,
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let wasm_hash = refs[0].hash.clone();
    let mut payload = serde_json::json!({
        "kind": "cwasm",
        "wasm_hash": wasm_hash,
        "wasm_path": file_name,
        "files": refs,
    });
    if let Some(it) = instance_type {
        payload["instance_type"] = serde_json::Value::String(it);
    }
    if let Some(lbl) = label {
        payload["label"] = serde_json::Value::String(lbl);
    }
    match client.post_json("/v1/snapshots", &payload) {
        Ok(val) => {
            if as_json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap());
            } else {
                let snap = &val["snapshot"];
                let cached = val["cached"].as_bool().unwrap_or(false);
                println!(
                    "precompiled {} -> {} ({} bytes{})",
                    wasm_path.display(),
                    snap["id"].as_str().unwrap_or("?"),
                    snap["size"].as_u64().unwrap_or(0),
                    if cached { ", cached" } else { "" },
                );
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(as_json, &e);
            ExitCode::from(1)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_mesh_serve(
    listen: String,
    advertise: Option<String>,
    token: Option<String>,
    node_id: Option<String>,
    slots: Option<u32>,
    tags: Vec<String>,
    join: Vec<String>,
    default: bool,
) -> ExitCode {
    use spock_cli::daemon::mesh::{self, MeshOptions};

    let resolved_token = token
        .or_else(|| std::env::var("SPOCK_MESH_TOKEN").ok().filter(|s| !s.trim().is_empty()))
        .or_else(|| load_config().ok().flatten().and_then(|c| c.token))
        .unwrap_or_else(mesh::generate_cluster_token);

    let mut opts = MeshOptions::with_defaults(listen, resolved_token.clone());
    opts.advertise_url = advertise;
    if let Some(id) = node_id {
        opts.node_id = mesh::sanitize_node_id(&id);
    }
    if let Some(s) = slots {
        opts.slots = s.max(1);
    }
    opts.tags = tags;
    opts.initial_peers = join;

    let handle = match mesh::spawn_mesh_server(opts) {
        Ok(h) => h,
        Err(e) => {
            eprintln!("error: {e}");
            return ExitCode::from(1);
        }
    };

    let local_endpoint = format!("http://127.0.0.1:{}", handle.local_addr().port());
    let cfg = CloudConfig {
        endpoint: local_endpoint.clone(),
        auth_mode: AuthMode::Bearer,
        token: Some(resolved_token.clone()),
        user: Some(handle.node_id().to_owned()),
        default,
    };
    let cfg_label = config_path()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|_| "cloud.json".to_owned());
    if let Err(e) = save_config(&cfg) {
        eprintln!("warning: could not save {cfg_label}: {e}");
    }

    println!(
        "spock P2P mesh node '{}' listening on {} (spock v{})",
        handle.node_id(),
        handle.local_addr(),
        env!("CARGO_PKG_VERSION"),
    );
    println!("  advertise:   {}", handle.advertise_url());
    println!("  local CLI:   {local_endpoint} (saved to {cfg_label})");
    println!("
Join from any other machine (zero cloud required):");
    println!("  spock cloud join {} --token {}", handle.advertise_url(), handle.token());

    let peers = handle.peers();
    if peers.len() > 1 {
        println!("
Discovered {} cluster peer(s):", peers.len());
        print_peer_table(&peers);
    }
    println!("
Press Ctrl-C to stop.");

    // Keep foreground process alive serving P2P gossip & shards.
    loop {
        std::thread::sleep(Duration::from_secs(3600));
    }
}

#[allow(clippy::too_many_arguments)]
fn run_mesh_join(
    peer_url: String,
    token: Option<String>,
    listen: String,
    advertise: Option<String>,
    node_id: Option<String>,
    slots: Option<u32>,
    tags: Vec<String>,
    local_url: String,
    default: bool,
) -> ExitCode {
    use spock_cli::daemon::{
        client::Client,
        default_socket_path,
        mesh::{self, MeshConfig},
    };

    let existing_mesh = mesh::load_mesh_config();
    let resolved_token = token
        .or_else(|| std::env::var("SPOCK_MESH_TOKEN").ok().filter(|s| !s.trim().is_empty()))
        .or_else(|| load_config().ok().flatten().and_then(|c| c.token))
        .or_else(|| existing_mesh.as_ref().map(|m| m.token.clone()));
    let Some(cluster_token) = resolved_token else {
        eprintln!("error: cluster token required (pass --token <TOKEN> or set $SPOCK_MESH_TOKEN)");
        return ExitCode::from(2);
    };

    // Persist cluster settings + seed peer so `spockd` automatically uses them across restarts.
    let updated_mesh = MeshConfig {
        token: cluster_token.clone(),
        listen: Some(listen),
        advertise: advertise.or_else(|| existing_mesh.as_ref().and_then(|m| m.advertise.clone())),
        node_id: node_id
            .map(|id| mesh::sanitize_node_id(&id))
            .or_else(|| existing_mesh.as_ref().and_then(|m| m.node_id.clone())),
        slots: slots.or_else(|| existing_mesh.as_ref().and_then(|m| m.slots)),
        tags: if !tags.is_empty() {
            tags
        } else {
            existing_mesh.as_ref().map(|m| m.tags.clone()).unwrap_or_default()
        },
    };
    if let Err(e) = mesh::save_mesh_config(&updated_mesh) {
        eprintln!("error: failed to save mesh.json: {e}");
        return ExitCode::from(1);
    }
    if let Err(e) = mesh::save_seed_peer_url(&peer_url) {
        eprintln!("error: failed to save seed peer: {e}");
        return ExitCode::from(1);
    }

    let local_base = local_url.trim_end_matches('/').to_owned();
    let probe_cfg = CloudConfig {
        endpoint: local_base.clone(),
        auth_mode: AuthMode::Bearer,
        token: Some(cluster_token.clone()),
        user: updated_mesh.node_id.clone(),
        default,
    };
    let mut local_client = CloudClient::new(&probe_cfg);

    // 1. If local `spockd` is already running with this cluster token, inject the peer live!
    if local_client.get_json("/health").is_ok()
        && let Ok(val) = local_client.post_json("/v1/mesh/join", &serde_json::json!({ "url": peer_url }))
    {
        let _ = save_config(&probe_cfg);
        println!("Joined cluster via running spockd at {local_base}");
        if let Some(arr) = val["peers"].as_array() {
            let peers: Vec<mesh::PeerRecord> = arr
                .iter()
                .filter_map(|v| serde_json::from_value(v.clone()).ok())
                .collect();
            print_peer_table(&peers);
        }
        return ExitCode::SUCCESS;
    }

    // 2. Ensure local `spockd` is running with the updated mesh.json (restarting if it had a stale token).
    let sock = default_socket_path();
    if let Ok(mut dclient) = Client::connect(Some(&sock)) {
        let _: Result<serde_json::Value, _> = dclient.call("shutdown", &serde_json::json!({}));
        std::thread::sleep(Duration::from_millis(350));
    }
    if let Err(e) = Client::connect_or_start(Some(&sock)) {
        eprintln!("error: failed to start spockd: {e}");
        return ExitCode::from(1);
    }

    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut last_err = String::new();
    while std::time::Instant::now() < deadline {
        if local_client.get_json("/health").is_ok() {
            match local_client.post_json("/v1/mesh/join", &serde_json::json!({ "url": peer_url })) {
                Ok(val) => {
                    let _ = save_config(&probe_cfg);
                    println!("Joined P2P cluster via spockd at {local_base}");
                    if let Some(arr) = val["peers"].as_array() {
                        let peers: Vec<mesh::PeerRecord> = arr
                            .iter()
                            .filter_map(|v| serde_json::from_value(v.clone()).ok())
                            .collect();
                        print_peer_table(&peers);
                    }
                    return ExitCode::SUCCESS;
                }
                Err(e) => last_err = e,
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }

    eprintln!("error: spockd started, but joining {peer_url} failed: {last_err}");
    ExitCode::from(1)
}

fn load_cluster_or_mesh_config() -> Result<Option<CloudConfig>, String> {
    if let Some(c) = load_config()? {
        return Ok(Some(c));
    }
    if let Some(mcfg) = spock_cli::daemon::mesh::load_mesh_config() {
        let port = mcfg
            .listen
            .as_deref()
            .and_then(|a| a.rsplit_once(':'))
            .and_then(|(_, p)| p.parse::<u16>().ok())
            .unwrap_or(spock_cli::daemon::mesh::DEFAULT_MESH_PORT);
        return Ok(Some(CloudConfig {
            endpoint: format!("http://127.0.0.1:{port}"),
            auth_mode: AuthMode::Bearer,
            token: Some(mcfg.token),
            user: mcfg.node_id,
            default: false,
        }));
    }
    Ok(None)
}

fn run_mesh_nodes(json: bool) -> ExitCode {
    let cfg = match load_cluster_or_mesh_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(json, "no spockd mesh or cloud config found (start `spock daemon start` or run `spock cloud join`)");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);
    match client.get_json("/v1/nodes") {
        Ok(val) => {
            if json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap());
            } else if let Some(arr) = val["nodes"].as_array() {
                let peers: Vec<spock_cli::daemon::mesh::PeerRecord> = arr
                    .iter()
                    .filter_map(|v| serde_json::from_value(v.clone()).ok())
                    .collect();
                if peers.is_empty() {
                    println!("no cluster nodes discovered");
                } else {
                    print_peer_table(&peers);
                }
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(json, &e);
            ExitCode::from(1)
        }
    }
}

fn run_mesh_drain(node_id: &str, drain: bool, json: bool) -> ExitCode {
    let cfg = match load_cluster_or_mesh_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(json, "not connected to a cluster");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);
    let action = if drain { "drain" } else { "undrain" };
    match client.post_json(&format!("/v1/nodes/{node_id}/{action}"), &serde_json::json!({})) {
        Ok(val) => {
            if json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap());
            } else {
                println!("Node '{node_id}' {}ed", action);
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(json, &e);
            ExitCode::from(1)
        }
    }
}

fn print_peer_table(peers: &[spock_cli::daemon::mesh::PeerRecord]) {
    println!(
        "{:<18} {:<10} {:<9} {:<14} {:<10} {:<18} URL",
        "NODE", "STATUS", "SPOCK", "OS/ARCH", "SLOTS", "TAGS"
    );
    for p in peers {
        let status = if p.drained {
            "drained".to_owned()
        } else {
            format!("{:?}", p.status).to_ascii_lowercase()
        };
        let os_arch = format!("{}/{}", p.capabilities.os, p.capabilities.arch);
        let slots = format!("{}/{}", p.free_slots(), p.telemetry.slots);
        let tags = p.capabilities.tags.join(",");
        println!(
            "{:<18} {:<10} {:<9} {:<14} {:<10} {:<18} {}",
            p.node_id, status, p.capabilities.spock_version, os_arch, slots, tags, p.url
        );
    }
}

fn run_findings(cmd: FindingsCommand) -> ExitCode {
    let as_json = match &cmd {
        FindingsCommand::List { json, .. }
        | FindingsCommand::Show { json, .. }
        | FindingsCommand::Verify { json, .. }
        | FindingsCommand::Triage { json, .. } => *json,
        FindingsCommand::Submit(args) => args.json,
    };
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(as_json, "not connected to spock cloud");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);

    match cmd {
        FindingsCommand::List { status, repo, json } => {
            let mut query = Vec::new();
            if let Some(s) = status {
                query.push(format!("status={s}"));
            }
            if let Some(r) = repo {
                query.push(format!("repo={r}"));
            }
            let path = if query.is_empty() {
                "/v1/findings".to_owned()
            } else {
                format!("/v1/findings?{}", query.join("&"))
            };
            match client.get_json(&path) {
                Ok(val) => {
                    if json {
                        println!("{}", serde_json::to_string_pretty(&val).unwrap());
                    } else if let Some(arr) = val["findings"].as_array() {
                        if arr.is_empty() {
                            println!("no findings recorded");
                        } else {
                            for f in arr {
                                println!(
                                    "{}  {:14}  {:8}  {}  {}  {}",
                                    f["id"].as_str().unwrap_or("?"),
                                    f["status"].as_str().unwrap_or("?"),
                                    f["severity"].as_str().unwrap_or("?"),
                                    f["repo"].as_str().unwrap_or("?"),
                                    f["bugSlug"].as_str().unwrap_or("?"),
                                    f["title"].as_str().unwrap_or(""),
                                );
                            }
                        }
                    }
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    emit_error(json, &e);
                    ExitCode::from(1)
                }
            }
        }
        FindingsCommand::Show { finding_id, json } => {
            match client.get_json(&format!("/v1/findings/{finding_id}")) {
                Ok(val) => {
                    if json {
                        println!("{}", serde_json::to_string_pretty(&val).unwrap());
                    } else {
                        let f = &val["finding"];
                        println!("Finding:   {}", f["id"].as_str().unwrap_or("?"));
                        println!("Title:     {}", f["title"].as_str().unwrap_or("?"));
                        println!(
                            "Repo:      {} @ {}",
                            f["repo"].as_str().unwrap_or("?"),
                            f["baseSha"].as_str().unwrap_or("?")
                        );
                        println!(
                            "Status:    {} ({}, {})",
                            f["status"].as_str().unwrap_or("?"),
                            f["severity"].as_str().unwrap_or("?"),
                            f["ecosystem"].as_str().unwrap_or("?"),
                        );
                        if let Some(reason) = f["rejectionReason"].as_str() {
                            println!("Rejected:  {reason}");
                        }
                        if let Some(replay) = f["spockReplayCmd"].as_str() {
                            println!("Replay:    {replay}");
                        }
                        if let Some(log) = val["verifier_log"].as_str()
                            && !log.is_empty()
                        {
                            println!("
--- verifier.log ---
{log}");
                        }
                    }
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    emit_error(json, &e);
                    ExitCode::from(1)
                }
            }
        }
        FindingsCommand::Submit(args) => {
            let SubmitFindingArgs {
                repo,
                base_sha,
                bug_slug,
                title,
                repro_patch,
                fix_patch,
                repro_cmd,
                suite_cmd,
                report,
                repo_dir,
                repo_tar,
                vendor_tar,
                severity,
                ecosystem,
                visibility,
                seed,
                replay_cmd,
                force,
                verify,
                json,
            } = *args;
            let repro_text = match fs::read_to_string(&repro_patch) {
                Ok(s) => s,
                Err(e) => {
                    emit_error(json, &format!("failed to read {}: {e}", repro_patch.display()));
                    return ExitCode::from(2);
                }
            };
            let fix_text = match fs::read_to_string(&fix_patch) {
                Ok(s) => s,
                Err(e) => {
                    emit_error(json, &format!("failed to read {}: {e}", fix_patch.display()));
                    return ExitCode::from(2);
                }
            };
            let report_text = match report {
                Some(p) => match fs::read_to_string(&p) {
                    Ok(s) => Some(s),
                    Err(e) => {
                        emit_error(json, &format!("failed to read {}: {e}", p.display()));
                        return ExitCode::from(2);
                    }
                },
                None => None,
            };

            let mut repo_artifact_hash: Option<String> = None;
            if let Some(dir) = repo_dir {
                let abs_dir = match canonical_or_abs(&dir) {
                    Ok(p) => p,
                    Err(e) => {
                        emit_error(json, &e);
                        return ExitCode::from(2);
                    }
                };
                let tar_bytes = match build_directories_tar(&abs_dir, std::slice::from_ref(&abs_dir)) {
                    Ok(b) => b,
                    Err(e) => {
                        emit_error(json, &e);
                        return ExitCode::from(2);
                    }
                };
                let art = LocalArtifact {
                    rel_path: format!("{bug_slug}-repo.tar"),
                    disk_path: abs_dir,
                    kind: "tar",
                    extract: false,
                    bytes: Some(tar_bytes),
                };
                match client.sync_artifacts(&[art]) {
                    Ok(refs) => repo_artifact_hash = refs.into_iter().next().map(|r| r.hash),
                    Err(e) => {
                        emit_error(json, &e);
                        return ExitCode::from(1);
                    }
                }
            } else if let Some(tar_path) = repo_tar {
                let art = LocalArtifact {
                    rel_path: tar_path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("repo.tar")
                        .to_owned(),
                    disk_path: tar_path,
                    kind: "tar",
                    extract: false,
                    bytes: None,
                };
                match client.sync_artifacts(&[art]) {
                    Ok(refs) => repo_artifact_hash = refs.into_iter().next().map(|r| r.hash),
                    Err(e) => {
                        emit_error(json, &e);
                        return ExitCode::from(1);
                    }
                }
            }

            let mut vendor_artifact_hash: Option<String> = None;
            if let Some(vpath) = vendor_tar {
                let art = LocalArtifact {
                    rel_path: vpath
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("vendor.tar")
                        .to_owned(),
                    disk_path: vpath,
                    kind: "tar",
                    extract: false,
                    bytes: None,
                };
                match client.sync_artifacts(&[art]) {
                    Ok(refs) => vendor_artifact_hash = refs.into_iter().next().map(|r| r.hash),
                    Err(e) => {
                        emit_error(json, &e);
                        return ExitCode::from(1);
                    }
                }
            }

            let payload = serde_json::json!({
                "repo": repo,
                "base_sha": base_sha,
                "bug_slug": bug_slug,
                "title": title,
                "severity": severity,
                "ecosystem": ecosystem,
                "visibility": visibility,
                "repro_cmd": repro_cmd,
                "suite_cmd": suite_cmd,
                "repro_patch": repro_text,
                "fix_patch": fix_text,
                "report_md": report_text,
                "repo_artifact_hash": repo_artifact_hash,
                "vendor_artifact_hash": vendor_artifact_hash,
                "spock_seed": seed,
                "spock_replay_cmd": replay_cmd,
                "force": force,
                "verify_now": verify,
            });
            match client.post_json("/v1/findings", &payload) {
                Ok(val) => {
                    if json {
                        println!("{}", serde_json::to_string_pretty(&val).unwrap());
                    } else {
                        let f = &val["finding"];
                        let dedup = val["deduplicated"].as_bool().unwrap_or(false);
                        println!(
                            "{} finding {} [{}] ({} @ {})",
                            if dedup { "Deduplicated" } else { "Submitted" },
                            f["id"].as_str().unwrap_or("?"),
                            f["status"].as_str().unwrap_or("?"),
                            f["repo"].as_str().unwrap_or("?"),
                            f["bugSlug"].as_str().unwrap_or("?"),
                        );
                    }
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    emit_error(json, &e);
                    ExitCode::from(1)
                }
            }
        }
        FindingsCommand::Verify { finding_id, instance_type, json } => {
            let payload = serde_json::json!({ "instance_type": instance_type });
            match client.post_json(&format!("/v1/findings/{finding_id}/verify"), &payload) {
                Ok(val) => {
                    if json {
                        println!("{}", serde_json::to_string_pretty(&val).unwrap());
                    } else {
                        let ok = val["verified"].as_bool().unwrap_or(false);
                        let st = val["finding"]["status"].as_str().unwrap_or("?");
                        println!("Finding {finding_id}: verified={ok} status={st}");
                        if let Some(reason) = val["finding"]["rejectionReason"].as_str() {
                            eprintln!("Reason: {reason}");
                        }
                    }
                    if val["verified"].as_bool().unwrap_or(false) {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::from(1)
                    }
                }
                Err(e) => {
                    emit_error(json, &e);
                    ExitCode::from(1)
                }
            }
        }
        FindingsCommand::Triage { finding_id, status, pr_url, json } => {
            let payload = serde_json::json!({ "status": status, "pr_url": pr_url });
            match client.patch_json(&format!("/v1/findings/{finding_id}"), &payload) {
                Ok(val) => {
                    if json {
                        println!("{}", serde_json::to_string_pretty(&val).unwrap());
                    } else {
                        println!(
                            "Updated finding {finding_id} -> {}",
                            val["finding"]["status"].as_str().unwrap_or("?")
                        );
                    }
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    emit_error(json, &e);
                    ExitCode::from(1)
                }
            }
        }
    }
}

fn run_config(
    max_instances: Option<String>,
    default_shards: Option<u64>,
    default_instance_type: Option<String>,
    inactivity_timeout_ms: Option<u64>,
    as_json: bool,
) -> ExitCode {
    let cfg = match load_config() {
        Ok(Some(c)) => c,
        Ok(None) => {
            emit_error(as_json, "not connected to spock cloud");
            return ExitCode::from(1);
        }
        Err(e) => {
            emit_error(as_json, &e);
            return ExitCode::from(1);
        }
    };
    let mut client = CloudClient::new(&cfg);
    let mut patch = serde_json::Map::new();
    if let Some(raw) = max_instances {
        let trimmed = raw.trim().to_ascii_lowercase();
        if trimmed == "unlimited" || trimmed == "none" || trimmed == "null" {
            patch.insert("maxInstances".into(), serde_json::Value::Null);
        } else if let Ok(n) = trimmed.parse::<u64>()
            && n > 0
        {
            patch.insert("maxInstances".into(), serde_json::Value::from(n));
        } else {
            emit_error(
                as_json,
                &format!(
                    "invalid --max-instances `{raw}`: expected positive integer or `unlimited`"
                ),
            );
            return ExitCode::from(2);
        }
    }
    if let Some(s) = default_shards {
        patch.insert("defaultShards".into(), serde_json::Value::from(s));
    }
    if let Some(t) = default_instance_type {
        patch.insert("defaultInstanceType".into(), serde_json::Value::from(t));
    }
    if let Some(ms) = inactivity_timeout_ms {
        patch.insert("inactivityTimeoutMs".into(), serde_json::Value::from(ms));
    }

    let res = if patch.is_empty() {
        client.get_json("/v1/config")
    } else {
        client.put_json("/v1/config", &serde_json::Value::Object(patch))
    };

    match res {
        Ok(val) => {
            if as_json {
                println!("{}", serde_json::to_string_pretty(&val).unwrap());
            } else {
                let c = &val["config"];
                let cap = c["maxInstances"]
                    .as_u64()
                    .map_or_else(|| "unlimited".to_owned(), |n| n.to_string());
                println!("spock cloud runner config (KeystoneDB):");
                println!("  max_instances:         {cap}");
                println!("  default_shards:        {}", c["defaultShards"]);
                println!(
                    "  default_instance_type: {}",
                    c["defaultInstanceType"].as_str().unwrap_or("standard-1")
                );
                println!("  inactivity_timeout_ms: {}", c["inactivityTimeoutMs"]);
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            emit_error(as_json, &e);
            ExitCode::from(1)
        }
    }
}

fn emit_error(as_json: bool, msg: &str) {
    if as_json {
        eprintln!("{}", crate::json_stderr_error(msg));
    } else {
        eprintln!("error: {msg}");
    }
}

// ---------------------------------------------------------------------------
// Config persistence (~/.config/spock/cloud.json, mode 0600)
// ---------------------------------------------------------------------------

pub(crate) fn config_path() -> Result<PathBuf, String> {
    if let Some(custom) = std::env::var_os("SPOCK_CLOUD_CONFIG")
        && !custom.is_empty()
    {
        return Ok(PathBuf::from(custom));
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return Ok(PathBuf::from(xdg).join("spock").join("cloud.json"));
    }
    if let Some(home) = std::env::var_os("HOME")
        && !home.is_empty()
    {
        return Ok(PathBuf::from(home).join(".config").join("spock").join("cloud.json"));
    }
    if let Some(appdata) = std::env::var_os("APPDATA")
        && !appdata.is_empty()
    {
        return Ok(PathBuf::from(appdata).join("spock").join("cloud.json"));
    }
    Err("cannot determine config directory (HOME / XDG_CONFIG_HOME not set)".into())
}

pub(crate) fn load_config() -> Result<Option<CloudConfig>, String> {
    let path = config_path()?;
    if !path.exists() {
        return Ok(None);
    }
    let text =
        fs::read_to_string(&path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let cfg: CloudConfig = serde_json::from_str(&text)
        .map_err(|e| format!("invalid cloud config {}: {e}", path.display()))?;
    Ok(Some(cfg))
}

pub(crate) fn save_config(cfg: &CloudConfig) -> Result<PathBuf, String> {
    let path = config_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("failed to serialize config: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("failed to open {}: {e}", path.display()))?;
        file.write_all(json.as_bytes())
            .and_then(|()| file.write_all(b"\n"))
            .map_err(|e| format!("failed to write {}: {e}", path.display()))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("failed to chmod 0600 {}: {e}", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(&path, format!("{json}\n"))
            .map_err(|e| format!("failed to write {}: {e}", path.display()))?;
    }

    Ok(path)
}

// ---------------------------------------------------------------------------
// HTTP client + content-addressed artifact sync
// ---------------------------------------------------------------------------

pub(crate) struct CloudClient {
    endpoint: String,
    auth_mode: AuthMode,
    token: Option<String>,
    cached_access_jwt: Option<String>,
    agent: ureq::Agent,
    /// Hashes already confirmed present on the server during this CLI invocation.
    known_present: HashSet<String>,
}

impl CloudClient {
    pub(crate) fn new(cfg: &CloudConfig) -> Self {
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(600)))
            .http_status_as_error(false)
            .build();
        Self {
            endpoint: cfg.endpoint.trim_end_matches('/').to_owned(),
            auth_mode: cfg.auth_mode,
            token: cfg.token.clone(),
            cached_access_jwt: None,
            agent: config.into(),
            known_present: HashSet::new(),
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.endpoint)
    }

    fn resolve_access_jwt(&mut self) -> Option<String> {
        if self.auth_mode != AuthMode::Access {
            return None;
        }
        if let Some(jwt) = &self.cached_access_jwt {
            return Some(jwt.clone());
        }
        if let Ok(jwt) = fetch_cloudflared_access_token(&self.endpoint) {
            self.cached_access_jwt = Some(jwt.clone());
            return Some(jwt);
        }
        None
    }

    fn apply_auth<B>(&mut self, mut req: ureq::RequestBuilder<B>) -> ureq::RequestBuilder<B> {
        if let Ok(cid) = std::env::var("CF_ACCESS_CLIENT_ID")
            && let Ok(csec) = std::env::var("CF_ACCESS_CLIENT_SECRET")
            && !cid.trim().is_empty()
            && !csec.trim().is_empty()
        {
            req = req
                .header("cf-access-client-id", cid.trim())
                .header("cf-access-client-secret", csec.trim());
        }
        if let Some(jwt) = self.resolve_access_jwt() {
            req = req.header("cf-access-jwt-assertion", &jwt).header("cf-access-token", &jwt);
        }
        if let Some(tok) = &self.token {
            req = req.header("authorization", &format!("Bearer {tok}"));
        }
        req
    }

    pub(crate) fn exchange_access_login(
        &mut self,
    ) -> Result<(Option<String>, Option<String>, HealthResponse), String> {
        let req = self.agent.post(&self.url("/v1/auth/login"));
        let mut resp = self
            .apply_auth(req)
            .send_json(serde_json::json!({ "device_name": "spock-cli" }))
            .map_err(|e| format!("POST /v1/auth/login failed: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!("HTTP {status}: {}", extract_error_message(&body)));
        }
        let val: serde_json::Value =
            serde_json::from_str(&body).map_err(|e| format!("invalid login JSON: {e}"))?;
        let token = val.get("token").and_then(serde_json::Value::as_str).map(str::to_owned);
        let user = val.get("user").and_then(serde_json::Value::as_str).map(str::to_owned);
        let health: HealthResponse = serde_json::from_value(val["health"].clone())
            .map_err(|e| format!("invalid health in login response: {e}"))?;
        if let Some(tok) = &token {
            self.token = Some(tok.clone());
        }
        Ok((token, user, health))
    }

    pub(crate) fn get_json(&mut self, path: &str) -> Result<serde_json::Value, String> {
        let req = self.agent.get(&self.url(path));
        let mut resp = self.apply_auth(req).call().map_err(|e| format!("HTTP error: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!("HTTP {status}: {}", extract_error_message(&body)));
        }
        serde_json::from_str(&body).map_err(|e| format!("invalid JSON from {path}: {e}"))
    }

    pub(crate) fn put_json<T: Serialize>(
        &mut self,
        path: &str,
        payload: &T,
    ) -> Result<serde_json::Value, String> {
        let req = self.agent.put(&self.url(path));
        let mut resp =
            self.apply_auth(req).send_json(payload).map_err(|e| format!("HTTP error: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!("HTTP {status}: {}", extract_error_message(&body)));
        }
        serde_json::from_str(&body).map_err(|e| format!("invalid JSON from {path}: {e}"))
    }

    pub(crate) fn post_json<T: Serialize>(
        &mut self,
        path: &str,
        payload: &T,
    ) -> Result<serde_json::Value, String> {
        let req = self.agent.post(&self.url(path));
        let mut resp =
            self.apply_auth(req).send_json(payload).map_err(|e| format!("HTTP error: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!("HTTP {status}: {}", extract_error_message(&body)));
        }
        serde_json::from_str(&body).map_err(|e| format!("invalid JSON from {path}: {e}"))
    }

    pub(crate) fn health(&mut self) -> Result<HealthResponse, String> {
        let req = self.agent.get(&self.url("/health"));
        let mut resp = self.apply_auth(req).call().map_err(|e| format!("HTTP error: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if status == 401 {
            return Err("unauthorized: invalid bearer token".into());
        }
        if !(200..300).contains(&status) {
            return Err(format!("HTTP {status}: {}", extract_error_message(&body)));
        }
        serde_json::from_str(&body).map_err(|e| format!("invalid /health JSON: {e}"))
    }

    /// Hash local files (or in-memory tar bundles) with SHA-256, query `/v1/artifacts/check`,
    /// and upload only missing blobs (sending `x-spock-sha256` for streaming R2 uploads).
    pub(crate) fn sync_artifacts(
        &mut self,
        artifacts: &[LocalArtifact],
    ) -> Result<Vec<ArtifactRef>, String> {
        let mut refs = Vec::with_capacity(artifacts.len());
        let mut by_hash: BTreeMap<String, (&LocalArtifact, Vec<u8>)> = BTreeMap::new();

        for art in artifacts {
            let bytes = match &art.bytes {
                Some(b) => b.clone(),
                None => fs::read(&art.disk_path)
                    .map_err(|e| format!("failed to read {}: {e}", art.disk_path.display()))?,
            };
            let hash = sha256_hex(&bytes);
            refs.push(ArtifactRef {
                path: art.rel_path.clone(),
                hash: hash.clone(),
                kind: Some(art.kind.to_owned()),
                extract: art.extract,
            });
            by_hash.entry(hash).or_insert((art, bytes));
        }

        let to_check: Vec<String> =
            by_hash.keys().filter(|h| !self.known_present.contains(*h)).cloned().collect();

        if !to_check.is_empty() {
            let check_req = self.agent.post(&self.url("/v1/artifacts/check"));
            let mut resp = self
                .apply_auth(check_req)
                .send_json(serde_json::json!({ "hashes": to_check }))
                .map_err(|e| format!("artifact check failed: {e}"))?;
            let status = resp.status().as_u16();
            let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
            if !(200..300).contains(&status) {
                return Err(format!(
                    "artifact check failed (HTTP {status}): {}",
                    extract_error_message(&body)
                ));
            }
            let checked: ArtifactCheckResponse = serde_json::from_str(&body)
                .map_err(|e| format!("invalid artifact check JSON: {e}"))?;
            for h in checked.present {
                self.known_present.insert(h);
            }

            if !checked.missing.is_empty() {
                let mut total_bytes: usize = 0;
                let mut summary_parts: Vec<String> = Vec::new();
                for h in &checked.missing {
                    if let Some((art, bytes)) = by_hash.get(h) {
                        total_bytes += bytes.len();
                        let label = if art.extract { "bundle.tar" } else { &art.rel_path };
                        summary_parts.push(format!("{label} ({})", format_bytes(bytes.len())));
                    }
                }
                eprintln!(
                    "spock cloud: uploading {} artifact(s) ({}): {}",
                    checked.missing.len(),
                    format_bytes(total_bytes),
                    summary_parts.join(", "),
                );
            }

            for missing_hash in checked.missing {
                let Some((art, bytes)) = by_hash.get(&missing_hash) else { continue };
                let up_req = self.agent.post(&self.url("/v1/artifacts"));
                let mut up = self
                    .apply_auth(up_req)
                    .header("content-type", "application/octet-stream")
                    .header("x-spock-sha256", &missing_hash)
                    .header("x-spock-hash", &missing_hash)
                    .header("x-spock-kind", art.kind)
                    .header("x-spock-name", &art.rel_path)
                    .send(bytes.as_slice())
                    .map_err(|e| format!("upload artifact {} failed: {e}", art.rel_path))?;
                let up_status = up.status().as_u16();
                let up_body =
                    up.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
                if !(200..300).contains(&up_status) {
                    return Err(format!(
                        "upload artifact {} failed (HTTP {up_status}): {}",
                        art.rel_path,
                        extract_error_message(&up_body)
                    ));
                }
                self.known_present.insert(missing_hash);
            }
        }

        Ok(refs)
    }

    pub(crate) fn run_test(&mut self, req: &CloudTestRequest) -> Result<CloudTestResponse, String> {
        let http_req = self.agent.post(&self.url("/v1/test"));
        let mut resp = self
            .apply_auth(http_req)
            .send_json(req)
            .map_err(|e| format!("POST /v1/test failed: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!(
                "cloud test failed (HTTP {status}): {}",
                extract_error_message(&body)
            ));
        }

        // Async job submission (`202 Accepted`): poll `/v1/jobs/:id` until finished so long
        // multi-seed campaigns never hit Cloudflare's ~100s synchronous edge HTTP timeout.
        if status == 202 {
            let val: serde_json::Value = serde_json::from_str(&body)
                .map_err(|e| format!("invalid async /v1/test JSON: {e}"))?;
            let job_id = val["job_id"]
                .as_str()
                .ok_or_else(|| "async /v1/test missing job_id".to_owned())?
                .to_owned();
            let shards = val["shards"].as_u64().unwrap_or(1);
            let instance_type = val["instance_type"].as_str().unwrap_or("default");
            eprintln!(
                "spock cloud: submitted job {job_id} ({shards} shard(s), {instance_type}) — cancel: spock cloud cancel {job_id}"
            );
            let poll_path = val["poll_url"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| format!("/v1/jobs/{job_id}"));
            return self.poll_test_job(&job_id, &poll_path);
        }

        serde_json::from_str(&body).map_err(|e| format!("invalid /v1/test JSON: {e}"))
    }

    fn poll_test_job(
        &mut self,
        job_id: &str,
        poll_path: &str,
    ) -> Result<CloudTestResponse, String> {
        let mut consecutive_errors = 0u32;
        let mut last_completed: u64 = 0;
        loop {
            std::thread::sleep(Duration::from_millis(1200));
            let val = match self.get_json(poll_path) {
                Ok(v) => {
                    consecutive_errors = 0;
                    v
                }
                Err(e) => {
                    consecutive_errors += 1;
                    if consecutive_errors >= 5 {
                        return Err(format!("polling {poll_path} failed: {e}"));
                    }
                    continue;
                }
            };
            let job = &val["job"];
            let status = job["status"].as_str().unwrap_or("running");
            let shards_completed = job["shardsCompleted"].as_u64().unwrap_or(0);
            let shards_requested = job["shardsRequested"].as_u64().unwrap_or(1);
            if shards_completed > last_completed {
                last_completed = shards_completed;
                eprintln!(
                    "spock cloud: job {job_id} progress: {shards_completed}/{shards_requested} shard(s) complete"
                );
            }
            if status == "running" {
                continue;
            }
            if status == "cancelled" {
                let msg = job["summary"].as_str().unwrap_or("cloud job cancelled");
                return Err(format!("cancelled: {msg}"));
            }
            if status == "error" {
                let msg = job["summary"]
                    .as_str()
                    .or_else(|| job["output"]["error"].as_str())
                    .unwrap_or("cloud job failed");
                return Err(msg.to_owned());
            }
            let output = &job["output"];
            if let Ok(full) = serde_json::from_value::<CloudTestResponse>(output.clone()) {
                return Ok(full);
            }
            // Fallback when job.output stores raw TestResultJson directly.
            return Ok(CloudTestResponse {
                result: output.clone(),
                cloud: CloudTestMeta {
                    shards_requested: job["shardsRequested"].as_u64().unwrap_or(1),
                    shards_completed: job["shardsCompleted"].as_u64().unwrap_or(1),
                    stopped_early: false,
                    wall_ms: job["wallMs"].as_u64().unwrap_or(0),
                    runner_ids: job["runnerIds"]
                        .as_array()
                        .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
                        .unwrap_or_default(),
                },
            });
        }
    }

    pub(crate) fn patch_json(
        &mut self,
        path: &str,
        payload: &serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let http_req = self.agent.patch(&self.url(path));
        let mut resp = self
            .apply_auth(http_req)
            .send_json(payload)
            .map_err(|e| format!("PATCH {path} failed: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!("PATCH {path} failed (HTTP {status}): {}", extract_error_message(&body)));
        }
        serde_json::from_str(&body).map_err(|e| format!("invalid {path} JSON: {e}"))
    }

    pub(crate) fn run_check(
        &mut self,
        req: &CloudCheckRequest,
    ) -> Result<CommandRunResponse, String> {
        self.post_command("/v1/check", req)
    }

    pub(crate) fn run_prove(
        &mut self,
        req: &CloudProveRequest,
    ) -> Result<CommandRunResponse, String> {
        self.post_command("/v1/prove", req)
    }

    fn post_command<T: Serialize>(
        &mut self,
        path: &str,
        req: &T,
    ) -> Result<CommandRunResponse, String> {
        let http_req = self.agent.post(&self.url(path));
        let mut resp = self
            .apply_auth(http_req)
            .send_json(req)
            .map_err(|e| format!("POST {path} failed: {e}"))?;
        let status = resp.status().as_u16();
        let body = resp.body_mut().read_to_string().map_err(|e| format!("read body: {e}"))?;
        if !(200..300).contains(&status) {
            return Err(format!(
                "cloud request {path} failed (HTTP {status}): {}",
                extract_error_message(&body)
            ));
        }
        serde_json::from_str(&body).map_err(|e| format!("invalid {path} JSON: {e}"))
    }
}

fn extract_error_message(body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(body)
        && let Some(msg) = val.get("error").and_then(serde_json::Value::as_str)
    {
        return msg.to_owned();
    }
    body.trim().to_owned()
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

// ---------------------------------------------------------------------------
// Workspace artifact collection for check, prove, and test
// ---------------------------------------------------------------------------

pub(crate) struct CollectedSuite {
    pub(crate) artifacts: Vec<LocalArtifact>,
    pub(crate) remote_paths: Vec<String>,
    pub(crate) remote_root: Option<String>,
}

/// Collect all `.spock` files needed to run a suite (`check` or `prove`) remotely.
pub(crate) fn collect_suite_artifacts(
    paths: &[PathBuf],
    root: Option<&Path>,
) -> Result<CollectedSuite, String> {
    let selected = if paths.is_empty() {
        if let Some(root_dir) = root {
            specs::discover_files(&[root_dir.to_path_buf()])?
        } else {
            specs::default_files()?
        }
    } else {
        specs::discover_files(paths)?
    };

    if selected.is_empty() {
        return Err("no `.spock` files found to upload to spock cloud".into());
    }

    // Collect every selected `.spock` file plus all sibling `.spock` files in each inferred
    // source root so `use` module imports resolve identically inside the cloud container.
    let mut disk_files: BTreeMap<PathBuf, &'static str> = BTreeMap::new();
    let mut extra_roots: Vec<PathBuf> = Vec::new();
    if let Some(r) = root {
        extra_roots.push(canonical_or_abs(r)?);
    }

    for sf in &selected {
        let abs = canonical_or_abs(sf.path())?;
        if abs.is_file() {
            disk_files.insert(abs.clone(), "spock");
        }
        if root.is_none()
            && let Ok(inferred) = spock_types::SourceRoot::infer_on_disk(&abs)
        {
            let dir = canonical_or_abs(inferred.dir())?;
            if dir.is_dir() && !extra_roots.contains(&dir) {
                extra_roots.push(dir);
            }
        }
    }

    for rdir in &extra_roots {
        if let Ok(found) = specs::discover_files(std::slice::from_ref(rdir)) {
            for sf in found {
                if let Ok(abs) = canonical_or_abs(sf.path())
                    && abs.is_file()
                {
                    disk_files.entry(abs).or_insert("spock");
                }
            }
        }
    }

    let mut anchor_paths: Vec<PathBuf> = disk_files.keys().cloned().collect();
    if let Some(r) = root {
        anchor_paths.push(canonical_or_abs(r)?);
    }
    let base_dir = common_ancestor_dir(&anchor_paths)?;

    let artifacts: Vec<LocalArtifact> = disk_files
        .into_iter()
        .map(|(disk_path, kind)| {
            let rel_path = relative_slash_path(&base_dir, &disk_path)?;
            Ok(LocalArtifact { rel_path, disk_path, kind, extract: false, bytes: None })
        })
        .collect::<Result<_, String>>()?;

    let remote_paths: Vec<String> = if paths.is_empty() {
        if let Some(r) = root {
            vec![relative_slash_path(&base_dir, &canonical_or_abs(r)?)?]
        } else {
            selected
                .iter()
                .map(|sf| relative_slash_path(&base_dir, &canonical_or_abs(sf.path())?))
                .collect::<Result<_, String>>()?
        }
    } else {
        paths
            .iter()
            .map(|p| relative_slash_path(&base_dir, &canonical_or_abs(p)?))
            .collect::<Result<_, String>>()?
    };

    let remote_root = match root {
        Some(r) => Some(relative_slash_path(&base_dir, &canonical_or_abs(r)?)?),
        None => None,
    };

    Ok(CollectedSuite { artifacts, remote_paths, remote_root })
}

pub(crate) struct CollectedTestArtifacts {
    pub(crate) artifacts: Vec<LocalArtifact>,
    pub(crate) remote_spec: String,
    pub(crate) remote_root: Option<String>,
    pub(crate) remote_entry_bins: Vec<String>,
}

/// Collect `.spock` files, entry artifacts, `--vfs-dir` / `--vfs-mount` / `--bundle` directories
/// (packed into a deterministic POSIX ustar `.tar` bundle), and script args for a single `spock test`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn collect_test_artifacts(
    spec_path: &Path,
    project_dir: &Path,
    entry: &str,
    runtime: &str,
    test_args: &[String],
    extra_bundles: &[PathBuf],
    entry_bins: &std::collections::HashMap<String, String>,
    root: Option<&Path>,
) -> Result<CollectedTestArtifacts, String> {
    let abs_spec = canonical_or_abs(spec_path)?;
    let abs_project = canonical_or_abs(project_dir)?;

    let mut disk_files: BTreeMap<PathBuf, &'static str> = BTreeMap::new();
    let mut bundle_dirs: Vec<PathBuf> = Vec::new();
    disk_files.insert(abs_spec.clone(), "spock");

    // Include `spock.toml` if present so project_root_for() resolves identically in the container.
    let spock_toml = abs_project.join("spock.toml");
    if spock_toml.is_file() {
        disk_files.insert(spock_toml, "file");
    }

    // Include sibling `.spock` files under the source root for `use` imports.
    let source_root_dir = if let Some(r) = root {
        Some(canonical_or_abs(r)?)
    } else {
        spock_types::SourceRoot::infer_on_disk(&abs_spec)
            .ok()
            .and_then(|sr| canonical_or_abs(sr.dir()).ok())
    };
    if let Some(rdir) = &source_root_dir
        && rdir.is_dir()
        && let Ok(found) = specs::discover_files(std::slice::from_ref(rdir))
    {
        for sf in found {
            if let Ok(abs) = canonical_or_abs(sf.path())
                && abs.is_file()
            {
                disk_files.entry(abs).or_insert("spock");
            }
        }
    }

    let mut register_candidate = |raw: &Path, default_kind: &'static str| -> Result<(), String> {
        let candidate = if raw.is_absolute() { raw.to_path_buf() } else { abs_project.join(raw) };
        if let Some(bad) = has_sensitive_component(raw).or_else(|| has_sensitive_component(&candidate)) {
            return Err(format!(
                "refusing to upload sensitive path '{}' (matched '{bad}') to spock cloud",
                candidate.display()
            ));
        }
        if candidate.is_file() {
            let abs = canonical_or_abs(&candidate)?;
            let kind = if default_kind == "wasm"
                || abs.extension().and_then(|e| e.to_str()) == Some("wasm")
            {
                "wasm"
            } else {
                default_kind
            };
            disk_files.insert(abs, kind);
        } else if candidate.is_dir() {
            let abs = canonical_or_abs(&candidate)?;
            if !bundle_dirs.contains(&abs) {
                bundle_dirs.push(abs);
            }
        }
        Ok(())
    };

    // Include the test entry file (e.g. `.wasm`, `.js`, `.py`, binary).
    let entry_kind = if runtime == "wasm" { "wasm" } else { "file" };
    register_candidate(Path::new(entry), entry_kind)?;

    // Auto-collect host files & directories referenced in test `args` (e.g. `--vfs-dir=...`,
    // `--vfs-mount=HOST:GUEST`, or script paths like `app.py`, `sim.rb`, `bundle.avm`, `app.js`).
    let mut i = 0usize;
    while i < test_args.len() {
        let arg = &test_args[i];
        if let Some(dir) = arg.strip_prefix("--vfs-dir=") {
            register_candidate(Path::new(dir), "file")?;
        } else if arg == "--vfs-dir" && i + 1 < test_args.len() {
            i += 1;
            register_candidate(Path::new(&test_args[i]), "file")?;
        } else if let Some(spec_val) = arg.strip_prefix("--vfs-mount=") {
            if let Some((host, _guest)) = spec_val.split_once(':') {
                register_candidate(Path::new(host), "file")?;
            }
        } else if arg == "--vfs-mount" && i + 1 < test_args.len() {
            i += 1;
            if let Some((host, _guest)) = test_args[i].split_once(':') {
                register_candidate(Path::new(host), "file")?;
            }
        } else if !arg.starts_with('-') {
            register_candidate(Path::new(arg), "file")?;
        }
        i += 1;
    }

    // Explicit `--bundle <PATH>` files or directories.
    for extra in extra_bundles {
        register_candidate(extra, "file")?;
    }

    // Any `--entry-bin` overrides.
    let mut remapped_entry_bins: Vec<(String, PathBuf)> = Vec::new();
    for (name, path_str) in entry_bins {
        let candidate = {
            let p = Path::new(path_str);
            if p.is_absolute() { p.to_path_buf() } else { abs_project.join(p) }
        };
        if candidate.is_file() {
            let abs = canonical_or_abs(&candidate)?;
            let kind = if abs.extension().and_then(|e| e.to_str()) == Some("wasm") {
                "wasm"
            } else {
                "file"
            };
            disk_files.insert(abs.clone(), kind);
            remapped_entry_bins.push((name.clone(), abs));
        }
    }

    let mut anchor_paths: Vec<PathBuf> = disk_files.keys().cloned().collect();
    anchor_paths.extend(bundle_dirs.iter().cloned());
    anchor_paths.push(abs_project);
    if let Some(r) = root {
        anchor_paths.push(canonical_or_abs(r)?);
    }
    let base_dir = common_ancestor_dir(&anchor_paths)?;

    let mut artifacts: Vec<LocalArtifact> = disk_files
        .into_iter()
        .map(|(disk_path, kind)| {
            let rel_path = relative_slash_path(&base_dir, &disk_path)?;
            Ok(LocalArtifact { rel_path, disk_path, kind, extract: false, bytes: None })
        })
        .collect::<Result<_, String>>()?;

    // Pack any referenced directories into a single deterministic POSIX ustar tar archive.
    if !bundle_dirs.is_empty() {
        let tar_bytes = build_directories_tar(&base_dir, &bundle_dirs)?;
        if !tar_bytes.is_empty() {
            artifacts.push(LocalArtifact {
                rel_path: ".".to_owned(),
                disk_path: base_dir.clone(),
                kind: "tar",
                extract: true,
                bytes: Some(tar_bytes),
            });
        }
    }

    let remote_entry_bins: Vec<String> = remapped_entry_bins
        .into_iter()
        .map(|(name, abs)| {
            let rel = relative_slash_path(&base_dir, &abs)?;
            Ok(format!("{name}={rel}"))
        })
        .collect::<Result<_, String>>()?;

    let remote_spec = relative_slash_path(&base_dir, &abs_spec)?;
    let remote_root = match root {
        Some(r) => Some(relative_slash_path(&base_dir, &canonical_or_abs(r)?)?),
        None => None,
    };

    Ok(CollectedTestArtifacts { artifacts, remote_spec, remote_root, remote_entry_bins })
}

/// Maximum uncompressed size of a single auto-collected directory tar bundle (128 MiB).
const MAX_BUNDLE_BYTES: usize = 128 * 1024 * 1024;

fn format_bytes(n: usize) -> String {
    if n >= 1024 * 1024 {
        format!("{:.1} MiB", n as f64 / (1024.0 * 1024.0))
    } else if n >= 1024 {
        format!("{:.1} KiB", n as f64 / 1024.0)
    } else {
        format!("{n} B")
    }
}

fn is_sensitive_entry(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".aws"
            | ".ssh"
            | ".env"
            | ".npmrc"
            | ".pypirc"
            | ".netrc"
            | ".git-credentials"
            | "credentials.json"
    ) || lower.starts_with(".env.")
        || lower.starts_with("id_rsa")
        || lower.starts_with("id_ed25519")
        || (lower.starts_with("service-account") && lower.ends_with(".json"))
        || lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p8")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.ends_with(".jks")
}

/// Inspect EVERY path component (e.g. `.ssh/config`, `foo/.aws/credentials`, `keys/service-account-prod.json`).
fn has_sensitive_component(path: &Path) -> Option<String> {
    for comp in path.components() {
        if let Component::Normal(os) = comp {
            let s = os.to_string_lossy();
            if is_sensitive_entry(&s) {
                return Some(s.into_owned());
            }
        }
    }
    None
}

fn should_skip_bundle_entry(name: &str) -> bool {
    is_sensitive_entry(name)
        || matches!(
            name,
            ".git" | ".hg" | ".svn" | "target" | "__pycache__" | ".DS_Store" | ".venv" | ".cache"
        )
}

/// Pack one or more directories into a deterministic POSIX ustar `.tar` archive relative to `base_dir`
/// (sorted paths, zeroed timestamps/uid/gid for content-addressed R2 deduplication; skips secrets/VCS/symlinks).
fn build_directories_tar(base_dir: &Path, dirs: &[PathBuf]) -> Result<Vec<u8>, String> {
    build_directories_tar_with_limit(base_dir, dirs, MAX_BUNDLE_BYTES)
}

fn build_directories_tar_with_limit(
    base_dir: &Path,
    dirs: &[PathBuf],
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let canonical_base = canonical_or_abs(base_dir)?;
    let mut files: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut stack: Vec<PathBuf> = dirs.to_vec();
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir)
            .map_err(|e| format!("failed reading bundle directory {}: {e}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("read_dir entry error: {e}"))?;
            let path = entry.path();
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if should_skip_bundle_entry(&name_str) {
                continue;
            }
            let ft = entry
                .file_type()
                .map_err(|e| format!("file_type error on {}: {e}", path.display()))?;
            if ft.is_symlink() {
                // Reject symlinks escaping the allowed directory; skip in-tree symlinks cleanly.
                if let Ok(target) = fs::canonicalize(&path)
                    && !target.starts_with(&canonical_base)
                {
                    return Err(format!(
                        "refusing symlink '{}' escaping bundle root '{}'",
                        path.display(),
                        canonical_base.display()
                    ));
                }
                continue;
            }
            if ft.is_dir() {
                stack.push(path);
            } else if ft.is_file() {
                let rel = relative_slash_path(base_dir, &path)?;
                files.insert(rel, path);
            }
        }
    }

    if files.is_empty() {
        return Ok(Vec::new());
    }

    let mut out = Vec::new();
    for (rel, disk_path) in files {
        let meta = fs::metadata(&disk_path)
            .map_err(|e| format!("failed stat bundled file {}: {e}", disk_path.display()))?;
        if out.len().saturating_add(meta.len() as usize).saturating_add(2048) > max_bytes {
            return Err(format!(
                "bundle exceeds max size ({}); narrow --vfs-dir / --bundle paths",
                format_bytes(max_bytes)
            ));
        }
        let data = fs::read(&disk_path)
            .map_err(|e| format!("failed reading bundled file {}: {e}", disk_path.display()))?;
        append_tar_file(&mut out, &rel, &data)?;
        if out.len().saturating_add(1024) > max_bytes {
            return Err(format!(
                "bundle exceeds max size ({}); narrow --vfs-dir / --bundle paths",
                format_bytes(max_bytes)
            ));
        }
    }
    // End-of-archive: two 512-byte zero blocks.
    out.resize(out.len() + 1024, 0);
    Ok(out)
}

fn append_tar_file(out: &mut Vec<u8>, rel_path: &str, data: &[u8]) -> Result<(), String> {
    // Emit PAX extended header ('x') if path > 100 bytes.
    let path_bytes = rel_path.as_bytes();
    if path_bytes.len() > 100 {
        let mut rec = format!(" path={rel_path}\n");
        let len = rec.len() + 1;
        let digits = len.to_string().len();
        let total_len = rec.len() + digits;
        let final_len =
            if total_len.to_string().len() > digits { total_len + 1 } else { total_len };
        rec = format!("{final_len}{rec}");
        write_ustar_header(out, "PaxHeaders/path", b'x', rec.len() as u64)?;
        out.extend_from_slice(rec.as_bytes());
        let pad = (512 - (rec.len() % 512)) % 512;
        out.resize(out.len() + pad, 0);
    }

    let short_name = if path_bytes.len() > 100 {
        &rel_path[rel_path.len().saturating_sub(99)..]
    } else {
        rel_path
    };
    write_ustar_header(out, short_name, b'0', data.len() as u64)?;
    out.extend_from_slice(data);
    let pad = (512 - (data.len() % 512)) % 512;
    out.resize(out.len() + pad, 0);
    Ok(())
}

fn write_ustar_header(
    out: &mut Vec<u8>,
    name: &str,
    typeflag: u8,
    size: u64,
) -> Result<(), String> {
    let mut header = [0u8; 512];
    let nb = name.as_bytes();
    let nlen = nb.len().min(100);
    header[..nlen].copy_from_slice(&nb[..nlen]);
    header[100..108].copy_from_slice(b"0000644\0");
    header[108..116].copy_from_slice(b"0000000\0");
    header[116..124].copy_from_slice(b"0000000\0");
    let size_oct = format!("{size:011o}\0");
    if size_oct.len() != 12 {
        return Err(format!("file too large for ustar tar: {size} bytes"));
    }
    header[124..136].copy_from_slice(size_oct.as_bytes());
    header[136..148].copy_from_slice(b"00000000000\0");
    header[148..156].fill(b' ');
    header[156] = typeflag;
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    let checksum: u32 = header.iter().map(|&b| u32::from(b)).sum();
    let ck_str = format!("{checksum:06o}\0 ");
    header[148..156].copy_from_slice(ck_str.as_bytes());
    out.extend_from_slice(&header);
    Ok(())
}

fn canonical_or_abs(path: &Path) -> Result<PathBuf, String> {
    if let Ok(c) = fs::canonicalize(path) {
        return Ok(c);
    }
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().map_err(|e| format!("failed to read cwd: {e}"))?.join(path)
    };
    Ok(clean_lexical(&abs))
}

fn clean_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn common_ancestor_dir(paths: &[PathBuf]) -> Result<PathBuf, String> {
    let first = paths.first().ok_or("no paths to anchor")?;
    let mut prefix: Vec<Component<'_>> = if first.is_dir() {
        first.components().collect()
    } else {
        first.parent().unwrap_or(first).components().collect()
    };

    for p in &paths[1..] {
        let dir = if p.is_dir() { p.as_path() } else { p.parent().unwrap_or(p) };
        let comps: Vec<Component<'_>> = dir.components().collect();
        let common = prefix.iter().zip(&comps).take_while(|(a, b)| a == b).count();
        prefix.truncate(common);
    }

    if prefix.is_empty() {
        return Err("could not compute common workspace directory for cloud upload".into());
    }
    let mut out = PathBuf::new();
    for comp in prefix {
        out.push(comp);
    }
    Ok(out)
}

fn relative_slash_path(base: &Path, target: &Path) -> Result<String, String> {
    let rel = target.strip_prefix(base).map_err(|_| {
        format!("path {} is outside workspace root {}", target.display(), base.display())
    })?;
    if rel.as_os_str().is_empty() {
        return Ok(".".into());
    }
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return Err(format!("unsafe relative path {}", rel.display())),
        }
    }
    Ok(parts.join("/"))
}

// ---------------------------------------------------------------------------
// Cloud dispatch entry points for `spock check` and `spock prove`
// ---------------------------------------------------------------------------

pub(crate) struct CloudCheckOptions<'a> {
    pub(crate) max_distinct: Option<u64>,
    pub(crate) symbolic: bool,
    pub(crate) depth: usize,
    pub(crate) solver: &'a str,
    pub(crate) timeout: u64,
    pub(crate) dump_smt: bool,
    pub(crate) no_coi: bool,
    pub(crate) no_por: bool,
    pub(crate) exact: bool,
}

pub(crate) fn execute_check(
    cfg: &CloudConfig,
    suite: &crate::suite::SuiteArgs,
    opts: CloudCheckOptions<'_>,
) -> ExitCode {
    let collected = match collect_suite_artifacts(&suite.paths, suite.root.as_deref()) {
        Ok(v) => v,
        Err(e) => {
            emit_error(suite.json, &e);
            return ExitCode::from(SPEC_ERROR);
        }
    };
    let mut client = CloudClient::new(cfg);
    let files = match client.sync_artifacts(&collected.artifacts) {
        Ok(f) => f,
        Err(e) => {
            emit_error(suite.json, &e);
            return ExitCode::from(SPEC_ERROR);
        }
    };
    let req = CloudCheckRequest {
        files,
        paths: collected.remote_paths,
        model: suite.model.clone(),
        filter: suite.filter.clone(),
        root: collected.remote_root,
        json: suite.json,
        quiet: suite.quiet,
        ignore_expect: suite.ignore_expect,
        no_cache: suite.no_cache,
        workers: suite.workers,
        max_distinct: opts.max_distinct,
        symbolic: opts.symbolic,
        depth: opts.depth,
        solver: opts.solver.to_owned(),
        timeout: opts.timeout,
        dump_smt: opts.dump_smt,
        no_coi: opts.no_coi,
        no_por: opts.no_por,
        exact: opts.exact,
    };
    match client.run_check(&req) {
        Ok(resp) => emit_command_response(resp),
        Err(e) => {
            emit_error(suite.json, &e);
            ExitCode::from(SPEC_ERROR)
        }
    }
}

pub(crate) fn execute_prove(
    cfg: &CloudConfig,
    suite: &crate::suite::SuiteArgs,
    solver: &str,
    timeout: u64,
    no_vacuity: bool,
    dump_smt: bool,
    triage_depth: usize,
) -> ExitCode {
    let collected = match collect_suite_artifacts(&suite.paths, suite.root.as_deref()) {
        Ok(v) => v,
        Err(e) => {
            emit_error(suite.json, &e);
            return ExitCode::from(SPEC_ERROR);
        }
    };
    let mut client = CloudClient::new(cfg);
    let files = match client.sync_artifacts(&collected.artifacts) {
        Ok(f) => f,
        Err(e) => {
            emit_error(suite.json, &e);
            return ExitCode::from(SPEC_ERROR);
        }
    };
    let req = CloudProveRequest {
        files,
        paths: collected.remote_paths,
        model: suite.model.clone(),
        filter: suite.filter.clone(),
        root: collected.remote_root,
        json: suite.json,
        quiet: suite.quiet,
        ignore_expect: suite.ignore_expect,
        no_cache: suite.no_cache,
        workers: suite.workers,
        solver: solver.to_owned(),
        timeout,
        no_vacuity,
        dump_smt,
        triage_depth,
    };
    match client.run_prove(&req) {
        Ok(resp) => emit_command_response(resp),
        Err(e) => {
            emit_error(suite.json, &e);
            ExitCode::from(SPEC_ERROR)
        }
    }
}

fn emit_command_response(resp: CommandRunResponse) -> ExitCode {
    if !resp.stdout.is_empty() {
        print!("{}", resp.stdout);
    }
    if !resp.stderr.is_empty() {
        eprint!("{}", resp.stderr);
    }
    let code = u8::try_from(resp.exit_code).unwrap_or(1);
    ExitCode::from(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_tar_filters_secrets_and_is_deterministic() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path();
        let vfs = root.join("vfs");
        fs::create_dir_all(vfs.join(".git")).unwrap();
        fs::create_dir_all(vfs.join(".aws")).unwrap();
        fs::create_dir_all(vfs.join(".ssh")).unwrap();
        fs::create_dir_all(vfs.join("lib")).unwrap();

        fs::write(vfs.join("app.py"), b"print('ok')\n").unwrap();
        fs::write(vfs.join("lib/helper.py"), b"x = 1\n").unwrap();
        fs::write(vfs.join(".git/config"), b"secret-git").unwrap();
        fs::write(vfs.join(".env"), b"API_KEY=123").unwrap();
        fs::write(vfs.join(".env.prod"), b"API_KEY=456").unwrap();
        fs::write(vfs.join("cert.pem"), b"PEM").unwrap();
        fs::write(vfs.join("tls.key"), b"KEY").unwrap();
        fs::write(vfs.join("id_rsa"), b"SSHKEY").unwrap();
        fs::write(vfs.join(".aws/credentials"), b"AWS").unwrap();
        fs::write(vfs.join(".ssh/id_ed25519"), b"ED").unwrap();

        let t1 = build_directories_tar(root, std::slice::from_ref(&vfs)).expect("tar 1");
        let t2 = build_directories_tar(root, std::slice::from_ref(&vfs)).expect("tar 2");
        assert_eq!(t1, t2, "tar archive must be byte-for-byte deterministic");

        let text = String::from_utf8_lossy(&t1);
        assert!(text.contains("vfs/app.py"));
        assert!(text.contains("vfs/lib/helper.py"));
        for forbidden in [
            ".git",
            ".env",
            "API_KEY",
            "cert.pem",
            "tls.key",
            "id_rsa",
            "credentials",
            "id_ed25519",
        ] {
            assert!(!text.contains(forbidden), "bundle must not contain {forbidden}");
        }
    }

    #[test]
    fn bundle_tar_enforces_max_size_and_rejects_escaping_symlink() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let root = tmp.path().join("proj");
        let vfs = root.join("vfs");
        fs::create_dir_all(&vfs).unwrap();
        fs::write(vfs.join("big.bin"), vec![0x42u8; 4096]).unwrap();

        let err = build_directories_tar_with_limit(&root, std::slice::from_ref(&vfs), 2048)
            .expect_err("must reject bundle exceeding max_bytes");
        assert!(err.contains("bundle exceeds max size"), "unexpected err: {err}");

        #[cfg(unix)]
        {
            let outside = tmp.path().join("outside.txt");
            fs::write(&outside, b"secret").unwrap();
            std::os::unix::fs::symlink(&outside, vfs.join("escape.txt")).unwrap();
            let err = build_directories_tar(&root, std::slice::from_ref(&vfs))
                .expect_err("must reject symlink escaping bundle root");
            assert!(err.contains("escaping bundle root"), "unexpected err: {err}");
        }
    }

    #[test]
    fn multi_component_sensitive_paths_are_rejected() {
        for bad in [
            ".ssh/config",
            "nested/.aws/credentials",
            "cfg/.npmrc",
            "cfg/.pypirc",
            "home/.netrc",
            ".git-credentials",
            "certs/auth.p8",
            "certs/keystore.jks",
            "gcp/credentials.json",
            "gcp/service-account-prod.json",
            "sub/.env.staging",
        ] {
            assert!(
                has_sensitive_component(Path::new(bad)).is_some(),
                "expected sensitive path rejection for {bad}"
            );
        }
        assert!(has_sensitive_component(Path::new("vfs/lib/app.py")).is_none());
        assert!(has_sensitive_component(Path::new("usr/local/bin/ruby")).is_none());
    }
}
