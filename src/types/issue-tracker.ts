// Type definitions for the Issue Tracker feature.
// All shapes are intentionally self-contained — see src/types/Shemastructure/
// for the project's canonical data schemas (kept separate, not imported).

// ────────────────────────────────────────────────────────────────────────────
//  Enums
// ────────────────────────────────────────────────────────────────────────────

export type IssueSeverity = "critical" | "high" | "medium" | "low";

export type IssueStatus =
  | "open"
  | "investigating"
  | "confirmed"
  | "fixed"
  | "resolved"
  | "wont_fix"
  | "ignored"
  | "reopened";

export type IssueCategory =
  | "authentication"
  | "authorization"
  | "navigation"
  | "ui"
  | "functional"
  | "forms"
  | "api"
  | "performance"
  | "accessibility"
  | "other";

export type TargetEnvironment = "production" | "staging" | "development" | "preview";

export type TargetStatus =
  | "not_verified"
  | "queued"
  | "verifying"
  | "healthy"
  | "issues_found"
  | "verification_failed"
  | "authentication_failed"
  | "unreachable"
  | "completed";

export type VerificationRunStatus =
  | "idle"
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

// Run discriminator — verification vs user-authored Playwright script.
// Both go through the same /verify/runs endpoint and the same SSE stream;
// the only difference is which agent branch executes (`runAgent` for
// verification, `runScript` for scripts). Stored on every row that
// /verify/runs returns so the History page can mix them with a kind badge.
export type RunKind = "verification" | "playwright";

// ────────────────────────────────────────────────────────────────────────────
//  Verification scope — each item is an opt-in check the AI Agent will run
// ────────────────────────────────────────────────────────────────────────────

export type VerificationCheckId =
  // Original catalog (schema v2.1 seeds — ids MUST stay stable: stored
  // blx_VerificationChecks rows key off these strings).
  | "page_load"
  | "navigation"
  | "buttons"
  | "forms"
  | "broken_links"
  | "console_errors"
  | "network_errors"
  | "authentication"
  | "accessibility"
  | "performance"
  | "all_functionality"
  // Core QA scopes (2026-12 catalog expansion).
  | "test_planning"
  | "boundary_edge"
  | "state_transition"
  | "data_persistence"
  | "api_contract"
  | "authorization_rbac"
  // Advanced QA scopes.
  | "security"
  | "error_recovery"
  | "concurrency"
  | "integration"
  | "session_token"
  | "responsive"
  | "cross_browser"
  // Conditional scopes — only meaningful when the app has the feature;
  // otherwise the run classifies them NOT APPLICABLE instead of inventing
  // tests.
  | "file_upload"
  | "websocket"
  | "background_jobs"
  | "scheduled_tasks"
  | "localization"
  | "browser_storage";

/** UI grouping for the catalog. Existing 11 stay "recommended"; the 2026-12
 *  expansion lands under "advanced"; feature-dependent scopes are
 *  "conditional" (NOT APPLICABLE classification at run time when the app
 *  lacks the feature). */
export type VerificationCheckSection =
  | "recommended"
  | "advanced"
  | "conditional";

export interface VerificationCheck {
  id: VerificationCheckId;
  label: string;
  description: string;
  recommended: boolean; // true = on by default
  /** UI group; defaults to "recommended" for the original catalog. */
  section?: VerificationCheckSection;
  /** One line — what the check verifies, shown in the scope matrix. */
  verifies?: string;
  /** Per-check execution strategy handed to the verification agent when
   *  this scope is selected — what the AI must actually DO, not a label.
   *  Written as agent instructions. */
  strategy?: string;
}

// ────────────────────────────────────────────────────────────────────────────
//  Verification target — one configured application URL
// ────────────────────────────────────────────────────────────────────────────

export interface VerificationTarget {
  id: string;
  // Per-environment scoping: every target now belongs to a specific
  // project env (projectId + envSlug). Set at creation time from the
  // active env context; legacy rows without these fields are
  // dropped from the UI per the scoping policy — see Phase 2 of the
  // Issue Tracker scoping change.
  projectId: string;
  envSlug: string;
  // Owning Environment.ItemId — env identity (envSlug is the display
  // cache). Optional until the active-env context resolves env rows;
  // construction sites pre-resolution simply omit it.
  environmentId?: string;
  applicationName: string;
  url: string;
  environment: TargetEnvironment;
  credentialId?: string | null;
  enabled: boolean;
  lastVerifiedAt?: string | null;
  lastStatus?: TargetStatus | null;
  createdAt: string;
  updatedAt: string;
}

// ────────────────────────────────────────────────────────────────────────────
//  Secret — credential the AI Agent can use to log into a target
//  The UI stores only the masked display value; the real password mirrors
//  into the RLS-locked SecretVault collection (owner-only reads) — never
//  into localStorage or the Secret row itself.
// ────────────────────────────────────────────────────────────────────────────

