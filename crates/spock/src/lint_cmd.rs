//! `spock lint X.spock [--model NAME] [--measure N] [--json]`: static and state-space lints
//! for Spock models (powered by [`spock_lint`], adapted from Josh Vera's `joshvera/vrai`).

use std::{path::PathBuf, process::ExitCode};

use spock_lint::LintOptions;

use crate::{SPEC_ERROR, in_color, load_with_root};

#[derive(clap::Args)]
pub struct LintArgs {
    /// The `.spock` file.
    spec: String,
    /// The model to lint, which a file with one model needn't name.
    #[arg(long, value_name = "NAME")]
    model: Option<String>,
    /// Resolve every `use` from DIR instead of the entry's inferred source root.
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
    /// Print the lints as JSON.
    #[arg(long)]
    json: bool,
}

pub fn run(args: LintArgs) -> ExitCode {
    let color = in_color(&std::io::stderr());
    let (source, program) =
        match load_with_root(&args.spec, args.model.as_deref(), args.root.as_deref(), color) {
            Ok(loaded) => loaded,
            Err(not) => {
                eprint!("{}", not.text);
                return ExitCode::from(SPEC_ERROR);
            }
        };
    let options = LintOptions {
        measure: args.measure,
        max_distinct: args.max_distinct,
        no_search: args.no_search,
    };
    let report = spock_lint::lint(&args.spec, &source, &program, &options);
    if args.json {
        println!("{}", spock_lint::to_json(&report));
    } else {
        print!("{}", spock_lint::format_text(&report));
    }
    ExitCode::SUCCESS
}
