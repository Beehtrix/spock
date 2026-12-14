//! Standalone `spockd` daemon binary.

use std::{path::PathBuf, process::ExitCode};

use clap::Parser;
use spock_cli::daemon::{
    default_socket_path,
    mesh::{self, DEFAULT_MESH_PORT, MeshOptions},
    server,
};

#[derive(Parser)]
#[command(
    name = "spockd",
    version,
    about = "Long-lived Spock daemon (warm JIT cache, trace/drive RPC, and optional P2P gossip mesh node)"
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

    /// Enable the P2P gossip mesh HTTP server on this address (e.g. `0.0.0.0:7420`).
    #[arg(long, value_name = "ADDR")]
    listen: Option<String>,

    /// Reachable URL advertised to mesh peers (e.g. `http://mac-studio.local:7420`).
    #[arg(long, value_name = "URL")]
    advertise: Option<String>,

    /// Shared cluster bearer token (falls back to `$SPOCK_MESH_TOKEN` or auto-generated).
    #[arg(long, value_name = "TOKEN")]
    token: Option<String>,

    /// Node identifier advertised to peers (defaults to sanitized hostname).
    #[arg(long, value_name = "ID")]
    node_id: Option<String>,

    /// Max concurrent shard slots advertised to the cluster.
    #[arg(long, value_name = "N")]
    slots: Option<u32>,

    /// Extra capability tags to advertise (repeatable, e.g. `--tag arm64 --tag fast`).
    #[arg(long = "tag", value_name = "TAG")]
    tags: Vec<String>,

    /// Seed peer URL(s) to gossip-join on startup (repeatable; auto-enables `--listen 0.0.0.0:7420`).
    #[arg(long = "join", value_name = "URL")]
    join: Vec<String>,
}

fn main() -> ExitCode {
    let args = Args::parse();
    let mesh_listen = args.listen.clone().or_else(|| {
        if !args.join.is_empty() {
            Some(format!("0.0.0.0:{DEFAULT_MESH_PORT}"))
        } else {
            None
        }
    });

    let _mesh_guard = if let Some(listen_addr) = mesh_listen {
        let token = args
            .token
            .clone()
            .or_else(|| std::env::var("SPOCK_MESH_TOKEN").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(mesh::generate_cluster_token);
        let mut mopts = MeshOptions::with_defaults(listen_addr, token);
        mopts.advertise_url = args.advertise.clone();
        if let Some(id) = args.node_id.clone() {
            mopts.node_id = mesh::sanitize_node_id(&id);
        }
        if let Some(slots) = args.slots {
            mopts.slots = slots.max(1);
        }
        mopts.tags = args.tags.clone();
        mopts.initial_peers = args.join.clone();
        match mesh::spawn_mesh_server(mopts) {
            Ok(handle) => {
                eprintln!(
                    "spockd mesh node '{}' listening on {} (advertising {}, spock v{})",
                    handle.node_id(),
                    handle.local_addr(),
                    handle.advertise_url(),
                    env!("CARGO_PKG_VERSION"),
                );
                eprintln!(
                    "  join from another machine: spock cloud join {} --token {}",
                    handle.advertise_url(),
                    handle.token()
                );
                Some(handle)
            }
            Err(err) => {
                eprintln!("spockd mesh failed: {err}");
                return ExitCode::FAILURE;
            }
        }
    } else {
        None
    };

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