export interface Secret {
  id: string;
  // Per-environment scoping: every secret now belongs to a specific
  // project env (projectId + envSlug). Set at creation time from the
  // active env context; legacy rows without these fields are
  // dropped from the UI per the scoping policy.
  projectId: string;
  envSlug: string;
  // Owning Environment.ItemId — env identity; optional pre-resolution,
  // same policy as VerificationTarget above.
  environmentId?: string;
  name: string;
  email: string;
  // Masked display string only — what the Secrets list renders. The real
  // value mirrors into the RLS-locked SecretVault collection at creation
  // (owner-only reads); the page itself never receives it.
  passwordMasked: string;
  // Same semantics as VerificationTarget.enabled: a disabled secret stays
  // listed but the walker's scope gate skips it (and any binding it holds).
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  // Derived (never persisted): ids of every verification target whose
  // `credentialId` currently points at this secret. The binding is
  // expressed on the target side as a single scalar; multi-binding
  // emerges from N targets independently pointing at the same secret.
  // Computed once at the panel level so dropdowns and AI snapshots can
  // share the same projection without each consumer re-scanning.
  boundTargetIds?: string[];
}

// ────────────────────────────────────────────────────────────────────────────
//  Evidence — anything gathered during a verification step
// ────────────────────────────────────────────────────────────────────────────

export interface Evidence {
  type: "screenshot" | "video" | "console" | "network" | "url" | "observation";
  label: string;
  value: string; // text content or a data URI / placeholder
  timestamp?: string;
  // MCP step 7: when set, the backend stored the actual artifact under
  // this id; the viewer resolves it via `/api/evidence/:ref`. Used for
  // real MCP runs. Inline (data: URI) content still goes through `value`.
  storageRef?: string;
}

// ────────────────────────────────────────────────────────────────────────────
//  Issue — detected defect, shown in the issues section
// ────────────────────────────────────────────────────────────────────────────

export interface Issue {
  id: string;
  title: string;
  applicationName: string;
  url: string;
  category: IssueCategory;
  severity: IssueSeverity;
  status: IssueStatus;
  /** Deployment environment the issue was detected in (dev/staging/prod/…).
   *  Populated by the issue tracker when synthesizing Issue rows from raw
   *  evidence; older rows created before this field landed won't have it. */
  environment?: string;
  description: string;
  expected?: string;
  actual?: string;
  reproductionSteps?: string[];
  evidence?: Evidence[];
  detectedAt: string;
  verificationRunId?: string;
  // Dedup identity + recurrence stats. Absent on rows created before
  // fingerprinting landed — treat undefined occurrenceCount as "1 seen".
  fingerprint?: string;
  occurrenceCount?: number;
  lastSeenAt?: string;
  seenInRunIds?: string[];
  /** OIDC subs of the developers this issue is assigned to (multi-select dropdown). */
  assignedDeveloperIds?: string[];
  /** OIDC sub of the tester who manually re-tested and approved this
   *  issue. Undefined/empty = unapproved — only approved issues are
   *  assignable to developers. */
  approvedById?: string;
  // Per-environment scoping: every issue now belongs to a specific
  // project env (projectId + envSlug). Set at detection time by the
  // verification agent; legacy rows without these fields are dropped
  // from the UI per the scoping policy.
  projectId: string;
  envSlug: string;
  // Owning Environment.ItemId — env identity (envSlug is the display
  // cache). Stamped by the verification agent from the resolved env row;
  // "" on pre-migration rows.
  environmentId?: string;
  // VerificationTarget.ItemId the defect was found on — a hard link that
  // survives URL edits (the `url` string is display-only). Undefined on
  // legacy rows, which match by url text instead.
  targetId?: string;
  // Future-ready linking into existing Project/Feature/Flow hierarchy.
  // Distinct from `projectId` above: `projectId` is the env-scope key,
  // `featureId` / `flowId` are domain-level drill-downs the user can
  // attach manually once they triage an issue.
  featureId?: string;
  flowId?: string;
}

// ────────────────────────────────────────────────────────────────────────────
//  Verification run — one execution of a verification job
// ────────────────────────────────────────────────────────────────────────────

export interface PerAppStatus {
  targetId: string;
  applicationName: string;
  status: TargetStatus;
  message?: string;
  startedAt?: string;
  completedAt?: string;
  // Transient per-app evidence rows gathered during a verification run.
  // Empty array means "no evidence yet"; missing field means "run hasn't
  // started". Renderer/UI treats both the same. Cleared when a new run
  // starts (the run reducer resets `perApp` in `idleRun`).
  evidence?: Evidence[];
}

