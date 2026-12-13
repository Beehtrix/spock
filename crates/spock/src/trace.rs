//! `spock trace`: check, generate, and interactively drive implementation traces against a
//! `.spock` model (RFD0008), using `spockd` when available for warm JIT caching.
//!
//! Subcommands:
//! - `spock trace check <spec> <trace>` (also accepted without `check` for backwards compatibility)
//! - `spock trace gen <spec>` — generate concrete valid NDJSON traces (`coverage`, `random`, `bfs`)
//! - `spock trace drive <spec> -- <driver-cmd...>` — model-driven closed-loop testing of any
//!   external implementation over line-delimited JSON stdio, with automatic counterexample shrinking.

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{BufRead as _, BufReader, Read as _, Write as _},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, ExitCode, Stdio},
    time::Instant,
};

use serde_json::{Value, json};
use spock_cli::daemon::{
    client::Client,
    default_socket_path,
    protocol::{TraceCheckParams, TraceCheckResult, TraceGenParams, TraceGenResult},
};
use spock_engine::trace::{
    Enablement, GenerateOptions, GenerateStrategy, Options, Outcome, Session,
};
use spock_ir::Program;
use spock_report::{Sources, TraceFile, json as report_json, json::TraceCoverage};

use crate::{SPEC_ERROR, in_color, load_with_root, location};

/// Exit code for a trace that no behavior of the model matches.
const DIVERGES: u8 = 14;
/// Exit code for a trace that conforms to the model but fails a coverage gate.
const COVERAGE: u8 = 16;

#[derive(clap::Args)]
#[command(args_conflicts_with_subcommands = true, subcommand_negates_reqs = true)]
pub struct TraceArgs {
    #[command(subcommand)]
    cmd: Option<TraceCmd>,

    #[command(flatten)]
    check: TraceCheckArgs,
}

#[derive(clap::Subcommand)]
enum TraceCmd {
    /// Validate an execution trace (NDJSON or behavior text) against a `.spock` model.
    Check(TraceCheckArgs),
    /// Generate concrete valid NDJSON traces directly from a `.spock` model.
    Gen(TraceGenArgs),
    /// Drive an implementation process step-by-step from a `.spock` model and check conformance.
    Drive(TraceDriveArgs),
}

#[derive(clap::Args)]
pub struct TraceCheckArgs {
    /// The `.spock` file.
    #[arg(required = true)]
    spec: Option<String>,
    /// The trace: JSON lines, a behavior as `spock check` prints one, or `-` for stdin.
    #[arg(required = true)]
    trace: Option<String>,
    /// The model to check the trace against, which a file with one model needn't name.
    #[arg(long, value_name = "NAME")]
    model: Option<String>,
    /// Resolve every `use` from DIR instead of the entry's inferred source root.
    #[arg(long, value_name = "DIR")]
    root: Option<PathBuf>,
    /// Stop with an error when the run could be in more than N states at one of the trace's
    /// [default: 1000000].
    #[arg(long, value_name = "N", value_parser = clap::value_parser!(u64).range(1..))]
    max_states: Option<u64>,
    /// Fail unless every leaf action reachable from `next` is exercised by the trace.
    #[arg(long)]
    require_all_actions: bool,
    /// Require specific action names (`State::foo` or `foo`, comma-separated or repeatable).
    #[arg(long, value_name = "ACTION", value_delimiter = ',')]
    require_actions: Vec<String>,
    /// Fail unless every `State` field is observed at least once in the trace.
    #[arg(long)]
    require_all_fields: bool,
    /// Require specific `State` field names (comma-separated or repeatable).
    #[arg(long, value_name = "FIELD", value_delimiter = ',')]
    require_fields: Vec<String>,
    /// Fail if pure-stutter observations exceed N.
    #[arg(long, value_name = "N")]
    max_stutters: Option<usize>,
    /// Submit to `spockd` (auto-starting it if not running) for warm JIT reuse.
    #[arg(long)]
    daemon: bool,
    /// Force local execution even if `spockd` is already running.
    #[arg(long, conflicts_with = "daemon")]
    no_daemon: bool,
    /// Override the `spockd` Unix domain socket path.
    #[arg(long, value_name = "PATH")]
    socket: Option<PathBuf>,
    /// Print the report as JSON (RFD0003).
    #[arg(long)]
    json: bool,
}

#[derive(clap::ValueEnum, Clone, Copy)]
enum GenStrategyArg {
    Coverage,
    Random,
    Bfs,
}

impl GenStrategyArg {
    fn as_str(self) -> &'static str {
        match self {
            Self::Coverage => "coverage",
            Self::Random => "random",
            Self::Bfs => "bfs",
        }
    }
    fn to_engine(self) -> GenerateStrategy {
        match self {
            Self::Coverage => GenerateStrategy::Coverage,
            Self::Random => GenerateStrategy::Random,
            Self::Bfs => GenerateStrategy::Bfs,
        }
    }
}

#[derive(clap::Args)]
pub struct TraceGenArgs {
    /// The `.spock` file.
    spec: String,
    /// The model to generate traces from (optional if the file declares one model).
    #[arg(long, value_name = "NAME")]
    model: Option<String>,
    /// Resolve every `use` from DIR instead of the entry's inferred source root.
    #[arg(long, value_name = "DIR")]
    root: Option<PathBuf>,
    /// Trace generation strategy (`coverage`, `random`, or `bfs`).
    #[arg(long, value_enum, default_value_t = GenStrategyArg::Coverage)]
    strategy: GenStrategyArg,
    /// Number of traces to generate.
    #[arg(long, default_value_t = 1, value_parser = clap::value_parser!(u64).range(1..=1000))]
    count: u64,
    /// Maximum action steps per trace.
    #[arg(long, default_value_t = 25, value_parser = clap::value_parser!(u64).range(1..=5000))]
    steps: u64,
    /// Deterministic PRNG seed.
    #[arg(long, default_value_t = 1)]
    seed: u64,
    /// Maximum explored states budget for `bfs`.
    #[arg(long, default_value_t = 100_000)]
    max_states: usize,
    /// Include `#field` ghost state fields in generated trace events.
    #[arg(long)]
    include_ghost: bool,
    /// Write generated traces to a file (when `--count 1`) or directory (`trace-001.ndjson`, ...).
    #[arg(long, value_name = "PATH")]
    out: Option<PathBuf>,
    /// Submit to `spockd` (auto-starting if needed).
    #[arg(long)]
    daemon: bool,
    /// Force local execution even if `spockd` is running.
    #[arg(long, conflicts_with = "daemon")]
    no_daemon: bool,
    /// Override the `spockd` Unix domain socket path.
    #[arg(long, value_name = "PATH")]
    socket: Option<PathBuf>,
    /// Emit structured JSON summary including generated traces.
    #[arg(long)]
    json: bool,
}

