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
  CodeIcon,
  CpuIcon,
  CubeIcon,
  DatabaseIcon,
  FloppyDiskIcon,
  HardDrivesIcon,
  LightningIcon,
  MagicWandIcon,
  MoonIcon,
  PlayIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SunIcon,
  TerminalWindowIcon,
  WarningCircleIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CloudEvent,
  FindingRecord,
  JobLogEntry,
  JobRecord,
  OverviewResponse,
  RunnerConfig,
  SnapshotRecord,
} from "./types.ts";
import { FindingsTab } from "./FindingsTab.tsx";
import { useCloudSocket } from "./useCloudSocket.ts";
import {
  useSpockWasm,
  type WasmCheckReport,
  type WasmLintReport,
  type WasmValidateReport,
} from "./useSpockWasm.ts";

interface SpecPreset {
  id: string;
  label: string;
  filename: string;
  source: string;
}

const SPEC_PRESETS: SpecPreset[] = [
  {
    id: "counter",
    label: "Bounded Counter (passes)",
    filename: "spec/counter.spock",
    source: `struct State {
    n: 0..=4,
}

impl State {
    action init() -> State {
        State { n: 0 }
    }

    action inc(self) -> State {
        require self.n < 4;
        State { n: self.n + 1 }
    }

    action reset(self) -> State {
        require self.n == 4;
        State { n: 0 }
    }

    action next(self) -> State {
        any {
            self.inc(),
            self.reset(),
        }
    }

    fn bounded(self) -> Bool {
        self.n >= 0 && self.n <= 4
    }
}

model bounded_counter {
    init = State::init;
    next = State::next;
    invariants = [State::bounded];
}
`,
  },
  {
    id: "tcommit",
    label: "Two-Phase Commit (buggy abort)",
    filename: "spec/tcommit.spock",
    source: `// Two-phase commit: one abort guard is missing \`&& self.not_committed()\`.
type RM;

type RMState = | Working | Prepared | Committed | Aborted

struct State {
    rm_state: Map<RM, RMState>,
}

impl State {
    action init() -> State {
        State { rm_state: { rm -> Working for rm: RM } }
    }

    fn can_commit(self) -> Bool {
        all rm: RM { self.rm_state[rm] == Prepared || self.rm_state[rm] == Committed }
    }

    fn not_committed(self) -> Bool {
        all rm: RM { self.rm_state[rm] != Committed }
    }

    action prepare(self, rm: RM) -> State {
        require self.rm_state[rm] == Working;
        Self { ..self, rm_state: self.rm_state.update(rm, Prepared) }
    }

    action decide(self, rm: RM) -> State {
        any {
            {
                require self.rm_state[rm] == Prepared && self.can_commit();
                Self { ..self, rm_state: self.rm_state.update(rm, Committed) }
            },
            {
                require self.rm_state[rm] in {Working, Prepared};
                Self { ..self, rm_state: self.rm_state.update(rm, Aborted) }
            },
        }
    }

    action next(self) -> State {
        any rm: RM { any { self.prepare(rm), self.decide(rm) } }
    }

    fn consistent(self) -> Bool {
        all rm1: RM, rm2: RM { !(self.rm_state[rm1] == Aborted && self.rm_state[rm2] == Committed) }
    }
}

model three_rms {
    type RM = {r1, r2, r3};
    init = State::init;
    next = State::next;
    invariants = [State::consistent];
    deadlock = false;
}
`,
  },
  {
    id: "die-hard",
    label: "Die Hard Water Jugs",
    filename: "spec/die_hard.spock",
    source: `// Measure 4 gallons with a 3-gallon and a 5-gallon jug.
struct State {
    big: 0..=5,
    small: 0..=3,
}

fn min(m: Int, n: Int) -> Int {
    if m < n { m } else { n }
}

impl State {
    action init() -> State {
        State { big: 0, small: 0 }
    }

    action next(self) -> State {
        any {
            Self { ..self, small: 3 },
            Self { ..self, big: 5 },
            Self { ..self, small: 0 },
            Self { ..self, big: 0 },
            {
                let big = min(self.big + self.small, 5);
                State { big, small: self.small - (big - self.big) }
            },
            {
                let small = min(self.big + self.small, 3);
                State { big: self.big - (small - self.small), small }
            },
        }
    }

    fn not_solved(self) -> Bool {
        self.big != 4
    }
}

model die_hard {
    init = State::init;
    next = State::next;
    invariants = [State::not_solved];
}
`,
  },
];

