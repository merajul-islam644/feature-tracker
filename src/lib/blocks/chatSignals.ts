// Chat signal layer — realtime delivery + typing for member chat.
//
// v3: rides the platform's REALTIME NotificationHub (see realtimeHub.ts).
// The history, briefly, since this file has been rewritten twice on live
// evidence:
//   v1 (notifier unread endpoint) — dead: the documented receiver is a GET
//       that requires a request body, which browsers cannot send.
//   v2 (ChatSignal Data rows, ~2s poll) — WORKED (verified end-to-end:
//       typing indicator at +2.06s, expiry at +7.4s) but stayed polling.
//   v3 (this) — the OIDC client was moved to the skill-mandated public
//       PKCE state, idp.callback now returns bearer tokens in its body,
//       and those tokens open the hub. Sender pushes via notifier.notify
//       (live-verified 200 → socket delivery); the receiver subscribes to
//       the hub and invalidates the directMessages query on the spot.
//
// The 5s Data poll in useDirectMessages remains the durability net: with
// no hub connection (no token yet, socket down) messages still arrive via
// that poll, and the chat-page badge surfaces the degraded state instead
// of hiding it.
//
// Consuming UI: ChatPage mounts the reader hook → ChatThread (header
// indicator + composer callback) and ChatMemberList (roster preview).
// Signal payloads carry NO message content — the DirectMessage row is
// the single source of truth; a signal only says "look now".

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
// Safe dependency direction: @/hooks/useAuth backs onto AuthProvider,
// which imports neither hooks.ts nor this module; auth.ts (token store)
// imports neither as well. hooks.ts imports this module — never the
// reverse.
import { useAuth } from "@/hooks/useAuth";
import {
  chatSignalsCollection,
  unwrapPaged,
  type CloudChatSignal,
} from "./data";
import {
  getRealtimeStatus,
  pushRealtimeSignal,
  subscribeRealtime,
  type RealtimeHubStatus,
  type RealtimeSignal,
} from "./realtimeHub";

// Mirror of hooks.ts `queryKeys.directMessages` — the reader
// invalidates that query when message signals arrive. If the literal
// in hooks.ts ever changes, change it here too.
const DIRECT_MESSAGES_KEY = (userId: string) =>
  ["direct-messages", userId] as const;

const CHAT_SIGNAL_ROWS_KEY = (userId: string) =>
  ["chat-signals", userId] as const;

// A typing indicator dies this long after its last signal. Generous vs
// the realtime path (milliseconds), tuned for the degraded polling mode
// where nothing renews it faster than the 2s row poll anyway.
const TYPING_TTL_MS = 4500;

// Minimum gap between outgoing typing signals per recipient. Loose
// enough that a typing spree doesn't hammer the gateway.
const TYPING_SEND_THROTTLE_MS = 2500;

// Degraded-mode row cleanup: signals written to the ChatSignal
// collection (only while the hub is DOWN) are deleted by whichever
// reader sees them after this long, so the table stays tiny.
const SIGNAL_ROW_TTL_MS = 120000;

// Degraded-mode row poll cadence.
const ROW_POLL_INTERVAL_MS = 2000;

export type ChatSignalConnection = "connecting" | "live" | "fallback";

export interface ChatSignalInbox {
  /**
   * Senders currently typing → local receive time (ms). Entries older
   * than the typing TTL are already stripped; the map re-evaluates on a
   * 1s tick while non-empty so indicators expire without any new data.
   */
  typingFrom: ReadonlyMap<string, number>;
  /** Signal-channel health — drives the chat page's status badge. */
  connection: ChatSignalConnection;
  /**
   * Local time (ms) the most recent signal — message OR typing — was
   * consumed from the channel; null while nothing has ever arrived.
   * The badge tooltip surfaces it so "channel up but silent" is
   * distinguishable from "signals actually flowing".
   */
  lastSignalAt: number | null;
}

