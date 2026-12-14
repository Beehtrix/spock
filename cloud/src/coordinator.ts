// Durable Object job orchestration core + R2 artifact TTL sweep (zero cloudflare:workers imports
// so both SpockJobCoordinator DO and Node unit tests execute the exact same logic).

import type { JsonValue } from "keystonedb/shared";
import type { CloudEvent } from "./events.ts";
import {
  type CloudTestRequest,
  type ShardResponse,
  type TestShardRequest,
  aggregateTestShards,
  isSemanticFailure,
} from "./protocol.ts";
import type { InstanceTypeName, SpockStorage } from "./storage.ts";

export interface ShardRange {
  readonly index: number;
  readonly seed_start: number;
  readonly seed_end: number;
}

export interface CoordinatedJobInput {
  readonly jobId: string;
  readonly body: CloudTestRequest;
  readonly shards: readonly ShardRange[];
  readonly effectiveInstanceType: InstanceTypeName;
  readonly poolTag: string;
  readonly cwasmSnapId: string | null;
  readonly shardTimeoutMs: number;
  readonly stopOnFail: boolean;
  readonly started: number;
}

export interface CoordinatorOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly payload: Record<string, unknown>;
}

export interface CoordinatorAlarmStorage {
  put(key: string, value: unknown): Promise<void>;
  get<T>(key: string): Promise<T | undefined>;
  delete(key: string): Promise<boolean | void>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface CoordinatorDeps {
  readonly storage: SpockStorage;
  readonly publish: (event: CloudEvent) => void;
  readonly alarmStorage: CoordinatorAlarmStorage;
  readonly dispatchShard: (
    runnerName: string,
    shardReq: TestShardRequest,
    signal: AbortSignal,
  ) => Promise<Response>;
}

export class JobCoordinatorCore {
  private readonly deps: CoordinatorDeps;
  private controller: AbortController | null = null;
  private activeJobId: string | null = null;
  private runningPromise: Promise<CoordinatorOutcome> | null = null;

  constructor(deps: CoordinatorDeps) {
    this.deps = deps;
  }

  private async log(
    jobId: string,
    level: "info" | "warn" | "error",
    runnerId: string,
    message: string,
  ): Promise<void> {
    const entry = await this.deps.storage.appendLog(jobId, level, runnerId, message);
    this.deps.publish({ type: "job:log", jobId, entry });
  }

  /**
   * Execute a sharded test job under Durable Object lifetime & watchdog alarm supervision.
   * When invoked asynchronously, the DO passes the returned promise to `ctx.waitUntil(...)`
   * so active subrequests keep the DO alive for the full multi-minute/hour campaign.
   */
  run(input: CoordinatedJobInput): Promise<CoordinatorOutcome> {
    if (this.runningPromise) return this.runningPromise;
    const p = this.execute(input).finally(() => {
      this.controller = null;
      this.activeJobId = null;
      this.runningPromise = null;
    });
    this.runningPromise = p;
    return p;
  }

