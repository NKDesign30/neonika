// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Slack Socket Mode client.
//
// Socket Mode delivers Events API payloads over a WebSocket the app opens
// itself, so the tap needs no public URL. The protocol is small: fetch a
// single-use URL, read JSON envelopes, acknowledge each one by echoing its
// `envelope_id`, and reconnect when Slack says `disconnect` or the socket
// closes. Slack redelivers an unacknowledged envelope, so the ack goes out
// before the handler runs; the replay guard and run store dedupe whatever
// arrives twice.

import WebSocket, { type RawData } from "ws";

/** The slice of a WebSocket the client uses; `ws` in production, a fake in tests. */
export interface INeonSlackSocket {
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
  send(text: string): void;
  close(): void;
}

export type TNeonSlackSocketStatus = "connecting" | "connected" | "disconnected";

export interface INeonSlackSocketModeOptions {
  readonly openUrl: () => Promise<string>;
  readonly createSocket?: (url: string) => INeonSlackSocket;
  /** Receives the `payload` of every `events_api` envelope, after it was acknowledged. */
  readonly onEvent: (payload: unknown) => Promise<void>;
  readonly onStatus?: (status: TNeonSlackSocketStatus, detail?: string) => void;
  readonly signal?: AbortSignal;
  readonly sleep?: (ms: number) => Promise<void>;
}

const reconnectBaseMs = 1_000;
const reconnectMaxMs = 30_000;
const handshakeTimeoutMs = 15_000;
const pingIntervalMs = 30_000;
/** Two missed pongs: a laptop lid or a network change leaves the socket half open. */
const pongTimeoutMs = 2 * pingIntervalMs + 5_000;

/** Stays connected until `signal` aborts, reconnecting with backoff in between. */
export async function runNeonSlackSocketMode(options: INeonSlackSocketModeOptions): Promise<void> {
  const createSocket = options.createSocket ?? createNeonSlackWsSocket;
  const wait = options.sleep ?? sleep;
  // Read through a function: the signal flips while the loop awaits.
  const isAborted = (): boolean => options.signal?.aborted === true;
  let failedAttempts = 0;

  while (!isAborted()) {
    options.onStatus?.("connecting");
    let greeted = false;
    try {
      const url = await options.openUrl();
      if (isAborted()) {
        return;
      }
      const socket = createSocket(url);
      await new Promise<void>((resolve) => {
        const abort = (): void => socket.close();
        options.signal?.addEventListener("abort", abort, { once: true });
        if (isAborted()) {
          abort();
        }
        socket.onClose(() => {
          options.signal?.removeEventListener("abort", abort);
          resolve();
        });
        socket.onMessage((text) => {
          const envelope = parseEnvelope(text);
          if (!envelope) {
            return;
          }
          if (envelope.envelopeId) {
            socket.send(JSON.stringify({ envelope_id: envelope.envelopeId }));
          }
          if (envelope.type === "hello") {
            greeted = true;
            options.onStatus?.("connected");
          } else if (envelope.type === "disconnect") {
            socket.close();
          } else if (envelope.type === "events_api") {
            options.onEvent(envelope.payload).catch((error: unknown) => {
              options.onStatus?.("connected", `event handler failed: ${describeError(error)}`);
            });
          }
        });
      });
      options.onStatus?.("disconnected");
    } catch (error) {
      options.onStatus?.("disconnected", describeError(error));
    }

    if (isAborted()) {
      return;
    }
    // A connection that reached `hello` was healthy; only failures back off.
    failedAttempts = greeted ? 0 : failedAttempts + 1;
    await waitUnlessAborted(
      wait,
      Math.min(reconnectBaseMs * 2 ** Math.max(failedAttempts - 1, 0), reconnectMaxMs),
      options.signal
    );
  }
}

async function waitUnlessAborted(
  wait: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (!signal) {
    await wait(ms);
    return;
  }
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
    void wait(ms).then(resolve);
  });
}

export function createNeonSlackWsSocket(url: string): INeonSlackSocket {
  const socket = new WebSocket(url, { handshakeTimeout: handshakeTimeoutMs });
  let closed = false;
  let lastPongAt = Date.now();
  const closeListeners: Array<() => void> = [];
  const heartbeat = setInterval(() => {
    if (Date.now() - lastPongAt > pongTimeoutMs) {
      socket.terminate();
    } else if (socket.readyState === WebSocket.OPEN) {
      socket.ping();
    }
  }, pingIntervalMs);
  heartbeat.unref();
  const notifyClosed = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    clearInterval(heartbeat);
    for (const listener of closeListeners) {
      listener();
    }
  };
  socket.on("pong", () => {
    lastPongAt = Date.now();
  });
  socket.on("close", notifyClosed);
  // `ws` emits `error` without `close` when the handshake fails.
  socket.on("error", () => {
    socket.terminate();
    notifyClosed();
  });

  return {
    onMessage: (listener) => {
      socket.on("message", (data: RawData) => listener(data.toString()));
    },
    onClose: (listener) => {
      // A socket closed before anyone listened must still report it.
      if (closed) {
        listener();
      } else {
        closeListeners.push(listener);
      }
    },
    send: (text) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(text);
      }
    },
    close: () => {
      if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
        notifyClosed();
      } else {
        socket.close();
      }
    }
  };
}

interface ISlackEnvelope {
  readonly type: string;
  readonly envelopeId?: string;
  readonly payload?: unknown;
}

function parseEnvelope(text: string): ISlackEnvelope | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const record = parsed as Readonly<Record<string, unknown>>;
  const type = record["type"];
  if (typeof type !== "string") {
    return undefined;
  }
  const envelopeId = record["envelope_id"];
  return {
    type,
    payload: record["payload"],
    ...(typeof envelopeId === "string" ? { envelopeId } : {})
  };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}
