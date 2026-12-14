//! `spock mcp`: hardened stdio Model Context Protocol server built on the official `rmcp`
//! Rust SDK, backed by the long-lived `spockd` daemon (auto-started on connect).
//!
//! Hardening:
//! - Workspace root containment (`--root DIR`, default current working directory): every file
//!   path is canonicalized and verified to remain within the workspace root unless
//!   `--allow-any-path` is explicitly enabled.
//! - Defensive bounds on NDJSON payloads (8 MiB), trace generation counts/steps, session IDs,
//!   and JSON event validation before hitting `spockd`.

use std::{
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
};

use rmcp::{
    ServerHandler, ServiceExt as _,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{Implementation, ServerCapabilities, ServerConfig},
    schemars, tool, tool_handler, tool_router,
    transport::stdio,
};
use serde::Deserialize;
use serde_json::json;
use spock_cli::daemon::{
    client::Client,
    default_socket_path,
    protocol::{
        CheckParams, CheckResult, ProveParams, ProveResult, SessionChooseParams,
        SessionChooseResult, SessionFinishParams, SessionFinishResult, SessionOpenParams,
        SessionOpenResult, SessionPushParams, SessionPushResult, SessionStepsParams,
        SessionStepsResult, SessionSummary, StatusInfo, TraceCheckParams, TraceCheckResult,
        TraceGenParams, TraceGenResult, ViolationSummary, WatchParams, WatchResult,
    },
};

const MAX_INLINE_NDJSON_BYTES: usize = 8 * 1024 * 1024;
const MAX_MCP_GEN_COUNT: usize = 200;
const MAX_MCP_GEN_STEPS: usize = 500;
const MAX_MCP_STEP_LIMIT: usize = 256;

#[derive(clap::Args)]
pub struct McpArgs {
    /// Override the `spockd` Unix domain socket path.
    #[arg(long, value_name = "PATH")]
    socket: Option<PathBuf>,

    /// Restrict file access to paths inside DIR [default: current working directory].
    #[arg(long, value_name = "DIR")]
    root: Option<PathBuf>,

    /// Disable workspace root path containment (allow reading any path on disk).
    #[arg(long)]
    allow_any_path: bool,
}

#[derive(Clone)]
struct SpockMcpServer {
    socket: Arc<PathBuf>,
    workspace_root: Option<Arc<PathBuf>>,
    tool_router: ToolRouter<Self>,
}

impl SpockMcpServer {
    fn new(socket: PathBuf, workspace_root: Option<PathBuf>) -> Self {
        Self {
            socket: Arc::new(socket),
            workspace_root: workspace_root.map(Arc::new),
            tool_router: Self::tool_router(),
        }
    }

    fn client(&self) -> Result<Client, String> {
        Client::connect_or_start(Some(&self.socket))
    }

