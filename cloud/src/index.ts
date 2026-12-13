// Cloudflare Worker + Cloudflare Containers + KeystoneDB entrypoint for spock cloud.
//
// - Compute: Cloudflare Containers via native Durable Object API (`ctx.container`, durable-object policy).
// - Storage: KeystoneDB (`keystonedb`, self-splitting SQLite Durable Object shards) for
//   content-addressed artifacts, live job state & log streams, and device tokens.
// - Auth: Cloudflare Access RS256 JWKS verification + minted device tokens + optional static bearer.
// - Surfaces: `/v1/*` CLI API, `/admin` live dashboard + SSE log tailer, `/mcp` remote MCP server.

import { DurableObject } from "cloudflare:workers";
import { KeystoneReadCache, WorkersCacheStore } from "keystonedb/client";
import {
  Keystone,
  KeystoneOutboxDrainerDO,
  KeystoneRouterDO,
  KeystoneShardDO,
  KeystoneTable,
  type KeystoneServiceEnv,
} from "keystonedb/server";
import { TableName, type JsonValue } from "keystonedb/shared";
import { handleAdminRequest } from "./admin.ts";
import {
  AuthError,
  type AuthEnv,
  type AuthIdentity,
  authenticateRequest,
  generateDeviceToken,
  isAuthRequired,
} from "./auth.ts";
import { handleMcpRequest } from "./mcp.ts";
import {
  type ArtifactRef,
  type CloudCheckRequest,
  type CloudProveRequest,
  type CloudTestRequest,
  type CommandRunResponse,
  type ShardResponse,
  type SnapshotCaptureRequest,
  type TestShardRequest,
  aggregateTestShards,
  isSemanticFailure,
  partitionSeeds,
  sha256Hex,
} from "./protocol.ts";
import {
  type InstanceTypeName,
  type KeystoneTableLike,
  type RunnerConfig,
  SpockStorage,
  VALID_INSTANCE_TYPES,
} from "./storage.ts";

export { Keystone, KeystoneOutboxDrainerDO, KeystoneRouterDO, KeystoneShardDO };

const CONTAINER_PORT = 8080;
const DEFAULT_RUNTIMES = ["wasm", "check", "prove", "js", "python"];

function resolveInstanceType(
  raw: string | undefined,
  fallback: InstanceTypeName,
): InstanceTypeName {
  if (raw && VALID_INSTANCE_TYPES.has(raw as InstanceTypeName)) {
    return raw as InstanceTypeName;
  }
  return fallback;
}

