// Static reference data for the Issue Tracker feature — the verification
// check catalog and the initial empty verification-run state.
//
// What lives here is NOT business data: verification checks (the menu of
// scopes the user can opt into) and the idle VerificationRun shape (used
// to seed `useState` before any run starts).
//
// Mutable data lives in the Blocks data collections instead — see
// `blocks/data/schemas/VerificationTarget.json`, `Secret.json`, and
// `Issue.json`. The frontend reads them through the hooks in
// `src/lib/blocks/hooks.ts` (useIssueTrackerTargets / -Secrets / -Issues)
// so a refresh, another device, or a second user never sees stale rows.
//
// 2026-12 COMPREHENSIVE-COVERAGE EXPANSION:
//   • The original 11 ids are FROZEN — stored `blx_VerificationChecks`
//     rows key off `checkId`, so renames happen at the LABEL level only.
//   • Every check now carries `verifies` (the UI's "what it verifies"
//     line) and `strategy` (the execution instructions the verification
//     agent receives when this scope is selected) — a scope is an
//     execution contract, never a checkbox label.
//   • New scopes group under `section: "advanced"` (core+advanced QA) or
//     `"conditional"` (feature-dependent — the run classifies them
//     NOT APPLICABLE with a reason when the app lacks the feature,
//     instead of inventing tests).

import type {
  VerificationCheck,
  VerificationCheckId,
  VerificationRun,
} from "@/types/issue-tracker";

// ────────────────────────────────────────────────────────────────────────────
//  Recommended verification scope (section 15 + 2026-12 expansion)
// ────────────────────────────────────────────────────────────────────────────

