//! Standalone `spockd` daemon binary.

use std::{path::PathBuf, process::ExitCode};

use clap::Parser;
use spock_cli::daemon::{default_socket_path, server};

#[derive(Parser)]
#[command(
    name = "spockd",
    version,
    about = "Long-lived local Spock daemon (JSON-RPC 2.0 warm JIT cache, trace gen/drive, file-watching pre-warmer)"
)]
struct Args {
    /// Unix domain socket path to listen on.
    #[arg(long, value_name = "PATH")]
    socket: Option<PathBuf>,

    /// Serve JSON-RPC 2.0 over stdin/stdout instead of a Unix domain socket.
    #[arg(long)]
    stdio: bool,

    /// Auto-exit after N seconds of inactivity (0 = run until stopped).
    #[arg(long, default_value_t = 0)]
    idle_secs: u64,

    /// Initial directories or `.spock` files to watch and pre-warm on startup.
    #[arg(long = "watch", value_name = "PATH")]
    watch: Vec<PathBuf>,
}

fn main() -> ExitCode {
    let args = Args::parse();
    let socket = args.socket.unwrap_or_else(default_socket_path);
    let opts = server::ServeOptions {
        socket,
        idle_timeout_secs: args.idle_secs,
        initial_watch: args.watch,
    };
    let res = if args.stdio { server::serve_stdio(opts) } else { server::serve_unix(opts) };
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("spockd: {err}");
            ExitCode::FAILURE
        }
    }
}
