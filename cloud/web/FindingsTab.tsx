import { Badge, Banner, Button, ClipboardText, Empty, Loader, Surface, Text } from "@cloudflare/kumo";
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
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function severityVariant(sev: FindingRecord["severity"]): "destructive" | "warning" | "outline" {
  if (sev === "critical" || sev === "high") return "destructive";
  if (sev === "medium") return "warning";
  return "outline";
}

function statusVariant(
  status: FindingStatus,
): "success" | "destructive" | "warning" | "outline" {
  if (status === "verified" || status === "merged" || status === "review") return "success";
  if (status === "rejected") return "destructive";
  if (status === "verifying" || status === "pending_verify" || status === "pr_opened") return "warning";
  return "outline";
}

function DiffBlock({ title, badge, patch }: { title: string; badge: string; patch: string }) {
  const lines = patch ? patch.split(/\r?\n/) : [];
  return (
    <div className="rounded-lg border border-kumo-hairline overflow-hidden">
      <div className="px-3 py-2 border-b border-kumo-hairline bg-kumo-elevated flex items-center justify-between gap-2">
        <span className="text-xs font-mono font-medium flex items-center gap-1.5">
          <GitDiffIcon size={14} />
          {title}
        </span>
        <Badge variant={badge.includes("FAIL") ? "destructive" : "success"}>{badge}</Badge>
      </div>
      <pre className="p-3 text-xs font-mono overflow-x-auto max-h-72 overflow-y-auto bg-kumo-canvas leading-relaxed">
        {lines.length === 0 ? (
          <span className="text-kumo-subtle">(empty patch)</span>
        ) : (
          lines.map((line, i) => {
            const cls =
              line.startsWith("+") && !line.startsWith("+++")
                ? "text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 block px-1"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "text-rose-600 dark:text-rose-400 bg-rose-500/10 block px-1"
                  : line.startsWith("@@") || line.startsWith("diff ")
                    ? "text-sky-600 dark:text-sky-400 block px-1"
                    : "text-kumo-default block px-1";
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

  const filtered = useMemo(() => {
    return findings.filter((f) => {
      if (filterStatus !== "all" && f.status !== filterStatus) return false;
      if (repoQuery.trim() && !f.repo.toLowerCase().includes(repoQuery.trim().toLowerCase())) {
        return false;
      }
      return true;
    });
  }, [findings, filterStatus, repoQuery]);

  useEffect(() => {
    if (!selectedId && filtered[0]) {
      setSelectedId(filtered[0].id);
    }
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
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {(["all", "verified", "review", "pending_verify", "rejected", "dismissed"] as const).map(
            (st) => (
              <Button
                key={st}
                size="sm"
                variant={filterStatus === st ? "primary" : "ghost"}
                onClick={() => setFilterStatus(st)}
              >
                {st.replace("_", " ")}
              </Button>
            ),
          )}
        </div>
        <input
          type="search"
          value={repoQuery}
          onChange={(e) => setRepoQuery(e.target.value)}
          placeholder="Filter by repo…"
          className="h-8 rounded-lg border border-kumo-hairline bg-kumo-base px-3 text-xs font-mono text-kumo-default focus:outline-none focus:ring-2 focus:ring-kumo-brand"
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <Surface className="lg:col-span-5 rounded-xl border border-kumo-hairline bg-kumo-base overflow-hidden">
          <div className="px-4 py-3 border-b border-kumo-hairline flex items-center justify-between">
            <Text as="h2" variant="heading3">
              Verified 2-Commit Findings
            </Text>
            <span className="text-xs font-mono text-kumo-subtle">{filtered.length} shown</span>
          </div>

          {filtered.length === 0 ? (
            <div className="p-6">
              <Empty
                size="sm"
                icon={<BugIcon size={28} />}
                title="No findings yet"
                description="Submit a 2-commit finding via CLI (spock cloud findings submit) or MCP (spock_cloud_finding_submit)."
              />
            </div>
          ) : (
            <div className="divide-y divide-kumo-hairline max-h-[680px] overflow-y-auto">
              {filtered.map((f) => {
                const isSel = f.id === selectedId;
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setSelectedId(f.id)}
                    className={`w-full text-left px-4 py-3 transition-colors hover:bg-kumo-elevated/70 ${
                      isSel ? "bg-kumo-elevated" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs text-kumo-subtle truncate">{f.repo}</span>
                      <span className="text-[11px] font-mono text-kumo-subtle shrink-0">
                        {formatAgo(f.createdAt)}
                      </span>
                    </div>
                    <div className="font-medium text-sm mt-0.5 truncate">{f.title}</div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                      <Badge variant={statusVariant(f.status)}>{f.status}</Badge>
                      <Badge variant={severityVariant(f.severity)}>{f.severity}</Badge>
                      <Badge variant="outline">{f.ecosystem}</Badge>
                      <span className="text-[11px] font-mono text-kumo-subtle truncate">
                        {f.bugSlug}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </Surface>

        <Surface className="lg:col-span-7 rounded-xl border border-kumo-hairline bg-kumo-base p-5 space-y-4">
          {!active ? (
            <Empty
              size="sm"
              icon={<ShieldCheckIcon size={28} />}
              title="Select a finding"
              description="Inspect the standalone Commit 1 repro diff, Commit 2 surgical fix, verifier logs, and branch bundle."
            />
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={statusVariant(active.status)}>{active.status}</Badge>
                    <Badge variant={severityVariant(active.severity)}>{active.severity}</Badge>
                    <Badge variant="outline">{active.ecosystem}</Badge>
                    <Badge variant="outline">{active.visibility}</Badge>
                  </div>
                  <div className="mt-2">
                    <Text as="h2" variant="heading2">
                      {active.title}
                    </Text>
                  </div>
                  <div className="text-xs font-mono text-kumo-subtle mt-1">
                    {active.repo} @ {active.baseSha.slice(0, 12)} · branch{" "}
                    <span className="text-kumo-default">{active.bugSlug}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {active.repoArtifactHash && (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      icon={<PlayIcon size={14} />}
                      onClick={() => void runVerify(active.id)}
                    >
                      {active.status === "verified" ? "Re-verify" : "Verify"}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy || active.status === "review"}
                    icon={<CheckCircleIcon size={14} />}
                    onClick={() => void triage(active.id, "review")}
                  >
                    Approve for PR
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || active.status === "dismissed"}
                    icon={<XCircleIcon size={14} />}
                    onClick={() => void triage(active.id, "dismissed")}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>

              {actionError && <Banner variant="error">{actionError}</Banner>}
              {active.rejectionReason && (
                <Banner variant="error">
                  <strong>Verifier rejected:</strong> {active.rejectionReason}
                </Banner>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono">
                <div className="p-2.5 rounded-lg border border-kumo-hairline bg-kumo-canvas">
                  <div className="text-kumo-subtle">Commit 1 (base)</div>
                  <div className="font-semibold mt-0.5">
                    {active.reproExitCode !== undefined
                      ? active.reproExitCode !== 0
                        ? `FAIL (exit ${active.reproExitCode})`
                        : "PASS (invalid)"
                      : "pending"}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg border border-kumo-hairline bg-kumo-canvas">
                  <div className="text-kumo-subtle">Commit 2 (fix)</div>
                  <div className="font-semibold mt-0.5">
                    {active.fixExitCode !== undefined
                      ? active.fixExitCode === 0
                        ? "PASS (exit 0)"
                        : `FAIL (exit ${active.fixExitCode})`
                      : "pending"}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg border border-kumo-hairline bg-kumo-canvas">
                  <div className="text-kumo-subtle">Verify time</div>
                  <div className="font-semibold mt-0.5">
                    {active.verifierDurationMs !== undefined
                      ? `${(active.verifierDurationMs / 1000).toFixed(1)}s`
                      : "–"}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg border border-kumo-hairline bg-kumo-canvas">
                  <div className="text-kumo-subtle">Git Bundle</div>
                  <div className="font-semibold mt-0.5">
                    {active.hasBundle ? (
                      <a
                        href={`/v1/findings/${encodeURIComponent(active.id)}?download=bundle`}
                        className="text-kumo-brand inline-flex items-center gap-1 hover:underline"
                      >
                        <DownloadSimpleIcon size={13} />
                        {active.bugSlug}.bundle
                      </a>
                    ) : (
                      "not built"
                    )}
                  </div>
                </div>
              </div>

              {active.spockReplayCmd && (
                <div>
                  <div className="text-xs font-medium text-kumo-subtle mb-1">
                    Spock DST Seed Replay
                    {active.spockSeed !== undefined ? ` (seed ${active.spockSeed})` : ""}
                  </div>
                  <ClipboardText size="base" text={active.spockReplayCmd} />
                </div>
              )}

              <div>
                <div className="text-xs font-medium text-kumo-subtle mb-1">
                  Native Repro Command
                </div>
                <ClipboardText size="base" text={active.reproCmd} />
              </div>

              {loadingDetail && !detail ? (
                <div className="py-8 flex justify-center">
                  <Loader />
                </div>
              ) : (
                detail && (
                  <div className="space-y-3">
                    {detail.report_md && (
                      <div className="rounded-lg border border-kumo-hairline bg-kumo-canvas p-3">
                        <div className="text-xs font-medium text-kumo-subtle mb-1.5">Report</div>
                        <pre className="text-xs font-mono whitespace-pre-wrap text-kumo-default max-h-56 overflow-y-auto">
                          {detail.report_md}
                        </pre>
                      </div>
                    )}

                    <DiffBlock
                      title={`Commit 1: 01-repro.patch (${active.reproFiles.join(", ")})`}
                      badge={
                        active.reproExitCode !== undefined && active.reproExitCode !== 0
                          ? `FAIL exit ${active.reproExitCode}`
                          : "Commit 1 [FAIL]"
                      }
                      patch={detail.repro_patch}
                    />

                    <DiffBlock
                      title={`Commit 2: 02-fix.patch (${active.fixFiles.join(", ")})`}
                      badge={active.fixExitCode === 0 ? "PASS exit 0" : "Commit 2 [PASS]"}
                      patch={detail.fix_patch}
                    />

                    {detail.verifier_log && (
                      <div className="rounded-lg border border-kumo-hairline overflow-hidden">
                        <div className="px-3 py-2 border-b border-kumo-hairline bg-kumo-elevated text-xs font-mono font-medium flex items-center gap-1.5">
                          <TerminalWindowIcon size={14} />
                          verifier.log
                        </div>
                        <pre className="p-3 text-xs font-mono whitespace-pre-wrap bg-kumo-canvas max-h-60 overflow-y-auto text-kumo-subtle">
                          {detail.verifier_log}
                        </pre>
                      </div>
                    )}
                  </div>
                )
              )}
            </>
          )}
        </Surface>
      </div>
    </section>
  );
}
