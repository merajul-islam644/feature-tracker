// Backend-facing methods for the Issue Tracker.
//
// CRUD on per-user data (verification targets, secrets, issues) now
// lives in `src/lib/blocks/hooks.ts` — those hooks own the TanStack
// Query cache and route everything through the Blocks Data SDK. The
// Issue Tracker page consumes them via `useIssueTracker`.
//
// This module keeps only the four pieces that still talk to the live
// backend (or fall back to mocks when the backend isn't wired up):
//
//   * `testConnection` — POSTs to `/api/verify/test` for a per-target
//     reachability + login check. Falls back to a deterministic local
//     heuristic when `VITE_USE_REAL_VERIFY` is off.
//   * `startVerification` — POSTs to `/api/verify/runs` to schedule the
//     run; returns the new run id (real progress arrives over SSE).
//   * `subscribeRun` — opens the SSE stream that the backend emits while
//     the run is in flight; returns a teardown function. No-op when the
//     flag is off — the page's mock-run driver fills the gap.
//
// MCP cutover (step 8 of prompt/Issue-Tracker-MCP-Design.md): the
// production-ready version of this file is the same module with
// `USE_REAL_VERIFY` set to `true`. That change is one line; this comment
// marks where it happens so the diff stays auditable.
//
// IMPORTANT: This file must never log credentials, never write secrets to
// localStorage, and never hardcode real passwords. See spec section 12.3.

import type {
  RunEvent,
  RunSummary,
  VerificationRun,
  VerificationTarget,
} from "@/types/issue-tracker";
import { verificationChecks } from "@/data/issueTrackerConstants";

// MCP feature flag — read once at module load; flipping it requires a
// rebuild. Default off keeps today's behaviour bit-identical for users
// without a backend running.
const USE_REAL_VERIFY = import.meta.env.VITE_USE_REAL_VERIFY === "1";