export interface VerificationRun {
  id: string;
  status: VerificationRunStatus;
  totalTargets: number;
  completedTargets: number;
  failedTargets: number;
  startedAt?: string;
  completedAt?: string;
  perApp: PerAppStatus[];
  currentActivity: { step: string; done: boolean }[];
  scope: VerificationCheckId[];
  // Filled from the run's `test_plan` event — the concrete checks ×
  // targets matrix the agent announced at start.
  testPlan?: { checks: string[]; targets: Array<{ targetId: string; applicationName: string; url: string }> };
  // Filled from per-target `app_map` events — application name keyed to
  // its page → discovered-pages graph. Rendered as the tree panel.
  appMaps?: Record<string, Record<string, string[]>>;
}

// ────────────────────────────────────────────────────────────────────────────
//  Run activity line — one human-readable line of what the verification
//  agent is doing right now. Rendered as a live feed in the chat panel
//  (the "assistant is working" block) so the user can watch the run
//  progress inside the conversation instead of a single static
//  "Verification started." message. Ephemeral — never persisted.
// ────────────────────────────────────────────────────────────────────────────

export type RunActivityTone = "info" | "success" | "issue" | "error";

export interface RunActivityLine {
  id: number;
  text: string;
  tone: RunActivityTone;
}

// ──────────────────────────────────────────────────────────────────────────
//  RunEvent — wire contract for the SSE stream the verification backend
//  pushes while a run is in flight. See prompt/Issue-Tracker-MCP-Design.md
//  §3.1 for the full design. Only the fields the frontend reads are typed;
//  anything else the backend sends is preserved under `extra` so we don't
//  have to update this union every time the agent gains a tool.
// ──────────────────────────────────────────────────────────────────────────

export type RunEvent =
  | { kind: "target_started"; runId: string; targetId: string; applicationName: string }
  | { kind: "target_progress"; runId: string; targetId: string; step: string; done: boolean }
  | {
      kind: "target_completed";
      runId: string;
      targetId: string;
      status: "passed" | "failed" | "issues_found";
    }
  | { kind: "issue_detected"; runId: string; targetId: string; payload: Issue }
  | {
      kind: "evidence";
      runId: string;
      targetId: string;
      storageRef: string;
      evidenceKind: "screenshot" | "log" | "network";
      // Most evidence is attached to a specific issue. When the backend
      // captures run-level evidence (e.g. the home page screenshot), it
      // omits this field.
      issueId?: string;
    }
  | {
      kind: "run_completed";
      runId: string;
      completedAt: string;
      failedTargets: number;
    }
  | {
      // Once per run, right after start: the concrete checks × targets
      // matrix the agent is about to execute. Rendered as the run's test
      // plan and included in the exported report.
      kind: "test_plan";
      runId: string;
      checks: string[];
      targets: Array<{ targetId: string; applicationName: string; url: string }>;
    }
  | {
      // End of a target's deep walk: every page visited mapped to the
      // same-origin pages discovered from it. Rendered as the application
      // map tree; the chat AI reasons over it for scoped follow-ups.
      kind: "app_map";
      runId: string;
      targetId: string;
      applicationName: string;
      pages: Record<string, string[]>;
    }
  // ──────────────────────────────────────────────────────────────────────────
  // Playwright script runs — emitted by mcp-server's `runScript` (see
  // mcp-server/src/agent.ts). Two new kinds stream the user's
  // `console.log` calls and `screenshot(label)` helper invocations into
  // the same SSE tail the verification run uses, so a single history
  // panel can render both. The two terminal kinds below (run_completed,
  // run_failed) carry the final pass/fail verdict.
  // ──────────────────────────────────────────────────────────────────────────
  | {
      kind: "console_log";
      runId: string;
      level: "log" | "info" | "warn" | "error";
      message: string;
      ts: number;
    }
  | {
      kind: "screenshot_taken";
      runId: string;
      storageRef: string;
      label: string;
      ts: number;
    }
  | { kind: "run_failed"; runId: string; reason: string };

// Run summary — the per-row shape /verify/runs returns for the History
// list. Carries enough metadata to render a row (status dot, duration,
// target names) without replaying the SSE event log. `kind` lets the
// History list mix AI verification + user-authored script runs with a
// kind badge per row. `scriptName` is set only on Playwright rows so
// the panel can show "checkout-flow · 12s" instead of "0 checks · 12s".
// Promoted from an inline alias inside src/services/issueTrackerApi.ts
// when the wildcard landed — both modules now share this single source
// of truth.
export interface RunSummary {
  id: string;
  kind: RunKind;
  status: string;
  scope: string[];
  targetNames: Record<string, string>;
  startedAt: string;
  completedAt?: string;
  eventCount: number;
  scriptName?: string;
}

// ────────────────────────────────────────────────────────────────────────────
//  Filters / search for the issues section
// ────────────────────────────────────────────────────────────────────────────

export type IssueSort = "newest" | "oldest" | "severity" | "application";

export interface IssueFilters {
  search: string;
  severities: IssueSeverity[]; // empty = all
  statuses: IssueStatus[];     // empty = all
  categories: IssueCategory[]; // empty = all
  application: string | null;  // null = all
  sort: IssueSort;
}
