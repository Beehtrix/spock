import {
  Badge,
  Banner,
  Button,
  ClipboardText,
  Empty,
  Input,
  Loader,
  Meter,
  RefreshButton,
  Surface,
  Switch,
  Tabs,
  Text,
} from "@cloudflare/kumo";
import {
  BroadcastIcon,
  CheckCircleIcon,
  CloudIcon,
  CpuIcon,
  CubeIcon,
  DatabaseIcon,
  FloppyDiskIcon,
  HardDrivesIcon,
  MoonIcon,
  PlayIcon,
  SlidersHorizontalIcon,
  SunIcon,
  TerminalWindowIcon,
  WarningCircleIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CloudEvent,
  JobLogEntry,
  JobRecord,
  OverviewResponse,
  RunnerConfig,
  SnapshotRecord,
} from "./types.ts";
import { useCloudSocket } from "./useCloudSocket.ts";

const DEFAULT_PLAYGROUND_SPEC = `struct Counter {
  n: 0..4,
}

impl Counter {
  init {
    yield Counter { n: 0 };
  }

  action inc {
    require self.n < 4;
    yield Counter { n: self.n + 1 };
  }

  action reset {
    require self.n == 4;
    yield Counter { n: 0 };
  }

  invariant bounded {
    self.n >= 0 && self.n <= 4
  }
}

model bounded_counter {
  state: Counter,
  init: Counter::init,
  next: Counter::inc | Counter::reset,
  invariants: [Counter::bounded],
}
`;