    /// Resolves `raw` relative to the workspace root (if relative) and verifies it stays
    /// contained inside `workspace_root` when containment is enabled.
    fn resolve_path(&self, raw: &str, label: &str) -> Result<PathBuf, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(format!("{label} path must not be empty"));
        }
        let candidate = PathBuf::from(trimmed);
        let joined = if candidate.is_absolute() {
            candidate
        } else if let Some(root) = &self.workspace_root {
            root.join(candidate)
        } else {
            candidate
        };
        let canon = fs::canonicalize(&joined)
            .map_err(|e| format!("{label} `{trimmed}` could not be resolved: {e}"))?;
        if let Some(root) = &self.workspace_root
            && !canon.starts_with(root.as_ref())
        {
            return Err(format!(
                "{label} `{trimmed}` escapes workspace root `{}` (pass `--allow-any-path` or `--root` to allow)",
                root.display()
            ));
        }
        Ok(canon)
    }

    fn resolve_opt_path(&self, raw: Option<&str>, label: &str) -> Result<Option<String>, String> {
        match raw {
            None => Ok(None),
            Some(s) => Ok(Some(self.resolve_path(s, label)?.display().to_string())),
        }
    }

    fn require_session_id(id: &str) -> Result<String, String> {
        let trimmed = id.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err(
                "session_id must be a non-empty identifier returned by `spock_session_open`".into(),
            );
        }
        Ok(trimmed.to_owned())
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct EmptyArgs {}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct WatchToolArgs {
    /// File or directory path of `.spock` specs to watch and pre-warm in `spockd`.
    path: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct LintToolArgs {
    /// Path to a `.spock` file or directory to search recursively. If omitted, discovers
    /// `./spec` inside the workspace root (or `root` if provided).
    spec: Option<String>,
    /// Optional exact model name to lint across selected files.
    model: Option<String>,
    /// Optional substring filter matching `FILE MODEL`.
    filter: Option<String>,
    /// Optional source root directory for `use` imports.
    root: Option<String>,
    /// Optional distinct-state budget for measuring suggested symmetries with vs. without.
    measure: Option<u64>,
    /// Distinct-state budget for state-space lints (`dead-action`, `redundant-guard`,
    /// `dead-arm`). Defaults to 100000 (capped at 1000000).
    #[serde(default)]
    max_distinct: Option<u64>,
    /// If true, skip state-space exploration and report only static IR lints.
    #[serde(default)]
    no_search: bool,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct CheckToolArgs {
    /// Path to the `.spock` specification file.
    spec: String,
    /// Optional model name (required only if the file declares multiple models).
    model: Option<String>,
    /// Optional source root directory for `use` imports.
    root: Option<String>,
    /// Disable COI/POR state reductions and explore exact unreduced state counts.
    #[serde(default)]
    exact: bool,
    /// Optional state exploration budget cap.
    max_states: Option<u64>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct ProveToolArgs {
    /// Path to the `.spock` specification file.
    spec: String,
    /// Optional model name.
    model: Option<String>,
    /// Optional source root directory for `use` imports.
    root: Option<String>,
    /// SMT solver: `"z3"` (default) or `"cvc5"`.
    solver: Option<String>,
    /// Per-obligation timeout in seconds (1..300, default 10).
    timeout_secs: Option<u64>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct FmtToolArgs {
    /// Path to the `.spock` specification file to format.
    spec: String,
    /// Write the formatted output back to disk (default false = dry-run returning formatted text).
    #[serde(default)]
    write: bool,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct TraceCheckToolArgs {
    /// Path to the `.spock` specification file.
    spec: String,
    /// Optional model name.
    model: Option<String>,
    /// Optional source root directory for `use` imports.
    root: Option<String>,
    /// Inline NDJSON trace lines (one JSON object per line). Provide either `ndjson` or `trace_path`.
    ndjson: Option<String>,
    /// Path to a `.ndjson` trace file on disk. Provide either `ndjson` or `trace_path`.
    trace_path: Option<String>,
    /// Require every reachable leaf action to be exercised.
    #[serde(default)]
    require_all_actions: bool,
    /// Require specific action names to be exercised.
    #[serde(default)]
    require_actions: Vec<String>,
    /// Require every `State` field to be observed.
    #[serde(default)]
    require_all_fields: bool,
    /// Require specific `State` field names to be observed.
    #[serde(default)]
    require_fields: Vec<String>,
    /// Fail if pure-stutter steps exceed this limit.
    max_stutters: Option<usize>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct TraceGenToolArgs {
    /// Path to the `.spock` specification file.
    spec: String,
    /// Optional model name.
    model: Option<String>,
    /// Optional source root directory for `use` imports.
    root: Option<String>,
    /// Walk strategy: `"coverage"` (default), `"random"`, or `"bfs"`.
    strategy: Option<String>,
    /// Number of traces to generate (1..200, default 5).
    count: Option<usize>,
    /// Max action steps per trace (1..500, default 25).
    steps: Option<usize>,
    /// Deterministic PRNG seed (default 1).
    seed: Option<u64>,
    /// Include `#field` ghost state in generated NDJSON events (default false).
    #[serde(default)]
    include_ghost: bool,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct SessionOpenToolArgs {
    /// Path to the `.spock` specification file.
    spec: String,
    /// Optional model name.
    model: Option<String>,
    /// Optional source root directory for `use` imports.
    root: Option<String>,
    /// Friendly label for this live session (e.g. `"order-sim-seed-7"`).
    name: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct TestListToolArgs {
    /// Optional `.spock` file or directory to inspect (defaults to workspace `./spec`).
    path: Option<String>,
    /// Optional substring filter matching `name` or `spec::name`.
    filter: Option<String>,
    /// Optional runtime filter (e.g. `rust`, `js`, `bun`, `beam`, `python`, `exec`).
    runtime: Option<String>,
    /// Optional mode filter (`dst` or `drive`).
    mode: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct SessionStepsToolArgs {
    /// Session ID returned by `spock_session_open`.
    session_id: String,
    /// Max enabled steps to return (1..256, default 64).
    limit: Option<usize>,
    /// Include the predicted post-step `next_state` for each enabled action (default false).
    #[serde(default)]
    include_next_state: bool,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct SessionChooseToolArgs {
    /// Session ID returned by `spock_session_open`.
    session_id: String,
    /// Selection strategy: `"coverage"` (default) or `"random"`.
    strategy: Option<String>,
    /// Optional seed mix-in for deterministic choice.
    seed: Option<u64>,
    /// Include the predicted post-step `next_state` (default false).
    #[serde(default)]
    include_next_state: bool,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct SessionPushToolArgs {
    /// Session ID returned by `spock_session_open`.
    session_id: String,
    /// Single JSON trace event object as a string (e.g. `{"action":"reserve","state":{"free":1,"held":1}}`).
    event_json: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct SessionFinishToolArgs {
    /// Session ID returned by `spock_session_open`.
    session_id: String,
    /// Require every reachable leaf action to be exercised during the session.
    #[serde(default)]
    require_all_actions: bool,
    /// Require every `State` field to be observed during the session.
    #[serde(default)]
    require_all_fields: bool,
    /// Fail if pure-stutter observations exceed this limit.
    max_stutters: Option<usize>,
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for SpockMcpServer {
    fn get_info(&self) -> ServerConfig {
        let mut info = ServerConfig::new(ServerCapabilities::builder().enable_tools().build());
        info.server_info = Implementation::new("spock-mcp", env!("CARGO_PKG_VERSION"));
        info.instructions = Some(
            "Spock formal verification & trace-driving MCP server backed by spockd. \
             Use spock_check for bounded model checking, spock_prove for unbounded SMT proofs, \
             spock_lint for static and state-space model linting (symmetry, dead actions, \
             redundant guards, dead arms), \
             spock_trace_check / spock_trace_gen for NDJSON trace verification & generation, \
             and spock_session_{open,steps,choose,push,finish} to interactively drive and verify \
             implementations step-by-step against a warm JIT-compiled .spock model."
                .into(),
        );
        info
    }
}

#[tool_router]
impl SpockMcpServer {
    #[tool(
        name = "spock_daemon_status",
        description = "Inspect the running spockd daemon: warm JIT model cache, pre-warm count, watched directories, active sessions, and recent violations."
    )]
    fn spock_daemon_status(&self, Parameters(_): Parameters<EmptyArgs>) -> Result<String, String> {
        let mut client = self.client()?;
        let info: StatusInfo = client.call("status", &json!({}))?;
        serde_json::to_string_pretty(&info).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_watch",
        description = "Register a `.spock` file or directory with spockd so specs are automatically pre-warmed in JIT cache whenever saved."
    )]
    fn spock_watch(&self, Parameters(args): Parameters<WatchToolArgs>) -> Result<String, String> {
        let path = self.resolve_path(&args.path, "watch")?;
        let mut client = self.client()?;
        let res: WatchResult =
            client.call("watch.add", &WatchParams { path: path.display().to_string() })?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_check",
        description = "Model-check a `.spock` specification via spockd and return distinct state count, depth, verdict, and any counterexample."
    )]
    fn spock_check(&self, Parameters(args): Parameters<CheckToolArgs>) -> Result<String, String> {
        let spec = self.resolve_path(&args.spec, "spec")?.display().to_string();
        let root = self.resolve_opt_path(args.root.as_deref(), "root")?;
        let mut client = self.client()?;
        let res: CheckResult = client.call(
            "check",
            &CheckParams {
                spec,
                model: args.model,
                root,
                exact: args.exact,
                max_states: args.max_states,
                max_memory_bytes: None,
            },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_prove",
        description = "Run an unbounded SMT inductive proof (Z3 or cvc5) on a `.spock` specification via spockd."
    )]
    fn spock_prove(&self, Parameters(args): Parameters<ProveToolArgs>) -> Result<String, String> {
        let spec = self.resolve_path(&args.spec, "spec")?.display().to_string();
        let root = self.resolve_opt_path(args.root.as_deref(), "root")?;
        let mut client = self.client()?;
        let res: ProveResult = client.call(
            "prove",
            &ProveParams {
                spec,
                model: args.model,
                root,
                solver: args.solver,
                timeout_secs: args.timeout_secs.map(|s| s.clamp(1, 300)),
            },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_lint",
        description = "Lint one or more `.spock` models (a file, a directory, or default `./spec`) for symmetry issues, dead actions, redundant guards, and unreachable decision arms, with structured fixes and optional measured reductions."
    )]
    fn spock_lint(&self, Parameters(args): Parameters<LintToolArgs>) -> Result<String, String> {
        let root_path = self.resolve_opt_path(args.root.as_deref(), "root")?.map(PathBuf::from);
        let paths = match args.spec.as_deref() {
            Some(raw) => vec![self.resolve_path(raw, "spec")?],
            None => {
                if let Some(root) = &root_path {
                    vec![root.clone()]
                } else if let Some(ws) = &self.workspace_root {
                    vec![self.resolve_path(&ws.join("spec").display().to_string(), "spec")?]
                } else {
                    Vec::new()
                }
            }
        };
        let selection = crate::suite::select::Selection {
            paths,
            root: root_path.clone(),
            model: args.model,
            filter: args.filter,
        };
        let cases = crate::suite::select::select(&selection, false).map_err(|e| e.to_string())?;
        let options = spock_lint::LintOptions {
            measure: args.measure.map(|n| n.clamp(1, 1_000_000)),
            max_distinct: args.max_distinct.unwrap_or(100_000).clamp(1, 1_000_000),
            no_search: args.no_search,
        };
        let mut reports = Vec::with_capacity(cases.len());
        for case in &cases {
            match &case.subject {
                crate::suite::select::Subject::File(problem) => {
                    return Err(problem.detail.clone());
                }
                crate::suite::select::Subject::Model(model_name) => {
                    let (loaded, unbounded) = match crate::suite::load::load(
                        case,
                        model_name,
                        crate::suite::load::Binding::Concrete,
                        root_path.as_deref(),
                        false,
                    ) {
                        Ok(loaded) => (loaded, false),
                        Err(concrete_err) => match crate::suite::load::load(
                            case,
                            model_name,
                            crate::suite::load::Binding::AllowAbstract,
                            root_path.as_deref(),
                            false,
                        ) {
                            Ok(loaded) => (loaded, true),
                            Err(_) => return Err(concrete_err.detail),
                        },
                    };
                    let is_negative_test = loaded.expect != spock_types::Expect::Ok;
                    let model_opts = spock_lint::LintOptions {
                        measure: if unbounded || is_negative_test { None } else { options.measure },
                        max_distinct: options.max_distinct,
                        no_search: options.no_search || unbounded || is_negative_test,
                    };
                    let mut report =
                        spock_lint::lint(&case.spec, &case.source, &loaded.program, &model_opts);
                    if is_negative_test || unbounded {
                        report.lints.retain(|l| l.code != "symmetry-undeclared");
                    }
                    reports.push(spock_lint::to_json(&report));
                }
            }
        }
        let payload =
            if reports.len() == 1 { reports.pop().unwrap() } else { json!({ "reports": reports }) };
        serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_fmt",
        description = "Format a `.spock` file using Spock's canonical comment-preserving formatter (dry-run by default; pass `write: true` to save in place)."
    )]
    fn spock_fmt(&self, Parameters(args): Parameters<FmtToolArgs>) -> Result<String, String> {
        let path = self.resolve_path(&args.spec, "spec")?;
        let source = fs::read_to_string(&path)
            .map_err(|e| format!("failed to read `{}`: {e}", path.display()))?;
        let formatted = spock_syntax::format(&source).map_err(|d| {
            spock_report::diagnostics(&[d], &path.display().to_string(), &source, false)
        })?;
        let changed = formatted != source;
        if args.write && changed {
            fs::write(&path, &formatted)
                .map_err(|e| format!("failed to write `{}`: {e}", path.display()))?;
        }
        serde_json::to_string_pretty(&json!({
            "spec": path.display().to_string(),
            "changed": changed,
            "written": args.write && changed,
            "formatted": formatted,
        }))
        .map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_trace_check",
        description = "Validate an NDJSON execution trace (inline `ndjson` or `trace_path` file) against a `.spock` model using spockd's warm JIT cache with optional coverage gates."
    )]
    fn spock_trace_check(
        &self,
        Parameters(args): Parameters<TraceCheckToolArgs>,
    ) -> Result<String, String> {
        let spec = self.resolve_path(&args.spec, "spec")?.display().to_string();
        let root = self.resolve_opt_path(args.root.as_deref(), "root")?;
        let (ndjson, trace_path) = match (args.ndjson, args.trace_path) {
            (Some(inline), None) => {
                if inline.len() > MAX_INLINE_NDJSON_BYTES {
                    return Err(format!(
                        "inline `ndjson` exceeds max size ({MAX_INLINE_NDJSON_BYTES} bytes)"
                    ));
                }
                (inline, None)
            }
            (None, Some(path_str)) => {
                let p = self.resolve_path(&path_str, "trace_path")?;
                let meta = fs::metadata(&p)
                    .map_err(|e| format!("cannot stat trace `{}`: {e}", p.display()))?;
                if meta.len() > MAX_INLINE_NDJSON_BYTES as u64 {
                    return Err(format!(
                        "trace file exceeds max size ({MAX_INLINE_NDJSON_BYTES} bytes)"
                    ));
                }
                let text = fs::read_to_string(&p)
                    .map_err(|e| format!("cannot read trace `{}`: {e}", p.display()))?;
                (text, Some(p.display().to_string()))
            }
            (Some(_), Some(_)) => {
                return Err("provide either `ndjson` or `trace_path`, not both".into());
            }
            (None, None) => {
                return Err("provide either `ndjson` or `trace_path`".into());
            }
        };
        let mut client = self.client()?;
        let res: TraceCheckResult = client.call(
            "trace.check",
            &TraceCheckParams {
                spec,
                model: args.model,
                root,
                trace_path,
                ndjson,
                require_all_actions: args.require_all_actions,
                require_actions: args.require_actions,
                require_all_fields: args.require_all_fields,
                require_fields: args.require_fields,
                max_stutters: args.max_stutters,
                max_states: None,
                want_json_report: false,
            },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_trace_gen",
        description = "Generate concrete valid NDJSON execution traces from a `.spock` model using `coverage`, `random`, or `bfs` strategies."
    )]
    fn spock_trace_gen(
        &self,
        Parameters(args): Parameters<TraceGenToolArgs>,
    ) -> Result<String, String> {
        let spec = self.resolve_path(&args.spec, "spec")?.display().to_string();
        let root = self.resolve_opt_path(args.root.as_deref(), "root")?;
        let mut client = self.client()?;
        let res: TraceGenResult = client.call(
            "trace.gen",
            &TraceGenParams {
                spec,
                model: args.model,
                root,
                strategy: args.strategy,
                count: args.count.map(|c| c.clamp(1, MAX_MCP_GEN_COUNT)),
                steps: args.steps.map(|s| s.clamp(1, MAX_MCP_GEN_STEPS)),
                seed: args.seed,
                max_states: None,
                include_ghost: args.include_ghost,
            },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_session_open",
        description = "Open a live incremental trace/drive session in spockd against a `.spock` model."
    )]
    fn spock_session_open(
        &self,
        Parameters(args): Parameters<SessionOpenToolArgs>,
    ) -> Result<String, String> {
        let spec = self.resolve_path(&args.spec, "spec")?.display().to_string();
        let root = self.resolve_opt_path(args.root.as_deref(), "root")?;
        let mut client = self.client()?;
        let res: SessionOpenResult = client.call(
            "session.open",
            &SessionOpenParams { spec, model: args.model, root, name: args.name },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_session_steps",
        description = "Enumerate enabled `(action, args)` transitions from the current state of an open live session (useful for model-driven exploration and test driving)."
    )]
    fn spock_session_steps(
        &self,
        Parameters(args): Parameters<SessionStepsToolArgs>,
    ) -> Result<String, String> {
        let session_id = Self::require_session_id(&args.session_id)?;
        let mut client = self.client()?;
        let res: SessionStepsResult = client.call(
            "session.steps",
            &SessionStepsParams {
                session_id,
                limit: args.limit.map(|l| l.clamp(1, MAX_MCP_STEP_LIMIT)),
                include_next_state: args.include_next_state,
                include_ghost: false,
            },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_session_choose",
        description = "Ask spockd to select the next enabled `(action, args)` step for an open live session using `coverage` (least-visited action first) or `random` strategy."
    )]
    fn spock_session_choose(
        &self,
        Parameters(args): Parameters<SessionChooseToolArgs>,
    ) -> Result<String, String> {
        let session_id = Self::require_session_id(&args.session_id)?;
        let mut client = self.client()?;
        let res: SessionChooseResult = client.call(
            "session.choose",
            &SessionChooseParams {
                session_id,
                strategy: args.strategy,
                seed: args.seed,
                include_next_state: args.include_next_state,
            },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_session_push",
        description = "Push a single observed JSON trace event into an open live session and validate conformance immediately."
    )]
    fn spock_session_push(
        &self,
        Parameters(args): Parameters<SessionPushToolArgs>,
    ) -> Result<String, String> {
        let session_id = Self::require_session_id(&args.session_id)?;
        let trimmed = args.event_json.trim();
        if trimmed.is_empty() || trimmed.len() > 1024 * 1024 {
            return Err("event_json must be a non-empty JSON object under 1 MiB".into());
        }
        let parsed: serde_json::Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("event_json is not valid JSON: {e}"))?;
        if !parsed.is_object() {
            return Err("event_json must be a JSON object".into());
        }
        let mut client = self.client()?;
        let res: SessionPushResult = client.call(
            "session.push",
            &SessionPushParams { session_id, event_json: trimmed.to_owned() },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_session_finish",
        description = "Close a live session in spockd, enforce optional coverage gates, and return its final verdict and coverage summary."
    )]
    fn spock_session_finish(
        &self,
        Parameters(args): Parameters<SessionFinishToolArgs>,
    ) -> Result<String, String> {
        let session_id = Self::require_session_id(&args.session_id)?;
        let mut client = self.client()?;
        let res: SessionFinishResult = client.call(
            "session.finish",
            &SessionFinishParams {
                session_id,
                require_all_actions: args.require_all_actions,
                require_actions: Vec::new(),
                require_all_fields: args.require_all_fields,
                require_fields: Vec::new(),
                max_stutters: args.max_stutters,
            },
        )?;
        serde_json::to_string_pretty(&res).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_session_list",
        description = "List all currently active live trace/drive sessions in spockd."
    )]
    fn spock_session_list(&self, Parameters(_): Parameters<EmptyArgs>) -> Result<String, String> {
        let mut client = self.client()?;
        let list: Vec<SessionSummary> = client.call("session.list", &json!({}))?;
        serde_json::to_string_pretty(&list).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_violations",
        description = "Return the most recent check, proof, and trace violations recorded by spockd."
    )]
    fn spock_violations(&self, Parameters(_): Parameters<EmptyArgs>) -> Result<String, String> {
        let mut client = self.client()?;
        let list: Vec<ViolationSummary> = client.call("violations.list", &json!({}))?;
        serde_json::to_string_pretty(&list).map_err(|e| e.to_string())
    }

    #[tool(
        name = "spock_test_list",
        description = "Discover all `test name { .. }` simulation and model-driven test blocks in `.spock` specs."
    )]
    fn spock_test_list(
        &self,
        Parameters(args): Parameters<TestListToolArgs>,
    ) -> Result<String, String> {
        let paths = match args.path {
            Some(p) => vec![self.resolve_path(&p, "path")?],
            None => match &self.workspace_root {
                Some(root) => {
                    let spec_dir = root.join("spec");
                    if spec_dir.exists() { vec![spec_dir] } else { vec![root.as_ref().clone()] }
                }
                None => Vec::new(),
            },
        };
        let discovered = crate::test_cmd::discover_tests(
            &paths,
            args.filter.as_deref(),
            args.runtime.as_deref(),
            args.mode.as_deref(),
            false,
        )?;
        let listed: Vec<crate::test_cmd::ListedTest> =
            discovered.iter().map(crate::test_cmd::ListedTest::from).collect();
        serde_json::to_string_pretty(&listed).map_err(|e| e.to_string())
    }
}

pub fn run(args: McpArgs) -> ExitCode {
    let socket = args.socket.unwrap_or_else(default_socket_path);
    let workspace_root = if args.allow_any_path {
        None
    } else {
        let base = match args.root {
            Some(dir) => dir,
            None => match std::env::current_dir() {
                Ok(cwd) => cwd,
                Err(err) => {
                    eprintln!("spock mcp: failed to determine current working directory: {err}");
                    return ExitCode::FAILURE;
                }
            },
        };
        match fs::canonicalize(&base) {
            Ok(canon) => Some(canon),
            Err(err) => {
                eprintln!("spock mcp: invalid --root `{}`: {err}", Path::new(&base).display());
                return ExitCode::FAILURE;
            }
        }
    };

    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("spock mcp: failed to start runtime: {err}");
            return ExitCode::FAILURE;
        }
    };

    let res: Result<(), String> = rt.block_on(async move {
        let server = SpockMcpServer::new(socket, workspace_root);
        let running = server.serve(stdio()).await.map_err(|e| format!("MCP serve failed: {e}"))?;
        running.waiting().await.map_err(|e| format!("MCP wait failed: {e}"))?;
        Ok(())
    });

    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("spock mcp: {err}");
            ExitCode::FAILURE
        }
    }
}
