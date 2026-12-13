// Remote Streamable HTTP MCP endpoint (/mcp) for spock cloud (JSON-RPC 2.0, MCP 2025-03-26).
// Allows coding agents & mcpfs to inspect running jobs, tail logs, and run inline check/prove jobs.

import type { CommandRunResponse } from "./protocol.ts";
import { sha256Hex } from "./protocol.ts";
import type { SpockStorage } from "./storage.ts";

export interface McpHandlerDeps {
  readonly storage: SpockStorage;
  readonly version: string;
  readonly runtimes: readonly string[];
  readonly user: string;
  readonly runInlineCommand: (
    kind: "check" | "prove",
    input: {
      hash: string;
      filename: string;
      model?: string;
      symbolic?: boolean;
      solver?: string;
      timeout?: number;
      json?: boolean;
    },
  ) => Promise<{ jobId: string; response: CommandRunResponse }>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export const MCP_TOOLS = [
  {
    name: "spock_cloud_status",
    description:
      "Return spock cloud health, available runtimes, KeystoneDB runner config (limits, shards, timeout), active job count, and storage stats.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "spock_cloud_config_get",
    description: "Read the live KeystoneDB-backed runner configuration (maxInstances, defaultShards, defaultInstanceType, inactivityTimeoutMs).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "spock_cloud_config_set",
    description: "Update the live KeystoneDB-backed runner configuration (set maxInstances to null for unlimited).",
    inputSchema: {
      type: "object",
      properties: {
        maxInstances: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
        defaultShards: { type: "integer", minimum: 1 },
        defaultInstanceType: {
          type: "string",
          enum: ["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"],
        },
        inactivityTimeoutMs: { type: "integer", minimum: 5000 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "spock_cloud_jobs",
    description: "List running and recent spock cloud jobs stored in KeystoneDB.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["all", "running"], default: "all" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "spock_cloud_snapshots",
    description:
      "List R2-stored DST WASI state snapshots and pre-compiled .cwasm snapshots indexed in KeystoneDB.",
    inputSchema: {
      type: "object",
      properties: {
        wasm_hash: { type: "string", description: "Optional .wasm SHA-256 filter" },
        kind: { type: "string", enum: ["wasi-state", "cwasm"] },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "spock_cloud_job_logs",
    description: "Tail logs and inspect full output/trace for a spock cloud job by ID.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job ID from spock_cloud_jobs" },
        after_seq: { type: "integer", minimum: 0, default: 0 },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "spock_cloud_check",
    description:
      "Model-check an inline .spock specification inside a spock cloud Cloudflare Container.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Full .spock specification source text" },
        filename: { type: "string", default: "spec/inline.spock" },
        model: { type: "string", description: "Optional specific model name" },
        symbolic: { type: "boolean", default: false },
        json: { type: "boolean", default: true },
      },
      required: ["source"],
      additionalProperties: false,
    },
  },
  {
    name: "spock_cloud_prove",
    description:
      "Run inductive Z3 proof obligations on an inline .spock specification inside a spock cloud Cloudflare Container.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Full .spock specification source text" },
        filename: { type: "string", default: "spec/inline.spock" },
        model: { type: "string", description: "Optional specific model name" },
        solver: { type: "string", enum: ["z3", "cvc5"], default: "z3" },
        timeout: { type: "integer", minimum: 1, maximum: 120, default: 15 },
        json: { type: "boolean", default: true },
      },
      required: ["source"],
      additionalProperties: false,
    },
  },
];

