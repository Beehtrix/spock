//! `spock-dst-wasm`: Universal deterministic WASI Preview 1 sandbox host for `spock test` (`mode = dst`).
//!
//! Compiles any WASI Preview 1 `.wasm` module (Rust, Go `GOOS=wasip1`, Zig, C, Swift, ...)
//! once, then runs deterministic seeded simulations in fresh isolated linear memories with:
//!   - **Zero ambient OS authority**: no host filesystem, no host network, no host env, no host clock.
//!   - **Deterministic `random_get`**: SplitMix64 PRNG seeded strictly from `seed`.
//!   - **Virtual monotonic & wall clocks (`clock_time_get`)** starting at fixed deterministic epochs.
//!   - **Instant virtual time warp (`poll_oneoff`)**: guest `sleep` / timers (`std::thread::sleep`,
//!     Go `time.Sleep` / `time.After`, Zig `sleep`, C `nanosleep`) advance virtual time instantly
//!     without burning wall-clock milliseconds.
//!   - **Deterministic instruction fuel (`consume_fuel`)** catching infinite loops deterministically.
//!
//! Speaks `spock test` (`mode = dst`) JSON-lines worker protocol on stdin/stdout, and also supports
//! `--once --seed N --steps M` for standalone CLI benchmarking and determinism checks.

use std::{
    collections::BTreeMap,
    fs,
    io::{self, BufRead as _, Write as _},
    path::{Path, PathBuf},
    time::{Instant, UNIX_EPOCH},
};

use anyhow::{Context as _, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wasmtime::{Caller, Config, Engine, Linker, Module, Store};

const SNAPSHOT_MAGIC: &[u8; 8] = b"SPOCKSNP";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct WasiSnapshotMeta {
    version: u32,
    seed: u64,
    steps: u64,
    virtual_ns: u64,
    rng_state: u64,
    memory_pages: u64,
    memory_bytes: usize,
    prefix_ndjson: String,
}

struct LoadedSnapshot {
    meta: WasiSnapshotMeta,
    memory: Vec<u8>,
}

fn save_snapshot_file(path: &Path, meta: &WasiSnapshotMeta, memory: &[u8]) -> Result<()> {
    let meta_bytes = serde_json::to_vec(meta)?;
    let meta_len = u32::try_from(meta_bytes.len()).context("snapshot metadata too large")?;
    let mut out = Vec::with_capacity(8 + 4 + meta_bytes.len() + memory.len());
    out.extend_from_slice(SNAPSHOT_MAGIC);
    out.extend_from_slice(&meta_len.to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(memory);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::write(path, out).with_context(|| format!("failed writing snapshot {}", path.display()))
}

fn load_snapshot_file(path: &Path) -> Result<LoadedSnapshot> {
    let raw = fs::read(path).with_context(|| format!("failed reading snapshot {}", path.display()))?;
    if raw.len() < 12 || &raw[..8] != SNAPSHOT_MAGIC {
        bail!("invalid snapshot header in {}", path.display());
    }
    let meta_len = u32::from_le_bytes(raw[8..12].try_into().unwrap()) as usize;
    if raw.len() < 12 + meta_len {
        bail!("truncated snapshot metadata in {}", path.display());
    }
    let meta: WasiSnapshotMeta = serde_json::from_slice(&raw[12..12 + meta_len])
        .context("failed decoding snapshot metadata")?;
    let memory = raw[12 + meta_len..].to_vec();
    if memory.len() != meta.memory_bytes {
        bail!(
            "snapshot memory size mismatch: header={} actual={}",
            meta.memory_bytes,
            memory.len()
        );
    }
    Ok(LoadedSnapshot { meta, memory })
}

// WASI Preview 1 errno constants.
const ESUCCESS: i32 = 0;
const EBADF: i32 = 8;
const EINVAL: i32 = 28;
const ENOSYS: i32 = 52;

// WASI Preview 1 clock IDs.
const CLOCK_REALTIME: i32 = 0;
const CLOCK_MONOTONIC: i32 = 1;

// WASI Preview 1 subscription event types & flags.
const EVENTTYPE_CLOCK: u8 = 0;
const SUBCLOCKFLAGS_ABSTIME: u16 = 1;

// Fixed deterministic wall-clock epoch: 2025-01-01T00:00:00Z in nanoseconds.
const VIRTUAL_EPOCH_NS: u64 = 1_735_689_600_000_000_000;
const DEFAULT_FUEL_LIMIT: u64 = 50_000_000_000;

/// Load a pre-compiled `.cwasm` cache (from `SPOCK_CWASM_FILE` synced from R2, or next to
/// `<module>.wasm`), or compile once with Cranelift and save `.cwasm`.
fn load_or_compile_module(engine: &Engine, wasm_path: &Path) -> Result<(Module, bool)> {
    if let Ok(cwasm_env) = std::env::var("SPOCK_CWASM_FILE")
        && !cwasm_env.trim().is_empty()
    {
        let cwasm_path = PathBuf::from(cwasm_env.trim());
        if cwasm_path.is_file() {
            // SAFETY: `.cwasm` was produced by this exact `spock-dst-wasm` / wasmtime version.
            if let Ok(module) = unsafe { Module::deserialize_file(engine, &cwasm_path) } {
                return Ok((module, true));
            }
        }
    }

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
    let stem = wasm_path.file_name().and_then(|n| n.to_str()).unwrap_or("mod");
    let cache_file = cache_dir.join(format!("{stem}-{len}-{mtime_ns}.cwasm"));

    if cache_file.exists() {
        // SAFETY: cache file was serialized by this exact wasmtime version and keyed by size+mtime.
        if let Ok(module) = unsafe { Module::deserialize_file(engine, &cache_file) } {
            return Ok((module, true));
        }
    }

    let module = Module::from_file(engine, wasm_path)
        .with_context(|| format!("failed to compile {}", wasm_path.display()))?;
    if fs::create_dir_all(&cache_dir).is_ok()
        && let Ok(bytes) = module.serialize()
    {
        let tmp = cache_dir.join(format!("{stem}-{len}-{mtime_ns}.{}.tmp", std::process::id()));
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, &cache_file);
        }
    }
    Ok((module, false))
}