async function readJsonSafe<T>(res: Response): Promise<{ ok: boolean; status: number; data: T | null; rawText: string }> {
  const rawText = await res.text();
  try {
    return { ok: res.ok, status: res.status, data: JSON.parse(rawText) as T, rawText };
  } catch {
    return { ok: res.ok, status: res.status, data: null, rawText };
  }
}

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
  const [findings, setFindings] = useState<FindingRecord[]>([]);
  const [config, setConfig] = useState<RunnerConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Jobs master-detail state
  const [jobFilter, setJobFilter] = useState<"all" | "running" | "failed">("all");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [logsByJob, setLogsByJob] = useState<Record<string, JobLogEntry[]>>({});
  const logEndRef = useRef<HTMLDivElement | null>(null);

  // Playground + spock.wasm browser state
  const [playSource, setPlaySource] = useState(SPEC_PRESETS[0].source);
  const [playFilename, setPlayFilename] = useState(SPEC_PRESETS[0].filename);
  const [playModel, setPlayModel] = useState("");
  const [playRunning, setPlayRunning] = useState(false);
  const [playError, setPlayError] = useState<string | null>(null);
  const [playNotice, setPlayNotice] = useState<string | null>(null);
  const wasm = useSpockWasm();
  const [validation, setValidation] = useState<WasmValidateReport | null>(null);
  const [validating, setValidating] = useState(false);
  const [lintReport, setLintReport] = useState<WasmLintReport | null>(null);
  const [linting, setLinting] = useState(false);
  const [localCheck, setLocalCheck] = useState<{ report: WasmCheckReport; ms: number } | null>(null);
  const [localChecking, setLocalChecking] = useState(false);
  const [formatting, setFormatting] = useState(false);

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
      setFindings(data.findings ?? []);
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
      } else if (event.type === "finding:created") {
        setFindings((prev) => [event.finding, ...prev.filter((f) => f.id !== event.finding.id)]);
      } else if (event.type === "finding:updated") {
        setFindings((prev) => {
          const exists = prev.some((f) => f.id === event.finding.id);
          return exists
            ? prev.map((f) => (f.id === event.finding.id ? event.finding : f))
            : [event.finding, ...prev];
        });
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

  // Live debounced validation in browser via spock.wasm
  useEffect(() => {
    if (wasm.status !== "ready") return;
    if (!playSource.trim()) {
      setValidation(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setValidating(true);
      void wasm
        .validate(playSource, {
          path: playFilename || "spec.spock",
          ...(playModel ? { model: playModel } : {}),
        })
        .then(({ result }) => {
          if (cancelled) return;
          setValidation(result);
          if (result.models.length > 0 && playModel && !result.models.includes(playModel)) {
            setPlayModel(result.models[0]);
          }
        })
        .catch(() => {
          // ignore cancelled calls
        })
        .finally(() => {
          if (!cancelled) setValidating(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [wasm.status, wasm.validate, playSource, playFilename, playModel]);

  async function formatInBrowser() {
    setFormatting(true);
    setPlayError(null);
    setPlayNotice(null);
    try {
      const { result, ms } = await wasm.format(playSource);
      setPlaySource(result);
      setPlayNotice(`Formatted in browser with spock.wasm (${ms.toFixed(1)}ms).`);
    } catch (err) {
      setPlayError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormatting(false);
    }
  }

  async function lintInBrowser() {
    setLinting(true);
    setPlayError(null);
    setPlayNotice(null);
    try {
      const { result, ms } = await wasm.lint(playSource, {
        path: playFilename || "spec.spock",
        ...(playModel ? { model: playModel } : {}),
        noSearch: false,
        maxDistinct: 50_000,
      });
      setLintReport(result);
      setPlayNotice(
        result.ok
          ? `Linted in browser (${result.lints.length} finding${result.lints.length === 1 ? "" : "s"} in ${ms.toFixed(0)}ms).`
          : "Spec has errors — fix diagnostics before linting.",
      );
    } catch (err) {
      setPlayError(err instanceof Error ? err.message : String(err));
    } finally {
      setLinting(false);
    }
  }

  async function checkInBrowser() {
    setLocalChecking(true);
    setPlayError(null);
    setPlayNotice(null);
    try {
      const { result, ms } = await wasm.check(playSource, {
        path: playFilename || "spec.spock",
        ...(playModel ? { model: playModel } : {}),
        maxDistinct: 250_000,
      });
      setLocalCheck({ report: result, ms });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== "cancelled") setPlayError(msg);
    } finally {
      setLocalChecking(false);
    }
  }

  async function runPlayground(kind: "check" | "prove", symbolic = false) {
    setPlayRunning(true);
    setPlayError(null);
    setPlayNotice(null);
    try {
      // Pre-flight validation in browser with spock.wasm before dispatching to a container.
      if (wasm.status === "ready") {
        const { result: checkVal } = await wasm.validate(playSource, {
          path: playFilename || "spec.spock",
          ...(playModel ? { model: playModel } : {}),
        });
        setValidation(checkVal);
        if (!checkVal.ok) {
          const first = checkVal.diagnostics[0];
          throw new Error(
            first
              ? `Fix spec error before running in container (${first.path}:${first.line}:${first.column}): ${first.message}`
              : "Spec failed browser validation — fix diagnostics before dispatching.",
          );
        }
      }

      const res = await fetch("/api/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind,
          source: playSource,
          filename: playFilename,
          ...(playModel ? { model: playModel } : {}),
          symbolic,
        }),
      });
      const parsed = await readJsonSafe<{ job_id?: string; error?: string }>(res);
      if (!parsed.ok) {
        throw new Error(
          parsed.data?.error ??
            (parsed.rawText.trim()
              ? `HTTP ${parsed.status}: ${parsed.rawText.slice(0, 300)}`
              : `HTTP ${parsed.status}`),
        );
      }
      if (parsed.data?.job_id) {
        setSelectedJobId(parsed.data.job_id);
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
      const parsed = await readJsonSafe<{ config?: RunnerConfig; error?: string }>(res);
      if (!parsed.ok) {
        throw new Error(
          parsed.data?.error ??
            (parsed.rawText.trim()
              ? `HTTP ${parsed.status}: ${parsed.rawText.slice(0, 300)}`
              : `HTTP ${parsed.status}`),
        );
      }
      if (parsed.data?.config) syncConfigForm(parsed.data.config);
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
              { value: "findings", label: `Findings (${findings.length})` },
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

        {/* TAB 0: VERIFIED 2-COMMIT FINDINGS */}
        {tab === "findings" && (
          <FindingsTab
            findings={findings}
            onFindingUpdated={(updated) =>
              setFindings((prev) =>
                prev.some((f) => f.id === updated.id)
                  ? prev.map((f) => (f.id === updated.id ? updated : f))
                  : [updated, ...prev],
              )
            }
          />
        )}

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

        {/* TAB 2: INTERACTIVE PLAYGROUND (spock.wasm browser pre-flight + Cloudflare Container) */}
        {tab === "run" && (
          <div className="space-y-4">
            <Surface className="rounded-xl border border-kumo-hairline bg-kumo-base p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Text as="h2" variant="heading3">Run Spock Spec</Text>
                    <Badge
                      variant={
                        wasm.status === "ready"
                          ? "success"
                          : wasm.status === "error"
                            ? "error"
                            : "outline"
                      }
                    >
                      {wasm.status === "ready"
                        ? "spock.wasm ready"
                        : wasm.status === "error"
                          ? "wasm unavailable"
                          : "loading spock.wasm…"}
                    </Badge>
                    {validation && (
                      <Badge variant={validation.ok ? "success" : "error"}>
                        {validating
                          ? "validating…"
                          : validation.ok
                            ? `valid${validation.model ? ` · ${validation.model}` : ""}`
                            : `${validation.diagnostics.length} error${validation.diagnostics.length === 1 ? "" : "s"}`}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-kumo-subtle mt-1">
                    Validates, formats, lints, and checks locally in your browser with <code>spock.wasm</code> before dispatching to an isolated Cloudflare Container.
                  </p>
                </div>

                {/* Browser WASM + Container Action Bar */}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={wasm.status !== "ready" || formatting}
                    icon={<CodeIcon size={14} />}
                    onClick={() => void formatInBrowser()}
                  >
                    {formatting ? "Formatting…" : "Format"}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={wasm.status !== "ready" || linting}
                    icon={<MagicWandIcon size={14} />}
                    onClick={() => void lintInBrowser()}
                  >
                    {linting ? "Linting…" : "Lint"}
                  </Button>
                  {localChecking ? (
                    <Button variant="secondary" size="sm" onClick={() => wasm.cancel()}>
                      Cancel WASM
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={wasm.status !== "ready" || (validation !== null && !validation.ok)}
                      icon={<LightningIcon size={14} weight="fill" />}
                      onClick={() => void checkInBrowser()}
                    >
                      Check (WASM)
                    </Button>
                  )}
                  <span className="hidden sm:inline-block h-5 w-px bg-kumo-hairline mx-0.5" />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={playRunning || (validation !== null && !validation.ok)}
                    icon={<PlayIcon size={14} weight="fill" />}
                    onClick={() => void runPlayground("check", false)}
                  >
                    {playRunning ? "Running…" : "Cloud Check"}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={playRunning || (validation !== null && !validation.ok)}
                    onClick={() => void runPlayground("check", true)}
                  >
                    --symbolic
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={playRunning || (validation !== null && !validation.ok)}
                    icon={<ShieldCheckIcon size={14} />}
                    onClick={() => void runPlayground("prove", false)}
                  >
                    Cloud Prove
                  </Button>
                </div>
              </div>

              {playError && (
                <Banner
                  icon={<WarningCircleIcon size={16} />}
                  title="Error"
                  description={playError}
                />
              )}
              {playNotice && !playError && (
                <Banner
                  icon={<CheckCircleIcon size={16} />}
                  title={playNotice}
                />
              )}

              {/* Presets, Spec path, Model selector */}
              <div className="flex flex-wrap items-end gap-3">
                <div className="w-56">
                  <Input
                    label="Spec path"
                    size="sm"
                    value={playFilename}
                    onChange={(e) => setPlayFilename(e.target.value)}
                  />
                </div>

                {validation && validation.models.length > 0 && (
                  <div className="space-y-1">
                    <label className="block text-xs font-medium text-kumo-default">Model</label>
                    <select
                      value={playModel || validation.model || validation.models[0] || ""}
                      onChange={(e) => setPlayModel(e.target.value)}
                      className="h-8 rounded-md border border-kumo-hairline bg-kumo-base px-2.5 text-xs font-mono text-kumo-default"
                    >
                      {validation.models.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-kumo-default">Examples</label>
                  <div className="flex flex-wrap gap-1.5">
                    {SPEC_PRESETS.map((preset) => (
                      <Button
                        key={preset.id}
                        size="xs"
                        variant={playFilename === preset.filename ? "primary" : "secondary"}
                        onClick={() => {
                          setPlayFilename(preset.filename);
                          setPlaySource(preset.source);
                          setPlayModel("");
                          setLintReport(null);
                          setLocalCheck(null);
                          setPlayError(null);
                          setPlayNotice(null);
                        }}
                      >
                        {preset.label}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>

              <textarea
                value={playSource}
                onChange={(e) => setPlaySource(e.target.value)}
                spellCheck={false}
                rows={18}
                className="w-full rounded-lg border border-kumo-hairline bg-kumo-recessed p-4 font-mono text-xs leading-relaxed text-kumo-default focus:outline-none focus:ring-2 focus:ring-kumo-brand"
              />

              {/* Live spock.wasm diagnostics */}
              {validation && !validation.ok && (
                <div className="rounded-lg border border-kumo-danger/40 bg-kumo-danger/5 p-3.5 space-y-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-kumo-danger">
                    <XCircleIcon size={15} weight="fill" />
                    <span>Browser Validation Failed ({validation.diagnostics.length})</span>
                  </div>
                  <ul className="space-y-1 font-mono text-xs">
                    {validation.diagnostics.map((d, idx) => (
                      <li key={idx} className="text-kumo-default">
                        <span className="text-kumo-subtle">
                          {d.path}:{d.line}:{d.column}
                        </span>{" "}
                        — {d.message}
                      </li>
                    ))}
                  </ul>
                  {validation.text && (
                    <pre className="mt-2 p-3 rounded-md bg-kumo-recessed border border-kumo-hairline font-mono text-[11px] overflow-x-auto whitespace-pre-wrap">
                      {validation.text}
                    </pre>
                  )}
                </div>
              )}

              {/* In-browser spock.wasm check result */}
              {localCheck && (
                <div className="rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-4 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <LightningIcon size={15} weight="fill" className="text-kumo-brand" />
                      <span className="text-xs font-semibold">
                        Browser Check Result (spock.wasm)
                      </span>
                      <Badge
                        variant={
                          localCheck.report.outcome === "ok" || localCheck.report.ok === true
                            ? "success"
                            : "error"
                        }
                      >
                        {String(localCheck.report.outcome ?? localCheck.report.verdict ?? "done")}
                      </Badge>
                    </div>
                    <span className="font-mono text-xs text-kumo-subtle">
                      {localCheck.ms.toFixed(1)}ms
                      {typeof localCheck.report.distinct === "number"
                        ? ` · ${localCheck.report.distinct.toLocaleString()} distinct states`
                        : ""}
                    </span>
                  </div>
                  {localCheck.report.text && (
                    <pre className="p-3 rounded-md bg-kumo-recessed border border-kumo-hairline font-mono text-xs overflow-x-auto whitespace-pre-wrap">
                      {localCheck.report.text}
                    </pre>
                  )}
                </div>
              )}

              {/* In-browser spock.wasm lint findings */}
              {lintReport && (
                <div className="rounded-lg border border-kumo-hairline bg-kumo-elevated/40 p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <MagicWandIcon size={15} className="text-kumo-brand" />
                      <span className="text-xs font-semibold">
                        Browser Lint Findings ({lintReport.lints.length})
                      </span>
                    </div>
                    {lintReport.model && (
                      <span className="font-mono text-xs text-kumo-subtle">
                        model: {lintReport.model}
                      </span>
                    )}
                  </div>
                  {lintReport.lints.length === 0 ? (
                    <p className="text-xs text-kumo-subtle">
                      No lint issues found — spec looks clean.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {lintReport.lints.map((f, idx) => (
                        <div
                          key={`${f.code}-${idx}`}
                          className="rounded-md border border-kumo-hairline bg-kumo-base p-3 space-y-1 text-xs"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={f.severity === "warning" ? "beta" : "info"}>
                              {f.severity}
                            </Badge>
                            <code className="font-mono font-semibold">{f.code}</code>
                            <Badge variant="outline">{f.class}</Badge>
                            {f.location?.line && (
                              <span className="font-mono text-kumo-subtle">
                                {f.location.file ?? playFilename}:{f.location.line}:{f.location.column ?? 1}
                              </span>
                            )}
                          </div>
                          <p className="text-kumo-default">{f.message}</p>
                          {f.fix && (
                            <p className="text-kumo-subtle font-mono text-[11px]">
                              Fix: {f.fix}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </Surface>
          </div>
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