function rpcOk(id: string | number | null, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function rpcErr(id: string | number | null, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function toolText(value: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export async function handleMcpRequest(request: Request, deps: McpHandlerDeps): Promise<Response> {
  if (request.method === "GET") {
    return new Response(
      JSON.stringify({
        name: "spock-cloud",
        version: deps.version,
        protocol: "mcp-streamable-http",
        tools: MCP_TOOLS.map((t) => t.name),
      }),
      { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
    );
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "method not allowed" }), {
      status: 405,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  let req: JsonRpcRequest;
  try {
    req = (await request.json()) as JsonRpcRequest;
  } catch {
    return rpcErr(null, -32700, "Parse error: invalid JSON");
  }

  const id = req.id ?? null;
  const method = req.method ?? "";

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }

  if (method === "ping") {
    return rpcOk(id, {});
  }

  if (method === "initialize") {
    return rpcOk(id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "spock-cloud", version: deps.version },
    });
  }

  if (method === "tools/list") {
    return rpcOk(id, { tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const params = req.params ?? {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const args = (
      typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {}
    ) as Record<string, unknown>;

    try {
      if (toolName === "spock_cloud_status") {
        const [active, storage, runnerCfg] = await Promise.all([
          deps.storage.listActiveJobs(50),
          deps.storage.storageStats(),
          deps.storage.getRunnerConfig(),
        ]);
        return rpcOk(
          id,
          toolText({
            ok: true,
            version: deps.version,
            user: deps.user,
            runtimes: deps.runtimes,
            active_jobs: active.length,
            container_pool: {
              max_instances: runnerCfg.maxInstances,
              default_instance_type: runnerCfg.defaultInstanceType,
              default_shards: runnerCfg.defaultShards,
              inactivity_timeout_ms: runnerCfg.inactivityTimeoutMs,
              scheduling_policy: "durable-object",
            },
            storage,
          }),
        );
      }

      if (toolName === "spock_cloud_config_get") {
        const config = await deps.storage.getRunnerConfig();
        return rpcOk(id, toolText({ config }));
      }

      if (toolName === "spock_cloud_config_set") {
        const config = await deps.storage.updateRunnerConfig(
          {
            ...("maxInstances" in args
              ? { maxInstances: args.maxInstances as number | null }
              : {}),
            ...(typeof args.defaultShards === "number"
              ? { defaultShards: args.defaultShards }
              : {}),
            ...(typeof args.defaultInstanceType === "string"
              ? { defaultInstanceType: args.defaultInstanceType }
              : {}),
            ...(typeof args.inactivityTimeoutMs === "number"
              ? { inactivityTimeoutMs: args.inactivityTimeoutMs }
              : {}),
          },
          deps.user,
        );
        return rpcOk(id, toolText({ config }));
      }

      if (toolName === "spock_cloud_jobs") {
        const status = args.status === "running" ? "running" : "all";
        const limit = Math.min(100, Math.max(1, Number(args.limit ?? 25) || 25));
        const jobs =
          status === "running"
            ? await deps.storage.listActiveJobs(limit)
            : await deps.storage.listRecentJobs(limit);
        return rpcOk(id, toolText({ count: jobs.length, jobs }));
      }

      if (toolName === "spock_cloud_snapshots") {
        const wasmHash = typeof args.wasm_hash === "string" ? args.wasm_hash : undefined;
        const kind =
          args.kind === "cwasm" || args.kind === "wasi-state" ? args.kind : undefined;
        const limit = Math.min(100, Math.max(1, Number(args.limit ?? 25) || 25));
        const snapshots = await deps.storage.listSnapshots({ wasmHash, kind, limit });
        return rpcOk(id, toolText({ count: snapshots.length, snapshots }));
      }

      if (toolName === "spock_cloud_job_logs") {
        const jobId = typeof args.job_id === "string" ? args.job_id : "";
        if (!jobId) return rpcOk(id, toolText({ error: "job_id is required" }, true));
        const afterSeq = Math.max(0, Number(args.after_seq ?? 0) || 0);
        const [job, logs] = await Promise.all([
          deps.storage.getJob(jobId),
          deps.storage.getJobLogs(jobId, afterSeq, 500),
        ]);
        if (!job) return rpcOk(id, toolText({ error: `job not found: ${jobId}` }, true));
        return rpcOk(id, toolText({ job, logs }));
      }

      if (toolName === "spock_cloud_check" || toolName === "spock_cloud_prove") {
        const source = typeof args.source === "string" ? args.source : "";
        if (!source) return rpcOk(id, toolText({ error: "source is required" }, true));
        const filename =
          typeof args.filename === "string" && args.filename.trim()
            ? args.filename.trim()
            : "spec/inline.spock";
        const kind = toolName === "spock_cloud_check" ? "check" : "prove";
        const bytes = new TextEncoder().encode(source);
        const hash = await sha256Hex(bytes);
        await deps.storage.putArtifact(hash, "spock", filename, bytes);
        const { jobId, response } = await deps.runInlineCommand(kind, {
          hash,
          filename,
          model: typeof args.model === "string" ? args.model : undefined,
          symbolic: args.symbolic === true,
          solver: typeof args.solver === "string" ? args.solver : undefined,
          timeout: typeof args.timeout === "number" ? args.timeout : undefined,
          json: args.json !== false,
        });
        return rpcOk(id, toolText({ job_id: jobId, ...response }, response.exit_code !== 0));
      }

      return rpcErr(id, -32601, `unknown tool: ${toolName}`);
    } catch (err) {
      return rpcOk(
        id,
        toolText({ error: err instanceof Error ? err.message : String(err) }, true),
      );
    }
  }

  return rpcErr(id, -32601, `method not found: ${method}`);
}
