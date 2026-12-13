#!/usr/bin/env node
// Lightweight HTTP runner server executing inside each Cloudflare Container instance
// (and runnable directly on macOS/Linux for local integration tests).
//
// Zero external npm dependencies: uses only Node.js built-in modules.

import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";

const PORT = Number(process.env.PORT ?? "8080");
const HOST = process.env.HOST ?? "0.0.0.0";
const SPOCK_BIN = process.env.SPOCK_BIN ?? "spock";
const SPOCK_DST_WASM_BIN = process.env.SPOCK_DST_WASM_BIN ?? "spock-dst-wasm";
const ARTIFACT_DIR = resolve(process.env.SPOCK_ARTIFACT_DIR ?? "/var/cache/spock-artifacts");
const SNAPSHOT_DIR = resolve(process.env.SPOCK_SNAPSHOT_DIR ?? join(ARTIFACT_DIR, ".snapshots"));
const WORK_DIR = resolve(process.env.SPOCK_WORK_DIR ?? "/tmp/spock-jobs");
const RUNNER_ID = process.env.RUNNER_ID ?? `local-${process.pid}`;
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES ?? String(128 * 1024 * 1024));

mkdirSync(ARTIFACT_DIR, { recursive: true });
mkdirSync(SNAPSHOT_DIR, { recursive: true });
mkdirSync(WORK_DIR, { recursive: true });

const HEX_SHA256 = /^[0-9a-f]{64}$/;
const SAFE_SNAPSHOT_ID = /^[A-Za-z0-9._-]{1,128}$/;

function snapshotPath(id) {
  if (!SAFE_SNAPSHOT_ID.test(id)) {
    throw new HttpError(400, `invalid snapshot id: ${id}`);
  }
  return join(SNAPSHOT_DIR, id);
}

function hasSnapshot(id) {
  if (!SAFE_SNAPSHOT_ID.test(id)) return false;
  try {
    return statSync(join(SNAPSHOT_DIR, id)).isFile();
  } catch {
    return false;
  }
}

function storeSnapshot(id, buf) {
  const path = snapshotPath(id);
  if (hasSnapshot(id)) {
    return { id, size: buf.length, existed: true };
  }
  const tmp = join(SNAPSHOT_DIR, `${id}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmp, buf);
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    if (!hasSnapshot(id)) throw err;
  }
  return { id, size: buf.length, existed: false };
}

function hasExecutable(bin) {
  if (bin.includes("/") || bin.includes("\\")) {
    return existsSync(bin);
  }
  const probe = spawnSync("which", [bin], { stdio: "ignore" });
  return probe.status === 0;
}

function detectVersion() {
  const res = spawnSync(SPOCK_BIN, ["--version"], { encoding: "utf8" });
  if (res.status === 0) {
    return res.stdout.trim();
  }
  return "spock unknown";
}

function detectRuntimes() {
  const runtimes = ["check"];
  if (hasExecutable(SPOCK_DST_WASM_BIN)) {
    runtimes.unshift("wasm");
  }
  if (hasExecutable("z3") || hasExecutable("cvc5")) {
    runtimes.push("prove");
  }
  if (hasExecutable("node")) {
    runtimes.push("js");
  }
  if (hasExecutable("python3")) {
    runtimes.push("python");
  }
  return runtimes;
}

const SPOCK_VERSION = detectVersion();
const RUNTIMES = detectRuntimes();

function artifactPath(hash) {
  if (!HEX_SHA256.test(hash)) {
    throw new HttpError(400, `invalid sha256 hash: ${hash}`);
  }
  return join(ARTIFACT_DIR, hash);
}

function hasArtifact(hash) {
  if (!HEX_SHA256.test(hash)) return false;
  try {
    return statSync(join(ARTIFACT_DIR, hash)).isFile();
  } catch {
    return false;
  }
}

function storeArtifact(expectedHash, buf) {
  const path = artifactPath(expectedHash);
  const actual = createHash("sha256").update(buf).digest("hex");
  if (actual !== expectedHash) {
    throw new HttpError(400, `sha256 mismatch: expected ${expectedHash}, got ${actual}`);
  }
  // Keep existing file untouched so mtime stays stable for spock-dst-wasm .cwasm cache.
  if (hasArtifact(expectedHash)) {
    return { hash: expectedHash, size: buf.length, existed: true };
  }
  const tmp = join(ARTIFACT_DIR, `${expectedHash}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmp, buf);
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    if (!hasArtifact(expectedHash)) throw err;
  }
  return { hash: expectedHash, size: buf.length, existed: false };
}