  private async execute(input: CoordinatedJobInput): Promise<CoordinatorOutcome> {
    const {
      jobId,
      body,
      shards,
      effectiveInstanceType,
      poolTag,
      cwasmSnapId,
      shardTimeoutMs,
      stopOnFail,
      started,
    } = input;

    const controller = new AbortController();
    this.controller = controller;
    this.activeJobId = jobId;

    // Persist watchdog state + DO alarm slightly past per-shard timeout so even an unexpected
    // isolate eviction/restart marks the job error instead of leaving it stuck "running".
    const watchdogAt = Date.now() + shardTimeoutMs + 60_000;
    await this.deps.alarmStorage.put("job", { jobId, watchdogAt });
    await this.deps.alarmStorage.setAlarm(watchdogAt);

    let stoppedEarly = false;
    const completed: ShardResponse[] = [];
    const errors: string[] = [];

    try {
      await Promise.all(
        shards.map(async (shard) => {
          if (controller.signal.aborted) return;
          const curJob = await this.deps.storage.getJob(jobId);
          if (curJob?.status === "cancelled") {
            controller.abort(new Error(curJob.summary ?? "cancelled"));
            return;
          }
          const runnerName = `shard-${effectiveInstanceType}-${poolTag}${shard.index}`;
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
            ...(cwasmSnapId ? { cwasm_snapshot_id: cwasmSnapId } : {}),
            ...(Array.isArray(body.entry_bins) && body.entry_bins.length > 0
              ? { entry_bins: body.entry_bins }
              : {}),
          };
          await this.log(
            jobId,
            "info",
            runnerName,
            `dispatching seeds [${shard.seed_start}, ${shard.seed_end}) on ${effectiveInstanceType}${body.snapshot_id ? ` snapshot=${body.snapshot_id.slice(0, 12)}` : ""}${cwasmSnapId ? ` cwasm=${cwasmSnapId.slice(0, 12)}` : ""}`,
          );
          const shardAc = new AbortController();
          const onParentAbort = () => shardAc.abort(controller.signal.reason);
          if (controller.signal.aborted) {
            shardAc.abort(controller.signal.reason);
          } else {
            controller.signal.addEventListener("abort", onParentAbort, { once: true });
          }
          const shardTimer = setTimeout(() => {
            shardAc.abort(new Error(`shard timed out after ${shardTimeoutMs}ms`));
          }, shardTimeoutMs);
          if (typeof (shardTimer as unknown as { unref?: () => void }).unref === "function") {
            (shardTimer as unknown as { unref: () => void }).unref();
          }
          try {
            const res = await this.deps.dispatchShard(runnerName, shardReq, shardAc.signal);
            if (!res.ok) {
              const text = await res.text();
              errors.push(`shard ${shard.index}: runner HTTP ${res.status}: ${text}`);
              await this.log(jobId, "error", runnerName, `HTTP ${res.status}: ${text}`);
              return;
            }
            const data = (await res.json()) as ShardResponse;
            if (controller.signal.aborted) return;
            completed.push(data);
            await this.deps.storage.updateJobProgress(jobId, {
              shardsCompleted: completed.length,
              runnerIds: completed.map((s) => s.runner_id),
            });
            const updatedJob = await this.deps.storage.getJob(jobId);
            if (updatedJob) this.deps.publish({ type: "job:updated", job: updatedJob });
            await this.log(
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
              await this.log(jobId, "error", runnerName, msg);
            }
          } finally {
            clearTimeout(shardTimer);
            controller.signal.removeEventListener("abort", onParentAbort);
          }
        }),
      );

      const wallMs = Date.now() - started;
      const latestJob = await this.deps.storage.getJob(jobId);
      if (latestJob?.status === "cancelled") {
        return {
          ok: false,
          status: 499,
          payload: {
            error: latestJob.summary ?? "cancelled",
            job_id: jobId,
            status: "cancelled",
          },
        };
      }
      if (completed.length === 0) {
        const msg = errors.join("; ") || "all shards failed";
        const finished = await this.deps.storage.finishJob(jobId, {
          status: "error",
          shardsCompleted: 0,
          wallMs,
          runnerIds: [],
          summary: msg,
          output: { error: msg } as unknown as JsonValue,
        });
        if (finished) this.deps.publish({ type: "job:finished", job: finished });
        return { ok: false, status: 502, payload: { error: msg, job_id: jobId } };
      }

      const aggregated = aggregateTestShards(body, completed, shards.length, stoppedEarly, wallMs);
      const fullPayload = { ...aggregated, job_id: jobId };
      const finished = await this.deps.storage.finishJob(jobId, {
        status: aggregated.result.passed ? "passed" : "failed",
        shardsCompleted: completed.length,
        wallMs,
        runnerIds: completed.map((s) => s.runner_id),
        failedSeed: aggregated.result.failed_seed,
        summary: `${aggregated.result.actual} (${aggregated.result.seeds_run} seeds, ${aggregated.result.actions_covered}/${aggregated.result.actions_total} actions)`,
        output: fullPayload as unknown as JsonValue,
      });
      if (finished) this.deps.publish({ type: "job:finished", job: finished });
      return { ok: true, status: 200, payload: fullPayload };
    } catch (err) {
      const wallMs = Date.now() - started;
      const msg = `coordinator failed: ${err instanceof Error ? err.message : String(err)}`;
      await this.log(jobId, "error", "coordinator", msg).catch(() => undefined);
      const finished = await this.deps.storage
        .finishJob(jobId, {
          status: "error",
          shardsCompleted: completed.length,
          wallMs,
          runnerIds: completed.map((s) => s.runner_id),
          summary: msg.slice(0, 500),
          output: { error: msg } as unknown as JsonValue,
        })
        .catch(() => null);
      if (finished) this.deps.publish({ type: "job:finished", job: finished });
      return { ok: false, status: 500, payload: { error: msg, job_id: jobId } };
    } finally {
      await this.deps.alarmStorage.deleteAlarm().catch(() => undefined);
      await this.deps.alarmStorage.delete("job").catch(() => undefined);
    }
  }

