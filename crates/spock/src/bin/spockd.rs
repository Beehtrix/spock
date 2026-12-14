//! Standalone `spockd` daemon binary.

use std::{path::PathBuf, process::ExitCode};

use clap::Parser;
use spock_cli::daemon::{
    default_socket_path,
    mesh::{self, DEFAULT_MESH_PORT, MeshConfig, MeshOptions},
    server,
};

#[derive(Parser)]
#[command(
    name = "spockd",
    version,
    about = "Long-lived Spock daemon (warm JIT cache, trace/drive RPC, and P2P gossip mesh node)"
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

    /// Disable the built-in P2P gossip mesh HTTP listener (also disabled by `SPOCK_NO_MESH=1` or `--stdio`).
    #[arg(long)]
    no_mesh: bool,

    /// Override the P2P gossip mesh bind address (default: `0.0.0.0:7420` or `mesh.json`).
    #[arg(long, value_name = "ADDR")]
    listen: Option<String>,

    /// Reachable URL advertised to mesh peers (defaults to auto-detected LAN IPv4).
    #[arg(long, value_name = "URL")]
    advertise: Option<String>,

    /// Shared cluster bearer token (defaults to `$SPOCK_MESH_TOKEN`, `~/.config/spock/mesh.json`, or auto-generated).
    #[arg(long, value_name = "TOKEN")]
    token: Option<String>,

    /// Node identifier advertised to peers (defaults to `mesh.json` or sanitized hostname).
    #[arg(long, value_name = "ID")]
    node_id: Option<String>,

    /// Max concurrent shard slots advertised to the cluster.
    #[arg(long, value_name = "N")]
    slots: Option<u32>,

    /// Extra capability tags to advertise (repeatable, e.g. `--tag arm64 --tag fast`).
    #[arg(long = "tag", value_name = "TAG")]
    tags: Vec<String>,

    /// Seed peer URL(s) to gossip-join on startup (repeatable).
    #[arg(long = "join", value_name = "URL")]
    join: Vec<String>,

    /// Maximum physical memory allowed before stopping active checks with "Out of available memory"
    /// (e.g. `16G`, `4096M`, `75%`; host safety reserve is always enforced).
    #[arg(long, value_name = "SIZE")]
    max_memory: Option<String>,
}

fn mesh_disabled_by_env() -> bool {
    matches!(
        std::env::var("SPOCK_NO_MESH").ok().as_deref(),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

fn main() -> ExitCode {
    let args = Args::parse();
    let max_memory_bytes = match args.max_memory.as_deref() {
        Some(raw) => match spock_engine::memory::parse_size(raw) {
            Ok(bytes) => Some(bytes),
            Err(err) => {
                eprintln!("spockd: invalid --max-memory: {err}");
                return ExitCode::FAILURE;
            }
        },
        None => None,
    };
    let explicit_mesh_flags = args.listen.is_some()
        || args.advertise.is_some()
        || args.token.is_some()
        || args.node_id.is_some()
        || args.slots.is_some()
        || !args.tags.is_empty()
        || !args.join.is_empty();

    let enable_mesh = !args.stdio && !args.no_mesh && (explicit_mesh_flags || !mesh_disabled_by_env());

    let _mesh_guard = if enable_mesh {
        let mut persisted = mesh::load_or_init_mesh_config();
        let listen_addr = args
            .listen
            .clone()
            .or_else(|| persisted.listen.clone())
            .unwrap_or_else(|| format!("0.0.0.0:{DEFAULT_MESH_PORT}"));
        let token = args
            .token
            .clone()
            .or_else(|| std::env::var("SPOCK_MESH_TOKEN").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| persisted.token.clone());
        let advertise = args.advertise.clone().or_else(|| persisted.advertise.clone());
        let node_id = args.node_id.clone().or_else(|| persisted.node_id.clone());
        let slots = args.slots.or(persisted.slots);
        let tags = if !args.tags.is_empty() { args.tags.clone() } else { persisted.tags.clone() };

        if explicit_mesh_flags {
            persisted = MeshConfig {
                token: token.clone(),
                listen: args.listen.clone().or(persisted.listen),
                advertise: advertise.clone(),
                node_id: node_id.clone(),
                slots,
                tags: tags.clone(),
            };
            let _ = mesh::save_mesh_config(&persisted);
        }

        let mut mopts = MeshOptions::with_defaults(listen_addr, token);
        mopts.advertise_url = advertise;
        if let Some(id) = node_id {
            mopts.node_id = mesh::sanitize_node_id(&id);
        }
        if let Some(s) = slots {
            mopts.slots = s.max(1);
        }
        mopts.tags = tags;
        mopts.initial_peers = args.join.clone();
        if max_memory_bytes.is_some() {
            mopts.max_memory_bytes = max_memory_bytes;
        }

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
                    "  connect from another machine: spock cloud connect {} --token {}",
                    handle.advertise_url(),
                    handle.token()
                );
                Some(handle)
            }
            Err(err) => {
                if args.listen.is_some() {
                    eprintln!("spockd mesh failed: {err}");
                    return ExitCode::FAILURE;
                }
                eprintln!("spockd mesh note: {err} (continuing Unix socket daemon only)");
                None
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
        max_memory_bytes,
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
