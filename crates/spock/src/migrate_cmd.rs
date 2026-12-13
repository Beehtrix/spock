//! `spock migrate`: migrate TLA+ (`.tla` and `.cfg`) or Quint (`.qnt`) specifications into
//! idiomatic, statically typed Spock (`.spock`) files with type inference and semantics-preserving
//! optimizations.

use std::path::PathBuf;
use std::process::ExitCode;

use spock_migrate::{MigrateOptions, migrate_file};

#[derive(clap::Args)]
pub struct MigrateArgs {
    /// Path to the input `.tla` or `.qnt` specification file.
    pub tla: PathBuf,
    /// Optional path to the `.cfg` file (for `.tla` inputs; defaults to `<tla>.cfg` if present).
    pub cfg: Option<PathBuf>,
    /// Write migrated `.spock` output to this file instead of stdout.
    #[arg(short, long, value_name = "FILE")]
    pub output: Option<PathBuf>,
    /// Name for the generated `model <name> { .. }` block.
    #[arg(long, value_name = "NAME")]
    pub model: Option<String>,
    /// Disable Spock-specific optimizations (keep raw 1:1 translation).
    #[arg(long)]
    pub no_opt: bool,
    /// Keep `TypeOK` in `invariants = [...]` even when statically enforced by `State` types.
    #[arg(long)]
    pub keep_typeok: bool,
    /// Emit machine-readable JSON report (code, diagnostics, optimizations).
    #[arg(long)]
    pub json: bool,
}

pub fn run(args: MigrateArgs) -> ExitCode {
    let opts = MigrateOptions {
        model_name: args.model.clone(),
        optimize: !args.no_opt,
        keep_typeok: args.keep_typeok,
        source_name: None,
    };

    let res = match migrate_file(&args.tla, args.cfg.as_deref(), &opts) {
        Ok(r) => r,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    if let Some(out_path) = &args.output {
        if let Err(err) = std::fs::write(out_path, &res.code) {
            eprintln!("error: {}: {err}", out_path.display());
            return ExitCode::FAILURE;
        }
    } else if !args.json {
        print!("{}", res.code);
    }

    let exit_ok = res.typecheck_errors.is_empty();

    if args.json {
        let payload = serde_json::json!({
            "formatted": res.formatted,
            "typecheck_errors": res.typecheck_errors,
            "diagnostics": res.diagnostics.iter().map(|d| d.message.clone()).collect::<Vec<_>>(),
            "optimizations": res.optimizations_applied,
            "code": res.code,
        });
        println!("{}", serde_json::to_string_pretty(&payload).unwrap_or_default());
    } else {
        if !res.optimizations_applied.is_empty() {
            eprintln!("optimizations:");
            for opt in &res.optimizations_applied {
                eprintln!("  - {opt}");
            }
        }
        if !res.diagnostics.is_empty() {
            eprintln!("diagnostics:");
            for d in &res.diagnostics {
                eprintln!("  - {}", d.message);
            }
        }
        if !res.typecheck_errors.is_empty() {
            eprintln!("typecheck errors ({}):", res.typecheck_errors.len());
            for e in &res.typecheck_errors {
                eprintln!("  - {e}");
            }
        } else if let Some(out_path) = &args.output {
            eprintln!(
                "verify: run `spock check {} --exact` to compare exact states and depth against TLC",
                out_path.display()
            );
        } else {
            let suggested = args.tla.with_extension("spock");
            eprintln!(
                "verify: write with `-o {}` and run `spock check {} --exact` to compare exact states and depth against TLC",
                suggested.display(),
                suggested.display()
            );
        }
    }

    if exit_ok { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}