#[derive(clap::ValueEnum, Clone, Copy)]
enum DriveStrategyArg {
    Coverage,
    Random,
}

#[derive(clap::Args)]
pub struct TraceDriveArgs {
    /// The `.spock` file.
    spec: String,
    /// The model to drive against (optional if the file declares one model).
    #[arg(long, value_name = "NAME")]
    model: Option<String>,
    /// Resolve every `use` from DIR instead of the entry's inferred source root.
    #[arg(long, value_name = "DIR")]
    root: Option<PathBuf>,
    /// Number of independent reset-and-drive runs.
    #[arg(long, default_value_t = 10, value_parser = clap::value_parser!(u64).range(1..=100_000))]
    runs: u64,
    /// Maximum steps per run.
    #[arg(long, default_value_t = 30, value_parser = clap::value_parser!(u64).range(1..=10_000))]
    steps: u64,
    /// Starting deterministic PRNG seed (run `i` uses `seed + i`).
    #[arg(long, default_value_t = 1)]
    seed: u64,
    /// Action selection strategy (`coverage` or `random`).
    #[arg(long, value_enum, default_value_t = DriveStrategyArg::Coverage)]
    strategy: DriveStrategyArg,
    /// Roughly every N steps, probe a strictly-disabled (`Enablement::None`) input and verify
    /// the driver refuses it without mutating state (F0022). 0 disables probing.
    #[arg(long, value_name = "N")]
    disabled_every: Option<u64>,
    /// Skip shrinking a failing action sequence to a minimal reproducer.
    #[arg(long)]
    no_shrink: bool,
    /// Fail unless every reachable leaf action is exercised across the drive sweep.
    #[arg(long)]
    require_all_actions: bool,
    /// Require specific action names across the drive sweep.
    #[arg(long, value_name = "ACTION", value_delimiter = ',')]
    require_actions: Vec<String>,
    /// Fail unless every `State` field is observed across the drive sweep.
    #[arg(long)]
    require_all_fields: bool,
    /// Require specific `State` field names across the drive sweep.
    #[arg(long, value_name = "FIELD", value_delimiter = ',')]
    require_fields: Vec<String>,
    /// Save the failing trace (or final run's trace if all pass) as NDJSON to PATH.
    #[arg(long, value_name = "PATH")]
    save_trace: Option<PathBuf>,
    /// Emit structured JSON output.
    #[arg(long)]
    json: bool,
    /// Driver command and arguments (after `--`), speaking line-delimited JSON over stdio.
    #[arg(last = true, required = true)]
    driver: Vec<String>,
}

pub fn run(args: TraceArgs) -> ExitCode {
    match args.cmd {
        Some(TraceCmd::Check(check_args)) => run_check(check_args),
        Some(TraceCmd::Gen(gen_args)) => run_gen(gen_args),
        Some(TraceCmd::Drive(drive_args)) => run_drive(drive_args),
        None => run_check(args.check),
    }
}

// ---------------------------------------------------------------------------
// spock trace check
// ---------------------------------------------------------------------------

fn run_check(args: TraceCheckArgs) -> ExitCode {
    let spec_owned = args.spec.clone().expect("clap enforces required spec");
    let trace_owned = args.trace.clone().expect("clap enforces required trace");
    let spec = spec_owned.as_str();
    let model = args.model.as_deref();
    let from_stdin = trace_owned == "-";
    let path = if from_stdin { "<stdin>" } else { trace_owned.as_str() };
    let color = !args.json && in_color(&std::io::stderr());
    let cannot = |message: &str, location: Option<report_json::Location>, text: &str| {
        if args.json {
            println!("{}", report_json::trace_error(spec, model, path, message, location));
            eprintln!("{}", crate::json_stderr_diagnostic(spec, model, message, text));
        } else {
            eprint!("{text}");
        }
        ExitCode::from(SPEC_ERROR)
    };

    let text = if from_stdin {
        let mut buf = String::new();
        match std::io::stdin().read_to_string(&mut buf) {
            Ok(_) => buf,
            Err(err) => return cannot(&err.to_string(), None, &format!("{path}: {err}\n")),
        }
    } else {
        match fs::read_to_string(path) {
            Ok(text) => text,
            Err(err) => return cannot(&err.to_string(), None, &format!("{path}: {err}\n")),
        }
    };

    // Use `spockd` automatically if already running (or auto-start if `--daemon`), unless `--no-daemon`.
    if !args.no_daemon {
        let socket = args.socket.clone().unwrap_or_else(default_socket_path);
        let client_opt = if args.daemon {
            match Client::connect_or_start(Some(&socket)) {
                Ok(c) => Some(c),
                Err(err) => return cannot(&err, None, &format!("spockd: {err}\n")),
            }
        } else {
            Client::connect(Some(&socket)).ok()
        };
        if let Some(mut client) = client_opt {
            let params = TraceCheckParams {
                spec: absolutize_path(spec),
                model: args.model.clone(),
                root: args.root.as_ref().map(|r| absolutize_path(&r.display().to_string())),
                trace_path: Some(path.to_owned()),
                ndjson: text.clone(),
                require_all_actions: args.require_all_actions,
                require_actions: args.require_actions.clone(),
                require_all_fields: args.require_all_fields,
                require_fields: args.require_fields.clone(),
                max_stutters: args.max_stutters,
                max_states: args.max_states.map(|n| n as usize),
                want_json_report: args.json,
            };
            match client.call::<_, TraceCheckResult>("trace.check", &params) {
                Ok(res) => {
                    if args.json {
                        if let Some(j) = res.json_report {
                            println!("{j}");
                        } else {
                            println!("{}", serde_json::to_string(&res).expect("trace JSON"));
                        }
                    } else {
                        if let Some(rep) = res.report {
                            print!("{rep}");
                        }
                        if !res.coverage_errors.is_empty() {
                            println!("error: trace coverage failed:");
                            for err in &res.coverage_errors {
                                println!("  {err}");
                            }
                        }
                    }
                    return ExitCode::from(res.exit_code);
                }
                Err(err) if args.daemon => {
                    return cannot(&err, None, &format!("spockd: {err}\n"));
                }
                Err(_) => {
                    // Fall back cleanly to local checking if opportunistic daemon call failed.
                }
            }
        }
    }

    let (source, program) = match load_with_root(spec, model, args.root.as_deref(), color) {
        Ok(loaded) => loaded,
        Err(not) => return cannot(&not.message, not.location, &not.text),
    };
    let trace = match spock_types::trace(&program, path, &text) {
        Ok(trace) => trace,
        Err(diagnostics) => {
            let out = spock_report::diagnostics(&diagnostics, path, &text, color);
            let first = &diagnostics[0];
            return cannot(&first.message, Some(location(path, &text, first.span)), &out);
        }
    };
    let defaults = Options::default();
    let options =
        Options { max_states: args.max_states.map_or(defaults.max_states, |n| n as usize) };
    let report = spock_engine::validate(&program, &trace, &options);
    let coverage = match &report.outcome {
        Outcome::Matches { behavior } => Some(TraceCoverage::of(&program, &trace, behavior)),
        _ => None,
    };
    let coverage_errors =
        coverage.as_ref().map_or_else(Vec::new, |cov| check_coverage_gates(cov, &args));
    let color = in_color(&std::io::stdout());
    let sources =
        Sources { spec, source: &source, program: &program, files: &spock_report::Disk, color };
    let file = TraceFile { path, text: &text, trace: &trace };
    if args.json {
        let location = match &report.outcome {
            Outcome::Error { span: Some(span), .. } => crate::span_location(&sources, *span),
            Outcome::Error { span: None, at: Some(at), .. } => {
                Some(location(path, &text, file.line_span(*at)))
            }
            _ => None,
        };
        let lines: Vec<u32> = trace.events.iter().map(|e| e.line).collect();
        println!(
            "{}",
            report_json::trace_report(
                spec,
                path,
                &program,
                &lines,
                &report,
                location,
                coverage.as_ref(),
                &coverage_errors,
            )
        );
    } else {
        print!("{}", spock_report::trace(&sources, &file, &report));
        if !coverage_errors.is_empty() {
            println!("error: trace coverage failed:");
            for err in &coverage_errors {
                println!("  {err}");
            }
        }
    }
    ExitCode::from(match report.outcome {
        Outcome::Matches { .. } if !coverage_errors.is_empty() => COVERAGE,
        Outcome::Matches { .. } => 0,
        Outcome::InvariantViolated { .. } => 12,
        Outcome::PropertyViolated { .. } => 13,
        Outcome::Diverges { .. } => DIVERGES,
        Outcome::Error { .. } => SPEC_ERROR,
    })
}

