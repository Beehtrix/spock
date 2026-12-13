// Admin panel UI (/admin) + JSON/SSE job & log tailing API (/admin/api/*).

import type { SpockStorage } from "./storage.ts";

export interface AdminContext {
  readonly storage: SpockStorage;
  readonly version: string;
  readonly runtimes: readonly string[];
  readonly user: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export async function handleAdminRequest(
  request: Request,
  url: URL,
  ctx: AdminContext,
): Promise<Response | null> {
  const { pathname } = url;
  const method = request.method;

  if (method === "GET" && (pathname === "/" || pathname === "/admin" || pathname === "/admin/")) {
    return new Response(renderAdminHtml(ctx), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (method === "GET" && pathname === "/admin/api/overview") {
    const [active, recent, storage, runnerCfg] = await Promise.all([
      ctx.storage.listActiveJobs(50),
      ctx.storage.listRecentJobs(50),
      ctx.storage.storageStats(),
      ctx.storage.getRunnerConfig(),
    ]);
    return jsonResponse({
      service: "spock-cloud",
      version: ctx.version,
      user: ctx.user,
      runtimes: ctx.runtimes,
      mcp_endpoint: "/mcp",
      container_pool: {
        max_instances: runnerCfg.maxInstances,
        default_instance_type: runnerCfg.defaultInstanceType,
        default_shards: runnerCfg.defaultShards,
        inactivity_timeout_ms: runnerCfg.inactivityTimeoutMs,
        scheduling_policy: "durable-object",
      },
      config: runnerCfg,
      storage,
      active_jobs: active,
      recent_jobs: recent,
    });
  }

  if (method === "GET" && pathname === "/admin/api/config") {
    const config = await ctx.storage.getRunnerConfig();
    return jsonResponse({ config });
  }

  if (method === "PUT" && pathname === "/admin/api/config") {
    let body: {
      maxInstances?: number | null;
      defaultShards?: number;
      defaultInstanceType?: string;
      inactivityTimeoutMs?: number;
    };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    try {
      const config = await ctx.storage.updateRunnerConfig(body, ctx.user);
      return jsonResponse({ config });
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  if (method === "GET" && pathname === "/admin/api/jobs") {
    const status = url.searchParams.get("status") ?? "all";
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50));
    const jobs =
      status === "running"
        ? await ctx.storage.listActiveJobs(limit)
        : await ctx.storage.listRecentJobs(limit);
    return jsonResponse({ jobs });
  }

  const jobMatch = /^\/admin\/api\/jobs\/([^/]+)$/.exec(pathname);
  if (method === "GET" && jobMatch) {
    const job = await ctx.storage.getJob(jobMatch[1]);
    if (!job) return jsonResponse({ error: "job not found" }, 404);
    const logs = await ctx.storage.getJobLogs(jobMatch[1], 0, 500);
    return jsonResponse({ job, logs });
  }

  const logsMatch = /^\/admin\/api\/jobs\/([^/]+)\/logs$/.exec(pathname);
  if (method === "GET" && logsMatch) {
    const jobId = logsMatch[1];
    const after = Math.max(0, Number(url.searchParams.get("after") ?? "0") || 0);
    const [job, logs] = await Promise.all([
      ctx.storage.getJob(jobId),
      ctx.storage.getJobLogs(jobId, after, 500),
    ]);
    if (!job) return jsonResponse({ error: "job not found" }, 404);
    return jsonResponse({ job_id: jobId, status: job.status, logs });
  }

  const streamMatch = /^\/admin\/api\/jobs\/([^/]+)\/stream$/.exec(pathname);
  if (method === "GET" && streamMatch) {
    const jobId = streamMatch[1];
    const initialAfter = Math.max(0, Number(url.searchParams.get("after") ?? "0") || 0);
    return createLogSseResponse(jobId, initialAfter, ctx.storage, request.signal);
  }

  return null;
}

function createLogSseResponse(
  jobId: string,
  initialAfter: number,
  storage: SpockStorage,
  signal: AbortSignal,
): Response {
  const enc = new TextEncoder();
  let lastSeq = initialAfter;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        if (closed) return;
        controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      try {
        // Stream updates for up to 60s or until job completes.
        const deadline = Date.now() + 60_000;
        while (!closed && !signal.aborted && Date.now() < deadline) {
          const [job, logs] = await Promise.all([
            storage.getJob(jobId),
            storage.getJobLogs(jobId, lastSeq, 200),
          ]);
          if (!job) {
            send("error", { error: "job not found" });
            break;
          }
          for (const entry of logs) {
            lastSeq = Math.max(lastSeq, entry.seq);
            send("log", entry);
          }
          send("status", {
            id: job.id,
            status: job.status,
            shardsCompleted: job.shardsCompleted,
            shardsRequested: job.shardsRequested,
            wallMs: job.wallMs,
            summary: job.summary,
          });
          if (job.status !== "running") {
            send("done", job);
            break;
          }
          await new Promise((r) => setTimeout(r, 400));
        }
      } catch (err) {
        if (!closed) {
          send("error", { error: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (!closed) {
          closed = true;
          controller.close();
        }
      }
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderAdminHtml(ctx: AdminContext): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>spock cloud — admin</title>
<style>
  :root {
    --bg: #0b0d10; --panel: #14181f; --border: #252c38;
    --fg: #eef2f7; --muted: #8b96a8; --accent: #f38020;
    --ok: #34d399; --fail: #f87171; --run: #60a5fa;
    --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f7f9; --panel: #ffffff; --border: #dfe3ea;
      --fg: #111827; --muted: #5a6577; --accent: #d9650b;
      --ok: #059669; --fail: #dc2626; --run: #2563eb;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--fg); line-height: 1.45; }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; padding: 14px 18px; border-bottom: 1px solid var(--border); background: var(--panel); }
  header h1 { margin: 0; font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  .pill { font-family: var(--mono); font-size: 12px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
  main { max-width: 1120px; margin: 0 auto; padding: 16px; display: grid; gap: 16px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
  .card h2 { margin: 0 0 8px; font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  .metric { font-family: var(--mono); font-size: 20px; font-weight: 600; }
  .sub { font-size: 12px; color: var(--muted); margin-top: 2px; font-family: var(--mono); }
  .jobs-list { display: grid; gap: 6px; }
  .job-row { display: grid; grid-template-columns: auto 1fr auto; gap: 10px; align-items: center; padding: 9px 11px; border: 1px solid var(--border); border-radius: 8px; cursor: pointer; background: transparent; color: inherit; text-align: left; width: 100%; font: inherit; }
  .job-row:hover, .job-row.selected { border-color: var(--accent); }
  .badge { font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 999px; font-weight: 600; text-transform: uppercase; }
  .badge.running { color: var(--run); border: 1px solid var(--run); }
  .badge.passed { color: var(--ok); border: 1px solid var(--ok); }
  .badge.failed, .badge.error { color: var(--fail); border: 1px solid var(--fail); }
  .job-title { font-family: var(--mono); font-size: 13px; word-break: break-all; }
  .job-meta { font-size: 12px; color: var(--muted); font-family: var(--mono); }
  pre.logs { margin: 0; padding: 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); font-family: var(--mono); font-size: 12px; overflow: auto; max-height: 360px; white-space: pre-wrap; word-break: break-word; }
  .row-between { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  button.btn { background: var(--panel); color: var(--fg); border: 1px solid var(--border); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; font-family: var(--mono); }
  button.btn:hover { border-color: var(--accent); }
  code { font-family: var(--mono); font-size: 12px; }
</style>
</head>
<body>
<header>
  <h1>spock cloud <span class="pill">v${escapeHtml(ctx.version)}</span></h1>
  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
    <span class="pill">user: ${escapeHtml(ctx.user)}</span>
    <span class="pill">storage: keystonedb</span>
    <span class="pill">mcp: /mcp</span>
    <button class="btn" id="refreshBtn">Refresh</button>
  </div>
</header>
<main>
  <section class="stats" id="stats">
    <div class="card"><h2>Running Jobs</h2><div class="metric" id="mActive">-</div><div class="sub" id="mPool">-</div></div>
    <div class="card"><h2>Recent Jobs</h2><div class="metric" id="mRecent">-</div><div class="sub" id="mRuntimes">-</div></div>
    <div class="card"><h2>KeystoneDB Artifacts</h2><div class="metric" id="mArt">-</div><div class="sub" id="mArtSub">-</div></div>
    <div class="card"><h2>MCP Endpoint</h2><div class="metric" style="font-size:14px">/mcp</div><div class="sub">spock_cloud_{status,config,jobs,snapshots,check,prove}</div></div>
  </section>

  <section class="card">
    <div class="row-between"><h2>Runner Config (KeystoneDB)</h2><span class="sub" id="cfgStatus">loaded from DB</span></div>
    <form id="cfgForm" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;align-items:end;margin-top:8px">
      <label class="sub">maxInstances (blank = unlimited)<br><input id="cfgMax" type="number" min="1" placeholder="unlimited" style="width:100%;margin-top:4px;padding:6px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font-family:var(--mono)"></label>
      <label class="sub">defaultShards<br><input id="cfgShards" type="number" min="1" style="width:100%;margin-top:4px;padding:6px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font-family:var(--mono)"></label>
      <label class="sub">defaultInstanceType<br><select id="cfgType" style="width:100%;margin-top:4px;padding:6px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font-family:var(--mono)"><option>lite</option><option>basic</option><option>standard-1</option><option>standard-2</option><option>standard-3</option><option>standard-4</option></select></label>
      <label class="sub">inactivityTimeoutMs<br><input id="cfgTimeout" type="number" min="5000" step="1000" style="width:100%;margin-top:4px;padding:6px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--fg);font-family:var(--mono)"></label>
      <button class="btn" type="submit" style="height:32px">Save Config</button>
    </form>
  </section>

  <section class="card">
    <div class="row-between"><h2>Running &amp; Recent Jobs</h2><span class="sub" id="pollStatus">live polling 2s</span></div>
    <div class="jobs-list" id="jobsList"><div class="sub">Loading jobs…</div></div>
  </section>

  <section class="card">
    <div class="row-between">
      <h2 id="logHeading">Live Log Tail</h2>
      <span class="sub" id="streamState">select a job to tail</span>
    </div>
    <pre class="logs" id="logBox">Select any running or recent job above to tail its live logs and output.</pre>
  </section>
</main>
<script>
let selectedJobId = null;
let eventSource = null;

function fmtAgo(ms) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  return Math.round(s / 3600) + "h ago";
}

function renderJobButton(job) {
  const btn = document.createElement("button");
  btn.className = "job-row" + (job.id === selectedJobId ? " selected" : "");
  const badge = document.createElement("span");
  badge.className = "badge " + job.status;
  badge.textContent = job.status;
  const mid = document.createElement("div");
  const title = document.createElement("div");
  title.className = "job-title";
  title.textContent = job.kind + "  " + job.spec + (job.testName ? "::" + job.testName : "");
  const meta = document.createElement("div");
  meta.className = "job-meta";
  meta.textContent = "id=" + job.id.slice(0, 8) + " shards=" + job.shardsCompleted + "/" + job.shardsRequested + (job.wallMs != null ? " " + job.wallMs + "ms" : "") + (job.summary ? " · " + job.summary : "");
  mid.append(title, meta);
  const right = document.createElement("div");
  right.className = "job-meta";
  right.textContent = fmtAgo(job.startedAt);
  btn.append(badge, mid, right);
  btn.onclick = () => selectJob(job.id);
  return btn;
}

function selectJob(jobId) {
  selectedJobId = jobId;
  if (eventSource) { eventSource.close(); eventSource = null; }
  const box = document.getElementById("logBox");
  const head = document.getElementById("logHeading");
  const state = document.getElementById("streamState");
  head.textContent = "Live Log Tail · " + jobId;
  box.textContent = "";
  state.textContent = "connecting SSE…";

  eventSource = new EventSource("/admin/api/jobs/" + encodeURIComponent(jobId) + "/stream");
  eventSource.addEventListener("log", (ev) => {
    const entry = JSON.parse(ev.data);
    const t = new Date(entry.ts).toISOString().slice(11, 23);
    box.textContent += "[" + t + "] [" + entry.level + "] [" + entry.runnerId + "] " + entry.message + "\\n";
    box.scrollTop = box.scrollHeight;
  });
  eventSource.addEventListener("status", (ev) => {
    const st = JSON.parse(ev.data);
    state.textContent = st.status + " (" + st.shardsCompleted + "/" + st.shardsRequested + " shards)";
  });
  eventSource.addEventListener("done", (ev) => {
    const job = JSON.parse(ev.data);
    if (job.output) {
      box.textContent += "\\n--- output ---\\n" + JSON.stringify(job.output, null, 2) + "\\n";
      box.scrollTop = box.scrollHeight;
    }
    state.textContent = "done (" + job.status + ")";
    eventSource.close();
    eventSource = null;
  });
  eventSource.onerror = () => {
    state.textContent = "stream closed";
  };
}

async function refresh() {
  try {
    const res = await fetch("/admin/api/overview");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    document.getElementById("mActive").textContent = String(data.active_jobs.length);
    const maxLabel = data.container_pool.max_instances == null ? "unlimited" : "max " + data.container_pool.max_instances;
    document.getElementById("mPool").textContent = maxLabel + " × " + data.container_pool.default_instance_type + " · idle " + Math.round((data.container_pool.inactivity_timeout_ms || 300000) / 1000) + "s";
    if (data.config && document.activeElement?.form?.id !== "cfgForm") {
      document.getElementById("cfgMax").value = data.config.maxInstances == null ? "" : String(data.config.maxInstances);
      document.getElementById("cfgShards").value = String(data.config.defaultShards);
      document.getElementById("cfgType").value = data.config.defaultInstanceType;
      document.getElementById("cfgTimeout").value = String(data.config.inactivityTimeoutMs);
    }
    document.getElementById("mRecent").textContent = String(data.recent_jobs.length);
    document.getElementById("mRuntimes").textContent = data.runtimes.join(", ");
    if (data.storage.artifacts) {
      document.getElementById("mArt").textContent = String(data.storage.artifacts.rows);
      document.getElementById("mArtSub").textContent = Math.round(data.storage.artifacts.liveBytes / 1024) + " KiB · " + data.storage.artifacts.shards + " shard(s)";
    } else {
      document.getElementById("mArt").textContent = "ready";
      document.getElementById("mArtSub").textContent = "keystonedb";
    }
    const list = document.getElementById("jobsList");
    list.innerHTML = "";
    const combined = [...data.active_jobs, ...data.recent_jobs.filter((r) => !data.active_jobs.some((a) => a.id === r.id))];
    if (combined.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sub";
      empty.textContent = "No jobs yet. Run spock test --cloud, spock check --cloud, or spock prove --cloud.";
      list.append(empty);
    } else {
      for (const job of combined) list.append(renderJobButton(job));
      if (!selectedJobId) selectJob(combined[0].id);
    }
  } catch (err) {
    document.getElementById("pollStatus").textContent = "error: " + err.message;
  }
}

document.getElementById("cfgForm").onsubmit = async (ev) => {
  ev.preventDefault();
  const rawMax = document.getElementById("cfgMax").value.trim();
  const payload = {
    maxInstances: rawMax === "" ? null : Number(rawMax),
    defaultShards: Number(document.getElementById("cfgShards").value),
    defaultInstanceType: document.getElementById("cfgType").value,
    inactivityTimeoutMs: Number(document.getElementById("cfgTimeout").value),
  };
  const st = document.getElementById("cfgStatus");
  st.textContent = "saving…";
  const r = await fetch("/admin/api/config", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  st.textContent = r.ok ? "saved to KeystoneDB" : "error: HTTP " + r.status;
  if (r.ok) refresh();
};
document.getElementById("refreshBtn").onclick = refresh;
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>`;
}
