// Cloudflare Worker + Cloudflare Containers + KeystoneDB + Hono + WebSockets entrypoint.
//
// - Routing: Hono (`/health`, `/ws`, `/api/*`, `/v1/*`, `/mcp`, SPA static assets fallback).
// - Real-time: `EventHub` Hibernatable WebSocket Durable Object pushing live job/log/config/snapshot events.
// - Compute: Cloudflare Containers via native Durable Object API (`ctx.container`, durable-object policy).
// - Storage: KeystoneDB (artifacts, jobs/logs, device tokens, snapshots metadata, live runner config) + R2 snapshots.
// - Auth: Default Cloudflare Access (`ctx.access` + auto-discovered JWKS JWT verification) + KeystoneDB device tokens.

import { DurableObject } from "cloudflare:workers";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { KeystoneReadCache } from "keystonedb/client";
import {
  Keystone,
  KeystoneOutboxDrainerDO,
  KeystoneRouterDO,
  KeystoneShardDO,
  KeystoneTable,
  type KeystoneServiceEnv,
} from "keystonedb/server";
import { TableName, type JsonValue } from "keystonedb/shared";
import {
  AuthError,
  type AuthEnv,
  type AuthIdentity,
  authenticateRequest,
  generateDeviceToken,
  isAuthRequired,
} from "./auth.ts";
import { type CloudEvent, EventHub } from "./events.ts";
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
  parseInstanceTypeOrThrow,
  partitionSeeds,
  resolveShardPoolTag,
  sha256Hex,
} from "./protocol.ts";
import {
  type InstanceTypeName,
  type KeystoneTableLike,
  type RunnerConfig,
  SpockStorage,
  VALID_INSTANCE_TYPES,
} from "./storage.ts";

export { EventHub, Keystone, KeystoneOutboxDrainerDO, KeystoneRouterDO, KeystoneShardDO };

const CONTAINER_PORT = 8080;
const DEFAULT_RUNTIMES = ["wasm", "check", "prove", "js", "python"];
const R2_ARTIFACT_THRESHOLD_BYTES = 1024 * 1024; // Store artifacts > 1 MiB in R2 (streamed, zero DO RAM spike).
const MAX_ARTIFACT_BYTES = 128 * 1024 * 1024; // 128 MiB hard per-artifact ceiling (fits Ruby/CPython + rootfs).
const DEFAULT_ARTIFACT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14-day metadata TTL / R2 lifecycle alignment.
const DEFAULT_SHARD_TIMEOUT_MS = 15 * 60 * 1000; // 15-minute bounded per-shard timeout.
const MAX_SHARD_TIMEOUT_MS = 60 * 60 * 1000; // 60-minute max per-shard timeout.
const MAX_SEEDS_PER_REQUEST = 1_000_000;
const MAX_SHARDS_PER_REQUEST = 64;

// In-isolate active job AbortControllers so POST /v1/jobs/:id/cancel aborts in-flight shard fetches immediately.
const activeJobControllers = new Map<string, AbortController>();

export interface Env extends KeystoneServiceEnv, AuthEnv {
  ASSETS?: Fetcher;
  SNAPSHOTS?: R2Bucket;
  SPOCK_RUNNER: DurableObjectNamespace<SpockRunner>;
  EVENT_HUB: DurableObjectNamespace<EventHub>;
  KEYSTONE_OUTBOX_DRAINER?: DurableObjectNamespace<KeystoneOutboxDrainerDO>;
  SPOCK_CLOUD_VERSION?: string;
}

type AppVariables = {
  identity: AuthIdentity;
  storage: SpockStorage;
  publish: (event: CloudEvent) => void;
};

type AppEnv = { Bindings: Env; Variables: AppVariables };
type AppContext = Context<AppEnv>;

