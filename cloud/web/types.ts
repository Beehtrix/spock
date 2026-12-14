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

export type FindingSeverity = "critical" | "high" | "medium" | "low";
export type FindingStatus =
  | "pending_verify"
  | "verifying"
  | "verified"
  | "rejected"
  | "review"
  | "pr_opened"
  | "merged"
  | "dismissed";

export interface FindingRecord {
  id: string;
  campaignId?: string;
  repo: string;
  baseSha: string;
  bugSlug: string;
  title: string;
  severity: FindingSeverity;
  ecosystem: string;
  visibility: "public" | "private";
  status: FindingStatus;
  dedupKey: string;
  spockSeed?: number;
  spockReplayCmd?: string;
  reproCmd: string;
  suiteCmd?: string;
  repoArtifactHash?: string;
  vendorArtifactHash?: string;
  summary?: string;
  rejectionReason?: string;
  verifierDurationMs?: number;
  reproExitCode?: number;
  fixExitCode?: number;
  suiteExitCode?: number;
  artifactRepo?: string;
  artifactRemote?: string;
  reproFiles: string[];
  fixFiles: string[];
  r2Prefix: string;
  hasBundle: boolean;
  prUrl?: string;
  user: string;
  createdAt: number;
  updatedAt: number;
  verifiedAt?: number;
}

export interface FindingDetailResponse {
  finding: FindingRecord;
  repro_patch: string;
  fix_patch: string;
  report_md: string;
  verifier_log: string;
  bundle_url: string | null;
}

export interface CampaignRecord {
  id: string;
  repo: string;
  baseSha: string;
  visibility: "public" | "private";
  ecosystem?: string;
  durationMs?: number;
  budgetUsd?: number;
  spentUsd: number;
  status: string;
  notes?: string;
  user: string;
  createdAt: number;
  updatedAt: number;
}

export interface CampaignLogEntry {
  seq: number;
  ts: number;
  level: "info" | "warn" | "error" | "tool" | "finding";
  message: string;
}

export interface CampaignAgentState {
  campaignId: string;
  repo: string;
  baseSha: string;
  visibility: "public" | "private";
  ecosystem: string;
  repoArtifactHash: string;
  model: string;
  gatewayId: string;
  status: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  durationMs: number;
  budgetUsd: number;
  spentUsd: number;
  maxIterations: number;
  iteration: number;
  inputTokens: number;
  outputTokens: number;
  containerMs: number;
  findingsSubmitted: number;
  findingsVerified: number;
  lastError?: string;
  summary?: string;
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
  findings?: FindingRecord[];
  campaigns?: CampaignRecord[];
}

export type CloudEvent =
  | { type: "hello"; ts: number }
  | { type: "pong"; ts: number }
  | { type: "job:created"; job: JobRecord }
  | { type: "job:updated"; job: JobRecord }
  | { type: "job:finished"; job: JobRecord }
  | { type: "job:log"; jobId: string; entry: JobLogEntry }
  | { type: "config:updated"; config: RunnerConfig }
  | { type: "snapshot:created"; snapshot: SnapshotRecord }
  | { type: "campaign:created"; campaign: CampaignRecord }
  | { type: "campaign:updated"; campaign: CampaignRecord }
  | { type: "campaign:log"; campaignId: string; entry: CampaignLogEntry }
  | { type: "finding:created"; finding: FindingRecord }
  | { type: "finding:updated"; finding: FindingRecord };