// ---------------------------------------------------------------------------
// spock trace gen
// ---------------------------------------------------------------------------

fn run_gen(args: TraceGenArgs) -> ExitCode {
    let color = !args.json && in_color(&std::io::stderr());

    // Try `spockd` if running or `--daemon`.
    let daemon_res: Option<TraceGenResult> = if !args.no_daemon {
        let socket = args.socket.clone().unwrap_or_else(default_socket_path);
        let client_opt = if args.daemon {
            match Client::connect_or_start(Some(&socket)) {
                Ok(c) => Some(c),
                Err(err) => {
                    eprintln!("spock trace gen: {err}");
                    return ExitCode::from(SPEC_ERROR);
                }
            }
        } else {
            Client::connect(Some(&socket)).ok()
        };
        if let Some(mut client) = client_opt {
            let params = TraceGenParams {
                spec: absolutize_path(&args.spec),
                model: args.model.clone(),
                root: args.root.as_ref().map(|r| absolutize_path(&r.display().to_string())),
                strategy: Some(args.strategy.as_str().to_owned()),
                count: Some(args.count as usize),
                steps: Some(args.steps as usize),
                seed: Some(args.seed),
                max_states: Some(args.max_states),
                include_ghost: args.include_ghost,
            };
            match client.call::<_, TraceGenResult>("trace.gen", &params) {
                Ok(res) => Some(res),
                Err(err) if args.daemon => {
                    eprintln!("spock trace gen: {err}");
                    return ExitCode::from(SPEC_ERROR);
                }
                Err(_) => None,
            }
        } else {
            None
        }
    } else {
        None
    };

    let result = match daemon_res {
        Some(res) => res,
        None => {
            let started = Instant::now();
            let (_source, program) = match load_with_root(
                &args.spec,
                args.model.as_deref(),
                args.root.as_deref(),
                color,
            ) {
                Ok(loaded) => loaded,
                Err(not) => {
                    eprint!("{}", not.text);
                    return ExitCode::from(SPEC_ERROR);
                }
            };
            let mut session = match Session::open(&program, &Options::default()) {
                Ok(s) => s,
                Err(err) => {
                    eprintln!("spock trace gen: {err:?}");
                    return ExitCode::from(SPEC_ERROR);
                }
            };
            let opts = GenerateOptions {
                strategy: args.strategy.to_engine(),
                count: args.count as usize,
                steps: args.steps as usize,
                seed: args.seed,
                max_states: args.max_states,
            };
            let generated = match session.generate_traces(&opts) {
                Ok(g) => g,
                Err(err) => {
                    eprintln!("spock trace gen: {err:?}");
                    return ExitCode::from(SPEC_ERROR);
                }
            };
            let mut traces = Vec::with_capacity(generated.traces.len());
            for t in &generated.traces {
                let events: Vec<Value> = t
                    .states
                    .iter()
                    .map(|st| report_json::trace_event_json(&program, st, args.include_ghost))
                    .collect();
                let ndjson = events
                    .iter()
                    .map(|ev| serde_json::to_string(ev).expect("event JSON"))
                    .collect::<Vec<_>>()
                    .join("\n");
                traces.push(spock_cli::daemon::protocol::GeneratedTraceJson { events, ndjson });
            }
            TraceGenResult {
                spec: args.spec.clone(),
                model: program.model.name.clone(),
                strategy: args.strategy.as_str().to_owned(),
                seed: args.seed,
                cache_hit: false,
                elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                covered_actions: generated.covered_actions,
                total_leaf_actions: generated.total_leaf_actions,
                distinct_states: generated.distinct_states,
                traces,
            }
        }
    };

    if let Some(out) = &args.out {
        if result.traces.len() == 1 && !out.is_dir() {
            if let Some(parent) = out.parent()
                && !parent.as_os_str().is_empty()
            {
                let _ = fs::create_dir_all(parent);
            }
            let content = format!("{}\n", result.traces[0].ndjson);
            if let Err(err) = fs::write(out, content) {
                eprintln!("spock trace gen: failed to write {}: {err}", out.display());
                return ExitCode::from(SPEC_ERROR);
            }
        } else {
            if let Err(err) = fs::create_dir_all(out) {
                eprintln!("spock trace gen: failed to create {}: {err}", out.display());
                return ExitCode::from(SPEC_ERROR);
            }
            for (i, t) in result.traces.iter().enumerate() {
                let file = out.join(format!("trace-{:03}.ndjson", i + 1));
                if let Err(err) = fs::write(&file, format!("{}\n", t.ndjson)) {
                    eprintln!("spock trace gen: failed to write {}: {err}", file.display());
                    return ExitCode::from(SPEC_ERROR);
                }
            }
        }
    }

    if args.json {
        println!("{}", serde_json::to_string_pretty(&result).expect("gen JSON"));
    } else if args.out.is_none() && result.traces.len() == 1 {
        // Pipe-friendly raw NDJSON directly to stdout:
        // `spock trace gen spec.spock | spock trace check spec.spock -`
        println!("{}", result.traces[0].ndjson);
    } else {
        println!(
            "generated {} trace(s) for {} [{}] (strategy={}, seed={}, actions={}/{}, states={}, {:.1}ms)",
            result.traces.len(),
            result.spec,
            result.model,
            result.strategy,
            result.seed,
            result.covered_actions.len(),
            result.total_leaf_actions,
            result.distinct_states,
            result.elapsed_ms,
        );
        if let Some(out) = &args.out {
            println!("  wrote to {}", out.display());
        } else {
            for (i, t) in result.traces.iter().enumerate() {
                println!("--- trace {} ({} events) ---", i + 1, t.events.len());
                println!("{}", t.ndjson);
            }
        }
    }
    ExitCode::SUCCESS
}