const INSTANCE_TYPES: RunnerConfig["defaultInstanceType"][] = [
  "lite",
  "basic",
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatAgo(ts: number): string {
  if (!ts) return "";
  const secs = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86400)}d ago`;
}

function statusBadgeVariant(status: JobRecord["status"]) {
  switch (status) {
    case "running":
      return "info" as const;
    case "passed":
      return "success" as const;
    case "failed":
    case "error":
      return "error" as const;
  }
}

function StatusIcon({ status }: { status: JobRecord["status"] }) {
  switch (status) {
    case "running":
      return <Loader size="sm" />;
    case "passed":
      return <CheckCircleIcon size={15} weight="fill" className="text-kumo-success shrink-0" />;
    case "failed":
      return <XCircleIcon size={15} weight="fill" className="text-kumo-danger shrink-0" />;
    case "error":
      return <WarningCircleIcon size={15} weight="fill" className="text-kumo-warning shrink-0" />;
  }
}

export function App() {
  const [tab, setTab] = useState("jobs");
  const [mode, setMode] = useState<"dark" | "light">(() =>
    document.documentElement.dataset.mode === "dark" ? "dark" : "light",
  );
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [snapshots, setSnapshots] = useState<SnapshotRecord[]>([]);
  const [config, setConfig] = useState<RunnerConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Jobs master-detail state
  const [jobFilter, setJobFilter] = useState<"all" | "running" | "failed">("all");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [logsByJob, setLogsByJob] = useState<Record<string, JobLogEntry[]>>({});
  const logEndRef = useRef<HTMLDivElement | null>(null);

  // Playground state
  const [playSource, setPlaySource] = useState(DEFAULT_PLAYGROUND_SPEC);
  const [playFilename, setPlayFilename] = useState("spec/counter.spock");
  const [playRunning, setPlayRunning] = useState(false);
  const [playError, setPlayError] = useState<string | null>(null);

  // Config form state
  const [cfgUnlimited, setCfgUnlimited] = useState(true);
  const [cfgMaxInstances, setCfgMaxInstances] = useState("32");
  const [cfgDefaultShards, setCfgDefaultShards] = useState("4");
  const [cfgInstanceType, setCfgInstanceType] =
    useState<RunnerConfig["defaultInstanceType"]>("standard-1");
  const [cfgTimeoutSec, setCfgTimeoutSec] = useState("300");
  const [cfgSaving, setCfgSaving] = useState(false);
  const [cfgNotice, setCfgNotice] = useState<string | null>(null);

  const syncConfigForm = useCallback((cfg: RunnerConfig) => {
    setConfig(cfg);
    setCfgUnlimited(cfg.maxInstances === null);
    if (cfg.maxInstances !== null) setCfgMaxInstances(String(cfg.maxInstances));
    setCfgDefaultShards(String(cfg.defaultShards));
    setCfgInstanceType(cfg.defaultInstanceType);
    setCfgTimeoutSec(String(Math.round(cfg.inactivityTimeoutMs / 1000)));
  }, []);

  const loadOverview = useCallback(async () => {
    try {
      setError(null);
      const res = await fetch("/api/overview");
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      const data = (await res.json()) as OverviewResponse;
      setOverview(data);
      const merged = [
        ...data.active_jobs,
        ...data.recent_jobs.filter((r) => !data.active_jobs.some((a) => a.id === r.id)),
      ];
      setJobs(merged);
      setSnapshots(data.snapshots ?? []);
      syncConfigForm(data.config);
      setSelectedJobId((prev) => prev ?? merged[0]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [syncConfigForm]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  // Fetch initial log history when selecting a job (live updates arrive via WebSocket).
  useEffect(() => {
    if (!selectedJobId) return;
    let cancelled = false;
    fetch(`/api/jobs/${encodeURIComponent(selectedJobId)}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ job: JobRecord; logs: JobLogEntry[] }>) : null))
      .then((data) => {
        if (cancelled || !data) return;
        setLogsByJob((prev) => ({ ...prev, [selectedJobId]: data.logs }));
        setJobs((prev) => prev.map((j) => (j.id === data.job.id ? data.job : j)));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [selectedJobId]);

  // Real-time WebSocket event reducer (zero polling!).
  const handleEvent = useCallback(
    (event: CloudEvent) => {
      if (event.type === "job:created") {
        setJobs((prev) => [event.job, ...prev.filter((j) => j.id !== event.job.id)]);
        setSelectedJobId((prev) => prev ?? event.job.id);
      } else if (event.type === "job:updated" || event.type === "job:finished") {
        setJobs((prev) => {
          const exists = prev.some((j) => j.id === event.job.id);
          return exists
            ? prev.map((j) => (j.id === event.job.id ? event.job : j))
            : [event.job, ...prev];
        });
      } else if (event.type === "job:log") {
        setLogsByJob((prev) => {
          const list = prev[event.jobId] ?? [];
          if (list.some((e) => e.seq === event.entry.seq)) return prev;
          return { ...prev, [event.jobId]: [...list, event.entry] };
        });
      } else if (event.type === "config:updated") {
        syncConfigForm(event.config);
      } else if (event.type === "snapshot:created") {
        setSnapshots((prev) => [
          event.snapshot,
          ...prev.filter((s) => s.id !== event.snapshot.id),
        ]);
      }
    },
    [syncConfigForm],
  );

  const wsStatus = useCloudSocket(handleEvent);

  const selectedLogs = selectedJobId ? (logsByJob[selectedJobId] ?? []) : [];
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [selectedLogs.length]);

  const toggleMode = () => {
    const next = mode === "dark" ? "light" : "dark";
    setMode(next);
    document.documentElement.dataset.mode = next;
    document.documentElement.style.colorScheme = next;
    try {
      localStorage.setItem("spock_cloud_mode", next);
    } catch {
      // ignore
    }
  };

  const runningCount = useMemo(
    () => jobs.filter((j) => j.status === "running").length,
    [jobs],
  );
  const filteredJobs = useMemo(() => {
    if (jobFilter === "running") return jobs.filter((j) => j.status === "running");
    if (jobFilter === "failed")
      return jobs.filter((j) => j.status === "failed" || j.status === "error");
    return jobs;
  }, [jobs, jobFilter]);

  const selectedJob = useMemo(
    () => jobs.find((j) => j.id === selectedJobId) ?? null,
    [jobs, selectedJobId],
  );

  async function runPlayground(kind: "check" | "prove", symbolic = false) {
    setPlayRunning(true);
    setPlayError(null);
    try {
      const res = await fetch("/api/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind,
          source: playSource,
          filename: playFilename,
          symbolic,
        }),
      });
      const data = (await res.json()) as { job_id?: string; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.job_id) {
        setSelectedJobId(data.job_id);
        setTab("jobs");
      }
    } catch (err) {
      setPlayError(err instanceof Error ? err.message : String(err));
    } finally {
      setPlayRunning(false);
    }
  }

  async function saveConfig(ev: React.FormEvent) {
    ev.preventDefault();
    setCfgSaving(true);
    setCfgNotice(null);
    try {
      const payload = {
        maxInstances: cfgUnlimited ? null : Math.max(1, Math.floor(Number(cfgMaxInstances) || 1)),
        defaultShards: Math.max(1, Math.floor(Number(cfgDefaultShards) || 4)),
        defaultInstanceType: cfgInstanceType,
        inactivityTimeoutMs: Math.max(5, Math.floor(Number(cfgTimeoutSec) || 300)) * 1000,
      };
      const res = await fetch("/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { config?: RunnerConfig; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.config) syncConfigForm(data.config);
      setCfgNotice("Saved live to KeystoneDB and synced across runners.");
    } catch (err) {
      setCfgNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setCfgSaving(false);
    }
  }

  const origin = typeof window !== "undefined" ? window.location.origin : "";

  return (
    <div className="min-h-screen bg-kumo-canvas text-kumo-default flex flex-col">
      {/* Top navigation bar */}
      <header className="sticky top-0 z-20 border-b border-kumo-hairline bg-kumo-base/90 backdrop-blur-md">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="size-8 rounded-lg bg-kumo-brand/15 border border-kumo-brand/30 flex items-center justify-center shrink-0">
              <CloudIcon size={18} weight="duotone" className="text-kumo-brand" />
            </div>
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-semibold tracking-tight text-sm sm:text-base truncate">
                spock cloud
              </span>
              {overview && (
                <Badge variant="outline">v{overview.version}</Badge>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Badge variant={wsStatus === "connected" ? "success" : "warning"}>
              <span className="inline-flex items-center gap-1.5">
                <BroadcastIcon size={12} weight="bold" />
                {wsStatus === "connected" ? "Live WS" : wsStatus}
              </span>
            </Badge>

            {overview?.user && (
              <span className="hidden md:inline-flex text-xs font-mono text-kumo-subtle px-2.5 py-1 rounded-md border border-kumo-hairline bg-kumo-elevated">
                {overview.user}
              </span>
            )}

            <RefreshButton onClick={() => void loadOverview()} aria-label="Refresh overview" />

            <Button
              variant="ghost"
              size="sm"
              shape="square"
              onClick={toggleMode}
              aria-label="Toggle color mode"
              icon={mode === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
            />
          </div>
        </div>
      </header>

      {/* Main content */}
      <main className="mx-auto w-full max-w-7xl px-4 sm:px-6 py-6 flex-1 flex flex-col gap-6">
        {error && (
          <Banner
            icon={<WarningCircleIcon size={18} />}
            title="Could not reach spock cloud API"
            description={error}
          />
        )}

        {/* KPI strip */}
        <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Surface className="p-4 rounded-xl border border-kumo-hairline bg-kumo-base">
            <div className="flex items-center justify-between text-xs text-kumo-subtle mb-1">
              <span>Running Jobs</span>
              <CpuIcon size={15} />
            </div>
            <div className="text-2xl font-semibold font-mono tracking-tight">
              {loading ? "–" : runningCount}
            </div>
            <div className="text-xs text-kumo-subtle mt-1 font-mono">
              {jobs.length} total tracked
            </div>
          </Surface>

          <Surface className="p-4 rounded-xl border border-kumo-hairline bg-kumo-base">
            <div className="flex items-center justify-between text-xs text-kumo-subtle mb-1">
              <span>Container Pool</span>
              <CubeIcon size={15} />
            </div>
            <div className="text-2xl font-semibold font-mono tracking-tight">
              {config ? (config.maxInstances === null ? "Unlimited" : config.maxInstances) : "–"}
            </div>
            <div className="text-xs text-kumo-subtle mt-1 font-mono">
              {config
                ? `${config.defaultInstanceType} · idle ${Math.round(config.inactivityTimeoutMs / 1000)}s`
                : "loading…"}
            </div>
          </Surface>

          <Surface className="p-4 rounded-xl border border-kumo-hairline bg-kumo-base">
            <div className="flex items-center justify-between text-xs text-kumo-subtle mb-1">
              <span>KeystoneDB</span>
              <DatabaseIcon size={15} />
            </div>
            <div className="text-2xl font-semibold font-mono tracking-tight">
              {overview?.storage.artifacts ? overview.storage.artifacts.rows : "Ready"}
            </div>
            <div className="text-xs text-kumo-subtle mt-1 font-mono">
              {overview?.storage.artifacts
                ? `${formatBytes(overview.storage.artifacts.liveBytes)} · ${overview.storage.artifacts.shards} shard(s)`
                : "artifacts · jobs · config"}
            </div>
          </Surface>

          <Surface className="p-4 rounded-xl border border-kumo-hairline bg-kumo-base">
            <div className="flex items-center justify-between text-xs text-kumo-subtle mb-1">
              <span>R2 Snapshots</span>
              <HardDrivesIcon size={15} />
            </div>
            <div className="text-2xl font-semibold font-mono tracking-tight">
              {loading ? "–" : snapshots.length}
            </div>
            <div className="text-xs text-kumo-subtle mt-1 font-mono">
              WASI state &amp; .cwasm
            </div>
          </Surface>
        </section>

        {/* Primary navigation tabs */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs
            variant="segmented"
            value={tab}
            onValueChange={setTab}
            tabs={[
              { value: "jobs", label: `Jobs (${jobs.length})` },
              { value: "run", label: "Run Spec" },
              { value: "snapshots", label: `Snapshots (${snapshots.length})` },
              { value: "settings", label: "Config & CLI" },
            ]}
          />

          {tab === "jobs" && (
            <div className="flex items-center gap-1.5">
              {(["all", "running", "failed"] as const).map((f) => (
                <Button
                  key={f}
                  size="sm"
                  variant={jobFilter === f ? "primary" : "ghost"}
                  onClick={() => setJobFilter(f)}
                >
                  {f[0].toUpperCase() + f.slice(1)}
                </Button>
              ))}
            </div>
          )}
        </div>

        {/* TAB 1: JOBS & LIVE WEBSOCKET LOG STREAM */}
        {tab === "jobs" && (
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <Surface className="lg:col-span-5 rounded-xl border border-kumo-hairline bg-kumo-base overflow-hidden">
              <div className="px-4 py-3 border-b border-kumo-hairline flex items-center justify-between">
                <Text as="h2" variant="heading3">Executions</Text>
                <span className="text-xs font-mono text-kumo-subtle">
                  {filteredJobs.length} shown
                </span>
              </div>

              {filteredJobs.length === 0 ? (
                <div className="p-6">
                  <Empty
                    size="sm"
                    icon={<TerminalWindowIcon size={28} />}
                    title="No jobs yet"
                    description="Run a spec from the Run Spec tab or connect your CLI."
                    commandLine={`spock cloud connect ${origin} --default`}
                  />
                </div>
              ) : (
                <div className="divide-y divide-kumo-hairline max-h-[540px] overflow-y-auto">
                  {filteredJobs.map((job) => {
                    const selected = job.id === selectedJobId;
                    return (
                      <button
                        key={job.id}
                        type="button"
                        onClick={() => setSelectedJobId(job.id)}
                        className={`w-full text-left px-4 py-3 transition-colors flex flex-col gap-2 ${
                          selected
                            ? "bg-kumo-brand/10 border-l-2 border-l-kumo-brand"
                            : "hover:bg-kumo-tint/60"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <StatusIcon status={job.status} />
                            <span className="font-mono text-xs font-semibold uppercase text-kumo-subtle">
                              {job.kind}
                            </span>
                            <span className="font-mono text-sm truncate">
                              {job.spec}
                              {job.testName ? `::${job.testName}` : ""}
                            </span>
                          </div>
                          <Badge variant={statusBadgeVariant(job.status)}>{job.status}</Badge>
                        </div>

                        <div className="flex items-center justify-between text-xs font-mono text-kumo-subtle gap-2">
                          <span className="truncate">
                            {job.shardsCompleted}/{job.shardsRequested} shards
                            {job.wallMs != null ? ` · ${job.wallMs}ms` : ""}
                            {job.summary ? ` · ${job.summary}` : ""}
                          </span>
                          <span className="shrink-0">{formatAgo(job.startedAt)}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </Surface>

            {/* Right: Live terminal log viewer */}
            <Surface className="lg:col-span-7 rounded-xl border border-kumo-hairline bg-kumo-base overflow-hidden flex flex-col">
              <div className="px-4 py-3 border-b border-kumo-hairline flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <TerminalWindowIcon size={16} className="text-kumo-subtle shrink-0" />
                  <span className="font-mono text-sm font-medium truncate">
                    {selectedJob
                      ? `${selectedJob.kind} · ${selectedJob.spec}${selectedJob.testName ? `::${selectedJob.testName}` : ""}`
                      : "Live Log Stream"}
                  </span>
                </div>
                {selectedJob && (
                  <div className="flex items-center gap-2">
                    <Badge variant={statusBadgeVariant(selectedJob.status)}>
                      {selectedJob.status}
                    </Badge>
                    <span className="text-xs font-mono text-kumo-subtle">
                      {selectedJob.id.slice(0, 8)}
                    </span>
                  </div>
                )}
              </div>

              {selectedJob && selectedJob.shardsRequested > 1 && (
                <div className="px-4 py-3 border-b border-kumo-hairline bg-kumo-elevated/50">
                  <Meter
                    label="Container Shard Progress"
                    value={selectedJob.shardsCompleted}
                    max={selectedJob.shardsRequested}
                    customValue={`${selectedJob.shardsCompleted} / ${selectedJob.shardsRequested} shards`}
                  />
                </div>
              )}

              <div className="p-4 bg-kumo-recessed font-mono text-xs leading-relaxed h-[420px] overflow-y-auto space-y-1">
                {!selectedJob ? (
                  <div className="text-kumo-subtle">
                    Select any job on the left to watch real-time logs streamed over WebSockets.
                  </div>
                ) : selectedLogs.length === 0 ? (
                  <div className="text-kumo-subtle">Waiting for container log lines…</div>
                ) : (
                  selectedLogs.map((entry) => (
                    <div key={entry.seq} className="flex gap-2 break-words">
                      <span className="text-kumo-inactive shrink-0">
                        {new Date(entry.ts).toISOString().slice(11, 23)}
                      </span>
                      <span
                        className={`shrink-0 uppercase ${
                          entry.level === "error"
                            ? "text-kumo-danger"
                            : entry.level === "warn"
                              ? "text-kumo-warning"
                              : "text-kumo-info"
                        }`}
                      >
                        [{entry.level}]
                      </span>
                      <span className="text-kumo-subtle shrink-0">[{entry.runnerId}]</span>
                      <span className="whitespace-pre-wrap text-kumo-default">
                        {entry.message}
                      </span>
                    </div>
                  ))
                )}

                {selectedJob?.output !== undefined && (
                  <details className="pt-3 border-t border-kumo-hairline mt-3">
                    <summary className="cursor-pointer text-kumo-subtle hover:text-kumo-default">
                      Structured JSON Output
                    </summary>
                    <pre className="mt-2 p-3 rounded-lg bg-kumo-base border border-kumo-hairline overflow-x-auto text-[11px]">
                      {JSON.stringify(selectedJob.output, null, 2)}
                    </pre>
                  </details>
                )}
                <div ref={logEndRef} />
              </div>
            </Surface>
          </section>
        )}

        {/* TAB 2: INTERACTIVE PLAYGROUND */}
        {tab === "run" && (
          <Surface className="rounded-xl border border-kumo-hairline bg-kumo-base p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <Text as="h2" variant="heading3">Run Spock in a Live Container</Text>
                <p className="text-xs text-kumo-subtle mt-0.5">
                  Uploads to KeystoneDB, dispatches to an isolated Cloudflare Container, and streams output over WebSockets.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={playRunning}
                  icon={<PlayIcon size={14} weight="fill" />}
                  onClick={() => void runPlayground("check", false)}
                >
                  {playRunning ? "Running…" : "spock check"}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={playRunning}
                  onClick={() => void runPlayground("check", true)}
                >
                  check --symbolic
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={playRunning}
                  onClick={() => void runPlayground("prove", false)}
                >
                  spock prove
                </Button>
              </div>
            </div>

            {playError && (
              <Banner
                icon={<WarningCircleIcon size={16} />}
                title="Run failed"
                description={playError}
              />
            )}

            <div className="max-w-xs">
              <Input
                label="Spec path"
                size="sm"
                value={playFilename}
                onChange={(e) => setPlayFilename(e.target.value)}
              />
            </div>

            <textarea
              value={playSource}
              onChange={(e) => setPlaySource(e.target.value)}
              spellCheck={false}
              rows={18}
              className="w-full rounded-lg border border-kumo-hairline bg-kumo-recessed p-4 font-mono text-xs leading-relaxed text-kumo-default focus:outline-none focus:ring-2 focus:ring-kumo-brand"
            />
          </Surface>
        )}

        {/* TAB 3: R2 DST WASI SNAPSHOTS */}
        {tab === "snapshots" && (
          <Surface className="rounded-xl border border-kumo-hairline bg-kumo-base overflow-hidden">
            <div className="px-5 py-4 border-b border-kumo-hairline flex items-center justify-between">
              <div>
                <Text as="h2" variant="heading3">R2 DST WASI Snapshots</Text>
                <p className="text-xs text-kumo-subtle mt-0.5">
                  Pre-compiled <code>.cwasm</code> binaries and WASI memory+clock state snapshots for parallel branching search.
                </p>
              </div>
              <Badge variant="outline">R2: spock-cloud-snapshots</Badge>
            </div>

            {snapshots.length === 0 ? (
              <div className="p-8">
                <Empty
                  icon={<HardDrivesIcon size={30} />}
                  title="No snapshots in R2 yet"
                  description="Capture a WASI state snapshot or precompile a .cwasm via POST /v1/snapshots, then branch across containers with --snapshot."
                  commandLine="spock test --cloud --shards 16 --snapshot <SNAPSHOT_ID>"
                />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs font-mono">
                  <thead className="border-b border-kumo-hairline text-kumo-subtle bg-kumo-elevated/40">
                    <tr>
                      <th className="px-4 py-2.5">Kind</th>
                      <th className="px-4 py-2.5">Snapshot ID</th>
                      <th className="px-4 py-2.5">WASM Hash</th>
                      <th className="px-4 py-2.5">Size</th>
                      <th className="px-4 py-2.5">Seed / Steps</th>
                      <th className="px-4 py-2.5">Created</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-kumo-hairline">
                    {snapshots.map((s) => (
                      <tr key={s.id} className="hover:bg-kumo-tint/40">
                        <td className="px-4 py-3">
                          <Badge variant={s.kind === "cwasm" ? "info" : "purple"}>
                            {s.kind}
                          </Badge>
                        </td>
                        <td className="px-4 py-3 max-w-[220px]">
                          <ClipboardText size="sm" text={s.id.slice(0, 16) + "…"} textToCopy={s.id} />
                        </td>
                        <td className="px-4 py-3 text-kumo-subtle">
                          {s.wasmHash ? s.wasmHash.slice(0, 12) : "—"}
                        </td>
                        <td className="px-4 py-3">{formatBytes(s.size)}</td>
                        <td className="px-4 py-3 text-kumo-subtle">
                          {s.seed !== undefined ? `seed=${s.seed}, steps=${s.steps ?? "?"}` : "—"}
                        </td>
                        <td className="px-4 py-3 text-kumo-subtle">{formatAgo(s.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Surface>
        )}

        {/* TAB 4: KEYSTONEDB RUNNER CONFIG & CLI/MCP */}
        {tab === "settings" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Surface className="rounded-xl border border-kumo-hairline bg-kumo-base p-5 space-y-5">
              <div className="flex items-center gap-2">
                <SlidersHorizontalIcon size={18} className="text-kumo-brand" />
                <div>
                  <Text as="h2" variant="heading3">Runner Configuration</Text>
                  <p className="text-xs text-kumo-subtle">
                    Stored live in KeystoneDB — updates take effect immediately with zero redeploy.
                  </p>
                </div>
              </div>

              <form onSubmit={(e) => void saveConfig(e)} className="space-y-4">
                <Switch
                  label="Unlimited container instances (scale as needed)"
                  checked={cfgUnlimited}
                  onCheckedChange={setCfgUnlimited}
                />

                {!cfgUnlimited && (
                  <Input
                    label="Max concurrent container instances"
                    type="number"
                    min={1}
                    value={cfgMaxInstances}
                    onChange={(e) => setCfgMaxInstances(e.target.value)}
                  />
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Input
                    label="Default shards"
                    type="number"
                    min={1}
                    value={cfgDefaultShards}
                    onChange={(e) => setCfgDefaultShards(e.target.value)}
                  />

                  <Input
                    label="Inactivity timeout (seconds)"
                    type="number"
                    min={5}
                    value={cfgTimeoutSec}
                    onChange={(e) => setCfgTimeoutSec(e.target.value)}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium mb-1.5">
                    Default container instance type
                  </label>
                  <select
                    value={cfgInstanceType}
                    onChange={(e) =>
                      setCfgInstanceType(e.target.value as RunnerConfig["defaultInstanceType"])
                    }
                    className="w-full h-9 rounded-lg border border-kumo-hairline bg-kumo-base px-3 font-mono text-sm text-kumo-default focus:outline-none focus:ring-2 focus:ring-kumo-brand"
                  >
                    {INSTANCE_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>

                {cfgNotice && (
                  <div className="text-xs font-mono text-kumo-subtle">{cfgNotice}</div>
                )}

                <Button
                  type="submit"
                  variant="primary"
                  disabled={cfgSaving}
                  icon={<FloppyDiskIcon size={15} />}
                >
                  {cfgSaving ? "Saving…" : "Save to KeystoneDB"}
                </Button>
              </form>
            </Surface>

            <Surface className="rounded-xl border border-kumo-hairline bg-kumo-base p-5 space-y-5">
              <div>
                <Text as="h2" variant="heading3">CLI &amp; Remote MCP</Text>
                <p className="text-xs text-kumo-subtle mt-0.5">
                  Zero manual tokens — authenticates automatically through Cloudflare Access.
                </p>
              </div>

              <div className="space-y-3">
                <div>
                  <div className="text-xs font-medium text-kumo-subtle mb-1">
                    Connect `spock` CLI
                  </div>
                  <ClipboardText
                    size="base"
                    text={`spock cloud connect ${origin} --default`}
                  />
                </div>

                <div>
                  <div className="text-xs font-medium text-kumo-subtle mb-1">
                    Streamable HTTP MCP Endpoint
                  </div>
                  <ClipboardText size="base" text={`${origin}/mcp`} />
                </div>

                <div>
                  <div className="text-xs font-medium text-kumo-subtle mb-1">
                    Live WebSocket Event Stream
                  </div>
                  <ClipboardText
                    size="base"
                    text={`${origin.replace(/^http/, "ws")}/ws`}
                  />
                </div>

                <div>
                  <div className="text-xs font-medium text-kumo-subtle mb-1">
                    Tune runner limits from CLI
                  </div>
                  <ClipboardText
                    size="base"
                    text="spock cloud config --max-instances unlimited --inactivity-timeout-ms 300000"
                  />
                </div>
              </div>
            </Surface>
          </div>
        )}
      </main>
    </div>
  );
}