function openStorage(env: Env, waitUntil?: (p: Promise<unknown>) => void): SpockStorage {
  const rawArtifacts = new KeystoneTable(env, TableName.parse("artifacts"));
  // Use in-isolate L1 LRU read-through cache for immutable content-addressed artifacts.
  // (Avoids Workers Cache API L2 synthetic-origin errors on `caches.default.delete()`.)
  const cachedArtifacts = new KeystoneReadCache(rawArtifacts, {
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

function makePublisher(
  env: Env,
  waitUntil?: (p: Promise<unknown>) => void,
): (event: CloudEvent) => void {
  return (event: CloudEvent) => {
    if (!env.EVENT_HUB) return;
    const p = env.EVENT_HUB
      .getByName("global")
      .fetch("http://hub/broadcast", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
      })
      .catch(() => undefined);
    if (waitUntil) waitUntil(p);
  };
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
    const requestedType = parseInstanceTypeOrThrow(
      instanceType,
      cfg.defaultInstanceType,
      VALID_INSTANCE_TYPES,
    );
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
        const meta = await storage.getArtifactMeta(hash);
        if (!meta) {
          throw new Error(`artifact ${hash} missing from KeystoneDB`);
        }
        let putRes: Response;
        if (meta.storage === "r2" && meta.r2Key) {
          if (!this.env.SNAPSHOTS) {
            throw new Error(`SNAPSHOTS R2 bucket is not bound for R2 artifact ${hash}`);
          }
          const obj = await this.env.SNAPSHOTS.get(meta.r2Key);
          if (!obj) {
            throw new Error(`artifact ${hash} missing from R2 (${meta.r2Key})`);
          }
          // Stream directly from R2 to the container HTTP port (zero DO memory buffering).
          putRes = await port.fetch(`http://container/internal/artifacts/${hash}`, {
            method: "PUT",
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(obj.size),
            },
            body: obj.body,
          });
        } else {
          const bytes = await storage.getArtifact(hash);
          if (!bytes) {
            throw new Error(`artifact ${hash} missing from KeystoneDB`);
          }
          putRes = await port.fetch(`http://container/internal/artifacts/${hash}`, {
            method: "PUT",
            headers: { "content-type": "application/octet-stream" },
            body: bytes,
          });
        }
        if (!putRes.ok) {
          const text = await putRes.text();
          throw new Error(`failed pushing artifact ${hash} to container: ${putRes.status} ${text}`);
        }
        this.syncedHashes.add(hash);
      }),
    );
  }

  private async syncSnapshots(port: Fetcher, snapshotIds: string[]): Promise<void> {
    const unique = Array.from(new Set(snapshotIds.filter(Boolean)));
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
      throw new Error("SNAPSHOTS R2 bucket binding is not configured");
    }
    const storage = openStorage(this.env, (p) => this.ctx.waitUntil(p));
    await Promise.all(
      missing.map(async (id) => {
        const meta = await storage.getSnapshotMeta(id);
        const r2Key = meta?.r2Key ?? `snapshots/${id}`;
        const obj = await this.env.SNAPSHOTS!.get(r2Key);
        if (!obj) {
          throw new Error(`snapshot ${id} missing from R2 (${r2Key})`);
        }
        // Stream directly from R2 to container (supports large .cwasm & memory snapshots without DO OOM).
        const putRes = await port.fetch(`http://container/internal/snapshots/${id}`, {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(obj.size),
          },
          body: obj.body,
        });
        if (!putRes.ok) {
          const text = await putRes.text();
          throw new Error(`failed pushing snapshot ${id} to container: ${putRes.status} ${text}`);
        }
        this.syncedSnapshots.add(id);
      }),
    );
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/internal/health") {
        const port = await this.ensureReady();
        return port.fetch("http://container/health");
      }

      if (request.method === "POST" && url.pathname === "/internal/test") {
        const payload = (await request.json()) as TestShardRequest & { instance_type?: string };
        const port = await this.ensureReady(payload.instance_type);
        await this.syncArtifacts(port, payload.files);
        const snapIds = [payload.snapshot_id, payload.cwasm_snapshot_id].filter(
          (v): v is string => typeof v === "string" && v.length > 0,
        );
        if (snapIds.length > 0) {
          await this.syncSnapshots(port, snapIds);
        }
        return port.fetch("http://container/internal/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      }

      if (request.method === "POST" && url.pathname === "/internal/snapshots/capture") {
        const payload = (await request.json()) as SnapshotCaptureRequest & {
          instance_type?: string;
        };
        const port = await this.ensureReady(payload.instance_type);
        const files: ArtifactRef[] =
          Array.isArray(payload.files) && payload.files.length > 0
            ? payload.files
            : [{ path: payload.wasm_path || "module.wasm", hash: payload.wasm_hash }];
        if (!files.some((f) => f.hash === payload.wasm_hash)) {
          files.unshift({ path: payload.wasm_path || "module.wasm", hash: payload.wasm_hash });
        }
        await this.syncArtifacts(port, files);
        const normalized = {
          ...payload,
          files,
          wasm_path: payload.wasm_path || files[0].path,
        };
        return port.fetch("http://container/internal/snapshots/capture", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(normalized),
        });
      }

      if (
        request.method === "POST" &&
        (url.pathname === "/internal/check" || url.pathname === "/internal/prove")
      ) {
        const payload = (await request.json()) as (CloudCheckRequest | CloudProveRequest) & {
          instance_type?: string;
        };
        const port = await this.ensureReady(payload.instance_type);
        await this.syncArtifacts(port, payload.files);
        return port.fetch(`http://container${url.pathname}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
      }

      return new Response(JSON.stringify({ error: "not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const cause =
        err instanceof Error && err.cause
          ? err.cause instanceof Error
            ? err.cause.message
            : String(err.cause)
          : undefined;
      return new Response(
        JSON.stringify({ error: cause ? `${msg}: ${cause}` : msg }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Job orchestration helpers (with real-time EventHub broadcasts)
// ---------------------------------------------------------------------------

async function appendAndBroadcastLog(
  storage: SpockStorage,
  publish: (ev: CloudEvent) => void,
  jobId: string,
  level: "info" | "warn" | "error",
  runnerId: string,
  message: string,
): Promise<void> {
  const entry = await storage.appendLog(jobId, level, runnerId, message);
  publish({ type: "job:log", jobId, entry });
}

async function runCommandInContainer(
  kind: "check" | "prove",
  body: CloudCheckRequest | CloudProveRequest,
  env: Env,
  storage: SpockStorage,
  identity: AuthIdentity,
  publish: (ev: CloudEvent) => void,
): Promise<{ status: number; jobId?: string; body: Record<string, unknown> }> {
  if (!Array.isArray(body.files) || body.files.length === 0) {
    return { status: 400, body: { error: "files must be a non-empty array" } };
  }
  const { missing } = await storage.checkArtifacts(body.files.map((f) => f.hash));
  if (missing.length > 0) {
    return { status: 422, body: { error: "missing artifacts", missing } };
  }

  const started = Date.now();
  const runnerCfg = await storage.getRunnerConfig();
  let effectiveInstanceType: InstanceTypeName;
  try {
    effectiveInstanceType = parseInstanceTypeOrThrow(
      body.instance_type,
      runnerCfg.defaultInstanceType,
      VALID_INSTANCE_TYPES,
    );
  } catch (err) {
    return { status: 400, body: { error: err instanceof Error ? err.message : String(err) } };
  }
  const poolWidth =
    runnerCfg.maxInstances !== null ? Math.max(1, Math.min(4, runnerCfg.maxInstances)) : 4;
  const slot = parseInt(body.files[0].hash.slice(0, 8), 16) % poolWidth;
  const runnerName = `${kind}-${effectiveInstanceType}-${slot}`;
  const specLabel = (body.paths && body.paths[0]) || body.files[0].path;

  const jobId = crypto.randomUUID();
  const created = await storage.createJob({
    id: jobId,
    kind,
    spec: specLabel,
    user: identity.user,
    shardsRequested: 1,
  });
  publish({ type: "job:created", job: created });
  await appendAndBroadcastLog(
    storage,
    publish,
    jobId,
    "info",
    runnerName,
    `running spock ${kind} on ${specLabel}`,
  );

  const stub = env.SPOCK_RUNNER.getByName(runnerName);
  let res: Response;
  try {
    res = await stub.fetch(`http://runner/internal/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const wallMs = Date.now() - started;
    const msg = `runner ${kind} RPC failed: ${err instanceof Error ? err.message : String(err)}`;
    await appendAndBroadcastLog(storage, publish, jobId, "error", runnerName, msg);
    const finished = await storage.finishJob(jobId, {
      status: "error",
      shardsCompleted: 0,
      wallMs,
      runnerIds: [runnerName],
      summary: msg,
    });
    if (finished) publish({ type: "job:finished", job: finished });
    return { status: 502, jobId, body: { error: msg, job_id: jobId } };
  }
  const wallMs = Date.now() - started;

  if (!res.ok) {
    const text = await res.text();
    const msg = `runner ${kind} failed (${res.status}): ${text}`;
    const finished = await storage.finishJob(jobId, {
      status: "error",
      shardsCompleted: 0,
      wallMs,
      runnerIds: [runnerName],
      summary: msg,
    });
    if (finished) publish({ type: "job:finished", job: finished });
    return { status: 502, jobId, body: { error: msg, job_id: jobId } };
  }

  const result = (await res.json()) as CommandRunResponse;
  if (result.stdout.trim()) {
    await appendAndBroadcastLog(
      storage,
      publish,
      jobId,
      "info",
      result.runner_id,
      result.stdout.trim().slice(0, 4000),
    );
  }
  if (result.stderr.trim()) {
    await appendAndBroadcastLog(
      storage,
      publish,
      jobId,
      "warn",
      result.runner_id,
      result.stderr.trim().slice(0, 4000),
    );
  }
  const finished = await storage.finishJob(jobId, {
    status: result.exit_code === 0 ? "passed" : "failed",
    shardsCompleted: 1,
    wallMs,
    runnerIds: [result.runner_id],
    summary: `exit_code=${result.exit_code}`,
    output: result as unknown as JsonValue,
  });
  if (finished) publish({ type: "job:finished", job: finished });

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
    admin_url: "/",
    mcp_url: "/mcp",
    ws_url: "/ws",
    container_pool: {
      max_instances: runnerCfg.maxInstances,
      default_instance_type: runnerCfg.defaultInstanceType,
      default_shards: runnerCfg.defaultShards,
      scheduling_policy: "durable-object",
      inactivity_timeout_ms: runnerCfg.inactivityTimeoutMs,
    },
  };
}