// ---------------------------------------------------------------------------
// spock trace drive
// ---------------------------------------------------------------------------

struct DriverProc {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl DriverProc {
    fn spawn(argv: &[String]) -> Result<Self, String> {
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
        let mut child =
            cmd.spawn().map_err(|e| format!("failed to spawn driver `{}`: {e}", argv[0]))?;
        let stdin = child.stdin.take().ok_or("driver stdin unavailable")?;
        let stdout = BufReader::new(child.stdout.take().ok_or("driver stdout unavailable")?);
        Ok(Self { child, stdin, stdout })
    }

    fn exchange(&mut self, msg: &Value) -> Result<Value, String> {
        let line = serde_json::to_string(msg).map_err(|e| format!("serialize driver msg: {e}"))?;
        writeln!(self.stdin, "{line}").map_err(|e| format!("write to driver: {e}"))?;
        self.stdin.flush().map_err(|e| format!("flush driver stdin: {e}"))?;
        let mut resp = String::new();
        let n = self.stdout.read_line(&mut resp).map_err(|e| format!("read from driver: {e}"))?;
        if n == 0 {
            return Err("driver exited before responding".into());
        }
        serde_json::from_str(resp.trim())
            .map_err(|e| format!("driver returned invalid JSON `{}`: {e}", resp.trim()))
    }