function safeRelPath(p) {
  if (typeof p !== "string" || p.length === 0 || p.includes("\0")) {
    throw new HttpError(400, `invalid file path: ${String(p)}`);
  }
  const stripped = p.replace(/^\.\//, "");
  const norm = normalize(stripped);
  if (norm.startsWith("/") || norm.startsWith("..") || norm.split(sep).includes("..")) {
    throw new HttpError(400, `path traversal rejected: ${p}`);
  }
  return norm;
}

function parseTarOctal(buf, start, len) {
  const slice = buf.subarray(start, start + len).toString("utf8").replace(/\0.*$/, "").trim();
  if (!slice) return 0;
  return parseInt(slice, 8) || 0;
}

/** Safe zero-dep POSIX ustar tar extractor (regular files + directories only; rejects symlinks/traversal). */
function extractTarArchive(tarPath, targetDir) {
  const buf = readFileSync(tarPath);
  let offset = 0;
  let paxPath = null;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end-of-archive.
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const typeFlag = header[156];
    const size = parseTarOctal(header, 124, 12);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;
    if (dataEnd > buf.length) {
      throw new HttpError(400, "truncated tar archive");
    }

    // PAX extended header ('x') for long filenames > 255 bytes
    if (typeFlag === 120) {
      const paxText = buf.subarray(dataStart, dataEnd).toString("utf8");
      for (const line of paxText.split("\n")) {
        const eq = line.indexOf(" path=");
        if (eq !== -1) paxPath = line.slice(eq + 6);
      }
      continue;
    }
    // GNU LongLink ('L')
    if (typeFlag === 76) {
      paxPath = buf.subarray(dataStart, dataEnd).toString("utf8").replace(/\0.*$/, "");
      continue;
    }

    const entryName = paxPath ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    paxPath = null;

    // Only allow regular files ('0' or 0) and directories ('5'); ignore symlinks/devices.
    if (typeFlag !== 0 && typeFlag !== 48 && typeFlag !== 53) {
      continue;
    }
    const cleaned = entryName.replace(/^\.?\//, "").replace(/\/+$/, "");
    if (!cleaned || cleaned === ".") continue;
    const rel = safeRelPath(cleaned);
    const dest = resolve(targetDir, rel);
    const checkRel = relative(targetDir, dest);
    if (checkRel.startsWith("..") || checkRel.startsWith("/")) {
      throw new HttpError(400, `tar entry escapes workspace: ${entryName}`);
    }
    if (typeFlag === 53) {
      mkdirSync(dest, { recursive: true });
    } else {
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, buf.subarray(dataStart, dataEnd));
    }
  }
}

function materializeWorkspace(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new HttpError(400, "files array must be non-empty");
  }
  const jobDir = join(WORK_DIR, `job-${Date.now()}-${randomBytes(6).toString("hex")}`);
  mkdirSync(jobDir, { recursive: true });
  try {
    for (const file of files) {
      const src = artifactPath(file.hash);
      if (!existsSync(src)) {
        throw new HttpError(422, `missing artifact ${file.hash} for ${file.path}`);
      }
      if (file.extract === true) {
        const targetSub =
          !file.path || file.path === "." || file.path === "./"
            ? jobDir
            : resolve(jobDir, safeRelPath(file.path));
        const checkRel = relative(jobDir, targetSub);
        if (checkRel.startsWith("..") || checkRel.startsWith("/")) {
          throw new HttpError(400, `bundle path escapes workspace: ${file.path}`);
        }
        mkdirSync(targetSub, { recursive: true });
        extractTarArchive(src, targetSub);
        continue;
      }
      const rel = safeRelPath(file.path);
      const dest = resolve(jobDir, rel);
      const checkRel = relative(jobDir, dest);
      if (checkRel.startsWith("..") || checkRel.startsWith("/")) {
        throw new HttpError(400, `path escapes workspace: ${file.path}`);
      }
      mkdirSync(dirname(dest), { recursive: true });
      try {
        linkSync(src, dest);
      } catch {
        copyFileSync(src, dest);
      }
    }
    return jobDir;
  } catch (err) {
    rmSync(jobDir, { recursive: true, force: true });
    throw err;
  }
}

