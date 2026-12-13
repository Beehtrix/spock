import { useEffect, useRef, useState } from "react";
import type { CloudEvent } from "./types.ts";

export type SocketStatus = "connecting" | "connected" | "reconnecting";

export function useCloudSocket(onEvent: (event: CloudEvent) => void): SocketStatus {
  const [status, setStatus] = useState<SocketStatus>("connecting");
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;

  useEffect(() => {
    let ws: WebSocket | null = null;
    let closed = false;
    let attempt = 0;
    let reconnectTimer: number | undefined;
    let pingTimer: number | undefined;

    function connect() {
      if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${proto}//${window.location.host}/ws`;
      setStatus(attempt === 0 ? "connecting" : "reconnecting");

      ws = new WebSocket(url);

      ws.onopen = () => {
        attempt = 0;
        setStatus("connected");
        pingTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send("ping");
          }
        }, 25_000);
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as CloudEvent;
          handlerRef.current(parsed);
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (pingTimer !== undefined) {
          window.clearInterval(pingTimer);
          pingTimer = undefined;
        }
        if (closed) return;
        attempt += 1;
        setStatus("reconnecting");
        const delayMs = Math.min(10_000, 500 * Math.pow(1.6, attempt));
        reconnectTimer = window.setTimeout(connect, delayMs);
      };

      ws.onerror = () => {
        ws?.close();
      };
    }

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      if (pingTimer !== undefined) window.clearInterval(pingTimer);
      ws?.close();
    };
  }, []);

  return status;
}