/// SplitMix64 deterministic PRNG — zero OS entropy.
struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    fn new(seed: u64) -> Self {
        Self { state: seed ^ 0x9e37_79b9_7f4a_7c15 }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn fill_bytes(&mut self, buf: &mut [u8]) {
        let mut i = 0;
        while i < buf.len() {
            let word = self.next_u64().to_le_bytes();
            let take = (buf.len() - i).min(8);
            buf[i..i + take].copy_from_slice(&word[..take]);
            i += take;
        }
    }
}

/// Custom trap error for clean WASI `proc_exit(code)`.
#[derive(Debug)]
struct WasiExit(i32);

impl std::fmt::Display for WasiExit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "wasi proc_exit({})", self.0)
    }
}

impl std::error::Error for WasiExit {}

/// Per-seed deterministic sandbox state.
struct SandboxState {
    rng: SplitMix64,
    /// Monotonic virtual time in nanoseconds since start of this seed (starts at 0).
    virtual_ns: u64,
    /// Hermetic guest argv (`["spock-dst-wasm", ...extra_args]`).
    args: Vec<String>,
    /// Hermetic guest env (`SPOCK_SEED=...`, `SPOCK_STEPS=...`, `SPOCK_FAULTS=...`).
    envs: Vec<String>,
    /// Captured guest stdout (NDJSON trace lines).
    stdout: Vec<u8>,
    /// Captured guest stderr (diagnostics).
    stderr: Vec<u8>,
    /// Total virtual nanoseconds warped via `poll_oneoff` sleeps.
    warped_ns: u64,
    /// Total `random_get` bytes served deterministically.
    random_bytes: u64,
}

impl SandboxState {
    fn new(
        seed: u64,
        steps: u64,
        faults: &BTreeMap<String, Value>,
        extra_args: &[String],
    ) -> Self {
        let mut args = Vec::with_capacity(1 + extra_args.len());
        args.push("spock-dst-wasm".to_owned());
        args.extend(extra_args.iter().cloned());

        let faults_json = serde_json::to_string(faults).unwrap_or_else(|_| "{}".to_owned());
        let envs = vec![
            format!("SPOCK_SEED={seed}"),
            format!("SPOCK_STEPS={steps}"),
            format!("SPOCK_FAULTS={faults_json}"),
        ];

        Self {
            rng: SplitMix64::new(seed),
            // Non-zero deterministic monotonic start (Go's runtime panics if nanotime() == 0).
            virtual_ns: 1_000_000_000,
            args,
            envs,
            stdout: Vec::with_capacity(4096),
            stderr: Vec::new(),
            warped_ns: 0,
            random_bytes: 0,
        }
    }

    fn clock_now(&self, clock_id: i32) -> Option<u64> {
        match clock_id {
            CLOCK_REALTIME => Some(VIRTUAL_EPOCH_NS.saturating_add(self.virtual_ns)),
            CLOCK_MONOTONIC | 2 | 3 => Some(self.virtual_ns),
            _ => None,
        }
    }
}

fn get_memory(caller: &mut Caller<'_, SandboxState>) -> Result<wasmtime::Memory> {
    caller
        .get_export("memory")
        .and_then(|e| e.into_memory())
        .context("WASM module missing exported `memory`")
}

fn write_u32(mem: &mut [u8], ptr: u32, val: u32) -> Result<()> {
    let start = ptr as usize;
    let end = start.checked_add(4).context("u32 write overflow")?;
    mem.get_mut(start..end)
        .context("u32 write out of bounds")?
        .copy_from_slice(&val.to_le_bytes());
    Ok(())
}

fn write_u64(mem: &mut [u8], ptr: u32, val: u64) -> Result<()> {
    let start = ptr as usize;
    let end = start.checked_add(8).context("u64 write overflow")?;
    mem.get_mut(start..end)
        .context("u64 write out of bounds")?
        .copy_from_slice(&val.to_le_bytes());
    Ok(())
}

fn read_u32(mem: &[u8], ptr: u32) -> Result<u32> {
    let start = ptr as usize;
    let end = start.checked_add(4).context("u32 read overflow")?;
    let bytes: [u8; 4] = mem.get(start..end).context("u32 read out of bounds")?.try_into()?;
    Ok(u32::from_le_bytes(bytes))
}

fn read_u64(mem: &[u8], ptr: u32) -> Result<u64> {
    let start = ptr as usize;
    let end = start.checked_add(8).context("u64 read overflow")?;
    let bytes: [u8; 8] = mem.get(start..end).context("u64 read out of bounds")?.try_into()?;
    Ok(u64::from_le_bytes(bytes))
}

