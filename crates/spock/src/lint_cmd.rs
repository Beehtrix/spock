//! `spock lint [PATHS...] [--model NAME] [--filter SUBSTR] [--measure N] [--json]`:
//! static and state-space lints for Spock models (powered by [`spock_lint`], adapted from
//! Josh Vera's `joshvera/vrai`).
//!
//! Uses the same recursive `./spec` discovery and `--model` / `--filter` / `--root` selection as
//! `spock check` and `spock prove`.

use std::{path::PathBuf, process::ExitCode};

use spock_lint::LintOptions;

use crate::{
    SPEC_ERROR, in_color, load_with_root,
    suite::select::{self, Selection, Subject},
};

#[derive(clap::Args)]
pub struct LintArgs {
    /// `.spock` files or directories to search recursively [default: ./spec].
    paths: Vec<PathBuf>,
    /// Lint only models with exactly this name, across all selected files.
    #[arg(long, value_name = "NAME")]
    model: Option<String>,
    /// Lint only models whose `FILE MODEL` contains SUBSTR.
    #[arg(long, value_name = "SUBSTR")]
    filter: Option<String>,
    /// Resolve every `use` from DIR (also select DIR when no paths are given).
    /// Otherwise use the containing spec root, else entry directory.
    #[arg(long, value_name = "DIR")]
    root: Option<PathBuf>,
    /// Measure each suggested symmetry: check the model with and without it, each stopped
    /// at N distinct states, and compare the states found and the answers.
    #[arg(long, value_name = "N")]
    measure: Option<u64>,
    /// Stop the coverage searches for `dead-action`, `redundant-guard` and `dead-arm` at N
    /// distinct states.
    #[arg(long, value_name = "N", default_value_t = 1_000_000)]
    max_distinct: u64,
    /// Skip the state-space searches: report only static IR findings.
    #[arg(long)]
    no_search: bool,
    /// Print one machine-readable report per model as JSON (JSON lines when multiple models run).
    #[arg(long)]
    json: bool,
}

pub fn run(args: LintArgs) -> ExitCode {
    let paths =
        if args.paths.is_empty() { args.root.iter().cloned().collect() } else { args.paths };
    let selection =
        Selection { paths, root: args.root.clone(), model: args.model, filter: args.filter };
    let color = !args.json && in_color(&std::io::stderr());
    let cases = match select::select(&selection, color) {
        Ok(cases) => cases,
        Err(error) => {
            eprintln!("error: {error}");
            return ExitCode::from(SPEC_ERROR);
        }
    };

    let options = LintOptions {
        measure: args.measure,
        max_distinct: args.max_distinct,
        no_search: args.no_search,
    };

    let multi = cases.len() > 1;
    let distinct_files: std::collections::HashSet<&str> =
        cases.iter().map(|c| c.spec.as_str()).collect();
    let multi_file = distinct_files.len() > 1;
    let mut had_error = false;
    let mut total_models = 0usize;
    let mut total_lints = 0usize;

    for (idx, case) in cases.iter().enumerate() {
        match &case.subject {
            Subject::File(problem) => {
                had_error = true;
                if args.json {
                    println!(
                        "{}",
                        serde_json::json!({
                            "spec": case.spec,
                            "error": problem.message,
                        })
                    );
                } else {
                    eprint!("{}", problem.detail);
                }
            }
            Subject::Model(model_name) => {
                let (source, program) =
                    match load_with_root(&case.spec, Some(model_name), args.root.as_deref(), color)
                    {
                        Ok(loaded) => loaded,
                        Err(not) => {
                            had_error = true;
                            if args.json {
                                println!(
                                    "{}",
                                    serde_json::json!({
                                        "spec": case.spec,
                                        "model": model_name,
                                        "error": not.text.trim(),
                                    })
                                );
                            } else {
                                eprint!("{}", not.text);
                            }
                            continue;
                        }
                    };
                let report = spock_lint::lint(&case.spec, &source, &program, &options);
                total_models += 1;
                total_lints += report.lints.len();
                if args.json {
                    println!("{}", spock_lint::to_json(&report));
                } else {
                    let rendered = spock_lint::format_text(&report);
                    if multi && idx > 0 && !report.lints.is_empty() {
                        println!();
                    }
                    if multi_file {
                        print!("{} {rendered}", case.spec);
                    } else {
                        print!("{rendered}");
                    }
                }
            }
        }
    }

    if multi && !args.json {
        let m_word = if total_models == 1 { "model" } else { "models" };
        let l_word = if total_lints == 1 { "lint" } else { "lints" };
        println!("\n{total_models} {m_word} linted, {total_lints} {l_word}");
    }

    if had_error { ExitCode::from(SPEC_ERROR) } else { ExitCode::SUCCESS }
}