// ---------------------------------------------------------------------------
// Hono Application
// ---------------------------------------------------------------------------

const app = new Hono<AppEnv>();

// Ensure every unexpected error returns structured JSON instead of plain-text 500.
app.onError((err, c) => {
  console.error("[spock-cloud] unhandled error:", err);
  const message = err instanceof Error ? err.message : String(err);
  const cause =
    err instanceof Error && err.cause
      ? err.cause instanceof Error
        ? err.cause.message
        : String(err.cause)
      : undefined;
  return c.json(
    {
      error: cause ? `${message}: ${cause}` : message,
      name: err instanceof Error ? err.name : "Error",
    },
    500,
  );
});

// Public health probe (validates credentials when present).
app.get("/health", async (c) => {
  const url = new URL(c.req.url);
  const storage = openStorage(c.env, (p) => c.executionCtx.waitUntil(p));
  const authRequired = isAuthRequired(c.env, url);
  const runnerCfg = await storage.getRunnerConfig();
  const hasAnyCred =
    Boolean(c.executionCtx.access) ||
    Boolean(c.req.header("authorization")) ||
    Boolean(c.req.header("cf-access-jwt-assertion")) ||
    Boolean(c.req.header("cf-access-token"));
  try {
    const identity = await authenticateRequest(
      c.req.raw,
      c.env,
      url,
      storage,
      c.executionCtx.access,
    );
    return c.json(buildHealthPayload(c.env, authRequired, identity, runnerCfg), 200);
  } catch (err) {
    if (hasAnyCred && err instanceof AuthError) {
      return c.json({ ok: false, error: err.message }, err.status as 401);
    }
    return c.json(buildHealthPayload(c.env, authRequired, null, runnerCfg), 200);
  }
});

// Shared authentication + KeystoneDB + EventHub middleware for all API / WS / MCP routes.
const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const url = new URL(c.req.url);
  const storage = openStorage(c.env, (p) => c.executionCtx.waitUntil(p));
  const publish = makePublisher(c.env, (p) => c.executionCtx.waitUntil(p));
  try {
    const identity = await authenticateRequest(
      c.req.raw,
      c.env,
      url,
      storage,
      c.executionCtx.access,
    );
    c.set("identity", identity);
    c.set("storage", storage);
    c.set("publish", publish);
    await next();
  } catch (err) {
    if (err instanceof AuthError) {
      return c.json({ error: err.message }, err.status as 401);
    }
    return c.json({ error: "authentication failed" }, 401);
  }
};

app.use("/ws", requireAuth);
app.use("/v1/*", requireAuth);
app.use("/api/*", requireAuth);
app.use("/admin/api/*", requireAuth);
app.use("/mcp", requireAuth);
app.use("/mcp/*", requireAuth);