    fn quit(mut self) {
        let _ = writeln!(self.stdin, "{{\"op\":\"quit\"}}");
        let _ = self.stdin.flush();
        drop(self.stdin);
        let _ = self.child.wait();
    }
}

#[derive(Clone)]
struct DrivenStep {
    action: String,
    args: Vec<Value>,
}

struct RunFailure {
    run: usize,
    seed: u64,
    exit_code: u8,
    outcome: String,
    report: String,
    steps: Vec<DrivenStep>,
    ndjson: String,
}

fn run_drive(args: TraceDriveArgs) -> ExitCode {
    let started = Instant::now();
    let color = !args.json && in_color(&std::io::stderr());
    let (source, program) =
        match load_with_root(&args.spec, args.model.as_deref(), args.root.as_deref(), color) {
            Ok(loaded) => loaded,
            Err(not) => {
                eprint!("{}", not.text);
                return ExitCode::from(SPEC_ERROR);
            }
        };
    let mut session = match Session::open(&program, &Options::default()) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("spock trace drive: {err:?}");
            return ExitCode::from(SPEC_ERROR);
        }
    };
    let mut driver = match DriverProc::spawn(&args.driver) {
        Ok(d) => d,
        Err(err) => {
            eprintln!("spock trace drive: {err}");
            return ExitCode::from(SPEC_ERROR);
        }
    };

    let mut action_hits: HashMap<String, usize> = HashMap::new();
    let mut state_action_hits: HashMap<(u64, String), usize> = HashMap::new();
    let mut all_actions_seen: BTreeSet<String> = BTreeSet::new();
    let mut all_fields_seen: BTreeSet<String> = BTreeSet::new();
    let mut last_cov_template: Option<TraceCoverage> = None;
    let mut total_steps: usize = 0;
    let mut last_ndjson = String::new();
    let mut failure: Option<RunFailure> = None;
    let disabled_every = args.disabled_every.filter(|&n| n > 0);
    let input_catalog = if disabled_every.is_some() {
        session.input_catalog(512).unwrap_or_default()
    } else {
        Vec::new()
    };

    for run_idx in 0..(args.runs as usize) {
        let run_seed = args.seed.wrapping_add(run_idx as u64);
        let mut rng = run_seed ^ 0x9e37_79b9_7f4a_7c15;
        session.reset();
        let mut ndjson_lines: Vec<String> = Vec::new();
        let mut taken_steps: Vec<DrivenStep> = Vec::new();
        let mut unsupported: BTreeSet<(String, String)> = BTreeSet::new();

        // 1. Reset driver and validate initial state.
        let init_resp =
            match driver.exchange(&json!({ "op": "reset", "run": run_idx, "seed": run_seed })) {
                Ok(v) => v,
                Err(err) => {
                    driver.quit();
                    eprintln!("spock trace drive (run {run_idx}): {err}");
                    return ExitCode::from(SPEC_ERROR);
                }
            };
        if let Some(err_msg) = init_resp.get("error").and_then(Value::as_str) {
            failure = Some(RunFailure {
                run: run_idx,
                seed: run_seed,
                exit_code: SPEC_ERROR,
                outcome: "driver_error".into(),
                report: format!("driver returned error on reset: {err_msg}"),
                steps: Vec::new(),
                ndjson: String::new(),
            });
            break;
        }
        let mut cur_state_hash = state_json_hash(&init_resp);
        let init_line = build_event_line(&program, None, None, &init_resp);
        if let Err(fail) = push_and_check(
            &program,
            &source,
            &args.spec,
            &mut session,
            &mut ndjson_lines,
            &init_line,
            run_idx,
            run_seed,
            &taken_steps,
        ) {
            failure = Some(fail);
            break;
        }

        // 2. Closed-loop step driving.
        for _step_idx in 0..(args.steps as usize) {
            let all_enabled = match session.enabled_steps_classified(256) {
                Ok(e) => e,
                Err(err) => {
                    failure = Some(RunFailure {
                        run: run_idx,
                        seed: run_seed,
                        exit_code: SPEC_ERROR,
                        outcome: "engine_error".into(),
                        report: format!("{err:?}"),
                        steps: taken_steps.clone(),
                        ndjson: ndjson_lines.join("\n"),
                    });
                    break;
                }
            };

            // F0022 refusal probe: roughly every `disabled_every` steps, send a strictly-disabled
            // (`Enablement::None`) input and assert the driver refuses it without mutating state.
            if let Some(every) = disabled_every
                && splitmix_index(&mut rng, every as usize) == 0
                && !input_catalog.is_empty()
            {
                let enabled_keys: BTreeSet<(String, String)> = all_enabled
                    .iter()
                    .map(|c| {
                        let wire: Vec<Value> =
                            c.args.iter().map(|v| report_json::value_json(&program, v)).collect();
                        (c.action_name.clone(), serde_json::to_string(&wire).unwrap_or_default())
                    })
                    .collect();
                let disabled_cands: Vec<(&str, Vec<Value>, String)> = input_catalog
                    .iter()
                    .filter_map(|inp| {
                        let wire: Vec<Value> =
                            inp.args.iter().map(|v| report_json::value_json(&program, v)).collect();
                        let key_args = serde_json::to_string(&wire).unwrap_or_default();
                        let key = (inp.action_name.clone(), key_args.clone());
                        if !enabled_keys.contains(&key) && !unsupported.contains(&key) {
                            Some((inp.action_name.as_str(), wire, key_args))
                        } else {
                            None
                        }
                    })
                    .collect();
                if !disabled_cands.is_empty() {
                    let (probe_action, probe_args, probe_key_args) =
                        &disabled_cands[splitmix_index(&mut rng, disabled_cands.len())];
                    let probe_resp = match driver.exchange(&json!({
                        "op": "step",
                        "action": probe_action,
                        "args": probe_args,
                    })) {
                        Ok(v) => v,
                        Err(err) => {
                            driver.quit();
                            eprintln!("spock trace drive (run {run_idx}): {err}");
                            return ExitCode::from(SPEC_ERROR);
                        }
                    };
                    let outcome = step_outcome(&probe_resp);
                    if outcome == "unsupported" {
                        unsupported.insert(((*probe_action).to_owned(), probe_key_args.clone()));
                        continue;
                    }
                    if outcome == "refused" || probe_resp.get("error").is_some() {
                        // Refusal accepted: if driver returned state, verify refusal changed nothing!
                        if let Some(st) = probe_resp.get("state") {
                            let mark = session.mark();
                            let stutter_line = json!({ "state": st }).to_string();
                            let mut probe_lines = ndjson_lines.clone();
                            if let Err(mut fail) = push_and_check(
                                &program,
                                &source,
                                &args.spec,
                                &mut session,
                                &mut probe_lines,
                                &stutter_line,
                                run_idx,
                                run_seed,
                                &taken_steps,
                            ) {
                                session.rewind(mark);
                                fail.outcome = "refusal_mutated".into();
                                failure = Some(fail);
                                break;
                            }
                            session.rewind(mark);
                        }
                        continue;
                    }
                    // Driver claimed `"took"` on a strictly-disabled action! Push to fail with diverges.
                    taken_steps.push(DrivenStep {
                        action: (*probe_action).to_owned(),
                        args: probe_args.clone(),
                    });
                    let ev_line = build_event_line(
                        &program,
                        Some(probe_action),
                        Some(probe_args),
                        &probe_resp,
                    );
                    if let Err(fail) = push_and_check(
                        &program,
                        &source,
                        &args.spec,
                        &mut session,
                        &mut ndjson_lines,
                        &ev_line,
                        run_idx,
                        run_seed,
                        &taken_steps,
                    ) {
                        failure = Some(fail);
                        break;
                    }
                    continue;
                }
            }

            let enabled: Vec<_> = all_enabled
                .into_iter()
                .filter(|c| {
                    let wire: Vec<Value> =
                        c.args.iter().map(|v| report_json::value_json(&program, v)).collect();
                    let key =
                        (c.action_name.clone(), serde_json::to_string(&wire).unwrap_or_default());
                    !unsupported.contains(&key)
                })
                .collect();
            if enabled.is_empty() {
                break;
            }
            let chosen_idx = match args.strategy {
                DriveStrategyArg::Random => splitmix_index(&mut rng, enabled.len()),
                DriveStrategyArg::Coverage => {
                    // 20% epsilon-random exploration so seeds diverge into deeper states,
                    // while prioritizing unseen actions first, then least-tried (state, action).
                    if splitmix_index(&mut rng, 5) == 0 {
                        splitmix_index(&mut rng, enabled.len())
                    } else {
                        let unseen: Vec<usize> = enabled
                            .iter()
                            .enumerate()
                            .filter(|(_, st)| {
                                action_hits.get(&st.action_name).copied().unwrap_or(0) == 0
                            })
                            .map(|(i, _)| i)
                            .collect();
                        if !unseen.is_empty() {
                            unseen[splitmix_index(&mut rng, unseen.len())]
                        } else {
                            let mut best = (usize::MAX, usize::MAX);
                            let mut bests = Vec::new();
                            for (i, st) in enabled.iter().enumerate() {
                                let sa_hits = state_action_hits
                                    .get(&(cur_state_hash, st.action_name.clone()))
                                    .copied()
                                    .unwrap_or(0);
                                let g_hits = action_hits.get(&st.action_name).copied().unwrap_or(0);
                                let score = (sa_hits, g_hits);
                                if score < best {
                                    best = score;
                                    bests.clear();
                                    bests.push(i);
                                } else if score == best {
                                    bests.push(i);
                                }
                            }
                            bests[splitmix_index(&mut rng, bests.len())]
                        }
                    }
                }
            };
            let chosen = &enabled[chosen_idx];
            *state_action_hits.entry((cur_state_hash, chosen.action_name.clone())).or_insert(0) +=
                1;
            let wire_args: Vec<Value> =
                chosen.args.iter().map(|v| report_json::value_json(&program, v)).collect();
            let wire_args_key = serde_json::to_string(&wire_args).unwrap_or_default();
            let step_resp = match driver.exchange(&json!({
                "op": "step",
                "action": chosen.action_name,
                "args": wire_args,
            })) {
                Ok(v) => v,
                Err(err) => {
                    driver.quit();
                    eprintln!("spock trace drive (run {run_idx}): {err}");
                    return ExitCode::from(SPEC_ERROR);
                }
            };
            if step_resp.get("skip").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let outcome = step_outcome(&step_resp);
            if outcome == "unsupported" {
                unsupported.insert((chosen.action_name.clone(), wire_args_key));
                continue;
            }
            if outcome == "refused" {
                if !session.has_hidden() && chosen.enablement == Enablement::All {
                    failure = Some(RunFailure {
                        run: run_idx,
                        seed: run_seed,
                        exit_code: DIVERGES,
                        outcome: "refused_enabled".into(),
                        report: format!(
                            "driver refused `{}`({}) which is enabled in every candidate model state\n",
                            chosen.action_name, wire_args_key
                        ),
                        steps: taken_steps.clone(),
                        ndjson: ndjson_lines.join("\n"),
                    });
                    break;
                }
                if let Some(st) = step_resp.get("state") {
                    let mark = session.mark();
                    let stutter_line = json!({ "state": st }).to_string();
                    let mut probe_lines = ndjson_lines.clone();
                    if let Err(mut fail) = push_and_check(
                        &program,
                        &source,
                        &args.spec,
                        &mut session,
                        &mut probe_lines,
                        &stutter_line,
                        run_idx,
                        run_seed,
                        &taken_steps,
                    ) {
                        session.rewind(mark);
                        fail.outcome = "refusal_mutated".into();
                        failure = Some(fail);
                        break;
                    }
                    session.rewind(mark);
                }
                continue;
            }
            cur_state_hash = state_json_hash(&step_resp);
            if let Some(err_msg) = step_resp.get("error").and_then(Value::as_str) {
                failure = Some(RunFailure {
                    run: run_idx,
                    seed: run_seed,
                    exit_code: DIVERGES,
                    outcome: "driver_error".into(),
                    report: format!(
                        "driver reported error on {}({}): {err_msg}",
                        chosen.action_name, wire_args_key
                    ),
                    steps: taken_steps.clone(),
                    ndjson: ndjson_lines.join("\n"),
                });
                break;
            }

            // F0022 mid-call `saw` check: verify intermediate states + final state chain via mark/rewind.
            if let Some(saw_states) = step_resp.get("saw").and_then(Value::as_array)
                && !saw_states.is_empty()
            {
                let mark = session.mark();
                let mut saw_lines = ndjson_lines.clone();
                let mut saw_err = None;
                for mid in saw_states {
                    let mid_line = json!({ "state": mid }).to_string();
                    if let Err(fail) = push_and_check(
                        &program,
                        &source,
                        &args.spec,
                        &mut session,
                        &mut saw_lines,
                        &mid_line,
                        run_idx,
                        run_seed,
                        &taken_steps,
                    ) {
                        saw_err = Some(fail);
                        break;
                    }
                }
                if saw_err.is_none()
                    && let Some(post_state) = step_resp.get("state")
                {
                    let post_line = json!({ "state": post_state }).to_string();
                    if let Err(fail) = push_and_check(
                        &program,
                        &source,
                        &args.spec,
                        &mut session,
                        &mut saw_lines,
                        &post_line,
                        run_idx,
                        run_seed,
                        &taken_steps,
                    ) {
                        saw_err = Some(fail);
                    }
                }
                session.rewind(mark);
                if let Some(fail) = saw_err {
                    failure = Some(fail);
                    break;
                }
            }

            let step_action = step_resp
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or(&chosen.action_name)
                .to_owned();
            let step_args = step_resp
                .get("args")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_else(|| wire_args.clone());
            taken_steps.push(DrivenStep { action: step_action.clone(), args: step_args.clone() });
            *action_hits.entry(step_action.clone()).or_insert(0) += 1;
            total_steps += 1;

            let ev_line =
                build_event_line(&program, Some(&step_action), Some(&step_args), &step_resp);
            if let Err(fail) = push_and_check(
                &program,
                &source,
                &args.spec,
                &mut session,
                &mut ndjson_lines,
                &ev_line,
                run_idx,
                run_seed,
                &taken_steps,
            ) {
                failure = Some(fail);
                break;
            }
        }

        if let Some(ref fail) = failure {
            // Record prefix coverage observed before failing.
            let lines: Vec<&str> = fail.ndjson.lines().filter(|l| !l.trim().is_empty()).collect();
            if lines.len() > 1 {
                let prefix = lines[..lines.len() - 1].join("\n");
                if let Ok(trace) = spock_types::trace(&program, "<prefix>", &prefix) {
                    let rep = session.validate(&trace);
                    if let Outcome::Matches { behavior } = &rep.outcome {
                        let cov = TraceCoverage::of(&program, &trace, behavior);
                        all_actions_seen.extend(cov.actions.iter().cloned());
                        all_fields_seen.extend(cov.observed_fields.iter().cloned());
                        last_cov_template = Some(cov);
                    }
                }
            }
            break;
        }

        last_ndjson = ndjson_lines.join("\n");
        if let Ok(trace) = spock_types::trace(&program, "<drive>", &last_ndjson)
            && let Ok(behavior) = session.behavior()
        {
            let cov = TraceCoverage::of(&program, &trace, &behavior);
            all_actions_seen.extend(cov.actions.iter().cloned());
            all_fields_seen.extend(cov.observed_fields.iter().cloned());
            last_cov_template = Some(cov);
        }
    }

    // 3. Optional shrinking of failing action sequence via prefix + delta-debugging.
    let mut shrunk_from: Option<usize> = None;
    if let Some(ref mut fail) = failure
        && !args.no_shrink
        && fail.steps.len() > 1
    {
        let original_len = fail.steps.len();
        if let Some(smaller) =
            shrink_failure(&program, &source, &args.spec, &mut session, &mut driver, fail)
        {
            shrunk_from = Some(original_len);
            *fail = smaller;
        }
    }

    driver.quit();

    // 4. Optional trace save.
    if let Some(save_path) = &args.save_trace {
        let to_save = failure.as_ref().map_or(&last_ndjson, |f| &f.ndjson);
        if let Some(parent) = save_path.parent()
            && !parent.as_os_str().is_empty()
        {
            let _ = fs::create_dir_all(parent);
        }
        if let Err(err) = fs::write(save_path, format!("{to_save}\n")) {
            eprintln!("spock trace drive: failed to save trace to {}: {err}", save_path.display());
        }
    }

    // 5. Aggregate coverage gates across all runs (only when no step failed).
    let mut coverage_errors = Vec::new();
    let leaf_actions = last_cov_template
        .as_ref()
        .map(|c| c.leaf_actions.clone())
        .unwrap_or_else(|| spock_engine::trace::step_actions(&program));
    let spec_fields = last_cov_template
        .as_ref()
        .map(|c| c.spec_fields.clone())
        .unwrap_or_else(|| report_json::state_field_paths(&program));
    if failure.is_none() {
        let missing_actions: Vec<String> =
            leaf_actions.iter().filter(|a| !all_actions_seen.contains(*a)).cloned().collect();
        let missing_fields: Vec<String> =
            spec_fields.iter().filter(|f| !all_fields_seen.contains(*f)).cloned().collect();
        if args.require_all_actions && !missing_actions.is_empty() {
            coverage_errors
                .push(format!("missing required actions: {}", missing_actions.join(", ")));
        }
        for want in &args.require_actions {
            let hit = all_actions_seen
                .iter()
                .any(|a| a == want || a.rsplit("::").next() == Some(want.as_str()));
            if !hit {
                coverage_errors.push(format!("required action `{want}` was never exercised"));
            }
        }
        if args.require_all_fields && !missing_fields.is_empty() {
            coverage_errors
                .push(format!("missing required State fields: {}", missing_fields.join(", ")));
        }
        for want in &args.require_fields {
            if !all_fields_seen.contains(want) {
                coverage_errors.push(format!("required State field `{want}` was never observed"));
            }
        }
    }

    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let passed = failure.is_none() && coverage_errors.is_empty();

    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "spec": args.spec,
                "model": program.model.name,
                "passed": passed,
                "runs": args.runs,
                "total_steps": total_steps,
                "elapsed_ms": elapsed_ms,
                "covered_actions": all_actions_seen.iter().collect::<Vec<_>>(),
                "total_leaf_actions": leaf_actions.len(),
                "observed_fields": all_fields_seen.iter().collect::<Vec<_>>(),
                "coverage_errors": coverage_errors,
                "failure": failure.as_ref().map(|f| json!({
                    "run": f.run,
                    "seed": f.seed,
                    "outcome": f.outcome,
                    "steps": f.steps.len(),
                    "shrunk_from": shrunk_from,
                    "report": f.report,
                    "ndjson": f.ndjson,
                })),
            }))
            .expect("drive JSON")
        );
    } else if let Some(fail) = &failure {
        let shrink_note = shrunk_from
            .map(|orig| format!(" (shrunk from {orig} → {} steps)", fail.steps.len()))
            .unwrap_or_default();
        println!(
            "FAIL {} [{}] on run {} (seed {}): {}{}",
            args.spec, program.model.name, fail.run, fail.seed, fail.outcome, shrink_note
        );
        print!("{}", fail.report);
        if !fail.report.ends_with('\n') {
            println!();
        }
        if let Some(p) = &args.save_trace {
            println!("  saved failing trace to {}", p.display());
        }
    } else if !coverage_errors.is_empty() {
        println!(
            "FAIL {} [{}]: {} runs ({} steps) conformed, but coverage failed:",
            args.spec, program.model.name, args.runs, total_steps
        );
        for err in &coverage_errors {
            println!("  {err}");
        }
    } else {
        println!(
            "ok {} [{}] — {} run(s), {} step(s), {}/{} actions covered ({:.1}ms)",
            args.spec,
            program.model.name,
            args.runs,
            total_steps,
            all_actions_seen.len(),
            leaf_actions.len(),
            elapsed_ms,
        );
    }

    if let Some(fail) = failure {
        ExitCode::from(fail.exit_code)
    } else if !coverage_errors.is_empty() {
        ExitCode::from(COVERAGE)
    } else {
        ExitCode::SUCCESS
    }
}