// One console.warn per browser session for signal-path failures — the
// fallback poll makes repeated warnings noise, not signal.
let warnedPushUnavailable = false;
function warnOnce(where: string, error: unknown): void {
  if (warnedPushUnavailable) return;
  warnedPushUnavailable = true;
  console.warn(
    `[chatSignals] realtime signal path unavailable (${where}); ` +
      "the recipient falls back to the 5s Data poll until it recovers.",
    error,
  );
}

// Write one chat signal — fire-and-forget BY DESIGN. The DirectMessage
// row is already the source of truth; this only shortens the recipient's
// perceived latency. Dual-path, chosen by live hub status:
//   • hub connected → notifier notify() → recipient's socket (ms).
//   • hub down      → ALSO write a ChatSignal Data row so the
//     recipient's degraded-mode 2s poll (below) still delivers. When the
//     hub is up the row would never be read, so it isn't written.
// A failure can never fail a send.
export function pushChatSignal(input: {
  senderId: string;
  recipientId: string;
  kind: "message" | "typing";
  messageId?: string;
}): void {
  if (getRealtimeStatus() !== "connected") {
    chatSignalsCollection
      .create({
        senderId: input.senderId,
        recipientId: input.recipientId,
        kind: input.kind,
        messageId: input.messageId ?? "",
      })
      .catch((error) => warnOnce("row-create", error));
  }
  pushRealtimeSignal(input).catch((error) => warnOnce("notify", error));
}

/**
 * Receiving half — mounts ONCE on the chat page. Subscribes to the
 * realtime hub and reacts:
 *
 *   • "message" signals → invalidate the directMessages query so the
 *     full two-list fetch runs immediately, and drop the sender's typing
 *     entry — someone who just sent a message isn't typing anymore.
 *   • "typing" signals → merge into `typingFrom`, keyed by sender;
 *     entries self-expire after the TTL.
 *
 * The hub connection itself is a module singleton with its own
 * reconnect/backoff loop; this hook only swaps in a dispatch sink while
 * mounted and maps hub status onto the badge contract
 * (connected→live, connecting→connecting, disconnected→fallback).
 */
