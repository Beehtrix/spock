//! Deterministic WASI Preview 2 (Component Model) host for `spock-dst-wasm`.
//!
//! Auto-activated whenever the target `.wasm` has the WASM Component header (`\0asm\x0d\x00\x01\x00`),
//! enabling Firefox SpiderMonkey (`StarlingMonkey` / `starling.wasm`), `componentize-py`,
//! `wasm32-wasip2` Rust/Go components, etc. with:
//!   - Seeded `SplitMix64` `RngCore` for `wasi:random/random` & `insecure-random`
//!   - Deterministic virtual `HostWallClock` & `HostMonotonicClock` (with virtual time-warp!)
//!   - Hermetic captured stdout/stderr (`MemoryOutputPipe`)
//!   - Hermetic `WasiHttpView` (zero ambient network leakage)
//!   - `.cwasm` compiled-component disk cache

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, UNIX_EPOCH},
};

use anyhow::{Context as _, Result};
use rand_core::{CryptoRng, Error as RandError, RngCore};
use serde_json::Value;
use wasmtime::{
    Config, Engine, Store,
    component::{Component, Linker},
};
use wasmtime_wasi::{
    DirPerms, FilePerms, HostMonotonicClock, HostWallClock, I32Exit, ResourceTable, WasiCtx,
    WasiCtxBuilder, WasiView, bindings::Command, pipe::MemoryOutputPipe,
};
use wasmtime_wasi_http::{WasiHttpCtx, WasiHttpView};

use crate::{DEFAULT_FUEL_LIMIT, RunOutput, SplitMix64, VIRTUAL_EPOCH_NS};

/// Detect whether a `.wasm` file is a WASI Preview 2 Component (`\0asm\x0d\x00\x01\x00`).
pub fn is_wasm_component(path: &Path) -> bool {
    let Ok(bytes) = fs::read(path) else { return false };
    bytes.len() >= 8 && bytes[0..4] == *b"\0asm" && bytes[4..8] == [0x0d, 0x00, 0x01, 0x00]
}

/// Deterministic `RngCore + CryptoRng` backed by `SplitMix64` (zero OS entropy).
struct DetRng {
    inner: SplitMix64,
    bytes_emitted: Arc<AtomicU64>,
}

impl RngCore for DetRng {
    fn next_u32(&mut self) -> u32 {
        self.bytes_emitted.fetch_add(4, Ordering::Relaxed);
        self.inner.next_u64() as u32
    }

    fn next_u64(&mut self) -> u64 {
        self.bytes_emitted.fetch_add(8, Ordering::Relaxed);
        self.inner.next_u64()
    }

    fn fill_bytes(&mut self, dest: &mut [u8]) {
        self.bytes_emitted.fetch_add(dest.len() as u64, Ordering::Relaxed);
        self.inner.fill_bytes(dest);
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), RandError> {
        self.fill_bytes(dest);
        Ok(())
    }
}

impl CryptoRng for DetRng {}

/// Shared virtual clock (nanoseconds since virtual boot, starting at 1s).
#[derive(Clone)]
struct VirtualClock {
    mono_ns: Arc<AtomicU64>,
    warped_ns: Arc<AtomicU64>,
}

impl VirtualClock {
    fn new() -> Self {
        Self {
            mono_ns: Arc::new(AtomicU64::new(1_000_000_000)),
            warped_ns: Arc::new(AtomicU64::new(0)),
        }
    }

    fn warped(&self) -> u64 {
        self.warped_ns.load(Ordering::Relaxed)
    }
}

impl HostWallClock for VirtualClock {
    fn resolution(&self) -> Duration {
        Duration::from_micros(1)
    }

    fn now(&self) -> Duration {
        Duration::from_nanos(VIRTUAL_EPOCH_NS.saturating_add(self.mono_ns.load(Ordering::Relaxed)))
    }
}

impl HostMonotonicClock for VirtualClock {
    fn resolution(&self) -> u64 {
        1_000
    }

    fn now(&self) -> u64 {
        self.mono_ns.load(Ordering::Relaxed)
    }
}

struct P2State {
    wasi: WasiCtx,
    http: WasiHttpCtx,
    table: ResourceTable,
}

impl WasiView for P2State {
    fn table(&mut self) -> &mut ResourceTable {
        &mut self.table
    }

    fn ctx(&mut self) -> &mut WasiCtx {
        &mut self.wasi
    }
}

impl WasiHttpView for P2State {
    fn table(&mut self) -> &mut ResourceTable {
        &mut self.table
    }

    fn ctx(&mut self) -> &mut WasiHttpCtx {
        &mut self.http
    }
}

pub struct ComponentRunner {
    engine: Engine,
    linker: Linker<P2State>,
    component: Component,
    rt: tokio::runtime::Runtime,
    preopen_dirs: Vec<(PathBuf, String)>,
}

impl ComponentRunner {
    pub fn open(wasm_path: &Path, preopen_dirs: Vec<(PathBuf, String)>) -> Result<(Self, bool)> {
        let mut config = Config::new();
        config.wasm_component_model(true);
        config.async_support(true);
        config.consume_fuel(true);
        let engine = Engine::new(&config)?;

        let mut linker: Linker<P2State> = Linker::new(&engine);
        wasmtime_wasi::add_to_linker_async(&mut linker)?;
        wasmtime_wasi_http::add_only_http_to_linker_async(&mut linker)?;

        let (component, cache_hit) = load_or_compile_component(&engine, wasm_path)?;
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().build()?;
        Ok((Self { engine, linker, component, rt, preopen_dirs }, cache_hit))
    }