fn build_event_line(
    program: &Program,
    action: Option<&str>,
    args: Option<&[Value]>,
    driver_resp: &Value,
) -> String {
    let mut obj = serde_json::Map::new();
    let act_name = match action {
        Some(a) => a.to_owned(),
        None => program
            .actions
            .get(program.model.init.index())
            .map(|a| a.name.clone())
            .unwrap_or_else(|| "init".into()),
    };
    obj.insert("action".into(), Value::String(act_name));
    if let Some(a) = args
        && !a.is_empty()
    {
        obj.insert("args".into(), Value::Array(a.to_vec()));
    }
    if let Some(st) = driver_resp.get("state") {
        obj.insert("state".into(), st.clone());
    }
    serde_json::to_string(&Value::Object(obj)).expect("event JSON")
}

#[allow(clippy::too_many_arguments)]
fn push_and_check(
    program: &Program,
    source: &str,
    spec: &str,
    session: &mut Session,
    ndjson_lines: &mut Vec<String>,
    line: &str,
    run: usize,
    seed: u64,
    taken_steps: &[DrivenStep],
) -> Result<(), RunFailure> {
    let is_first = session.matched() == 0;
    let line_no = (session.matched() + 1) as u32;
    let event = spock_types::trace_json_event(program, "<drive>", line, line_no, is_first)
        .map_err(|diag| RunFailure {
            run,
            seed,
            exit_code: SPEC_ERROR,
            outcome: "invalid_event".into(),
            report: spock_report::diagnostics(&[diag], "<drive>", line, false),
            steps: taken_steps.to_vec(),
            ndjson: [ndjson_lines.as_slice(), &[line.to_owned()]].concat().join("\n"),
        })?;
    match session.push(&event) {
        Ok(_) => {
            ndjson_lines.push(line.to_owned());
            Ok(())
        }
        Err(report) => {
            ndjson_lines.push(line.to_owned());
            let combined = ndjson_lines.join("\n");
            let (outcome, exit_code) = match &report.outcome {
                Outcome::InvariantViolated { name, .. } => {
                    (format!("invariant_violated:{name}"), 12)
                }
                Outcome::PropertyViolated { name, .. } => (format!("property_violated:{name}"), 13),
                Outcome::Diverges { at, .. } => (format!("diverges_at_event_{at}"), DIVERGES),
                Outcome::Error { message, .. } => (format!("error:{message}"), SPEC_ERROR),
                Outcome::Matches { .. } => ("matches".into(), 0),
            };
            let rendered = spock_types::trace(program, "<drive>", &combined)
                .ok()
                .map(|trace| {
                    let sources =
                        Sources { spec, source, program, files: &spock_report::Disk, color: false };
                    let file = TraceFile { path: "<drive>", text: &combined, trace: &trace };
                    spock_report::trace(&sources, &file, &report)
                })
                .unwrap_or_else(|| outcome.clone());
            Err(RunFailure {
                run,
                seed,
                exit_code,
                outcome,
                report: rendered,
                steps: taken_steps.to_vec(),
                ndjson: combined,
            })
        }
    }
}