export const issueTrackerApi = {
  // ────────────────────────────────────────────────────────────────────────
  //  Test connection (section 14)
  //
  //  MCP integration step 1: gated behind `VITE_USE_REAL_VERIFY=1`. When
  //  off (the default), the deterministic mock below runs unchanged —
  //  same behaviour every existing user has today. When on, the client
  //  POSTs to `/api/verify/test`, which the Vite proxy either forwards to
  //  a real backend or responds 503 with `verify_not_configured`. On any
  //  failure (non-2xx, network error, parse error) we fall through to the
  //  mock so the UI never gets stuck — same fallback strategy the chat
  //  uses for an unconfigured AI gateway.
  // ────────────────────────────────────────────────────────────────────────

  // interactRun was removed — the in-app preview overlay is gone and the
  // headed Playwright browser is the only preview surface. Click
  // forwarding through this API no longer makes sense.

  async testConnection(target: VerificationTarget): Promise<{
    urlReachable: boolean;
    loginSuccessful: boolean;
  }> {
    return gateVerify<{ urlReachable: boolean; loginSuccessful: boolean }>(
      () =>
        fetch("/api/verify/test", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            target: {
              id: target.id,
              applicationName: target.applicationName,
              url: target.url,
              credentialId: target.credentialId ?? null,
            },
          }),
        }),
      // Trust the backend's view of the world, but keep the same shape
      // even if a field is missing.
      async (res) => {
        const data = (await res.json()) as {
          urlReachable: boolean;
          loginSuccessful: boolean;
        };
        return {
          urlReachable: !!data.urlReachable,
          loginSuccessful: !!data.loginSuccessful,
        };
      },
      async () => {
        await delay(900);
        // Deterministic mock — reachable if hostname looks valid.
        const reachable = /^https?:\/\//.test(target.url);
        return {
          urlReachable: reachable,
          loginSuccessful: reachable && !!target.credentialId,
        };
      },
    );
  },

  // ────────────────────────────────────────────────────────────────────────
  //  Verification runs (sections 16, 19, 20)
  // ────────────────────────────────────────────────────────────────────────

  async startVerification(
    targets: VerificationTarget[],
    options: {
      scope?: string[];
      userId?: string;
      // Device emulation preset — forwarded to the backend so the run's
      // browser context gets the matching viewport + touch flags.
      device?: "desktop" | "mobile" | "tablet";
    } = {},
  ): Promise<VerificationRun> {
    // Stable run id (32 hex chars) — the MCP server uses it as the
    // idempotency key plus the file-naming prefix for evidence.
    // Spec §6 step 5 / §7: duplicate Start with same enabled targets
    // and same scope returns the existing run.
    const runId = generateRunId();
    const scope = (options.scope ?? verificationChecks.filter((c) => c.recommended).map((c) => c.id)) as string[];

    // MCP step 2: when the flag is on, ask the backend to schedule the run.
    // The backend returns immediately with `{ id, replay, status }`; real
    // progress arrives via the SSE stream returned by `subscribeRun`. On any
    // failure (proxy 503, network error, parse error) we fall back to the
    // local mock so the UI never blocks.
    return gateVerify<VerificationRun>(
      () =>
        fetch("/api/verify/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            runId,
            userId: options.userId ?? "local",
            targets: targets.map((t) => ({
              id: t.id,
              applicationName: t.applicationName,
              url: t.url,
              enabled: t.enabled,
              credentialId: t.credentialId ?? null,
            })),
            scope,
            ...(options.device ? { device: options.device } : {}),
          }),
        }),
      async (res) => {
        const payload = (await res.json()) as { id: string; replay?: boolean; status?: string };
        const now = new Date().toISOString();
        return {
          id: payload.id,
          // The backend answers "queued" but starts the agent immediately
          // and has no run_started event to flip it later — map it to
          // "running" here so run-dependent UI (chat feed spinner, pause
          // controls) is live for the whole run, not just after completion.
          status: (!payload.status || payload.status === "queued"
            ? "running"
            : payload.status) as VerificationRun["status"],
          totalTargets: targets.length,
          completedTargets: 0,
          failedTargets: 0,
          startedAt: now,
          perApp: targets.map((t) => ({
            targetId: t.id,
            applicationName: t.applicationName,
            status: "queued",
          })),
          currentActivity: [],
          scope: scope as VerificationRun["scope"],
        };
      },
      async () => {
        await delay(150);
        const now = new Date().toISOString();
        return {
          id: runId,
          status: "running",
          totalTargets: targets.length,
          completedTargets: 0,
          failedTargets: 0,
          startedAt: now,
          perApp: targets.map((t) => ({
            targetId: t.id,
            applicationName: t.applicationName,
            status: "queued",
          })),
          currentActivity: [
            { step: "Open application",          done: false },
            { step: "Check page load",           done: false },
            { step: "Authenticate",              done: false },
            { step: "Inspect navigation",        done: false },
            { step: "Detect UI issues",          done: false },
            { step: "Generate report",           done: false },
          ],
          scope: scope as VerificationRun["scope"],
        };
      },
    );
  },

  // Run history — the persisted records the backend keeps across restarts
  // (newest first, without their event logs). Used by the history panel to
  // show past runs with status/duration. Empty when the flag is off: there
  // is no local mock history worth fabricating.
  async listRuns(limit = 10): Promise<RunSummary[]> {
    const parse = async (res: Response): Promise<RunSummary[]> => {
      const data = (await res.json()) as { runs?: RunSummary[] };
      return data.runs ?? [];
    };
    return gateVerify(
      () => fetch(`/api/verify/runs?limit=${limit}`),
      parse,
      // Dev fallback: the dev proxy only learned GET /verify/runs recently
      // (vite.config.ts) and needs a dev-server restart to pick it up. The
      // MCP backend itself sends permissive CORS, and http://localhost is a
      // potentially-trustworthy origin, so a direct fetch works from the
      // page without mixed-content blocks — try that before giving up.
      async () => {
        if (!USE_REAL_VERIFY) return [];
        try {
          const res = await fetch(
            `http://localhost:8787/verify/runs?limit=${limit}`,
          );
          if (!res.ok) return [];
          return await parse(res);
        } catch {
          return [];
        }
      },
    );
  },

  // ────────────────────────────────────────────────────────────────────────
  // Playwright script runs (panel/menu feature)
  //
  // Same /api/verify/runs endpoint as `startVerification`, but the body
  // carries a `script` payload instead of `targets`/`scope`. The MCP
  // server's zod `.refine` enforces the XOR; the backend stamps
  // `kind: "playwright"` on the run record and routes through
  // `runScript` in agent.ts. Returns just `{ id, replay }` — the panel
  // drives its own run state from the SSE stream returned by
  // `subscribeRun`, not the VerificationRun shape used by the
  // verification flow.
  // ────────────────────────────────────────────────────────────────────────

  async startScript(
    script: { name: string; code: string; mode?: "direct" | "spec" },
    userId: string,
  ): Promise<{ id: string; replay: boolean; status: string }> {
    const runId = generateRunId();
    return gateVerify<{ id: string; replay: boolean; status: string }>(
      () =>
        fetch("/api/verify/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            runId,
            userId: userId || "local",
            script,
          }),
        }),
      async (res) => {
        const data = (await res.json()) as {
          id: string;
          replay?: boolean;
          status?: string;
        };
        return {
          id: data.id,
          replay: !!data.replay,
          status: data.status ?? "queued",
        };
      },
      // Local fallback when `VITE_USE_REAL_VERIFY` is off — return a
      // synthetic run the same shape so the panel can still mount its
      // SSE-less mock driver. The SSE stream returns no events, so the
      // panel's local "fake streaming" path is responsible for finishing
      // the run; today that means the Run button doesn't actually do
      // anything in mock mode (the panel surfaces a "verification
      // backend off" notice instead).
      async () => ({
        id: runId,
        replay: false,
        status: "queued",
      }),
    );
  },

  // Runs `npm install --no-save <packageName>` on the mcp-server host
  // and surfaces the tail of stdout/stderr. Used by the Configure
  // drawer to let the user install arbitrary helpers (lodash, dayjs,
  // faker, …) that their Playwright scripts can then `require()`.
  //
  // Trust: equivalent to running `npm install <pkg>` in the user's own
  // terminal — the package is added to mcp-server's node_modules
  // without touching the manifest. The endpoint validates the package
  // name against the npm registry's grammar and passes it as a
  // single argv entry, so a malicious name can't shell-inject.
  async installTool(packageName: string): Promise<{
    ok: boolean;
    exitCode: number;
    packageName: string;
    stdout: string;
    stderr: string;
  }> {
    if (!USE_REAL_VERIFY) {
      throw new Error(
        "Tool install requires the real verification backend — set VITE_USE_REAL_VERIFY=1 and ensure the mcp-server is running.",
      );
    }
    const trimmed = packageName.trim();
    if (!trimmed) {
      throw new Error("Package name is required.");
    }
    const res = await fetch("/api/tools/install", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ packageName: trimmed }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      exitCode?: number;
      packageName?: string;
      stdout?: string;
      stderr?: string;
      error?: unknown;
      message?: string;
    };
    if (!res.ok || data.error) {
      throw new Error(
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : `install failed (HTTP ${res.status})`,
      );
    }
    return {
      ok: !!data.ok,
      exitCode: data.exitCode ?? 1,
      packageName: data.packageName ?? trimmed,
      stdout: data.stdout ?? "",
      stderr: data.stderr ?? "",
    };
  },

  // Enumerate every package under mcp-server/node_modules so the
  // Configure drawer's "Installed tools" section can show what's
  // already there (server's own deps + anything the user pulled in
  // via installTool). Returns alphabetically sorted by package name.
  //
  // The panel re-calls this after every successful installTool so the
  // list updates without a manual refresh.
  //
  // Failure mode: when the backend is down or not configured the
  // method throws (same shape as installTool) so the caller's
  // try/catch can render an error banner instead of an empty list —
  // "no tools installed" should never silently mask a misconfigured
  // proxy.
  async listInstalledTools(): Promise<{
    packages: Array<{ name: string; version: string }>;
    count: number;
    directoryError?: string;
  }> {
    if (!USE_REAL_VERIFY) {
      throw new Error(
        "Installed tools listing requires the real verification backend — set VITE_USE_REAL_VERIFY=1 and ensure the mcp-server is running.",
      );
    }
    const res = await fetch("/api/tools/list", {
      method: "GET",
      headers: { accept: "application/json" },
    });
    const data = (await res.json().catch(() => ({}))) as {
      packages?: Array<{ name: string; version: string }>;
      count?: number;
      directoryError?: string;
      error?: unknown;
      message?: string;
    };
    if (!res.ok || data.error) {
      throw new Error(
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "string"
            ? data.error
            : `list failed (HTTP ${res.status})`,
      );
    }
    return {
      packages: Array.isArray(data.packages) ? data.packages : [],
      count: typeof data.count === "number" ? data.count : 0,
      ...(data.directoryError ? { directoryError: data.directoryError } : {}),
    };
  },

  // Subscribes to the SSE stream that the backend emits while a run is in
  // flight. The returned function tears down the underlying EventSource.
  //
  // When the flag is off, returns a no-op unsubscribe and never opens a
  // connection — the hook falls back to the local mock-run driver instead.
  // When the flag is on but the proxy says "not configured" (503), we
  // fire `onError` with a friendly message so the hook can downgrade to
  // the mock and still keep the UI animated.
  subscribeRun(
    runId: string,
    handlers: {
      onEvent: (event: RunEvent) => void;
      onError: (err: Error) => void;
      // Optional — fires the moment the reconnect budget (MAX_FAILURES)
      // is exhausted. Without this, callers who drive their own run
      // state (the Playwright editor panel) would stay in "running"
      // forever after SSE gives up, since `onError` keeps firing per
      // individual reconnect attempt. Idempotent — never fires twice.
      onGiveUp?: (err: Error) => void;
    },
  ): () => void {
    if (!USE_REAL_VERIFY) {
      // Local mode — no stream to subscribe to. Returning a no-op keeps
      // the hook's lifecycle tidy (no special-case branching).
      return () => {};
    }
    // Manual reconnect instead of EventSource's built-in retry. Two
    // reasons: (1) the backend tail supports `?since=<cursor>` resume,
    // so a reconnect asks for ONLY the events missed during the drop —
    // native auto-reconnect re-requests from 0 and replays the whole
    // run (re-firing target_started, re-persisting issues…); (2) a
    // flapping proxy gets exponential backoff instead of a reconnect
    // storm at the browser's default interval.
    let es: EventSource | null = null;
    let reconnectTimer: number | undefined;
    let disposed = false;
    let openedOnce = false;
    let settled = false;
    // The first URL omits `since`, so the stream starts at backend
    // cursor 0 — counting received `event` envelopes therefore tracks
    // the backend cursor exactly.
    let cursor = 0;
    const MAX_FAILURES = 3;
    let consecutiveFailures = 0;
    let backoffMs = 1_000;

    const connect = () => {
      if (disposed || settled) return;
      es = new EventSource(
        cursor > 0
          ? `/api/verify/runs/${runId}/events?since=${cursor}`
          : `/api/verify/runs/${runId}/events`,
      );
      es.onopen = () => {
        openedOnce = true;
        // Contact made — transient drops don't count toward the budget
        // and the next drop starts back at the initial delay.
        consecutiveFailures = 0;
        backoffMs = 1_000;
      };
      es.onmessage = (msg) => {
        try {
          // The MCP server wraps each event as
          //   { type: "event", event: <RunEvent> }
          // (with a separate `{ type: "done" }` sentinel when the run
          // settles). Unwrap before handing the typed payload to the
          // hook — without this the consumer sees `event.kind === "event"`
          // and falls through every switch arm, so the VerificationPanel
          // stays at "Queued" forever.
          const envelope = JSON.parse(msg.data) as
            | { type: "event"; event: RunEvent }
            | { type: "done" }
            | { type?: string };
          if (
            envelope &&
            (envelope as { type?: string }).type === "event" &&
            (envelope as { event?: RunEvent }).event
          ) {
            cursor += 1;
            handlers.onEvent((envelope as { event: RunEvent }).event);
          }
          // `done` = the run settled server-side. Close and never
          // reconnect — an error on a finished run's stream would
          // otherwise look like a live failure.
          if (envelope && (envelope as { type?: string }).type === "done") {
            settled = true;
            es?.close();
          }
        } catch (err) {
          handlers.onError(err instanceof Error ? err : new Error(String(err)));
        }
      };
      es.onerror = () => {
        // Close immediately — WE own the retry decision now, so the
        // browser must not race us with its own auto-reconnect.
        es?.close();
        es = null;
        if (disposed || settled) return;
        // If the proxy returned 503 on the very first request, the
        // connection never opened and no event arrived — that's the
        // signal to downgrade to the local mock-run driver.
        if (!openedOnce && cursor === 0) {
          handlers.onError(new Error("real stream unavailable"));
        } else {
          handlers.onError(new Error("run stream error"));
        }
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_FAILURES) {
          // Budget burnt — stop trying. The caller downgrades on its
          // side (see `useIssueTracker.startVerification`). Also notify
          // any `onGiveUp` listener — without this, callers driving
          // their own run state would stay in "running" forever after
          // SSE gave up (the per-attempt onError fires too often to
          // be the right signal for "we're done trying").
          handlers.onGiveUp?.(new Error("run stream gave up after retries"));
          return;
        }
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = undefined;
          connect();
        }, backoffMs);
        backoffMs = Math.min(backoffMs * 2, 8_000);
      };
    };
    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      es?.close();
    };
  },
};