// Real-time WebSocket stream (Hibernatable Durable Object `EventHub`).
app.get("/ws", async (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "expected WebSocket upgrade" }, 426);
  }
  return c.env.EVENT_HUB.getByName("global").fetch(c.req.raw);
});

// Device login: exchanges Cloudflare Access identity for a KeystoneDB device token.
app.post("/v1/auth/login", async (c) => {
  const storage = c.get("storage");
  const identity = c.get("identity");
  const url = new URL(c.req.url);
  let deviceName = "cli";
  try {
    const parsed = (await c.req.json()) as { device_name?: string };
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
  return c.json({
    token,
    user: identity.user,
    ...(identity.email ? { email: identity.email } : {}),
    auth_mode: identity.authMode,
    health: buildHealthPayload(c.env, isAuthRequired(c.env, url), identity, runnerCfg),
  });
});

// Live KeystoneDB runner config (shared by CLI `/v1/config`, SPA `/api/config`, legacy `/admin/api/config`).
async function handleGetConfig(c: AppContext) {
  const config = await c.get("storage").getRunnerConfig();
  return c.json({ config });
}
async function handlePutConfig(c: AppContext) {
  let body: {
    maxInstances?: number | null;
    defaultShards?: number;
    defaultInstanceType?: string;
    inactivityTimeoutMs?: number;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  try {
    const config = await c.get("storage").updateRunnerConfig(body, c.get("identity").user);
    c.get("publish")({ type: "config:updated", config });
    return c.json({ config });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
}

app.get("/v1/config", handleGetConfig);
app.put("/v1/config", handlePutConfig);
app.get("/api/config", handleGetConfig);
app.put("/api/config", handlePutConfig);
app.get("/admin/api/config", handleGetConfig);
app.put("/admin/api/config", handlePutConfig);

// Dashboard APIs (`/api/*` + backwards-compatible `/admin/api/*`).
async function handleOverview(c: AppContext) {
  const storage = c.get("storage");
  const identity = c.get("identity");
  const [active, recent, stats, config, snapshots] = await Promise.all([
    storage.listActiveJobs(50),
    storage.listRecentJobs(50),
    storage.storageStats(),
    storage.getRunnerConfig(),
    storage.listSnapshots({ limit: 50 }),
  ]);
  return c.json({
    service: "spock-cloud",
    version: c.env.SPOCK_CLOUD_VERSION ?? "0.17.0",
    user: identity.user,
    auth_mode: identity.authMode,
    runtimes: DEFAULT_RUNTIMES,
    mcp_endpoint: "/mcp",
    ws_endpoint: "/ws",
    container_pool: {
      max_instances: config.maxInstances,
      default_instance_type: config.defaultInstanceType,
      default_shards: config.defaultShards,
      inactivity_timeout_ms: config.inactivityTimeoutMs,
      scheduling_policy: "durable-object",
    },
    config,
    storage: stats,
    active_jobs: active,
    recent_jobs: recent,
    snapshots,
  });
}

async function handleListJobs(c: AppContext) {
  const status = c.req.query("status") ?? "all";
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? "50") || 50));
  const jobs =
    status === "running"
      ? await c.get("storage").listActiveJobs(limit)
      : await c.get("storage").listRecentJobs(limit);
  return c.json({ jobs });
}

async function handleGetJob(c: AppContext) {
  const id = c.req.param("id") ?? "";
  const [job, logs] = await Promise.all([
    c.get("storage").getJob(id),
    c.get("storage").getJobLogs(id, 0, 500),
  ]);
  if (!job) return c.json({ error: "job not found" }, 404);
  return c.json({ job, logs });
}

async function handleGetJobLogs(c: AppContext) {
  const id = c.req.param("id") ?? "";
  const after = Math.max(0, Number(c.req.query("after") ?? "0") || 0);
  const [job, logs] = await Promise.all([
    c.get("storage").getJob(id),
    c.get("storage").getJobLogs(id, after, 500),
  ]);
  if (!job) return c.json({ error: "job not found" }, 404);
  return c.json({ job_id: id, status: job.status, logs });
}

app.get("/api/overview", handleOverview);
app.get("/admin/api/overview", handleOverview);
app.get("/api/jobs", handleListJobs);
app.get("/admin/api/jobs", handleListJobs);
app.get("/v1/jobs", handleListJobs);
app.get("/api/jobs/:id", handleGetJob);
app.get("/admin/api/jobs/:id", handleGetJob);
app.get("/v1/jobs/:id", handleGetJob);
async function handleCancelJob(c: AppContext) {
  const id = c.req.param("id") ?? "";
  let reason = "cancelled by user";
  try {
    const body = (await c.req.json()) as { reason?: string };
    if (typeof body?.reason === "string" && body.reason.trim()) {
      reason = body.reason.trim().slice(0, 200);
    }
  } catch {
    // optional JSON body
  }
  const ac = activeJobControllers.get(id);
  if (ac) {
    ac.abort(new Error(reason));
    activeJobControllers.delete(id);
  }
  const updated = await c.get("storage").cancelJob(id, reason);
  if (!updated) return c.json({ error: "job not found" }, 404);
  if (updated.status === "cancelled") {
    c.get("publish")({ type: "job:finished", job: updated });
  }
  return c.json({ job: updated, cancelled: updated.status === "cancelled" });
}

app.get("/api/jobs/:id/logs", handleGetJobLogs);
app.get("/admin/api/jobs/:id/logs", handleGetJobLogs);
app.get("/v1/jobs/:id/logs", handleGetJobLogs);
app.post("/api/jobs/:id/cancel", handleCancelJob);
app.post("/admin/api/jobs/:id/cancel", handleCancelJob);
app.post("/v1/jobs/:id/cancel", handleCancelJob);

