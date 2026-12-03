// Single state hook that owns the Issue Tracker UI state. Components consume
// narrow selectors from here so we don't re-render the whole page when one
// slice changes (spec section 39).
//
// Storage strategy:
//
//   * Per-user data (targets, secrets, issues) now lives in Blocks Data
//     collections — see `src/lib/blocks/hooks.ts` for the read/mutation
//     hooks (`useIssueTrackerTargets` / `-Secrets` / `-Issues`, plus their
//     `useCreate*` / `useUpdate*` / `useDelete*` siblings). This hook is a
//     thin façade over those hooks, swapping in TanStack Query
//     invalidations for the old manual `setX` reducer plumbing.
//
//   * Runtime state that still lives in component state: current run
//     object (verification progress is ephemeral so we don't round-trip
//     it through the cloud), filter chip selections, selected-issue
//     drawer, and the various loading flags. None of that survives a
//     refresh today.
//
//   * One thing stays inside `src/services/issueTrackerApi.ts`: the
//     backend-coupled methods (`testConnection`, `startVerification`,
//     `subscribeRun`). CRUD doesn't go through the mock seam any more —
//     only the live-verify seam does.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { matchPath, useLocation } from "react-router-dom";
import { issueTrackerApi } from "@/services/issueTrackerApi";
import {
  useDeleteSecretVault,
  useSaveSecretVault,
} from "@/lib/blocks/hooks";
import {
  idleRun,
  verificationChecks,
} from "@/data/issueTrackerConstants";
import { useToast } from "@/hooks/useToast";
import { useAuth } from "@/hooks/useAuth";
import { useActiveEnv } from "@/contexts/ActiveEnvContext";
import {
  useCreateIssue,
  useCreateSecret,
  useCreateVerificationTarget,
  useDeleteSecret,
  useDeleteVerificationTarget,
  useIssueTrackerIssues,
  useIssueTrackerSecrets,
  useIssueTrackerTargets,
  useUpdateIssue,
  useUpdateIssueStatus,
  useUpdateSecret,
  useUpdateVerificationTarget,
  useSecretBindings,
  useSaveSecretBindings,
  useUserPreference,
  useSaveUserPreference,
  useEnvironments,
  useVerificationChecks,
  useSetVerificationCheckEnabled,
  useAddCustomVerificationCheck,
  useUpdateCustomVerificationCheck,
  useRemoveCustomVerificationCheck,
  useBackfillCatalogChecks,
  canEditVerificationChecks,
} from "@/lib/blocks/hooks";
import type { EnvVerificationCheck } from "@/lib/blocks/data";
import {
  readBindings,
  setBinding,
  writeMirrorBindings,
  removeBinding,
  bindingsEqual,
} from "@/lib/issueTrackerBindings";
import { localFolder, type FolderNode } from "@/lib/workspace/localFolder";

import type {
  Evidence,
  Issue,
  IssueFilters,
  IssueSeverity,
  IssueStatus,
  RunActivityLine,
  RunActivityTone,
  RunEvent,
  Secret,
  TargetEnvironment,
  TargetStatus,
  VerificationCheckId,
  VerificationRun,
  VerificationTarget,
} from "@/types/issue-tracker";

// Default filter: nothing selected = show everything.
const defaultFilters: IssueFilters = {
  search: "",
  severities: [],
  statuses: [],
  categories: [],
  application: null,
  sort: "newest",
};


// ──────────────────────────────────────────────────────────────────────────
// Issue fingerprinting (cross-run dedup)
//
// Every run re-detects the same defects, and agent-generated titles embed
// volatile numbers ("Slow page load: 6234ms", "3 console error(s)
// detected", "Button 5 triggered console error"). A fingerprint normalizes
// that noise away so a re-detected defect merges into its existing row
// instead of filing a duplicate:
//     origin + pathname | category | lowercased title, digit runs → "#"
// Severity is deliberately excluded — escalation is a merge feature, not
// part of identity. Query strings and hashes are dropped too (session
// params / animator noise shouldn't split one page into many).
function normalizeIssueUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    // Not a parseable absolute URL — keep the raw string so identical
    // malformed inputs still match each other.
    return url.trim();
  }
}

function normalizeIssueTitle(title: string): string {
  return title.toLowerCase().replace(/\d+/g, "#").trim();
}

