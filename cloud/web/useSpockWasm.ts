import { useCallback, useEffect, useRef, useState } from "react";

export interface WasmDiagnostic {
  message: string;
  path: string;
  line: number;
  column: number;
  span: [number, number];
}

export interface WasmValidateReport {
  ok: boolean;
  models: string[];
  model?: string | null;
  diagnostics: WasmDiagnostic[];
  text?: string | null;
}

export interface WasmLintFinding {
  code: string;
  severity: string;
  class: string;
  message: string;
  location?: { file?: string; line?: number; column?: number };
  fix: string;
  verify: string;
  breaks: string[];
  measured?: unknown;
}

export interface WasmLintReport {
  ok: boolean;
  version?: number;
  spec?: string;
  model?: string;
  lints: WasmLintFinding[];
  diagnostics?: WasmDiagnostic[];
  text?: string | null;
}

export interface WasmCheckReport {
  ok?: boolean;
  verdict?: string;
  outcome?: unknown;
  states?: number;
  distinct?: number;
  transitions?: number;
  depth?: number;
  seconds?: number;
  text?: string;
  error?: string;
  [key: string]: unknown;
}

export type WasmStatus = "loading" | "ready" | "error";

interface PendingCall {
  resolve: (value: { result: unknown; ms: number }) => void;
  reject: (err: Error) => void;
}

let cachedModulePromise: Promise<WebAssembly.Module | null> | null = null;

function loadWasmModule(): Promise<WebAssembly.Module | null> {
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      try {
        const res = await fetch("/wasm/spock_wasm_bg.wasm");
        if (!res.ok) return null;
        if (typeof WebAssembly.compileStreaming === "function") {
          try {
            return await WebAssembly.compileStreaming(res.clone());
          } catch {
            // Fall through to arrayBuffer compile if MIME header differs
          }
        }
        return await WebAssembly.compile(await res.arrayBuffer());
      } catch {
        return null;
      }
    })();
  }
  return cachedModulePromise;
}

export function useSpockWasm() {
  const [status, setStatus] = useState<WasmStatus>("loading");
  const [initError, setInitError] = useState<string | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef<Map<number, PendingCall>>(new Map());
  const nextIdRef = useRef(1);
  const readyPromiseRef = useRef<Promise<void> | null>(null);
  const readyResolveRef = useRef<(() => void) | null>(null);
  const readyRejectRef = useRef<((e: Error) => void) | null>(null);

  const spawnWorker = useCallback(() => {
    workerRef.current?.terminate();
    for (const [, p] of pendingRef.current) {
      p.reject(new Error("cancelled"));
    }
    pendingRef.current.clear();

    setStatus("loading");
    setInitError(null);
    readyPromiseRef.current = new Promise<void>((resolve, reject) => {
      readyResolveRef.current = resolve;
      readyRejectRef.current = reject;
    });

    const worker = new Worker("/wasm/worker.js", { type: "module" });
    workerRef.current = worker;

    worker.onmessage = (event) => {
      const msg = event.data as
        | { type: "ready" }
        | { type: "failed"; message: string }
        | { type: "result"; id: number; result: unknown; ms: number }
        | { type: "error"; id: number; name: string; message: string; ms: number };

      if (msg.type === "ready") {
        setStatus("ready");
        setInitError(null);
        readyResolveRef.current?.();
        return;
      }
      if (msg.type === "failed") {
        setStatus("error");
        setInitError(msg.message);
        readyRejectRef.current?.(new Error(msg.message));
        return;
      }
      const pending = pendingRef.current.get(msg.id);
      if (!pending) return;
      pendingRef.current.delete(msg.id);
      if (msg.type === "result") {
        pending.resolve({ result: msg.result, ms: msg.ms });
      } else {
        const err = new Error(msg.message);
        err.name = msg.name || "Error";
        pending.reject(err);
      }
    };

    worker.onerror = (ev) => {
      const msg = ev.message || "spock.wasm worker crashed";
      setStatus("error");
      setInitError(msg);
      readyRejectRef.current?.(new Error(msg));
    };

    void loadWasmModule().then((module) => {
      if (workerRef.current === worker) {
        worker.postMessage({ type: "init", module });
      }
    });
  }, []);

  useEffect(() => {
    spawnWorker();
    return () => {
      workerRef.current?.terminate();
      workerRef.current = null;
    };
  }, [spawnWorker]);

  const call = useCallback(
    async <T,>(
      type: "validate" | "format" | "lint" | "check",
      source: string,
      options?: Record<string, unknown>,
    ): Promise<{ result: T; ms: number }> => {
      if (readyPromiseRef.current) {
        await readyPromiseRef.current;
      }
      const worker = workerRef.current;
      if (!worker) throw new Error("spock.wasm worker is not initialized");
      const id = nextIdRef.current++;
      return new Promise<{ result: T; ms: number }>((resolve, reject) => {
        pendingRef.current.set(id, {
          resolve: resolve as (v: { result: unknown; ms: number }) => void,
          reject,
        });
        worker.postMessage({ type, id, source, options });
      });
    },
    [],
  );

  const validate = useCallback(
    (source: string, options?: { path?: string; model?: string }) =>
      call<WasmValidateReport>("validate", source, options),
    [call],
  );

  const format = useCallback(
    (source: string) => call<string>("format", source),
    [call],
  );

  const lint = useCallback(
    (
      source: string,
      options?: { path?: string; model?: string; noSearch?: boolean; maxDistinct?: number },
    ) => call<WasmLintReport>("lint", source, options),
    [call],
  );

  const check = useCallback(
    (source: string, options?: { path?: string; model?: string; maxDistinct?: number }) =>
      call<WasmCheckReport>("check", source, options),
    [call],
  );

  const cancel = useCallback(() => {
    spawnWorker();
  }, [spawnWorker]);

  return { status, initError, validate, format, lint, check, cancel };
}
