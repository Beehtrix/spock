export type JobKind = "test" | "check" | "prove";
export type JobStatus = "running" | "passed" | "failed" | "error" | "cancelled";

export interface JobRecord {
  id: string;
  kind: JobKind;
  status: JobStatus;
  spec: string;
  testName?: string;
  user: string;
  shardsRequested: number;
  shardsCompleted: number;
  startedAt: number;
  finishedAt?: number;
  updatedAt: number;
  wallMs?: number;
  failedSeed?: number | null;
  runnerIds: string[];
  summary?: string;
  output?: unknown;
}

export interface JobLogEntry {
  seq: number;
  ts: number;
  level: "info" | "warn" | "error";
  runnerId: string;
  message: string;
}

export interface RunnerConfig {
  maxInstances: number | null;
  defaultShards: number;
  defaultInstanceType: "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";
  inactivityTimeoutMs: number;
  updatedAt: number;
  updatedBy?: string;
}

export interface SnapshotRecord {
  id: string;
  kind: "wasi-state" | "cwasm";
  wasmHash: string;
  r2Key: string;
  size: number;
  seed?: number;
  steps?: number;
  virtualNs?: number;
  memoryBytes?: number;
  label?: string;
  user: string;
  createdAt: number;
}

export interface OverviewResponse {
  service: string;
  version: string;
  user: string;
  auth_mode: string;
  runtimes: string[];
  mcp_endpoint: string;
  ws_endpoint: string;
  config: RunnerConfig;
  storage: {
    engine: string;
    artifacts?: { rows: number; liveBytes: number; shards: number };
    jobs?: { rows: number; liveBytes: number; shards: number };
  };
  active_jobs: JobRecord[];
  recent_jobs: JobRecord[];
  snapshots: SnapshotRecord[];
}

export type CloudEvent =
  | { type: "hello"; ts: number }
  | { type: "pong"; ts: number }
  | { type: "job:created"; job: JobRecord }
  | { type: "job:updated"; job: JobRecord }
  | { type: "job:finished"; job: JobRecord }
  | { type: "job:log"; jobId: string; entry: JobLogEntry }
  | { type: "config:updated"; config: RunnerConfig }
  | { type: "snapshot:created"; snapshot: SnapshotRecord };