    pub fn run_seed(
        &mut self,
        seed: u64,
        steps: u64,
        faults: &BTreeMap<String, Value>,
        extra_args: &[String],
    ) -> Result<RunOutput> {
        let stdout_pipe = MemoryOutputPipe::new(4 * 1024 * 1024);
        let stderr_pipe = MemoryOutputPipe::new(1024 * 1024);
        let rng_bytes = Arc::new(AtomicU64::new(0));
        let vclock = VirtualClock::new();

        let mut args = Vec::with_capacity(1 + extra_args.len());
        args.push("spock-dst-wasm".to_owned());
        args.extend(extra_args.iter().cloned());

        let faults_json = serde_json::to_string(faults).unwrap_or_else(|_| "{}".to_owned());

        let mut builder = WasiCtxBuilder::new();
        builder
            .args(&args)
            .env("SPOCK_SEED", seed.to_string())
            .env("SPOCK_STEPS", steps.to_string())
            .env("SPOCK_FAULTS", faults_json)
            .stdout(stdout_pipe.clone())
            .stderr(stderr_pipe.clone())
            .secure_random(DetRng {
                inner: SplitMix64::new(seed),
                bytes_emitted: rng_bytes.clone(),
            })
            .insecure_random(DetRng {
                inner: SplitMix64::new(seed.wrapping_add(1)),
                bytes_emitted: rng_bytes.clone(),
            })
            .insecure_random_seed(
                u128::from(seed) | (u128::from(seed ^ 0x517c_c1b7_2722_0a95) << 64),
            )
            .wall_clock(vclock.clone())
            .monotonic_clock(vclock.clone());

        for (host_dir, guest_dir) in &self.preopen_dirs {
            let guest = guest_dir.trim_start_matches('/');
            let guest = if guest.is_empty() { "." } else { guest };
            builder.preopened_dir(host_dir, guest, DirPerms::READ, FilePerms::READ)?;
        }

        let state = P2State {
            wasi: builder.build(),
            http: WasiHttpCtx::new(),
            table: ResourceTable::new(),
        };

        let mut store = Store::new(&self.engine, state);
        store.set_fuel(DEFAULT_FUEL_LIMIT)?;

        let exit_code = self.rt.block_on(async {
            let command =
                Command::instantiate_async(&mut store, &self.component, &self.linker).await?;
            match command.wasi_cli_run().call_run(&mut store).await {
                Ok(Ok(())) => Ok(0),
                Ok(Err(())) => Ok(1),
                Err(err) => {
                    if let Some(exit) = err.downcast_ref::<I32Exit>() {
                        Ok(exit.0)
                    } else {
                        Err(err)
                    }
                }
            }
        })?;

        let fuel_used = DEFAULT_FUEL_LIMIT.saturating_sub(store.get_fuel().unwrap_or(0));
        let raw_bytes = stdout_pipe.contents();
        let raw_stdout = String::from_utf8_lossy(&raw_bytes);
        // StarlingMonkey's `console.log` prepends `"Log: "` to each line; strip it for JSONL lines.
        let mut stdout = String::with_capacity(raw_stdout.len());
        for line in raw_stdout.lines() {
            if let Some(rest) = line.strip_prefix("Log: ")
                && rest.starts_with('{')
            {
                stdout.push_str(rest);
            } else {
                stdout.push_str(line);
            }
            stdout.push('\n');
        }
        let stderr = String::from_utf8_lossy(&stderr_pipe.contents()).into_owned();

        Ok(RunOutput {
            stdout,
            stderr,
            exit_code,
            warped_ns: vclock.warped(),
            random_bytes: rng_bytes.load(Ordering::Relaxed),
            fuel_used,
            used_snapshot: false,
        })
    }
}

fn load_or_compile_component(engine: &Engine, wasm_path: &Path) -> Result<(Component, bool)> {
    let meta = fs::metadata(wasm_path)
        .with_context(|| format!("failed to stat {}", wasm_path.display()))?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let len = meta.len();

    let cache_dir = std::env::temp_dir().join("spock-dst-wasm-cache");
    let stem = wasm_path.file_name().and_then(|n| n.to_str()).unwrap_or("comp");
    let cache_file = cache_dir.join(format!("{stem}-p2-{len}-{mtime_ns}.cwasm"));

    if cache_file.exists() {
        // SAFETY: cache file serialized by this exact wasmtime version and keyed by size+mtime.
        if let Ok(comp) = unsafe { Component::deserialize_file(engine, &cache_file) } {
            return Ok((comp, true));
        }
    }

    let comp = Component::from_file(engine, wasm_path)
        .with_context(|| format!("failed to compile component {}", wasm_path.display()))?;
    if fs::create_dir_all(&cache_dir).is_ok()
        && let Ok(bytes) = comp.serialize()
    {
        let tmp = cache_dir.join(format!("{stem}-p2-{len}-{mtime_ns}.{}.tmp", std::process::id()));
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, &cache_file);
        }
    }
    Ok((comp, false))
}