  /**
   * Cancel the job managed by this DO: immediately aborts in-flight shard fetches
   * (triggering container process-group teardown) and records `cancelled` in KeystoneDB.
   */
  async cancel(jobId: string, reason = "cancelled by user") {
    if (this.controller && (this.activeJobId === null || this.activeJobId === jobId)) {
      this.controller.abort(new Error(reason));
    }
    const updated = await this.deps.storage.cancelJob(jobId, reason);
    await this.deps.alarmStorage.deleteAlarm().catch(() => undefined);
    await this.deps.alarmStorage.delete("job").catch(() => undefined);
    if (updated?.status === "cancelled") {
      this.deps.publish({ type: "job:finished", job: updated });
    }
    return updated;
  }

  /**
   * Durable Object watchdog alarm: if a job is still `running` past its deadline
   * (e.g., after an unexpected isolate restart), abort & transition it to `error`.
   */
  async onAlarm(): Promise<void> {
    const saved = await this.deps.alarmStorage.get<{ jobId: string; watchdogAt: number }>("job");
    if (!saved?.jobId) return;
    const job = await this.deps.storage.getJob(saved.jobId);
    if (job && job.status === "running") {
      if (this.controller) {
        this.controller.abort(new Error("job watchdog timeout"));
      }
      const wallMs = Math.max(0, Date.now() - job.startedAt);
      const msg = `job exceeded watchdog timeout (${Math.round(wallMs / 1000)}s)`;
      const finished = await this.deps.storage.finishJob(saved.jobId, {
        status: "error",
        shardsCompleted: job.shardsCompleted,
        wallMs,
        runnerIds: job.runnerIds,
        summary: msg,
        output: { error: msg } as unknown as JsonValue,
      });
      if (finished) this.deps.publish({ type: "job:finished", job: finished });
    }
    await this.deps.alarmStorage.delete("job").catch(() => undefined);
  }
}

export interface R2ListableBucket {
  list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
    include?: Array<"httpMetadata" | "customMetadata">;
  }): Promise<{
    objects: ReadonlyArray<{
      key: string;
      uploaded?: Date;
      customMetadata?: Record<string, string>;
    }>;
    truncated: boolean;
    cursor?: string;
  }>;
  delete(keys: string | string[]): Promise<void>;
}

/**
 * Sweep expired `artifacts/*` objects from R2 (by `customMetadata.expiresAt` or `uploaded + fallbackTtlMs`).
 * Runs from Worker `scheduled()` cron trigger and optional `POST /v1/artifacts/gc`.
 */
export async function sweepExpiredR2Artifacts(
  bucket: R2ListableBucket,
  nowMs = Date.now(),
  fallbackTtlMs = 14 * 24 * 60 * 60 * 1000,
  maxDelete = 1000,
): Promise<{ scanned: number; deleted: number; deletedKeys: string[] }> {
  let cursor: string | undefined;
  let scanned = 0;
  const expiredKeys: string[] = [];

  do {
    const page = await bucket.list({
      prefix: "artifacts/",
      limit: 500,
      include: ["customMetadata"],
      ...(cursor ? { cursor } : {}),
    });
    for (const obj of page.objects) {
      scanned += 1;
      const metaExp = obj.customMetadata?.expiresAt
        ? Date.parse(obj.customMetadata.expiresAt)
        : Number.NaN;
      const expMs = Number.isFinite(metaExp)
        ? metaExp
        : obj.uploaded
          ? obj.uploaded.getTime() + fallbackTtlMs
          : Number.POSITIVE_INFINITY;
      if (expMs <= nowMs) {
        expiredKeys.push(obj.key);
        if (expiredKeys.length >= maxDelete) break;
      }
    }
    cursor = page.truncated && expiredKeys.length < maxDelete ? page.cursor : undefined;
  } while (cursor);

  for (let i = 0; i < expiredKeys.length; i += 100) {
    const batch = expiredKeys.slice(i, i + 100);
    if (batch.length > 0) {
      await bucket.delete(batch);
    }
  }

  return { scanned, deleted: expiredKeys.length, deletedKeys: expiredKeys };
}