function runSpock(args, cwd, signal, extraEnv = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const started = Date.now();
    const env = { ...process.env, ...extraEnv };
    // Ensure spock-dst-wasm directory is on PATH if configured via SPOCK_DST_WASM_BIN.
    if (SPOCK_DST_WASM_BIN.includes("/")) {
      const dir = dirname(SPOCK_DST_WASM_BIN);
      env.PATH = `${dir}:${env.PATH ?? ""}`;
    }
    const child = spawn(SPOCK_BIN, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (c) => stdoutChunks.push(c));
    child.stderr.on("data", (c) => stderrChunks.push(c));

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      rejectRun(new HttpError(500, `failed to spawn spock: ${err.message}`));
    });

    child.on("close", (code, sig) => {
      signal?.removeEventListener("abort", onAbort);
      resolveRun({
        exit_code: code ?? (sig ? 128 : 1),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        elapsed_ms: Date.now() - started,
        runner_id: RUNNER_ID,
      });
    });
  });
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, `payload exceeds ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const raw = await readBody(req);
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch (err) {
    throw new HttpError(400, `invalid JSON body: ${err.message}`);
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function handleTest(req, signal) {
  const body = await readJson(req);
  const {
    files,
    spec,
    test_name,
    seed_start = 0,
    seed_end = 1,
    steps,
    root,
    single_seed = false,
    snapshot_id = null,
    cwasm_snapshot_id = null,
    entry_bins = [],
    runtime_cmds = [],
    shard_timeout_ms = null,
  } = body;

  if (typeof spec !== "string" || typeof test_name !== "string") {
    throw new HttpError(400, "spec and test_name are required");
  }
  const start = Number(seed_start);
  const end = Number(seed_end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new HttpError(400, `invalid seed range [${seed_start}, ${seed_end})`);
  }

  const jobDir = materializeWorkspace(files);
  try {
    const cliArgs = ["test", safeRelPath(spec), "--local", "--json", "--filter", test_name];
    if (single_seed && end - start === 1) {
      cliArgs.push("--seed", String(start));
    } else {
      cliArgs.push("--seed-start", String(start), "--seeds", String(end - start));
    }
    if (steps !== undefined && steps !== null) {
      cliArgs.push("--steps", String(steps));
    }
    if (typeof root === "string" && root.length > 0) {
      cliArgs.push("--root", safeRelPath(root));
    }
    if (Array.isArray(entry_bins)) {
      for (const eb of entry_bins) {
        if (typeof eb === "string" && eb.includes("=")) {
          cliArgs.push("--entry-bin", eb);
        }
      }
    }
    if (Array.isArray(runtime_cmds)) {
      for (const rc of runtime_cmds) {
        if (typeof rc === "string" && rc.includes("=")) {
          cliArgs.push("--runtime-cmd", rc);
        }
      }
    }

    const extraEnv = {};
    if (typeof snapshot_id === "string" && snapshot_id.length > 0) {
      const sp = snapshotPath(snapshot_id);
      if (!existsSync(sp)) {
        throw new HttpError(422, `missing snapshot ${snapshot_id} in container cache`);
      }
      extraEnv.SPOCK_WASI_SNAPSHOT = sp;
    }
    if (typeof cwasm_snapshot_id === "string" && cwasm_snapshot_id.length > 0) {
      const cp = snapshotPath(cwasm_snapshot_id);
      if (existsSync(cp)) {
        extraEnv.SPOCK_CWASM_FILE = cp;
      }
    }

    const timeoutMs =
      typeof shard_timeout_ms === "number" && Number.isFinite(shard_timeout_ms)
        ? Math.min(3_600_000, Math.max(10_000, Math.floor(shard_timeout_ms)))
        : null;
    const effectiveSignal =
      timeoutMs !== null && typeof AbortSignal.any === "function"
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : signal;
    const res = await runSpock(cliArgs, jobDir, effectiveSignal, extraEnv);
    let results;
    try {
      results = JSON.parse(res.stdout);
    } catch {
      throw new HttpError(
        500,
        `spock test returned non-JSON output (exit ${res.exit_code}): ${res.stderr || res.stdout}`,
      );
    }
    if (!Array.isArray(results) || results.length === 0) {
      throw new HttpError(404, `test '${test_name}' not found in ${spec}`);
    }
    // Select exact test_name match when filter matches multiple names.
    const matched = results.find((r) => r.name === test_name) ?? results[0];
    return {
      result: matched,
      seed_start: start,
      seed_end: end,
      elapsed_ms: res.elapsed_ms,
      runner_id: RUNNER_ID,
      exit_code: res.exit_code,
    };
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
}

async function handleCheck(req, signal) {
  const body = await readJson(req);
  const jobDir = materializeWorkspace(body.files);
  try {
    const cliArgs = ["check", "--local"];
    if (Array.isArray(body.paths)) {
      for (const p of body.paths) {
        cliArgs.push(safeRelPath(p));
      }
    }
    if (body.model) cliArgs.push("--model", String(body.model));
    if (body.filter) cliArgs.push("--filter", String(body.filter));
    if (body.root) cliArgs.push("--root", safeRelPath(body.root));
    if (body.json) cliArgs.push("--json");
    if (body.quiet) cliArgs.push("--quiet");
    if (body.ignore_expect) cliArgs.push("--ignore-expect");
    if (body.no_cache) cliArgs.push("--no-cache");
    if (body.workers != null) cliArgs.push("--workers", String(body.workers));
    if (body.max_distinct != null) cliArgs.push("--max-distinct", String(body.max_distinct));
    if (body.symbolic) {
      cliArgs.push("--symbolic");
      if (body.depth != null) cliArgs.push("--depth", String(body.depth));
      if (body.solver) cliArgs.push("--solver", String(body.solver));
      if (body.timeout != null) cliArgs.push("--timeout", String(body.timeout));
      if (body.dump_smt) cliArgs.push("--dump-smt");
    } else {
      if (body.exact) {
        cliArgs.push("--exact");
      } else {
        if (body.no_coi) cliArgs.push("--no-coi");
        if (body.no_por) cliArgs.push("--no-por");
      }
    }
    return await runSpock(cliArgs, jobDir, signal);
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
}

async function handleProve(req, signal) {
  const body = await readJson(req);
  const jobDir = materializeWorkspace(body.files);
  try {
    const cliArgs = ["prove", "--local"];
    if (Array.isArray(body.paths)) {
      for (const p of body.paths) {
        cliArgs.push(safeRelPath(p));
      }
    }
    if (body.model) cliArgs.push("--model", String(body.model));
    if (body.filter) cliArgs.push("--filter", String(body.filter));
    if (body.root) cliArgs.push("--root", safeRelPath(body.root));
    if (body.json) cliArgs.push("--json");
    if (body.quiet) cliArgs.push("--quiet");
    if (body.ignore_expect) cliArgs.push("--ignore-expect");
    if (body.no_cache) cliArgs.push("--no-cache");
    if (body.workers != null) cliArgs.push("--workers", String(body.workers));
    if (body.solver) cliArgs.push("--solver", String(body.solver));
    if (body.timeout != null) cliArgs.push("--timeout", String(body.timeout));
    if (body.no_vacuity) cliArgs.push("--no-vacuity");
    if (body.dump_smt) cliArgs.push("--dump-smt");
    if (body.triage_depth != null) cliArgs.push("--triage-depth", String(body.triage_depth));
    return await runSpock(cliArgs, jobDir, signal);
  } finally {
    rmSync(jobDir, { recursive: true, force: true });
  }
}

export function createRunnerServer() {
  return createServer(async (req, res) => {
    const ac = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) ac.abort();
    });

    try {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = url.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && pathname === "/health") {
        return sendJson(res, 200, {
          ok: true,
          runner_id: RUNNER_ID,
          spock_version: SPOCK_VERSION,
          runtimes: RUNTIMES,
        });
      }

      if (method === "POST" && pathname === "/internal/artifacts/check") {
        const body = await readJson(req);
        const hashes = Array.isArray(body.hashes) ? body.hashes : [];
        const present = [];
        const missing = [];
        for (const h of hashes) {
          if (hasArtifact(h)) present.push(h);
          else missing.push(h);
        }
        return sendJson(res, 200, { present, missing });
      }

      const artMatch = /^\/internal\/artifacts\/([0-9a-f]{64})$/.exec(pathname);
      if (artMatch) {
        const hash = artMatch[1];
        if (method === "HEAD") {
          res.writeHead(hasArtifact(hash) ? 200 : 404);
          return res.end();
        }
        if (method === "PUT") {
          const buf = await readBody(req);
          const stored = storeArtifact(hash, buf);
          return sendJson(res, 200, stored);
        }
      }

      if (method === "POST" && pathname === "/internal/snapshots/check") {
        const body = await readJson(req);
        const ids = Array.isArray(body.ids) ? body.ids : [];
        const present = [];
        const missing = [];
        for (const id of ids) {
          if (hasSnapshot(id)) present.push(id);
          else missing.push(id);
        }
        return sendJson(res, 200, { present, missing });
      }

      if (method === "POST" && pathname === "/internal/snapshots/capture") {
        const body = await readJson(req);
        const kind = body.kind === "cwasm" ? "cwasm" : "wasi-state";
        const files =
          Array.isArray(body.files) && body.files.length > 0
            ? body.files
            : body.wasm_hash
              ? [{ path: body.wasm_path || "module.wasm", hash: body.wasm_hash }]
              : [];
        const jobDir = materializeWorkspace(files);
        const outFile = join(jobDir, kind === "cwasm" ? "out.cwasm" : "out.snap");
        try {
          const wasmRel = safeRelPath(body.wasm_path || files[0]?.path || "module.wasm");
          const wasmAbs = resolve(jobDir, wasmRel);
          const wasmArgs =
            kind === "cwasm"
              ? ["--precompile", wasmAbs, outFile]
              : [
                  "--snapshot-save",
                  wasmAbs,
                  outFile,
                  String(body.seed ?? 0),
                  String(body.steps ?? 20),
                  ...(Array.isArray(body.extra_args) ? body.extra_args.map(String) : []),
                ];
          const run = spawnSync(SPOCK_DST_WASM_BIN, wasmArgs, { encoding: "utf8", cwd: jobDir });
          if (run.status !== 0) {
            throw new HttpError(500, `spock-dst-wasm snapshot failed: ${run.stderr || run.stdout}`);
          }
          const meta = JSON.parse((run.stdout || "{}").trim());
          const bytes = readFileSync(outFile);
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": bytes.length,
            "x-spock-snapshot-meta": JSON.stringify(meta),
          });
          return res.end(bytes);
        } finally {
          rmSync(jobDir, { recursive: true, force: true });
        }
      }

      const snapMatch = /^\/internal\/snapshots\/([A-Za-z0-9._-]{1,128})$/.exec(pathname);
      if (snapMatch) {
        const id = snapMatch[1];
        if (method === "HEAD") {
          res.writeHead(hasSnapshot(id) ? 200 : 404);
          return res.end();
        }
        if (method === "PUT") {
          const buf = await readBody(req);
          return sendJson(res, 200, storeSnapshot(id, buf));
        }
      }

      if (method === "POST" && pathname === "/internal/test") {
        const out = await handleTest(req, ac.signal);
        return sendJson(res, 200, out);
      }

      if (method === "POST" && pathname === "/internal/check") {
        const out = await handleCheck(req, ac.signal);
        return sendJson(res, 200, out);
      }

      if (method === "POST" && pathname === "/internal/prove") {
        const out = await handleProve(req, ac.signal);
        return sendJson(res, 200, out);
      }

      return sendJson(res, 404, { error: `not found: ${method} ${pathname}` });
    } catch (err) {
      if (res.writableEnded) return;
      const status = err instanceof HttpError ? err.status : 500;
      return sendJson(res, status, { error: err?.message ?? String(err) });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createRunnerServer();
  server.listen(PORT, HOST, () => {
    console.log(JSON.stringify({ event: "listening", host: HOST, port: PORT, runner_id: RUNNER_ID, runtimes: RUNTIMES }));
  });
}
