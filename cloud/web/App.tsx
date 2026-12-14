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
  Switch,
} from "@cloudflare/kumo";
import {
  BugIcon,
  CheckCircleIcon,
  CodeIcon,
  CpuIcon,
  CubeIcon,
  DatabaseIcon,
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
      return <CheckCircleIcon size={15} weight="fill" className="text-emerald-500 shrink-0" />;
    case "failed":
      return <XCircleIcon size={15} weight="fill" className="text-rose-500 shrink-0" />;
    case "error":
      return <WarningCircleIcon size={15} weight="fill" className="text-amber-500 shrink-0" />;
  }
}

const SECTION_META: Record<NavSection, { title: string; subtitle: string }> = {
  findings: {
    title: "Findings",
    subtitle: "Hermetic 2-commit verified DST bug reports and patch bundles",
  },
  jobs: {
    title: "Jobs",
    subtitle: "Real-time model checks, SMT proofs, and sharded DST executions",
  },
  run: {
    title: "Playground",
    subtitle: "Validate, lint, and check locally with spock.wasm or dispatch to containers",
  },
  snapshots: {
    title: "Snapshots",
    subtitle: "R2-backed precompiled .cwasm binaries and WASI memory+clock checkpoints",
  },
  settings: {
    title: "Settings & CLI",
    subtitle: "Live KeystoneDB runner pool controls and CLI / MCP connection details",
  },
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

  // Jobs master-detail state
  const [jobFilter, setJobFilter] = useState<"all" | "running" | "failed">("all");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [logsByJob, setLogsByJob] = useState<Record<string, JobLogEntry[]>>({});
  const [cancellingJob, setCancellingJob] = useState(false);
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
      setPlayNotice(`Formatted in browser (${ms.toFixed(1)}ms).`);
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
              ? `Fix spec error before running (${first.path}:${first.line}:${first.column}): ${first.message}`
              : "Spec failed browser validation — fix diagnostics first.",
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

  async function cancelSelectedJob() {
    if (!selectedJob || selectedJob.status !== "running") return;
    setCancellingJob(true);
    try {
      await fetch(`/api/jobs/${encodeURIComponent(selectedJob.id)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "cancelled from web UI" }),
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
  const sectionMeta = SECTION_META[tab];

  const selectNav = (next: NavSection) => {
    setTab(next);
    setSidebarOpen(false);
  };

  const navItemClass = (active: boolean) =>
    `w-full flex items-center justify-between gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium transition-colors ${
      active
        ? "bg-[var(--spock-sidebar-active)] text-[var(--spock-teal-deep)] font-semibold"
        : "text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar-hover)] hover:text-[var(--spock-ink)]"
    }`;

  const sidebarContent = (
    <div className="flex flex-col h-full bg-[var(--spock-sidebar)] border-r border-[var(--spock-hair)] select-none">
      {/* Spock Brand Header */}
      <div className="h-14 px-4 flex items-center justify-between gap-2 border-b border-[var(--spock-hair)] shrink-0">
        <button
          type="button"
          onClick={() => selectNav("findings")}
          className="flex items-center gap-2.5 min-w-0 text-left group"
        >
          <div className="size-8 rounded-lg bg-[var(--spock-teal-soft)] border border-[var(--spock-teal)]/25 flex items-center justify-center shrink-0">
            <img src="/spock.svg" alt="Spock" className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-display font-bold text-base tracking-tight text-[var(--spock-ink)]">
                spock
              </span>
              <span className="text-[10px] font-mono font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-[var(--spock-teal)]/15 text-[var(--spock-teal)]">
                cloud
              </span>
            </div>
            <div className="text-[10px] font-mono text-[var(--spock-ink-3)] leading-none mt-0.5">
              {overview ? `v${overview.version}` : "connecting…"}
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={() => setSidebarOpen(false)}
          aria-label="Close sidebar"
          className="lg:hidden p-1.5 rounded-md text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar-hover)]"
        >
          <XIcon size={16} />
        </button>
      </div>

      {/* Live status pill */}
      <div className="px-3.5 pt-3 pb-2 shrink-0">
        <div className="flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-[var(--spock-surface)] border border-[var(--spock-hair)] text-[11px] font-mono">
          <span className="inline-flex items-center gap-1.5 text-[var(--spock-ink-2)]">
            <span
              className={`size-2 rounded-full ${
                wsStatus === "connected" ? "bg-emerald-500 animate-pulse" : "bg-amber-500"
              }`}
            />
            {wsStatus === "connected" ? "Live stream" : wsStatus}
          </span>
          <span className="text-[var(--spock-ink-3)]">
            {runningCount > 0 ? `${runningCount} active` : "idle"}
          </span>
        </div>
      </div>

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto px-3 py-2 space-y-5">
        <div>
          <div className="px-3 mb-1.5 text-[10px] font-mono font-semibold uppercase tracking-widest text-[var(--spock-ink-3)]">
            Workspace
          </div>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => selectNav("findings")}
              className={navItemClass(tab === "findings")}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <BugIcon size={16} weight={tab === "findings" ? "fill" : "regular"} />
                <span className="truncate">Findings</span>
              </span>
              <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--spock-surface)] border border-[var(--spock-hair)] text-[var(--spock-ink-2)]">
                {verifiedFindingsCount > 0 ? `${verifiedFindingsCount}/${findings.length}` : findings.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => selectNav("jobs")}
              className={navItemClass(tab === "jobs")}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <TerminalWindowIcon size={16} weight={tab === "jobs" ? "fill" : "regular"} />
                <span className="truncate">Jobs</span>
              </span>
              <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--spock-surface)] border border-[var(--spock-hair)] text-[var(--spock-ink-2)]">
                {jobs.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => selectNav("run")}
              className={navItemClass(tab === "run")}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <CodeIcon size={16} weight={tab === "run" ? "fill" : "regular"} />
                <span className="truncate">Playground</span>
              </span>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--spock-teal-soft)] text-[var(--spock-teal)]">
                wasm
              </span>
            </button>
          </div>
        </div>

        <div>
          <div className="px-3 mb-1.5 text-[10px] font-mono font-semibold uppercase tracking-widest text-[var(--spock-ink-3)]">
            Infrastructure
          </div>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => selectNav("snapshots")}
              className={navItemClass(tab === "snapshots")}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <HardDrivesIcon size={16} weight={tab === "snapshots" ? "fill" : "regular"} />
                <span className="truncate">Snapshots</span>
              </span>
              <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-[var(--spock-surface)] border border-[var(--spock-hair)] text-[var(--spock-ink-2)]">
                {snapshots.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => selectNav("settings")}
              className={navItemClass(tab === "settings")}
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <SlidersHorizontalIcon size={16} weight={tab === "settings" ? "fill" : "regular"} />
                <span className="truncate">Settings &amp; CLI</span>
              </span>
            </button>
          </div>
        </div>
      </nav>

      {/* Compact Infra Telemetry in Sidebar Footer */}
      <div className="px-3.5 py-3 border-t border-[var(--spock-hair)] space-y-2 text-[11px] font-mono shrink-0">
        <div className="flex items-center justify-between text-[var(--spock-ink-2)]">
          <span className="inline-flex items-center gap-1.5">
            <CubeIcon size={13} className="text-[var(--spock-teal)]" />
            Pool
          </span>
          <span className="text-[var(--spock-ink)]">
            {config
              ? `${config.maxInstances === null ? "∞" : config.maxInstances} · ${config.defaultInstanceType}`
              : "–"}
          </span>
        </div>
        <div className="flex items-center justify-between text-[var(--spock-ink-2)]">
          <span className="inline-flex items-center gap-1.5">
            <DatabaseIcon size={13} className="text-[var(--spock-teal)]" />
            KeystoneDB
          </span>
          <span className="text-[var(--spock-ink)]">
            {overview?.storage.artifacts
              ? `${overview.storage.artifacts.rows} · ${formatBytes(overview.storage.artifacts.liveBytes)}`
              : loading
                ? "…"
                : "ready"}
          </span>
        </div>
        <div className="flex items-center justify-between text-[var(--spock-ink-2)]">
          <span className="inline-flex items-center gap-1.5">
            <CpuIcon size={13} className="text-[var(--spock-teal)]" />
            Running
          </span>
          <span className="text-[var(--spock-ink)]">{loading ? "–" : runningCount}</span>
        </div>
      </div>

      {/* User + Theme/Refresh Controls */}
      <div className="px-3 py-2.5 border-t border-[var(--spock-hair)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <div className="size-7 rounded-full bg-[var(--spock-teal)] text-white text-xs font-display font-bold flex items-center justify-center shrink-0">
            {(overview?.user?.[0] ?? "S").toUpperCase()}
          </div>
          <span className="text-xs font-mono text-[var(--spock-ink-2)] truncate">
            {overview?.user ?? "spock"}
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <RefreshButton onClick={() => void loadOverview()} aria-label="Refresh overview" />
          <button
            type="button"
            onClick={toggleMode}
            aria-label="Toggle color mode"
            className="size-7 rounded-md flex items-center justify-center text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar-hover)] hover:text-[var(--spock-ink)] transition-colors"
          >
            {mode === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-[var(--spock-paper)] text-[var(--spock-ink)]">
      {/* Desktop persistent left sidebar */}
      <aside className="hidden lg:block w-[252px] shrink-0 h-full">{sidebarContent}</aside>

      {/* Mobile slide-over sidebar */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div className="w-[264px] max-w-[82vw] h-full shadow-2xl">{sidebarContent}</div>
          <button
            type="button"
            aria-label="Dismiss navigation"
            onClick={() => setSidebarOpen(false)}
            className="flex-1 bg-black/45 backdrop-blur-[1px]"
          />
        </div>
      )}

      {/* Main full-height workspace */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
        {/* Contextual Workspace Header */}
        <header className="h-14 px-4 sm:px-6 border-b border-[var(--spock-hair)] bg-[var(--spock-surface)] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-1.5 -ml-1 rounded-md text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar)]"
            >
              <ListIcon size={19} />
            </button>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-base sm:text-lg leading-tight tracking-tight truncate">
                {sectionMeta.title}
              </h1>
              <p className="hidden sm:block text-xs text-[var(--spock-ink-3)] truncate">
                {sectionMeta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {tab === "jobs" && (
              <>
                <div className="inline-flex items-center rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-paper)] p-0.5">
                  {(["all", "running", "failed"] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setJobFilter(f)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                        jobFilter === f
                          ? "bg-[var(--spock-teal)] text-white"
                          : "text-[var(--spock-ink-2)] hover:text-[var(--spock-ink)]"
                      }`}
                    >
                      {f[0].toUpperCase() + f.slice(1)}
                    </button>
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<PlayIcon size={13} weight="fill" />}
                  onClick={() => setTab("run")}
                >
                  Run Spec
                </Button>
              </>
            )}

            {tab === "snapshots" && (
              <Badge variant="outline">R2 · spock-cloud-snapshots</Badge>
            )}
          </div>
        </header>

        {error && (
          <div className="px-6 py-2.5 bg-[var(--spock-paper)] border-b border-[var(--spock-hair)] shrink-0">
            <Banner
              icon={<WarningCircleIcon size={18} />}
              title="Could not reach Spock Cloud API"
              description={error}
            />
          </div>
        )}

        {/* VIEW 1: FINDINGS */}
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

        {/* VIEW 2: JOBS FULL-HEIGHT SPLIT WORKSPACE */}
        {tab === "jobs" && (
          <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
            {/* Job List */}
            <div className="w-full lg:w-[370px] xl:w-[400px] shrink-0 border-b lg:border-b-0 lg:border-r border-[var(--spock-hair)] bg-[var(--spock-surface)] flex flex-col min-h-0 max-h-[42vh] lg:max-h-none">
              <div className="px-4 py-2.5 border-b border-[var(--spock-hair)] flex items-center justify-between text-xs font-mono text-[var(--spock-ink-3)] shrink-0">
                <span>EXECUTIONS</span>
                <span>{filteredJobs.length} shown</span>
              </div>

              {filteredJobs.length === 0 ? (
                <div className="p-6">
                  <Empty
                    size="sm"
                    icon={<TerminalWindowIcon size={28} />}
                    title="No jobs yet"
                    description="Run a spec in Playground or connect your CLI."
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
                        className={`w-full text-left px-4 py-3 transition-colors border-l-2 flex flex-col gap-1.5 ${
                          selected
                            ? "bg-[var(--spock-teal-soft)] border-l-[var(--spock-teal)]"
                            : "border-l-transparent hover:bg-[var(--spock-paper)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <StatusIcon status={job.status} />
                            <span className="font-mono text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-[var(--spock-sidebar)] text-[var(--spock-ink-2)] shrink-0">
                              {job.kind}
                            </span>
                            <span className="font-mono text-[13px] font-medium text-[var(--spock-ink)] truncate">
                              {job.spec}
                              {job.testName ? `::${job.testName}` : ""}
                            </span>
                          </div>
                          <Badge variant={statusBadgeVariant(job.status)}>{job.status}</Badge>
                        </div>

                        <div className="flex items-center justify-between text-[11px] font-mono text-[var(--spock-ink-3)] gap-2">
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
            </div>

            {/* Right: Spock Dark Terminal Log Stream */}
            <div className="flex-1 min-w-0 min-h-0 flex flex-col spock-term">
              <div className="px-4 py-2.5 border-b spock-term-head flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <TerminalWindowIcon size={15} className="text-[var(--spock-term-info)] shrink-0" />
                  <span className="font-mono text-xs font-medium text-[var(--spock-term-ink)] truncate">
                    {selectedJob
                      ? `${selectedJob.kind} · ${selectedJob.spec}${selectedJob.testName ? `::${selectedJob.testName}` : ""}`
                      : "Live Log Stream"}
                  </span>
                </div>
                {selectedJob && (
                  <div className="flex items-center gap-2">
                    {selectedJob.status === "running" && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={cancellingJob}
                        icon={<StopCircleIcon size={14} />}
                        onClick={() => void cancelSelectedJob()}
                      >
                        {cancellingJob ? "Cancelling…" : "Cancel"}
                      </Button>
                    )}
                    <Badge variant={statusBadgeVariant(selectedJob.status)}>
                      {selectedJob.status}
                    </Badge>
                    <span className="text-[11px] font-mono text-[var(--spock-term-dim)]">
                      {selectedJob.id.slice(0, 8)}
                    </span>
                  </div>
                )}
              </div>

              {selectedJob && selectedJob.shardsRequested > 1 && (
                <div className="px-4 py-2.5 border-b border-[var(--spock-term-border)] bg-[var(--spock-term-head)]/60 shrink-0">
                  <Meter
                    label="Shard Progress"
                    value={selectedJob.shardsCompleted}
                    max={selectedJob.shardsRequested}
                    customValue={`${selectedJob.shardsCompleted} / ${selectedJob.shardsRequested} shards`}
                  />
                </div>
              )}

              <div className="flex-1 min-h-0 overflow-y-auto p-4 font-mono text-xs leading-relaxed space-y-1.5">
                {!selectedJob ? (
                  <div className="text-[var(--spock-term-dim)]">
                    Select any execution on the left to inspect real-time logs streamed over WebSockets.
                  </div>
                ) : selectedLogs.length === 0 ? (
                  <div className="text-[var(--spock-term-dim)]">Waiting for runner log lines…</div>
                ) : (
                  selectedLogs.map((entry) => (
                    <div key={entry.seq} className="flex gap-2.5 break-words">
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
                        [{entry.level}]
                      </span>
                      <span className="text-[var(--spock-term-dim)] shrink-0">
                        [{entry.runnerId}]
                      </span>
                      <span className="whitespace-pre-wrap text-[var(--spock-term-ink)]">
                        {entry.message}
                      </span>
                    </div>
                  ))
                )}

                {selectedJob?.output !== undefined && (
                  <details className="pt-3 border-t border-[var(--spock-term-border)] mt-4">
                    <summary className="cursor-pointer text-[var(--spock-term-info)] hover:underline">
                      Structured JSON Output
                    </summary>
                    <pre className="mt-2 p-3 rounded-lg bg-black/30 border border-[var(--spock-term-border)] overflow-x-auto text-[11px] text-[var(--spock-term-ink)]">
                      {JSON.stringify(selectedJob.output, null, 2)}
                    </pre>
                  </details>
                )}
                <div ref={logEndRef} />
              </div>
            </div>
          </div>
        )}

        {/* VIEW 3: INTERACTIVE PLAYGROUND (spock.wasm + Cloud Runners) */}
        {tab === "run" && (
          <div className="flex-1 min-h-0 overflow-y-auto p-6">
            <div className="max-w-6xl mx-auto space-y-4">
              {/* Action bar */}
              <div className="rounded-xl border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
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
                  <div className="flex flex-wrap items-center gap-1 ml-1">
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
                        className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                          playFilename === preset.filename
                            ? "border-[var(--spock-teal)] bg-[var(--spock-teal-soft)] text-[var(--spock-teal-deep)]"
                            : "border-[var(--spock-hair)] text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar)]"
                        }`}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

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
                  <span className="hidden sm:inline-block h-5 w-px bg-[var(--spock-hair)] mx-0.5" />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={playRunning || (validation !== null && !validation.ok)}
                    icon={<PlayIcon size={14} weight="fill" />}
                    onClick={() => void runPlayground("check", false)}
                  >
                    Check (Cloud)
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={playRunning || (validation !== null && !validation.ok)}
                    icon={<ShieldCheckIcon size={14} />}
                    onClick={() => void runPlayground("prove", false)}
                  >
                    Prove (Z3)
                  </Button>
                </div>
              </div>

              {playError && <Banner variant="error">{playError}</Banner>}
              {playNotice && (
                <div className="text-xs font-mono px-3.5 py-2 rounded-lg border border-[var(--spock-teal)]/30 bg-[var(--spock-teal-soft)] text-[var(--spock-teal-deep)]">
                  {playNotice}
                </div>
              )}

              {/* Editor + Metadata */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
                <div className="lg:col-span-8 rounded-xl border spock-term overflow-hidden flex flex-col">
                  <div className="px-4 py-2 border-b spock-term-head flex items-center justify-between gap-2 text-xs font-mono">
                    <div className="flex items-center gap-2">
                      <span className="text-[var(--spock-term-ink)]">{playFilename}</span>
                      {playModel && (
                        <span className="text-[var(--spock-term-info)]">· {playModel}</span>
                      )}
                    </div>
                    <span className="text-[var(--spock-term-dim)]">
                      {playSource.split("\n").length} lines
                    </span>
                  </div>
                  <textarea
                    value={playSource}
                    onChange={(e) => setPlaySource(e.target.value)}
                    spellCheck={false}
                    rows={20}
                    className="w-full p-4 font-mono text-xs leading-relaxed bg-[var(--spock-code-bg)] text-[var(--spock-code-ink)] focus:outline-none resize-y"
                  />
                </div>

                <div className="lg:col-span-4 space-y-4">
                  <div className="rounded-xl border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-4 space-y-3">
                    <Input
                      label="Spec filename"
                      value={playFilename}
                      onChange={(e) => setPlayFilename(e.target.value)}
                    />
                    {validation && validation.models.length > 0 ? (
                      <div>
                        <label className="block text-xs font-medium text-[var(--spock-ink-2)] mb-1">
                          Model
                        </label>
                        <select
                          value={playModel}
                          onChange={(e) => setPlayModel(e.target.value)}
                          className="w-full h-9 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-paper)] px-3 font-mono text-xs text-[var(--spock-ink)] focus:outline-none focus:ring-2 focus:ring-[var(--spock-teal)]"
                        >
                          <option value="">All models ({validation.models.join(", ")})</option>
                          {validation.models.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : (
                      <Input
                        label="Model name (optional)"
                        value={playModel}
                        onChange={(e) => setPlayModel(e.target.value)}
                        placeholder="auto-detect"
                      />
                    )}
                  </div>

                  {/* Live Diagnostics */}
                  {validation && validation.diagnostics.length > 0 && (
                    <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-4 space-y-2">
                      <div className="text-xs font-mono font-semibold text-rose-500">
                        Diagnostics ({validation.diagnostics.length})
                      </div>
                      {validation.diagnostics.map((d, idx) => (
                        <div key={idx} className="text-xs font-mono space-y-0.5">
                          <div className="text-[var(--spock-ink-3)]">
                            {d.path}:{d.line}:{d.column}
                          </div>
                          <div className="text-[var(--spock-ink)]">{d.message}</div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Local WASM Check Result */}
                  {localCheck && (
                    <div className="rounded-xl border spock-term p-4 space-y-2">
                      <div className="flex items-center justify-between text-xs font-mono">
                        <span className="text-[var(--spock-term-info)] font-semibold">
                          WASM Check ({localCheck.ms.toFixed(0)}ms)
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
                      <div className="text-xs font-mono text-[var(--spock-term-dim)]">
                        {(localCheck.report.distinct ?? localCheck.report.states ?? 0).toLocaleString()}{" "}
                        states · depth {localCheck.report.depth ?? 0}
                      </div>
                      {localCheck.report.text && (
                        <pre className="mt-2 p-2.5 rounded-lg bg-black/30 text-[11px] font-mono overflow-x-auto max-h-52 text-[var(--spock-term-ink)] whitespace-pre-wrap">
                          {localCheck.report.text}
                        </pre>
                      )}
                    </div>
                  )}

                  {/* Lint findings */}
                  {lintReport && lintReport.lints.length > 0 && (
                    <div className="rounded-xl border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-4 space-y-2.5">
                      <div className="text-xs font-semibold text-[var(--spock-ink)]">
                        Lint Findings ({lintReport.lints.length})
                      </div>
                      {lintReport.lints.map((f, i) => (
                        <div
                          key={i}
                          className="text-xs border-t border-[var(--spock-hair)] pt-2 space-y-1"
                        >
                          <div className="flex items-center gap-1.5 font-mono">
                            <span className="font-semibold text-[var(--spock-teal)]">{f.code}</span>
                            <Badge variant="outline">{f.class}</Badge>
                          </div>
                          <p className="text-[var(--spock-ink)]">{f.message}</p>
                          {f.fix && (
                            <p className="font-mono text-[11px] text-[var(--spock-ink-3)]">
                              Fix: {f.fix}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* VIEW 4: R2 SNAPSHOTS */}
        {tab === "snapshots" && (
          <div className="flex-1 min-h-0 overflow-y-auto p-6">
            <div className="max-w-6xl mx-auto rounded-xl border border-[var(--spock-hair)] bg-[var(--spock-surface)] overflow-hidden">
              {snapshots.length === 0 ? (
                <div className="p-10">
                  <Empty
                    icon={<HardDrivesIcon size={32} />}
                    title="No snapshots in R2 yet"
                    description="Capture a WASI state snapshot or precompile a .cwasm via POST /v1/snapshots, then branch across containers with --snapshot."
                    commandLine="spock test --cloud --shards 16 --snapshot <SNAPSHOT_ID>"
                  />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs font-mono">
                    <thead className="border-b border-[var(--spock-hair)] text-[var(--spock-ink-3)] bg-[var(--spock-sidebar)]/60">
                      <tr>
                        <th className="px-4 py-2.5">Kind</th>
                        <th className="px-4 py-2.5">Snapshot ID</th>
                        <th className="px-4 py-2.5">WASM Hash</th>
                        <th className="px-4 py-2.5">Size</th>
                        <th className="px-4 py-2.5">Seed / Steps</th>
                        <th className="px-4 py-2.5">Created</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--spock-hair)]">
                      {snapshots.map((s) => (
                        <tr key={s.id} className="hover:bg-[var(--spock-paper)]">
                          <td className="px-4 py-3">
                            <Badge variant={s.kind === "cwasm" ? "info" : "purple"}>
                              {s.kind}
                            </Badge>
                          </td>
                          <td className="px-4 py-3 max-w-[220px]">
                            <ClipboardText
                              size="sm"
                              text={s.id.slice(0, 16) + "…"}
                              textToCopy={s.id}
                            />
                          </td>
                          <td className="px-4 py-3 text-[var(--spock-ink-3)]">
                            {s.wasmHash ? s.wasmHash.slice(0, 12) : "—"}
                          </td>
                          <td className="px-4 py-3">{formatBytes(s.size)}</td>
                          <td className="px-4 py-3 text-[var(--spock-ink-3)]">
                            {s.seed !== undefined ? `seed=${s.seed}, steps=${s.steps ?? "?"}` : "—"}
                          </td>
                          <td className="px-4 py-3 text-[var(--spock-ink-3)]">
                            {formatAgo(s.createdAt)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}

        {/* VIEW 5: SETTINGS & CLI */}
        {tab === "settings" && (
          <div className="flex-1 min-h-0 overflow-y-auto p-6">
            <div className="max-w-5xl mx-auto grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="rounded-xl border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-5 space-y-5">
                <div className="flex items-center gap-2.5">
                  <SlidersHorizontalIcon size={18} className="text-[var(--spock-teal)]" />
                  <div>
                    <h2 className="font-display font-bold text-base">Runner Configuration</h2>
                    <p className="text-xs text-[var(--spock-ink-3)]">
                      Stored live in KeystoneDB — updates apply immediately with zero redeploy.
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
                      className="w-full h-9 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-paper)] px-3 font-mono text-sm text-[var(--spock-ink)] focus:outline-none focus:ring-2 focus:ring-[var(--spock-teal)]"
                    >
                      {INSTANCE_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  </div>

                  {cfgNotice && (
                    <div className="text-xs font-mono text-[var(--spock-teal)]">{cfgNotice}</div>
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
              </div>

              <div className="rounded-xl border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-5 space-y-5">
                <div>
                  <h2 className="font-display font-bold text-base">CLI &amp; Remote MCP</h2>
                  <p className="text-xs text-[var(--spock-ink-3)] mt-0.5">
                    Zero manual tokens — authenticates automatically through Cloudflare Access, or connects to a local P2P <code className="font-mono">spockd</code> mesh.
                  </p>
                </div>

                <div className="space-y-3.5">
                  <div>
                    <div className="text-xs font-medium text-[var(--spock-ink-2)] mb-1">
                      Connect Spock CLI
                    </div>
                    <ClipboardText
                      size="base"
                      text={`spock cloud connect ${origin} --default`}
                    />
                  </div>

                  <div>
                    <div className="text-xs font-medium text-[var(--spock-ink-2)] mb-1">
                      Check cluster / cloud status
                    </div>
                    <ClipboardText size="base" text="spock cloud status" />
                  </div>

                  <div>
                    <div className="text-xs font-medium text-[var(--spock-ink-2)] mb-1">
                      Streamable HTTP MCP Endpoint
                    </div>
                    <ClipboardText size="base" text={`${origin}/mcp`} />
                  </div>

                  <div>
                    <div className="text-xs font-medium text-[var(--spock-ink-2)] mb-1">
                      Live WebSocket Event Stream
                    </div>
                    <ClipboardText
                      size="base"
                      text={`${origin.replace(/^http/, "ws")}/ws`}
                    />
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
