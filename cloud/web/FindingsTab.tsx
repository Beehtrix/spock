import { Banner, Button, ClipboardText, Empty, Loader } from "@cloudflare/kumo";
import {
  BugIcon,
  CheckCircleIcon,
  DownloadSimpleIcon,
  GitDiffIcon,
  PlayIcon,
  ShieldCheckIcon,
  TerminalWindowIcon,
  XCircleIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import type { FindingDetailResponse, FindingRecord, FindingStatus } from "./types.ts";

function formatAgo(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function statusDotClass(status: FindingStatus): string {
  switch (status) {
    case "verified":
    case "merged":
      return "bg-emerald-500";
    case "review":
    case "pr_opened":
      return "bg-[var(--spock-teal)]";
    case "rejected":
      return "bg-rose-500";
    case "verifying":
    case "pending_verify":
      return "bg-amber-500";
    default:
      return "bg-zinc-400";
  }
}

function statusLabel(status: FindingStatus): string {
  return status === "pending_verify" ? "pending" : status.replace("_", " ");
}

function severityTextClass(sev: FindingRecord["severity"]): string {
  if (sev === "critical" || sev === "high") return "text-rose-600 dark:text-rose-400 font-semibold";
  if (sev === "medium") return "text-amber-600 dark:text-amber-400 font-medium";
  return "text-[var(--spock-ink-3)]";
}

function DiffBlock({ title, badge, patch }: { title: string; badge: string; patch: string }) {
  const lines = patch ? patch.split("\n") : [];
  return (
    <div className="rounded-md border border-[var(--spock-hair)] bg-[var(--spock-surface)] overflow-hidden flex flex-col min-w-0">
      <div className="px-2.5 py-1.5 border-b border-[var(--spock-hair)] bg-[var(--spock-paper)] flex items-center justify-between gap-2 text-[11px] font-mono">
        <span className="flex items-center gap-1.5 font-medium truncate text-[var(--spock-ink)]">
          <GitDiffIcon size={13} className="shrink-0 text-[var(--spock-ink-3)]" />
          <span className="truncate">{title}</span>
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded border border-[var(--spock-hair)] bg-[var(--spock-surface)] text-[var(--spock-ink-2)] shrink-0">
          {badge}
        </span>
      </div>
      <pre className="p-2 text-[11px] font-mono overflow-x-auto max-h-80 leading-[1.45]">
        {lines.length === 0 ? (
          <span className="text-[var(--spock-ink-3)]">(empty)</span>
        ) : (
          lines.map((line, i) => {
            const cls =
              line.startsWith("+") && !line.startsWith("+++")
                ? "text-emerald-800 dark:text-emerald-300 bg-emerald-500/10 block px-1"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "text-rose-800 dark:text-rose-300 bg-rose-500/10 block px-1"
                  : line.startsWith("@@") || line.startsWith("diff ")
                    ? "text-[var(--spock-teal)] block px-1"
                    : "text-[var(--spock-ink)] block px-1";
            return (
              <span key={i} className={cls}>
                {line || " "}
              </span>
            );
          })
        )}
      </pre>
    </div>
  );
}

const STATUS_OPTIONS: readonly { value: string; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "verified", label: "Verified" },
  { value: "review", label: "Review" },
  { value: "pending_verify", label: "Pending" },
  { value: "rejected", label: "Rejected" },
  { value: "dismissed", label: "Dismissed" },
];

export function FindingsTab({
  findings,
  selectedId,
  onSelectId,
  onFindingUpdated,
}: {
  findings: FindingRecord[];
  selectedId: string | null;
  onSelectId: (id: string) => void;
  onFindingUpdated: (f: FindingRecord) => void;
}) {
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [repoQuery, setRepoQuery] = useState("");
  const [detail, setDetail] = useState<FindingDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const counts = useMemo(() => {
    const map: Record<string, number> = { all: findings.length };
    for (const f of findings) map[f.status] = (map[f.status] ?? 0) + 1;
    return map;
  }, [findings]);

  const filtered = useMemo(() => {
    const q = repoQuery.trim().toLowerCase();
    return findings.filter((f) => {
      if (filterStatus !== "all" && f.status !== filterStatus) return false;
      if (q && !f.repo.toLowerCase().includes(q) && !f.title.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [findings, filterStatus, repoQuery]);

  useEffect(() => {
    if (!selectedId && filtered[0]) onSelectId(filtered[0].id);
  }, [filtered, selectedId, onSelectId]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setActionError(null);
    fetch(`/api/findings/${encodeURIComponent(selectedId)}`)
      .then((r) => (r.ok ? (r.json() as Promise<FindingDetailResponse>) : null))
      .then((data) => {
        if (!cancelled && data) setDetail(data);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, findings]);

  async function runVerify(id: string) {
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/findings/${encodeURIComponent(id)}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const data = (await res.json()) as { finding?: FindingRecord; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.finding) onFindingUpdated(data.finding);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function triage(id: string, status: FindingStatus) {
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/findings/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = (await res.json()) as { finding?: FindingRecord; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      if (data.finding) onFindingUpdated(data.finding);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const active = detail?.finding ?? findings.find((f) => f.id === selectedId) ?? null;

  return (
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden bg-[var(--spock-surface)]">
      {/* Clean Neutral Findings List */}
      <div className="w-full lg:w-[320px] xl:w-[350px] shrink-0 border-b lg:border-b-0 lg:border-r border-[var(--spock-hair)] bg-[var(--spock-surface)] flex flex-col min-h-0 max-h-[38vh] lg:max-h-none">
        {/* Single-line search + status select */}
        <div className="p-2 border-b border-[var(--spock-hair)] flex items-center gap-1.5 shrink-0 bg-[var(--spock-paper)]">
          <input
            type="search"
            value={repoQuery}
            onChange={(e) => setRepoQuery(e.target.value)}
            placeholder="Filter findings…"
            className="flex-1 min-w-0 h-7 rounded border border-[var(--spock-hair)] bg-[var(--spock-surface)] px-2 text-xs text-[var(--spock-ink)] placeholder:text-[var(--spock-ink-3)] focus:outline-none focus:border-[var(--spock-teal)]"
          />
          <select
            aria-label="Filter by status"
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value)}
            className="h-7 rounded border border-[var(--spock-hair)] bg-[var(--spock-surface)] px-1.5 text-[11px] font-mono text-[var(--spock-ink-2)] focus:outline-none focus:border-[var(--spock-teal)] shrink-0"
          >
            {STATUS_OPTIONS.map((opt) => {
              const n = counts[opt.value] ?? 0;
              return (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({n})
                </option>
              );
            })}
          </select>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--spock-hair)]">
          {filtered.length === 0 ? (
            <div className="p-4">
              <Empty
                size="sm"
                icon={<BugIcon size={20} />}
                title="No findings"
                commandLine="spock cloud findings submit"
              />
            </div>
          ) : (
            filtered.map((f) => {
              const isSel = f.id === selectedId;
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => onSelectId(f.id)}
                  className={`w-full text-left px-3 py-2.5 transition-colors border-l-2 ${
                    isSel
                      ? "bg-[var(--spock-row-selected)] border-l-[var(--spock-teal)]"
                      : "bg-[var(--spock-surface)] border-l-transparent hover:bg-[var(--spock-paper)]"
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`size-1.5 rounded-full shrink-0 ${statusDotClass(f.status)}`} />
                    <span className="font-medium text-[13px] text-[var(--spock-ink)] truncate">
                      {f.title}
                    </span>
                    <span className="text-[11px] font-mono text-[var(--spock-ink-3)] ml-auto shrink-0">
                      {formatAgo(f.createdAt)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 mt-1 pl-3.5 text-[11px] font-mono text-[var(--spock-ink-3)] truncate">
                    <span className="truncate">{f.repo}</span>
                    <span>·</span>
                    <span className={severityTextClass(f.severity)}>{f.severity}</span>
                    <span>·</span>
                    <span>{f.ecosystem}</span>
                    <span className="ml-auto shrink-0">{statusLabel(f.status)}</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Clean White Detail Pane */}
      <div className="flex-1 min-w-0 min-h-0 overflow-y-auto bg-[var(--spock-surface)]">
        {!active ? (
          <div className="h-full flex items-center justify-center">
            <Empty size="sm" icon={<ShieldCheckIcon size={22} />} title="Select a finding" />
          </div>
        ) : (
          <div className="divide-y divide-[var(--spock-hair)]">
            {/* Title + Actions Header */}
            <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`size-2 rounded-full shrink-0 ${statusDotClass(active.status)}`} />
                  <h2 className="font-display text-base font-bold tracking-tight text-[var(--spock-ink)] truncate">
                    {active.title}
                  </h2>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 pl-4 text-xs font-mono text-[var(--spock-ink-2)]">
                  <span>{statusLabel(active.status)}</span>
                  <span className="text-[var(--spock-hair-strong)]">/</span>
                  <span className={severityTextClass(active.severity)}>{active.severity}</span>
                  <span className="text-[var(--spock-hair-strong)]">/</span>
                  <span>{active.ecosystem}</span>
                  <span className="text-[var(--spock-hair-strong)]">/</span>
                  <span>
                    {active.repo}@{active.baseSha.slice(0, 10)}
                  </span>
                  <span className="text-[var(--spock-hair-strong)]">/</span>
                  <span className="text-[var(--spock-ink-3)]">{active.bugSlug}</span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {active.hasBundle && (
                  <a
                    href={`/v1/findings/${encodeURIComponent(active.id)}?download=bundle`}
                    className="h-8 px-2.5 rounded-md border border-[var(--spock-hair)] bg-[var(--spock-surface)] hover:bg-[var(--spock-paper)] text-xs font-medium text-[var(--spock-ink)] inline-flex items-center gap-1.5 transition-colors"
                  >
                    <DownloadSimpleIcon size={13} />
                    Bundle
                  </a>
                )}
                {(active.repoArtifactHash || active.visibility === "public") && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    icon={<PlayIcon size={13} />}
                    onClick={() => void runVerify(active.id)}
                  >
                    {active.status === "verified" ? "Re-verify" : "Verify"}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || active.status === "review"}
                  icon={<CheckCircleIcon size={13} />}
                  onClick={() => void triage(active.id, "review")}
                >
                  {active.status === "review" ? "In Review" : "Mark Ready"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || active.status === "dismissed"}
                  icon={<XCircleIcon size={13} />}
                  onClick={() => void triage(active.id, "dismissed")}
                >
                  Dismiss
                </Button>
              </div>
            </div>

            {/* Single-row inline verification telemetry (zero card boxes) */}
            <div className="px-5 py-2 bg-[var(--spock-paper)] flex flex-wrap items-center gap-x-5 gap-y-1 text-xs font-mono">
              <span>
                <span className="text-[var(--spock-ink-3)]">Commit 1 </span>
                <span className="text-[var(--spock-ink)] font-medium">
                  {active.reproExitCode !== undefined
                    ? active.reproExitCode !== 0
                      ? `FAIL (${active.reproExitCode})`
                      : "PASS (invalid)"
                    : "pending"}
                </span>
              </span>
              <span>
                <span className="text-[var(--spock-ink-3)]">Commit 2 </span>
                <span className="text-[var(--spock-ink)] font-medium">
                  {active.fixExitCode !== undefined
                    ? active.fixExitCode === 0
                      ? "PASS (0)"
                      : `FAIL (${active.fixExitCode})`
                    : "pending"}
                </span>
              </span>
              <span>
                <span className="text-[var(--spock-ink-3)]">Verify </span>
                <span className="text-[var(--spock-ink)] font-medium">
                  {active.verifierDurationMs !== undefined
                    ? `${(active.verifierDurationMs / 1000).toFixed(2)}s`
                    : "—"}
                </span>
              </span>
              {active.spockSeed !== undefined && (
                <span>
                  <span className="text-[var(--spock-ink-3)]">Seed </span>
                  <span className="text-[var(--spock-ink)] font-medium">{active.spockSeed}</span>
                </span>
              )}
            </div>

            {/* Body: Alerts, Commands, Diffs, Report, Logs */}
            <div className="p-5 space-y-4">
              {actionError && <Banner variant="error">{actionError}</Banner>}
              {active.rejectionReason && (
                <Banner variant="error">
                  <strong>Rejected:</strong> {active.rejectionReason}
                </Banner>
              )}

              <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
                <div>
                  <div className="text-[11px] font-mono text-[var(--spock-ink-3)] mb-1">Repro</div>
                  <ClipboardText size="sm" text={active.reproCmd} />
                </div>
                {active.spockReplayCmd && (
                  <div>
                    <div className="text-[11px] font-mono text-[var(--spock-ink-3)] mb-1">Replay</div>
                    <ClipboardText size="sm" text={active.spockReplayCmd} />
                  </div>
                )}
              </div>

              {loadingDetail && !detail ? (
                <div className="py-6 flex justify-center">
                  <Loader />
                </div>
              ) : (
                detail && (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
                      <DiffBlock
                        title={`01-repro.patch · ${active.reproFiles.join(", ")}`}
                        badge={
                          active.reproExitCode !== undefined && active.reproExitCode !== 0
                            ? `FAIL ${active.reproExitCode}`
                            : "FAIL"
                        }
                        patch={detail.repro_patch}
                      />
                      <DiffBlock
                        title={`02-fix.patch · ${active.fixFiles.join(", ")}`}
                        badge={active.fixExitCode === 0 ? "PASS 0" : "PASS"}
                        patch={detail.fix_patch}
                      />
                    </div>

                    {detail.report_md && (
                      <div className="rounded-md border border-[var(--spock-hair)] bg-[var(--spock-paper)] p-3">
                        <div className="text-[11px] font-mono text-[var(--spock-ink-3)] mb-1.5">
                          Report
                        </div>
                        <pre className="text-xs font-mono whitespace-pre-wrap text-[var(--spock-ink)] max-h-52 overflow-y-auto leading-[1.5]">
                          {detail.report_md}
                        </pre>
                      </div>
                    )}

                    {detail.verifier_log && (
                      <div className="rounded-md border border-[var(--spock-hair)] bg-[var(--spock-surface)] overflow-hidden">
                        <div className="px-2.5 py-1.5 border-b border-[var(--spock-hair)] bg-[var(--spock-paper)] text-[11px] font-mono font-medium flex items-center gap-1.5 text-[var(--spock-ink-2)]">
                          <TerminalWindowIcon size={13} className="text-[var(--spock-ink-3)]" />
                          verifier.log
                        </div>
                        <pre className="p-2.5 text-[11px] font-mono whitespace-pre-wrap max-h-56 overflow-y-auto leading-[1.45] text-[var(--spock-ink)]">
                          {detail.verifier_log}
                        </pre>
                      </div>
                    )}
                  </div>
                )
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