/// Delta-debugging (`ddmin`) shrinker: replays model-valid candidate subsequences of `fail.steps`
/// against fresh driver resets to find a minimal reproducer of the SAME failure class.
fn shrink_failure(
    program: &Program,
    source: &str,
    spec: &str,
    session: &mut Session,
    driver: &mut DriverProc,
    initial: &RunFailure,
) -> Option<RunFailure> {
    let mut best = initial.steps.clone();
    let mut best_fail: Option<RunFailure> = None;
    let mut chunk_size = (best.len() / 2).max(1);
    let mut attempts = 0usize;
    const MAX_SHRINK_ATTEMPTS: usize = 96;

    while best.len() > 1 && attempts < MAX_SHRINK_ATTEMPTS {
        let mut improved = false;
        let mut start = 0usize;
        while start < best.len() && attempts < MAX_SHRINK_ATTEMPTS {
            let end = (start + chunk_size).min(best.len());
            let mut candidate = Vec::with_capacity(best.len() - (end - start));
            candidate.extend_from_slice(&best[..start]);
            candidate.extend_from_slice(&best[end..]);
            if candidate.is_empty() {
                start += chunk_size;
                continue;
            }
            attempts += 1;
            if let Some(fail) = replay_steps(
                program,
                source,
                spec,
                session,
                driver,
                initial.run,
                initial.seed,
                &initial.outcome,
                &candidate,
            ) && fail.steps.len() < best.len()
            {
                best = fail.steps.clone();
                best_fail = Some(fail);
                improved = true;
                break;
            }
            start += chunk_size;
        }
        if !improved {
            if chunk_size == 1 {
                break;
            }
            chunk_size = (chunk_size / 2).max(1);
        } else {
            chunk_size = (best.len() / 2).max(1);
        }
    }
    best_fail
}