// ────────────────────────────────────────────────────────────────────────────
//  Helpers
// ────────────────────────────────────────────────────────────────────────────

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Stable run id (32 hex chars). Used as both the request id the MCP
// server expects and the evidence-file prefix.
function generateRunId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
}


// Single seam between the API layer and the live backend. Every method
// that touches `/api/verify/*` calls this; it returns the upstream
// response when the flag is on, or runs the local fallback when the flag
// is off OR the live call fails (503 / network / parse).
//
// MCP cutover: when USE_REAL_VERIFY is true and we're ready to drop the
// in-browser mocks entirely, this helper is the single place to change.
// Replace the body with `return fetch(...)` and remove the fallback
// parameter — the diff stays localised and easy to review.
//
// `parse` may return `undefined` (e.g. for 204 No Content bodies);
// success is determined by `res.ok`, not by what parse returned.
async function gateVerify<T>(
  call: () => Promise<Response>,
  parse: (res: Response) => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  if (!USE_REAL_VERIFY) return fallback();
  try {
    const res = await call();
    if (res.ok) {
      // `parse` is responsible for ignoring bodies it doesn't care
      // about (e.g. 204). We only fall through on upstream failure,
      // never on "successful empty response".
      return await parse(res);
    }
  } catch {
    // Network / parse / upstream failure → fall through.
  }
  return fallback();
}
