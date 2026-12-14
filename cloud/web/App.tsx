import {
  Badge,
  Banner,
  Button,
  ClipboardText,
  Empty,
  Input,
  Loader,
  RefreshButton,
  Switch,
} from "@cloudflare/kumo";
import {
  BugIcon,
  CheckCircleIcon,
  CodeIcon,
  FloppyDiskIcon,
  HardDrivesIcon,
  LightningIcon,
  ListIcon,
  MagicWandIcon,
  MoonIcon,
  PlayIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  StopCircleIcon,
  SunIcon,
  TerminalWindowIcon,
  WarningCircleIcon,
  XCircleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FindingsTab } from "./FindingsTab.tsx";
import type {
  CloudEvent,
  FindingRecord,
  JobLogEntry,
  JobRecord,
  OverviewResponse,
  RunnerConfig,
  SnapshotRecord,
} from "./types.ts";
import { useCloudSocket } from "./useCloudSocket.ts";
import {
  useSpockWasm,
  type WasmCheckReport,
  type WasmLintReport,
  type WasmValidateReport,
} from "./useSpockWasm.ts";

type NavSection = "findings" | "jobs" | "run" | "snapshots" | "settings";

interface SpecPreset {
  id: string;
  label: string;
  filename: string;
  source: string;
}

