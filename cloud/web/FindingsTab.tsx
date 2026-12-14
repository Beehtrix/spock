import { Badge, Banner, Button, ClipboardText, Empty, Loader } from "@cloudflare/kumo";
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

function severityVariant(sev: FindingRecord["severity"]): "destructive" | "warning" | "outline" {
  if (sev === "critical" || sev === "high") return "destructive";
  if (sev === "medium") return "warning";
  return "outline";
}

function statusVariant(
  status: FindingStatus,
): "success" | "destructive" | "warning" | "info" | "outline" {
  switch (status) {
    case "verified":
    case "merged":
      return "success";
    case "review":
    case "pr_opened":
      return "info";
    case "rejected":
      return "destructive";
    case "verifying":
    case "pending_verify":
      return "warning";
    case "dismissed":
    default:
      return "outline";
  }
}

function DiffBlock({ title, badge, patch }: { title: string; badge: string; patch: string }) {
  const lines = patch ? patch.split("\n") : [];
  return (
    <div className="rounded-lg border spock-term overflow-hidden flex flex-col min-w-0">
      <div className="px-2.5 py-1.5 border-b spock-term-head flex items-center justify-between gap-2 text-[11px] font-mono">
        <span className="flex items-center gap-1.5 font-medium truncate text-[var(--spock-term-ink)]">
          <GitDiffIcon size={13} className="shrink-0 text-[var(--spock-term-info)]" />
          <span className="truncate">{title}</span>
        </span>
        <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-[var(--spock-term-ink)] shrink-0">
          {badge}
        </span>
      </div>
      <pre className="p-2 text-[11px] font-mono overflow-x-auto max-h-72 leading-[1.45]">
        {lines.length === 0 ? (
          <span className="text-[var(--spock-term-dim)]">(empty)</span>
        ) : (
          lines.map((line, i) => {
            const cls =
              line.startsWith("+") && !line.startsWith("+++")
                ? "text-[#86e3ad] bg-[#86e3ad]/10 block px-1"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "text-[#ff9e8c] bg-[#ff9e8c]/10 block px-1"
                  : line.startsWith("@@") || line.startsWith("diff ")
                    ? "text-[#7be0f0] block px-1"
                    : "text-[#d2e4e8] block px-1";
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

const STATUS_FILTERS = ["all", "verified", "review", "pending_verify", "rejected", "dismissed"] as const;

export function FindingsTab({
  findings,
  onFindingUpdated,
}: {
  findings: FindingRecord[];
  onFindingUpdated: (f: FindingRecord) => void;
}) {
  const [filterStatus, setFilterStatus] = useState<string>("all");
  const [repoQuery, setRepoQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(findings[0]?.id ?? null);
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
    if (!selectedId && filtered[0]) setSelectedId(filtered[0].id);
  }, [filtered, selectedId]);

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
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
      {/* Dense Findings List */}
      <div className="w-full lg:w-[320px] xl:w-[350px] shrink-0 border-b lg:border-b-0 lg:border-r border-[var(--spock-hair)] bg-[var(--spock-surface)] flex flex-col min-h-0 max-h-[38vh] lg:max-h-none">
        <div className="p-2 border-b border-[var(--spock-hair)] space-y-1.5 shrink-0">
          <input
            type="search"
            value={repoQuery}
            onChange={(e) => setRepoQuery(e.target.value)}
            placeholder="Filter repo or title…"
            className="w-full h-7 rounded-md border border-[var(--spock-hair)] bg-[var(--spock-paper)] px-2.5 text-xs font-mono text-[var(--spock-ink)] placeholder:text-[var(--spock-ink-3)] focus:outline-none focus:ring-1 focus:ring-[var(--spock-teal)]"
          />
          <div className="flex flex-wrap items-center gap-1">
            {STATUS_FILTERS.map((st) => {
              const isAct = filterStatus === st;
              const n = counts[st] ?? 0;
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => setFilterStatus(st)}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono transition-colors ${
                    isAct
                      ? "bg-[var(--spock-teal)] text-white"
                      : "text-[var(--spock-ink-2)] hover:bg-[var(--spock-sidebar)]"
                  }`}
                >
                  {st === "pending_verify" ? "pending" : st}
                  {n > 0 ? ` ${n}` : ""}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--spock-hair)]">
          {filtered.length === 0 ? (
            <div className="p-4">
              <Empty
                size="sm"
                icon={<BugIcon size={22} />}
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
                  onClick={() => setSelectedId(f.id)}
                  className={`w-full text-left px-3 py-2 transition-colors border-l-2 ${
                    isSel
                      ? "bg-[var(--spock-teal-soft)] border-l-[var(--spock-teal)]"
                      : "border-l-transparent hover:bg-[var(--spock-paper)]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-[var(--spock-ink-3)]">
                    <span className="truncate">{f.repo}</span>
                    <span className="shrink-0">{formatAgo(f.createdAt)}</span>
                  </div>
                  <div className="font-medium text-xs text-[var(--spock-ink)] mt-0.5 truncate">
                    {f.title}
                  </div>
                  <div className="flex items-center gap-1 mt-1">
                    <Badge variant={statusVariant(f.status)}>{f.status}</Badge>
                    <Badge variant={severityVariant(f.severity)}>{f.severity}</Badge>
                    <span className="text-[10px] font-mono text-[var(--spock-ink-3)] ml-auto">
                      {f.ecosystem}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Dense Full-Width Detail Pane */}
      <div className="flex-1 min-w-0 min-h-0 overflow-y-auto p-4 bg-[var(--spock-paper)]">
        {!active ? (
          <div className="h-full flex items-center justify-center">
            <Empty size="sm" icon={<ShieldCheckIcon size={24} />} title="Select a finding" />
          </div>
        ) : (
          <div className="space-y-3">
            {/* Compact Header + Actions */}
            <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-[var(--spock-hair)]">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={statusVariant(active.status)}>{active.status}</Badge>
                  <Badge variant={severityVariant(active.severity)}>{active.severity}</Badge>
                  <Badge variant="outline">{active.ecosystem}</Badge>
                  <span className="text-[11px] font-mono text-[var(--spock-ink-3)]">
                    {active.repo}@{active.baseSha.slice(0, 10)} · {active.bugSlug}
                  </span>
                </div>
                <h2 className="font-display text-base font-bold tracking-tight mt-1 text-[var(--spock-ink)]">
                  {active.title}
                </h2>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {active.repoArtifactHash && (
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

            {actionError && <Banner variant="error">{actionError}</Banner>}
            {active.rejectionReason && (
              <Banner variant="error">
                <strong>Rejected:</strong> {active.rejectionReason}
              </Banner>
            )}

            {/* Dense 5-cell telemetry strip */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px] font-mono">
              <div className="px-2.5 py-2 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)]">
                <div className="text-[10px] text-[var(--spock-ink-3)]">Commit 1 (repro)</div>
                <div className="font-semibold mt-0.5 text-[var(--spock-ink)]">
                  {active.reproExitCode !== undefined
                    ? active.reproExitCode !== 0
                      ? `FAIL (${active.reproExitCode})`
                      : "PASS (invalid)"
                    : "pending"}
                </div>
              </div>
              <div className="px-2.5 py-2 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)]">
                <div className="text-[10px] text-[var(--spock-ink-3)]">Commit 2 (fix)</div>
                <div className="font-semibold mt-0.5 text-[var(--spock-ink)]">
                  {active.fixExitCode !== undefined
                    ? active.fixExitCode === 0
                      ? "PASS (0)"
                      : `FAIL (${active.fixExitCode})`
                    : "pending"}
                </div>
              </div>
              <div className="px-2.5 py-2 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)]">
                <div className="text-[10px] text-[var(--spock-ink-3)]">Verify</div>
                <div className="font-semibold mt-0.5 text-[var(--spock-ink)]">
                  {active.verifierDurationMs !== undefined
                    ? `${(active.verifierDurationMs / 1000).toFixed(2)}s`
                    : "—"}
                </div>
              </div>
              <div className="px-2.5 py-2 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)]">
                <div className="text-[10px] text-[var(--spock-ink-3)]">Seed</div>
                <div className="font-semibold mt-0.5 text-[var(--spock-ink)]">
                  {active.spockSeed !== undefined ? active.spockSeed : "—"}
                </div>
              </div>
              <div className="px-2.5 py-2 rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)]">
                <div className="text-[10px] text-[var(--spock-ink-3)]">Bundle</div>
                <div className="font-semibold mt-0.5 truncate">
                  {active.hasBundle ? (
                    <a
                      href={`/v1/findings/${encodeURIComponent(active.id)}?download=bundle`}
                      className="text-[var(--spock-teal)] inline-flex items-center gap-1 hover:underline"
                    >
                      <DownloadSimpleIcon size={12} />
                      {active.bugSlug}.bundle
                    </a>
                  ) : (
                    <span className="text-[var(--spock-ink-3)]">—</span>
                  )}
                </div>
              </div>
            </div>

            {/* Compact Commands Row */}
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
              {active.spockReplayCmd && (
                <div>
                  <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--spock-ink-3)] mb-1">
                    Replay
                  </div>
                  <ClipboardText size="sm" text={active.spockReplayCmd} />
                </div>
              )}
              <div>
                <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--spock-ink-3)] mb-1">
                  Repro
                </div>
                <ClipboardText size="sm" text={active.reproCmd} />
              </div>
            </div>

            {loadingDetail && !detail ? (
              <div className="py-6 flex justify-center">
                <Loader />
              </div>
            ) : (
              detail && (
                <div className="space-y-3">
                  {/* Side-by-side 2-commit diffs on wide screens */}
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
                    <div className="rounded-lg border border-[var(--spock-hair)] bg-[var(--spock-surface)] p-3">
                      <div className="text-[10px] font-mono font-semibold uppercase tracking-wider text-[var(--spock-ink-3)] mb-1.5">
                        Report
                      </div>
                      <pre className="text-[11px] font-mono whitespace-pre-wrap text-[var(--spock-ink)] max-h-48 overflow-y-auto leading-[1.45]">
                        {detail.report_md}
                      </pre>
                    </div>
                  )}

                  {detail.verifier_log && (
                    <div className="rounded-lg border spock-term overflow-hidden">
                      <div className="px-2.5 py-1.5 border-b spock-term-head text-[11px] font-mono font-medium flex items-center gap-1.5 text-[var(--spock-term-ink)]">
                        <TerminalWindowIcon size={13} className="text-[var(--spock-term-info)]" />
                        verifier.log
                      </div>
                      <pre className="p-2.5 text-[11px] font-mono whitespace-pre-wrap max-h-56 overflow-y-auto leading-[1.45] text-[#cfe3e7]">
                        {detail.verifier_log}
                      </pre>
                    </div>
                  )}
                </div>
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}