export const verificationChecks: VerificationCheck[] = [
  // ── Original catalog — ids frozen, labels enhanced (runbook §2) ──────────
  {
    id: "page_load",
    label: "Page Load & Rendering",
    description: "Pages respond and render without crashing.",
    recommended: true,
    section: "recommended",
    verifies: "Every discovered route returns content, renders its primary UI, and does not crash or blank-screen.",
    strategy:
      "Navigate EVERY route from the discovery inventory (including direct URLs the UI never links). For each: confirm the document loads, the primary content region renders (snapshot has meaningful elements, not an empty shell), there is no blank/white screen, and images/stylesheets resolve. Record any page that renders partially, hangs, or crashes with the URL and console evidence.",
  },
  {
    id: "navigation",
    label: "Navigation & Route Coverage",
    description: "Links and routes reach their destinations.",
    recommended: true,
    section: "recommended",
    verifies: "Every navigation entry point reaches its expected destination; redirects, back/forward and deep links behave.",
    strategy:
      "Walk every link, menu item, tab, breadcrumb and sidebar entry from the inventory. For each: click and verify the landing route + key content matches expectation. Exercise browser back/forward after navigations, direct deep-link entry (paste URL), and any redirect logic (protected routes → login, legacy paths → canonical). Mismatched destinations, dead ends and wrong redirects are findings.",
  },
  {
    id: "buttons",
    label: "Interactive Elements",
    description: "Clickable controls trigger their handlers.",
    recommended: true,
    section: "recommended",
    verifies: "Buttons, toggles, dropdowns, menus and icon controls fire their handlers and reflect resulting state.",
    strategy:
      "Exercise every clickable control from the inventory: buttons (submit, cancel, icon-only), toggles, accordions, dropdowns/selects, context menus, modal open/close. For each: verify the expected side effect actually happens (state changed, dialog opened, action ran) and the control's disabled/enabled/loading states are coherent. A control that does nothing, double-fires, or shows wrong state is a finding.",
  },
  {
    id: "forms",
    label: "Deep Form & Validation Testing",
    description: "Inputs submit and validate correctly.",
    recommended: true,
    section: "recommended",
    verifies: "Every form field's real validation rules, required/optional behaviour, submission path and error/success states.",
    strategy:
      "DEEP FORM PROTOCOL — for EVERY discovered form: (1) list all fields, marking required vs optional from the implementation, never from a guess; (2) inspect the actual validation rules in the code (lengths, formats, business rules) — NEVER invent a limit; an unconfirmable limit is UNVERIFIED; (3) confirm a confirmed limit with min−1 / min / max+1 probes (e.g. confirmed min 8 → test 7, 8, 9); (4) run each required field individually-empty, then all-empty; (5) invalid formats (email without @, letters in numeric fields), duplicate/existing identifiers, whitespace-only, leading/trailing spaces, unicode + emoji; (6) valid submission (minimum + full data, optional fields empty) verifying success state, redirect AND the resulting data actually persisted; (7) error-message placement and field-level feedback; (8) double-click submit and rapid resubmits; (9) refresh and back-navigation mid-fill. Where an API response is observable, confirm the backend rejects what the UI allows to slip through.",
  },
  {
    id: "broken_links",
    label: "Links, Routes & Assets",
    description: "No anchor or asset links return 404.",
    recommended: true,
    section: "recommended",
    verifies: "No dead anchors, dead routes or failed asset requests anywhere in the discovered surface.",
    strategy:
      "Collect every href and every network request to a static asset across the crawled pages; resolve each — navigation for routes, network log for assets (scripts, stylesheets, images, fonts, API calls returning 4xx/5xx). Classify: dead route (404 page), dead anchor (no target), failed asset (404/403/500 in the network log). Report each with the referring page URL.",
  },
  {
    id: "console_errors",
    label: "Console & Runtime Errors",
    description: "No uncaught errors logged to the browser console.",
    recommended: true,
    section: "recommended",
    verifies: "Zero uncaught exceptions, unhandled rejections and error-level logs during real interaction flows.",
    strategy:
      "After EACH interaction flow (not just page load), read the browser console. Distinguish uncaught exceptions and unhandled promise rejections (findings) from benign deprecation warnings (note, not a failure). Attribute each error to the page + action that triggered it, and quote the console excerpt as evidence.",
  },
  {
    id: "network_errors",
    label: "Network & API Errors",
    description: "No failed XHR / fetch requests in critical paths.",
    recommended: true,
    section: "recommended",
    verifies: "Critical-path API calls succeed; failures, retries and slow endpoints surface with status codes.",
    strategy:
      "Read the network log on every flow. Flag any 4xx/5xx on a critical path, any request that hangs or visibly retries, and responses whose body is malformed/empty where the UI expected data. Note request→response latency smells on primary flows. Report method + endpoint + status + the user-visible consequence.",
  },
  {
    id: "authentication",
    label: "Authentication & Session Lifecycle",
    description: "Login / logout flows succeed with valid credentials.",
    recommended: true,
    section: "recommended",
    verifies: "The full auth chain in dependency order: sign-up → verification → login → session → logout, with wrong-credential handling.",
    strategy:
      "Run the auth chain in DEPENDENCY ORDER, exactly as far as the app implements it: create account → email verification (+ resend) if present → login (valid + invalid credentials + empty fields) → remember-me if present → session behaviour across reload → logout → verify protected routes are unreachable after logout. Wrong credentials must show a user-safe error without revealing whether the account exists. Use only the configured throwaway credentials; never the user's personal password.",
  },
  {
    id: "accessibility",
    label: "Accessibility & Keyboard Testing",
    description: "Basic a11y: labels, contrast, keyboard reach.",
    recommended: false,
    section: "recommended",
    verifies: "Labels/roles on key controls, keyboard reachability and focus order, visible focus, basic contrast.",
    strategy:
      "On each primary page: tab through the whole interactive surface and confirm every control is reachable and operable by keyboard, focus order is logical, focus is always visible; spot-check form labels/aria-labels on inputs and icon buttons; verify modals trap focus and close on Escape. Note obvious contrast failures on primary text. (This is a browser-side audit — full screen-reader/WCAG conformance is out of scope for this engine; say so rather than claiming full compliance.)",
  },
  {
    id: "performance",
    label: "Performance & Load Testing",
    description: "Pages reach interactive under threshold.",
    recommended: false,
    section: "recommended",
    verifies: "Primary pages reach interactive in reasonable time; heavy assets and long tasks surface.",
    strategy:
      "Navigate each primary page cold and note the time-to-content and time-to-interactive from navigation start (network log timings + when the snapshot becomes meaningful). Flag pages that take visibly long, render late (long blank periods), or fire heavy sequential asset loads. List the largest/slowest requests. (This is a single-session spot audit, not load testing — no concurrency or throughput claims; say so in the report.)",
  },
  {
    id: "all_functionality",
    label: "Complete Functionality Coverage",
    description: "Walks every reachable page and exercises links, buttons, and forms across the whole app.",
    recommended: false,
    section: "recommended",
    verifies: "The discovered-functionality inventory maps 1:1 to planned and executed checks — no orphan functionality.",
    strategy:
      "Compare the DISCOVERY INVENTORY against the planned and executed scenario ledger: every discovered functionality must trace to at least one executed check with status + evidence, or carry an explicit exclusion reason. Walk any surface that other selected scopes did not already cover — links, buttons, forms, toggles across the whole app, module by module in the planned dependency order. This scope is the completeness net: its pass criterion is ZERO orphans in the final traceability table.",
  },
  // ── Core QA scopes (runbook §3, group 1) ─────────────────────────────────
  {
    id: "test_planning",
    label: "Test Planning & Execution Order",
    description: "Dependency-aware plan before any test runs.",
    recommended: false,
    section: "advanced",
    verifies: "A module-level execution plan exists before the first test action; sequence respects prerequisites and recorded deviations.",
    strategy:
      "Before the FIRST test action: divide the discovered app into modules and emit the MODULE EXECUTION PLAN (module id/name, functionalities, entry points, dependencies, preconditions, priority, planned sequence, completion criteria) plus the dependency-aware execution order (auth chain before authenticated surfaces, setup before consumers). Maintain the persistent execution checklist (PENDING / IN PROGRESS / PASSED / FAILED / BLOCKED / SKIPPED / UNVERIFIED per functionality) throughout the run, and record any sequence deviation with its evidence-based reason. Random feature jumping is a failure of this scope.",
  },
  {
    id: "boundary_edge",
    label: "Boundary & Edge Cases",
    description: "Limits, extremes, unicode, duplicates, odd input shapes.",
    recommended: false,
    section: "advanced",
    verifies: "Field limits probed at min−1/min/max/max+1; empty, whitespace, unicode/emoji, duplicates and odd combinations handled.",
    strategy:
      "Across every applicable discovered functionality: probe confirmed limits at the boundaries (min−1, min, max, max+1 — e.g. confirmed min 8 → 7, 8, 9); empty and whitespace-only values; leading/trailing and repeated spaces; unicode, emoji and special characters; very long strings; duplicate values against unique constraints; and odd-but-valid input combinations. NEVER invent a limit — read it from the implementation or mark UNVERIFIED. Boundary failures and their exact values are findings.",
  },
  {
    id: "state_transition",
    label: "State Transition Testing",
    description: "States, valid/invalid transitions, lifecycle behaviour.",
    recommended: false,
    section: "advanced",
    verifies: "Application states and their valid/invalid transitions — including auth and record lifecycles — behave as specified.",
    strategy:
      "Identify the app's observable states (logged-out → logged-in → session-expired; record lifecycles like draft → active → archived; wizard steps; toggle states). For each: verify every VALID transition works end-to-end and representative INVALID transitions are refused (back-navigation out of a completed wizard, action on an already-deleted record, admin action without the role). Document the state map you tested and the transition evidence.",
  },
  {
    id: "data_persistence",
    label: "Data Persistence & Integrity",
    description: "CRUD actually persists; consistency across reloads and sessions.",
    recommended: false,
    section: "advanced",
    verifies: "Created/edited/deleted data survives reload and re-login; lists, counts and relationships stay consistent.",
    strategy:
      "For each CRUD surface: create a record, verify it appears (list + detail), reload the page and verify it is STILL there, edit it and verify the change sticks after reload, delete it and verify it is gone after reload. Check consistency: counts update, dependent views reflect the change, no orphaned references. Where applicable, verify persistence across logout → login again. A success toast without a post-reload check is NOT persistence evidence.",
  },
  {
    id: "api_contract",
    label: "API Contract & Backend Validation",
    description: "Endpoints, payloads, statuses, backend-side validation.",
    recommended: false,
    section: "advanced",
    verifies: "Critical endpoints receive sane payloads, return expected structures/status codes, and reject invalid input server-side.",
    strategy:
      "From the network log, catalogue the app's key endpoints (method + path + observed status for happy path). For the critical ones: confirm the request payload shape matches what the UI promises, response bodies have the expected structure (fields the UI renders actually arrive), and error paths return proper status codes. Where a workspace folder is open, probe backend validation with workspace_exec_command + curl against forms the UI validates client-side — the backend must reject invalid input the UI might bypass. Report any UI-valid-but-backend-rejected mismatch as a finding.",
  },
  {
    id: "authorization_rbac",
    label: "Authorization & RBAC",
    description: "Roles, permissions, restricted access, escalation probes.",
    recommended: false,
    section: "advanced",
    verifies: "Role-restricted surfaces refuse unauthorized access; direct URL/API entry cannot bypass role checks.",
    strategy:
      "Discover the app's roles and permission model (route guards, role-gated UI, backend rules if visible). With the CURRENT test account: verify permitted operations succeed and restricted surfaces refuse — both through the UI and by DIRECT navigation to restricted URLs (bypass probe). Where multiple test accounts with different roles exist, compare what each can reach. Any reachable restricted surface, or an API succeeding where the role should forbid it, is a privilege-escalation finding. Record the account/role you tested with.",
  },
  // ── Advanced QA scopes (runbook §3, group 2) ─────────────────────────────
  {
    id: "security",
    label: "Security Testing",
    description: "Injection, XSS, enumeration, exposure — authorized only.",
    recommended: false,
    section: "advanced",
    verifies: "Common injection/XSS vectors are refused; no sensitive data leaks in responses or errors; no account enumeration.",
    strategy:
      "In the AUTHORIZED test environment only, never destructive: probe input fields and URL params with benign script-injection payloads (<script>alert(1)</script>, ' OR 1=1 --) and verify they are escaped/rejected — confirm by what renders/executes, not by submission success alone. Check error messages and network responses for stack traces, internal URLs, tokens or user enumeration signals (login/forgot-password revealing whether an account exists). Note missing rate-limiting only as an observation if evident. Report every vector tested with its result — including the ones that held.",
  },
  {
    id: "error_recovery",
    label: "Error Recovery & Resilience",
    description: "App survives failures; user can recover gracefully.",
    recommended: false,
    section: "advanced",
    verifies: "Failed submissions, flaky responses and interruptions leave the app in a recoverable state with clear guidance.",
    strategy:
      "For key flows: interrupt mid-action (navigate away during submit, back-navigation after partial completion, refresh during a loading state) and verify the app recovers — no corrupt state, no stuck spinners, a retry path exists. Exercise the failure UX: submit against an intentionally failing field and confirm the user can correct and resubmit without losing the rest of their input. Empty states and error states must offer a next step, not a dead end.",
  },
  {
    id: "concurrency",
    label: "Concurrency & Duplicate Actions",
    description: "Double submits, rapid repeats, conflicting actions.",
    recommended: false,
    section: "advanced",
    verifies: "Duplicate submissions are refused or deduplicated; rapid repeated actions do not corrupt state.",
    strategy:
      "On forms and mutating actions: double-click the submit button, fire rapid repeated submissions, and re-trigger the action right after it succeeded. Verify the backend ends up with ONE record (check the list after reload), the UI disables/debounces during in-flight requests, and error toasts do not duplicate. Also test two conflicting actions in quick succession (toggle twice fast, delete then edit) — final state must be coherent.",
  },
  {
    id: "integration",
    label: "Integration Testing",
    description: "External integrations: mail, OAuth, webhooks, third parties.",
    recommended: false,
    section: "advanced",
    verifies: "App ↔ external-service touchpoints behave and degrade gracefully when the service is unreachable.",
    strategy:
      "From the network log and code, identify external integrations (email sending, OAuth redirects, third-party widgets, external APIs). For each reachable one: verify the app→service call fires with sane parameters and the response path (success UI, failure UI) works. If an integration cannot be exercised in this environment (no mailbox access, third-party sandbox), mark it BLOCKED/UNVERIFIED with the reason — never simulate a pass.",
  },
  {
    id: "session_token",
    label: "Session & Token Lifecycle",
    description: "Expiry, refresh, invalidation, multi-tab session behaviour.",
    recommended: false,
    section: "advanced",
    verifies: "Session expiry, token refresh and invalidation behave; post-expiry the app routes to login, not errors.",
    strategy:
      "Exercise the session lifecycle: reload and confirm the session persists as designed; open a second tab and confirm shared-session behaviour; after logout in one tab, verify the other tab cannot keep using protected surfaces. Probe expiry paths visible in the environment (expired/invalid token → the app must route to login with a clear message, not crash or loop). Test the remember-me path separately when present. Record what the implementation actually does — do not assume a refresh mechanism you cannot observe.",
  },
  {
    id: "responsive",
    label: "Responsive Testing",
    description: "Mobile/tablet/desktop viewports; layout integrity.",
    recommended: false,
    section: "advanced",
    verifies: "Primary pages lay out correctly at mobile/tablet/desktop; no horizontal scroll, overlap or dead zones.",
    strategy:
      "With the device preset from the Scope page (and by resizing where possible), load each primary page at mobile / tablet / desktop widths: no horizontal page scroll, no overlapping or clipped content, navigation collapses into its mobile pattern, touch targets remain usable, modals fit the viewport. Report per-viewport findings with the page and viewport size. The device picker changes the run's emulated viewport — use it.",
  },
  {
    id: "cross_browser",
    label: "Cross-Browser Testing",
    description: "Cross-engine rendering — LIMITED to the available engine.",
    recommended: false,
    section: "advanced",
    verifies: "Behaviour under the available browser engine (Chromium); true multi-engine coverage needs extra runners.",
    strategy:
      "The runner drives a Chromium-based browser ONLY — verify the primary flows behave there and check for engine-specific APIs in the code (webkit/moz prefixed, Firefox/Safari-only CSS) as static risk signals. Then REPORT THE LIMITATION explicitly: Firefox/WebKit could not be executed in this environment — this scope is PARTIALLY supported, never claim full cross-browser coverage.",
  },
  // ── Conditional scopes (runbook §4) — NOT APPLICABLE when absent ─────────
  {
    id: "file_upload",
    label: "File Upload Testing",
    description: "Upload controls: types, sizes, errors — when uploads exist.",
    recommended: false,
    section: "conditional",
    verifies: "Upload inputs accept valid files, reject invalid ones with clear errors, and the stored result renders.",
    strategy:
      "If the app has NO upload surface, classify this scope NOT APPLICABLE (with the discovery evidence) and skip it. Where uploads exist: upload a valid file (type + size within observed limits), verify progress/success and the stored result renders or links; upload a wrong-type and an over-size file and verify a clear, non-crashing rejection; upload an empty file and a misleadingly-named file (data.zip named .png). Verify the uploaded content actually appears after reload.",
  },
  {
    id: "websocket",
    label: "WebSocket Testing",
    description: "Realtime channels: connect, deliver, reconnect — when present.",
    recommended: false,
    section: "conditional",
    verifies: "Realtime features deliver events live and reconnect after drops — only where the app uses websockets.",
    strategy:
      "If the app opens no websocket/realtime connection (check the network log for ws:// wss:// or SSE), classify NOT APPLICABLE and skip. Where present: verify live delivery (an action in one surface appears in the other without reload), connection lifecycle (indicator states), and reconnection after a dropped connection (offline→online or forced close) — the UI must recover or clearly prompt, not silently stay dead.",
  },
  {
    id: "background_jobs",
    label: "Background Job Testing",
    description: "Async jobs: queues, progress, completion — when present.",
    recommended: false,
    section: "conditional",
    verifies: "Long-running jobs show progress, complete or fail visibly, and their results land correctly.",
    strategy:
      "If the app has no user-visible async/background processing (exports, imports, batch operations, generation jobs — check the code and network log), classify NOT APPLICABLE and skip. Where present: start a job, verify the progress feedback, the completion state and the result artifact; then verify a FAILING job surfaces an error and leaves no half-written state or stuck spinner.",
  },
  {
    id: "scheduled_tasks",
    label: "Scheduled Task Testing",
    description: "Time-based behaviour: digests, expiry, cron — when present.",
    recommended: false,
    section: "conditional",
    verifies: "Time-driven features behave at their boundaries — only where the app schedules anything.",
    strategy:
      "If the app exposes no time-based behaviour (scheduled digests, auto-expiry, reminders — grep the code for cron/scheduler/interval logic), classify NOT APPLICABLE and skip. Where present: verify the client-side behaviour at boundaries (a reminder due now, an expired item rendering as expired) and check the server-side schedule exists in code. Real clock manipulation is out of scope — verify what the environment allows and mark the rest UNVERIFIED.",
  },
  {
    id: "localization",
    label: "Localization Testing",
    description: "Language switches, translations, RTL — when implemented.",
    recommended: false,
    section: "conditional",
    verifies: "Language toggles switch the UI fully; no mixed-language leakage or broken layout.",
    strategy:
      "If the app has no language switch, classify NOT APPLICABLE and skip. Where present: switch languages on each primary page and verify the ENTIRE visible chrome switches (no English leftovers / mixed sentences), placeholders and validation messages switch too, user data does not get translated, and layout does not break with longer strings. Switch back and confirm state survived the round trip.",
  },
  {
    id: "browser_storage",
    label: "Browser Storage Testing",
    description: "localStorage/sessionStorage: persistence, cleanup, leaks.",
    recommended: false,
    section: "conditional",
    verifies: "Storage-backed behaviour persists as designed, cleans up on logout, and never stores secrets in the clear.",
    strategy:
      "Via page JS (browser evaluate), inspect localStorage/sessionStorage keys before and after key flows. Verify: values the UI promises to persist survive reload; logout clears session-bearing keys (no residual tokens/user data); no plaintext credentials/secrets are stored; corrupt/malformed stored values do not crash the app (inject junk into a non-critical key and reload). If the app stores nothing relevant, classify NOT APPLICABLE with the evidence.",
  },
];