fn absolutize_path(raw: &str) -> String {
    let p = Path::new(raw);
    if p.is_absolute() {
        return raw.to_owned();
    }
    if let Ok(canon) = fs::canonicalize(p) {
        return canon.display().to_string();
    }
    if let Ok(cwd) = std::env::current_dir() {
        return cwd.join(p).display().to_string();
    }
    raw.to_owned()
}

fn step_outcome(resp: &Value) -> &str {
    resp.get("outcome").and_then(Value::as_str).unwrap_or("took")
}

fn outcome_class(outcome: &str) -> &str {
    if outcome.starts_with("diverges") { "diverges" } else { outcome }
}

fn step_is_enabled(program: &Program, session: &mut Session, action: &str, args: &[Value]) -> bool {
    let Ok(enabled) = session.enabled_steps(256) else {
        return false;
    };
    enabled.iter().any(|cand| {
        cand.action_name == action
            && cand.args.len() == args.len()
            && cand
                .args
                .iter()
                .zip(args.iter())
                .all(|(v, expected)| report_json::value_json(program, v) == *expected)
    })
}

fn state_json_hash(resp: &Value) -> u64 {
    let state = resp.get("state").unwrap_or(resp);
    let bytes = serde_json::to_vec(state).unwrap_or_default();
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

#[allow(clippy::too_many_arguments)]
fn replay_steps(
    program: &Program,
    source: &str,
    spec: &str,
    session: &mut Session,
    driver: &mut DriverProc,
    run: usize,
    seed: u64,
    target_outcome: &str,
    steps: &[DrivenStep],
) -> Option<RunFailure> {
    session.reset();
    let mut ndjson_lines = Vec::new();
    let mut taken = Vec::new();
    let init_resp = driver.exchange(&json!({ "op": "reset", "run": run, "seed": seed })).ok()?;
    if init_resp.get("error").is_some() {
        return None;
    }
    let init_line = build_event_line(program, None, None, &init_resp);
    if let Err(fail) = push_and_check(
        program,
        source,
        spec,
        session,
        &mut ndjson_lines,
        &init_line,
        run,
        seed,
        &taken,
    ) {
        return (outcome_class(&fail.outcome) == outcome_class(target_outcome)).then_some(fail);
    }
    for st in steps {
        // Never send a spec-disabled action to the driver during shrinking.
        if !step_is_enabled(program, session, &st.action, &st.args) {
            return None;
        }
        let resp =
            driver.exchange(&json!({ "op": "step", "action": st.action, "args": st.args })).ok()?;
        if resp.get("skip").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(err_msg) = resp.get("error").and_then(Value::as_str) {
            if outcome_class(target_outcome) != "driver_error" {
                return None;
            }
            taken.push(st.clone());
            return Some(RunFailure {
                run,
                seed,
                exit_code: DIVERGES,
                outcome: "driver_error".into(),
                report: format!("driver error on {}: {err_msg}", st.action),
                steps: taken,
                ndjson: ndjson_lines.join("\n"),
            });
        }
        taken.push(st.clone());
        let line = build_event_line(program, Some(&st.action), Some(&st.args), &resp);
        if let Err(fail) = push_and_check(
            program,
            source,
            spec,
            session,
            &mut ndjson_lines,
            &line,
            run,
            seed,
            &taken,
        ) {
            return (outcome_class(&fail.outcome) == outcome_class(target_outcome)).then_some(fail);
        }
    }
    None
}

fn splitmix_index(state: &mut u64, len: usize) -> usize {
    *state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    let val = z ^ (z >> 31);
    if len <= 1 { 0 } else { (val as usize) % len }
}

// ---------------------------------------------------------------------------
// Coverage gates (shared with legacy `spock trace`)
// ---------------------------------------------------------------------------

fn field_is_observed(cov: &TraceCoverage, wanted: &str) -> bool {
    if cov.observed_fields.iter().any(|f| f == wanted) {
        return true;
    }
    let prefix = format!("{wanted}.");
    let matching: Vec<&String> =
        cov.spec_fields.iter().filter(|f| f.starts_with(&prefix)).collect();
    !matching.is_empty()
        && matching.iter().all(|leaf| cov.observed_fields.iter().any(|obs| obs == *leaf))
}

fn action_matches(observed: &[String], req: &str) -> bool {
    if observed.iter().any(|name| name == req) {
        return true;
    }
    let suffix = format!("::{req}");
    observed.iter().any(|name| name.ends_with(&suffix))
}

fn check_coverage_gates(cov: &TraceCoverage, args: &TraceCheckArgs) -> Vec<String> {
    let mut errors = Vec::new();
    let mut missing_actions = Vec::new();
    if args.require_all_actions {
        for a in &cov.missing_actions {
            if !missing_actions.contains(a) {
                missing_actions.push(a.clone());
            }
        }
    }
    for wanted in &args.require_actions {
        if !action_matches(&cov.actions, wanted) && !missing_actions.contains(wanted) {
            missing_actions.push(wanted.clone());
        }
    }
    if !missing_actions.is_empty() {
        let covered = cov.leaf_actions.len().saturating_sub(cov.missing_actions.len());
        errors.push(format!(
            "actions covered {covered}/{}: missing {}",
            cov.leaf_actions.len(),
            missing_actions.join(", ")
        ));
    }

    let mut missing_fields = Vec::new();
    if args.require_all_fields {
        for f in &cov.missing_fields {
            if !missing_fields.contains(f) {
                missing_fields.push(f.clone());
            }
        }
    }
    for wanted in &args.require_fields {
        if !field_is_observed(cov, wanted) && !missing_fields.contains(wanted) {
            missing_fields.push(wanted.clone());
        }
    }
    if !missing_fields.is_empty() {
        let covered = cov.spec_fields.len().saturating_sub(cov.missing_fields.len());
        errors.push(format!(
            "state fields observed {covered}/{}: never observed {}",
            cov.spec_fields.len(),
            missing_fields.join(", ")
        ));
    }

    if let Some(max) = args.max_stutters
        && cov.stutters > max
    {
        errors.push(format!("stutters {} exceeded --max-stutters {max}", cov.stutters));
    }
    errors
}