const SPEC_PRESETS: SpecPreset[] = [
  {
    id: "counter",
    label: "Counter",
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
    label: "2PC (bug)",
    filename: "spec/tcommit.spock",
    source: `type RM;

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
    label: "Die Hard",
    filename: "spec/die_hard.spock",
    source: `struct State {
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

async function readJsonSafe<T>(
  res: Response,
): Promise<{ ok: boolean; status: number; data: T | null; rawText: string }> {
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
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h`;
  return `${Math.round(secs / 86400)}d`;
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
      return <CheckCircleIcon size={13} weight="fill" className="text-emerald-500 shrink-0" />;
    case "failed":
      return <XCircleIcon size={13} weight="fill" className="text-rose-500 shrink-0" />;
    case "error":
      return <WarningCircleIcon size={13} weight="fill" className="text-amber-500 shrink-0" />;
  }
}

const SECTION_TITLE: Record<NavSection, string> = {
  findings: "Findings",
  jobs: "Jobs",
  run: "Playground",
  snapshots: "Snapshots",
  settings: "Settings",
};

export function App() {
  const [tab, setTab] = useState<NavSection>("findings");
  const [sidebarOpen, setSidebarOpen] = useState(false);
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

  const [jobFilter, setJobFilter] = useState<"all" | "running" | "failed">("all");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [logsByJob, setLogsByJob] = useState<Record<string, JobLogEntry[]>>({});
  const [cancellingJob, setCancellingJob] = useState(false);
  const logEndRef = useRef<HTMLDivElement | null>(null);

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

  const runningCount = useMemo(() => jobs.filter((j) => j.status === "running").length, [jobs]);
  const failedCount = useMemo(
    () => jobs.filter((j) => j.status === "failed" || j.status === "error").length,
    [jobs],
  );
  const verifiedFindingsCount = useMemo(
    () => findings.filter((f) => f.status === "verified" || f.status === "review").length,
    [findings],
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
        .catch(() => {})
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
      setPlayNotice(`Formatted (${ms.toFixed(1)}ms)`);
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
          ? `${result.lints.length} lint finding${result.lints.length === 1 ? "" : "s"} (${ms.toFixed(0)}ms)`
          : "Fix diagnostics before linting.",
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

  async function runPlayground(kind: "check" | "prove") {
    setPlayRunning(true);
    setPlayError(null);
    setPlayNotice(null);
    try {
      if (wasm.status === "ready") {
        const { result: checkVal } = await wasm.validate(playSource, {
          path: playFilename || "spec.spock",
          ...(playModel ? { model: playModel } : {}),
        });
        setValidation(checkVal);
        if (!checkVal.ok) {
          const first = checkVal.diagnostics[0];
          throw new Error(
            first ? `${first.path}:${first.line}:${first.column}: ${first.message}` : "Spec has errors.",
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
          symbolic: false,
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

  async function cancelSelectedJob() {
    if (!selectedJob || selectedJob.status !== "running") return;
    setCancellingJob(true);
    try {
      await fetch(`/api/jobs/${encodeURIComponent(selectedJob.id)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "cancelled" }),
      });
    } finally {
      setCancellingJob(false);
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
        throw new Error(parsed.data?.error ?? `HTTP ${parsed.status}`);
      }
      if (parsed.data?.config) syncConfigForm(parsed.data.config);
      setCfgNotice("Saved.");
    } catch (err) {
      setCfgNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setCfgSaving(false);
    }
  }

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const selectNav = (next: NavSection) => {
    setTab(next);
    setSidebarOpen(false);
  };

  const navItemClass = (active: boolean) =>
    `w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
      active
        ? "bg-[var(--spock-sidebar-active)] text-[var(--spock-teal-deep)] font-semibold"
        : "text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar-hover)] hover:text-[var(--spock-ink)]"
    }`;

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[var(--spock-sidebar)] border-r border-[var(--spock-hair)] select-none">
      {/* Exact spock.leostera.dev wordmark */}
      <div className="h-11 px-3.5 flex items-center justify-between border-b border-[var(--spock-hair)] shrink-0">
        <button
          type="button"
          onClick={() => selectNav("findings")}
          className="spock-wordmark hover:opacity-85 transition-opacity"
        >
          <img className="spock-mark" src="/spock.svg" width={28} height={28} alt="" />
          <span>spock</span>
        </button>

        <div className="flex items-center gap-1.5">
          {overview && (
            <span className="text-[10px] font-mono text-[var(--spock-ink-3)]">
              v{overview.version}
            </span>
          )}
          <span
            title={wsStatus === "connected" ? "Live" : wsStatus}
            className={`size-2 rounded-full ${
              wsStatus === "connected" ? "bg-emerald-500" : "bg-amber-500"
            }`}
          />
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close sidebar"
            className="lg:hidden p-1 rounded text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar-hover)]"
          >
            <XIcon size={15} />
          </button>
        </div>
      </div>

      {/* Dense Navigation */}
      <nav className="flex-1 overflow-y-auto px-2 py-2.5 space-y-0.5">
        <button type="button" onClick={() => selectNav("findings")} className={navItemClass(tab === "findings")}>
          <span className="flex items-center gap-2 min-w-0">
            <BugIcon size={15} weight={tab === "findings" ? "fill" : "regular"} />
            <span className="truncate">Findings</span>
          </span>
          <span className="text-[10px] font-mono text-[var(--spock-ink-3)]">
            {verifiedFindingsCount > 0 ? `${verifiedFindingsCount}/${findings.length}` : findings.length}
          </span>
        </button>

        <button type="button" onClick={() => selectNav("jobs")} className={navItemClass(tab === "jobs")}>
          <span className="flex items-center gap-2 min-w-0">
            <TerminalWindowIcon size={15} weight={tab === "jobs" ? "fill" : "regular"} />
            <span className="truncate">Jobs</span>
          </span>
          <span className="text-[10px] font-mono text-[var(--spock-ink-3)]">
            {runningCount > 0 ? `${runningCount}/${jobs.length}` : jobs.length}
          </span>
        </button>

        <button type="button" onClick={() => selectNav("run")} className={navItemClass(tab === "run")}>
          <span className="flex items-center gap-2 min-w-0">
            <CodeIcon size={15} weight={tab === "run" ? "fill" : "regular"} />
            <span className="truncate">Playground</span>
          </span>
        </button>

        <button type="button" onClick={() => selectNav("snapshots")} className={navItemClass(tab === "snapshots")}>
          <span className="flex items-center gap-2 min-w-0">
            <HardDrivesIcon size={15} weight={tab === "snapshots" ? "fill" : "regular"} />
            <span className="truncate">Snapshots</span>
          </span>
          <span className="text-[10px] font-mono text-[var(--spock-ink-3)]">{snapshots.length}</span>
        </button>

        <button type="button" onClick={() => selectNav("settings")} className={navItemClass(tab === "settings")}>
          <span className="flex items-center gap-2 min-w-0">
            <SlidersHorizontalIcon size={15} weight={tab === "settings" ? "fill" : "regular"} />
            <span className="truncate">Settings</span>
          </span>
        </button>
      </nav>

      {/* Compact Metrics */}
      <div className="px-3 py-2 border-t border-[var(--spock-hair)] space-y-1 text-[11px] font-mono shrink-0">
        <div className="flex items-center justify-between text-[var(--spock-ink-3)]">
          <span>Runners</span>
          <span className="text-[var(--spock-ink)]">
            {config ? `${config.maxInstances === null ? "∞" : config.maxInstances} · ${config.defaultInstanceType}` : "—"}
          </span>
        </div>
        <div className="flex items-center justify-between text-[var(--spock-ink-3)]">
          <span>Active</span>
          <span className="text-[var(--spock-ink)]">{loading ? "—" : runningCount}</span>
        </div>
        <div className="flex items-center justify-between text-[var(--spock-ink-3)]">
          <span>Cache</span>
          <span className="text-[var(--spock-ink)]">
            {overview?.storage.artifacts
              ? `${overview.storage.artifacts.rows} · ${formatBytes(overview.storage.artifacts.liveBytes)}`
              : "—"}
          </span>
        </div>
      </div>

      {/* Compact User + Controls */}
      <div className="px-2.5 py-2 border-t border-[var(--spock-hair)] flex items-center justify-between gap-1.5 shrink-0">
        <span className="text-[11px] font-mono text-[var(--spock-ink-2)] truncate">
          {overview?.user ?? "spock"}
        </span>
        <div className="flex items-center gap-0.5 shrink-0">
          <RefreshButton onClick={() => void loadOverview()} aria-label="Refresh" />
          <button
            type="button"
            onClick={toggleMode}
            aria-label="Toggle color mode"
            className="size-7 rounded flex items-center justify-center text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar-hover)] hover:text-[var(--spock-ink)]"
          >
            {mode === "dark" ? <SunIcon size={14} /> : <MoonIcon size={14} />}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-[var(--spock-paper)] text-[var(--spock-ink)]">
      <aside className="hidden lg:block w-[212px] shrink-0 h-full">{sidebarContent}</aside>

      {sidebarOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div className="w-[228px] max-w-[80vw] h-full shadow-2xl">{sidebarContent}</div>
          <button
            type="button"
            aria-label="Close navigation"
            onClick={() => setSidebarOpen(false)}
            className="flex-1 bg-black/45"
          />
        </div>
      )}

      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
        {/* Compact 44px Contextual Bar */}
        <header className="h-11 px-3 sm:px-4 border-b border-[var(--spock-hair)] bg-[var(--spock-surface)] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-1 -ml-1 rounded text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar)]"
            >
              <ListIcon size={17} />
            </button>
            <h1 className="font-display font-bold text-sm tracking-tight truncate">
              {SECTION_TITLE[tab]}
            </h1>
            {tab === "findings" && (
              <span className="text-[11px] font-mono text-[var(--spock-ink-3)]">
                {findings.length} total · {verifiedFindingsCount} verified
              </span>
            )}
            {tab === "jobs" && (
              <span className="text-[11px] font-mono text-[var(--spock-ink-3)]">
                {runningCount} running · {failedCount} failed · {jobs.length} total
              </span>
            )}
            {tab === "snapshots" && (
              <span className="text-[11px] font-mono text-[var(--spock-ink-3)]">
                {snapshots.length} stored
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {tab === "jobs" && (
              <>
                <div className="inline-flex items-center rounded-md border border-[var(--spock-hair)] bg-[var(--spock-paper)] p-0.5">
                  {(["all", "running", "failed"] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setJobFilter(f)}
                      className={`px-2 py-0.5 rounded text-[11px] font-mono transition-colors ${
                        jobFilter === f
                          ? "bg-[var(--spock-teal)] text-white"
                          : "text-[var(--spock-ink-2)] hover:text-[var(--spock-ink)]"
                      }`}
                    >
                      {f}
                    </button>
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<PlayIcon size={12} weight="fill" />}
                  onClick={() => setTab("run")}
                >
                  Run
                </Button>
              </>
            )}

            {tab === "run" && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={wasm.status !== "ready" || formatting}
                  icon={<CodeIcon size={13} />}
                  onClick={() => void formatInBrowser()}
                >
                  Format
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={wasm.status !== "ready" || linting}
                  icon={<MagicWandIcon size={13} />}
                  onClick={() => void lintInBrowser()}
                >
                  Lint
                </Button>
                {localChecking ? (
                  <Button variant="secondary" size="sm" onClick={() => wasm.cancel()}>
                    Cancel
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={wasm.status !== "ready" || (validation !== null && !validation.ok)}
                    icon={<LightningIcon size={13} weight="fill" />}
                    onClick={() => void checkInBrowser()}
                  >
                    Check
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={playRunning || (validation !== null && !validation.ok)}
                  icon={<PlayIcon size={13} weight="fill" />}
                  onClick={() => void runPlayground("check")}
                >
                  Cloud Check
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={playRunning || (validation !== null && !validation.ok)}
                  icon={<ShieldCheckIcon size={13} />}
                  onClick={() => void runPlayground("prove")}
                >
                  Prove
                </Button>
              </>
            )}
          </div>
        </header>

        {error && (
          <div className="px-4 py-2 bg-[var(--spock-paper)] border-b border-[var(--spock-hair)] shrink-0">
            <Banner icon={<WarningCircleIcon size={16} />} title="API Error" description={error} />
          </div>
        )}

        {/* FINDINGS */}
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

        {/* JOBS */}
        {tab === "jobs" && (
          <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
            <div className="w-full lg:w-[320px] xl:w-[350px] shrink-0 border-b lg:border-b-0 lg:border-r border-[var(--spock-hair)] bg-[var(--spock-surface)] flex flex-col min-h-0 max-h-[38vh] lg:max-h-none">
              {filteredJobs.length === 0 ? (
                <div className="p-4">
                  <Empty
                    size="sm"
                    icon={<TerminalWindowIcon size={22} />}
                    title="No jobs"
                    commandLine={`spock cloud connect ${origin} --default`}
                  />
                </div>
              ) : (
                <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--spock-hair)]">
                  {filteredJobs.map((job) => {
                    const selected = job.id === selectedJobId;
                    return (
                      <button
                        key={job.id}
                        type="button"
                        onClick={() => setSelectedJobId(job.id)}
                        className={`w-full text-left px-3 py-2 transition-colors border-l-2 ${
                          selected
                            ? "bg-[var(--spock-teal-soft)] border-l-[var(--spock-teal)]"
                            : "border-l-transparent hover:bg-[var(--spock-paper)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <StatusIcon status={job.status} />
                            <span className="font-mono text-[10px] font-semibold uppercase text-[var(--spock-ink-3)] shrink-0">
                              {job.kind}
                            </span>
                            <span className="font-mono text-xs font-medium text-[var(--spock-ink)] truncate">
                              {job.spec}
                              {job.testName ? `::${job.testName}` : ""}
                            </span>
                          </div>
                          <span className="text-[10px] font-mono text-[var(--spock-ink-3)] shrink-0">
                            {formatAgo(job.startedAt)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[10px] font-mono text-[var(--spock-ink-3)] gap-2 mt-0.5 pl-5">
                          <span className="truncate">
                            {job.shardsCompleted}/{job.shardsRequested} shards
                            {job.wallMs != null ? ` · ${job.wallMs}ms` : ""}
                            {job.summary ? ` · ${job.summary}` : ""}
                          </span>
                          <span className="shrink-0 uppercase">{job.status}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Dense Dark Terminal Log Stream */}
            <div className="flex-1 min-w-0 min-h-0 flex flex-col spock-term">
              <div className="px-3 py-1.5 border-b spock-term-head flex flex-wrap items-center justify-between gap-2 shrink-0 text-[11px] font-mono">
                <div className="flex items-center gap-2 min-w-0">
                  <TerminalWindowIcon size={13} className="text-[var(--spock-term-info)] shrink-0" />
                  <span className="text-[var(--spock-term-ink)] font-medium truncate">
                    {selectedJob
                      ? `${selectedJob.kind} ${selectedJob.spec}${selectedJob.testName ? `::${selectedJob.testName}` : ""}`
                      : "Logs"}
                  </span>
                  {selectedJob && (
                    <span className="text-[var(--spock-term-dim)]">
                      {selectedJob.shardsCompleted}/{selectedJob.shardsRequested} shards
                      {selectedJob.wallMs != null ? ` · ${selectedJob.wallMs}ms` : ""}
                    </span>
                  )}
                </div>
                {selectedJob && (
                  <div className="flex items-center gap-2">
                    {selectedJob.status === "running" && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={cancellingJob}
                        icon={<StopCircleIcon size={13} />}
                        onClick={() => void cancelSelectedJob()}
                      >
                        Cancel
                      </Button>
                    )}
                    <Badge variant={statusBadgeVariant(selectedJob.status)}>
                      {selectedJob.status}
                    </Badge>
                    <span className="text-[var(--spock-term-dim)]">{selectedJob.id.slice(0, 8)}</span>
                  </div>
                )}
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto p-3 font-mono text-[11px] leading-[1.45] space-y-1">
                {!selectedJob ? (
                  <div className="text-[var(--spock-term-dim)]">Select a job.</div>
                ) : selectedLogs.length === 0 ? (
                  <div className="text-[var(--spock-term-dim)]">Waiting for output…</div>
                ) : (
                  selectedLogs.map((entry) => (
                    <div key={entry.seq} className="flex gap-2 break-words">
                      <span className="text-[var(--spock-term-dim)] shrink-0">
                        {new Date(entry.ts).toISOString().slice(11, 23)}
                      </span>
                      <span
                        className="shrink-0 uppercase font-semibold"
                        style={{
                          color:
                            entry.level === "error"
                              ? "var(--spock-term-err)"
                              : entry.level === "warn"
                                ? "var(--spock-term-warn)"
                                : "var(--spock-term-info)",
                        }}
                      >
                        {entry.level}
                      </span>
                      <span className="text-[var(--spock-term-dim)] shrink-0">
                        {entry.runnerId}
                      </span>
                      <span className="whitespace-pre-wrap text-[var(--spock-term-ink)]">
                        {entry.message}
                      </span>
                    </div>
                  ))
                )}

                {selectedJob?.output !== undefined && (
                  <details className="pt-2 border-t border-[var(--spock-term-border)] mt-3">
                    <summary className="cursor-pointer text-[var(--spock-term-info)] hover:underline">
                      JSON Output
                    </summary>
                    <pre className="mt-1.5 p-2.5 rounded bg-black/30 border border-[var(--spock-term-border)] overflow-x-auto text-[11px] text-[var(--spock-term-ink)]">
                      {JSON.stringify(selectedJob.output, null, 2)}
                    </pre>
                  </details>
                )}
                <div ref={logEndRef} />
              </div>
            </div>
          </div>
        )}

        {/* PLAYGROUND — Full-bleed split editor & diagnostics */}
        {tab === "run" && (
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {/* Compact Preset & File Strip */}
            <div className="px-3 py-1.5 border-b border-[var(--spock-hair)] bg-[var(--spock-surface)] flex flex-wrap items-center justify-between gap-2 shrink-0 text-xs font-mono">
              <div className="flex flex-wrap items-center gap-1">
                {SPEC_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      setPlaySource(preset.source);
                      setPlayFilename(preset.filename);
                      setPlayModel("");
                      setLocalCheck(null);
                      setLintReport(null);
                      setPlayError(null);
                      setPlayNotice(null);
                    }}
                    className={`px-2 py-0.5 rounded border text-[11px] transition-colors ${
                      playFilename === preset.filename
                        ? "border-[var(--spock-teal)] bg-[var(--spock-teal-soft)] text-[var(--spock-teal-deep)]"
                        : "border-[var(--spock-hair)] text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar)]"
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
                <input
                  value={playFilename}
                  onChange={(e) => setPlayFilename(e.target.value)}
                  className="ml-1 h-6 w-40 rounded border border-[var(--spock-hair)] bg-[var(--spock-paper)] px-2 text-[11px] text-[var(--spock-ink)] focus:outline-none focus:ring-1 focus:ring-[var(--spock-teal)]"
                />
                {validation && validation.models.length > 0 && (
                  <select
                    value={playModel}
                    onChange={(e) => setPlayModel(e.target.value)}
                    className="h-6 rounded border border-[var(--spock-hair)] bg-[var(--spock-paper)] px-1.5 text-[11px] text-[var(--spock-ink)]"
                  >
                    <option value="">all models</option>
                    {validation.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="flex items-center gap-2 text-[11px]">
                {playNotice && <span className="text-[var(--spock-teal)]">{playNotice}</span>}
                {validation && (
                  <Badge variant={validation.ok ? "success" : "error"}>
                    {validating
                      ? "…"
                      : validation.ok
                        ? "ok"
                        : `${validation.diagnostics.length} err`}
                  </Badge>
                )}
              </div>
            </div>

            {playError && (
              <div className="px-3 py-1.5 border-b border-[var(--spock-hair)] bg-[var(--spock-paper)] shrink-0">
                <Banner variant="error">{playError}</Banner>
              </div>
            )}

            <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
              <textarea
                value={playSource}
                onChange={(e) => setPlaySource(e.target.value)}
                spellCheck={false}
                className="flex-1 min-h-[260px] lg:min-h-0 p-3 font-mono text-xs leading-[1.5] bg-[var(--spock-code-bg)] text-[var(--spock-code-ink)] focus:outline-none resize-none border-b lg:border-b-0 lg:border-r border-[var(--spock-term-border)]"
              />

              <div className="w-full lg:w-[360px] xl:w-[400px] shrink-0 overflow-y-auto p-3 space-y-2.5 bg-[var(--spock-paper)]">
                {validation && validation.diagnostics.length > 0 && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-2.5 space-y-1.5">
                    <div className="text-[11px] font-mono font-semibold text-rose-500">
                      Diagnostics ({validation.diagnostics.length})
                    </div>
                    {validation.diagnostics.map((d, idx) => (
                      <div key={idx} className="text-[11px] font-mono">
                        <span className="text-[var(--spock-ink-3)]">
                          {d.line}:{d.column}
                        </span>{" "}
                        <span className="text-[var(--spock-ink)]">{d.message}</span>
                      </div>
                    ))}
                  </div>
                )}

                {localCheck && (
                  <div className="rounded-lg border spock-term p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-mono">
                      <span className="text-[var(--spock-term-info)] font-semibold">
                        Check · {localCheck.ms.toFixed(0)}ms
                      </span>
                      <Badge
                        variant={
                          localCheck.report.ok || localCheck.report.verdict === "ok"
                            ? "success"
                            : "error"
                        }
                      >
                        {String(localCheck.report.verdict ?? (localCheck.report.ok ? "ok" : "failed"))}
                      </Badge>
                    </div>
                    <div className="text-[11px] font-mono text-[var(--spock-term-dim)]">
                      {(localCheck.report.distinct ?? localCheck.report.states ?? 0).toLocaleString()} states · depth{" "}
                      {localCheck.report.depth ?? 0}
                    </div>
                    {localCheck.report.text && (
                      <pre className="p-2 rounded bg-black/30 text-[11px] font-mono overflow-x-auto max-h-72 text-[var(--spock-term-ink)] whitespace-pre-wrap leading-[1.45]">
                        {localCheck.report.text}
                      </pre>
                    )}
                  </div>
                )}

                {lintReport && (
                  <div className="rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-2.5 space-y-1.5">
                    <div className="text-[11px] font-mono font-semibold text-[var(--spock-ink)]">
                      Lint ({lintReport.lints.length})
                    </div>
                    {lintReport.lints.length === 0 ? (
                      <div className="text-[11px] font-mono text-[var(--spock-ink-3)]">Clean.</div>
                    ) : (
                      lintReport.lints.map((f, i) => (
                        <div
                          key={i}
                          className="text-[11px] border-t border-[var(--spock-hair)] pt-1.5 space-y-0.5"
                        >
                          <div className="flex items-center gap-1.5 font-mono">
                            <span className="font-semibold text-[var(--spock-teal)]">{f.code}</span>
                            <span className="text-[var(--spock-ink-3)]">{f.class}</span>
                          </div>
                          <p className="text-[var(--spock-ink)]">{f.message}</p>
                          {f.fix && (
                            <p className="font-mono text-[10px] text-[var(--spock-ink-3)]">{f.fix}</p>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}

                {!localCheck && !lintReport && (!validation || validation.diagnostics.length === 0) && (
                  <div className="text-[11px] font-mono text-[var(--spock-ink-3)] p-1">
                    {playSource.split("\n").length} lines ·{" "}
                    {wasm.status === "ready" ? "ready" : wasm.status}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* SNAPSHOTS — Full-bleed dense table */}
        {tab === "snapshots" && (
          <div className="flex-1 min-h-0 overflow-auto bg-[var(--spock-surface)]">
            {snapshots.length === 0 ? (
              <div className="p-6">
                <Empty
                  size="sm"
                  icon={<HardDrivesIcon size={24} />}
                  title="No snapshots"
                  commandLine="spock test --cloud --shards 16 --snapshot <ID>"
                />
              </div>
            ) : (
              <table className="w-full text-left text-xs font-mono">
                <thead className="sticky top-0 border-b border-[var(--spock-hair)] text-[10px] uppercase tracking-wider text-[var(--spock-ink-3)] bg-[var(--spock-sidebar)]">
                  <tr>
                    <th className="px-3 py-2">Kind</th>
                    <th className="px-3 py-2">Snapshot ID</th>
                    <th className="px-3 py-2">WASM</th>
                    <th className="px-3 py-2">Size</th>
                    <th className="px-3 py-2">Seed / Steps</th>
                    <th className="px-3 py-2 text-right">Age</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--spock-hair)]">
                  {snapshots.map((s) => (
                    <tr key={s.id} className="hover:bg-[var(--spock-paper)]">
                      <td className="px-3 py-1.5">
                        <Badge variant={s.kind === "cwasm" ? "info" : "purple"}>{s.kind}</Badge>
                      </td>
                      <td className="px-3 py-1.5 max-w-[220px]">
                        <ClipboardText size="sm" text={s.id.slice(0, 16) + "…"} textToCopy={s.id} />
                      </td>
                      <td className="px-3 py-1.5 text-[var(--spock-ink-3)]">
                        {s.wasmHash ? s.wasmHash.slice(0, 12) : "—"}
                      </td>
                      <td className="px-3 py-1.5">{formatBytes(s.size)}</td>
                      <td className="px-3 py-1.5 text-[var(--spock-ink-3)]">
                        {s.seed !== undefined ? `${s.seed} / ${s.steps ?? "?"}` : "—"}
                      </td>
                      <td className="px-3 py-1.5 text-right text-[var(--spock-ink-3)]">
                        {formatAgo(s.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}

        {/* SETTINGS — Dense 2-column form + CLI */}
        {tab === "settings" && (
          <div className="flex-1 min-h-0 overflow-y-auto p-4">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 max-w-4xl">
              <div className="rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-4 space-y-3">
                <h2 className="font-display font-bold text-sm">Runners</h2>
                <form onSubmit={(e) => void saveConfig(e)} className="space-y-3">
                  <Switch
                    label="Unlimited instances"
                    checked={cfgUnlimited}
                    onCheckedChange={setCfgUnlimited}
                  />

                  <div className="grid grid-cols-2 gap-3">
                    {!cfgUnlimited && (
                      <Input
                        label="Max instances"
                        type="number"
                        min={1}
                        value={cfgMaxInstances}
                        onChange={(e) => setCfgMaxInstances(e.target.value)}
                      />
                    )}
                    <Input
                      label="Default shards"
                      type="number"
                      min={1}
                      value={cfgDefaultShards}
                      onChange={(e) => setCfgDefaultShards(e.target.value)}
                    />
                    <Input
                      label="Idle timeout (s)"
                      type="number"
                      min={5}
                      value={cfgTimeoutSec}
                      onChange={(e) => setCfgTimeoutSec(e.target.value)}
                    />
                    <div>
                      <label className="block text-xs font-medium text-[var(--spock-ink-2)] mb-1">
                        Instance type
                      </label>
                      <select
                        value={cfgInstanceType}
                        onChange={(e) =>
                          setCfgInstanceType(e.target.value as RunnerConfig["defaultInstanceType"])
                        }
                        className="w-full h-9 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-paper)] px-2.5 font-mono text-xs text-[var(--spock-ink)] focus:outline-none focus:ring-1 focus:ring-[var(--spock-teal)]"
                      >
                        {INSTANCE_TYPES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 pt-1">
                    <Button
                      type="submit"
                      size="sm"
                      variant="primary"
                      disabled={cfgSaving}
                      icon={<FloppyDiskIcon size={14} />}
                    >
                      {cfgSaving ? "Saving…" : "Save"}
                    </Button>
                    {cfgNotice && (
                      <span className="text-xs font-mono text-[var(--spock-teal)]">{cfgNotice}</span>
                    )}
                  </div>
                </form>
              </div>

              <div className="rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-4 space-y-3">
                <h2 className="font-display font-bold text-sm">CLI &amp; MCP</h2>
                <div className="space-y-2.5">
                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--spock-ink-3)] mb-1">
                      Connect
                    </div>
                    <ClipboardText size="sm" text={`spock cloud connect ${origin} --default`} />
                  </div>
                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--spock-ink-3)] mb-1">
                      Status
                    </div>
                    <ClipboardText size="sm" text="spock cloud status" />
                  </div>
                  <div>
                    <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--spock-ink-3)] mb-1">
                      MCP
                    </div>
                    <ClipboardText size="sm" text={`${origin}/mcp`} />
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
