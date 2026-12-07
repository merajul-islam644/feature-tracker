// Persistence for the embedded AI panel's chat sessions — localStorage,
// keyed per project. Sessions survive reloads and can be restored,
// switched and deleted from the panel's menu (the way real AI chat
// panels keep a conversation history).

export type ChatEntry =
  | {
      role: "user";
      text: string;
      /** Arrival time (epoch ms) — rendered under the bubble. */
      ts?: number;
    }
  | {
      role: "assistant";
      text: string;
      streaming?: boolean;
      /** Arrival time (epoch ms) — first delta (or finalize) moment. */
      ts?: number;
      /** Whole-turn wall time on the FINAL bubble of a send. */
      durationMs?: number;
    }
  | { role: "activity"; text: string }
  /** Collapsible "Thought" row — the model's interim plan text. */
  | { role: "thought"; text: string; seconds: number }
  /** Collapsible page snapshot — the accessibility tree a browser_snapshot
   *  returned, so the user sees the AI's view of the page the moment it
   *  lands. Text-only (clipped), so persistence stays tiny. */
  | { role: "snapshot"; text: string }
  /** Collapsible console / network evidence — the same live-visibility
   *  contract as snapshots, for the other two browser read-outs. */
  | { role: "console"; text: string }
  | { role: "network"; text: string }
  /** Inline screenshot a browser tool saved. `text` is the
   *  workspace-relative path (qa-evidence/<file>.png) — bytes are
   *  fetched on render, so persistence stays tiny (path strings only,
   *  never base64 into localStorage). `root` is snapshotted per entry:
   *  a session restored after the folder changed still resolves. */
  | { role: "image"; text: string; root?: string; ts?: number };

export type AiHistoryEntry = { role: "user" | "assistant"; content: string };

export type AiSession = {
  id: string;
  /** Auto-titled from the first user prompt. */
  title: string;
  createdAt: number;
  updatedAt: number;
  entries: ChatEntry[];
  history: AiHistoryEntry[];
};

const KEY_PREFIX = "wb-ai-sessions.v1:";
const MAX_SESSIONS = 20;
const MAX_ENTRIES = 200;

/** Every valid ChatEntry is an object with a known role and a string
 *  text. This guard exists because corrupt entries BRICK the panel:
 *  renderRich splits entry.text, so one text-less / non-object entry
 *  (from any historical producer bug) crashes the whole interface on
 *  EVERY reload — the session store keeps serving the poison forever.
 *  Live-observed: a bug pushed raw strings into entries, they persisted,
 *  and the panel then crashed before rendering a single message. */
const CHAT_ENTRY_ROLES: readonly string[] = [
  "user",
  "assistant",
  "activity",
  "thought",
  "snapshot",
  "console",
  "network",
  "image",
];
function isValidEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const candidate = entry as { role?: unknown; text?: unknown };
  return (
    CHAT_ENTRY_ROLES.includes(candidate.role as string) &&
    typeof candidate.text === "string"
  );
}

function storageKey(projectId: string): string {
  return `${KEY_PREFIX}${projectId}`;
}

export function loadSessions(projectId: string): AiSession[] {
  try {
    const raw = localStorage.getItem(storageKey(projectId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (session): session is AiSession =>
          typeof session?.id === "string" &&
          typeof session?.title === "string" &&
          Array.isArray(session?.entries),
      )
      .slice(0, MAX_SESSIONS)
      // Heal persisted corruption at the door: drop invalid entries, keep
      // the rest of the conversation; a session whose entries all rot is
      // a husk and goes entirely.
      .map((session) => ({
        ...session,
        entries: session.entries.filter(isValidEntry),
      }))
      .filter((session) => session.entries.length > 0);
  } catch {
    return [];
  }
}

export function saveSessions(projectId: string, sessions: AiSession[]): void {
  try {
    localStorage.setItem(
      storageKey(projectId),
      JSON.stringify(sessions.slice(0, MAX_SESSIONS)),
    );
  } catch {
    // quota / private mode — in-memory only for this session
  }
}

export function newSessionId(): string {
  return `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ── Open-tab strip state ─────────────────────────────────────────────
// WHICH sessions the user keeps open as tabs (and which is active) is
// panel UI state — persisted per project so a refresh no longer
// collapses the strip to a single tab (live-observed: several open
// tabs, one refresh, only the newest survived). Session records
// themselves live in the main store above; ids that no longer resolve
// are dropped at restore time.

export type OpenTabsState = { ids: string[]; activeId: string | null };

const TABS_KEY_PREFIX = "wb-ai-open-tabs.v1:";

export function loadOpenTabs(projectId: string): OpenTabsState {
  try {
    const raw = localStorage.getItem(TABS_KEY_PREFIX + projectId);
    if (!raw) return { ids: [], activeId: null };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return { ids: [], activeId: null };
    const ids = Array.isArray((parsed as OpenTabsState).ids)
      ? (parsed as OpenTabsState).ids.filter((id) => typeof id === "string").slice(0, 20)
      : [];
    const activeId =
      typeof (parsed as OpenTabsState).activeId === "string" ? (parsed as OpenTabsState).activeId : null;
    return { ids, activeId };
  } catch {
    return { ids: [], activeId: null };
  }
}

export function saveOpenTabs(projectId: string, state: OpenTabsState): void {
  try {
    localStorage.setItem(TABS_KEY_PREFIX + projectId, JSON.stringify({ ids: state.ids.slice(0, 20), activeId: state.activeId }));
  } catch {
    // quota / private mode — tab strip stays in-memory for this session
  }
}

export function titleFromPrompt(prompt: string): string {
  const trimmed = prompt.trim().replace(/\s+/g, " ");
  return trimmed.length > 42 ? `${trimmed.slice(0, 42)}…` : trimmed || "New chat";
}

/** Trim a session's entry list so ancient chats can't blow the quota. */
function clampEntries(session: AiSession): AiSession {
  return session.entries.length > MAX_ENTRIES
    ? { ...session, entries: session.entries.slice(session.entries.length - MAX_ENTRIES) }
    : session;
}

export function upsertSession(projectId: string, session: AiSession): AiSession[] {
  const sessions = loadSessions(projectId).filter((entry) => entry.id !== session.id);
  const next = [{ ...clampEntries(session), updatedAt: Date.now() }, ...sessions];
  // Drop welcome-only husks: panel mounts create a 1-entry session that
  // would otherwise become the "newest" and hijack every restore.
  const cleaned = next.filter((entry) => entry.entries.some((e) => e.role === "user"));
  saveSessions(projectId, cleaned);
  return cleaned;
}

export function deleteSession(projectId: string, sessionId: string): AiSession[] {
  const sessions = loadSessions(projectId).filter((entry) => entry.id !== sessionId);
  saveSessions(projectId, sessions);
  return sessions;
}