app.get("/api/snapshots", async (c) => {
  const wasmHash = c.req.query("wasm_hash") ?? undefined;
  const rawKind = c.req.query("kind");
  const kind = rawKind === "cwasm" || rawKind === "wasi-state" ? rawKind : undefined;
  const snapshots = await c.get("storage").listSnapshots({ wasmHash, kind, limit: 100 });
  return c.json({ snapshots });
});

// Interactive inline run from the web playground (`spock check` or `spock prove`).
app.post("/api/run", async (c) => {
  const storage = c.get("storage");
  const identity = c.get("identity");
  const publish = c.get("publish");
  let body: {
    kind?: "check" | "prove";
    source?: string;
    filename?: string;
    model?: string;
    symbolic?: boolean;
  };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const source = typeof body.source === "string" ? body.source : "";
  if (!source.trim()) return c.json({ error: "source is required" }, 400);
  const kind = body.kind === "prove" ? "prove" : "check";
  const filename =
    typeof body.filename === "string" && body.filename.trim()
      ? body.filename.trim()
      : "spec/playground.spock";
  const bytes = new TextEncoder().encode(source);
  const hash = await sha256Hex(bytes);
  await storage.putArtifact(hash, "spock", filename, bytes);
  const reqPayload: CloudCheckRequest | CloudProveRequest =
    kind === "check"
      ? {
          files: [{ path: filename, hash }],
          paths: [filename],
          model: body.model || undefined,
          symbolic: body.symbolic === true,
          json: true,
        }
      : {
          files: [{ path: filename, hash }],
          paths: [filename],
          model: body.model || undefined,
          json: true,
        };
  const out = await runCommandInContainer(kind, reqPayload, c.env, storage, identity, publish);
  return c.json(out.body, out.status as 200);
});

// Remote Streamable HTTP MCP server.
app.all("/mcp", async (c) => {
  const storage = c.get("storage");
  const identity = c.get("identity");
  const publish = c.get("publish");
  return handleMcpRequest(c.req.raw, {
    storage,
    version: c.env.SPOCK_CLOUD_VERSION ?? "0.17.0",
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
      const out = await runCommandInContainer(kind, reqBody, c.env, storage, identity, publish);
      if (out.status !== 200) {
        throw new Error(String(out.body.error ?? `command failed (${out.status})`));
      }
      return {
        jobId: out.jobId ?? "",
        response: out.body as unknown as CommandRunResponse,
      };
    },
  });
});

// Content-addressed artifacts (KeystoneDB).
app.post("/v1/artifacts/check", async (c) => {
  let body: { hashes?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (!Array.isArray(body.hashes) || !body.hashes.every((h) => typeof h === "string")) {
    return c.json({ error: "hashes must be an array of sha256 strings" }, 400);
  }
  const checked = await c.get("storage").checkArtifacts(body.hashes as string[]);
  return c.json(checked);
});

app.post("/v1/artifacts", async (c) => {
  const storage = c.get("storage");
  const declaredHash = c.req.header("x-spock-sha256")?.trim().toLowerCase();
  const kind = c.req.header("x-spock-kind") ?? "blob";
  const name = c.req.header("x-spock-name") ?? declaredHash ?? "artifact";
  const contentLength = Number(c.req.header("content-length") ?? "0");
  if (contentLength > MAX_ARTIFACT_BYTES) {
    await c.req.raw.body?.cancel().catch(() => undefined);
    return c.json(
      { error: `artifact exceeds max size (${MAX_ARTIFACT_BYTES} bytes)` },
      413,
    );
  }

  const expiresAtIso = new Date(Date.now() + DEFAULT_ARTIFACT_TTL_MS).toISOString();

  // Fast streaming path for large artifacts (> 1 MiB) when caller provides `x-spock-sha256`:
  // stream directly into R2 with native edge SHA-256 verification (zero Worker RAM buffering!).
  if (
    c.env.SNAPSHOTS &&
    declaredHash &&
    /^[0-9a-f]{64}$/.test(declaredHash) &&
    contentLength > R2_ARTIFACT_THRESHOLD_BYTES &&
    c.req.raw.body
  ) {
    if (await storage.hasArtifact(declaredHash)) {
      const existing = await storage.getArtifactMeta(declaredHash);
      await c.req.raw.body.cancel().catch(() => undefined);
      return c.json({
        hash: declaredHash,
        size: existing?.size ?? contentLength,
        existed: true,
        storage: existing?.storage ?? "r2",
      });
    }
    const r2Key = `artifacts/${declaredHash}`;
    try {
      const putObj = await c.env.SNAPSHOTS.put(r2Key, c.req.raw.body, {
        sha256: declaredHash,
        customMetadata: { kind, name, expiresAt: expiresAtIso },
      });
      if (!putObj) {
        return c.json({ error: "failed writing artifact to R2" }, 500);
      }
      const saved = await storage.putArtifactR2Meta(
        declaredHash,
        kind,
        name,
        putObj.size,
        r2Key,
        DEFAULT_ARTIFACT_TTL_MS,
      );
      return c.json(saved);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/checksum|sha-?256|mismatch/i.test(msg)) {
        return c.json({ error: `sha256 mismatch for declared ${declaredHash}: ${msg}` }, 400);
      }
      throw err;
    }
  }

  const raw = await c.req.arrayBuffer();
  if (raw.byteLength > MAX_ARTIFACT_BYTES) {
    return c.json(
      { error: `artifact exceeds max size (${MAX_ARTIFACT_BYTES} bytes)` },
      413,
    );
  }
  const actualHash = await sha256Hex(raw);
  if (declaredHash && declaredHash !== actualHash) {
    return c.json({ error: `sha256 mismatch: declared ${declaredHash}, actual ${actualHash}` }, 400);
  }
  if (c.env.SNAPSHOTS && raw.byteLength > R2_ARTIFACT_THRESHOLD_BYTES) {
    const r2Key = `artifacts/${actualHash}`;
    await c.env.SNAPSHOTS.put(r2Key, raw, {
      sha256: actualHash,
      customMetadata: { kind, name, expiresAt: expiresAtIso },
    });
    const saved = await storage.putArtifactR2Meta(
      actualHash,
      kind,
      name,
      raw.byteLength,
      r2Key,
      DEFAULT_ARTIFACT_TTL_MS,
    );
    return c.json(saved);
  }
  const saved = await storage.putArtifact(actualHash, kind, name, raw);
  return c.json(saved);
});