fn read_u16(mem: &[u8], ptr: u32) -> Result<u16> {
    let start = ptr as usize;
    let end = start.checked_add(2).context("u16 read overflow")?;
    let bytes: [u8; 2] = mem.get(start..end).context("u16 read out of bounds")?.try_into()?;
    Ok(u16::from_le_bytes(bytes))
}

fn register_deterministic_wasi(linker: &mut Linker<SandboxState>) -> Result<()> {
    const WASI: &str = "wasi_snapshot_preview1";

    // 1. args_sizes_get(argc_ptr, argv_buf_size_ptr) -> errno
    linker.func_wrap(
        WASI,
        "args_sizes_get",
        |mut caller: Caller<'_, SandboxState>, argc_ptr: u32, buf_size_ptr: u32| -> Result<i32> {
            let argc = caller.data().args.len() as u32;
            let buf_size: u32 = caller.data().args.iter().map(|s| (s.len() + 1) as u32).sum();
            let mem = get_memory(&mut caller)?;
            let data = mem.data_mut(&mut caller);
            write_u32(data, argc_ptr, argc)?;
            write_u32(data, buf_size_ptr, buf_size)?;
            Ok(ESUCCESS)
        },
    )?;

    // 2. args_get(argv_ptr, argv_buf_ptr) -> errno
    linker.func_wrap(
        WASI,
        "args_get",
        |mut caller: Caller<'_, SandboxState>, argv_ptr: u32, argv_buf_ptr: u32| -> Result<i32> {
            let args = caller.data().args.clone();
            let mem = get_memory(&mut caller)?;
            let data = mem.data_mut(&mut caller);
            let mut ptr_off = argv_ptr;
            let mut buf_off = argv_buf_ptr;
            for arg in &args {
                write_u32(data, ptr_off, buf_off)?;
                ptr_off += 4;
                let bytes = arg.as_bytes();
                let start = buf_off as usize;
                let end = start + bytes.len();
                data.get_mut(start..end).context("args_get oob")?.copy_from_slice(bytes);
                *data.get_mut(end).context("args_get nul oob")? = 0;
                buf_off += (bytes.len() + 1) as u32;
            }
            Ok(ESUCCESS)
        },
    )?;

    // 3. environ_sizes_get(count_ptr, buf_size_ptr) -> errno
    linker.func_wrap(
        WASI,
        "environ_sizes_get",
        |mut caller: Caller<'_, SandboxState>, count_ptr: u32, buf_size_ptr: u32| -> Result<i32> {
            let count = caller.data().envs.len() as u32;
            let buf_size: u32 = caller.data().envs.iter().map(|s| (s.len() + 1) as u32).sum();
            let mem = get_memory(&mut caller)?;
            let data = mem.data_mut(&mut caller);
            write_u32(data, count_ptr, count)?;
            write_u32(data, buf_size_ptr, buf_size)?;
            Ok(ESUCCESS)
        },
    )?;

    // 4. environ_get(environ_ptr, environ_buf_ptr) -> errno
    linker.func_wrap(
        WASI,
        "environ_get",
        |mut caller: Caller<'_, SandboxState>, env_ptr: u32, env_buf_ptr: u32| -> Result<i32> {
            let envs = caller.data().envs.clone();
            let mem = get_memory(&mut caller)?;
            let data = mem.data_mut(&mut caller);
            let mut ptr_off = env_ptr;
            let mut buf_off = env_buf_ptr;
            for env in &envs {
                write_u32(data, ptr_off, buf_off)?;
                ptr_off += 4;
                let bytes = env.as_bytes();
                let start = buf_off as usize;
                let end = start + bytes.len();
                data.get_mut(start..end).context("environ_get oob")?.copy_from_slice(bytes);
                *data.get_mut(end).context("environ_get nul oob")? = 0;
                buf_off += (bytes.len() + 1) as u32;
            }
            Ok(ESUCCESS)
        },
    )?;

    // 5. random_get(buf, buf_len) -> errno — 100% deterministic seeded PRNG!
    linker.func_wrap(
        WASI,
        "random_get",
        |mut caller: Caller<'_, SandboxState>, buf_ptr: u32, buf_len: u32| -> Result<i32> {
            let mem = get_memory(&mut caller)?;
            let mut tmp = vec![0u8; buf_len as usize];
            caller.data_mut().rng.fill_bytes(&mut tmp);
            caller.data_mut().random_bytes =
                caller.data().random_bytes.saturating_add(buf_len as u64);
            let data = mem.data_mut(&mut caller);
            let start = buf_ptr as usize;
            let end = start.checked_add(buf_len as usize).context("random_get overflow")?;
            data.get_mut(start..end).context("random_get oob")?.copy_from_slice(&tmp);
            Ok(ESUCCESS)
        },
    )?;

    // 6. clock_res_get(clock_id, res_ptr) -> errno
    linker.func_wrap(
        WASI,
        "clock_res_get",
        |mut caller: Caller<'_, SandboxState>, clock_id: i32, res_ptr: u32| -> Result<i32> {
            if caller.data().clock_now(clock_id).is_none() {
                return Ok(EINVAL);
            }
            let mem = get_memory(&mut caller)?;
            write_u64(mem.data_mut(&mut caller), res_ptr, 1_000)?; // 1µs resolution
            Ok(ESUCCESS)
        },
    )?;

    // 7. clock_time_get(clock_id, precision, time_ptr) -> errno — 100% virtual clock!
    linker.func_wrap(
        WASI,
        "clock_time_get",
        |mut caller: Caller<'_, SandboxState>,
         clock_id: i32,
         _precision: i64,
         time_ptr: u32|
         -> Result<i32> {
            let Some(now) = caller.data().clock_now(clock_id) else {
                return Ok(EINVAL);
            };
            let mem = get_memory(&mut caller)?;
            write_u64(mem.data_mut(&mut caller), time_ptr, now)?;
            Ok(ESUCCESS)
        },
    )?;

    // 8. poll_oneoff(in_ptr, out_ptr, nsubscriptions, nevents_ptr) -> errno
    //    Virtual time warp: immediately advances virtual clock to earliest timer deadline!
    linker.func_wrap(
        WASI,
        "poll_oneoff",
        |mut caller: Caller<'_, SandboxState>,
         in_ptr: u32,
         out_ptr: u32,
         nsubscriptions: u32,
         nevents_ptr: u32|
         -> Result<i32> {
            if nsubscriptions == 0 {
                return Ok(EINVAL);
            }
            let mem = get_memory(&mut caller)?;

            // Parse subscriptions (each WASI preview1 subscription is 48 bytes).
            struct ClockSub {
                userdata: u64,
                deadline_mono_ns: u64,
            }
            let mut clock_subs = Vec::new();
            let cur_mono = caller.data().virtual_ns;
            {
                let data = mem.data(&caller);
                for i in 0..nsubscriptions {
                    let base = in_ptr + i * 48;
                    let userdata = read_u64(data, base)?;
                    let tag = *data.get((base + 8) as usize).context("poll tag oob")?;
                    if tag == EVENTTYPE_CLOCK {
                        let clock_id = read_u32(data, base + 16)? as i32;
                        let timeout = read_u64(data, base + 24)?;
                        let flags = read_u16(data, base + 40)?;
                        let deadline_mono_ns = if (flags & SUBCLOCKFLAGS_ABSTIME) != 0 {
                            if clock_id == CLOCK_REALTIME {
                                timeout.saturating_sub(VIRTUAL_EPOCH_NS)
                            } else {
                                timeout
                            }
                        } else {
                            cur_mono.saturating_add(timeout)
                        };
                        clock_subs.push(ClockSub { userdata, deadline_mono_ns });
                    }
                }
            }

            if clock_subs.is_empty() {
                // Non-clock fd subscriptions are unsupported in hermetic sandbox.
                let data = mem.data_mut(&mut caller);
                write_u32(data, nevents_ptr, 0)?;
                return Ok(ENOSYS);
            }

            // Warp virtual clock to the earliest deadline (zero real wall-clock delay!).
            let min_deadline =
                clock_subs.iter().map(|s| s.deadline_mono_ns).min().unwrap_or(cur_mono);
            if min_deadline > cur_mono {
                let delta = min_deadline - cur_mono;
                let st = caller.data_mut();
                st.virtual_ns = min_deadline;
                st.warped_ns = st.warped_ns.saturating_add(delta);
            }
            let now_mono = caller.data().virtual_ns;

            // Emit WASI events (each event is 32 bytes) for every subscription whose deadline arrived.
            let mut emitted: u32 = 0;
            let data = mem.data_mut(&mut caller);
            for sub in &clock_subs {
                if sub.deadline_mono_ns <= now_mono {
                    let ev_base = out_ptr + emitted * 32;
                    write_u64(data, ev_base, sub.userdata)?;
                    // error: u16 = 0 (ESUCCESS), pad, type: u8 = EVENTTYPE_CLOCK
                    let start = (ev_base + 8) as usize;
                    data.get_mut(start..start + 24).context("poll event oob")?.fill(0);
                    *data.get_mut((ev_base + 10) as usize).context("poll event type oob")? =
                        EVENTTYPE_CLOCK;
                    emitted += 1;
                }
            }
            write_u32(data, nevents_ptr, emitted)?;
            Ok(ESUCCESS)
        },
    )?;

    // 9. sched_yield() -> errno
    linker.func_wrap(WASI, "sched_yield", |mut caller: Caller<'_, SandboxState>| -> i32 {
        // Advance virtual clock by 1µs deterministically on explicit yield.
        caller.data_mut().virtual_ns = caller.data().virtual_ns.saturating_add(1_000);
        ESUCCESS
    })?;

    // 10. fd_write(fd, iovs_ptr, iovs_len, nwritten_ptr) -> errno
    linker.func_wrap(
        WASI,
        "fd_write",
        |mut caller: Caller<'_, SandboxState>,
         fd: i32,
         iovs_ptr: u32,
         iovs_len: u32,
         nwritten_ptr: u32|
         -> Result<i32> {
            if fd != 1 && fd != 2 {
                return Ok(EBADF);
            }
            let mem = get_memory(&mut caller)?;
            let mut chunks = Vec::new();
            let mut total: u32 = 0;
            {
                let data = mem.data(&caller);
                for i in 0..iovs_len {
                    let base = iovs_ptr + i * 8;
                    let buf_ptr = read_u32(data, base)? as usize;
                    let buf_len = read_u32(data, base + 4)? as usize;
                    let end = buf_ptr.checked_add(buf_len).context("fd_write overflow")?;
                    let slice = data.get(buf_ptr..end).context("fd_write oob")?;
                    chunks.extend_from_slice(slice);
                    total = total.saturating_add(buf_len as u32);
                }
            }
            if fd == 1 {
                caller.data_mut().stdout.extend_from_slice(&chunks);
            } else {
                caller.data_mut().stderr.extend_from_slice(&chunks);
            }
            write_u32(mem.data_mut(&mut caller), nwritten_ptr, total)?;
            Ok(ESUCCESS)
        },
    )?;

    // 11. fd_read(fd, iovs, iovs_len, nread_ptr) -> errno (EOF on stdin, EBADF otherwise)
    linker.func_wrap(
        WASI,
        "fd_read",
        |mut caller: Caller<'_, SandboxState>,
         fd: i32,
         _iovs: u32,
         _iovs_len: u32,
         nread_ptr: u32|
         -> Result<i32> {
            if fd != 0 {
                return Ok(EBADF);
            }
            let mem = get_memory(&mut caller)?;
            write_u32(mem.data_mut(&mut caller), nread_ptr, 0)?;
            Ok(ESUCCESS)
        },
    )?;

    // 12. fd_fdstat_get(fd, stat_ptr) -> errno (minimal character-device stat for stdio fds)
    linker.func_wrap(
        WASI,
        "fd_fdstat_get",
        |mut caller: Caller<'_, SandboxState>, fd: i32, stat_ptr: u32| -> Result<i32> {
            if !(0..=2).contains(&fd) {
                return Ok(EBADF);
            }
            let mem = get_memory(&mut caller)?;
            let data = mem.data_mut(&mut caller);
            let start = stat_ptr as usize;
            data.get_mut(start..start + 24).context("fd_fdstat_get oob")?.fill(0);
            // filetype = CHARACTER_DEVICE (2)
            data[start] = 2;
            // fs_rights_base (all rights bits for stdio write/read)
            let rights: u64 = if fd == 0 { 1 << 1 } else { 1 << 6 };
            write_u64(data, stat_ptr + 8, rights)?;
            Ok(ESUCCESS)
        },
    )?;

    // 13. fd_prestat_get / fd_prestat_dir_name — NO preopened host directories!
    linker.func_wrap(
        WASI,
        "fd_prestat_get",
        |_caller: Caller<'_, SandboxState>, _fd: i32, _prestat_ptr: u32| -> i32 { EBADF },
    )?;
    linker.func_wrap(
        WASI,
        "fd_prestat_dir_name",
        |_caller: Caller<'_, SandboxState>, _fd: i32, _path: u32, _len: u32| -> i32 { EBADF },
    )?;

    // 14. Stubs for common fd/path operations invoked by Go/Rust/Zig stdlib init.
    linker.func_wrap(
        WASI,
        "fd_close",
        |_caller: Caller<'_, SandboxState>, fd: i32| -> i32 {
            if (0..=2).contains(&fd) { ESUCCESS } else { EBADF }
        },
    )?;
    linker.func_wrap(
        WASI,
        "fd_seek",
        |_caller: Caller<'_, SandboxState>,
         _fd: i32,
         _offset: i64,
         _whence: i32,
         _newoffset: u32|
         -> i32 { EBADF },
    )?;
    linker.func_wrap(
        WASI,
        "fd_filestat_get",
        |mut caller: Caller<'_, SandboxState>, fd: i32, stat_ptr: u32| -> Result<i32> {
            if !(0..=2).contains(&fd) {
                return Ok(EBADF);
            }
            let mem = get_memory(&mut caller)?;
            let data = mem.data_mut(&mut caller);
            let start = stat_ptr as usize;
            data.get_mut(start..start + 64).context("fd_filestat_get oob")?.fill(0);
            data[start + 16] = 2; // CHARACTER_DEVICE
            Ok(ESUCCESS)
        },
    )?;
    linker.func_wrap(
        WASI,
        "fd_fdstat_set_flags",
        |_caller: Caller<'_, SandboxState>, _fd: i32, _flags: i32| -> i32 { ESUCCESS },
    )?;
    linker.func_wrap(
        WASI,
        "fd_sync",
        |_caller: Caller<'_, SandboxState>, _fd: i32| -> i32 { ESUCCESS },
    )?;
    linker.func_wrap(
        WASI,
        "path_open",
        |_caller: Caller<'_, SandboxState>,
         _fd: i32,
         _dirflags: i32,
         _path: u32,
         _path_len: u32,
         _oflags: i32,
         _rights_base: i64,
         _rights_inh: i64,
         _fdflags: i32,
         _opened_fd: u32|
         -> i32 { EBADF },
    )?;
    linker.func_wrap(
        WASI,
        "path_filestat_get",
        |_caller: Caller<'_, SandboxState>,
         _fd: i32,
         _flags: i32,
         _path: u32,
         _path_len: u32,
         _buf: u32|
         -> i32 { EBADF },
    )?;
    // Complete the remaining WASI Preview 1 surface hermetically (no host FS/sockets!).
    linker.func_wrap(WASI, "fd_filestat_set_size", |_: Caller<'_, SandboxState>, _: i32, _: i64| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_filestat_set_times", |_: Caller<'_, SandboxState>, _: i32, _: i64, _: i64, _: i32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_advise", |_: Caller<'_, SandboxState>, _: i32, _: i64, _: i64, _: i32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_allocate", |_: Caller<'_, SandboxState>, _: i32, _: i64, _: i64| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_datasync", |_: Caller<'_, SandboxState>, _: i32| -> i32 { ESUCCESS })?;
    linker.func_wrap(WASI, "fd_fdstat_set_rights", |_: Caller<'_, SandboxState>, _: i32, _: i64, _: i64| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_pread", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32, _: i64, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_pwrite", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32, _: i64, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_readdir", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32, _: i64, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_renumber", |_: Caller<'_, SandboxState>, _: i32, _: i32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "fd_tell", |_: Caller<'_, SandboxState>, _: i32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_create_directory", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_filestat_set_times", |_: Caller<'_, SandboxState>, _: i32, _: i32, _: u32, _: u32, _: i64, _: i64, _: i32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_link", |_: Caller<'_, SandboxState>, _: i32, _: i32, _: u32, _: u32, _: i32, _: u32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_readlink", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32, _: u32, _: u32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_remove_directory", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_rename", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32, _: i32, _: u32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_symlink", |_: Caller<'_, SandboxState>, _: u32, _: u32, _: i32, _: u32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "path_unlink_file", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32| -> i32 { EBADF })?;
    linker.func_wrap(WASI, "proc_raise", |_: Caller<'_, SandboxState>, _: i32| -> i32 { ENOSYS })?;
    linker.func_wrap(WASI, "sock_accept", |_: Caller<'_, SandboxState>, _: i32, _: i32, _: u32| -> i32 { ENOSYS })?;
    linker.func_wrap(WASI, "sock_recv", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32, _: i32, _: u32, _: u32| -> i32 { ENOSYS })?;
    linker.func_wrap(WASI, "sock_send", |_: Caller<'_, SandboxState>, _: i32, _: u32, _: u32, _: i32, _: u32| -> i32 { ENOSYS })?;
    linker.func_wrap(WASI, "sock_shutdown", |_: Caller<'_, SandboxState>, _: i32, _: i32| -> i32 { ENOSYS })?;

    // 15. proc_exit(code) -> !
    linker.func_wrap(
        WASI,
        "proc_exit",
        |_caller: Caller<'_, SandboxState>, code: i32| -> Result<()> { Err(WasiExit(code).into()) },
    )?;

    Ok(())
}

struct RunOutput {
    stdout: String,
    stderr: String,
    exit_code: i32,
    warped_ns: u64,
    random_bytes: u64,
    fuel_used: u64,
}

fn run_seed(
    engine: &Engine,
    linker: &Linker<SandboxState>,
    module: &Module,
    seed: u64,
    steps: u64,
    faults: &BTreeMap<String, Value>,
    extra_args: &[String],
) -> Result<RunOutput> {
    run_seed_with_snapshot(engine, linker, module, seed, steps, faults, extra_args, None)
}

#[allow(clippy::too_many_arguments)]
fn run_seed_with_snapshot(
    engine: &Engine,
    linker: &Linker<SandboxState>,
    module: &Module,
    seed: u64,
    steps: u64,
    faults: &BTreeMap<String, Value>,
    extra_args: &[String],
    snapshot: Option<&LoadedSnapshot>,
) -> Result<RunOutput> {
    let mut state = SandboxState::new(seed, steps, faults, extra_args);
    if let Some(snap) = snapshot {
        // Branch deterministically from snapshot clock + PRNG state mixed with branch seed.
        state.virtual_ns = snap.meta.virtual_ns;
        state.rng = SplitMix64::new(snap.meta.rng_state ^ seed.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        state.envs.push(format!("SPOCK_SNAPSHOT_STEP={}", snap.meta.steps));
        state.envs.push(format!("SPOCK_SNAPSHOT_SEED={}", snap.meta.seed));
        state.envs.push(format!("SPOCK_BRANCH_SEED={seed}"));
    }
    let mut store = Store::new(engine, state);
    store.set_fuel(DEFAULT_FUEL_LIMIT)?;

    let instance = linker.instantiate(&mut store, module)?;

    if let Some(snap) = snapshot
        && let Some(mem) = instance.get_memory(&mut store, "memory")
    {
        let cur_pages = mem.size(&store);
        if snap.meta.memory_pages > cur_pages {
            mem.grow(&mut store, snap.meta.memory_pages - cur_pages)
                .context("failed growing linear memory to match snapshot")?;
        }
        let data = mem.data_mut(&mut store);
        let copy_len = data.len().min(snap.memory.len());
        data[..copy_len].copy_from_slice(&snap.memory[..copy_len]);
    }

    // Prefer exported `spock_resume` when resuming from a snapshot; fall back to `_start`.
    let entry_func = if snapshot.is_some()
        && let Ok(resume) = instance.get_typed_func::<(), ()>(&mut store, "spock_resume")
    {
        resume
    } else {
        instance
            .get_typed_func::<(), ()>(&mut store, "_start")
            .context("WASM module must export WASI `_start` function")?
    };

    let exit_code = match entry_func.call(&mut store, ()) {
        Ok(()) => 0,
        Err(err) => {
            if let Some(exit) = err.downcast_ref::<WasiExit>() {
                exit.0
            } else {
                return Err(err);
            }
        }
    };

    let fuel_remaining = store.get_fuel().unwrap_or(0);
    let fuel_used = DEFAULT_FUEL_LIMIT.saturating_sub(fuel_remaining);
    let st = store.into_data();
    let suffix = String::from_utf8_lossy(&st.stdout).into_owned();
    // Prepend the snapshot's prefix trace only when the resumed execution continued the trace
    // (rather than emitting a fresh initial `{"state":...}` line without an `"action"` key).
    let suffix_restarts_initial = suffix
        .lines()
        .find(|l| !l.trim().is_empty())
        .and_then(|l| serde_json::from_str::<Value>(l).ok())
        .is_some_and(|v| v.get("state").is_some() && v.get("action").is_none());
    let stdout = if let Some(snap) = snapshot
        && !snap.meta.prefix_ndjson.is_empty()
        && !suffix_restarts_initial
    {
        let mut combined = snap.meta.prefix_ndjson.clone();
        if !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&suffix);
        combined
    } else {
        suffix
    };
    Ok(RunOutput {
        stdout,
        stderr: String::from_utf8_lossy(&st.stderr).into_owned(),
        exit_code,
        warped_ns: st.warped_ns,
        random_bytes: st.random_bytes,
        fuel_used,
    })
}

fn capture_snapshot(
    engine: &Engine,
    linker: &Linker<SandboxState>,
    module: &Module,
    out_path: &Path,
    seed: u64,
    steps: u64,
    extra_args: &[String],
) -> Result<WasiSnapshotMeta> {
    let faults = BTreeMap::new();
    let state = SandboxState::new(seed, steps, &faults, extra_args);
    let mut store = Store::new(engine, state);
    store.set_fuel(DEFAULT_FUEL_LIMIT)?;

    let instance = linker.instantiate(&mut store, module)?;
    let start = instance
        .get_typed_func::<(), ()>(&mut store, "_start")
        .context("WASM module must export WASI `_start` function")?;

    let exit_code = match start.call(&mut store, ()) {
        Ok(()) => 0,
        Err(err) => {
            if let Some(exit) = err.downcast_ref::<WasiExit>() {
                exit.0
            } else {
                return Err(err);
            }
        }
    };
    if exit_code != 0 {
        let st = store.into_data();
        bail!(
            "snapshot guest exited with code {exit_code}: {}",
            String::from_utf8_lossy(&st.stderr)
        );
    }

    let (memory_pages, memory_bytes) = if let Some(mem) = instance.get_memory(&mut store, "memory")
    {
        (mem.size(&store), mem.data(&store).to_vec())
    } else {
        (0, Vec::new())
    };

    let st = store.into_data();
    let meta = WasiSnapshotMeta {
        version: 1,
        seed,
        steps,
        virtual_ns: st.virtual_ns,
        rng_state: st.rng.state,
        memory_pages,
        memory_bytes: memory_bytes.len(),
        prefix_ndjson: String::from_utf8_lossy(&st.stdout).into_owned(),
    };
    save_snapshot_file(out_path, &meta, &memory_bytes)?;
    Ok(meta)
}

#[derive(Deserialize)]
struct WorkerReq {
    #[serde(default)]
    entry: Option<String>,
    seed: u64,
    #[serde(default = "default_steps")]
    steps: u64,
    #[serde(default)]
    faults: BTreeMap<String, Value>,
}

fn default_steps() -> u64 {
    100
}

fn main() -> Result<()> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.is_empty() || argv[0] == "--help" || argv[0] == "-h" {
        eprintln!(
            "Usage:\n  spock-dst-wasm <MODULE.wasm> [GUEST_ARGS...]          (spock test worker mode)\n  spock-dst-wasm --bench <MODULE.wasm> <SEEDS> [STEPS]  (standalone benchmark)"
        );
        return Ok(());
    }

    let mut config = Config::new();
    config.consume_fuel(true);
    let engine = Engine::new(&config)?;
    let mut linker: Linker<SandboxState> = Linker::new(&engine);
    register_deterministic_wasi(&mut linker)?;

    // Pre-compile mode for R2 `.cwasm` artifact snapshots: `--precompile <in.wasm> <out.cwasm>`.
    if argv[0] == "--precompile" {
        if argv.len() < 3 {
            bail!("usage: spock-dst-wasm --precompile <MODULE.wasm> <OUT.cwasm>");
        }
        let wasm_path = PathBuf::from(&argv[1]);
        let out_path = PathBuf::from(&argv[2]);
        let module = Module::from_file(&engine, &wasm_path)
            .with_context(|| format!("failed to compile {}", wasm_path.display()))?;
        let bytes = module.serialize()?;
        if let Some(parent) = out_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        fs::write(&out_path, &bytes)
            .with_context(|| format!("failed writing {}", out_path.display()))?;
        println!("{}", json!({ "ok": true, "cwasm_bytes": bytes.len() }));
        return Ok(());
    }

    // Snapshot capture mode for R2 branching search:
    // `--snapshot-save <in.wasm> <out.snap> <seed> <steps> [guest_args...]`.
    if argv[0] == "--snapshot-save" {
        if argv.len() < 5 {
            bail!("usage: spock-dst-wasm --snapshot-save <MODULE.wasm> <OUT.snap> <SEED> <STEPS> [ARGS...]");
        }
        let wasm_path = PathBuf::from(&argv[1]);
        let out_path = PathBuf::from(&argv[2]);
        let seed: u64 = argv[3].parse().context("parse SEED")?;
        let steps: u64 = argv[4].parse().context("parse STEPS")?;
        let extra_args: Vec<String> = argv[5..].to_vec();
        let (module, _) = load_or_compile_module(&engine, &wasm_path)?;
        let meta = capture_snapshot(&engine, &linker, &module, &out_path, seed, steps, &extra_args)?;
        println!(
            "{}",
            json!({
                "ok": true,
                "seed": meta.seed,
                "steps": meta.steps,
                "virtual_ns": meta.virtual_ns,
                "memory_pages": meta.memory_pages,
                "memory_bytes": meta.memory_bytes,
                "prefix_lines": meta.prefix_ndjson.lines().count(),
            })
        );
        return Ok(());
    }

    // Standalone benchmark mode: `--bench <wasm> <seeds> [steps]`.
    if argv[0] == "--bench" {
        if argv.len() < 3 {
            bail!("usage: spock-dst-wasm --bench <MODULE.wasm> <SEEDS> [STEPS]");
        }
        let wasm_path = PathBuf::from(&argv[1]);
        let seeds: u64 = argv[2].parse().context("parse SEEDS")?;
        let steps: u64 = argv.get(3).and_then(|s| s.parse().ok()).unwrap_or(50);
        let t_compile = Instant::now();
        let (module, cache_hit) = load_or_compile_module(&engine, &wasm_path)?;
        let compile_ms = t_compile.elapsed().as_secs_f64() * 1000.0;

        let faults = BTreeMap::new();
        let t_run = Instant::now();
        let mut total_warped_ns = 0u64;
        let mut total_random_bytes = 0u64;
        let mut total_fuel = 0u64;
        let mut first_out = String::new();
        for seed in 0..seeds {
            let out = run_seed(&engine, &linker, &module, seed, steps, &faults, &[])?;
            if out.exit_code != 0 {
                bail!("seed {seed} exited with {}: {}", out.exit_code, out.stderr);
            }
            if seed == 0 {
                first_out = out.stdout;
            }
            total_warped_ns += out.warped_ns;
            total_random_bytes += out.random_bytes;
            total_fuel += out.fuel_used;
        }
        let elapsed = t_run.elapsed().as_secs_f64();
        // Determinism check: re-run seed 0 and verify exact byte-for-byte match!
        let replay = run_seed(&engine, &linker, &module, 0, steps, &faults, &[])?;
        let deterministic = replay.stdout == first_out;
        println!(
            "{}",
            json!({
                "module": wasm_path.display().to_string(),
                "cache_hit": cache_hit,
                "compile_ms": (compile_ms * 10.0).round() / 10.0,
                "seeds": seeds,
                "steps": steps,
                "elapsed_s": (elapsed * 1000.0).round() / 1000.0,
                "seeds_per_sec": (seeds as f64 / elapsed.max(1e-6)).round(),
                "warped_sim_secs": (total_warped_ns as f64 / 1e9).round(),
                "random_bytes": total_random_bytes,
                "avg_fuel": total_fuel / seeds.max(1),
                "bit_for_bit_deterministic": deterministic,
            })
        );
        if !deterministic {
            bail!("NONDETERMINISM DETECTED on seed 0 replay!");
        }
        return Ok(());
    }

    // Persistent `spock test` (`mode = dst`) worker mode.
    let default_wasm = PathBuf::from(&argv[0]);
    let extra_args: Vec<String> = argv[1..].to_vec();
    let loaded_snapshot = match std::env::var("SPOCK_WASI_SNAPSHOT") {
        Ok(path) if !path.trim().is_empty() => Some(load_snapshot_file(Path::new(path.trim()))?),
        _ => None,
    };
    let mut cached: Option<(PathBuf, Module)> = None;

    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();

    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let req: WorkerReq = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                writeln!(stdout, "{}", json!({ "__spock_error": format!("bad worker req: {e}") }))?;
                stdout.flush()?;
                continue;
            }
        };

        let wasm_path = req.entry.as_deref().map(PathBuf::from).unwrap_or_else(|| default_wasm.clone());
        let module = match &cached {
            Some((p, m)) if *p == wasm_path => m,
            _ => match load_or_compile_module(&engine, &wasm_path) {
                Ok((m, _)) => {
                    cached = Some((wasm_path, m));
                    &cached.as_ref().expect("cached").1
                }
                Err(e) => {
                    writeln!(
                        stdout,
                        "{}",
                        json!({ "__spock_error": format!("failed to load wasm {}: {e:#}", wasm_path.display()) })
                    )?;
                    stdout.flush()?;
                    continue;
                }
            },
        };

        match run_seed_with_snapshot(
            &engine,
            &linker,
            module,
            req.seed,
            req.steps,
            &req.faults,
            &extra_args,
            loaded_snapshot.as_ref(),
        ) {
            Ok(out) if out.exit_code == 0 => {
                if !out.stdout.is_empty() {
                    write!(stdout, "{}", out.stdout)?;
                    if !out.stdout.ends_with('\n') {
                        writeln!(stdout)?;
                    }
                }
                writeln!(stdout, r#"{{"__spock_done":true}}"#)?;
            }
            Ok(out) => {
                let msg = if out.stderr.trim().is_empty() {
                    format!("wasm guest exited with code {}", out.exit_code)
                } else {
                    format!("wasm guest exited with code {}: {}", out.exit_code, out.stderr.trim())
                };
                writeln!(stdout, "{}", json!({ "__spock_error": msg }))?;
            }
            Err(e) => {
                writeln!(stdout, "{}", json!({ "__spock_error": format!("{e:#}") }))?;
            }
        }
        stdout.flush()?;
    }

    Ok(())
}
