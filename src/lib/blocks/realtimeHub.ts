// Realtime hub client — the platform's NotificationHub over SignalR
// (WebSockets-only, skipNegotiation — the same shape the OS portal uses,
// recovered from its bundle: `{logic-base}/api/NotificationHub`).
//
// Auth: the hub rejects cookie-only connections with 401 + Bearer, so the
// access token comes from the explicit-token login mode (see auth.ts —
// captured from the idp.callback body and refreshed via the refresh-token
// grant). Without a token the start fails and the module retries on a slow
// timer; chat degrades to its polling fallback meanwhile (badge shows it).
//
// Delivery contract, verified live 2026-12-02: a successful
// `notifier.notify({ userIds, configurationName, ... })` reaches every
// connected hub session of the targeted users within milliseconds. The
// invocation NAME the hub uses is not publicly documented; the platform's
// own guidance ("Listen on `<configuration-name>` on the Notifier hub")
// says it matches the configuration name, so we register that plus the
// common conventions. Unknown invocations are silently ignored by
// SignalR, so extra candidates are free.

import { HubConnection, HubConnectionBuilder, HttpTransportType, LogLevel } from "@microsoft/signalr";
import { getValidAccessToken } from "./auth";
import { blocksClient } from "./client";
import { blocksConfig } from "./config";

// The hub lives on the platform's OS origin (the portal's own
// BLOCKS_LOGIC_BASE_URL), not on the tenant's blocksapi CNAME — a
// handshake against blocksapi 404s (verified live).
const HUB_URL = "https://os.seliseblocks.com/api/NotificationHub";

// The chat signal channel's notification configuration (created via the
// notification admin; persistence ON so messages survive for future
// inbox surfaces — the hub push itself is what we consume here).
const CHAT_SIGNAL_CONFIG = "feature-tracker-events-typed";

// Invocation names to listen on. The configuration name is the platform
// guidance; the rest are defensive conventions.
const HUB_METHOD_CANDIDATES = [
  CHAT_SIGNAL_CONFIG,
  "chat-signal",
  "ReceiveNotification",
  "ReceiveMessage",
  "notification",
];

export type RealtimeHubStatus =
  | "connecting" // started, no result yet / reconnecting
  | "connected"
  | "disconnected"; // start failed or closed — fallback mode applies

export interface RealtimeSignal {
  kind: "message" | "typing";
  senderId: string;
  recipientId: string;
  messageId?: string;
}

type SignalSink = (signal: RealtimeSignal) => void;
type StatusSink = (status: RealtimeHubStatus) => void;

// Module-singleton connection — the chat page is its only consumer today,
// but remounts must not tear the socket down. Sinks are swapped per mount.
let connection: HubConnection | null = null;
let starting: Promise<void> | null = null;
let retryTimer: number | null = null;
let status: RealtimeHubStatus = "connecting";
const statusSinks = new Set<StatusSink>();
const signalSinks = new Set<SignalSink>();

function setStatus(next: RealtimeHubStatus): void {
  if (status === next) return;
  status = next;
  for (const sink of statusSinks) sink(next);
}

/** Current hub status without subscribing — for push-side decisions. */
export function getRealtimeStatus(): RealtimeHubStatus {
  return status;
}

// Shape-check one inbound hub argument into a chat signal. The hub's
// exact payload envelope is undocumented; accept the plausible ones —
// a raw payload JSON string, an envelope with a denormalizedPayload
// string (mirrors the REST shape), or the parsed signal directly.
function parseSignal(arg: unknown): RealtimeSignal | null {
  let candidate: unknown = arg;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (candidate && typeof candidate === "object") {
    const envelope = candidate as { denormalizedPayload?: unknown };
    if (typeof envelope.denormalizedPayload === "string") {
      try {
        candidate = JSON.parse(envelope.denormalizedPayload);
      } catch {
        return null;
      }
    }
  }
  if (!candidate || typeof candidate !== "object") return null;
  const s = candidate as {
    v?: unknown;
    kind?: unknown;
    senderId?: unknown;
    recipientId?: unknown;
    messageId?: unknown;
  };
  if (
    s.v !== 1 ||
    (s.kind !== "message" && s.kind !== "typing") ||
    typeof s.senderId !== "string" ||
    typeof s.recipientId !== "string"
  ) {
    return null;
  }
  return {
    kind: s.kind,
    senderId: s.senderId,
    recipientId: s.recipientId,
    ...(typeof s.messageId === "string" && s.messageId ? { messageId: s.messageId } : {}),
  };
}

function dispatchSignal(arg: unknown): void {
  const signal = parseSignal(arg);
  if (!signal) return;
  for (const sink of signalSinks) sink(signal);
}

// Slow self-healing loop: withAutomaticReconnect covers transient drops;
// onclose (retries exhausted, or the initial start failed — e.g. no token
// yet) schedules a fresh attempt so a later login eventually connects.
function scheduleRetry(): void {
  if (retryTimer !== null) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    void startHub();
  }, 30_000);
}

async function startHub(): Promise<void> {
  if (connection) return;
  if (starting) return starting;
  setStatus("connecting");
  starting = (async () => {
    const conn = new HubConnectionBuilder()
      .withUrl(`${HUB_URL}?x-blocks-key=${encodeURIComponent(blocksConfig.xBlocksKey)}`, {
        skipNegotiation: true,
        transport: HttpTransportType.WebSockets,
        accessTokenFactory: async () => (await getValidAccessToken()) ?? "",
      })
      .configureLogging(LogLevel.Warning)
      .withAutomaticReconnect()
      .build();
    for (const name of HUB_METHOD_CANDIDATES) {
      conn.on(name, dispatchSignal);
    }
    conn.onreconnecting(() => setStatus("connecting"));
    conn.onreconnected(() => setStatus("connected"));
    conn.onclose(() => {
      connection = null;
      setStatus("disconnected");
      scheduleRetry();
    });
    try {
      await conn.start();
      connection = conn;
      setStatus("connected");
    } catch {
      for (const name of HUB_METHOD_CANDIDATES) {
        conn.off(name, dispatchSignal);
      }
      setStatus("disconnected");
      scheduleRetry();
    } finally {
      starting = null;
    }
  })();
  return starting;
}

/**
 * Subscribe to realtime chat signals. Returns an unsubscribe that also
 * tears the socket down when the last listener leaves (chat page unmount)
 * — the next mount reconnects through the self-healing loop.
 */
export function subscribeRealtime(
  onSignal: SignalSink,
  onStatus: StatusSink,
): () => void {
  signalSinks.add(onSignal);
  statusSinks.add(onStatus);
  onStatus(status);
  void startHub();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    signalSinks.delete(onSignal);
    statusSinks.delete(onStatus);
    if (signalSinks.size === 0) {
      // Last consumer gone — stop for real; the retry loop would only
      // spin against a dead socket with nobody listening.
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      void connection?.stop().catch(() => {});
      connection = null;
      setStatus("connecting");
    }
  };
}

/** Push one chat signal through the notifier service (the hub's feed). */
export async function pushRealtimeSignal(signal: RealtimeSignal): Promise<void> {
  await blocksClient.notifier.notify({
    userIds: [signal.recipientId],
    configurationName: CHAT_SIGNAL_CONFIG,
    connectionId: "",
    responseKey: "",
    responseValue: "",
    denormalizedPayload: JSON.stringify({
      v: 1,
      kind: signal.kind,
      senderId: signal.senderId,
      recipientId: signal.recipientId,
      ...(signal.messageId ? { messageId: signal.messageId } : {}),
    }),
  });
}