// R2-backed DST WASI state & `.cwasm` snapshots.
app.get("/v1/snapshots", async (c) => {
  const wasmHash = c.req.query("wasm_hash") ?? undefined;
  const rawKind = c.req.query("kind");
  const kind = rawKind === "cwasm" || rawKind === "wasi-state" ? rawKind : undefined;
  const snapshots = await c.get("storage").listSnapshots({ wasmHash, kind, limit: 100 });
  return c.json({ snapshots });
});

app.get("/v1/snapshots/:id", async (c) => {
  const id = c.req.param("id");
  const meta = await c.get("storage").getSnapshotMeta(id);
  if (!meta) return c.json({ error: "snapshot not found" }, 404);
  if (c.req.query("download") === "1" && c.env.SNAPSHOTS) {
    const obj = await c.env.SNAPSHOTS.get(meta.r2Key);
    if (!obj) return c.json({ error: "snapshot blob missing in R2" }, 404);
    return new Response(obj.body, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "x-spock-snapshot-id": meta.id,
        "x-spock-snapshot-kind": meta.kind,
      },
    });
  }
  return c.json({ snapshot: meta });
});

app.post("/v1/snapshots", async (c) => {
  if (!c.env.SNAPSHOTS) {
    return c.json({ error: "SNAPSHOTS R2 bucket is not bound" }, 500);
  }
  const storage = c.get("storage");
  const identity = c.get("identity");
  const publish = c.get("publish");
  const ct = (c.req.header("content-type") ?? "").toLowerCase();

  if (ct.includes("application/json")) {
    let body: SnapshotCaptureRequest;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON body" }, 400);
    }
    if (!body.wasm_hash || !(await storage.hasArtifact(body.wasm_hash))) {
      return c.json({ error: "wasm_hash artifact missing; upload it via /v1/artifacts first" }, 422);
    }
    if (Array.isArray(body.files) && body.files.length > 0) {
      const { missing } = await storage.checkArtifacts(body.files.map((f) => f.hash));
      if (missing.length > 0) {
        return c.json({ error: "missing snapshot bundle artifacts", missing }, 422);
      }
    }
    const kind = body.kind === "cwasm" ? "cwasm" : "wasi-state";
    if (kind === "cwasm") {
      const existing = await storage.findCwasmSnapshot(body.wasm_hash);
      if (existing) return c.json({ snapshot: existing, cached: true });
    }
    const runnerCfg = await storage.getRunnerConfig();
    let effectiveInstanceType: InstanceTypeName;
    try {
      effectiveInstanceType = parseInstanceTypeOrThrow(
        body.instance_type,
        runnerCfg.defaultInstanceType,
        VALID_INSTANCE_TYPES,
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const stub = c.env.SPOCK_RUNNER.getByName(
      `snapshot-${effectiveInstanceType}-${body.wasm_hash.slice(0, 8)}`,
    );
    const res = await stub.fetch("http://runner/internal/snapshots/capture", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, kind, instance_type: effectiveInstanceType }),
    });
    if (!res.ok) {
      return c.json({ error: `snapshot capture failed: ${await res.text()}` }, 502);
    }
    let meta: {
      seed?: number;
      steps?: number;
      virtual_ns?: number;
      memory_bytes?: number;
      cwasm_bytes?: number;
      kind?: string;
    } = {};
    const metaHdr = res.headers.get("x-spock-snapshot-meta");
    if (metaHdr) {
      try {
        meta = JSON.parse(metaHdr);
      } catch {
        // ignore malformed metadata header
      }
    }
    const snapId =
      kind === "cwasm"
        ? `cwasm-${body.wasm_hash.slice(0, 32)}`
        : `snap-${body.wasm_hash.slice(0, 16)}-${crypto.randomUUID().slice(0, 12)}`;
    const r2Key = `snapshots/${snapId}`;
    let size = Number(res.headers.get("content-length") ?? "0");
    if (res.body) {
      const putObj = await c.env.SNAPSHOTS.put(r2Key, res.body, {
        customMetadata: { kind, wasmHash: body.wasm_hash, user: identity.user },
      });
      if (putObj) size = putObj.size;
    } else {
      const raw = await res.arrayBuffer();
      size = raw.byteLength;
      await c.env.SNAPSHOTS.put(r2Key, raw, {
        customMetadata: { kind, wasmHash: body.wasm_hash, user: identity.user },
      });
    }
    const rec = {
      id: snapId,
      kind,
      wasmHash: body.wasm_hash,
      r2Key,
      size,
      ...(meta.seed !== undefined ? { seed: meta.seed } : {}),
      ...(meta.steps !== undefined ? { steps: meta.steps } : {}),
      ...(meta.virtual_ns !== undefined ? { virtualNs: meta.virtual_ns } : {}),
      ...(meta.memory_bytes !== undefined ? { memoryBytes: meta.memory_bytes } : {}),
      ...(body.label ? { label: body.label } : {}),
      user: identity.user,
      createdAt: Date.now(),
    } as const;
    await storage.saveSnapshotMeta(rec);
    publish({ type: "snapshot:created", snapshot: rec });
    return c.json({ snapshot: rec, cached: false });
  }

  const raw = await c.req.arrayBuffer();
  const id = await sha256Hex(raw);
  const rawKind = c.req.header("x-spock-snapshot-kind");
  const kind = rawKind === "cwasm" ? "cwasm" : "wasi-state";
  const wasmHash = c.req.header("x-spock-wasm-hash") ?? "";
  const label = c.req.header("x-spock-label") ?? undefined;
  const r2Key = `snapshots/${id}`;
  await c.env.SNAPSHOTS.put(r2Key, raw, {
    customMetadata: { kind, wasmHash, user: identity.user },
  });
  const rec = {
    id,
    kind,
    wasmHash,
    r2Key,
    size: raw.byteLength,
    ...(label ? { label } : {}),
    user: identity.user,
    createdAt: Date.now(),
  } as const;
  await storage.saveSnapshotMeta(rec);
  publish({ type: "snapshot:created", snapshot: rec });
  return c.json({ snapshot: rec });
});