// ────────────────────────────────────────────────────────────────────────────
//  Idle verification run — the empty state shown in the header + progress
//  panels when no run is currently in flight. The `scope` field carries the
//  list of enabled VerificationCheckIds (initialised to the recommended
//  subset, matching the form's default toggles).
// ────────────────────────────────────────────────────────────────────────────

export const idleRun: VerificationRun = {
  id: "run-idle",
  status: "idle",
  totalTargets: 0,
  completedTargets: 0,
  failedTargets: 0,
  perApp: [],
  currentActivity: [],
  scope: verificationChecks
    .filter((c) => c.recommended)
    .map((c) => c.id),
};

/** Catalog metadata for one builtin checkId — labels/descriptions/strategy
 *  evolve with the code, while stored rows keep their own (older) copy.
 *  The scope matrix merges THIS onto each builtin row so renames and
 *  strategy updates reach every existing environment without a migration. */
const catalogById = new Map(
  verificationChecks.map((check) => [check.id, check]),
);

export function catalogCheckFor(
  checkId: string,
): VerificationCheck | undefined {
  return catalogById.get(checkId as VerificationCheckId);
}

/** UI group for a check row: catalog section when known, "custom" rows fall
 *  back to their recommended flag so old seeds without a section still
 *  group sensibly. */
export function catalogSectionFor(
  checkId: string,
  fallbackRecommended: boolean,
): "recommended" | "advanced" | "conditional" {
  const known = catalogCheckFor(checkId);
  if (known?.section) return known.section;
  return fallbackRecommended ? "recommended" : "advanced";
}
