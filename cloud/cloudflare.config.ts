// Cloudflare CLI (`cf`) typed configuration for spock cloud:
// - Cloudflare Containers (durable-object scheduling policy)
// - KeystoneDB (self-splitting SQLite Durable Object storage)
// - Custom domain via `SPOCK_DOMAIN` env var (workersDev: false, previewUrls: false)
import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

declare const process: { readonly env: Record<string, string | undefined> };

const WORKER_NAME = "spock-cloud";

const spockRunnerContainer = defineContainer({
  name: "spock-runner",
  schedulingPolicy: "durable-object",
  observability: { enabled: true },
  images: {
    runner: {
      dockerfile: "./Dockerfile",
      buildContext: "..",
    },
  },
});

export default defineConfig(({ mode }) => {
  const local = mode === "development";
  const domain = process.env.SPOCK_DOMAIN?.trim();
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  return {
    ...(accountId ? { accountId } : {}),
    worker: {
      name: WORKER_NAME,
      entrypoint,
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      workersDev: false,
      previewUrls: false,
      domains: !local && domain ? [domain] : [],
      access: {
        dev: {
          aud: "spock-cloud-dev",
          identity: { email: "dev@localhost" },
        },
      },
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true, persist: true },
      },
      env: {
        SPOCK_CLOUD_VERSION: bindings.text("0.17.0"),
        MAX_INSTANCES: bindings.text("16"),
        DEFAULT_INSTANCE_TYPE: bindings.text("standard-1"),
        DEFAULT_SHARDS: bindings.text("4"),
        INACTIVITY_TIMEOUT_MS: bindings.text("300000"),
        SNAPSHOTS: bindings.r2({ name: "spock-cloud-snapshots" }),
        SPOCK_RUNNER: bindings.durableObject({
          worker: WORKER_NAME,
          exportName: "SpockRunner",
        }),
        KEYSTONE_SHARD: bindings.durableObject({
          worker: WORKER_NAME,
          exportName: "KeystoneShardDO",
        }),
        KEYSTONE_ROUTER: bindings.durableObject({
          worker: WORKER_NAME,
          exportName: "KeystoneRouterDO",
        }),
        KEYSTONE_OUTBOX_DRAINER: bindings.durableObject({
          worker: WORKER_NAME,
          exportName: "KeystoneOutboxDrainerDO",
        }),
      },
      exports: {
        SpockRunner: exports.durableObject({
          storage: "sqlite",
          container: spockRunnerContainer,
        }),
        KeystoneShardDO: exports.durableObject({ storage: "sqlite" }),
        KeystoneRouterDO: exports.durableObject({ storage: "sqlite" }),
        KeystoneOutboxDrainerDO: exports.durableObject({ storage: "sqlite" }),
        Keystone: exports.worker(),
      },
    },
    containers: [spockRunnerContainer],
  };
});