export function useChatSignalInbox(): ChatSignalInbox {
  const { currentUser } = useAuth();
  const userId = currentUser?.id ?? "";
  const qc = useQueryClient();
  // Raw typing state: senderId → local receive time. Never TTL-filtered
  // here; the render-side `typingFrom` derivation strips stale entries.
  const typingRef = useRef(new Map<string, number>());
  // Tick: forces a re-render every 1s while typing entries exist, so
  // indicators expire on time even when no new signals arrive.
  const [, setTick] = useState(0);
  // Last consumed-signal timestamp for the status badge. State (not a
  // ref) so the tooltip re-renders with it the moment a signal lands.
  const [lastSignalAt, setLastSignalAt] = useState<number | null>(null);
  const [hubStatus, setHubStatus] = useState<RealtimeHubStatus>("connecting");

  // Cursor for the degraded-mode row poll: CreatedDate of the newest row
  // processed. Starts 60s back at mount to absorb clock skew; stale
  // typing rows inside the window are dropped by age anyway.
  const cursorRef = useRef(
    new Date(Date.now() - 60000).toISOString(),
  );

  useEffect(() => {
    if (!userId) return;
    const consume = (signal: RealtimeSignal) => {
      // Own-tab echo guard: a signal addressed to me that I sent is
      // nonsense — the sender never targets self (no self-chat exists).
      if (signal.senderId === userId) return;
      const now = Date.now();
      setLastSignalAt(now);
      if (signal.kind === "message") {
        qc.invalidateQueries({ queryKey: DIRECT_MESSAGES_KEY(userId) });
        typingRef.current.delete(signal.senderId);
      } else {
        typingRef.current.set(signal.senderId, now);
      }
      setTick((t) => t + 1);
    };
    const onStatus = (next: RealtimeHubStatus) => setHubStatus(next);
    return subscribeRealtime(consume, onStatus);
  }, [userId, qc]);

  // Degraded mode: while the hub is NOT connected, poll the ChatSignal
  // rows the fallback senders write. Back to v2's proven behavior — this
  // is what kept typing alive through every outage. When the hub is up
  // the poll pauses entirely (zero extra calls).
  const rowPoll = useQuery({
    queryKey: CHAT_SIGNAL_ROWS_KEY(userId),
    enabled: Boolean(userId) && hubStatus !== "connected",
    refetchInterval: ROW_POLL_INTERVAL_MS,
    retry: false,
    queryFn: async () => {
      const raw = await chatSignalsCollection.list({
        filter: { recipientId: userId },
        pageNo: 1,
        pageSize: 50,
        sort: { CreatedDate: 1 },
      });
      const items = unwrapPaged<CloudChatSignal>(raw).items;
      const now = Date.now();
      let maxCreated = cursorRef.current;
      const newRows: CloudChatSignal[] = [];
      for (const row of items) {
        const created = row.CreatedDate ?? "";
        if (!created || created.localeCompare(cursorRef.current) <= 0) continue;
        if (created.localeCompare(maxCreated) > 0) maxCreated = created;
        newRows.push(row);
        if (now - new Date(created).getTime() > SIGNAL_ROW_TTL_MS) {
          chatSignalsCollection
            .delete(row.ItemId)
            .catch((error) => warnOnce("row-delete", error));
        }
      }
      cursorRef.current = maxCreated;
      return {
        typingSenderIds: newRows
          .filter(
            (r) =>
              r.kind === "typing" &&
              now - new Date(r.CreatedDate ?? "").getTime() < TYPING_TTL_MS,
          )
          .map((r) => r.senderId),
        messageSenderIds: newRows
          .filter((r) => r.kind === "message")
          .map((r) => r.senderId),
      };
    },
  });

  useEffect(() => {
    const data = rowPoll.data;
    if (!data) return;
    const total =
      data.messageSenderIds.length + data.typingSenderIds.length;
    if (total === 0) return;
    const now = Date.now();
    setLastSignalAt(now);
    if (data.messageSenderIds.length > 0) {
      qc.invalidateQueries({ queryKey: DIRECT_MESSAGES_KEY(userId) });
      for (const senderId of data.messageSenderIds) {
        typingRef.current.delete(senderId);
      }
    }
    for (const senderId of data.typingSenderIds) {
      typingRef.current.set(senderId, now);
    }
    setTick((t) => t + 1);
  }, [rowPoll.data, qc, userId]);

  // Keep a 1s heartbeat only while someone is typing — free otherwise.
  useEffect(() => {
    if (typingRef.current.size === 0) return;
    const timer = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(timer);
  });

  // TTL-filtered view, recomputed on every render (the tick guarantees
  // renders happen while entries age out).
  const now = Date.now();
  const typingFrom = new Map<string, number>();
  for (const [senderId, at] of typingRef.current) {
    if (now - at < TYPING_TTL_MS) typingFrom.set(senderId, at);
    else typingRef.current.delete(senderId);
  }
  const connection: ChatSignalConnection =
    hubStatus === "connected"
      ? "live"
      : hubStatus === "connecting"
        ? "connecting"
        : "fallback";
  return { typingFrom, connection, lastSignalAt };
}

/**
 * Sending half of typing indicators — call `notifyTyping(recipientId)`
 * from the composer's change handler. Throttled per recipient so a
 * typing spree sends at most one signal every ~2.5s instead of one per
 * keystroke. Fire-and-forget like every push in this module.
 */
export function useTypingSignal(): {
  notifyTyping: (recipientId: string) => void;
} {
  const { currentUser } = useAuth();
  const lastSentRef = useRef(new Map<string, number>());
  const senderId = currentUser?.id ?? "";
  return {
    notifyTyping: (recipientId: string) => {
      if (!recipientId || !senderId) return;
      const now = Date.now();
      const last = lastSentRef.current.get(recipientId) ?? 0;
      if (now - last < TYPING_SEND_THROTTLE_MS) return;
      lastSentRef.current.set(recipientId, now);
      pushChatSignal({ senderId, recipientId, kind: "typing" });
    },
  };
}