// Sharded `spock test` fan-out across Cloudflare Containers (supports both sync and async modes).
app.post("/v1/test", async (c) => {
  const storage = c.get("storage");
  const identity = c.get("identity");
  const publish = c.get("publish");
  const started = Date.now();
  let body: CloudTestRequest;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  if (!Array.isArray(body.files) || body.files.length === 0) {
    return c.json({ error: "files must be a non-empty array" }, 400);
  }
  if (!body.spec || !body.test_name) {
    return c.json({ error: "spec and test_name are required" }, 400);
  }
  const seedStart = Number(body.seed_start ?? 0);
  const seedEnd = Number(body.seed_end ?? seedStart + 1);
  if (!Number.isInteger(seedStart) || !Number.isInteger(seedEnd) || seedEnd <= seedStart) {
    return c.json({ error: `invalid seed range [${seedStart}, ${seedEnd})` }, 400);
  }
  if (seedEnd - seedStart > MAX_SEEDS_PER_REQUEST) {
    return c.json(
      { error: `seed range exceeds max ${MAX_SEEDS_PER_REQUEST} seeds per request` },
      400,
    );
  }

  const { missing } = await storage.checkArtifacts(body.files.map((f) => f.hash));
  if (missing.length > 0) {
    return c.json({ error: "missing artifacts", missing }, 422);
  }

  const runnerCfg = await storage.getRunnerConfig();
  let effectiveInstanceType: InstanceTypeName;
  try {
    effectiveInstanceType = parseInstanceTypeOrThrow(
      body.instance_type,
      runnerCfg.defaultInstanceType,
      VALID_INSTANCE_TYPES,
    );
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
  const poolTag = resolveShardPoolTag(body.pool, body.files);
  const requestedShards = Math.min(
    MAX_SHARDS_PER_REQUEST,
    Math.max(1, body.shards ?? runnerCfg.defaultShards),
  );
  const effectiveMaxInstances =
    runnerCfg.maxInstances !== null
      ? Math.min(MAX_SHARDS_PER_REQUEST, runnerCfg.maxInstances)
      : MAX_SHARDS_PER_REQUEST;
  const shards = partitionSeeds(seedStart, seedEnd, requestedShards, effectiveMaxInstances);
  const stopOnFail = body.stop_on_fail !== false;
  const isAsync = body.async === true || c.req.query("async") === "1" || c.req.query("async") === "true";
  const shardTimeoutMs =
    typeof body.shard_timeout_ms === "number" && Number.isFinite(body.shard_timeout_ms)
      ? Math.min(MAX_SHARD_TIMEOUT_MS, Math.max(10_000, Math.floor(body.shard_timeout_ms)))
      : DEFAULT_SHARD_TIMEOUT_MS;

  const wasmFile = body.files.find((f) => !f.extract && f.path.endsWith(".wasm"));
  const cwasmSnap = wasmFile ? await storage.findCwasmSnapshot(wasmFile.hash) : null;

  const jobId = crypto.randomUUID();
  const created = await storage.createJob({
    id: jobId,
    kind: "test",
    spec: body.spec,
    testName: body.test_name,
    user: identity.user,
    shardsRequested: shards.length,
  });
  publish({ type: "job:created", job: created });

  const execute = async (): Promise<
    | { ok: true; payload: Record<string, unknown> }
    | { ok: false; status: number; payload: Record<string, unknown> }
  > => {
    const controller = new AbortController();
    activeJobControllers.set(jobId, controller);
    let stoppedEarly = false;
    const completed: ShardResponse[] = [];
    const errors: string[] = [];

    try {
    await Promise.all(
      shards.map(async (shard) => {
        if (controller.signal.aborted) return;
        const curJob = await storage.getJob(jobId);
        if (curJob?.status === "cancelled") {
          controller.abort();
          return;
        }
        const runnerName = `shard-${effectiveInstanceType}-${poolTag}${shard.index}`;
        const stub = c.env.SPOCK_RUNNER.getByName(runnerName);
        const shardReq: TestShardRequest = {
          files: body.files,
          spec: body.spec,
          test_name: body.test_name,
          seed_start: shard.seed_start,
          seed_end: shard.seed_end,
          steps: body.steps,
          root: body.root,
          single_seed: body.single_seed && shards.length === 1,
          instance_type: effectiveInstanceType,
          shard_timeout_ms: shardTimeoutMs,
          ...(body.snapshot_id ? { snapshot_id: body.snapshot_id } : {}),
          ...(cwasmSnap ? { cwasm_snapshot_id: cwasmSnap.id } : {}),
          ...(Array.isArray(body.entry_bins) && body.entry_bins.length > 0
            ? { entry_bins: body.entry_bins }
            : {}),
          ...(Array.isArray(body.runtime_cmds) && body.runtime_cmds.length > 0
            ? { runtime_cmds: body.runtime_cmds }
            : {}),
        };
        await appendAndBroadcastLog(
          storage,
          publish,
          jobId,
          "info",
          runnerName,
          `dispatching seeds [${shard.seed_start}, ${shard.seed_end}) on ${effectiveInstanceType}${body.snapshot_id ? ` snapshot=${body.snapshot_id.slice(0, 12)}` : ""}${cwasmSnap ? ` cwasm=${cwasmSnap.id.slice(0, 12)}` : ""}`,
        );
        const shardSignal =
          typeof AbortSignal.any === "function"
            ? AbortSignal.any([controller.signal, AbortSignal.timeout(shardTimeoutMs)])
            : controller.signal;
        try {
          const res = await stub.fetch("http://runner/internal/test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(shardReq),
            signal: shardSignal,
          });
          if (!res.ok) {
            const text = await res.text();
            errors.push(`shard ${shard.index}: runner HTTP ${res.status}: ${text}`);
            await appendAndBroadcastLog(
              storage,
              publish,
              jobId,
              "error",
              runnerName,
              `HTTP ${res.status}: ${text}`,
            );
            return;
          }
          const data = (await res.json()) as ShardResponse;
          completed.push(data);
          await storage.updateJobProgress(jobId, {
            shardsCompleted: completed.length,
            runnerIds: completed.map((s) => s.runner_id),
          });
          const updatedJob = await storage.getJob(jobId);
          if (updatedJob) publish({ type: "job:updated", job: updatedJob });
          await appendAndBroadcastLog(
            storage,
            publish,
            jobId,
            isSemanticFailure(data.result) ? "warn" : "info",
            data.runner_id,
            `shard [${shard.seed_start}, ${shard.seed_end}) -> ${data.result.actual} (${data.result.seeds_run} seeds in ${data.elapsed_ms}ms${data.result.failed_seed !== null ? `, failed_seed=${data.result.failed_seed}` : ""})`,
          );
          if (stopOnFail && isSemanticFailure(data.result)) {
            stoppedEarly = true;
            controller.abort();
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err);
            errors.push(`shard ${shard.index}: ${msg}`);
            await appendAndBroadcastLog(storage, publish, jobId, "error", runnerName, msg);
          }
        }
      }),
    );

    const wallMs = Date.now() - started;
    const latestJob = await storage.getJob(jobId);
    if (latestJob?.status === "cancelled") {
      return { ok: false, status: 499, payload: { error: latestJob.summary ?? "cancelled", job_id: jobId, status: "cancelled" } };
    }
    if (completed.length === 0) {
      const msg = errors.join("; ") || "all shards failed";
      const finished = await storage.finishJob(jobId, {
        status: "error",
        shardsCompleted: 0,
        wallMs,
        runnerIds: [],
        summary: msg,
        output: { error: msg } as unknown as JsonValue,
      });
      if (finished) publish({ type: "job:finished", job: finished });
      return { ok: false, status: 502, payload: { error: msg, job_id: jobId } };
    }

    const aggregated = aggregateTestShards(body, completed, shards.length, stoppedEarly, wallMs);
    const fullPayload = { ...aggregated, job_id: jobId };
    const finished = await storage.finishJob(jobId, {
      status: aggregated.result.passed ? "passed" : "failed",
      shardsCompleted: completed.length,
      wallMs,
      runnerIds: completed.map((s) => s.runner_id),
      failedSeed: aggregated.result.failed_seed,
      summary: `${aggregated.result.actual} (${aggregated.result.seeds_run} seeds, ${aggregated.result.actions_covered}/${aggregated.result.actions_total} actions)`,
      output: fullPayload as unknown as JsonValue,
    });
    if (finished) publish({ type: "job:finished", job: finished });
    return { ok: true, payload: fullPayload };
    } finally {
      activeJobControllers.delete(jobId);
    }
  };

  if (isAsync) {
    c.executionCtx.waitUntil(
      execute().catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const finished = await storage.finishJob(jobId, {
          status: "error",
          shardsCompleted: 0,
          wallMs: Date.now() - started,
          runnerIds: [],
          summary: msg,
          output: { error: msg } as unknown as JsonValue,
        });
        if (finished) publish({ type: "job:finished", job: finished });
      }),
    );
    return c.json(
      {
        job_id: jobId,
        status: "running",
        shards: shards.length,
        instance_type: effectiveInstanceType,
        poll_url: `/v1/jobs/${jobId}`,
        cancel_url: `/v1/jobs/${jobId}/cancel`,
      },
      202,
    );
  }

  const outcome = await execute();
  if (!outcome.ok) {
    return c.json(outcome.payload, outcome.status as 502);
  }
  return c.json(outcome.payload);
});

app.post("/v1/check", async (c) => {
  let body: CloudCheckRequest;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const out = await runCommandInContainer(
    "check",
    body,
    c.env,
    c.get("storage"),
    c.get("identity"),
    c.get("publish"),
  );
  return c.json(out.body, out.status as 200);
});

app.post("/v1/prove", async (c) => {
  let body: CloudProveRequest;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON body" }, 400);
  }
  const out = await runCommandInContainer(
    "prove",
    body,
    c.env,
    c.get("storage"),
    c.get("identity"),
    c.get("publish"),
  );
  return c.json(out.body, out.status as 200);
});

// Fallback: serve the React + @cloudflare/kumo SPA from Static Assets.
app.all("*", async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json({ error: "not found" }, 404);
});

export default app;