function computeIssueFingerprint(
  issue: Pick<Issue, "url" | "category" | "title">,
): string {
  const composite = `${normalizeIssueUrl(issue.url)}|${issue.category}|${normalizeIssueTitle(issue.title)}`;
  // FNV-1a 32-bit — short, sync, and collision risk is irrelevant at
  // issue-list scale. Hex so the Blocks String field stays clean.
  let hash = 0x811c9dc5;
  for (let i = 0; i < composite.length; i++) {
    hash ^= composite.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

// Escalation order + terminal statuses for the merge path. A merged
// occurrence escalates severity upward but never downward (a later, calmer
// run shouldn't bury an earlier critical reading), and a defect that
// re-appears after being closed is a regression → "reopened".
const SEVERITY_RANK: readonly IssueSeverity[] = [
  "low",
  "medium",
  "high",
  "critical",
];
const CLOSED_ISSUE_STATUSES: readonly IssueStatus[] = [
  "resolved",
  "fixed",
  "wont_fix",
  "ignored",
];
// Cap the persisted run-id history so a long-lived recurring issue row
// can't grow unbounded in the primitive-only Blocks schema.
const MAX_TRACKED_RUN_IDS = 20;

// Device preference survives reloads via the cloud's
// `UserPreference` row (one per user). localStorage under
// `lattice.mirror.userPreference.v1` is the synchronous read fallback so
// the page boots before the cloud query resolves.
//
// The verification SCOPE no longer rides here: under schema v2.1 the
// per-env selection lives in `blx_VerificationChecks` rows (enabled
// flags), read through `useVerificationChecks`. The legacy
// `UserPreference.customChecks` scope list is retired.
const USER_PREFERENCE_MIRROR_KEY = "lattice.mirror.userPreference.v1";
const DEVICE_VALUES: ReadonlySet<string> = new Set([
  "desktop",
  "mobile",
  "tablet",
]);

interface MirroredUserPreference {
  device?: string;
}

function readPrefMirror(userId: string): MirroredUserPreference {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(USER_PREFERENCE_MIRROR_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    // The mirror stores one entry per user (`{ <userId>: pref }` — see
    // writePrefMirror below, which does `all[userId] = value`). Returning
    // the whole map made every reader index `.activeSession` / `.device`
    // on the MAP itself, get undefined, and silently fall back — the
    // active-session restore never fired, so every reload dropped the
    // user into a fresh conversation (the deepest layer of the F3 bug).
    const perUser = (parsed as Record<string, MirroredUserPreference>)[userId];
    if (!perUser || typeof perUser !== "object") return {};
    return perUser;
  } catch {
    return {};
  }
}

function writePrefMirror(userId: string, value: MirroredUserPreference): void {
  if (typeof window === "undefined") return;
  try {
    const all: Record<string, MirroredUserPreference> = {};
    const raw = window.localStorage.getItem(USER_PREFERENCE_MIRROR_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object") {
        Object.assign(all, parsed as Record<string, MirroredUserPreference>);
      }
    }
    all[userId] = value;
    window.localStorage.setItem(
      USER_PREFERENCE_MIRROR_KEY,
      JSON.stringify(all),
    );
  } catch {
    // best-effort
  }
}

function readStoredDevice(userId: string): "desktop" | "mobile" | "tablet" {
  if (!userId) return "desktop";
  const mirror = readPrefMirror(userId).device;
  if (mirror && DEVICE_VALUES.has(mirror)) {
    return mirror as "desktop" | "mobile" | "tablet";
  }
  return "desktop";
}


// check id → display label, derived from the verificationChecks catalog so
// the activity feed and the scope card can never drift apart. Keyed as
// plain string — steps arrive over the wire and aren't narrowed to the
// check-id union until a lookup succeeds.
const checkLabelById = new Map<string, string>(
  verificationChecks.map((c) => [c.id, c.label]),
);

// Human-readable label for a `target_progress` step id. Check steps
// resolve their label from the `verificationChecks` catalog (the single
// source of truth — a new check id needs no change here). The remaining
// step shapes are the backend's wire protocol and are parsed dynamically:
//   deep_walk:<path> / deep_walk_page_failed:<path> / deep_walk_done:<n>
//   watch-<n>
function describeStep(step: string): string {
  if (/^watch-(\d+)$/.test(step)) return `Watch pass ${step.slice(6)}`;
  if (step.startsWith("deep_walk_page_failed:"))
    return `Deep walk couldn't load ${step.slice("deep_walk_page_failed:".length) || "a page"}`;
  if (step.startsWith("deep_walk_done:"))
    return `Deep walk complete — ${step.slice("deep_walk_done:".length)} visited`;
  if (step.startsWith("deep_walk:"))
    return `Deep walk: ${step.slice("deep_walk:".length) || "walking pages…"}`;
  const check = checkLabelById.get(step);
  return check ?? step;
}

export function useIssueTracker() {
  const toast = useToast();
  const { currentUser } = useAuth();
  // Active env from the URL — only set when the user is on
  // `/projects/:projectId/:envSlug`. Issue Tracker hooks read their data
  // through this. When null (e.g. user is on
  // `/projects/:id/:envSlug/<key>` but hasn't visited a project env
  // yet — should not happen since the sidebar gate enforces the
  // ordering, but defended against anyway) the mutations below refuse
  // to act rather than stamp an empty envSlug and silently mis-file the
  // row.
  const activeEnv = useActiveEnv();

  // Page-scoped fetching (user directive 2026-10-01: a page should only
  // issue the data calls its own content needs). The store is mounted
  // once at AppLayout root, so without this gate every page would pay
  // for the tracker's reads. The gate unlocks when the URL is one of the
  // Issue Tracker's own sub-routes (`targets|secrets|scope|panel|history|
  // issues` under a project env), which render this data directly.
  // Outside it, the env-scoped queries park disabled (env is null off
  // project-env routes anyway — see ActiveEnvContext).
  const location = useLocation();
  const onTrackerPage = useMemo(() => {
    const match = matchPath(
      {
        path: "/projects/:projectId/:envSlug/:trackerKey",
        caseSensitive: false,
        end: false,
      },
      location.pathname,
    );
    const trackerKey = (match?.params as { trackerKey?: string } | null)
      ?.trackerKey;
    return (
      trackerKey === "targets" ||
      trackerKey === "secrets" ||
      trackerKey === "scope" ||
      trackerKey === "panel" ||
      trackerKey === "history" ||
      trackerKey === "issues"
    );
  }, [location.pathname]);
  const trackerDataGate = onTrackerPage;

  // Schema v2.1 env resolution: the slug in the URL maps to a
  // `blx_Environments` row, and the row's ItemId scopes the
  // verification-check selection (`blx_VerificationChecks.environmentId`).
  // While the env list is loading (or in the deployment gap) the id stays
  // empty and the checks query parks disabled. Both reads follow the same
  // page-scoped gate — the Scope page and the assistant are the only
  // consumers of the check rows.
  const envRowsQuery = useEnvironments(activeEnv?.projectId ?? null);
  const activeEnvironmentId =
    envRowsQuery.data?.find((e) => e.slug === activeEnv?.envSlug)?.id ?? "";
  const checksQuery = useVerificationChecks(
    activeEnv?.projectId ?? null,
    activeEnvironmentId || null,
    { enabled: trackerDataGate },
  );
  const checkRows = checksQuery.data ?? [];

  // Catalog backfill (2026-12 expansion): envs seeded before a catalog
  // expansion carry only the check rows that existed at seed time. Once
  // this env's rows are loaded and non-empty (schema deployed + env
  // seeded at least once), create rows for any catalog check missing
  // here — enabled "false", nothing pre-selected. Once per env per
  // session: the mutation invalidates the query and the guard keeps a
  // role-gated or failed create from looping. Viewers/developers see the
  // rows a writer's visit backfilled; until then the matrix shows what
  // exists, and unknown ids still render via the catalog merge.
  const backfillChecks = useBackfillCatalogChecks();
  const backfillAttemptedFor = useRef<Set<string>>(new Set());
  const activeEnvForBackfill = activeEnv;
  useEffect(() => {
    if (!activeEnvForBackfill || !activeEnvironmentId) return;
    // Same readiness the store exposes as `checksReady` — computed here
    // because the effect needs the raw loading flag (the exposed field
    // only exists on the hook's return object).
    if (checksQuery.isLoading || checkRows.length === 0) return;
    const envKey = `${activeEnvForBackfill.projectId}::${activeEnvironmentId}`;
    if (backfillAttemptedFor.current.has(envKey)) return;
    const known = new Set(checkRows.map((r) => r.checkId));
    const missing = verificationChecks.filter((c) => !known.has(c.id));
    if (missing.length === 0) return;
    backfillAttemptedFor.current.add(envKey);
    backfillChecks
      .mutateAsync({
        projectId: activeEnvForBackfill.projectId,
        environmentId: activeEnvironmentId,
        missing,
      })
      .catch(() => {
        // Role gate (viewer/developer) or gateway failure — the env keeps
        // its current catalog; reload retries. The matrix still renders
        // the rows that exist, so nothing breaks visually.
      });
  }, [
    activeEnvForBackfill,
    activeEnvironmentId,
    checksQuery.isLoading,
    checkRows,
    backfillChecks,
  ]);

  // User preference row — the canonical store for device + activeSession.
  // Read+write through `useUserPreference` / `useSaveUserPreference`. The
  // localStorage mirror under `lattice.mirror.userPreference.v1` is the
  // synchronous first-paint fallback. We populate the mirror from the
  // cloud value once it resolves so cold-boot reads from a synced state.
  // Gated by the same tracker gate: the device picker (Scope page) and
  // the session id (assistant) are the only readers.
  const prefQuery = useUserPreference({ enabled: trackerDataGate });
  const savePref = useSaveUserPreference();
  const userId = currentUser?.id ?? "";
  useEffect(() => {
    if (prefQuery.data && userId) {
      writePrefMirror(userId, {
        device: prefQuery.data.device,
      });
    }
  }, [prefQuery.data, userId]);

  // ──────────────────────────────────────────────────────────────────────────
  //  Core data — sourced from TanStack Query so refreshes pull fresh rows,
  //  cross-device sessions stay in sync, and the page header pill /
  //  filter counts automatically reflect new findings.
  // ──────────────────────────────────────────────────────────────────────────
  const targetsQuery = useIssueTrackerTargets({ enabled: trackerDataGate });
  const secretsQuery = useIssueTrackerSecrets({ enabled: trackerDataGate });
  const issuesQuery = useIssueTrackerIssues({ enabled: trackerDataGate });

  const targets = targetsQuery.data ?? [];
  const secrets = secretsQuery.data ?? [];
  const issues = issuesQuery.data ?? [];

  // Per-secret binding lookup (secretId → targetId[]). The cloud's
  // VerificationTarget ruleGroup strips `credentialId` on env-scoped
  // rows, so the canonical `target.credentialId` scan returns the wrong
  // answer for our env-scoped secrets. Derive from the localStorage
  // mirror instead — see `lib/issueTrackerBindings.ts`.
  //
  // `bindingVersion` bumps whenever a mutation writes to localStorage,
  // forcing the memo below to re-read storage. Without the version the
  // memo would hold a stale snapshot (useMemo only recomputes on dep
  // change — and `targets` / `activeEnv` don't change on write).
  const [bindingVersion, setBindingVersion] = useState(0);
  const bumpBindingVersion = useCallback(() => {
    setBindingVersion((v) => v + 1);
  }, []);

  // Cloud-side binding row — `SecretBinding` collection, env-scoped. The
  // hook is the canonical store; the localStorage mirror above is the
  // synchronous read fallback. When the cloud row loads we replace the
  // mirror so cold-boot state syncs from another device.
  const cloudBindings = useSecretBindings(activeEnv, {
    enabled: trackerDataGate,
  });
  const saveCloudBindings = useSaveSecretBindings();
  useEffect(() => {
    if (cloudBindings.data && activeEnv) {
      const cloudValue = cloudBindings.data.bindings;
      // Only sync when the cloud row actually disagrees with the local
      // mirror. A round-trip (cloud -> mirror -> cloud write via the
      // effect below) advances `LastUpdatedDate`, so `useSecretBindings`
      // resolves with NEW data even when the bindings themselves are
      // identical — bumping `bindingVersion` on every resolve fires the
      // cloud-write effect at :490, which calls `saveCloudBindings`,
      // which invalidates `useSecretBindings`, which refetches with
      // another fresh `LastUpdatedDate`, which fires this effect again.
      // That's the binding feedback loop (~36 wasted gateway calls on
      // first mount). `bindingsEqual` ignores target-id ordering so the
      // write-back effect doesn't trip on a benign reorder either.
      const mirrorValue = readBindings(activeEnv);
      if (!bindingsEqual(mirrorValue, cloudValue)) {
        writeMirrorBindings(activeEnv, cloudValue);
        setBindingVersion((v) => v + 1);
      }
    }
    // We deliberately ignore bindingVersion in the deps — only the
    // cloud value should trigger the sync, not the local writes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cloudBindings.data, activeEnv?.projectId, activeEnv?.envSlug]);

  const boundTargetsBySecretId = useMemo(() => {
    const mirror = readBindings(activeEnv);
    // Cross-reference with the live targets list so a stale localStorage
    // entry pointing at a deleted target doesn't leak through.
    const targetIds = new Set(targets.map((t) => t.id));
    const result: Record<string, string[]> = {};
    for (const [secretId, ids] of Object.entries(mirror)) {
      const live = ids.filter((id) => targetIds.has(id));
      if (live.length > 0) result[secretId] = live;
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- readBindings
    // is a fresh read on each invocation; `bindingVersion` is the
    // explicit signal that storage changed.
  }, [activeEnv, targets, bindingVersion]);

  // Push the mirror to the cloud whenever a local write happens (so other
  // devices pick up the binding). Fire-and-forget; failures don't block
  // the local mirror from being the source of truth.
  useEffect(() => {
    if (!activeEnv || !currentUser) return;
    if (bindingVersion === 0) return;
    const snapshot = readBindings(activeEnv);
    void saveCloudBindings.mutateAsync({
      scope: activeEnv,
      bindings: snapshot,
    });
    // We deliberately only re-run when bindingVersion or the scope
    // changes — not on every cloud mutation reference update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    bindingVersion,
    activeEnv?.projectId,
    activeEnv?.envSlug,
    currentUser?.id,
  ]);

  // Mutations — wrapped in stable callbacks further down. Holding them as
  // refs at the top avoids re-creating the `addTarget` etc. closures on
  // every render (each closure otherwise depends on the fresh mutation
  // object). The `useMutation().mutateAsync` reference is stable enough
  // for our purposes, but binding through `useCallback` keeps the public
  // surface bit-identical to the previous file.
  const createTarget = useCreateVerificationTarget();
  const deleteTarget = useDeleteVerificationTarget();
  const updateTarget = useUpdateVerificationTarget();
  const createSecret = useCreateSecret();
  const removeSecret = useDeleteSecret();
  const updateSecret = useUpdateSecret();
  const saveSecretVault = useSaveSecretVault();
  const deleteSecretVault = useDeleteSecretVault();
  const createIssue = useCreateIssue();
  const changeIssueStatus = useUpdateIssueStatus();
  // Per-env verification-check row mutation (schema v2.1) — drives the
  // Scope page toggles AND the chat's `toggle_verification_check` tool.
  const setCheckEnabled = useSetVerificationCheckEnabled();
  // Partial-update mutation for the dedup/merge path (occurrence bumps,
  // severity escalation, reopen-on-regression).
  const updateIssue = useUpdateIssue();

  // Runtime verification-run state. Lives outside TanStack Query because
  // each run is a single transient process — we don't need persistence, we
  // need the SSE-or-mock reducer to drive per-app progress, pause/stop,
  // and the "5m ago" header pill.
  const [run, setRun] = useState<VerificationRun>(idleRun);

  // Live activity feed for the chat panel — one line per meaningful run
  // event (target started, check finished, issue found, run done). Same
  // spirit as an assistant's streaming tool-use rows: the user sees the
  // agent working instead of one static "Verification started." message.
  // Capped so a long watch loop can't grow it unbounded; cleared at the
  // start of each run.
  const [runActivityLog, setRunActivityLog] = useState<RunActivityLine[]>([]);
  const activityIdRef = useRef(0);
  const pushActivity = useCallback(
    (text: string, tone: RunActivityTone = "info") => {
      setRunActivityLog((log) => {
        const next = [...log, { id: ++activityIdRef.current, text, tone }];
        return next.length > 60 ? next.slice(next.length - 60) : next;
      });
    },
    [],
  );
  // Render-synced mirror of `run` so event handlers can read per-app names
  // without becoming setRun-updater side effects.
  const runRef = useRef(run);
  runRef.current = run;
  // Live mirror of `issues` for the same reason: the SSE subscription
  // captures `persistDetectedIssue` once at run start, and that closure
  // used to hold the rows snapshot from subscribe time. A run started
  // soon after page load (Blocks query still in flight) captured an
  // EMPTY list, so every re-detected defect filed a duplicate row even
  // though its fingerprint already existed. Reading through this ref
  // means the dedup match always sees the rows loaded so far.
  const issuesRef = useRef(issues);
  issuesRef.current = issues;
  // Completed-target count kept in a ref (not state) because target_completed
  // and run_completed SSE events can arrive in the same tick — reading
  // runRef.current.completedTargets in run_completed would see the
  // pre-increment value and report "0/N targets done". This ref increments
  // synchronously, so the summary line always counts every finished target.
  const completedTargetsRef = useRef(0);
  // Fingerprints already persisted (or matched) during the CURRENT run.
  // The verification agent can hit the same defect repeatedly inside one
  // run (deep-walk visits a page, then a later check revisits it) — those
  // repeats count once, here, without a round-trip. Reset alongside
  // completedTargetsRef at the start of every run.
  const seenFingerprintsRef = useRef<Set<string>>(new Set());
  // The verification scope is DERIVED from the env's check rows — the
  // enabled flags in `blx_VerificationChecks` are the source of truth
  // (schema v2.1; per-env, per-row). Toggling goes through
  // `useSetVerificationCheckEnabled`; the optimistic onMutate in that
  // hook keeps the checkboxes instant.
  //
  // Fallback: while the rows haven't loaded (or the schema is in the
  // deployment gap and the query returned empty) the recommended catalog
  // ids stand in — the same defaults the v2.1 seeds wrote as
  // `enabled = recommended`, so runs never silently start with zero
  // checks.
  const scope = useMemo(() => {
    if (checkRows.length === 0) {
      return verificationChecks
        .filter((c) => c.recommended)
        .map((c) => c.id);
    }
    return checkRows.filter((r) => r.enabled).map((r) => r.checkId);
  }, [checkRows]);
  // Device emulation for the next run — forwarded through the api layer so
  // the backend sizes the browser context (viewport + touch).
  const [device, setDevice] = useState<"desktop" | "mobile" | "tablet">(() =>
    readStoredDevice(userId),
  );

  // Device survives page reloads (cloud's `UserPreference` row +
  // localStorage mirror under `lattice.mirror.userPreference.v1`). The
  // cloud write is fire-and-forget — failure doesn't block the local
  // mirror from being the source of truth. (Scope no longer persists
  // here: it lives in the env's check rows, see above.)
  useEffect(() => {
    if (!userId) return;
    writePrefMirror(userId, {
      ...readPrefMirror(userId),
      device,
    });
    if (prefQuery.data) {
      void savePref.mutateAsync({ device });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device, userId]);
  // Live-preview overlay removed: the Playwright agent runs in headed
  // mode, so the actual browser window is the preview. No in-app state
  // mirror needed — the MCP server still emits `live_preview` / `target_
  // started` SSE events but we ignore them on the client.

  // UI state
  const [filters, setFilters] = useState<IssueFilters>(defaultFilters);
  const [selectedIssueId, setSelectedIssueId] = useState<string | null>(null);
  const [testingTargetId, setTestingTargetId] = useState<string | null>(null);

  // Loading flags (section 41). The data-loading flags are now derived
  // from TanStack Query — `targetsQuery.isLoading` etc. — and surfaced as
  // a unified object so callers don't have to learn the new API. The `run`
  // flag is local because run progress is the one stream that still lives
  // outside the cache.
  const loading = useMemo(
    () => ({
      targets: targetsQuery.isLoading,
      secrets: secretsQuery.isLoading,
      issues: issuesQuery.isLoading,
      run: false,
    }),
    [targetsQuery.isLoading, secretsQuery.isLoading, issuesQuery.isLoading],
  );

  // ──────────────────────────────────────────────────────────────────────────
  //  Targets
  //
  //  Each mutating action routes through a TanStack Query mutation. The
  //  optimistic-update bookkeeping that used to live here is now in the
  //  hooks themselves — `useCreateVerificationTarget` etc. each invalidate
  //  the right keys on success and surface errors through their `.error`
  //  state. From the consumer's perspective, success: toast + refresh;
  //  failure: toast + leave list untouched.
  // ──────────────────────────────────────────────────────────────────────────
  const addTarget = useCallback(
    async (payload: {
      url: string;
      applicationName?: string;
      credentialId?: string | null;
    }) => {
      // Issue Tracker is env-scoped — refuse to act outside an active
      // project env. Stamping an empty envSlug would silently mis-file
      // the row (the schema sets both fields to requiredOn: "Both"), and
      // the user's URL would be invisible the next time they visited
      // this project.
      if (!activeEnv) {
        toast.error(
          "Open a project's environment before adding URLs to the Issue Tracker.",
        );
        throw new Error("add_failed_no_env");
      }
      try {
        const created = await createTarget.mutateAsync({
          projectId: activeEnv.projectId,
          envSlug: activeEnv.envSlug,
          url: payload.url,
          applicationName:
            payload.applicationName ?? deriveNameFromUrl(payload.url),
          environment: "production",
          credentialId: payload.credentialId ?? null,
          enabled: true,
          lastVerifiedAt: null,
          lastStatus: null,
        });
        toast.success("URL added successfully.");
        return created;
      } catch (err) {
        // Surface the real failure (validation error, missing collection,
        // permission denial) so the user can self-diagnose.
        const message = err instanceof Error ? err.message : String(err);
        console.error("useIssueTracker.addTarget failed:", err);
        toast.error(`Unable to add URL: ${message}`);
        throw new Error("add_failed");
      }
    },
    [createTarget, toast, activeEnv],
  );

  const removeTarget = useCallback(
    async (id: string) => {
      try {
        await deleteTarget.mutateAsync(id);
        toast.success("URL removed.");
      } catch {
        toast.error("Unable to remove URL.");
      }
    },
    [deleteTarget, toast],
  );

  // Flip the per-target `enabled` flag. Round-trips through the Blocks
  // collection — TanStack Query invalidates the list on success, so the
  // other panels (verification summary etc.) pick up the new state in
  // place. The optimistic shape that used to live in `setTargets` isn't
  // needed because the per-target row is small enough that one cache
  // invalidation round-trip is imperceptible.
  const setTargetEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      const previous = targets.find((t) => t.id === id);
      if (!previous) return;
      try {
        await updateTarget.mutateAsync({
          id,
          patch: { enabled },
        });
      } catch {
        toast.error(`Unable to update ${previous.applicationName}.`);
      }
    },
    [targets, updateTarget, toast],
  );

  // Rename / re-URL a target. Routed through the same `useUpdateVerificationTarget`
  // hook as the enable toggle — that hook already echoes the row's existing
  // required fields back to the gateway, so a rename ships as one PATCH
  // carrying only the two fields the user changed. Network round-trip is
  // imperceptible for a single row.
  const editTarget = useCallback(
    async (id: string, patch: { applicationName: string; url: string }) => {
      const previous = targets.find((t) => t.id === id);
      if (!previous) return;
      try {
        await updateTarget.mutateAsync({ id, patch });
        toast.success(`${patch.applicationName} updated.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("useIssueTracker.editTarget failed:", err);
        toast.error(`Unable to update ${previous.applicationName}: ${message}`);
      }
    },
    [targets, updateTarget, toast],
  );

  // ──────────────────────────────────────────────────────────────────────────
  //  Secrets — the *real* password never reaches the form state's parent
  //  or the Secret row itself. `useCreateSecret` stores only the masked
  //  display value; addSecret mirrors the plaintext into the RLS-locked
  //  SecretVault collection below, so the Workbench AI can resolve it
  //  just-in-time for verification logins (lattice_use_secret).
  // ──────────────────────────────────────────────────────────────────────────

  const addSecret = useCallback(
    async (payload: {
      name: string;
      email: string;
      password: string;
      // Multi-binding: the user may pick one or more targets at
      // creation time. Empty array / undefined = "no binding at
      // creation". The credential is created first, then each
      // requested target is PATCHed independently.
      targetIds?: string[];
    }) => {
      // Env-scoped: refuse outside an active project env (same reason as
      // `addTarget`).
      if (!activeEnv) {
        toast.error("Open a project's environment before adding credentials.");
        throw new Error("add_failed_no_env");
      }
      try {
        const created = await createSecret.mutateAsync({
          projectId: activeEnv.projectId,
          envSlug: activeEnv.envSlug,
          name: payload.name,
          email: payload.email,
          // Mask before persisting — the Secret row stores only the
          // display string; the plaintext mirrors into the vault below.
          // Keep the masking consistent with `issueTrackerApi`'s original
          // mock so a row created via either path renders identically.
          passwordMasked: "•".repeat(
            Math.min(10, Math.max(6, payload.password.length)),
          ),
        });
        // Mirror the real password into the RLS-locked SecretVault
        // collection — the one place the plaintext lives (the Secret row
        // keeps only the masked display string; the vault row is gated
        // server-side to CreatedBy = the creating user). Best-effort: if
        // the vault write fails (schema undeployed, offline) we keep the
        // Secret row so the UI doesn't break; re-creating the secret
        // later upserts the vault row. Until then lattice_use_secret
        // reports the credential as not stored instead of guessing.
        try {
          await saveSecretVault.mutateAsync({
            secretId: created.id,
            password: payload.password,
            projectId: activeEnv.projectId,
            envSlug: activeEnv.envSlug,
          });
        } catch (err) {
          console.warn(
            "SecretVault write failed; the credential is saved but not AI-usable until the secret is re-created:",
            err,
          );
        }
        // Bind to every requested target. We do this AFTER the
        // credential is created so we have its id. If the binding
        // fails partway we still keep the secret and any successful
        // bindings — the user can rebind the rest from the SecretCard
        // row. Each target's existing credentialId (if any) will be
        // overwritten — that's the documented contract; the form
        // surfaces a warning before submit.
        //
        // We write to TWO stores:
        //   1. The cloud via `updateTarget.credentialId` — kept in the
        //      loop so when the gateway's ruleGroup is relaxed the
        //      canonical store catches up automatically.
        //   2. localStorage via `writeBinding` — currently the source
        //      of truth for the UI because the gateway's ruleGroup on
        //      env-scoped VerificationTarget rows strips `credentialId`
        //      from update mutations (see lib/issueTrackerBindings.ts).
        const requestedIds = payload.targetIds ?? [];

        // Validation: a target can be bound to AT MOST ONE secret.
        // If the user picks a target that's currently bound to another
        // credential, refuse the whole submission — silently stealing
        // someone else's binding would leave a dangling pointer in
        // their localStorage mirror. The form already pre-warns via
        // `displacedSecrets`; this is the hard enforcement.
        const mirror = readBindings(activeEnv);
        const conflicts: string[] = [];
        for (const id of requestedIds) {
          for (const [otherSecretId, otherIds] of Object.entries(mirror)) {
            if (otherSecretId !== created.id && otherIds.includes(id)) {
              conflicts.push(id);
              break;
            }
          }
        }
        if (conflicts.length > 0) {
          const names = conflicts
            .map(
              (id) => targets.find((t) => t.id === id)?.applicationName ?? id,
            )
            .join(", ");
          toast.error(
            `Cannot bind — ${names} ${conflicts.length === 1 ? "is" : "are"} already bound to another credential. Unbind it first.`,
          );
          throw new Error("add_failed_binding_conflict");
        }

        let boundCount = 0;
        for (const id of requestedIds) {
          const target = targets.find((t) => t.id === id);
          if (!target) continue;
          try {
            await updateTarget.mutateAsync({
              id: target.id,
              patch: { credentialId: created.id },
            });
            boundCount += 1;
          } catch {
            // Cloud write failed — the localStorage mirror below still
            // records the binding so the UI stays consistent.
          }
        }
        // Mirror the binding in localStorage so the UI reflects the
        // user's intent even when the cloud write was silently dropped
        // by the gateway's ruleGroup.
        setBinding(activeEnv, created.id, requestedIds);
        bumpBindingVersion();
        toast.success(
          boundCount > 0
            ? `Credential added successfully and bound to ${boundCount} target${boundCount > 1 ? "s" : ""}.`
            : `Credential added successfully${requestedIds.length > 0 ? ` and bound to ${requestedIds.length} target${requestedIds.length > 1 ? "s" : ""}.` : "."}`,
        );
        return created;
      } catch (err) {
        // Surface the real failure so the user can self-diagnose — the
        // generic "Unable to add credential" was hiding schema- or
        // permission-related errors that show up at the cloud boundary.
        const message = err instanceof Error ? err.message : String(err);
        console.error("useIssueTracker.addSecret failed:", err);
        toast.error(`Unable to add credential: ${message}`);
        throw new Error("add_failed");
      }
    },
    [createSecret, toast, targets, updateTarget, activeEnv, bumpBindingVersion],
  );

  const deleteSecretFn = useCallback(
    async (id: string) => {
      try {
        await removeSecret.mutateAsync(id);
        // The cloud Secret row is gone — the vault row must not outlive
        // it. Best-effort: a missed delete only leaves an orphan no
        // consumer can reach (lattice_use_secret resolves against the
        // LIVE Secret rows first, so an orphan vault row is dead weight,
        // not a leak — RLS still gates it).
        try {
          await deleteSecretVault.mutateAsync(id);
        } catch (err) {
          console.warn("SecretVault cleanup failed; orphan vault row left:", err);
        }
        toast.success("Credential removed.");
      } catch {
        toast.error("Unable to remove credential.");
      }
    },
    [removeSecret, deleteSecretVault, toast],
  );

  // Edit the credential's name + email (password is intentionally not
  // editable here — see `useUpdateSecret`). The form only sends the two
  // fields it allows the user to change.
  const editSecret = useCallback(
    async (id: string, patch: { name: string; email: string }) => {
      // Look the row up so we can surface the right name in the toast /
      // error message even if the cache has already been mutated.
      const previous = secrets.find((s) => s.id === id);
      try {
        await updateSecret.mutateAsync({ id, patch });
        toast.success(`${patch.name} updated.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("useIssueTracker.editSecret failed:", err);
        toast.error(
          `Unable to update ${previous?.name ?? "credential"}: ${message}`,
        );
      }
    },
    [secrets, updateSecret, toast],
  );

  // Flip the per-secret `enabled` flag. Same shape as `setTargetEnabled`:
  // routed through `useUpdateSecret`, which echoes the row's required
  // fields back to the gateway, so the toggle ships as one PATCH carrying
  // only the boolean. A disabled secret stays listed but the walker's
  // scope gate skips it.
  const setSecretEnabled = useCallback(
    async (id: string, enabled: boolean) => {
      const previous = secrets.find((s) => s.id === id);
      if (!previous) return;
      try {
        await updateSecret.mutateAsync({ id, patch: { enabled } });
      } catch {
        toast.error(`Unable to update ${previous.name}.`);
      }
    },
    [secrets, updateSecret, toast],
  );

  // Re-bind a saved secret to a (possibly different) set of targets, or
  // clear all bindings by passing an empty array. The relationship is
  // stored on the target side as a single scalar (target.credentialId);
  // multi-binding emerges from N targets independently pointing at the
  // same secret. To avoid data loss we run a diff: only the targets
  // that joined the set get PATCHed in, and only the targets that left
  // the set get PATCHed back to null.
  //
  // localStorage mirror: same story as `addSecret` — the gateway's
  // ruleGroup strips `credentialId` on env-scoped rows, so the UI
  // derives from the mirror instead of `target.credentialId`.
  //
  // Invariant: a target can be bound to at most one secret at any time.
  // When `newTargetIds` includes a target currently bound to a
  // DIFFERENT secret, refuse the change — the user must unbind the
  // other secret first. This prevents two secrets from sharing a URL,
  // which would leave the AI unsure which credentials to use at
  // verify-time.
  const bindSecret = useCallback(
    async (secretId: string, newTargetIds: string[]) => {
      const secret = secrets.find((s) => s.id === secretId);
      try {
        // Derive the previous set from the localStorage mirror (same
        // reason as `boundTargetsBySecretId` — `target.credentialId`
        // is stripped on env-scoped rows).
        const previousIds = boundTargetsBySecretId[secretId] ?? [];
        const previousSet = new Set(previousIds);
        const nextSet = new Set(newTargetIds);
        const toAdd = newTargetIds.filter((id) => !previousSet.has(id));
        const toRemove = previousIds.filter((id) => !nextSet.has(id));

        // No-op when the set hasn't changed — avoid empty toasts.
        if (toAdd.length === 0 && toRemove.length === 0) return;

        // Conflict check: every `toAdd` id must NOT already be bound to
        // a different secret in the localStorage mirror. Otherwise the
        // re-bind would silently steal another secret's binding.
        const mirror = readBindings(activeEnv);
        const conflicts: string[] = [];
        for (const id of toAdd) {
          for (const [otherSecretId, otherIds] of Object.entries(mirror)) {
            if (otherSecretId !== secretId && otherIds.includes(id)) {
              conflicts.push(id);
              break;
            }
          }
        }
        if (conflicts.length > 0) {
          const names = conflicts
            .map(
              (id) => targets.find((t) => t.id === id)?.applicationName ?? id,
            )
            .join(", ");
          toast.error(
            `Cannot bind — ${names} ${conflicts.length === 1 ? "is" : "are"} already bound to another credential. Unbind it first.`,
          );
          return;
        }

        // Run removals FIRST so we never leave a target pointing at a
        // credential that's been removed. Removing then re-adding is
        // also safe (the writes are independent), but reversing the
        // order would briefly claim a target with two concurrent
        // credentialId values, which can confuse the AI snapshot.
        for (const id of toRemove) {
          try {
            await updateTarget.mutateAsync({
              id,
              patch: { credentialId: null },
            });
          } catch {
            // localStorage mirror below still records the new state.
          }
        }
        for (const id of toAdd) {
          try {
            await updateTarget.mutateAsync({
              id,
              patch: { credentialId: secretId },
            });
          } catch {
            // localStorage mirror below still records the new state.
          }
        }
        // Mirror the binding in localStorage — see comment in addSecret.
        setBinding(activeEnv, secretId, newTargetIds);
        bumpBindingVersion();
        const name = secret?.name ?? "Credential";
        if (nextSet.size === 0) {
          const k = toRemove.length;
          toast.success(
            `${name} un-bound from ${k} target${k > 1 ? "s" : ""}.`,
          );
        } else if (toRemove.length === 0 && toAdd.length > 0) {
          const k = toAdd.length;
          toast.success(`${name} bound to ${k} new target${k > 1 ? "s" : ""}.`);
        } else {
          const k = nextSet.size;
          toast.success(`${name} re-bound to ${k} target${k > 1 ? "s" : ""}.`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        toast.error(`Unable to re-bind credential: ${message}`);
      }
    },
    [
      secrets,
      targets,
      updateTarget,
      toast,
      activeEnv,
      boundTargetsBySecretId,
      bumpBindingVersion,
    ],
  );

  // ──────────────────────────────────────────────────────────────────────────
  //  Issues
  // ──────────────────────────────────────────────────────────────────────────
  const updateIssueStatusFn = useCallback(
    async (id: string, status: Issue["status"]) => {
      try {
        await changeIssueStatus.mutateAsync({ id, status });
        toast.success("Issue updated.");
      } catch {
        toast.error("Unable to update issue.");
      }
    },
    [changeIssueStatus, toast],
  );

  // Developer triage — toggle one developer in/out of the assignee list
  // of a batch of issues (one application group). Each row's patch is the
  // row's own list ± the developer, so concurrent toggles on different
  // developers don't clobber each other. Fires the row updates in
  // parallel and reports a single toast; partial failures don't roll
  // back (each row is an independent PATCH — retrying re-sends the same
  // value).
  const toggleIssuesAssignee = useCallback(
    async (
      issues: Pick<Issue, "id" | "assignedDeveloperIds">[],
      developerId: string,
      assigned: boolean,
    ) => {
      const results = await Promise.allSettled(
        issues.map((i) => {
          const current = i.assignedDeveloperIds ?? [];
          const next = assigned
            ? current.includes(developerId)
              ? current
              : [...current, developerId]
            : current.filter((d) => d !== developerId);
          return updateIssue.mutateAsync({
            id: i.id,
            patch: { assignedDeveloperIds: next },
          });
        }),
      );
      const failed = results.filter((r) => r.status === "rejected").length;
      if (failed > 0) {
        toast.error(
          `Assignment failed on ${failed} of ${issues.length} issues.`,
        );
        return false;
      }
      toast.success(
        assigned
          ? `Assigned ${issues.length} issue${issues.length === 1 ? "" : "s"}.`
          : `Unassigned ${issues.length} issue${issues.length === 1 ? "" : "s"}.`,
      );
      return true;
    },
    [updateIssue, toast],
  );

  // Tester approval (manual re-test after the AI run). Stamps the signed-in
  // tester's sub on the row; the developer-scoped view only surfaces
  // approved rows, so this is what pushes an issue into a developer's queue.
  const approveIssue = useCallback(
    async (id: string) => {
      if (!currentUser?.id) {
        toast.error("Sign in to approve issues.");
        return false;
      }
      try {
        await updateIssue.mutateAsync({
          id,
          patch: { approvedById: currentUser.id },
        });
        toast.success("Issue approved.");
        return true;
      } catch {
        toast.error("Could not approve the issue.");
        return false;
      }
    },
    [updateIssue, toast, currentUser?.id],
  );

  const filteredIssues = useMemo(
    () => applyFilters(issues, filters),
    [issues, filters],
  );
  const groupedIssues = useMemo(
    () => groupByApplication(filteredIssues),
    [filteredIssues],
  );

  const issueCounts = useMemo(
    () => ({
      total: issues.length,
      critical: issues.filter((i) => i.severity === "critical").length,
      high: issues.filter((i) => i.severity === "high").length,
      medium: issues.filter((i) => i.severity === "medium").length,
      low: issues.filter((i) => i.severity === "low").length,
      open: issues.filter(
        (i) =>
          i.status === "open" ||
          i.status === "investigating" ||
          i.status === "reopened",
      ).length,
    }),
    [issues],
  );

  // Compact string the header pill and verification tile both consume.
  // `null` means "no completed run yet" — UI hides the badge in that case.
  //
  // Re-tick every 30s so the label drifts from "1m ago" → "2m ago" without
  // the user having to refresh. The interval is cleaned up on unmount.
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  const lastRunAgo = useMemo(
    () => lastCompletedRun(run, nowTick),
    [run, nowTick],
  );

  // ──────────────────────────────────────────────────────────────────────────
  //  Test connection (section 14)
  //  No mutations touch the cloud; this still round-trips through
  //  `issueTrackerApi` for the SSE-only gateVerify seam.
  // ──────────────────────────────────────────────────────────────────────────
  const testConnection = useCallback(
    async (target: VerificationTarget) => {
      setTestingTargetId(target.id);
      try {
        const result = await issueTrackerApi.testConnection(target);
        if (result.urlReachable && result.loginSuccessful) {
          toast.success(
            `${target.applicationName}: URL reachable, login successful.`,
          );
        } else if (!result.urlReachable) {
          toast.error(`${target.applicationName}: unable to reach URL.`);
        } else {
          toast.error(`${target.applicationName}: authentication failed.`);
        }
      } finally {
        setTestingTargetId(null);
      }
    },
    [toast],
  );

  // ──────────────────────────────────────────────────────────────────────────
  //  Verification runs
  //
  //  MCP step 2: when the flag is on, run progress arrives via SSE
  //  (`issueTrackerApi.subscribeRun`) instead of the local mock driver.
  //  Either way the `setRun` reducer is the single sink — UI consumers
  //  don't care which side drove the transition. We hold the unsubscribe
  //  in a ref so `stopVerification` can tear the stream down cleanly.
  // ──────────────────────────────────────────────────────────────────────────
  const unsubscribeRunRef = useRef<(() => void) | null>(null);
  const mockCancelRef = useRef<(() => void) | null>(null);

  // Persist issue findings to Blocks when they come in, deduplicating by
  // fingerprint (see computeIssueFingerprint above). Each `issue_detected`
  // event stamps `verificationRunId` on the row so the issue list can pivot
  // by run; re-detections of a known defect merge into the existing row
  // instead of filing a duplicate.
  const persistDetectedIssue = useCallback(
    async (payload: Issue, runId: string) => {
      try {
        const fingerprint = computeIssueFingerprint(payload);

        // Same-run repeat — already counted, drop it without a round-trip.
        if (seenFingerprintsRef.current.has(fingerprint)) return;
        seenFingerprintsRef.current.add(fingerprint);

        // Cross-run match. Legacy rows created before fingerprinting carry
        // no fingerprint and never match — the first re-detection of an old
        // defect files a fresh fingerprinted row (one-time cost, self-heals
        // as old rows age out or get resolved). Reads issuesRef (live rows),
        // NOT the `issues` captured when the subscription was made.
        const match = issuesRef.current.find(
          (i) => i.fingerprint === fingerprint,
        );

        if (!match) {
          await createIssue.mutateAsync({
            ...payload,
            verificationRunId: runId,
            fingerprint,
            occurrenceCount: 1,
            lastSeenAt: payload.detectedAt,
            seenInRunIds: [runId],
          });
          return;
        }

        // Guard the race where the same fingerprint somehow slips past the
        // per-run set (e.g. two drivers sharing the hook): a run id already
        // on the row means this occurrence was counted.
        if ((match.seenInRunIds ?? []).includes(runId)) return;

        const patch: Parameters<typeof updateIssue.mutateAsync>[0]["patch"] = {
          occurrenceCount: (match.occurrenceCount ?? 1) + 1,
          lastSeenAt: payload.detectedAt,
          seenInRunIds: [...(match.seenInRunIds ?? []), runId].slice(
            -MAX_TRACKED_RUN_IDS,
          ),
        };
        // Escalate upward only — see SEVERITY_RANK note above.
        if (
          SEVERITY_RANK.indexOf(payload.severity) >
          SEVERITY_RANK.indexOf(match.severity)
        ) {
          patch.severity = payload.severity;
        }
        // Re-detection after the user closed the row is a regression.
        if (CLOSED_ISSUE_STATUSES.includes(match.status)) {
          patch.status = "reopened";
        }

        await updateIssue.mutateAsync({ id: match.id, patch });
      } catch {
        // Don't toast on every finding — the run-level toast on
        // completion already covers user feedback. A single missing
        // finding on a network blip shouldn't flood the inbox.
      }
    },
    [createIssue, updateIssue],
  );

  // Mirror a target's result onto its row so the `VerificationTargets`
  // list reflects the latest run. `useUpdateVerificationTarget` invalidates
  // the list cache on success.
  const persistTargetRunResult = useCallback(
    async (targetId: string, status: TargetStatus, verifiedAt: string) => {
      try {
        await updateTarget.mutateAsync({
          id: targetId,
          patch: { lastStatus: status, lastVerifiedAt: verifiedAt },
        });
      } catch {
        // Same fire-and-forget rationale as persistDetectedIssue.
      }
    },
    [updateTarget],
  );

  const applyRunEvent = useCallback(
    (event: RunEvent) => {
      switch (event.kind) {
        // ── Run-level lifecycle ─────────────────────────────────────────
        case "test_plan":
          // The agent's announced checks × targets matrix. Kept on the run
          // state for the summary panel and the exported report.
          setRun((r) => ({
            ...r,
            testPlan: { checks: event.checks, targets: event.targets },
          }));
          pushActivity(
            `Test plan: ${event.checks.length} checks × ${event.targets.length} target${event.targets.length === 1 ? "" : "s"}.`,
          );
          break;

        case "app_map":
          // Deep-walk result for one target: page → discovered pages. Kept
          // per application name so the tree panel can render each app's
          // crawl graph once the run settles.
          setRun((r) => ({
            ...r,
            appMaps: {
              ...(r.appMaps ?? {}),
              [event.applicationName]: event.pages,
            },
          }));
          break;

        case "run_completed":
          setRun((r) => ({
            ...r,
            status: "completed",
            completedAt: event.completedAt,
            failedTargets: event.failedTargets,
          }));
          pushActivity(
            `Verification complete — ${completedTargetsRef.current}/${runRef.current.totalTargets} targets done.`,
            "success",
          );
          // Keep the final frame visible briefly so the user sees the
          // post-run state; cleared by the overlay's auto-hide timer.
          unsubscribeRunRef.current?.();
          unsubscribeRunRef.current = null;
          mockCancelRef.current?.();
          mockCancelRef.current = null;
          toast.success("Verification complete.");
          break;
        case "run_failed":
          setRun((r) => ({
            ...r,
            status: "cancelled",
            completedAt: new Date().toISOString(),
          }));
          pushActivity(`Verification failed: ${event.reason}`, "error");
          unsubscribeRunRef.current?.();
          unsubscribeRunRef.current = null;
          mockCancelRef.current?.();
          mockCancelRef.current = null;
          toast.error(`Verification failed: ${event.reason}`);
          break;

        // ── Per-target progress (MCP step 5) ─────────────────────────────
        case "target_started":
          pushActivity(`Verifying ${event.applicationName}…`);
          setRun((r) => ({
            ...r,
            // Belt-and-braces: the start response maps "queued" →
            // "running", but a replayed run (fresh mount + SSE replay)
            // can arrive here still idle/queued.
            status: r.status === "running" ? r.status : "running",
            perApp: r.perApp.map((p) =>
              p.targetId === event.targetId
                ? {
                    ...p,
                    status: "verifying",
                    startedAt: new Date().toISOString(),
                  }
                : p,
            ),
          }));
          break;

        case "target_progress":
          // `step` is one of the canonical activity labels from the backend.
          // If it matches an existing entry, flip its `done` flag; otherwise
          // append a new entry. Same shape `driveMockRun` produces, so the
          // existing CurrentActivity UI renders both streams identically.
          //
          // Feed mapping: deep-walk page visits arrive as done:false — log
          // them as info lines so a long walk shows live progress instead
          // of silence; failures get the issue tone; everything else logs
          // on completion.
          if (event.step.startsWith("deep_walk_page_failed:")) {
            pushActivity(describeStep(event.step), "issue");
          } else if (event.step.startsWith("deep_walk:") && !event.done) {
            pushActivity(describeStep(event.step));
          } else if (event.done) {
            pushActivity(`✓ ${describeStep(event.step)}`, "success");
          }
          setRun((r) => {
            const existing = r.currentActivity.find(
              (a) => a.step === event.step,
            );
            if (existing) {
              return {
                ...r,
                currentActivity: r.currentActivity.map((a) =>
                  a.step === event.step ? { ...a, done: event.done } : a,
                ),
              };
            }
            return {
              ...r,
              currentActivity: [
                ...r.currentActivity,
                { step: event.step, done: event.done },
              ],
            };
          });
          break;

        case "target_completed": {
          // Map the backend's passed/failed/issues_found tri-state onto the
          // UI's TargetStatus enum. The component-level StatusPill in
          // VerificationTargets already renders each one with its own tone.
          const status = mapTargetCompletionStatus(event.status);
          const isFailure = status === "verification_failed";
          const appName =
            runRef.current.perApp.find((p) => p.targetId === event.targetId)
              ?.applicationName ?? "target";
          pushActivity(
            `${appName}: ${isFailure ? "verification failed" : event.status.replace("_", " ")}`,
            isFailure ? "error" : "success",
          );
          completedTargetsRef.current += 1;
          setRun((r) => ({
            ...r,
            completedTargets: r.completedTargets + 1,
            failedTargets: r.failedTargets + (isFailure ? 1 : 0),
            perApp: r.perApp.map((p) =>
              p.targetId === event.targetId
                ? { ...p, status, completedAt: new Date().toISOString() }
                : p,
            ),
          }));
          // Mirror the result onto the target row itself so the
          // `VerificationTargets` panel picks it up on next render.
          void persistTargetRunResult(
            event.targetId,
            status,
            new Date().toISOString(),
          );
          break;
        }

        // ── Findings (MCP step 5) ───────────────────────────────────────
        case "issue_detected":
          // Persist through Blocks — the cached query refreshes on its
          // own cadence and the issue list reflects the new finding on
          // next render. The toast still fires for immediate feedback.
          void persistDetectedIssue(event.payload, event.runId);
          pushActivity(`⚠ Issue found: ${event.payload.title}`, "issue");
          toast.info(`Issue detected: ${event.payload.title}`);
          break;

        case "evidence":
          // Attach the evidence to the issue it belongs to. Stored in the
          // shape EvidenceViewer already knows how to render — kept on
          // component state because evidence is high-cadence (one row per
          // step) and we don't want to round-trip every step through the
          // collection. The data is replayed from local state when the
          // drawer reopens.
          //
          // We track evidence rows against the currently selected issue
          // (or run-level fallback) so the EvidenceViewer renders
          // something useful without a manual refresh.
          //
          // Note: when persistence becomes part of the spec, this moves
          // into a `useCreateEvidence` mutation. For now the per-run
          // stream of steps is ephemeral.
          setRun((r) => {
            if (r.status !== "running" && r.status !== "paused") return r;
            const ev: Evidence = {
              // Map the backend's three evidence kinds onto the renderer's
              // viewer types. Anything that isn't a screenshot is a text
              // artefact that the viewer renders in a console pane — the
              // exact viewer for that pane is keyed off `type`, so an
              // unrecognised kind falls back to "console" rather than
              // "url" (which would render the storageRef as a clickable
              // link to /api/evidence/:ref — wrong for log / network data).
              type:
                event.evidenceKind === "screenshot"
                  ? "screenshot"
                  : event.evidenceKind === "network"
                    ? "network"
                    : "console",
              label: event.evidenceKind,
              // MCP step 7: keep the storageRef separate from `value` so
              // the viewer can distinguish "resolve me via /api/evidence"
              // (storageRef set, value empty) from "inline content" (data
              // URI in value). The wire shape is the same.
              value: "",
              storageRef: event.storageRef,
              timestamp: new Date().toISOString(),
            };
            // Stash on the per-app entry as a transient field so future
            // enhancements (e.g. an Evidence tab in the drawer) have raw
            // data to render.
            return {
              ...r,
              perApp: r.perApp.map((p) =>
                p.targetId === event.targetId
                  ? {
                      ...p,
                      evidence: [...(p.evidence ?? []), ev],
                    }
                  : p,
              ),
            };
          });
          break;

        // Playwright-script runs share the verification SSE envelope
        // (`mcp-server/src/agent.ts:runScript`). The verification reducer
        // owns verification-shaped state, so these two event kinds are
        // explicit no-ops here — the new PlaywrightEditorPanel tracks
        // them itself.
        case "console_log":
        case "screenshot_taken":
          break;

        default: {
          // Exhaustiveness check — TS will flag a missing case here.
          const _exhaustive: never = event;
          void _exhaustive;
        }
      }
    },
    [toast, persistDetectedIssue, persistTargetRunResult, pushActivity],
  );

  const startVerification = useCallback(async () => {
    const enabled = targets.filter((t) => t.enabled);
    if (enabled.length === 0) {
      toast.error("Add an enabled target before starting verification.");
      return;
    }
    try {
      // Guarantee the fingerprint-dedup list is loaded BEFORE any
      // issue_detected events can arrive. A run started right after a
      // page load used to race the Blocks query — the dedup match then
      // saw an empty list and filed a duplicate row for every defect
      // that already existed.
      await issuesQuery.refetch().catch(() => undefined);
      // MCP step 5/7: when the real backend is wired up, the api call
      // emits `{ id, replay, status }`. The matched run id (existing
      // or fresh) is what the SSE stream key on. We also pass the full
      // enabled-target list + the user's chosen scope so the agent
      // knows what to visit and which checks to run.
      const fresh = await issueTrackerApi.startVerification(enabled, {
        scope,
        userId: currentUser?.id,
        device,
      });
      setRun(fresh);
      // Reset the chat-panel activity feed for the new run and seed it with
      // a first line so the "assistant is working" block appears instantly.
      setRunActivityLog([
        {
          id: ++activityIdRef.current,
          text: `Verification started — ${enabled.length} target${enabled.length === 1 ? "" : "s"}, ${scope.length} check${scope.length === 1 ? "" : "s"} in scope.`,
          tone: "info",
        },
      ]);
      completedTargetsRef.current = 0;
      // Fresh dedup window for the new run — fingerprints counted in the
      // previous run must count again in this one.
      seenFingerprintsRef.current = new Set();
      toast.success("Verification started.");

      // Always tear down any leftover subscription before opening a new one.
      unsubscribeRunRef.current?.();
      unsubscribeRunRef.current = null;

      // Try the real stream first when the flag is on. The proxy returns
      // 503 (or the EventSource errors immediately) if the backend isn't
      // wired up — in that case we fall through to the local mock so the
      // demo still animates.
      let subscribed = false;
      if (import.meta.env.VITE_USE_REAL_VERIFY === "1") {
        unsubscribeRunRef.current = issueTrackerApi.subscribeRun(fresh.id, {
          onEvent: applyRunEvent,
          onError: () => {
            // Stream went away — leave the run state as-is (the user can
            // still pause/stop locally) and stop trying.
            unsubscribeRunRef.current?.();
            unsubscribeRunRef.current = null;
          },
        });
        subscribed = true;
      }
      if (!subscribed) {
        // Always cancel a previous mock before kicking off a new one so
        // stale timers don't overwrite the fresh run's state.
        mockCancelRef.current?.();
        mockCancelRef.current = driveMockRun(
          fresh,
          setRun,
          persistDetectedIssue,
          {
            projectId: activeEnv?.projectId ?? "",
            envSlug: activeEnv?.envSlug ?? "",
          },
          () => {
            mockCancelRef.current = null;
            toast.success("Verification complete.");
          },
        );
      }
    } catch {
      toast.error("Unable to start verification.");
    }
  }, [
    targets,
    scope,
    device,
    currentUser?.id,
    toast,
    applyRunEvent,
    persistDetectedIssue,
    issuesQuery,
  ]);

  const pauseVerification = useCallback(() => {
    setRun((r) => (r.status === "running" ? { ...r, status: "paused" } : r));
  }, []);

  const resumeVerification = useCallback(() => {
    setRun((r) => (r.status === "paused" ? { ...r, status: "running" } : r));
  }, []);

  const stopVerification = useCallback(() => {
    unsubscribeRunRef.current?.();
    unsubscribeRunRef.current = null;
    // Cancel any pending mock-driver ticks so their deferred setRun calls
    // don't fire after we've already moved to "cancelled".
    mockCancelRef.current?.();
    mockCancelRef.current = null;
    setRun((r) => ({
      ...r,
      status: "cancelled",
      completedAt: new Date().toISOString(),
    }));
    toast.info("Verification cancelled.");
  }, [toast]);

  // Export the current run as a Markdown report — the "artifact" side of a
  // QA cycle: what was tested (test plan), what happened (per-target
  // results), what was found (issues with recurrence counts), and what the
  // app actually looks like (application map). Downloads via a Blob URL so
  // nothing round-trips through a server that would need the run's data.
  const exportRunReport = useCallback(() => {
    const r = runRef.current;
    const runIssues = issuesRef.current.filter(
      (i) =>
        (i.seenInRunIds ?? []).includes(r.id) || i.verificationRunId === r.id,
    );
    const fmt = (iso?: string) => (iso ? new Date(iso).toLocaleString() : "—");
    const lines: string[] = [
      `# Verification Report`,
      "",
      `- **Run:** \`${r.id}\``,
      `- **Status:** ${r.status}`,
      `- **Started:** ${fmt(r.startedAt)}`,
      `- **Completed:** ${fmt(r.completedAt)}`,
      `- **Targets:** ${r.completedTargets}/${r.totalTargets} completed` +
        (r.failedTargets > 0 ? `, ${r.failedTargets} failed` : ""),
      "",
    ];

    if (r.testPlan) {
      lines.push("## Test plan", "");
      lines.push(
        `**Checks (${r.testPlan.checks.length}):** ${r.testPlan.checks.join(", ")}`,
        "",
        "| Target | URL |",
        "| --- | --- |",
      );
      for (const t of r.testPlan.targets) {
        lines.push(`| ${t.applicationName} | ${t.url} |`);
      }
      lines.push("");
    }

    lines.push("## Results", "", "| Target | Status |", "| --- | --- |");
    for (const p of r.perApp) {
      lines.push(`| ${p.applicationName} | ${p.status} |`);
    }
    lines.push("");

    lines.push("## Issues", "");
    if (runIssues.length === 0) {
      lines.push("_No issues recorded for this run._", "");
    } else {
      for (const i of runIssues) {
        lines.push(
          `### [${i.severity.toUpperCase()}] ${i.title}`,
          "",
          `- **Application:** ${i.applicationName}`,
          `- **URL:** ${i.url}`,
          `- **Category:** ${i.category} · **Status:** ${i.status}`,
          `- **Detected:** ${fmt(i.detectedAt)}` +
            (i.occurrenceCount && i.occurrenceCount > 1
              ? ` · **Seen in ${i.occurrenceCount} runs**`
              : ""),
          "",
          i.description || "_no description_",
          "",
        );
      }
    }

    if (r.appMaps && Object.keys(r.appMaps).length > 0) {
      lines.push("## Application map", "");
      for (const [app, pages] of Object.entries(r.appMaps)) {
        lines.push(`**${app}**`, "");
        // Same forest semantics as the UI's ApplicationMap tree: one rendered
        // set shared across ALL roots of the app, so a page already listed
        // under an earlier root never re-renders its whole subtree under a
        // later one (per-root sets duplicated /console's subtree per root).
        // Cycles and cross-root repeats become "_(already listed)_" leaves.
        const rendered = new Set<string>();
        const emit = (url: string, depth: number, ancestors: Set<string>) => {
          rendered.add(url);
          lines.push(
            `${"  ".repeat(depth)}- \`${new URL(url, "https://x").pathname}\``,
          );
          for (const to of pages[url] ?? []) {
            if (ancestors.has(to) || rendered.has(to)) {
              lines.push(
                `${"  ".repeat(depth + 1)}- \`${new URL(to, "https://x").pathname}\` _(already listed)_`,
              );
              continue;
            }
            ancestors.add(to);
            emit(to, depth + 1, ancestors);
            ancestors.delete(to);
          }
        };
        for (const root of Object.keys(pages)) {
          if (rendered.has(root)) continue;
          emit(root, 0, new Set([root]));
        }
        lines.push("");
      }
    }

    const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `verification-report-${r.id}.md`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success("Report downloaded.");
  }, [toast]);

  // Clean up any open SSE subscription on unmount so we don't leak.
  useEffect(() => {
    return () => {
      unsubscribeRunRef.current?.();
      unsubscribeRunRef.current = null;
      mockCancelRef.current?.();
      mockCancelRef.current = null;
    };
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  //  Scope
  // ──────────────────────────────────────────────────────────────────────────
  // Toggling writes the env's check row (enabled flag flip) through
  // `setCheckEnabled` (declared with the other mutations above) —
  // optimistic onMutate keeps the checkbox instant, onSuccess
  // invalidation reconciles with the cloud. Select all / Clear just
  // call this per row (N small PATCHes; fine at the catalog's ~11-20
  // rows per env).
  const toggleScope = useCallback(
    (id: string) => {
      const row = checkRows.find((r) => r.checkId === id);
      if (!row) return;
      void setCheckEnabled
        .mutateAsync({ row, enabled: !row.enabled })
        .catch(() => {
          toast.error("Could not update the verification scope.");
        });
    },
    [checkRows, setCheckEnabled, toast],
  );

  // Custom-check CRUD — per-env rows in `blx_VerificationChecks`
  // (source "custom"). Creation enables the check immediately (the hook
  // writes enabled=true), so the old "create then toggle on" dance is
  // gone. All three throw for non-testers inside the hooks; the Scope
  // page hides the affordances in addition.
  const addCustomCheckRow = useAddCustomVerificationCheck();
  const updateCustomCheckRow = useUpdateCustomVerificationCheck();
  const removeCustomCheckRow = useRemoveCustomVerificationCheck();
  const addCustomCheck = useCallback(
    async (input: { label: string; description: string; recommended: boolean }) => {
      if (!activeEnv?.projectId || !activeEnvironmentId) {
        toast.error("No active environment — cannot add a custom check.");
        return;
      }
      try {
        await addCustomCheckRow.mutateAsync({
          projectId: activeEnv.projectId,
          environmentId: activeEnvironmentId,
          label: input.label,
          description: input.description,
          recommended: input.recommended,
        });
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Could not add the custom check.",
        );
      }
    },
    [activeEnv, activeEnvironmentId, addCustomCheckRow, toast],
  );
  const updateCustomCheck = useCallback(
    (
      row: EnvVerificationCheck,
      patch: { label?: string; description?: string; recommended?: boolean },
    ) => {
      void updateCustomCheckRow
        .mutateAsync({ row, ...patch })
        .catch((err: unknown) => {
          toast.error(
            err instanceof Error
              ? err.message
              : "Could not update the custom check.",
          );
        });
    },
    [updateCustomCheckRow, toast],
  );
  const deleteCustomCheck = useCallback(
    (row: EnvVerificationCheck) => {
      void removeCustomCheckRow.mutateAsync({ row }).catch((err: unknown) => {
        toast.error(
          err instanceof Error
            ? err.message
            : "Could not delete the custom check.",
        );
      });
    },
    [removeCustomCheckRow, toast],
  );

  // Stable clearFilters — without the useCallback wrapper this closure is
  // reallocated on every render, which in turn re-renders `IssueFilters`
  // (it takes `onClear` as a prop and is memoised downstream).
  const clearFilters = useCallback(() => setFilters(defaultFilters), []);

  // ──────────────────────────────────────────────────────────────────────────
  //  Exposed surface
  // ──────────────────────────────────────────────────────────────────────────
  return {
    // data
    targets,
    secrets,
    issues,
    filteredIssues,
    groupedIssues,
    run,
    runActivityLog,
    scope,
    // The env's verification-check rows (schema v2.1) — the Scope page
    // renders from these; `scope` above is just the enabled ids.
    checks: checkRows,
    // True once the active env resolved to a row AND the checks query
    // finished (success or failure). The Scope page parks on a skeleton
    // until then. Empty data after ready = deployment gap — the page
    // falls back to a read-only catalog view.
    checksReady: Boolean(activeEnvironmentId) && !checksQuery.isLoading,
    // Scope toggles are tester/manager QA state — mirrors the mutation
    // hooks' own throws (defense in depth; one source of truth in
    // `canEditVerificationChecks`).
    checksReadOnly: !canEditVerificationChecks(currentUser),
    filters,
    selectedIssueId,
    // Per-secret binding lookup — see `boundTargetsBySecretId` memo above.
    // The cloud's VerificationTarget ruleGroup strips credentialId on
    // env-scoped rows, so consumers must use this map (NOT
    // `target.credentialId`) when projecting which targets a secret binds.
    boundTargetsBySecretId,

    // counts / summaries
    issueCounts,
    applications: Array.from(new Set(issues.map((i) => i.applicationName))),
    // Compact "5m ago" / "just now" label for the most recently completed
    // run; `null` when there isn't one yet.
    lastRunAgo,

    // flags
    loading,
    testingTargetId,

    // targets
    addTarget,
    removeTarget,
    setTargetEnabled,
    editTarget,

    // secrets
    addSecret,
    editSecret,
    setSecretEnabled,
    deleteSecret: deleteSecretFn,
    bindSecret,

    // issues
    setFilters,
    clearFilters,
    setSelectedIssueId,
    updateIssueStatus: updateIssueStatusFn,
    toggleIssuesAssignee,
    approveIssue,

    // verification
    startVerification,
    pauseVerification,
    resumeVerification,
    stopVerification,
    toggleScope,
    addCustomCheck,
    updateCustomCheck,
    deleteCustomCheck,
    device,
    setDevice,
    exportRunReport,

    // test connection
    testConnection,
  };
}

// ────────────────────────────────────────────────────────────────────────────
//  Helpers (pure functions)
// ────────────────────────────────────────────────────────────────────────────

function applyFilters(issues: Issue[], f: IssueFilters): Issue[] {
  const search = f.search.trim().toLowerCase();
  let out = issues.filter((i) => {
    if (f.severities.length && !f.severities.includes(i.severity)) return false;
    if (f.statuses.length && !f.statuses.includes(i.status)) return false;
    if (f.categories.length && !f.categories.includes(i.category)) return false;
    if (f.application && i.applicationName !== f.application) return false;
    if (
      search &&
      !`${i.title} ${i.description} ${i.applicationName} ${i.id}`
        .toLowerCase()
        .includes(search)
    )
      return false;
    return true;
  });
  switch (f.sort) {
    case "newest":
      out = out.sort(
        (a, b) => +new Date(b.detectedAt) - +new Date(a.detectedAt),
      );
      break;
    case "oldest":
      out = out.sort(
        (a, b) => +new Date(a.detectedAt) - +new Date(b.detectedAt),
      );
      break;
    case "severity":
      out = out.sort(severityRank);
      break;
    case "application":
      out = out.sort((a, b) =>
        a.applicationName.localeCompare(b.applicationName),
      );
      break;
  }
  return out;
}

function severityRank(a: Issue, b: Issue): number {
  const order: Record<Issue["severity"], number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
  };
  return order[a.severity] - order[b.severity];
}

export function groupByApplication(issues: Issue[]): Map<string, Issue[]> {
  const map = new Map<string, Issue[]>();
  for (const i of issues) {
    const arr = map.get(i.applicationName) ?? [];
    arr.push(i);
    map.set(i.applicationName, arr);
  }
  return map;
}

function deriveNameFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "Unnamed application";
  }
}

function lastCompletedRun(
  run: VerificationRun,
  now: number = Date.now(),
): string | null {
  if (!run.completedAt) return null;
  // Clamp at zero — a client clock ahead of `completedAt` would otherwise
  // render "-1m ago" if local time drifted briefly.
  const diffMs = Math.max(0, now - new Date(run.completedAt).getTime());
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

// Map the agent loop's tri-state completion status onto the UI's
// `TargetStatus` enum. The StatusPill in VerificationTargets renders
// each value with its own tone — keep the mapping exhaustive so
// adding a new agent outcome fails the build rather than silently
// rendering as `not_verified`.
function mapTargetCompletionStatus(
  outcome: "passed" | "failed" | "issues_found",
): TargetStatus {
  switch (outcome) {
    case "passed":
      return "healthy";
    case "failed":
      return "verification_failed";
    case "issues_found":
      return "issues_found";
  }
}

// Random suffix for new chat sessions. Prefers the platform UUID API when
// available; falls back to a short hex string derived from Math.random for
// the rare environment that doesn't ship `crypto.randomUUID`.
function cryptoUuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return (
    Math.random().toString(36).slice(2, 10) +
    Math.random().toString(36).slice(2, 10)
  );
}

// Mock progress driver — replaces the AI Agent / MCP for this phase. Now
// persists findings through `useCreateIssue` (the Blocks mutation) so the
// new issue actually lands in the cloud instead of vanishing on a refresh.
// `persistDetectedIssue` is the callback `useIssueTracker` builds with the
// mutation handle and passes back here.
//
// Returns a `cancel` function so the caller can flush pending timeouts when
// the user navigates away mid-run (otherwise setRun fires on an unmounted
// component and React logs a warning).
type PersistDetectedIssue = (payload: Issue, runId: string) => Promise<void>;

// Env scope stamped onto the synthetic issue `driveMockRun` discovers
// late in the run. Empty strings when the mock fires outside a project
// env (defensive — the chat-path refuses to start a verification
// without an active env, but the mock path is reachable for tests).
interface DriveMockScope {
  projectId: string;
  envSlug: string;
}

function driveMockRun(
  initial: VerificationRun,
  setRun: React.Dispatch<React.SetStateAction<VerificationRun>>,
  persistDetectedIssue: PersistDetectedIssue,
  scope: DriveMockScope,
  onDone: () => void,
): () => void {
  let snapshot = initial;
  // Collect every timeout handle so we can flush them on cancel. Using a
  // single Set keeps cleanup O(n) regardless of how many ticks were
  // scheduled, and the Set#size doubles as a useful indicator when
  // debugging.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let cancelled = false;

  const tick = (delay: number, mutate: () => void) => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (cancelled) return;
      mutate();
      setRun({ ...snapshot });
    }, delay);
    timers.add(id);
  };

  // Step through currentActivity over ~6 seconds.
  const activitySteps = snapshot.currentActivity.length || 6;
  const stepMs = 600;
  for (let i = 0; i < activitySteps; i++) {
    tick(stepMs * (i + 1), () => {
      snapshot = {
        ...snapshot,
        currentActivity: snapshot.currentActivity.map((a, idx) =>
          idx <= i ? { ...a, done: true } : a,
        ),
      };
    });
  }

  // Mark per-app statuses progressively.
  const apps = snapshot.perApp;
  apps.forEach((app, idx) => {
    tick(stepMs * (idx + 1), () => {
      const completed = idx + 1;
      const failed = Math.max(0, completed - snapshot.completedTargets - 1);
      snapshot = {
        ...snapshot,
        completedTargets: completed,
        failedTargets: failed,
        perApp: snapshot.perApp.map((a, i) =>
          i === idx
            ? {
                ...a,
                status: idx === apps.length - 1 ? "issues_found" : "healthy",
                completedAt: new Date().toISOString(),
              }
            : a,
        ),
      };
    });
  });

  // Final completion.
  tick(stepMs * (apps.length + 2), () => {
    if (cancelled) return;
    snapshot = {
      ...snapshot,
      status: "completed",
      completedAt: new Date().toISOString(),
      completedTargets: snapshot.totalTargets,
    };
    setRun(snapshot);
    // Synthesize a fresh issue discovered during the run and persist it
    // through Blocks so the panel reflects it on the next render (and on
    // the next refresh / second device). Issue id is derived from the
    // first target's id so consecutive runs on the same target don't
    // collide; falls back to a random id only when no targets are
    // configured.
    const firstApp = apps[0];
    const detected: Issue = {
      id: firstApp
        ? `ISSUE-${firstApp.targetId}-${Date.now().toString(36)}`
        : `ISSUE-${String(Math.floor(Math.random() * 9000) + 1000)}`,
      title: "Newly discovered: console error on initial paint",
      // Per-environment scoping — required fields on the Issue row.
      // Stamped from the active env so the new finding lands in the
      // same scoped view the user is browsing on the Issue Tracker.
      projectId: scope.projectId,
      envSlug: scope.envSlug,
      applicationName: firstApp?.applicationName ?? "Unverified application",
      url: firstApp?.targetId ? "" : "/dashboard",
      category: "ui",
      severity: "medium",
      status: "open",
      description: "Detected during the most recent verification run.",
      detectedAt: new Date().toISOString(),
    };
    void persistDetectedIssue(detected, snapshot.id);
    onDone();
  });

  // Return a cancel function the caller can invoke on unmount / when a
  // real run replaces the mock. Flushed timeouts are no-ops because they
  // check `cancelled` before mutating.
  return () => {
    cancelled = true;
    timers.forEach((id) => clearTimeout(id));
    timers.clear();
  };
}