export interface Env extends KeystoneServiceEnv, AuthEnv {
  SNAPSHOTS?: R2Bucket;
  SPOCK_RUNNER: DurableObjectNamespace<SpockRunner>;
  KEYSTONE_OUTBOX_DRAINER?: DurableObjectNamespace<KeystoneOutboxDrainerDO>;
  SPOCK_CLOUD_VERSION?: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function openStorage(env: Env, waitUntil?: (p: Promise<unknown>) => void): SpockStorage {
  const rawArtifacts = new KeystoneTable(env, TableName.parse("artifacts"));
  // Wrap immutable content-addressed artifact reads with KeystoneReadCache (L1 isolate LRU + L2 Cache API).
  const cacheApi = typeof caches !== "undefined" ? caches.default : undefined;
  const cachedArtifacts = new KeystoneReadCache(rawArtifacts, {
    ...(cacheApi
      ? {
          l2: new WorkersCacheStore({
            cache: cacheApi,
            origin: "https://spock-artifacts.internal",
          }),
        }
      : {}),
    ttlMs: 5 * 60_000,
    l1MaxEntries: 256,
    ...(waitUntil ? { waitUntil } : {}),
  });

  const artifactsAdapter: KeystoneTableLike = {
    get: (key) => cachedArtifacts.get(key),
    put: (key, value, options) => cachedArtifacts.put(key, value, options),
    rm: (key) => cachedArtifacts.rm(key),
    scan: (prefix, options) => rawArtifacts.scan(prefix, options),
    stats: () => rawArtifacts.stats(),
  };

  return new SpockStorage({
    artifacts: artifactsAdapter,
    jobs: new KeystoneTable(env, TableName.parse("jobs")),
    tokens: new KeystoneTable(env, TableName.parse("device_tokens")),
    snapshots: new KeystoneTable(env, TableName.parse("snapshots")),
    config: new KeystoneTable(env, TableName.parse("config")),
  });
}

// ---------------------------------------------------------------------------
// Container-backed SpockRunner (Durable Object with native ctx.container API)
// ---------------------------------------------------------------------------

export class SpockRunner extends DurableObject<Env> {
  private starting: Promise<void> | undefined;
  private monitoring: Promise<void> | undefined;
  private syncedHashes = new Set<string>();
  private syncedSnapshots = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        const cfg = await openStorage(env).getRunnerConfig().catch(() => null);
        await container.setInactivityTimeout(cfg?.inactivityTimeoutMs ?? 300_000);
      });
      this.observeExit();
    }
  }

  private getContainer(): Container {
    const container = this.ctx.container;
    if (!container) {
      throw new Error("ctx.container is unavailable on this Durable Object");
    }
    return container;
  }

  private observeExit(): void {
    if (this.monitoring) return;
    const container = this.getContainer();
    this.monitoring = container
      .monitor()
      .catch(() => undefined)
      .finally(() => {
        this.monitoring = undefined;
        this.syncedHashes.clear();
        this.syncedSnapshots.clear();
      });
  }

  private async ensureReady(instanceType?: string): Promise<Fetcher> {
    const cfg = await openStorage(this.env).getRunnerConfig();
    const requestedType = resolveInstanceType(instanceType, cfg.defaultInstanceType);
    this.starting ??= this.startAndWaitForPort(requestedType, cfg.inactivityTimeoutMs).finally(
      () => {
        this.starting = undefined;
      },
    );
    await this.starting;
    return this.getContainer().getTcpPort(CONTAINER_PORT);
  }

  private async startAndWaitForPort(
    instanceType: InstanceTypeName,
    timeoutMs: number,
  ): Promise<void> {
    const container = this.getContainer();
    if (!container.running) {
      this.syncedHashes.clear();
      this.syncedSnapshots.clear();
      const image = container.images.runner;
      if (!image) {
        throw new Error("container image 'runner' is not configured in cloudflare.config.ts");
      }
      container.start({
        image,
        instance: instanceType,
        enableInternet: false,
        env: {
          PORT: String(CONTAINER_PORT),
          RUNNER_ID: this.ctx.id.toString(),
        },
      });
    }
    this.observeExit();
    await container.setInactivityTimeout(timeoutMs);

    const port = container.getTcpPort(CONTAINER_PORT);
    let lastError: unknown;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await port.fetch("http://container/health", {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) return;
        lastError = new Error(`container /health returned ${response.status}`);
      } catch (err) {
        lastError = err;
      }
      await scheduler.wait(200);
    }
    throw new Error(`SpockRunner container did not become ready on port ${CONTAINER_PORT}`, {
      cause: lastError,
    });
  }

  private async syncArtifacts(port: Fetcher, files: ArtifactRef[]): Promise<void> {
    const uniqueHashes = Array.from(new Set(files.map((f) => f.hash)));
    const unchecked = uniqueHashes.filter((h) => !this.syncedHashes.has(h));
    if (unchecked.length === 0) return;

    const checkRes = await port.fetch("http://container/internal/artifacts/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hashes: unchecked }),
    });
    if (!checkRes.ok) {
      throw new Error(`container artifact check failed: ${checkRes.status}`);
    }
    const { present, missing } = (await checkRes.json()) as {
      present: string[];
      missing: string[];
    };
    for (const h of present) this.syncedHashes.add(h);
    if (missing.length === 0) return;

    const storage = openStorage(this.env, (p) => this.ctx.waitUntil(p));
    await Promise.all(
      missing.map(async (hash) => {
        const blob = await storage.getArtifact(hash);
        if (!blob) {
          throw new Error(`artifact ${hash} not found in KeystoneDB`);
        }
        const putRes = await port.fetch(`http://container/internal/artifacts/${hash}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: blob,
        });
        if (!putRes.ok) {
          const text = await putRes.text();
          throw new Error(
            `failed syncing artifact ${hash} to container: ${putRes.status} ${text}`,
          );
        }
        this.syncedHashes.add(hash);
      }),
    );
  }

  private async syncSnapshots(port: Fetcher, ids: readonly string[]): Promise<void> {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    const unchecked = unique.filter((id) => !this.syncedSnapshots.has(id));
    if (unchecked.length === 0) return;

    const checkRes = await port.fetch("http://container/internal/snapshots/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: unchecked }),
    });
    if (!checkRes.ok) {
      throw new Error(`container snapshot check failed: ${checkRes.status}`);
    }
    const { present, missing } = (await checkRes.json()) as {
      present: string[];
      missing: string[];
    };
    for (const id of present) this.syncedSnapshots.add(id);
    if (missing.length === 0) return;

    if (!this.env.SNAPSHOTS) {
      throw new Error("SNAPSHOTS R2 bucket is not bound");
    }
    const storage = openStorage(this.env, (p) => this.ctx.waitUntil(p));
    await Promise.all(
      missing.map(async (id) => {
        const meta = await storage.getSnapshotMeta(id);
        if (!meta) throw new Error(`snapshot ${id} not found in KeystoneDB`);
        const obj = await this.env.SNAPSHOTS!.get(meta.r2Key);
        if (!obj) throw new Error(`snapshot blob ${meta.r2Key} not found in R2`);
        const putRes = await port.fetch(`http://container/internal/snapshots/${id}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: await obj.arrayBuffer(),
        });
        if (!putRes.ok) {
          throw new Error(`failed syncing snapshot ${id} to container: ${putRes.status}`);
        }
        this.syncedSnapshots.add(id);
      }),
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/health") {
        const port = await this.ensureReady();
        return await port.fetch("http://container/health");
      }

      if (request.method === "POST" && url.pathname === "/internal/snapshots/capture") {
        const body = (await request.json()) as SnapshotCaptureRequest;
        const port = await this.ensureReady(body.instance_type);
        await this.syncArtifacts(port, body.files);
        return await port.fetch("http://container/internal/snapshots/capture", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      }

      if (request.method === "POST" && url.pathname === "/internal/test") {
        const body = (await request.json()) as TestShardRequest;
        const port = await this.ensureReady(body.instance_type);
        await this.syncArtifacts(port, body.files);
        const snapIds = [body.snapshot_id, body.cwasm_snapshot_id].filter(
          (s): s is string => typeof s === "string" && s.length > 0,
        );
        if (snapIds.length > 0) {
          await this.syncSnapshots(port, snapIds);
        }
        return await port.fetch("http://container/internal/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      }

      if (request.method === "POST" && url.pathname === "/internal/check") {
        const body = (await request.json()) as CloudCheckRequest;
        const port = await this.ensureReady(body.instance_type);
        await this.syncArtifacts(port, body.files);
        return await port.fetch("http://container/internal/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      }

      if (request.method === "POST" && url.pathname === "/internal/prove") {
        const body = (await request.json()) as CloudProveRequest;
        const port = await this.ensureReady(body.instance_type);
        await this.syncArtifacts(port, body.files);
        return await port.fetch("http://container/internal/prove", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: request.signal,
        });
      }

      return jsonResponse({ error: `unknown runner route: ${url.pathname}` }, 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return jsonResponse({ error: msg }, 502);
    }
  }
}

// ---------------------------------------------------------------------------
// Main Worker HTTP router
// ---------------------------------------------------------------------------

async function handleArtifactsUpload(request: Request, storage: SpockStorage): Promise<Response> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

  // Raw binary upload (fast path for .wasm modules).
  if (contentType.startsWith("application/octet-stream")) {
    const bytes = await request.arrayBuffer();
    const actualHash = await sha256Hex(bytes);
    const claimedHash = request.headers.get("x-spock-hash")?.trim().toLowerCase();
    if (claimedHash && claimedHash !== actualHash) {
      return jsonResponse(
        { error: `sha256 mismatch: header=${claimedHash} actual=${actualHash}` },
        400,
      );
    }
    const kind = request.headers.get("x-spock-kind") ?? "file";
    const name = request.headers.get("x-spock-name") ?? actualHash;
    const saved = await storage.putArtifact(actualHash, kind, name, bytes);
    return jsonResponse(saved, 200);
  }

  // JSON check or batch upload.
  const body = (await request.json()) as {
    check?: string[];
    hashes?: string[];
    artifacts?: Array<{
      hash?: string;
      name?: string;
      kind?: string;
      content_base64: string;
    }>;
  };

  if (Array.isArray(body.check) || Array.isArray(body.hashes)) {
    const hashes = body.check ?? body.hashes ?? [];
    const status = await storage.checkArtifacts(hashes);
    return jsonResponse(status, 200);
  }

  if (Array.isArray(body.artifacts)) {
    const stored = [];
    for (const item of body.artifacts) {
      const bytes = decodeBase64(item.content_base64);
      const actualHash = await sha256Hex(bytes);
      if (item.hash && item.hash.toLowerCase() !== actualHash) {
        return jsonResponse(
          {
            error: `sha256 mismatch for ${item.name ?? "artifact"}: claimed=${item.hash} actual=${actualHash}`,
          },
          400,
        );
      }
      const saved = await storage.putArtifact(
        actualHash,
        item.kind ?? "file",
        item.name ?? actualHash,
        bytes,
      );
      stored.push(saved);
    }
    return jsonResponse({ stored }, 200);
  }

  return jsonResponse(
    { error: "expected application/octet-stream or JSON { check } / { artifacts }" },
    400,
  );
}

async function handleTestFanout(
  request: Request,
  env: Env,
  storage: SpockStorage,
  identity: AuthIdentity,
): Promise<Response> {
  const started = Date.now();
  const body = (await request.json()) as CloudTestRequest;

  if (!Array.isArray(body.files) || body.files.length === 0) {
    return jsonResponse({ error: "files must be a non-empty array" }, 400);
  }
  if (!body.spec || !body.test_name) {
    return jsonResponse({ error: "spec and test_name are required" }, 400);
  }

  const seedStart = body.seed_start ?? 0;
  const seedEnd = body.seed_end;
  if (
    !Number.isInteger(seedStart) ||
    !Number.isInteger(seedEnd) ||
    seedStart < 0 ||
    seedEnd <= seedStart
  ) {
    return jsonResponse({ error: `invalid seed range [${seedStart}, ${seedEnd})` }, 400);
  }

  const { missing } = await storage.checkArtifacts(body.files.map((f) => f.hash));
  if (missing.length > 0) {
    return jsonResponse({ error: "missing artifacts", missing }, 422);
  }

  const runnerCfg = await storage.getRunnerConfig();
  const requestedShards = body.shards ?? runnerCfg.defaultShards;
  const shards = partitionSeeds(seedStart, seedEnd, requestedShards, runnerCfg.maxInstances);
  const stopOnFail = body.stop_on_fail !== false;

  // Auto-attach cached precompiled .cwasm snapshot from R2 when running a .wasm target.
  const wasmFile = body.files.find((f) => f.path.endsWith(".wasm"));
  const cwasmSnap = wasmFile ? await storage.findCwasmSnapshot(wasmFile.hash) : null;

  const jobId = crypto.randomUUID();
  await storage.createJob({
    id: jobId,
    kind: "test",
    spec: body.spec,
    testName: body.test_name,
    user: identity.user,
    shardsRequested: shards.length,
  });

  const controller = new AbortController();
  let stoppedEarly = false;
  const completed: ShardResponse[] = [];
  const errors: string[] = [];

  await Promise.all(
    shards.map(async (shard) => {
      const runnerName = `runner-${shard.index}`;
      const stub = env.SPOCK_RUNNER.getByName(runnerName);
      const shardReq: TestShardRequest = {
        files: body.files,
        spec: body.spec,
        test_name: body.test_name,
        seed_start: shard.seed_start,
        seed_end: shard.seed_end,
        steps: body.steps,
        root: body.root,
        single_seed: body.single_seed,
        instance_type: body.instance_type,
        snapshot_id: body.snapshot_id ?? null,
        cwasm_snapshot_id: cwasmSnap?.id ?? null,
      };
      await storage.appendLog(
        jobId,
        "info",
        runnerName,
        `dispatching seeds [${shard.seed_start}..${shard.seed_end})`,
      );
      try {
        const res = await stub.fetch("http://runner/internal/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(shardReq),
          signal: controller.signal,
        });
        if (!res.ok) {
          const text = await res.text();
          const msg = `shard ${shard.index} [${shard.seed_start}..${shard.seed_end}): HTTP ${res.status}: ${text}`;
          errors.push(msg);
          await storage.appendLog(jobId, "error", runnerName, msg);
          return;
        }
        const data = (await res.json()) as ShardResponse;
        completed.push(data);
        await storage.appendLog(
          jobId,
          data.result.passed ? "info" : "warn",
          runnerName,
          `finished [${shard.seed_start}..${shard.seed_end}) in ${data.elapsed_ms}ms: actual=${data.result.actual}${data.result.failed_seed !== null ? ` failed_seed=${data.result.failed_seed}` : ""}`,
        );
        await storage.updateJobProgress(jobId, {
          shardsCompleted: completed.length,
          runnerIds: completed.map((c) => c.runner_id),
        });
        if (stopOnFail && isSemanticFailure(data.result)) {
          stoppedEarly = true;
          controller.abort();
        }
      } catch (err) {
        if (controller.signal.aborted && stoppedEarly) {
          await storage.appendLog(
            jobId,
            "info",
            runnerName,
            `aborted early after failing seed found on another shard`,
          );
          return;
        }
        const msg = `shard ${shard.index}: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(msg);
        await storage.appendLog(jobId, "error", runnerName, msg);
      }
    }),
  );

  const wallMs = Date.now() - started;
  if (completed.length === 0) {
    const errText = errors.join("; ") || "all test shards failed";
    await storage.finishJob(jobId, {
      status: "error",
      shardsCompleted: 0,
      wallMs,
      runnerIds: [],
      summary: errText,
    });
    return jsonResponse({ error: errText, job_id: jobId }, 502);
  }

  const hasSemantic = completed.some((s) => isSemanticFailure(s.result));
  if (!hasSemantic && errors.length > 0) {
    const errText = errors.join("; ");
    await storage.finishJob(jobId, {
      status: "error",
      shardsCompleted: completed.length,
      wallMs,
      runnerIds: completed.map((c) => c.runner_id),
      summary: errText,
    });
    return jsonResponse({ error: errText, job_id: jobId }, 502);
  }

  const aggregated = aggregateTestShards(body, completed, shards.length, stoppedEarly, wallMs);
  await storage.finishJob(jobId, {
    status: aggregated.result.passed ? "passed" : "failed",
    shardsCompleted: completed.length,
    wallMs,
    runnerIds: aggregated.cloud.runner_ids,
    failedSeed: aggregated.result.failed_seed,
    summary: `${aggregated.result.actual} (${aggregated.result.seeds_run} seeds, actions ${aggregated.result.actions_covered}/${aggregated.result.actions_total})`,
    output: aggregated.result as unknown as JsonValue,
  });

  return jsonResponse({ ...aggregated, job_id: jobId }, 200);
}

async function runSingleRunnerCommand(
  body: CloudCheckRequest | CloudProveRequest,
  env: Env,
  storage: SpockStorage,
  identity: AuthIdentity,
  kind: "check" | "prove",
): Promise<{ status: number; jobId?: string; body: unknown }> {
  if (!Array.isArray(body.files) || body.files.length === 0) {
    return { status: 400, body: { error: "files must be a non-empty array" } };
  }
  const { missing } = await storage.checkArtifacts(body.files.map((f) => f.hash));
  if (missing.length > 0) {
    return { status: 422, body: { error: "missing artifacts", missing } };
  }

  const started = Date.now();
  const runnerCfg = await storage.getRunnerConfig();
  const poolWidth =
    runnerCfg.maxInstances !== null ? Math.max(1, Math.min(4, runnerCfg.maxInstances)) : 4;
  const slot = parseInt(body.files[0].hash.slice(0, 8), 16) % poolWidth;
  const runnerName = `${kind}-${slot}`;
  const specLabel = (body.paths && body.paths[0]) || body.files[0].path;

  const jobId = crypto.randomUUID();
  await storage.createJob({
    id: jobId,
    kind,
    spec: specLabel,
    user: identity.user,
    shardsRequested: 1,
  });
  await storage.appendLog(jobId, "info", runnerName, `running spock ${kind} on ${specLabel}`);

  const stub = env.SPOCK_RUNNER.getByName(runnerName);
  const res = await stub.fetch(`http://runner/internal/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const wallMs = Date.now() - started;

  if (!res.ok) {
    const text = await res.text();
    const msg = `runner ${kind} failed (${res.status}): ${text}`;
    await storage.finishJob(jobId, {
      status: "error",
      shardsCompleted: 0,
      wallMs,
      runnerIds: [runnerName],
      summary: msg,
    });
    return { status: 502, jobId, body: { error: msg, job_id: jobId } };
  }

  const result = (await res.json()) as CommandRunResponse;
  if (result.stdout.trim()) {
    await storage.appendLog(jobId, "info", result.runner_id, result.stdout.trim().slice(0, 4000));
  }
  if (result.stderr.trim()) {
    await storage.appendLog(jobId, "warn", result.runner_id, result.stderr.trim().slice(0, 4000));
  }
  await storage.finishJob(jobId, {
    status: result.exit_code === 0 ? "passed" : "failed",
    shardsCompleted: 1,
    wallMs,
    runnerIds: [result.runner_id],
    summary: `exit_code=${result.exit_code}`,
    output: result as unknown as JsonValue,
  });

  return { status: 200, jobId, body: { ...result, job_id: jobId } };
}

function buildHealthPayload(
  env: Env,
  authRequired: boolean,
  identity: AuthIdentity | null,
  runnerCfg: RunnerConfig,
): Record<string, unknown> {
  return {
    ok: true,
    service: "spock-cloud",
    version: env.SPOCK_CLOUD_VERSION ?? "0.17.0",
    protocol_version: 1,
    storage: "keystonedb",
    runtimes: DEFAULT_RUNTIMES,
    auth_required: authRequired,
    authenticated: identity !== null,
    ...(identity ? { auth_mode: identity.authMode, user: identity.user } : {}),
    admin_url: "/admin",
    mcp_url: "/mcp",
    container_pool: {
      max_instances: runnerCfg.maxInstances,
      default_instance_type: runnerCfg.defaultInstanceType,
      default_shards: runnerCfg.defaultShards,
      scheduling_policy: "durable-object",
      inactivity_timeout_ms: runnerCfg.inactivityTimeoutMs,
    },
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;
    const storage = openStorage(env, (p) => ctx.waitUntil(p));
    const authRequired = isAuthRequired(env, url);

    // Public health probe (still validates credentials if supplied).
    if (method === "GET" && pathname === "/health") {
      const runnerCfg = await storage.getRunnerConfig();
      const hasAnyCred =
        Boolean(ctx.access) ||
        request.headers.has("authorization") ||
        request.headers.has("cf-access-jwt-assertion") ||
        request.headers.has("cf-access-token");
      try {
        const identity = await authenticateRequest(request, env, url, storage, ctx.access);
        return jsonResponse(buildHealthPayload(env, authRequired, identity, runnerCfg), 200);
      } catch (err) {
        if (hasAnyCred && err instanceof AuthError) {
          return jsonResponse({ ok: false, error: err.message }, err.status);
        }
        return jsonResponse(buildHealthPayload(env, authRequired, null, runnerCfg), 200);
      }
    }

    // All remaining routes (/v1/*, /admin*, /, /mcp) require valid authentication.
    let identity: AuthIdentity;
    try {
      identity = await authenticateRequest(request, env, url, storage, ctx.access);
    } catch (err) {
      if (err instanceof AuthError) {
        return jsonResponse({ error: err.message }, err.status);
      }
      return jsonResponse({ error: "authentication failed" }, 401);
    }

    // Device login: exchanges Cloudflare Access JWT (or bearer/local-dev) for a scoped device token.
    if (method === "POST" && pathname === "/v1/auth/login") {
      let deviceName = "cli";
      try {
        const parsed = (await request.json()) as { device_name?: string };
        if (typeof parsed.device_name === "string" && parsed.device_name.trim()) {
          deviceName = parsed.device_name.trim().slice(0, 64);
        }
      } catch {
        // optional body
      }
      const token = generateDeviceToken();
      const tokenHash = await sha256Hex(new TextEncoder().encode(token));
      await storage.saveDeviceToken(tokenHash, {
        id: crypto.randomUUID(),
        user: identity.user,
        ...(identity.email ? { email: identity.email } : {}),
        deviceName,
        createdAt: Date.now(),
        revoked: false,
      });
      const runnerCfg = await storage.getRunnerConfig();
      return jsonResponse({
        token,
        user: identity.user,
        ...(identity.email ? { email: identity.email } : {}),
        auth_mode: identity.authMode,
        health: buildHealthPayload(env, authRequired, identity, runnerCfg),
      });
    }

    // Live KeystoneDB-backed runner configuration (limits, shards, instance type, inactivity timeout).
    if (method === "GET" && pathname === "/v1/config") {
      const config = await storage.getRunnerConfig();
      return jsonResponse({ config });
    }
    if (method === "PUT" && pathname === "/v1/config") {
      let body: {
        maxInstances?: number | null;
        defaultShards?: number;
        defaultInstanceType?: string;
        inactivityTimeoutMs?: number;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "invalid JSON body" }, 400);
      }
      try {
        const config = await storage.updateRunnerConfig(body, identity.user);
        return jsonResponse({ config });
      } catch (err) {
        return jsonResponse(
          { error: err instanceof Error ? err.message : String(err) },
          400,
        );
      }
    }

    // Admin panel UI + JSON/SSE log tailing API.
    const adminRes = await handleAdminRequest(request, url, {
      storage,
      version: env.SPOCK_CLOUD_VERSION ?? "0.17.0",
      runtimes: DEFAULT_RUNTIMES,
      user: identity.user,
    });
    if (adminRes) return adminRes;

    // Remote Streamable HTTP MCP server.
    if (pathname === "/mcp" || pathname === "/mcp/") {
      return handleMcpRequest(request, {
        storage,
        version: env.SPOCK_CLOUD_VERSION ?? "0.17.0",
        runtimes: DEFAULT_RUNTIMES,
        user: identity.user,
        runInlineCommand: async (kind, input) => {
          const reqBody =
            kind === "check"
              ? ({
                  files: [{ path: input.filename, hash: input.hash }],
                  paths: [input.filename],
                  model: input.model,
                  symbolic: input.symbolic,
                  json: input.json,
                } satisfies CloudCheckRequest)
              : ({
                  files: [{ path: input.filename, hash: input.hash }],
                  paths: [input.filename],
                  model: input.model,
                  solver: input.solver,
                  timeout: input.timeout,
                  json: input.json,
                } satisfies CloudProveRequest);
          const out = await runSingleRunnerCommand(reqBody, env, storage, identity, kind);
          if (out.status !== 200) {
            throw new Error(JSON.stringify(out.body));
          }
          return {
            jobId: out.jobId ?? "unknown",
            response: out.body as CommandRunResponse,
          };
        },
      });
    }

    // Core /v1/* API.
    if (method === "POST" && pathname === "/v1/artifacts/check") {
      const body = (await request.json()) as { hashes?: string[] };
      const status = await storage.checkArtifacts(Array.isArray(body.hashes) ? body.hashes : []);
      return jsonResponse(status, 200);
    }

    if (method === "POST" && pathname === "/v1/artifacts") {
      return handleArtifactsUpload(request, storage);
    }

    const headMatch = /^\/v1\/artifacts\/([0-9a-f]{64})$/.exec(pathname);
    if (headMatch && method === "HEAD") {
      const exists = await storage.hasArtifact(headMatch[1]);
      return new Response(null, { status: exists ? 200 : 404 });
    }

    // DST WASI snapshots backed by R2 blobs + KeystoneDB metadata index.
    if (method === "GET" && pathname === "/v1/snapshots") {
      const wasmHash = url.searchParams.get("wasm_hash") ?? undefined;
      const kindRaw = url.searchParams.get("kind");
      const kind = kindRaw === "cwasm" || kindRaw === "wasi-state" ? kindRaw : undefined;
      const snapshots = await storage.listSnapshots({ wasmHash, kind, limit: 100 });
      return jsonResponse({ snapshots }, 200);
    }

    if (method === "POST" && pathname === "/v1/snapshots") {
      if (!env.SNAPSHOTS) {
        return jsonResponse({ error: "SNAPSHOTS R2 bucket not configured" }, 503);
      }
      const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.startsWith("application/octet-stream")) {
        const bytes = await request.arrayBuffer();
        const id = request.headers.get("x-spock-snapshot-id")?.trim() || crypto.randomUUID();
        const kind =
          request.headers.get("x-spock-snapshot-kind") === "cwasm" ? "cwasm" : "wasi-state";
        const wasmHash = request.headers.get("x-spock-wasm-hash")?.trim() || (await sha256Hex(bytes));
        const r2Key = `snapshots/${kind}/${id}`;
        await env.SNAPSHOTS.put(r2Key, bytes);
        const rec = {
          id,
          kind: kind as "cwasm" | "wasi-state",
          wasmHash,
          r2Key,
          size: bytes.byteLength,
          ...(request.headers.get("x-spock-label")
            ? { label: request.headers.get("x-spock-label")! }
            : {}),
          user: identity.user,
          createdAt: Date.now(),
        };
        await storage.saveSnapshotMeta(rec);
        return jsonResponse({ snapshot: rec }, 200);
      }

      // Capture a WASI snapshot or .cwasm precompile inside a container and persist to R2.
      const body = (await request.json()) as SnapshotCaptureRequest;
      if (!Array.isArray(body.files) || body.files.length === 0 || !body.wasm_path || !body.wasm_hash) {
        return jsonResponse({ error: "files, wasm_path, and wasm_hash are required" }, 400);
      }
      const { missing } = await storage.checkArtifacts(body.files.map((f) => f.hash));
      if (missing.length > 0) {
        return jsonResponse({ error: "missing artifacts", missing }, 422);
      }
      const kind = body.kind === "cwasm" ? "cwasm" : "wasi-state";
      const stub = env.SPOCK_RUNNER.getByName("snapshot-0");
      const capRes = await stub.fetch("http://runner/internal/snapshots/capture", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!capRes.ok) {
        return jsonResponse({ error: await capRes.text() }, 502);
      }
      const metaHeader = capRes.headers.get("x-spock-snapshot-meta");
      const capMeta = metaHeader ? (JSON.parse(metaHeader) as Record<string, unknown>) : {};
      const bytes = await capRes.arrayBuffer();
      const id = kind === "cwasm" ? `cwasm-${body.wasm_hash.slice(0, 16)}` : crypto.randomUUID();
      const r2Key = `snapshots/${kind}/${id}`;
      await env.SNAPSHOTS.put(r2Key, bytes);
      const rec = {
        id,
        kind: kind as "cwasm" | "wasi-state",
        wasmHash: body.wasm_hash,
        r2Key,
        size: bytes.byteLength,
        ...(typeof capMeta.seed === "number" ? { seed: capMeta.seed } : {}),
        ...(typeof capMeta.steps === "number" ? { steps: capMeta.steps } : {}),
        ...(typeof capMeta.virtual_ns === "number" ? { virtualNs: capMeta.virtual_ns } : {}),
        ...(typeof capMeta.memory_bytes === "number" ? { memoryBytes: capMeta.memory_bytes } : {}),
        ...(body.label ? { label: body.label } : {}),
        user: identity.user,
        createdAt: Date.now(),
      };
      await storage.saveSnapshotMeta(rec);
      return jsonResponse({ snapshot: rec }, 200);
    }

    const snapGetMatch = /^\/v1\/snapshots\/([A-Za-z0-9._-]{1,128})$/.exec(pathname);
    if (snapGetMatch && method === "GET") {
      const meta = await storage.getSnapshotMeta(snapGetMatch[1]);
      if (!meta) return jsonResponse({ error: "snapshot not found" }, 404);
      if (url.searchParams.get("meta") === "1") {
        return jsonResponse({ snapshot: meta }, 200);
      }
      if (!env.SNAPSHOTS) {
        return jsonResponse({ error: "SNAPSHOTS R2 bucket not configured" }, 503);
      }
      const obj = await env.SNAPSHOTS.get(meta.r2Key);
      if (!obj) return jsonResponse({ error: "snapshot blob missing in R2" }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "x-spock-snapshot-meta": JSON.stringify(meta),
        },
      });
    }

    if (method === "POST" && pathname === "/v1/test") {
      return handleTestFanout(request, env, storage, identity);
    }

    if (method === "POST" && pathname === "/v1/check") {
      const body = (await request.json()) as CloudCheckRequest;
      const out = await runSingleRunnerCommand(body, env, storage, identity, "check");
      return jsonResponse(out.body, out.status);
    }

    if (method === "POST" && pathname === "/v1/prove") {
      const body = (await request.json()) as CloudProveRequest;
      const out = await runSingleRunnerCommand(body, env, storage, identity, "prove");
      return jsonResponse(out.body, out.status);
    }

    return jsonResponse({ error: `not found: ${method} ${pathname}` }, 404);
  },
} satisfies ExportedHandler<Env>;
