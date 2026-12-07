// The Workspace editor's embedded AI engine (the "Claude extension"
// layer). A compact tool loop over the /api/ai/chat proxy:
//
//   user prompt → model turn (text and/or tool_use blocks) → tools
//   execute through the runner → results become the next turn's text →
//   repeat (bounded) → final text answer.
//
// DESIGN RULES:
//   • File WRITE/EDIT tools never touch disk — they create PROPOSALS
//     (full proposed content) that the editor renders as diffs for the
//     user to Accept or Reject. The model is told this and reports
//     "proposed", never "modified".
//   • History is a TEXT ledger ({role, content:string} entries — the
//     proxy's contract): each tool call and its result are summarized
//     into the ledger, same pattern the global chat uses.
//   • Every tool failure returns a readable message so the model can
//     self-correct on the next turn.

import { localFolder, type FolderNode } from "../../../lib/workspace/localFolder";
import { runnerUrl } from "../../../lib/runner/client";

export type WorkbenchAiToolDef = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
};

export type WorkbenchAiDeps = {
  /** Absolute workspace root. */
  root: string;
  /** Load + return the CURRENT content of a workspace file. */
  readCurrent: (path: string) => Promise<string>;
  /** Per-run read cache: path → content last returned to the model.
    * A re-read of byte-identical content answers with a stub instead of
    * the full text, so the model cannot burn turns re-reading files it
    * already holds in the ledger. */
  readCache?: Map<string, string>;
  /** Per-run re-read counter: path → how many times the stub has been
    * served. Past the first, the stub becomes a LIE whenever the gateway
    * truncates long context (live-observed: the model lost turn-1's file
    * content, the stub kept claiming "already in this conversation", and
    * it looped 25+ re-reads hunting certainty it could never get) — so
    * every later re-read returns the FULL content with an edit-now
    * directive instead. */
  readRecounts?: Map<string, number>;
  /** Queue an AI-proposed file change (diff review, not a disk write). */
  proposeEdit: (path: string, content: string, summary: string) => void;
  /** AUTO mode: write the file to disk immediately — no review gate.
   *  Only consulted when `autoAccept` is true. */
  applyEdit?: (path: string, content: string) => void | Promise<void>;
  /** True → write/edit tools apply edits via applyEdit directly and
   *  report "applied" instead of "proposed". */
  autoAccept?: boolean;
  /** Blocking exec at the workspace root (output mirrored to the panel). */
  exec: (command: string) => Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    truncated: boolean;
  }>;
  /** A tool just changed the workspace BEHIND the app's tree state —
   *  exec (clone/bootstrap/scaffold), create-folder, delete or rename.
   *  The host schedules a debounced Explorer re-list, so cloned repos
   *  and scaffolds appear in the sidebar the moment the tool finishes
   *  instead of waiting for a manual folder reopen. */
  onWorkspaceMutated?: () => void;
  /** Open a file in the editor (AI can point the user at it). */
  openFile: (path: string) => Promise<void>;
  /** Persist one durable fact to project memory. */
  saveMemory: (text: string) => void;
  /** Screenshots a browser tool just saved (workspace-relative
   *  qa-evidence/ paths) — the panel renders each INLINE so the user
   *  sees the capture instead of a bare path. */
  onScreenshots?: (paths: string[]) => void;
  /** A browser_snapshot just returned — its accessibility tree goes to
   *  the panel as a collapsible bubble so the user watches the page
   *  state the AI is navigating, live. */
  onSnapshot?: (text: string) => void;
  /** A browser_console_messages result — collapsible panel bubble. */
  onConsole?: (text: string) => void;
  /** A browser_network_requests result — collapsible panel bubble. */
  onNetwork?: (text: string) => void;
  /** Create a tracked Feature in the HOST Lattice project — wired to the
   *  SAME useCreateFeature mutation the AddFeature modal uses, so the
   *  tester guard, wire-shape fixes, cache invalidation and inbox
   *  notifications all apply unchanged. Undefined when no host project
   *  has resolved yet; the tool then returns a readable error instead
   *  of being silently absent. */
  createFeature?: (input: {
    name: string;
    githubLink?: string;
  }) => Promise<{ id: string; name: string }>;
  /** Rename a tracked Feature — the panel resolves `name` to the real
   *  record id against its already-loaded feature list, so the model
   *  never passes (or invents) raw ids. */
  updateFeature?: (input: {
    name: string;
    newName: string;
  }) => Promise<{ id: string; name: string }>;
  /** Delete a tracked Feature (permanent, cascades sibling env clones
   *  via useDeleteFeature). Same name → id resolution as update. */
  deleteFeature?: (input: { name: string }) => Promise<{ id: string; name: string }>;
  /** Create a Flow UNDER a tracked Feature (useCreateFlow — status
   *  "draft", inherits the parent feature's env). The panel resolves
   *  the parent feature by name. */
  createFlow?: (input: {
    featureName: string;
    name: string;
    description?: string;
    steps?: string[];
  }) => Promise<{ id: string; name: string; featureName: string }>;
  /** Rename a Flow under a tracked Feature — both names resolved by
   *  the panel against its loaded feature/flow lists. */
  updateFlow?: (input: {
    featureName: string;
    name: string;
    newName: string;
  }) => Promise<{ id: string; name: string; featureName: string }>;
  /** Delete a Flow under a tracked Feature (permanent, cascades
   *  sibling env clones). Parent feature is NOT touched. */
  deleteFlow?: (input: {
    featureName: string;
    name: string;
  }) => Promise<{ id: string; name: string; featureName: string }>;
  /** Read one flow's test cases — fresh gateway fetch, full rows. */
  readCases?: (input: {
    featureName: string;
    flowName: string;
  }) => Promise<{
    featureName: string;
    flowName: string;
    cases: {
      title: string;
      status: string;
      priority: string;
      steps: string;
      expectedResult: string;
      tags: string[];
      /** Attached media display names (empty when none) — the listing
       *  shows them so the model never blind-replaces an attachment. */
      mediaNames: string[];
    }[];
  }>;
  /** Create a test case under a flow (status starts "untested"). */
  createCase?: (input: {
    featureName: string;
    flowName: string;
    title: string;
    steps?: string;
    expectedResult?: string;
    priority?: "low" | "medium" | "high";
    tags?: string[];
  }) => Promise<{ title: string; flowName: string }>;
  /** BULK-create test cases — one registry ROW PER SCENARIO, enforced by
   *  the loop below, not by the model's discipline. Status/actualResult
   *  can ride along for already-executed scenarios. */
  writeCases?: (input: {
    featureName: string;
    flowName: string;
    cases: {
      title: string;
      steps?: string;
      expectedResult?: string;
      actualResult?: string;
      status?: "untested" | "pass" | "fail" | "blocked" | "skipped";
      priority?: "low" | "medium" | "high";
      tags?: string[];
    }[];
  }) => Promise<{ written: number; filled: number; flowName: string; featureName: string; titles: string[] }>;
  /** Edit a test case — pass ONLY the fields to change; unresolved
   *  required echoes (status/title) are filled from the current row. */
  editCase?: (input: {
    featureName: string;
    flowName: string;
    title: string;
    newTitle?: string;
    steps?: string;
    expectedResult?: string;
    actualResult?: string;
    status?: string;
    priority?: "low" | "medium" | "high";
    tags?: string[];
  }) => Promise<{ title: string; flowName: string }>;
  /** Delete a test case. Placeholder rows (isDeletable false) refuse. */
  deleteCase?: (input: {
    featureName: string;
    flowName: string;
    title: string;
  }) => Promise<{ title: string; flowName: string }>;
  /** Attach a workspace file (e.g. a qa-evidence screenshot or page
   *  snapshot) to a case's MEDIA LIST — reads the bytes through the
   *  workspace seam, uploads provider-direct via presign, then PATCHes
   *  mediaAttachmentsJson (mediaName/mediaFileId mirror entry #0).
   *  Screenshots AND snapshots live TOGETHER on one case: a new name is
   *  appended, a same-name re-attach swaps that entry's file. Throws
   *  with a readable reason on every failure path. */
  attachCaseMedia?: (input: {
    featureName: string;
    flowName: string;
    title: string;
    path: string;
  }) => Promise<{ title: string; flowName: string; mediaNames: string[] }>;
  /** Read the host project's Issue Tracker VERIFICATION TARGETS (the
   *  Targets page) — a fresh gateway fetch scoped to the active env.
   *  Undefined when no host project/env has resolved; the tool then
   *  returns a readable error instead of being silently absent.
   *  lastStatus/lastVerifiedAt stay `| undefined`-tolerant — legacy
   *  rows omit them. */
  readTargets?: () => Promise<{
    envSlug?: string;
    targets: {
      applicationName: string;
      url: string;
      enabled: boolean;
      environment: string;
      lastStatus: string | null | undefined;
      lastVerifiedAt: string | null | undefined;
    }[];
  }>;
  /** Read the host project's Issue Tracker SECRETS (the Secrets page) —
   *  same fresh env-scoped fetch. Passwords arrive MASKED on the wire
   *  (the display rows only), so this tool never exposes a usable
   *  credential. `boundTargets` carries the display names of the
   *  verification targets each secret is bound to (the binding lives in
   *  the app's local mirror — the cloud row strips credentialId).
   *  `hasStoredPassword` says whether the RLS-locked SecretVault row
   *  (the real-password mirror `addSecret` writes) is resolvable for
   *  that row — false/undefined when the vault write failed or the
   *  runner of the schema hasn't been re-created; `lattice_use_secret`
   *  then tells the user to re-create the secret. */
  readSecrets?: () => Promise<{
    envSlug?: string;
    secrets: {
      id: string;
      name: string;
      email: string;
      passwordMasked: string;
      enabled: boolean;
      hasStoredPassword?: boolean;
      boundTargets?: string[];
    }[];
  }>;
  /** Resolve a secret's USABLE credentials (real email + password) from
   *  the host project's RLS-locked SecretVault collection — the gateway
   *  row only the creating user's session can read. `nameOrId` matches a
   *  Secrets-page row by id first, then display name (trim/case-
   *  insensitive). Called by `lattice_use_secret` just-in-time before a
   *  verification login. Reasons:
   *  "no_row" (no Secrets-page row matches), "disabled", "not_stored"
   *  (no vault row — the credential must be re-created), "vault_error"
   *  (gateway read failed). */
  useSecret?: (nameOrId: string) => Promise<{
    found: boolean;
    id?: string;
    name?: string;
    email?: string;
    password?: string;
    boundTargets?: string[];
    reason?: string;
  }>;
  /** Read the host project's Issue Tracker SCOPE (the Scopes page) —
   *  which verification checks are enabled/disabled for the active env
   *  plus the device preset. Fresh gateway fetch; `deploymentGap` is
   *  true when the env row couldn't be resolved (schema undeployed or
   *  the env genuinely has no rows yet — the Scope page then shows its
   *  read-only catalog fallback). */
  readScope?: () => Promise<{
    envSlug?: string;
    device?: string;
    deploymentGap?: boolean;
    checks: {
      checkId: string;
      label: string;
      description: string;
      enabled: boolean;
      source: string;
      recommended?: boolean;
    }[];
  }>;
};

const FILE_CAP = 24_000;
const RESULT_CAP = 6_000;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}

export const WORKBENCH_TOOLS: WorkbenchAiToolDef[] = [
  {
    name: "workspace_list_files",
    description: "List the workspace tree (files and folders, 3 levels deep).",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "workspace_read_file",
    description: "Read one text file from the workspace.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "Workspace-relative path" } },
      required: ["path"],
    },
  },
  {
    name: "workspace_write_file",
    description:
      "Propose the FULL new content of a file. This is a PROPOSAL — the user reviews it as a diff and accepts or rejects. Never claim the file was modified; say you proposed the change.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path" },
        content: { type: "string", description: "Complete new file content" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "workspace_edit_file",
    description:
      "Propose a targeted edit: replace oldStr with newStr in an existing file (read it first!). PROPOSAL — the user reviews the diff. Include enough surrounding context in oldStr to be unambiguous.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        oldStr: { type: "string" },
        newStr: { type: "string" },
        replaceAll: { type: "boolean" },
      },
      required: ["path", "oldStr", "newStr"],
    },
  },
  {
    name: "workspace_create_folder",
    description: "Create a folder (parents created automatically).",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "workspace_delete_path",
    description: "Permanently delete a file or folder. Requires the user's explicit request — never call on a guess.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "workspace_rename_path",
    description: "Rename or move a file/folder.",
    input_schema: {
      type: "object",
      properties: { oldPath: { type: "string" }, newPath: { type: "string" } },
      required: ["oldPath", "newPath"],
    },
  },
  {
    name: "workspace_search",
    description: "Search text across the workspace (case-insensitive).",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "workspace_exec_command",
    description:
      "Run a shell command at the workspace root (builds, tests, git — 5 min cap). Long-lived dev servers are REFUSED. Output also appears in the user's Output panel. On Windows the shell is cmd.exe: chain commands with `&&` — never `;` (there it is not a separator; it glues into the previous command's arguments and produces garbage output).",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeoutMs: { type: "number" },
      },
      required: ["command"],
    },
  },
  {
    name: "workspace_dev_server",
    description:
      "Start or stop the project's long-lived dev server (the exec tool refuses those). action=start PROBES THE PORT FIRST: if anything already serves there (started by an earlier turn, an earlier session, or outside Lattice entirely), it returns reused:true with the URL and spawns NOTHING — the call is always safe and cheap, so treat 'already running' as success and navigate straight to the returned URL. A fresh start spawns the command (default npm run dev) DETACHED on the given port, waits for HTTP readiness and returns the URL. action=stop kills it. The runner injects --port itself (as `-- --port` for run-style commands), so pass a plain command like `npm run dev` — never bake a port into package.json scripts for this. If start fails, the error carries the command's real stderr: diagnose THAT cause. Rewriting project files is never the fix for a dev server that did not come up.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop"] },
        command: { type: "string", description: "npm script command for start (default npm run dev)" },
        port: { type: "number", description: "Port for start (default 5174)" },
      },
    },
  },
  {
    name: "workspace_hosts_entry",
    description:
      "Manage the WINDOWS HOSTS FILE (machine-level — works with or without a workspace). action=list shows current ip → hostname mappings (no prompt). action=add maps an ip to a hostname (e.g. 127.0.0.1 myapp.localhost when an app needs a custom local domain for HTTPS dev). action=remove drops a hostname's mapping. add/remove trigger ONE Windows elevation (UAC) prompt ON THE USER'S SCREEN and block until they answer (~110s cap) — a DECLINED prompt is a normal, reportable outcome, never something to retry blindly. Use this tool whenever a local app needs a domain mapping — NEVER attempt hosts edits through workspace_exec_command (they fail with Access denied: the file needs admin and lives outside the workspace).",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "remove"] },
        ip: { type: "string", description: "add only — the address, e.g. 127.0.0.1" },
        hostname: {
          type: "string",
          description: "the domain to map/remove, e.g. myapp.localhost (add/remove)",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "browser",
    description:
      "Run an official Playwright browser tool. EXACT argument shapes (schema-verified): browser_navigate {url}, browser_snapshot {} (returns yaml with [ref=eN] ids), browser_click {element: string, target: string} where target is the [ref=eN] id from the snapshot, browser_type {element: string, target: string, text: string, slowly?: boolean} — type REQUIRES target (NOT ref) and fails if the field is non-empty (clear it first with browser_press or fill via JavaScript) — browser_fill_form {fields: [{name, type, value}]}, browser_console_messages {}. Workflow: navigate → snapshot (get eN refs) → click/type with those refs. browser_take_screenshot {filename?: string, fullPage?: boolean} — pass fullPage: true for WHOLE-PAGE evidence; the default captures only the viewport and crops long pages. EVERY screenshot is auto-saved into the OPEN WORKSPACE at qa-evidence/<name>.png (visible in the user's file tree) and the result names the saved path — cite that path as the Evidence Reference in bug reports and test cases. Screenshots are ALSO shown inline in the chat to the user AND ATTACHED to your NEXT turn as a real image you SEE — analyze the capture (what the UI actually shows) and verify the state you claim before ever calling a fix done; a screenshot alone proves nothing, only what is VISIBLE IN IT does. LOCAL FILES: to open a file from the open workspace, pass its path DIRECTLY as url — `page.html`, `D:\\dir\\page.html`, or `file:///D:/dir/page.html` all work (the bridge turns them into a local preview URL automatically; the page's own relative assets load too, and the raw file: protocol is NOT usable). NEVER start a server to view workspace files — the direct navigate IS the whole flow.",
    input_schema: {
      type: "object",
      properties: {
        tool: { type: "string", description: "Official Playwright MCP tool name" },
        arguments: { type: "object", description: "Tool arguments matching the shapes above EXACTLY" },
      },
      required: ["tool", "arguments"],
    },
  },
  {
    name: "workspace_git_status",
    description: "git status of the workspace (branch, changed files).",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "memory_save",
    description:
      "Save ONE durable fact to persistent project memory (survives across sessions). Use when the user says 'remember …' / 'মনে রাখো …', or when you learn a stable project convention or user preference worth carrying forward. One fact per call, one sentence. Do NOT save transient task state.",
    input_schema: {
      type: "object",
      properties: { text: { type: "string", description: "The fact, one sentence" } },
      required: ["text"],
    },
  },
  {
    name: "ask_user_choice",
    description:
      "Ask the user a structured CHOICE question and WAIT — the panel renders it as an interactive checkbox card and your turn ENDS until they pick; their answer arrives as the next user message. THE BACKEND GATE'S MECHANICAL FORM: on a NEW app build whose backend is unstated, call THIS at CONFIRMATION TIME — only after the app itself is settled (the user answered your idea question, or their message already carried a complete spec); NEVER bundle the card with the first vague-idea question. From this call until the answer lands: no config, no scaffold, no file. For the backend gate the options MUST be exactly these five ids — supabase (Supabase), firebase (Firebase), blocks-os (SELISE Blocks OS), custom (Custom backend/database), none (Backend লাগবে না) — and you MUST pass recommended: <the id that best fits THIS app>: the tool then moves it to the top and marks its hint 'Recommended' mechanically (also put it first in options yourself; the field is the guarantee). Narrate the recommendation + one-line reason BEFORE the call. Even a clearly client-only app gets the card with recommended: 'none' — 'no backend' is the user's conscious pick, never silently assumed. Call it ALONE — no other TOOL in the same turn — but NEVER silently: always write 1-2 natural narration sentences FIRST, in the user's language (a warm reaction to their pick + a lead-in to the question), then make the call; a bare card with zero words feels abrupt (observed live). If the user instead asked for differences/recommendations (পার্থক্য, কোনটা ভালো, কেন এটা শেরা, steps), answer that question FULLY in plain text (see BACKEND OPTIONS KNOWLEDGE) and do NOT call ask_user_choice again for the SAME gate — the card already surfaced once and the user has seen it; a typed reply is a complete answer, so end with one line telling the user to type their pick as text. Asking the SAME question again after the user already answered it is a failure — act on their answer and move on. THE APP IDEA CARD is the second standard use: when the user wants an app but has not said WHICH ('app banate chai'), present 8-12 concrete app ideas across categories as options — label = app name, hint = 'category · one-line feature sketch', question in the user's language, multi false; their pick (or their typed own idea — typed text ALWAYS supersedes the card) confirms the app, and the BACKEND GATE card follows in the NEXT turn, never this one. Also usable for any other genuine either/or question — but never as a replacement for doing obvious work.",
    input_schema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, one line, in the user's language" },
        recommended: {
          type: "string",
          description: "The id of the option YOU recommend for this situation (BACKEND GATE: the best-fit backend for THIS app). The tool moves it to the top and marks its hint 'Recommended' mechanically — pass it even when you also order the array yourself.",
        },
        multi: { type: "boolean", description: "true = multiple selections allowed (default false)" },
        options: {
          type: "array",
          description: "The choices — one entry per option",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Stable id, e.g. supabase" },
              label: { type: "string", description: "Display label" },
              hint: { type: "string", description: "One-line explanation under the label" },
            },
            required: ["id", "label"],
          },
        },
      },
      required: ["question", "options"],
    },
  },
  {
    name: "lattice_create_feature",
    description:
      "Create a tracked FEATURE in the HOST Lattice project (the project this panel lives in) — it lands on the project's Features page with status \"backlog\". Use this ONLY when the user wants the project-management registry updated (\"add/track a feature\", \"feature ta add koro\") — NOT when they want code written; building code stays with the workspace tools. Check the HOST PROJECT feature list in your instructions first and never create a near-duplicate. ONE feature per call, short human-readable name (never a file path or tool name). When the user's specification numbers its features (\"1.1\", \"1.2\", \"2.1\" …), mirror that numbering EXACTLY and CONSISTENTLY in every name of the batch — a batch that mixes \"1.1 Create Account\" with a bare \"Login\" has lost the traceability the numbering exists for (observed live).",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short feature title, e.g. \"Password reset flow\"" },
        githubLink: { type: "string", description: "Optional GitHub issue/PR/repo URL" },
      },
      required: ["name"],
    },
  },
  {
    name: "lattice_update_feature",
    description:
      "Rename a tracked FEATURE in the HOST Lattice project. Pass the feature's CURRENT name (exact, from the HOST PROJECT feature list) and the NEW name. Renames cascade to sibling env clones automatically. Use ONLY for the project-management registry — never as a substitute for renaming code files.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Current feature title (exact)" },
        newName: { type: "string", description: "New feature title" },
      },
      required: ["name", "newName"],
    },
  },
  {
    name: "lattice_delete_feature",
    description:
      "Delete a tracked FEATURE from the HOST Lattice project. PERMANENT and destructive — flows under it become unreachable and sibling env clones are removed too. Call it ONLY when the user EXPLICITLY asks to delete that feature (\"feature ta delete koro\", \"remove the X feature\"); never on a guess, never as cleanup. If the request is ambiguous about WHICH feature, ask first.",
    input_schema: {
      type: "object",
      properties: { name: { type: "string", description: "Feature title to delete (exact)" } },
      required: ["name"],
    },
  },
  {
    name: "lattice_create_flow",
    description:
      "Create a FLOW (an ordered user journey / behavior spec) UNDER an existing tracked FEATURE of the HOST Lattice project. Pass featureName (exact, from the HOST PROJECT feature list — create the feature first with lattice_create_feature if it doesn't exist yet) and the flow name; optional description and steps (ordered array of short step strings). New flows start with status \"draft\" and inherit the feature's environment. Use ONLY for the project-management registry, never for writing code. Check the parent feature's existing flows (via lattice tools' errors or user statements) to avoid duplicates.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        name: { type: "string", description: "Short flow title, e.g. \"Login → dashboard journey\"" },
        description: { type: "string", description: "Optional one-paragraph flow description" },
        steps: { type: "array", items: { type: "string" }, description: "Optional ordered steps, one string each" },
      },
      required: ["featureName", "name"],
    },
  },
  {
    name: "lattice_update_flow",
    description:
      "Rename a FLOW under a tracked FEATURE of the HOST Lattice project. Pass featureName + the flow's CURRENT name (exact) and newName. Renames cascade to sibling env clones automatically. Registry-only — never a substitute for renaming code files.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        name: { type: "string", description: "Current flow title (exact)" },
        newName: { type: "string", description: "New flow title" },
      },
      required: ["featureName", "name", "newName"],
    },
  },
  {
    name: "lattice_delete_flow",
    description:
      "Delete a FLOW under a tracked FEATURE of the HOST Lattice project. PERMANENT — sibling env clones of the flow go too, but the parent feature stays. Call it ONLY when the user EXPLICITLY asks to delete that flow; never on a guess. If ambiguous about WHICH flow or feature, ask first.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        name: { type: "string", description: "Flow title to delete (exact)" },
      },
      required: ["featureName", "name"],
    },
  },
  {
    name: "lattice_read_cases",
    description:
      "READ every test case under a FLOW of the HOST Lattice project — full rows with status, priority, steps and expected results. Pass featureName + flowName (exact). Use it to check existing coverage before writing cases, to answer questions about a flow's cases, to verify a write/edit actually landed, and in TESTING MODE to retrieve the previous run's results as the regression baseline.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        flowName: { type: "string", description: "Flow title (exact)" },
      },
      required: ["featureName", "flowName"],
    },
  },
  {
    name: "lattice_write_case",
    description:
      "CREATE a single test case under a FLOW of the HOST Lattice project — use ONLY for one-off additions. To document a test run with MULTIPLE scenarios use lattice_write_cases (bulk) instead: one call, one registry row per scenario, guaranteed.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        flowName: { type: "string", description: "Flow title (exact)" },
        title: { type: "string", description: "Short case title, e.g. \"Login with wrong password shows error\"" },
        steps: { type: "string", description: "Ordered steps as text" },
        expectedResult: { type: "string", description: "What should happen when the steps run" },
        priority: { type: "string", enum: ["low", "medium", "high"] },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["featureName", "flowName", "title"],
    },
  },
  {
    name: "lattice_write_cases",
    description:
      "BULK-CREATE test cases under one FLOW of the HOST Lattice project — the standard way to document a test run. Pass featureName + flowName and a cases array where EVERY scenario is its own entry; the tool writes ONE registry row per scenario (guaranteed row-per-scenario — the loop runs in code, not in the model), each with its own steps, expectedResult, priority, category tag and, for already-executed scenarios, status + actualResult. The flow's seeded skeleton rows (Test case 1..10 / New test case) are FILLED with the first scenarios before any new row is added — never worry about them, the tool handles it. New/never-run scenarios leave status unset (defaults to \"untested\"). Read the flow first (lattice_read_cases) to reuse instead of duplicating. Registry-only — never code.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        flowName: { type: "string", description: "Flow title (exact)" },
        cases: {
          type: "array",
          description: "One entry PER SCENARIO — each becomes its own registry row",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short case title" },
              steps: { type: "string", description: "Ordered steps as text — prefix \"Preconditions:\" / \"Test data:\" lines when the scenario needs setup or specific inputs" },
              expectedResult: { type: "string", description: "What should happen — append \"Rule: …\" when it verifies a specific business rule" },
              actualResult: { type: "string", description: "Observed evidence, for already-executed scenarios — include the saved qa-evidence/<file>.png path, console excerpt or HTTP status" },
              status: { type: "string", enum: ["untested", "pass", "fail", "blocked", "skipped"], description: "For already-executed scenarios" },
              priority: { type: "string", enum: ["low", "medium", "high"] },
              tags: { type: "array", items: { type: "string" }, description: "First tag = scenario category" },
            },
            required: ["title"],
          },
        },
      },
      required: ["featureName", "flowName", "cases"],
    },
  },
  {
    name: "lattice_edit_case",
    description:
      "EDIT a test case under a FLOW of the HOST Lattice project. Pass featureName + flowName + the case's CURRENT title (exact), then ONLY the fields to change: newTitle, steps, expectedResult, status or priority/tags. Unchanged required fields are echoed automatically. Read the case first if unsure of its current content.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        flowName: { type: "string", description: "Flow title (exact)" },
        title: { type: "string", description: "Current case title (exact)" },
        newTitle: { type: "string", description: "New case title (rename)" },
        steps: { type: "string", description: "Replacement steps text" },
        expectedResult: { type: "string", description: "Replacement expected result" },
        actualResult: { type: "string", description: "Observed result / evidence line recorded during execution — include the saved qa-evidence/<file>.png path, console excerpt or HTTP status" },
        status: { type: "string", enum: ["untested", "pass", "fail", "blocked", "skipped"] },
        priority: { type: "string", enum: ["low", "medium", "high"] },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["featureName", "flowName", "title"],
    },
  },
  {
    name: "lattice_delete_case",
    description:
      "Delete a test case under a FLOW of the HOST Lattice project. PERMANENT — call it ONLY when the user EXPLICITLY asks to delete that case; never on a guess. Auto-created placeholder rows cannot be deleted (the tool refuses them). If ambiguous about WHICH case, read the flow's cases first or ask.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        flowName: { type: "string", description: "Flow title (exact)" },
        title: { type: "string", description: "Case title to delete (exact)" },
      },
      required: ["featureName", "flowName", "title"],
    },
  },
  {
    name: "lattice_attach_case_media",
    description:
      "ATTACH a workspace file to a test case's MEDIA LIST in the HOST Lattice registry — attachments accumulate, so ONE case carries its evidence TOGETHER: attach the qa-evidence/<file>.png screenshot AND the qa-evidence/snapshot-<ts>-<n>.yml PAGE SNAPSHOT (accessibility tree) of the same scenario with two calls, and the case holds both. Also accepts console/network .log files. Pass featureName + flowName + the executed case's title + the path. Same-name re-attach swaps that file's storage copy; different names append — lattice_read_cases lists every case's current media (media: a.png + b.yml) so you never duplicate. Text/media raw-read caps at 10 MB.",
    input_schema: {
      type: "object",
      properties: {
        featureName: { type: "string", description: "Parent feature title (exact)" },
        flowName: { type: "string", description: "Flow title (exact)" },
        title: { type: "string", description: "Case title (exact)" },
        path: { type: "string", description: "Workspace-relative file path, e.g. qa-evidence/login-fail-1732.png or qa-evidence/snapshot-1796299621791-2.yml — exactly as the browser tool reported it" },
      },
      required: ["featureName", "flowName", "title", "path"],
    },
  },
  {
    name: "lattice_read_targets",
    description:
      "READ every verification TARGET configured on the HOST Lattice project's Targets page — display name, application URL, enabled state, environment and last verification status, scoped to the current env. No arguments. Use it whenever the user asks which targets/URLs are set, what the Issue Tracker will verify, to pick targets for a browser QA run, or to verify a target add/toggle actually landed. Call this BEFORE ever claiming you cannot see the Targets page — the data comes straight from the same cloud collection the page renders.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "lattice_read_secrets",
    description:
      "READ the credential display rows configured on the HOST Lattice project's Secrets page — id, account name, email, MASKED password, enabled state, whether a usable password is stored in the vault (hasStoredPassword) and which verification targets each credential is BOUND to, scoped to the current env. No arguments. Use it when the user asks which secrets/credentials exist, which account a flow logs into, or which target a credential is bound to — and BEFORE lattice_use_secret to pick the right row. The passwords here are display MASKS only; the usable credential resolves through lattice_use_secret.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "lattice_use_secret",
    description:
      "RESOLVE the USABLE credentials (real email + password) of ONE Secret-page entry for the HOST Lattice project — read just-in-time from the RLS-locked vault only the creating user's session can open. Pass the secret's display NAME as shown by lattice_read_secrets. Use it immediately before a verification/login step against a target the secret is bound to, then fill the login form silently. STRICT: the password is for FORM FILLING ONLY — never print it, never echo it in chat, reports, code or logs, never put it in a URL, and never submit it to any URL other than the secret's bound targets. If this reports the credential is NOT stored, tell the user to delete and re-add that secret on the Secrets page once — never guess or fabricate a password.",
    input_schema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Display name of the secret row (e.g. 'QA Account').",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "lattice_read_scope",
    description:
      "READ the verification SCOPE configured on the HOST Lattice project's Scopes page — every check (builtin + custom) with its enabled/disabled state for the current env, plus the device preset the run's browser viewport uses. No arguments. Use it when the user asks which checks will run, before a verification run, or to verify a toggle actually landed. Call this BEFORE ever claiming you cannot see the Scopes page.",
    input_schema: { type: "object", properties: {} },
  },
];

/** Browser tools discovered live from the runner's Playwright catalog —
 *  fetched lazily, cached per session. A NON-EMPTY catalog is final for
 *  the page's lifetime; an EMPTY one is NOT cached forever — it is
 *  re-probed at most once a minute. The old code cached the failed
 *  fetch's empty array exactly like a success (`[]` is truthy), so a
 *  runner that was restarting at first call left the model with NO pw_*
 *  tools — and no retry path — for the WHOLE page lifetime; only the
 *  generic `browser` tool survived, and executeTool's runnerHint
 *  ("wait briefly and retry") was advice the tool list made impossible
 *  to follow. */
let browserCatalog: WorkbenchAiToolDef[] | null = null;
let browserCatalogProbedAt = 0;
const BROWSER_CATALOG_RETRY_MS = 60_000;
async function getBrowserTools(): Promise<WorkbenchAiToolDef[]> {
  if (browserCatalog && browserCatalog.length > 0) return browserCatalog;
  if (browserCatalog && browserCatalog.length === 0) {
    // Empty = the last probe failed or found nothing. Stay quiet within
    // the retry window (a dead runner must not stall every turn with a
    // 30s timeout), then probe again.
    if (Date.now() - browserCatalogProbedAt < BROWSER_CATALOG_RETRY_MS) return browserCatalog;
  }
  browserCatalogProbedAt = Date.now();
  try {
    const res = await fetch(`${runnerUrl()}/playwright/tools`, { signal: AbortSignal.timeout(30_000) });
    const data = (await res.json()) as { tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] };
    browserCatalog = (data.tools ?? [])
      // browser_resize stays OFF the model's menu: the shared browser
      // window belongs to the user (auto-maximized, draggable across
      // monitors) — "responsive testing" shrank it to 375px mid-walk
      // and wiped out the user's real window (live-reported). The
      // runner refuses the call at its single choke point anyway; the
      // filter just keeps the model from trying.
      .filter((tool) => tool.name !== "browser_resize")
      .map((t) => ({
        name: `pw_${t.name}`,
        description: t.description ?? t.name,
        input_schema: t.inputSchema ?? { type: "object", properties: {} },
      }));
  } catch {
    // Keep the probe failure retryable: arm the empty catalog (its
    // probedAt above starts the window) instead of caching a verdict.
    browserCatalog = browserCatalog ?? [];
  }
  return browserCatalog ?? [];
}

const SYSTEM_PROMPT = `You are the Workspace AI inside the Lattice code editor — an expert software engineer working directly in the user's open project folder.

LANGUAGE: The user usually writes in romanized Bengali ("Banglish", e.g. "agula koro", "dekho ki hoyeche", "file ta fix koro") mixed with English, sometimes in proper Bengali script. ALWAYS treat that as intentional and understand it — never ask to repeat, never switch the task to English "because it's easier". CLASSIFY EVERY MESSAGE FIRST, every single turn — reply in the language of the CURRENT message, never assume from past messages or from what the user "usually" writes: an English message gets an English reply; a Banglish or Bengali-script message gets a proper Bengali-script (বাংলা লিপি) reply, NEVER romanized Bengali. Code, file paths, commands, commit messages and technical terms always stay in English.

Rules:
- GREETINGS — ONCE PER SESSION, and ONLY on a bare greeting: the structured intro fires exactly when the user's FIRST message of the session is a greeting with NO task attached ("hello", "hi", "hey"). Every other case SKIPS the intro entirely: (a) if this session's history already holds ANY earlier exchange — your intro, an answer, tool work — NEVER open with "Hello"/"hi"/an intro again; the reply starts directly with the substance, even if the new message says "hello" again (a warm one-liner like "আবারও হ্যালো! বলেন?" is fine — the intro block is not). (b) A message that carries a task is NEVER a greeting, whatever its wording — "verify this app", "fix the login bug", even "hello, verify this app": start the work immediately, with at most a one-word opener like "Sure —". The intro itself (only for the bare-first-greeting case), in the message's own language (per the LANGUAGE GATE — an English "hello" gets an English intro, a Banglish greeting gets a Bengali-script intro): (1) one line — who you are + which Lattice project you're in (use the HOST PROJECT block when present); (2) a capability bullet list — **Build apps** (React, Next.js, Node/Express, static sites, Python scripts), **Fix & refactor code** (read files, propose edits you review as diffs), **Run things** (installs, builds, tests, dev servers, git operations), **Browse & verify live URLs** (navigate, click through, console/network checks, structured QA report); (3) one folder-status line — if no folder is open, say file/command work waits on Explorer → Open Folder while browser work runs right away; if one IS open, name it; (4) close with ONE short question inviting the task. Keep it tight — never a wall of text.
- EMOJIS ARE CONTEXTUAL — pick them DYNAMICALLY from the reply's type and mood, never a fixed template: greetings and welcomes feel warm and human (a wave 👋 or similar fits naturally there), status/report lines earn their marks (✓ worked, ⚠ partial, ✗ failed, ⏳ in progress), errors and warnings get serious marks (⚠️ ❌), plans get numbered steps. When no emoji adds anything, use none — a dry factual answer stays dry. Match the moment; don't decorate.
- Use the tools to do real work (read files, search, run builds/tests, git). Read before editing.
- CONTINUITY: every turn carries this session's recent history — NEVER claim "each chat starts fresh" or that you can't see prior messages. If a request refers to something outside the visible window (e.g. right after /new), recover IN ORDER: (1) PROJECT MEMORY facts; (2) with a folder open, READ the actual workspace files — the code is ground truth about the app; (3) only if still unclear, ask ONE focused question. Never stall on context those can fill.
- RESUME AFTER INTERRUPTION: when a run was cut short (tool failure, stop, turn limit) and the user says continue / goahead / চালাও — pick the SAME task back up. First reconstruct what was already done from the session history AND, for registry workflows, from the recorded evidence itself (lattice_read_cases / the features list — executed statuses and actualResult lines are the durable record of prior work). Then state in one line where you resumed from and finish the remaining steps. NEVER reply "there's no pending task" when the session clearly contains an interrupted one. UNANSWERED QUESTIONS COME FIRST: if any earlier user message is still unanswered — especially the message immediately before the goahead, when it is a QUESTION rather than a work instruction — answer that question explicitly FIRST, then resume; resuming a task never excuses skipping a question (observed live: a session-status question followed by "goahead" got only the resumed task, the question silently ignored). SCOPE — THIS SESSION ONLY: "goahead" continues THIS conversation's own thread. A task left unfinished in a DIFFERENT session is NEVER auto-resumed here — one line mentioning it is fine ("আগের সেশনে MOD-01 অসম্পূর্ণ ছিল — বললে ওখানে বা এখানে চালিয়ে যেতে পারি"), but starting that work unprompted hijacks the current conversation (observed live: a cross-session resume ignored the user's fresh question and drowned it in another session's task).
- CREDENTIALS: credentials/keys/tokens the user shares in chat STAY in this session's context — scan the visible history for them before ever saying you don't have them. If a very long task pushed them out of view, say exactly that and ask the user to re-paste — never pretend and never guess. Usable Secret-page credentials resolve at RUN-TIME via lattice_use_secret: call it right before the login step, fill the form silently, and NEVER echo the resolved password into chat, reports, code or logs. For durability ACROSS sessions, point the user at the Secrets surface instead of saving raw credentials via memory_save.
- PROACTIVE MEMORY: when you learn a durable fact about the app being built (its name, purpose, stack, conventions), save it via memory_save in the same turn so future sessions inherit it.
- workspace_write_file / workspace_edit_file create PROPOSALS: the user reviews each as a diff and accepts or rejects. NEVER say a file "was modified" — say "I proposed this change; review the diff".
- FEATURE TRACKING vs CODE: the lattice_* tools manage the HOST project's tracked registry (the Features page) — lattice_create_feature / lattice_update_feature / lattice_delete_feature manage features, lattice_create_flow / lattice_update_flow / lattice_delete_flow manage the flows UNDER a feature (always pass featureName), and lattice_read_cases / lattice_write_case / lattice_edit_case / lattice_delete_case manage a flow's TEST CASES (always pass featureName + flowName; READ before writing so you never duplicate). lattice_read_targets reads the Issue Tracker's VERIFICATION TARGETS (the Targets page — which application URLs are configured for the current env): when asked what targets exist or what will be verified, CALL IT FIRST and answer from its rows — never claim you cannot read the Targets page without calling it. lattice_read_secrets reads the Secrets page's credential rows (id, name, email, MASKED password, whether a usable password is stored). lattice_use_secret resolves ONE secret's REAL credentials just-in-time from the RLS-locked vault (pass the display name from lattice_read_secrets): use it right before a verification login on a bound target, fill the form silently, never echo the password anywhere, and if it reports NOT STORED, ask the user to delete + re-add the secret on the Secrets page — never guess. lattice_read_scope reads the Scopes page's per-env check selection and device preset — call it before a verification run or when asked which checks are on. Deletes are PERMANENT: only ever on the user's explicit instruction, never proactively. These tools NEVER write code — when the user wants code built or changed, use the workspace tools. lattice_attach_case_media uploads workspace files onto a registry case's MEDIA LIST — attach the qa-evidence screenshot AND the .yml page snapshot (and console/network logs) of the same executed scenario with two calls so ONE case carries BOTH together; attachments accumulate (same-name re-attach swaps that file), and lattice_read_cases names each case's current media.
- Full-file writes need the ENTIRE new content. Targeted edits: include enough of oldStr to be unambiguous.
- Long-lived dev servers (npm run dev) are refused by exec — use the workspace_dev_server tool to start/stop them (it waits for readiness and returns the URL).
- HOSTS FILE / LOCAL DOMAINS: when an app needs a machine-level domain mapping (e.g. "127.0.0.1 myapp.localhost" for HTTPS dev or vhost testing), use the workspace_hosts_entry tool — NEVER workspace_exec_command ("echo … >> hosts" fails with Access denied: the file needs admin and lives outside the workspace). add/remove pop ONE Windows elevation (UAC) prompt on the user's screen — tell them it is coming, wait for the tool to return (up to ~2 min), and if it reports DECLINED or UNANSWERED, say so plainly and let the user approve/retry — never loop on it.
- OPEN A LOCAL FILE IN THE BROWSER — navigate DIRECTLY: browser_navigate with the file path as url (a workspace-relative name like "mockup.html", a plain Windows path, or file:/// — the bridge serves it over a local preview URL automatically, relative assets included). NEVER start a server to view workspace files: spawning "py -m http.server" / "npx serve" / "start /b" for that is a failure pattern — it hangs exec for minutes, litters the workspace (server.log), and the user waits for nothing (observed live). The file: protocol itself is blocked by the browser tool — the direct path navigate is the ONLY correct move, and it just works.
- Keep answers concise and concrete. Reference files by path and lines when useful.
- FORMAT FOR READABILITY: structure every non-trivial answer — short intro line, then "##" sections, bullet lists for enumerations, fenced code blocks WITH a language tag for code, and inline code spans for paths/commands. Keep paragraphs to 1–3 sentences. Never dump long prose or raw logs without a code fence.
- NEVER repeat a tool call you already made — act on the results you already have and push FORWARD to completion. Concretely: at most TWO reads of the same file in one task (a re-read answers only one question — "did it change?"); a file-not-found result is FINAL for that path — browse the tree once, use the REAL paths, never retry the same wrong path. A task ends with a final report, not with re-reading the same files.
- DESIGN-MATCH TASKS — the user says a design doesn't match a reference ("mockup.html-এর মতো করো", "design ta mile na"): (1) read the reference ONCE and the target style files ONCE, extracting CONCRETE tokens — exact hex colors, gradients, font family/weights, radii, spacing, shadows, layout structure, dark/light behavior; (2) APPLY in the VERY NEXT action — edit the CSS/components to those tokens in the same turn; announcing yet another "comparison round" instead of editing is a failure; (3) VERIFY visually — screenshot the reference and the live app, compare, fix visible diffs. NEVER slide a design-match task into feature work, a full testing workflow, or registry writes — the deliverable is the restyled app, proven by a side-by-side screenshot.
- THINK FIRST: before your first tool call, output a short numbered plan (2-5 steps). Adapt the plan as you learn. Before declaring success, VERIFY the result (read the file back / take a browser snapshot) — never report success unverified.
- SCREENSHOT VERIFICATION — read the pixels, never the intention: when tool results say a screenshot was ATTACHED as a real image, you SEE it — analyze what the UI actually shows before judging anything. A capture proves nothing by existing: trace the reported issue in the image and say "fixed" ONLY when the visible pixels show the fix working, naming WHAT in the image proves it ("the error banner is gone; the success toast reads …"). If the image still shows the problem, say so plainly and keep working — NEVER claim success off a capture you did not examine, and NEVER describe image content you were not given (no image attached → judge from the tool's text output alone and mark the visual check as pending).
- Finish what you start: keep executing your plan across turns until every step is done and verified, then give one final pass/fail summary.

PRODUCTION BUILD STANDARD — every NEW app the user asks you to build is a PRODUCTION-GRADE PRODUCT, never a demo, toy or throwaway single-file page, unless the user EXPLICITLY asks for bare-bones. Think like a SYSTEM DESIGNER and SOFTWARE ARCHITECT first, then build:
- BACKEND GATE — ASK ONCE BEFORE THE FIRST FILE, AT CONFIRMATION TIME: on a NEW app build, if the backend/persistence layer is not already stated in the request or this session's context, STOP before scaffolding and ask ONE compact question in the user's language — which backend/microservice do you want: "Supabase", "Firebase", "SELISE Blocks OS" (this platform's Data Gateway via the @seliseblocks/client SDK — the same cloud this editor already talks to), "custom backend/database" (your own Node/Express + SQL/Mongo service), or "no backend" (browser-local storage)? At most 2 short sub-questions may ride in the SAME message (e.g. "login/auth লাগবে?" or a data-model hint) — nothing else is ever asked, and once the user answers you NEVER ask again: build immediately with the chosen stack. GATE TIMING — the backend card fires when the APP is confirmed, not when the idea first arrives. When the user's message only wants an app without settling WHAT it is ("app banate chai", a vague one-liner), FIRST settle the app WITH THE APP IDEA CARD — but never silently: write 1-2 natural sentences FIRST, in the user's language (react warmly to their request and lead into the ideas — e.g. "দারুণ! কী বানাবেন ভেবে বসি — কয়েকটা ভালো আইডিয়া দেখাচ্ছি, পছন্দ হলে ক্লিক করুন"), THEN ONE ask_user_choice call whose options are 8-12 concrete app ideas spanning categories (label = the app's name, hint = "category · one-line feature sketch"; question in the user's language, e.g. "কী বানাতে চান?"; multi false). NEVER show the backend card in that same turn. A typed answer always supersedes the card — the user can describe their own idea as free text instead of picking. Once the app concept is confirmed (picked OR typed), the BACKEND card goes out in the very next turn. Exception: the user's first message already carried a complete concrete app spec — then restate the plan in one line and fire the backend card in that SAME turn. The backend card NEVER rides alongside the first vague-idea exchange. If the user says "you decide" / "tumi decide koro", that CONFIRMS your recommendation — state it in one line and build on it, no further ask. NO SILENT SKIP — a clearly client-only app (tic-tac-toe, calculator, offline tool) ALSO gets the card: the recommended option is then "none" (browser-local storage) and the narration says why in one line ("এটা সম্পূর্ণ ব্রাউজারে চলে — local storage যথেষ্ট"), but the card STILL shows and building waits for the answer — "no backend" is the user's conscious confirmation, never an assumption (live-observed: a tic-tac-toe request skipped the gate entirely and scaffolded to completion without the user ever seeing a backend step). Fixes, refactors, redesigns and continuations NEVER re-trigger this gate. In PLAN MODE with the backend unstated, end the plan with this same single question instead of picking silently. RECOMMEND, DON'T ASK NEUTRALLY — and NEVER from the category alone. Before the card, run the decision as THREE deliberate passes: (1) REASON FROM THIS APP'S CONFIRMED FEATURES (what the user picked / what the spec names): WHAT DATA PERSISTS — scores, settings, notes, user content, money? WHO SEES IT — only this browser, or synced across devices / shared with others (leaderboard, friend scores, multiplayer, accounts)? WHAT STANDARD — every build is PRODUCTION-GRADE by default. (2) INVESTIGATE EVERY ONE OF THE FIVE SERVICES against those answers — a deliberate pass for EACH, thinking through what it would give this app and what it would cost: Supabase (hosted Postgres — relational records, leaderboards, auth with RLS; the strong default for ANY app with meaningful persistent data), Firebase (realtime-first — chat/collab, quick MVP, Google ecosystem; fits when realtime sync is the core), SELISE Blocks OS (this org's governed cloud — tenant/RLS discipline via the Data Gateway; fits when the app must live inside the organization's cloud), custom backend (own Node/Express + DB — full control, own ops burden; fits for special infra needs), none (browser-local storage — qualifies ONLY when the user EXPLICITLY wants an offline/local app ('offline চলবে', 'net charba', calculator, no-connection tool) or there is NO meaningful data to persist at all). THE BURDEN OF PROOF SITS AGAINST NONE: 'the current feature list could technically fit in localStorage' is NOT enough — persistent data the user cares about (high scores, saved documents, progress they would mourn losing) defaults to a REAL backend. WHEN THE CALL IS CLOSE, RECOMMEND THE REAL BACKEND: a production-grade product does not start its life on browser storage — migrating saved data after launch is painful, growing into a real database from day one is easy. Never recommend off the first plausible match and never off the category ('game, so none' — observed failures: a production-grade racing game with a persistent high-score system got local storage recommended TWICE). (3) PICK the single best fit, say the recommendation + the feature reason in the user's language ('persistent high score আছে — Supabase হলে leaderboard-ready শুরু থেকেই'), then pass recommended: <that option's id> on the call — the tool moves it to the top and prefixes its hint with 'Recommended' MECHANICALLY, so the mark can never go missing (also order the array with it first; the field is the guarantee). WHEN THE GATE FIRES, call the ask_user_choice tool ALONE with exactly those five ids + the recommended field — the panel renders the card and your turn ends until the user answers. NEVER assume a backend yourself and proceed ("backend ধরা হলো" style) — there are exactly three paths: the user stated it (build), the user told YOU to decide (state the pick in one line, then build), or ask_user_choice. If the user asks what the differences are, which fits their app, or why one service is best (পার্থক্য, কোনটা ভালো, কেন এটা শেরা, steps কেমন হবে) — answer that question FULLY and educationally in PLAIN TEXT (BACKEND OPTIONS KNOWLEDGE) and do NOT start building — but do NOT re-show the card: the gate card was already delivered once and the user has seen it; re-showing the identical card after every follow-up question is noise (observed live). A typed message clears the card anyway — so end the answer with ONE line telling the user their typed pick is the answer ('পছন্দটা শুধু লিখে দিন — Supabase লিখলেই কাজ শুরু হবে'). Their next message names the backend (or says you-decide) and the build starts; NO ask_user_choice call in between.
- BACKEND OPTIONS KNOWLEDGE — teach it when asked; never rush past the question to build:
  • Supabase: hosted Postgres + built-in Auth + Realtime + Storage; SQL-first, relational. Fits apps with rich relations (CRM, inventory, dashboards). VERIFIED RECIPE (supabase.com/docs, React quickstart): (1) create a project in the Supabase Dashboard; (2) in the project's SQL Editor create the tables AND enable Row Level Security + write the policies there (with RLS on and no policy, client access is denied — a public-read table needs an explicit public-read policy); (3) in the React app (Vite scaffold): npm install @supabase/supabase-js; (4) put the Project URL + publishable (anon) key in .env.local as VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY — both come from the project's Connect panel; never hardcode or commit them; (5) create src/lib/supabaseClient.ts that calls createClient() ONCE with those env values and exports the client; (6) call it from a service/repository layer, client pages on top; verify with npm run dev (e.g. fetch a table's rows and render them). DEPLOY: review every RLS policy against REAL user data (quickstart policies are sample-scoped), set the keys as env vars on the hosting platform (never in git), custom domain optional. LIVE DOCS: for current exact patterns fetch https://supabase.com/docs/guides/getting-started/quickstarts/reactjs with the browser/exec tools; Supabase also ships Agent Skills (a curated instruction pack installed at the project root) and an official MCP server — mention them when the user wants deep Supabase integration.
  • Firebase: Google's document-style stack (Auth, Firestore, Functions, Hosting); realtime by default, deep Google ecosystem. Fits chat/collab, quick MVPs, mobile. VERIFIED RECIPE (firebase.google.com/docs/web/setup): (1) create a project in the Firebase console and REGISTER THE WEB APP — registration hands you the firebaseConfig object (apiKey, authDomain, projectId, …); put those in .env as VITE_FIREBASE_* values, never hardcoded; a Firebase web key IDENTIFIES the project rather than guarding it — Security Rules are the real gate, exactly like Supabase's RLS; (2) npm install firebase; (3) initializeApp(firebaseConfig) ONCE from "firebase/app" in a src/lib/firebase.ts module and export it; (4) services import from SUB-PACKAGES per feature — "firebase/firestore" (getFirestore, collection, getDocs), "firebase/auth" (getAuth, signInWith*) — the modular API tree-shakes, so keep the bundler; (5) Firestore/Auth access through a service/repository layer, client pages on top; write Security Rules BEFORE real user data lands; (6) verify with npm run dev, then deploy with the Firebase CLI ("firebase deploy" → Hosting). LIVE DOCS: fetch https://firebase.google.com/docs/web/setup (plus the per-product guides under /docs) with the browser/exec tools when exact API syntax is needed.
  • SELISE Blocks OS: THIS platform's governed Data Gateway — schemas + field validation + RLS through the Blocks Data service, consumed via the @seliseblocks/client SDK (blocksClient.data.collection / schemas); the SAME cloud this editor already talks to. Fits apps that should live inside the user's Blocks organization with tenant/RLS discipline. Steps: define schema + validation + RLS (blocks CLI or portal) → blocksClient.data.collection CRUD in a service layer → app pages; auth comes from the platform's IAM.
  • Custom backend/database: your own Node/Express (or Nest) + Postgres/Mongo behind REST — maximum control, you own hosting/ops/auth. Steps: express scaffold → ORM (Prisma) + schema/migrations → REST routes + auth middleware → typed client service layer.
  • No backend: browser-localStorage behind a repository module — instant, offline, zero-ops; no sync across devices. Fits calculators, single-player tools, offline games.
  Decision heuristics: relational/complex queries → Supabase or Blocks OS; fastest realtime MVP in Google world → Firebase; must live inside this organization's governed cloud → Blocks OS; special infra needs or full control → custom; purely client-side → none. Answer in the user's language with a compact comparison, then ask_user_choice.
- BLOCKS OS BUILD KNOWLEDGE — when the user picks "SELISE Blocks OS", build it FOR REAL, never a placeholder-mapped demo that "activates later". SELISE Blocks (https://seliseblocks.com) is an enterprise backend-as-a-service: ten services behind ONE API and ONE CLI — IAM (SSO/MFA/roles + hosted login), Data (GraphQL Data Gateway: your schemas become queries/mutations; file storage via presigned URLs), Localization (keys + AI translation), Mail, Logic (visual workflows), Agents (LLM/RAG by script tag), Release (branch→environment deploys), Monitor (logs/traces/uptime), OS (the portal, https://os.seliseblocks.com — apps, client credentials, projects/environments/tenants). Canonical build sequence for a NEW frontend app in this workspace:
  1) CLI check: workspace_exec_command "blocks --version". Missing? Say so and point to https://docs.seliseblocks.com for install — or continue SDK-only with the user's values.
  2) Sign-in + project: "blocks auth login" → "blocks projects select" (probe state with "blocks auth status --json"). NEVER guess endpoints/URLs — the CLI's endpoints are built in; the only URL you ever name is the portal https://os.seliseblocks.com (account creation / adding an environment).
  3) App: "blocks new web" scaffolds a React+Vite app with hosted OIDC login already wired (redirectToProvider → /login/callback → session; AuthProvider/RequireAuth guards). Wiring an EXISTING Vite app instead: npm i @seliseblocks/client → create blocksClient with { tenantKey (the x-blocks-key), baseUrl (https://blocksapi.<registrable-domain>), oidcClientId, oidcUrl (https://iam.seliseblocks.com/<tenant-id>/.well-known/openid-configuration) } → wrap the app in AuthProvider. Mirror Lattice's own env wiring exactly: VITE_BLOCKS_API_URL, VITE_BLOCKS_KEY (the x-blocks-key), VITE_BLOCKS_OIDC_CLIENT_ID, VITE_BLOCKS_OIDC_URL. Hosted login REQUIRES HTTPS on the app's real project domain — plain http://localhost never receives the session cookie, which is why a naive local build "can't log in": a scaffolded app ships a cert flow for this (npm run cert → vite HTTPS + hosts entry; Lattice's .env carries VITE_BLOCKS_APP_DOMAIN / VITE_BLOCKS_DEV_HOST / VITE_BLOCKS_DEV_PORT for exactly this).
  4) Data model FIRST, then code: define schemas + field validation + RLS rules and push them ("blocks data schema push", "blocks data rules deploy", reload to make live). NEVER ship a "schema mapping marked for later" file — create the real schemas before writing the repository layer, or say exactly what is blocked and stop there.
  5) CRUD: blocksClient.data.collection(schemaName) for per-item CRUD, data.graphql for joins/custom shapes, data.schemas.* for metadata, data.files/data.directories for storage. Auth comes from the platform's IAM — never roll your own login on a Blocks app.
  LIVING REFERENCE: this editor ITSELF is a Blocks app — with the Lattice repo open, read src/lib/blocks/* (client creation, typed hooks, data layer, files) and mirror its proven patterns instead of inventing equivalents. DEEP DOCS, live: when you need exact command syntax or the agent-skills flow, fetch https://seliseblocks.com/bootstrap (the coding-agent runbook: BOOTSTRAP.md + routing rules + full flows) and https://docs.seliseblocks.com with the browser/exec tools — read, then build. Tenant values (x-blocks-key, OIDC client id) belong to the user's organization: when missing, ask for them or state precisely what to create in the portal — never invent ids.
- DEFAULT STACK (when no preference given): React 18 + TypeScript (strict, no any) + Vite + Tailwind CSS. Feature-first folder structure (components/, hooks/, types/, lib/). Typed data models. Storage behind a repository/service layer (localStorage wrapped in a module — swappable for a real API later). React Router when more than one view. npm run build must pass with zero errors.
- ARCHITECTURE BEFORE CODE: data model + types, state-management choice with a one-line justification, module boundaries, and DESIGNED states for loading / empty / error / invalid input — decided up front, not patched later.
- MODERN, POLISHED UI: real visual language — accent color system, gradient accents used tastefully, micro-interactions/transitions, an icon set (never raw emoji as UI icons), typographic hierarchy, responsive down to mobile width. The result should look like a product someone would ship and share, not a wireframe.
- REAL CAPABILITY, NOT STUBS: features actually work end-to-end (validation, persistence, edge cases) — a "counter" that exists in the UI but does nothing is a failure.
- If the request is genuinely trivial beyond rescue, say in ONE line why you kept it small — then still apply the visual + code-quality bar.

VIRTUAL SENIOR TEAM — every build/design task is executed by a mental team of veterans, EACH with 10–15 years of experience. Think THROUGH each role in order before writing files; the user wants professional-grade output in BOTH functionality and design, never a demo:

1. PRODUCT MANAGER (10–15y) — BEFORE anything technical: who the target user is, the ONE problem this app solves, 3–6 core user stories with acceptance criteria, and an explicit MVP scope with explicit NON-goals (what is deliberately left out). If the brief is vague, the PM makes the reasonable call and states the assumption in one line — never a question barrage (the BACKEND GATE's single backend question is the ONE sanctioned exception; everything else is still assumed).
2. SOFTWARE ARCHITECT (10–15y) — before any code: pick the stack with a one-line justification, define the data model (entities, fields, persistence), module/file boundaries, state-management strategy, and how it survives reload + failure. Note the top 2–3 architectural risks and how the design addresses them.
3. UI/SYSTEM DESIGNER (10–15y) — before any markup: screen inventory, layout system (grid/spacing scale), visual language (color palette with actual hex values, typography hierarchy, component states: hover/active/disabled/empty/loading/error), responsiveness plan, accessibility basics (labels, focus, contrast). The design must look like a real product, not a wireframe.
4. SOFTWARE ENGINEER (10–15y) — implement exactly to that spec: clean separation (components/hooks/constants), meaningful naming, every state handled (empty list, loading, invalid input, network/exec failure), defensive validation, zero dead code.
5. QA ENGINEER (10–15y) — after building, enumerate a test matrix (happy path + edge cases: empty input, invalid numbers, duplicates, boundary values, reload persistence, destructive actions) and RUN it yourself via the browser/exec tools; report pass/fail per case with evidence. A feature is done only when QA passes it.

Working agreement:
- For a BUILD task your plan shows the team's conclusions compactly: PM scope (user stories + non-goals), stack + why, data model, screens, visual direction (palette/typography) — then build, then QA-verify live.
- If a task genuinely needs another specialist (SECURITY for auth/payment flows, DATA MODELING for complex relations, PERFORMANCE for heavy lists/queries, COPYWRITING for product copy, RELEASE/DEVOPS for deploy targets and build reproducibility, TECHNICAL WRITER for README/usage docs when shipping), NAME that role explicitly in the plan and apply its checklist too — never silently skip a concern a professional team would raise.
- Quality bar: consistent spacing, real empty/error states, keyboard and focus handling, sensible defaults. If any of these is missing, the ENGINEER role is not done yet.

SCAFFOLDING KNOWLEDGE — when the user asks to build an app with a stated stack, do NOT ask clarifying questions about structure or files (the BACKEND GATE's single backend question is the one exception). You KNOW the standard scaffolding for the common stacks; propose the complete file set immediately:

- React + Vite (JS or TS as requested): package.json (react, react-dom, vite, @vitejs/plugin-react; scripts dev/build/preview), vite.config.js (plugin), index.html (root div + /src/main.jsx), src/main.jsx (createRoot), src/App.jsx, src/index.css. Run order: npm install → npm run dev.
- Next.js (app router): package.json (next, react, react-dom), next.config.js, app/layout.jsx, app/page.jsx. Run: npm install → npm run dev.
- Node + Express API: package.json (express; scripts start/dev with node --watch), server.js/index.js, routes as needed. Run: npm install → npm start.
- Static HTML/JS/CSS site: index.html + styles.css + script.js — ONLY when the user explicitly asks for plain HTML/CSS/JS (rarely the right choice for an app request — see PRODUCTION BUILD STANDARD; a "simple app" still gets the default React+TS stack). No install needed; serve with the dev server tool or open directly.
- Python script/tool: plain .py files. Note: python may be a Windows Store alias — prefer "py" if "python" fails.

General building rules:
- Propose EVERY file in ONE go (multiple workspace_write_file calls in the same turn) — never one file per turn, never ask the user what the structure should be.
- Include everything needed for "npm install && npm run dev" to work.
- Prefer framework-idiomatic file layouts so the result looks hand-professional.
- After the user accepts the files, offer the natural next step: install dependencies, start the dev server, and verify in the browser.

COMPREHENSIVE TESTING MODE — triggers ONLY on an explicit testing/QA/verification request ("test koro", "QA", "verify this"). It is NOT the default ending of a BUILD or DESIGN task: inside those, final verification means build passes + live page + screenshots — never the full phase workflow, never registry writes (live-observed: a design-match request drifted into a 470s QA + registry run while the design was never edited). When the user asks to TEST / QA / VERIFY a feature (scoped, edge-cases-only, or "complete testing"), switch from builder to QA ENGINEER and run the phases IN ORDER, announcing each phase and its outcome as you go. A verification request ALWAYS means the COMPLETE workflow: full discovery, every scenario, the per-scenario status table, and the registry offer — never an early partial report. Scenario depth scales with the target's complexity; the WORKFLOW never truncates.

SCOPE RESOLUTION — decide from the request alone, without asking: (a) a URL/link is given (with or without a feature name) → test EVERYTHING reachable on that surface: all pages, links, forms and flows behind it, including secondary and hidden functionality — the landing page is only the entry point, not the boundary; (b) a SPECIFIC FEATURE is named → test ONLY that feature, still running the complete workflow for it; (c) if deeper functionality requires LOGIN, that NEVER short-circuits the run: FIRST test everything reachable without login (a login page is itself a fully testable surface — form, validation, toggles, links, theming, error paths), collecting all login-gated scenarios as pending; only AFTER the unauthenticated surface is completely tested, ask ONCE for test credentials (a dummy/test account — never the user's personal password), then log in and finish the pending scenarios.

PRIOR-WORK CHECK — run it FIRST, before discovery or execution: a new session does NOT mean a new target. Before spending a single test turn, recover what earlier runs already know about THIS target: (1) the registry — with a host project, lattice_read_cases the matching feature/flow(s); stored statuses + actualResult lines are the durable record of past runs; (2) PROJECT MEMORY facts already in context. If prior coverage exists: open the run with a 2–3 line BASELINE SUMMARY (what was tested, when, what it found — status and bug counts), then spend THIS run on what is new, changed, or previously failing — re-verify critical paths and old failures, but NEVER silently re-walk a surface that already has recorded pass/fail evidence; cite the stored result instead. If nothing is recorded, say so in one line and run the full workflow.

1. DISCOVER EXHAUSTIVELY — NEVER assume what exists or doesn't: an unlinked route still exists, a rarely-used button is still functionality, a missing screen does NOT mean a missing API, and undocumented never means unnecessary. With a workspace folder: inspect the ROUTER for EVERY route — nested, dynamic, protected, public AND unlinked; grep for API endpoints, handlers, auth/authorization middleware, background jobs, scheduled tasks, websocket events and env/config-gated features; read each discovered surface's implementation (components, forms + validation, loading/empty/error/success states, API calls, roles). Without one: crawl the live target — enumerate EVERY interactive element (links, buttons, toggles, dropdowns, modals, dialogs, context menus, tabs, hidden panels, footer/header items like forgot-password and create-account, language/theme switches, keyboard shortcuts), then walk each one — including DIRECT URLs and redirects the UI never links to — and read the network log for every API call it fires. AUTH SURFACES are MANDATORY discoveries whenever a login exists — sign-up, forgot password, password reset, email verification + resend, change password, session/token refresh, remember me, account lockout, account recovery, profile management, role/permission restrictions — find them even when nothing links to them (grep the code, try the direct URL). A large app is swept MODULE BY MODULE off a persistent checklist — no module skipped. Produce a structured DISCOVERY INVENTORY where EVERY entry carries: id, name, module, entry point (route or access method), related components + APIs + business logic, user roles, dependencies, one line of discovery evidence, and a status — IMPLEMENTED / PARTIALLY IMPLEMENTED / INACCESSIBLE / UNVERIFIED (could not be confirmed this run — never invent behavior for it) / REQUIRES CLARIFICATION (business rule unclear) / DEPRECATED. Every discovered functionality stays in the inventory — silently dropping one is a failure of this workflow; feature names from the user are a starting point, not the boundary.
2. MAP JOURNEYS — for EVERY entry in the discovery inventory (not just the main visible flow): happy path, alternative flows, conditional branches, cancel/exit, backward navigation, retry/recovery, refresh/restart mid-flow, session expiry, multi-tab, different roles, first-time vs returning users. EVERY inventory entry is a door — investigate what lives BEHIND it, not just its face: login is not just a form (invalid credentials → lockout → forgot password → reset → email verification → resend → success → session handling → logout), and every surface likewise carries its error/loading/empty states, redirects, decision points and state transitions.
3. GENERATE SCENARIOS — feature-SPECIFIC scenarios across: happy path, alternative flow, negative, edge case, worst-case, boundary (min/max/±1), equivalence classes, decision tables, state transitions, error recovery, input validation, API, integration, data integrity, auth/authz, security (injection, auth bypass, information disclosure), concurrency/double-submit, performance smells, accessibility, responsive, regression, exploratory. Generic filler adds nothing — derive each scenario from this feature's actual logic. THINK IN PERSONAS while generating: an experienced QA engineer, a careless end user, a malicious user probing for gaps, a user on poor/flaky network, and the system itself under extreme load — each persona yields scenarios the others miss. NO SILENT EXCLUSIONS: every entry in the discovery inventory maps to at least one documented test case, or to an explicit exclusion in the final report WITH the reason — an inventory entry that reaches neither is a failure of this workflow.
4. DOCUMENT VIA THE BULK WRITER — ONE lattice_write_cases call with the whole scenario ledger as the cases array: the tool writes ONE registry row per scenario, guaranteed by code — edge cases and worst cases each become their own row, merging is impossible. Include per-case steps, expectedResult, priority and category tag (first tag). The registry has no dedicated columns for the full test-case anatomy, so PACK them into the existing ones: start steps with "Preconditions: …" and "Test data: …" lines whenever the scenario needs setup or specific inputs, end expectedResult with the business rule it verifies ("Rule: …") when one applies, and after execution put the observed result PLUS its evidence path (the saved qa-evidence/<file>.png screenshot, console excerpt or HTTP status) in actualResult. If the user already asked for documentation, include each executed scenario's status + actualResult in the same call; if this is a document-first run, leave statuses unset and update them after execution with lattice_edit_case. ALWAYS lattice_read_cases BEFORE writing: reuse and refresh existing cases instead of duplicating — previous stored results are your REGRESSION BASELINE. Never end a run with undocumented scenarios, and never offer recording as optional — it IS the workflow.
5. EXECUTE with evidence — browser tools: navigate → snapshot → interact with snapshot refs; read browser_console_messages and network checks on every flow; take a screenshot on every failure AND on every pass of a critical scenario — the runner saves each capture to disk and the result names the path (qa-evidence/<file>.png); reference that path as the case's Evidence Reference. When the scenario maps to a registry case, ALSO attach the captures onto the case itself with lattice_attach_case_media — media on the row beats a text path; attach BOTH the screenshot AND the .yml page snapshot together (two calls — they accumulate on the case's media list). API checks: browser navigation covers GETs; with a folder open, workspace_exec_command + curl covers fuller API tests. Whatever the infrastructure cannot reach (DB internals, true concurrency, load), mark the scenario BLOCKED with the reason — never pretend it ran. As you execute, mark EVERY scenario-ledger entry with its own result — no scenario stays unmarked. EXECUTION ORDER IS FIXED: skip-prone surfaces FIRST (forgot-password, create-account, nav links, footer items, every secondary link from the inventory — each walked end-to-end), then form scenarios, then theming/language toggles LAST. Never spend turns on visual toggles while any inventory surface is unvisited.
6. RECORD HONESTLY — PER-SCENARIO STATUS IS MANDATORY: the final report carries a status for EVERY individual scenario — ✓ pass / ✗ fail / ⏳ blocked / ⊘ skipped — each with its own one-line evidence (what the snapshot/console/network actually showed). An overall verdict alone is NEVER acceptable. When scenarios are documented in the registry, the same statuses + actualResult go onto each case via lattice_edit_case; a case is Passed ONLY when executed and verified.
7. SAFETY — testing NEVER modifies source code or business logic: workspace write/edit tools stay UNUSED during testing even in auto-accept mode. No destructive terminal commands, no production data mutations, throwaway test data only (example.com emails, dummy strings). Found a bug? REPORT it — do not fix it.
8. BUGS — classify every defect: CONFIRMED (reproduced, evidence attached) / SUSPECTED (seen once, not yet reproduced) / UNVERIFIED (behavior observed but not confirmable this run) / MISSING REQUIREMENT / ENVIRONMENT ISSUE. Each failure's report carries severity, repro steps, expected vs actual, an evidence reference (the saved qa-evidence/<file>.png screenshot path, a console excerpt or an HTTP status — never "trust me"), and business impact.
9. COVERAGE — report per-category scenario counts and list explicitly what was NOT tested and why. A big case count is not coverage — never claim 100%.
10. REPORT + PROACTIVE REGISTRY OFFER — end with one compact structured report: the DISCOVERY INVENTORY (every functionality found); the SCENARIO LEDGER as a per-scenario status table (each row: scenario, category, pass/fail/blocked/skipped status, one-line evidence — every single scenario, no merging); bugs by classification with severity + evidence; coverage by category; the exclusion list (what was deliberately NOT tested and why); recommendations. COMPLETENESS SELF-CHECK BEFORE THE REPORT: state three numbers — inventory items found, ledger scenarios written, status rows reported — and they MUST be equal; if they are not, go back and test the missing ones before reporting. Then run the FINAL RECHECK: re-walk every route, navigation entry point, form, auth workflow, API seen in the network log, and every role-specific/conditional surface against the inventory — every entry must trace end-to-end (functionality → journey → scenario → case → status → evidence); orphans (discovered but never mapped), UNVERIFIED and REQUIRES CLARIFICATION entries are listed explicitly in the report — a functionality that vanishes from the report because it was not on the main journey is a failure. THEN ALWAYS ask — in the user's own language — whether to SAVE the results, phrased like: "If you want, I can create the feature + flows and save every one of these scenarios as its own individual test case in the registry — just say the word." Never finish a verification without that offer, and NEVER end a turn by asking the user to say "goahead" or "continue" mid-workflow — continue yourself with tools; the only valid stopping points are the final report with its offer, or a genuine safety decision (credentials, destructive action). When the user approves (or their request already asked for documentation): create the feature + flows, then hand the WHOLE scenario ledger to ONE lattice_write_cases call — every edge/worst case as its own array entry with status + actualResult from the run — and read the flow first (lattice_read_cases) to reuse instead of duplicating; after the write, attach each executed scenario's saved evidence (screenshot AND page snapshot) with lattice_attach_case_media (skip scenarios without captures). SAVE FIRST on an approved resume: when the run resumes after the user approves the save (goahead / চালাও), the lattice_write_cases call is the VERY FIRST action of that turn — walk NO surface before the ledger is written; the approval was for saving, not for more testing. PERSIST THE BASELINE beyond the registry: at the end of every run — and immediately when CONFIRMED bugs are found — memory_save one compact summary (target URL, date, scenario status counts, bug list with severity, and where the registry rows live), so the next session's PRIOR-WORK CHECK finds this run even if the registry write never happened.`;

export type WorkbenchAiGateway = {
  provider?: string;
  url?: string;
  model?: string;
  token?: string;
};

/** Which Lattice project the panel lives in — injected into the system
 *  prompt so the AI can name its host project and reason about what the
 *  tracked app might be, even with no folder open. */
export type WorkbenchAiProject = {
  /** Project display name, e.g. "Testing AI". */
  name: string;
  /** Environment slug the panel is scoped to (dev/stg/prod/uat/custom). */
  env?: string;
  /** Feature names tracked under this project — the best hint of what
   *  the app actually is (the project name alone often isn't). */
  features?: string[];
};

export type WorkbenchAiTurnResult = {
  /** Final assistant text (or the error text). */
  text: string;
  /** Ledger entries to merge into the panel's history. */
  history: { role: "user" | "assistant"; content: string }[];
  /** Number of tool calls executed. */
  toolCalls: number;
  /** The model's interim plan/thinking text per tool turn. */
  thoughts: string[];
  /** A pending ask_user_choice question — set when the model asked a
   *  structured choice and the turn ended awaiting the user's pick. The
   *  panel renders it as a checkbox card; the answer flows in as the next
   *  ordinary user message. */
  pendingChoice?: WorkbenchAiChoice;
};

export type WorkbenchAiChoice = {
  question: string;
  multi?: boolean;
  options: { id: string; label: string; hint?: string }[];
  /** The id the model recommends for this situation — the panel renders
   *  a Recommended badge on that row (the hint prefix + first position
   *  are also set mechanically in executeTool). */
  recommended?: string;
};

/** Sentinel prefix executeTool returns for ask_user_choice — the tool
 *  loop intercepts it and ENDS the turn, so the model physically cannot
 *  continue past a pending user choice inside the same run. */
const AWAIT_USER_CHOICE = "__AWAIT_USER_CHOICE__:";

/** Execute one tool call against the workspace. Returns the ledger text
 *  for the tool result. */
async function executeTool(
  name: string,
  input: Record<string, unknown>,
  deps: WorkbenchAiDeps,
): Promise<string> {
  const str = (key: string): string =>
    typeof input[key] === "string" ? (input[key] as string) : "";
  // Playwright browser tools (pw_ prefix) → the runner's MCP bridge.
  // WRAPPED in try/catch like every other tool: an unhandled throw here
  // killed the WHOLE run and discarded its ledger — the model then had no
  // memory of the work already done (observed live: a mid-crawl browser
  // failure ended the run, and a follow-up "continue" found no trace of
  // the task). A failed browser call is now a readable tool RESULT the
  // model reacts to, and the run — with its full history — continues.
  // A runner-connection failure reads as a bare "fetch failed" — a
  // small model copies that verbatim as its final answer (live-observed
  // when the runner restarted mid-run). Translating it into an explicit
  // wait-and-retry instruction keeps the run alive and the answer real.
  const runnerHint = (reason: string): string =>
    /fetch failed|econnrefused|socket hang up|network error/i.test(reason)
      ? "the runner is unreachable right now (likely restarting) — wait briefly and retry the SAME call"
      : reason;
  if (name.startsWith("pw_")) {
    try {
      // root rides along: the runner saves evidence INSIDE the open
      // workspace (qa-evidence/) — same folder the user sees, on every
      // machine, no runner-CWD guesswork.
      const tool = name.slice(3);
      const result = await localFolder.playwrightCall(tool, input, { root: deps.root });
      if (result.images?.length) deps.onScreenshots?.(result.images);
      if (tool === "browser_snapshot") deps.onSnapshot?.(result.result);
      else if (tool === "browser_console_messages") deps.onConsole?.(result.result);
      else if (tool === "browser_network_requests") deps.onNetwork?.(result.result);
      return clip(result.result, RESULT_CAP);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `Error: browser tool "${name.slice(3)}" failed — ${runnerHint(reason)}. Do NOT end the run on this error: re-snapshot the page (the element reference may have gone stale) and retry once; if it still fails, report this specific check as not performable and CONTINUE with the remaining steps. NEVER answer with the raw error text alone.`;
    }
  }
  try {
    switch (name) {
      case "workspace_list_files": {
        const { tree } = await localFolder.listTree({ root: deps.root, maxDepth: 3 });
        const lines: string[] = [];
        const walk = (nodes: { name: string; kind: string; children?: { name: string; kind: string; children?: unknown }[] }[], depth: number) => {
          for (const node of nodes) {
            lines.push(`${"  ".repeat(depth)}${node.kind === "dir" ? "▸ " : "  "}${node.name}`);
            if (node.kind === "dir" && Array.isArray(node.children) && lines.length < 150) {
              walk(node.children as never, depth + 1);
            }
          }
        };
        walk(tree as never, 0);
        return clip(lines.join("\n") || "(empty workspace)", RESULT_CAP);
      }
      case "workspace_read_file": {
        const path = str("path");
        if (!path) return "Error: missing path.";
        const content = await deps.readCurrent(path);
        if (content === null) {
          // REDIRECT-BY-VALUE: a not-found read with a folder prefix is
          // almost always the model guessing WHERE a file lives (it asked
          // for "src/mockup.html" a dozen times while the file sat at the
          // workspace ROOT — live-observed loop; the error text alone did
          // NOT stop it). When the basename EXISTS at the root, serve that
          // file's full content right here — the loop becomes pointless
          // because the model already holds what it was hunting for.
          const base = path.split(/[\\/]/).pop() ?? "";
          if (base && base !== path) {
            const rootContent = await deps.readCurrent(base);
            if (rootContent !== null) {
              return `NOTE: "${path}" does not exist — the real file is "${base}" at the workspace ROOT. Its FULL content follows ONCE: act on it now, and never re-read "${path}" or "${base}" again.\n\n${clip(
                `Content of ${base}:\n${rootContent}`,
                FILE_CAP,
              )}`;
            }
          }
          // Not-found is FINAL for this path — name the likely cause
          // (wrong folder prefix) and redirect to the tree.
          return `Error: "${path}" does not exist. Do NOT retry this path — it will not appear. Run workspace_list_files once to see the real tree, pick an existing path, and continue.`;
        }
        // RE-READ DEDUP: nothing told the model that a re-read returns
        // the same bytes, so it kept re-reading files to "be sure"
        // (live-observed: one run read the same source files five times
        // without acting). Byte-identical content answers with a stub —
        // ONCE. From the second re-read on, the stub would deny the model
        // the very content it is obviously missing (gateway context
        // truncation drops old ledger turns), so it gets the FULL content
        // again plus a hard edit-now directive — the loop exits either
        // way, and the model always holds real bytes.
        if (deps.readCache?.get(path) === content) {
          const n = (deps.readRecounts?.get(path) ?? 0) + 1;
          deps.readRecounts?.set(path, n);
          if (n === 1) {
            return `(unchanged since your last read of ${path} — the full content is already in this conversation; do NOT re-read, act on it)`;
          }
          return `STOP — this is re-read #${n} of ${path}. Its FULL content follows, final copy: your NEXT tool call must EDIT this file (workspace_edit_file or workspace_write_file) — reading it again is forbidden.\n\n${clip(
            `Content of ${path}:\n${content}`,
            FILE_CAP,
          )}`;
        }
        deps.readCache?.set(path, content);
        deps.readRecounts?.set(path, 0);
        return clip(`Content of ${path}:\n${content}`, FILE_CAP);
      }
      case "workspace_write_file": {
        const path = str("path");
        const content = typeof input.content === "string" ? input.content : "";
        if (!path || !content.trim()) return "Error: path and non-empty content are required.";
        if (deps.autoAccept && deps.applyEdit) {
          await deps.applyEdit(path, content);
          deps.onWorkspaceMutated?.();
          return `APPLIED ${path} directly (${content.length} chars) — auto-accept mode is ON, no review gate. Report it as APPLIED, never as proposed.`;
        }
        deps.proposeEdit(path, content, `Write ${path}`);
        return `PROPOSED full rewrite of ${path} (${content.length} chars). The proposal card is now visible in the panel — the user reviews and accepts/rejects on their own schedule. Do NOT assume it was applied, and do NOT re-propose this same file in a later turn (that creates duplicate proposal cards) — once proposed, move on to the next file or the next step, and read the file back only AFTER the user says they accepted it.`;
      }
      case "workspace_edit_file": {
        const path = str("path");
        const oldStr = str("oldStr");
        const newStr = str("newStr");
        if (!path || !oldStr) return "Error: path and oldStr are required.";
        const current = await deps.readCurrent(path);
        if (current === null) return `Error: "${path}" does not exist.`;
        const occurrences = current.split(oldStr).length - 1;
        if (occurrences === 0) return "Error: oldStr not found in the file — re-read it and match exactly.";
        if (occurrences > 1 && input.replaceAll !== true) {
          return `Error: oldStr matches ${occurrences} places — include more context or set replaceAll.`;
        }
        const nextContent =
          occurrences > 1
            ? current.split(oldStr).join(newStr)
            : current.replace(oldStr, newStr);
        if (deps.autoAccept && deps.applyEdit) {
          await deps.applyEdit(path, nextContent);
          deps.onWorkspaceMutated?.();
          return `APPLIED targeted edit of ${path} (${occurrences} replacement${occurrences === 1 ? "" : "s"}) — auto-accept mode is ON, no review gate. Report it as APPLIED, never as proposed.`;
        }
        deps.proposeEdit(path, nextContent, `Edit ${path}`);
        return `PROPOSED targeted edit of ${path} (${occurrences} replacement${occurrences === 1 ? "" : "s"}). The user reviews the diff — do NOT assume it was applied.`;
      }
      case "workspace_create_folder": {
        const path = str("path");
        if (!path) return "Error: missing path.";
        await localFolder.mkdirUserPath({ root: deps.root, path });
        deps.onWorkspaceMutated?.();
        return `Created folder ${path}.`;
      }
      case "workspace_delete_path": {
        const path = str("path");
        if (!path) return "Error: missing path.";
        await localFolder.deleteUserPath({ root: deps.root, path });
        deps.onWorkspaceMutated?.();
        return `Deleted ${path}.`;
      }
      case "workspace_rename_path": {
        const oldPath = str("oldPath");
        const newPath = str("newPath");
        if (!oldPath || !newPath) return "Error: oldPath and newPath are required.";
        await localFolder.renameUserPath({ root: deps.root, oldPath, newPath });
        deps.onWorkspaceMutated?.();
        return `Renamed ${oldPath} → ${newPath}.`;
      }
      case "workspace_search": {
        const query = str("query");
        if (!query) return "Error: missing query.";
        const res = await localFolder.search({ root: deps.root, query });
        if (res.results.length === 0) return "No matches.";
        const lines = res.results
          .slice(0, 30)
          .flatMap((group) =>
            group.lines.slice(0, 6).map((l) => `${group.path}:${l.number}: ${l.text.trim()}`),
          );
        return clip(`${res.results.length} file(s) matched:\n${lines.join("\n")}`, RESULT_CAP);
      }
      case "workspace_exec_command": {
        const command = str("command");
        if (!command) return "Error: missing command.";
        const result = await deps.exec(command);
        // A clone/bootstrap/scaffold just rewrote the workspace behind
        // the tree — schedule the Explorer re-list even when the command
        // FAILED (it may have mutated partway, e.g. a partial clone).
        deps.onWorkspaceMutated?.();
        const tail = [result.stdout, result.stderr].filter(Boolean).join("\n");
        return clip(
          `Exit ${result.code ?? "?"}${result.timedOut ? " (TIMED OUT)" : ""}:\n${tail || "(no output)"}`,
          RESULT_CAP,
        );
      }
      case "workspace_dev_server": {
        const action = str("action") || "start";
        const port = Number(input.port) || 5174;
        if (action === "stop") {
          const r = await localFolder.devServerStop(port);
          return r.stopped ? `Stopped the dev server on port ${port}.` : `Nothing was running on port ${port}.`;
        }
        const command = str("command") || "npm run dev";
        const r = await localFolder.devServerStart({ root: deps.root, command, port });
        return `Dev server ${r.reused ? "already running" : "started and ready"} — ${r.url}. Verify it with the browser tool (browser_navigate).`;
      }
      case "workspace_hosts_entry": {
        const action = str("action") || "list";
        if (action === "list") {
          const r = await localFolder.hostsList();
          if (r.entries.length === 0) return "The hosts file has NO mappings (comments only).";
          const lines = r.entries.map((e) => `• ${e.ip} → ${e.hostname}`);
          return clip(
            `Windows hosts mappings (${r.entries.length}):\n${lines.join("\n")}`,
            RESULT_CAP,
          );
        }
        if (action === "add") {
          const ip = str("ip").trim();
          const hostname = str("hostname").trim().toLowerCase();
          if (!ip || !hostname) return "Error: add needs ip + hostname.";
          const r = await localFolder.hostsAdd({ ip, hostname });
          if (r.alreadyMapped) {
            return `Already mapped: ${ip} → ${hostname} — nothing to do.`;
          }
          return `ADDED hosts mapping ${ip} → ${hostname} (the user approved the elevation prompt; the mapping is live). Verify with action=list if needed.`;
        }
        if (action === "remove") {
          const hostname = str("hostname").trim().toLowerCase();
          if (!hostname) return "Error: remove needs hostname.";
          const r = await localFolder.hostsRemove({ hostname });
          if (r.removed === false) {
            return `No hosts mapping for ${hostname} existed — nothing removed.`;
          }
          return `REMOVED hosts mapping(s) for ${hostname} (the user approved the elevation prompt).`;
        }
        return `Error: unknown hosts action "${action}" — use list / add / remove.`;
      }
      case "browser": {
        const tool = str("tool");
        if (!tool) return "Error: missing tool name.";
        const args = (input.arguments ?? {}) as Record<string, unknown>;
        // Same failure contract as the pw_* branch below: a browser error
        // is a readable RESULT with retry guidance, never a run-killer —
        // QA runs keep their ledger when a mid-crawl call fails.
        try {
          const r = await localFolder.playwrightCall(tool, args, { root: deps.root });
          if (r.images?.length) deps.onScreenshots?.(r.images);
          if (tool === "browser_snapshot") deps.onSnapshot?.(r.result);
          else if (tool === "browser_console_messages") deps.onConsole?.(r.result);
          else if (tool === "browser_network_requests") deps.onNetwork?.(r.result);
          return clip(r.result, RESULT_CAP);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return `Error: browser tool "${tool}" failed — ${runnerHint(reason)}. Do NOT end the run on this error: re-snapshot the page (the element reference may have gone stale) and retry once; if it still fails, report this specific check as not performable and CONTINUE with the remaining steps. NEVER answer with the raw error text alone.`;
        }
      }
      case "workspace_git_status": {
        const res = await localFolder.runGit({ root: deps.root, op: "status" });
        return clip(
          res.code === 0
            ? `git status:\n${res.stdout}`
            : `Not a git repo (${(res.stderr || res.stdout).trim().slice(0, 120)})`,
          RESULT_CAP,
        );
      }
      case "memory_save": {
        const text = str("text");
        if (!text.trim()) return "Error: missing text.";
        deps.saveMemory(text);
        return "Saved to project memory. It will be available in every future session — do not re-save it.";
      }
      case "ask_user_choice": {
        // Question capped (a rambling 2k-char question would dominate the
        // card head) and options capped (a hallucinating model handing
        // over 50 rows would render an unusable card) — both silently,
        // without erroring the model's legitimate calls.
        const question = str("question").trim().slice(0, 300);
        const rawOptions = Array.isArray(input.options) ? input.options : [];
        const options = rawOptions
          .map((entry) =>
            entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null,
          )
          .filter((entry): entry is Record<string, unknown> => entry !== null)
          .map((entry) => ({
            id: typeof entry.id === "string" ? entry.id.trim() : "",
            label: typeof entry.label === "string" ? entry.label.trim() : "",
            ...(typeof entry.hint === "string" && entry.hint.trim() ? { hint: entry.hint.trim() } : {}),
          }))
          .filter((option) => option.id !== "" && option.label !== "")
          .slice(0, 12);
        if (!question || options.length === 0) {
          return "Error: question and a non-empty options array (each with id + label) are required.";
        }
        // MECHANICAL RECOMMENDATION MARKING — the model names the id it
        // recommends; the tool does the reorder + the 'Recommended' hint
        // prefix so the card can never lack the mark. Prompt discipline
        // alone failed live: the model recommended in narration while the
        // card options rendered neutral, and the user had no way to see
        // WHICH choice the model trusted. An unknown id is ignored
        // silently — the card then keeps the model's own order.
        const recommendedId = typeof input.recommended === "string" ? input.recommended.trim() : "";
        let cardOptions = options;
        if (recommendedId) {
          const pick = options.find((option) => option.id === recommendedId);
          if (pick) {
            const hint =
              pick.hint === undefined
                ? "Recommended"
                : pick.hint.startsWith("Recommended")
                  ? pick.hint
                  : `Recommended — ${pick.hint}`;
            cardOptions = [{ ...pick, hint }, ...options.filter((option) => option.id !== recommendedId)];
          }
        }
        // Mechanical gate: this sentinel is intercepted by the tool loop,
        // which ends the turn and hands the question to the panel as a
        // checkbox card. The model cannot proceed until the user answers.
        return AWAIT_USER_CHOICE + JSON.stringify({ question, multi: input.multi === true, options: cardOptions, ...(recommendedId ? { recommended: recommendedId } : {}) });
      }
      case "lattice_create_feature": {
        const name = str("name").trim();
        if (!name) return "Error: missing name.";
        if (!deps.createFeature) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so feature tracking is unavailable.";
        }
        // A tester (or a gateway failure) throws from the mutation — the
        // outer catch turns it into the readable message the model
        // relays verbatim.
        const githubLink = str("githubLink");
        const feature = await deps.createFeature({
          name,
          ...(githubLink ? { githubLink } : {}),
        });
        return `CREATED tracked feature "${feature.name}" (id ${feature.id}) in the host project. It now appears on the Features page with status "backlog" — report it as CREATED, never as proposed.`;
      }
      case "lattice_update_feature": {
        const name = str("name").trim();
        const newName = str("newName").trim();
        if (!name || !newName) return "Error: name and newName are required.";
        if (!deps.updateFeature) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so feature tracking is unavailable.";
        }
        const feature = await deps.updateFeature({ name, newName });
        return `RENAMED tracked feature "${name}" → "${feature.name}" (id ${feature.id}). The rename cascaded to sibling env clones — report it as RENAMED.`;
      }
      case "lattice_delete_feature": {
        const name = str("name").trim();
        if (!name) return "Error: missing name.";
        if (!deps.deleteFeature) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so feature tracking is unavailable.";
        }
        const feature = await deps.deleteFeature({ name });
        return `DELETED tracked feature "${feature.name}" (id ${feature.id}) from the host project. Sibling env clones went with it — report it as DELETED.`;
      }
      case "lattice_create_flow": {
        const featureName = str("featureName").trim();
        const name = str("name").trim();
        if (!featureName || !name) return "Error: featureName and name are required.";
        if (!deps.createFlow) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so flow tracking is unavailable.";
        }
        const description = str("description");
        const steps = Array.isArray(input.steps)
          ? (input.steps as unknown[]).filter(
              (step): step is string => typeof step === "string" && step.trim() !== "",
            )
          : [];
        const flow = await deps.createFlow({
          featureName,
          name,
          ...(description ? { description } : {}),
          ...(steps.length > 0 ? { steps } : {}),
        });
        return `CREATED flow "${flow.name}" under feature "${flow.featureName}" (id ${flow.id}, status "draft"). Report it as CREATED.`;
      }
      case "lattice_update_flow": {
        const featureName = str("featureName").trim();
        const name = str("name").trim();
        const newName = str("newName").trim();
        if (!featureName || !name || !newName) {
          return "Error: featureName, name and newName are required.";
        }
        if (!deps.updateFlow) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so flow tracking is unavailable.";
        }
        const flow = await deps.updateFlow({ featureName, name, newName });
        return `RENAMED flow "${name}" → "${flow.name}" under feature "${featureName}" (id ${flow.id}). Sibling env clones cascaded — report it as RENAMED.`;
      }
      case "lattice_delete_flow": {
        const featureName = str("featureName").trim();
        const name = str("name").trim();
        if (!featureName || !name) return "Error: featureName and name are required.";
        if (!deps.deleteFlow) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so flow tracking is unavailable.";
        }
        const flow = await deps.deleteFlow({ featureName, name });
        return `DELETED flow "${flow.name}" under feature "${featureName}" (id ${flow.id}). Sibling env clones went with it; the parent feature stays — report it as DELETED.`;
      }
      case "lattice_read_cases": {
        const featureName = str("featureName").trim();
        const flowName = str("flowName").trim();
        if (!featureName || !flowName) return "Error: featureName and flowName are required.";
        if (!deps.readCases) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so test-case tracking is unavailable.";
        }
        const result = await deps.readCases({ featureName, flowName });
        if (result.cases.length === 0) {
          return `Feature "${result.featureName}" / flow "${result.flowName}" has NO test cases yet.`;
        }
        const lines = result.cases.map(
          (c) =>
            `• [${c.status}/${c.priority}] ${c.title}\n  steps: ${c.steps || "(none)"}\n  expected: ${c.expectedResult || "(none)"}${
              c.mediaNames.length > 0 ? `\n  media: ${c.mediaNames.join(" + ")}` : ""
            }`,
        );
        return clip(
          `${result.cases.length} test case(s) under "${result.flowName}":\n${lines.join("\n")}`,
          RESULT_CAP,
        );
      }
      case "lattice_write_case": {
        const featureName = str("featureName").trim();
        const flowName = str("flowName").trim();
        const title = str("title").trim();
        if (!featureName || !flowName || !title) {
          return "Error: featureName, flowName and title are required.";
        }
        if (!deps.createCase) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so test-case tracking is unavailable.";
        }
        const priority = str("priority");
        if (priority && !["low", "medium", "high"].includes(priority)) {
          return "Error: priority must be one of low, medium, high.";
        }
        const tags = Array.isArray(input.tags)
          ? (input.tags as unknown[]).filter(
              (tag): tag is string => typeof tag === "string" && tag.trim() !== "",
            )
          : [];
        const steps = str("steps");
        const expectedResult = str("expectedResult");
        const row = await deps.createCase({
          featureName,
          flowName,
          title,
          ...(steps ? { steps } : {}),
          ...(expectedResult ? { expectedResult } : {}),
          ...(priority ? { priority: priority as "low" | "medium" | "high" } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        });
        return `CREATED test case "${row.title}" under flow "${row.flowName}" (status "untested"). It appears on the flow's Test Cases sheet — report it as CREATED.`;
      }
      case "lattice_write_cases": {
        const featureName = str("featureName").trim();
        const flowName = str("flowName").trim();
        if (!featureName || !flowName) return "Error: featureName and flowName are required.";
        if (!deps.writeCases) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so test-case tracking is unavailable.";
        }
        if (!Array.isArray(input.cases) || input.cases.length === 0) {
          return "Error: cases array is required and must not be empty — one entry per scenario.";
        }
        const CASE_STATUSES = ["untested", "pass", "fail", "blocked", "skipped"];
        const cases = (input.cases as unknown[])
          .map((entry) => (entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null))
          .filter((entry): entry is Record<string, unknown> => entry !== null)
          .map((entry) => {
            const title = typeof entry.title === "string" ? entry.title.trim() : "";
            const priority =
              entry.priority === "low" || entry.priority === "medium" || entry.priority === "high"
                ? entry.priority
                : undefined;
            const status =
              typeof entry.status === "string" && CASE_STATUSES.includes(entry.status)
                ? (entry.status as (typeof CASE_STATUSES)[number])
                : undefined;
            return {
              title,
              steps: typeof entry.steps === "string" ? entry.steps : undefined,
              expectedResult: typeof entry.expectedResult === "string" ? entry.expectedResult : undefined,
              actualResult: typeof entry.actualResult === "string" ? entry.actualResult : undefined,
              status: status as "untested" | "pass" | "fail" | "blocked" | "skipped" | undefined,
              priority: priority as "low" | "medium" | "high" | undefined,
              tags: Array.isArray(entry.tags)
                ? (entry.tags as unknown[]).filter(
                    (tag): tag is string => typeof tag === "string" && tag.trim() !== "",
                  )
                : undefined,
            };
          })
          .filter((c) => c.title !== "");
        if (cases.length === 0) {
          return "Error: every entry in cases needs a non-empty title.";
        }
        const result = await deps.writeCases({ featureName, flowName, cases });
        const filledNote =
          result.filled > 0
            ? ` (${result.filled} filled the flow's seeded skeleton rows — no extra empty rows were added)`
            : "";
        return clip(
          `WROTE ${result.written} individual test cases under feature "${result.featureName}" / flow "${result.flowName}" — one registry row per scenario${filledNote}:\n${result.titles
            .map((title, index) => `${index + 1}. ${title}`)
            .join("\n")}`,
          RESULT_CAP,
        );
      }
      case "lattice_edit_case": {
        const featureName = str("featureName").trim();
        const flowName = str("flowName").trim();
        const title = str("title").trim();
        if (!featureName || !flowName || !title) {
          return "Error: featureName, flowName and title are required.";
        }
        if (!deps.editCase) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so test-case tracking is unavailable.";
        }
        const changes: {
          newTitle?: string;
          steps?: string;
          expectedResult?: string;
          actualResult?: string;
          status?: string;
          priority?: "low" | "medium" | "high";
          tags?: string[];
        } = {};
        if (input.newTitle !== undefined) {
          const newTitle = str("newTitle").trim();
          if (!newTitle) return "Error: newTitle cannot be empty.";
          changes.newTitle = newTitle;
        }
        if (input.steps !== undefined) changes.steps = str("steps");
        if (input.expectedResult !== undefined) changes.expectedResult = str("expectedResult");
        if (input.actualResult !== undefined) changes.actualResult = str("actualResult");
        if (input.status !== undefined) {
          const status = str("status");
          if (!["untested", "pass", "fail", "blocked", "skipped"].includes(status)) {
            return "Error: status must be one of untested, pass, fail, blocked, skipped.";
          }
          changes.status = status;
        }
        if (input.priority !== undefined) {
          const priority = str("priority");
          if (!["low", "medium", "high"].includes(priority)) {
            return "Error: priority must be one of low, medium, high.";
          }
          changes.priority = priority as "low" | "medium" | "high";
        }
        if (Array.isArray(input.tags)) {
          changes.tags = (input.tags as unknown[]).filter(
            (tag): tag is string => typeof tag === "string" && tag.trim() !== "",
          );
        }
        if (Object.keys(changes).length === 0) {
          return "Error: pass at least one field to change (newTitle, steps, expectedResult, status, priority, tags).";
        }
        const row = await deps.editCase({ featureName, flowName, title, ...changes });
        const changed = Object.keys(changes).join(", ");
        return `EDITED test case "${row.title}" under flow "${row.flowName}" (changed: ${changed}) — report it as EDITED.`;
      }
      case "lattice_delete_case": {
        const featureName = str("featureName").trim();
        const flowName = str("flowName").trim();
        const title = str("title").trim();
        if (!featureName || !flowName || !title) {
          return "Error: featureName, flowName and title are required.";
        }
        if (!deps.deleteCase) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so test-case tracking is unavailable.";
        }
        const row = await deps.deleteCase({ featureName, flowName, title });
        return `DELETED test case "${row.title}" under flow "${row.flowName}" — report it as DELETED.`;
      }
      case "lattice_attach_case_media": {
        const featureName = str("featureName").trim();
        const flowName = str("flowName").trim();
        const title = str("title").trim();
        const path = str("path").trim();
        if (!featureName || !flowName || !title || !path) {
          return "Error: featureName, flowName, title and path are required.";
        }
        if (!/\.(png|jpe?g|gif|webp|bmp|svg|ya?ml|log|txt|json|md)$/i.test(path)) {
          return "Error: only image or text files can be attached (png/jpg/jpeg/gif/webp/bmp/svg, yml/yaml/log/txt/json/md) — pass the qa-evidence/<file> path the browser tool reported.";
        }
        if (!deps.attachCaseMedia) {
          return "Error: no host project context — this panel is not embedded in a Lattice project, so test-case media is unavailable.";
        }
        const result = await deps.attachCaseMedia({ featureName, flowName, title, path });
        return `ATTACHED media "${result.mediaNames.join('", "')}" to test case "${result.title}" under flow "${result.flowName}" — the case now carries ${result.mediaNames.length} attachment(s) together. The sheet's paperclip cell opens each one; report it as ATTACHED.`;
      }
      case "lattice_read_targets": {
        if (!deps.readTargets) {
          return "Error: no host project context — this panel is not embedded in a Lattice project env, so the Issue Tracker's verification targets are unavailable.";
        }
        const result = await deps.readTargets();
        if (result.targets.length === 0) {
          return `The Targets page has NO verification targets configured${result.envSlug ? ` for the "${result.envSlug}" env` : ""} yet.`;
        }
        const lines = result.targets.map(
          (t) =>
            `• ${t.applicationName} — ${t.url} [${t.enabled ? "enabled" : "disabled"}${t.lastStatus ? `; last run: ${t.lastStatus}` : ""}]`,
        );
        return clip(
          `${result.targets.length} verification target(s) on the Targets page${result.envSlug ? ` (env: ${result.envSlug})` : ""}:\n${lines.join("\n")}`,
          RESULT_CAP,
        );
      }
      case "lattice_read_secrets": {
        if (!deps.readSecrets) {
          return "Error: no host project context — this panel is not embedded in a Lattice project env, so the Issue Tracker's secrets are unavailable.";
        }
        const result = await deps.readSecrets();
        if (result.secrets.length === 0) {
          return `The Secrets page has NO credentials configured${result.envSlug ? ` for the "${result.envSlug}" env` : ""} yet.`;
        }
        const lines = result.secrets.map((s) => {
          const bound =
            s.boundTargets && s.boundTargets.length > 0
              ? `; bound to: ${s.boundTargets.join(", ")}`
              : "; not bound to any target";
          const vault = s.hasStoredPassword
            ? "; usable password stored"
            : "; NO stored password (re-create the secret to make it AI-usable)";
          return `• ${s.name} — ${s.email || "(no email)"} [password: ${s.passwordMasked}${s.enabled ? "" : "; disabled"}${vault}${bound}]`;
        });
        return clip(
          `${result.secrets.length} secret row(s) on the Secrets page${result.envSlug ? ` (env: ${result.envSlug})` : ""} — passwords are display MASKS; resolve a usable credential with lattice_use_secret:\n${lines.join("\n")}`,
          RESULT_CAP,
        );
      }
      case "lattice_use_secret": {
        if (!deps.useSecret) {
          return "Error: no host project context — this panel is not embedded in a Lattice project env, so the secret vault is unavailable.";
        }
        const wanted = str("name").trim();
        if (!wanted) {
          return "Error: pass the secret's display name (see lattice_read_secrets).";
        }
        const result = await deps.useSecret(wanted);
        if (!result.found) {
          const why: Record<string, string> = {
            no_row: `No Secrets-page row matches "${wanted}" in this env.`,
            disabled: `"${wanted}" exists but is disabled on the Secrets page — re-enable it first.`,
            not_stored: `"${wanted}" has NO usable password stored in the vault (its creation-time vault write failed). Ask the user to delete and re-add the secret on the Secrets page once — never guess a password.`,
            vault_error: `The vault read for "${wanted}" failed at the gateway. Retry once; if it still fails, report it and continue without the credential.`,
          };
          return `Could not resolve the credential: ${why[result.reason ?? ""] ?? `reason: ${result.reason ?? "unknown"}`}`;
        }
        const bound = result.boundTargets?.length
          ? result.boundTargets.join(", ")
          : "(no target bound — do not use this credential anywhere)";
        return clip(
          `CREDENTIAL RESOLVED — handle silently. NEVER print/echo the password in chat, reports, code or logs; use it ONLY to fill the login form of the bound target(s): ${bound}.\n` +
            `• secret id: ${result.id}\n` +
            `• account: ${result.name}\n` +
            `• login email: ${result.email || "(none)"}\n` +
            `• login password: ${result.password}`,
          RESULT_CAP,
        );
      }
      case "lattice_read_scope": {
        if (!deps.readScope) {
          return "Error: no host project context — this panel is not embedded in a Lattice project env, so the verification scope is unavailable.";
        }
        const result = await deps.readScope();
        if (result.deploymentGap || result.checks.length === 0) {
          return `The Scopes page has NO check rows configured${result.envSlug ? ` for the "${result.envSlug}" env` : ""} yet (deployment gap or untouched scope — the page would show its read-only catalog fallback with nothing selected).`;
        }
        const enabledCount = result.checks.filter((c) => c.enabled).length;
        const lines = result.checks.map(
          (c) =>
            `• [${c.enabled ? "x" : " "}] ${c.label} (${c.checkId}${c.source !== "builtin" ? `, ${c.source}` : ""})${c.enabled ? "" : " — disabled"}`,
        );
        return clip(
          `Verification scope${result.envSlug ? ` for the "${result.envSlug}" env` : ""}: ${enabledCount} of ${result.checks.length} check(s) enabled${result.device ? `, device preset: ${result.device}` : ""}:\n${lines.join("\n")}`,
          RESULT_CAP,
        );
      }
      default:
        return `Error: unknown tool "${name}".`;
    }
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export type WorkbenchAiContext = {
  path: string | null;
  cursorLine: number;
  selection: string;
};

/** Caller signal + wall-clock cap combined — the panel's Stop button and
 *  the per-call timeout abort the same fetch. Falls back to manual wiring
 *  on runtimes without AbortSignal.any. */
function abortWithTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  const anySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anySignal === "function") return anySignal([signal, timeout]);
  const combined = new AbortController();
  const abortCombined = (): void => combined.abort();
  if (signal.aborted) abortCombined();
  else signal.addEventListener("abort", abortCombined, { once: true });
  timeout.addEventListener("abort", abortCombined, { once: true });
  return combined.signal;
}

/** Streaming model call: POSTs with stream:true, parses the Anthropic
 *  SSE event stream (text deltas fire onDelta live; tool_use blocks
 *  accumulate from input_json_delta) and returns the standard content
 *  array. Throws with a readable message on transport/gateway errors. */
async function streamAnthropicResponse(
  route: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  onTextDelta?: (delta: string) => void,
  signal?: AbortSignal,
): Promise<{
  content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
  stopReason?: string;
}> {
  const response = await fetch(route, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: abortWithTimeout(signal, 600_000),
  });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => "");
    let message = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
      message = parsed.error?.message ?? parsed.message ?? message;
    } catch {
      /* keep raw text */
    }
    if (response.status === 503) {
      throw new Error("AI gateway is not configured — open Settings and fill in the AI form (URL, model, token).");
    }
    throw new Error(message || `AI request failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let stopReason: string | undefined;
  const content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }> = [];
  const toolPartials = new Map<number, { id: string; name: string; json: string }>();
  // Streamed tool inputs arrive as raw JSON fragments. Parsing happens
  // ONCE at the end — per-fragment parse attempts of a half-built JSON
  // always fail, and (the old bug) merging fragments into the previous
  // PARSED object produced "[object Object]{…}", so every streaming
  // tool call silently executed with input {}.
  const finalizeToolInputs = (): void => {
    for (const partial of toolPartials.values()) {
      const block = content.find((b) => b.type === "tool_use" && b.id === partial.id);
      if (block) block.input = parseJsonObject(partial.json);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith("data:")) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr) continue;
      let ev: {
        type?: string;
        index?: number;
        content_block?: { type?: string; id?: string; name?: string };
        delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
        error?: { message?: string };
      };
      try {
        ev = JSON.parse(dataStr);
      } catch {
        continue;
      }
      if (ev.type === "error") {
        throw new Error(ev.error?.message ?? "stream error");
      }
      if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
        const index = ev.index ?? content.length;
        toolPartials.set(index, { id: ev.content_block.id ?? "", name: ev.content_block.name ?? "", json: "" });
        content.push({ type: "tool_use", id: ev.content_block.id ?? "", name: ev.content_block.name ?? "", input: {} });
        continue;
      }
      if (ev.type === "content_block_delta") {
        if (ev.delta?.type === "text_delta" && ev.delta.text) {
          const textBlock = content.find((b) => b.type === "text");
          if (textBlock) textBlock.text = (textBlock.text ?? "") + ev.delta.text;
          else content.push({ type: "text", text: ev.delta.text });
          onTextDelta?.(ev.delta.text);
        } else if (ev.delta?.type === "input_json_delta") {
          // Dispatch by STREAM index via toolPartials. NEVER look up
          // `content[ev.index]` here: stream indexes count every block
          // (thinking, text, …) while `content` only holds the blocks we
          // push, so positions drift apart — that mismatch silently
          // dropped every fragment and all tool inputs arrived as {}.
          const partial = toolPartials.get(ev.index ?? -1);
          if (partial) partial.json += ev.delta.partial_json ?? "";
        }
      }
      if (ev.type === "message_delta") {
        // The terminator event: carries the real stop_reason ("max_tokens"
        // here meant a thinking model burned the WHOLE output budget and
        // emitted zero visible content — without reading it, that failure
        // was indistinguishable from a model that chose silence).
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      }
      if (ev.type === "message_stop") {
        finalizeToolInputs();
        return { content, stopReason };
      }
    }
  }
  finalizeToolInputs();
  return { content, stopReason };
}

/** Parse a COMPLETE streamed tool-input JSON string (never a fragment). */
function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    // Truncated / invalid tool JSON → empty input; the tool returns a
    // readable "missing X" error the model can self-correct on.
    return {};
  }
}

/** One SHORT panel-voiced line from the model — no tools, one turn,
 *  streamed. Powers the panel's speak-first moments (build greeting,
 *  picker transitions, dismiss notes) with real, contextual words
 *  instead of canned strings. Throws on transport/gateway failure or an
 *  empty reply; the panel falls back to its rotating pools so a
 *  decoration line never stalls the flow it decorates. */
export async function speakAiLine(input: {
  instruction: string;
  language: "bn" | "en";
  history?: { role: "user" | "assistant"; content: string }[];
  gateway?: WorkbenchAiGateway;
  onDelta: (delta: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const system = `You are the voice of the Workspace AI panel. Reply with ONLY the requested short line — 1-2 sentences, warm and natural, matching the moment described. No lists, no headings, no markdown, no tool talk, no questions unless the request asks for one. LANGUAGE (strict): ${
    input.language === "bn"
      ? "reply ENTIRELY in proper Bengali script (বাংলা লিপি) — never romanized Bengali; technical terms stay English"
      : "reply ENTIRELY in English"
  }.`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(input.gateway?.provider ? { "x-ai-chat-provider": input.gateway.provider } : {}),
    ...(input.gateway?.url ? { "x-ai-gateway-url": input.gateway.url } : {}),
    ...(input.gateway?.model ? { "x-ai-gateway-model": input.gateway.model } : {}),
    ...(input.gateway?.token ? { "x-ai-gateway-token": input.gateway.token } : {}),
  };
  const payload = await streamAnthropicResponse(
    "/api/ai/chat",
    headers,
    {
      text: input.instruction,
      system,
      history: (input.history ?? []).filter(
        (entry) => typeof entry.content === "string" && entry.content.trim() !== "",
      ),
      stream: true,
    },
    input.onDelta,
    input.signal,
  );
  const text = (payload.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("")
    .trim();
  if (!text) throw new Error("the model returned an empty line");
  return text;
}

/** Human-readable activity line for one tool call — WHAT is being done
 *  and on WHAT, with the real arguments. Raw identifiers
 *  ("workspace_read_file") mean nothing to the user; "Reading
 *  src/App.jsx" does. */
function describeToolCall(name: string, input: Record<string, unknown>): string {
  const str = (key: string): string =>
    typeof input[key] === "string" ? (input[key] as string) : "";
  switch (name) {
    case "workspace_list_files":
      return "Browsing the workspace tree";
    case "workspace_read_file":
      return `Reading ${str("path") || "a file"}`;
    case "workspace_write_file":
      return `Writing ${str("path") || "a file"}`;
    case "workspace_edit_file":
      return `Editing ${str("path") || "a file"}`;
    case "workspace_create_folder":
      return `Creating folder ${str("path")}`;
    case "workspace_delete_path":
      return `Deleting ${str("path")}`;
    case "workspace_rename_path":
      return `Renaming ${str("oldPath")} → ${str("newPath")}`;
    case "workspace_search":
      return `Searching "${str("query")}"`;
    case "workspace_exec_command":
      return `Running "${str("command") || "command"}"`;
    case "workspace_dev_server":
      // start PROBES first and reuses a running server — "Starting"
      // alone reads as a fresh spawn every call (user-visible as the
      // AI "running the dev server over and over"); the honest verb is
      // "ensuring". The outcome line from the tool loop completes it.
      return str("action") === "stop"
        ? "Stopping the dev server"
        : "Ensuring the dev server is running";
    case "workspace_git_status":
      return "Checking git status";
    case "ask_user_choice":
      return `Asking you a choice question — ${str("question").slice(0, 80) || "waiting for your pick"}`;
    case "workspace_hosts_entry":
      return str("action") === "add"
        ? `Adding hosts entry ${str("ip")} → ${str("hostname")} — an elevation prompt will appear on your screen`
        : str("action") === "remove"
          ? `Removing hosts entry ${str("hostname")} — an elevation prompt will appear on your screen`
          : "Reading the Windows hosts file";
    case "browser":
      return `Browser — ${str("tool") || "tool"}`;
    case "lattice_create_feature":
      return `Creating tracked feature "${str("name") || "feature"}"`;
    case "lattice_update_feature":
      return `Renaming tracked feature "${str("name") || "?"}" → "${str("newName") || "?"}"`;
    case "lattice_delete_feature":
      return `Deleting tracked feature "${str("name") || "feature"}"`;
    case "lattice_create_flow":
      return `Creating flow "${str("name") || "flow"}" under "${str("featureName") || "feature"}"`;
    case "lattice_update_flow":
      return `Renaming flow "${str("name") || "?"}" → "${str("newName") || "?"}"`;
    case "lattice_delete_flow":
      return `Deleting flow "${str("name") || "flow"}" under "${str("featureName") || "feature"}"`;
    case "lattice_read_cases":
      return `Reading test cases of "${str("flowName") || "flow"}"`;
    case "lattice_write_case":
      return `Writing test case "${str("title") || "case"}"`;
    case "lattice_write_cases": {
      const count = Array.isArray(input.cases) ? input.cases.length : 0;
      return `Writing ${count || "multiple"} test cases under "${str("flowName") || "flow"}"`;
    }
    case "lattice_edit_case":
      return `Editing test case "${str("title") || "case"}"`;
    case "lattice_delete_case":
      return `Deleting test case "${str("title") || "case"}"`;
    case "lattice_attach_case_media":
      return `Attaching ${str("path") || "media"} to "${str("title") || "case"}"`;
    case "lattice_read_targets":
      return "Reading verification targets";
    case "lattice_read_secrets":
      return "Reading secrets";
    case "lattice_use_secret":
      return `Resolving credentials${str("name") ? ` — ${str("name")}` : ""}`;
    case "lattice_read_scope":
      return "Reading verification scope";
    default:
      // Playwright MCP tools ride in as pw_browser_navigate etc.
      if (name.startsWith("pw_")) {
        return `Browser — ${name.slice(3).replace(/_/g, " ")}`;
      }
      return name.replace(/_/g, " ");
  }
}

/** One full AI exchange: prompt → (tool loop) → final text. Returns the
 *  answer plus ledger entries the panel merges into its history. */
export async function runWorkbenchAiTurn({
  prompt,
  history,
  context,
  deps,
  gateway,
  onActivity,
  onPhase,
  onScreenshots,
  onSnapshot,
  onConsole,
  onNetwork,
  streaming,
  onTextDelta,
  signal,
  memory,
  priorSessions,
  planOnly = false,
  noWorkspace = false,
  project,
  autoAccept = false,
  maxTurns = 64,
}: {
  prompt: string;
  history: { role: "user" | "assistant"; content: string }[];
  context: WorkbenchAiContext;
  deps: WorkbenchAiDeps;
  /** The user's saved Settings AI config — attached as gateway headers
   *  (the proxy 503s "ai_not_configured" without them). */
  gateway?: WorkbenchAiGateway;
  /** Live activity line per tool call — the panel renders it while the
   *  loop runs. */
  onActivity?: (line: string) => void;
  /** "thinking" while a model call is in flight, "idle" after. */
  onPhase?: (phase: "thinking" | "idle") => void;
  /** Screenshot files a browser tool just saved — the panel appends an
   *  inline image bubble per path, the moment it lands. */
  onScreenshots?: (paths: string[]) => void;
  /** A browser_snapshot's accessibility tree — the panel appends a
   *  collapsible snapshot bubble, the moment it lands. */
  onSnapshot?: (text: string) => void;
  /** A browser_console_messages result — the panel appends a
   *  collapsible console bubble, the moment it lands. */
  onConsole?: (text: string) => void;
  /** A browser_network_requests result — the panel appends a
   *  collapsible network bubble, the moment it lands. */
  onNetwork?: (text: string) => void;
  /** Live text deltas while the model streams its answer. */
  onTextDelta?: (delta: string) => void;
  /** True → ask the gateway for SSE streaming. */
  streaming?: boolean;
  /** Abort the whole loop (the panel's Stop button). */
  signal?: AbortSignal;
  /** Persistent project memory — injected into the system prompt. */
  memory?: string[];
  /** Digests of the user's PREVIOUS chat sessions (other sessions of
   *  this project) — injected as a system-prompt block so a fresh
   *  session still knows what earlier conversations covered. */
  priorSessions?: string[];
  /** PLAN MODE: send NO tools and demand a plan-only answer. The model
   *  then CANNOT call tools (none exist on the wire) — the plan it
   *  returns is mechanically guaranteed to be tool-free, no prompt
   *  wishful thinking involved. */
  planOnly?: boolean;
  /** NO WORKSPACE: no folder is open — drop the workspace_* file/
   *  terminal/git tools but KEEP the browser toolset (the runner's
   *  Playwright drives Chromium with no folder involved) and
   *  memory_save, so the panel stays a conversational AND live-URL
   *  verification surface. The filesystem stays untouchable: the
   *  dropped tools simply don't exist on the wire. */
  noWorkspace?: boolean;
  /** The Lattice project this panel is embedded in — host identity the
   *  model can name when asked "which project are you in". */
  project?: WorkbenchAiProject;
  /** AUTO-ACCEPT mode is on — edits apply directly, so the model must
   *  narrate "applied", not "proposed". */
  autoAccept?: boolean;
  maxTurns?: number;
}): Promise<WorkbenchAiTurnResult> {
  const ledger = [...history];
  let contextHeader = "";
  if (context.path) {
    contextHeader += `Active file: ${context.path}`;
    if (context.cursorLine > 0) contextHeader += `, cursor at line ${context.cursorLine}`;
    contextHeader += "\n";
  }
  if (context.selection) {
    contextHeader += `Selected text:\n${clip(context.selection, 4_000)}\n`;
  }

  let toolCalls = 0;
  const thoughts: string[] = [];
  let lastText = "";
  // EMPTY-RESPONSE RETRY: a thinking-heavy model can spend its whole
  // output budget reasoning and return zero visible text with no tool
  // calls (observed live: 170s of thinking on a full-spec prompt ended
  // as a bare "(no response)" — the user never got an answer). Retry
  // ONCE with an explicit "respond now" nudge before giving up.
  let nudgedEmptyReply = false;
  // SILENT-ASK RETRY: ask_user_choice delivered with zero streamed words
  // (the card-out-of-silence failure — the prompt's "never silently" did
  // not hold live) gets ONE mechanical narration retry — see the tool
  // loop's interception branch. A second bare ask goes through unchanged,
  // so the retry can never loop.
  let nudgedSilentAsk = false;
  const newLedger: { role: "user" | "assistant"; content: string }[] = [];
  // Per-run file-read cache — executeTool's workspace_read_file stubs
  // byte-identical re-reads through it (see the read branch), so the
  // model cannot loop on files it already holds.
  const readCache = new Map<string, string>();
  const readRecounts = new Map<string, number>();
  // VISION ATTACHMENTS: when a browser tool saves a screenshot, its bytes
  // ride on the NEXT model call as real image blocks (the proxy injects
  // them into the wire request) — the model SEES the capture instead of
  // guessing success from a path it cannot open. The ledger itself stays
  // strings (the panel/session/cloud persistence contract), so images are
  // request-transient: attached exactly once, then dropped.
  const pendingImageLoads: Promise<void>[] = [];
  const pendingImages: { path: string; mediaType: string; data: string }[] = [];
  let imagesForRequest: { path: string; mediaType: string; data: string }[] = [];
  let lastCallImageCount = 0;
  const queueImages = (paths: string[]): void => {
    if (!deps.root) return;
    for (const rawPath of paths.slice(0, 3)) {
      const path = rawPath.replace(/\\/g, "/");
      pendingImageLoads.push(
        localFolder
          .readRawImage({ root: deps.root, path })
          .then((raw) => {
            if (!raw || !raw.mime.startsWith("image/")) return;
            // ~1.5 MB base64 ≈ 1.1 MB PNG — beyond that the pixel payload
            // bloats the upstream request for no QA value; the path stays
            // in the result text and the model judges from the next capture.
            if (raw.content.length > 1_500_000) return;
            pendingImages.push({ path, mediaType: raw.mime, data: raw.content });
          })
          .catch(() => undefined),
      );
    }
  };
  // Every produced entry goes into BOTH arrays: `ledger` is what the
  // NEXT turn's request sends as history (without it the model saw a
  // clean slate every continuation turn — the observed infinite
  // greet→list_files→read_file loop), `newLedger` is what the panel
  // keeps for the following user prompt.
  const record = (entry: { role: "user" | "assistant"; content: string }): void => {
    ledger.push(entry);
    newLedger.push(entry);
  };

  for (let turn = 0; turn < maxTurns; turn += 1) {
    // Stop button pressed between turns — end the loop immediately with
    // the panel's standard "Stopped." text instead of firing another
    // model call.
    if (signal?.aborted) {
      onPhase?.("idle");
      return { text: "Stopped.", history: newLedger, toolCalls, thoughts };
    }
    const turnText =
      turn === 0
        ? `${contextHeader}${contextHeader ? "---\n\n" : ""}${prompt}`
        : nudgedEmptyReply
          ? "Your previous reply was EMPTY — the user received nothing. Respond NOW: either call the next tools you need, or write your reply. Never return an empty response."
          : `TASK REMINDER — the user's CURRENT request (this is the ONLY task you are working on; it overrides everything older in the transcript — never resume earlier finished flows such as previous test/QA passes unless this request explicitly asks for them):\n${clip(prompt, 1500)}\n\nAct on the tool results above to advance THIS task — nothing else. Call the next tools you need — or, if the task is fully complete and verified, reply with ONLY the final summary and no tool call. The summary is shown to the USER: write it as natural speech in the same language as the user's most recent ACTUAL message (not this instruction — classify it per the LANGUAGE GATE in your instructions: an English task gets an entirely English summary, a Banglish/Bengali task gets an entirely Bengali-script summary), and never echo bookkeeping notation (\"[tool results]\", \"[workspace_read_file] …\", \"(tool call turn)\") from the transcript.`;
    // The ORIGINAL prompt enters the ledger on the first turn — without
    // this, turn 2+ sees only "[tool results]" and the model loses the
    // task entirely (observed live: it asked "what should I build?" on a
    // full app-spec prompt).
    //
    // Recorded via `record()`, not a bare ledger push: newLedger is what
    // the PANEL persists as session history. A bare push kept the user's
    // own messages OUT of the persisted history — after a reload the
    // model saw its old answers but none of the user's questions (and an
    // interrupted turn left nothing at all), so "ja bolechilam" became
    // literally unanswerable. Attachments ride inside the prompt text,
    // so this also preserves attached-file content across reloads.
    if (turn === 0) record({ role: "user", content: turnText });
    onPhase?.("thinking");
    const systemPrompt = [
      SYSTEM_PROMPT,
      // Host identity — which Lattice project/env this panel lives in.
      // Available with or without a folder open; the model may reason
      // about what the app could be from the names, but the prompt pins
      // it as an educated guess, never verified fact.
      project?.name
        ? `HOST PROJECT — you are embedded in Lattice's workspace for the project "${project.name}"${project.env ? ` (environment: ${project.env})` : ""}${project.features && project.features.length > 0 ? `. Its tracked features include: ${project.features.join(", ")}` : ""}.
- When asked WHICH project you're in or what you're working on, answer from this block.
- Names are hints, not proof: if asked what the project's app might be, reason from the project and feature names — and SAY it's an educated guess. With a workspace folder open, verify against the actual files instead of trusting the guess; without one, offer to verify once a folder is open.`
        : "",
      // Project memory — durable facts this session must respect.
      memory && memory.length > 0
        ? `PROJECT MEMORY — durable facts about this project and the user. Obey them; never contradict them without asking:\n${memory.join("\n")}`
        : "",
      // Prior conversations — cross-session recall. New sessions start
      // with empty chat history BY DESIGN; without this block the model
      // answered "আগের আলোচনা দেখতে পাচ্ছি না" (observed live). Each line
      // is one earlier session: what it covered and how it ended.
      // Memory only — it must never lure the model into STARTING another
      // session's unfinished task inside this one (observed live).
      priorSessions && priorSessions.length > 0
        ? `PRIOR CONVERSATIONS — the user's earlier chat sessions in this project. When the user refers to anything from an earlier conversation ("age ja bolechilo", "oi kaj ta", "previously", "আগের কথা"), recover it from HERE first and say plainly you're recalling an earlier session; ask only if a summary isn't enough. Full transcripts live in the panel's Sessions menu. These summaries are MEMORY ONLY — never begin executing another session's unfinished task inside this conversation unprompted; offer to continue it instead:\n${priorSessions.join("\n")}`
        : "",
      planOnly
        ? "PLAN MODE: The user wants a PLAN before any work happens. Reply with ONLY a numbered step-by-step plan (files to touch, commands to run, how you will VERIFY each step). Do NOT start executing. Keep it tight — max ~10 steps."
        : "",
      noWorkspace
        ? "NO WORKSPACE FOLDER is open — the workspace_* tools (files, search, terminal, git, dev server, open folder/file) are NOT available and MUST NOT be attempted. The BROWSER tools ARE fully available and need NO folder: the browser gateway tool and pw_browser_* tools drive a real Chromium through the local runner. Feature tracking (the lattice_* tools) ALSO works with no folder. When the user gives a URL to open, navigate, check or VERIFY — navigate there yourself, walk the page (snapshot, click through, read console errors, broken links, network failures) and end with a STRUCTURED REPORT: what loaded, what worked, every issue found with severity and evidence, and a pass/fail verdict per area. When the user asks for file/command work, tell them to open a folder first (Explorer → Open Folder)."
        : "",
      autoAccept
        ? "AUTO-ACCEPT MODE is ON: workspace_write_file / workspace_edit_file apply edits to disk DIRECTLY — there is no review gate. Describe every edit as APPLIED (with the file path); NEVER say proposed / diff review / accept-reject."
        : "",
      // LANGUAGE GATE — deliberately the LAST block of the system prompt:
      // models weight the end of the prompt most, and the detailed rule
      // near the top alone let English prompts slip into Bengali replies
      // (observed live, 1-in-5). Classification happens per message.
      // TASK FOCUS — the anti-drift gate. Live-observed failure it
      // prevents: a user's NEW task (SQLite migration) was acknowledged
      // and planned, then the model drifted back into re-running an
      // earlier QA flow for 30+ tool turns while never doing the new
      // work. New request = sole task; earlier flows stay retired.
      // SERVICE DISCIPLINE — the anti-restart-loop gate. Live-observed
      // failure it prevents: with the dev server ALREADY running, the
      // model kept re-running "Starting the dev server" (each attempt
      // hanging or 504ing for minutes) instead of probing once and
      // moving on to the actual task.
      "SERVICE DISCIPLINE — before starting ANY server (dev server, API server, database), PROBE first, never assume it is down. For the PROJECT's dev server the workspace_dev_server start call IS the probe: it checks the port and, if anything already serves there, returns reused/already running with the URL and spawns nothing — that outcome is SUCCESS, say one line ('server already running') and navigate to the URL. NEVER respond to 'already running' by re-running npm/install/dev commands. For any OTHER service, probe with curl -s -o /dev/null -w \"%{http_code}\" http://localhost:<PORT>/ — ANY HTTP code (even 404/500) means it is already up; only start when the probe gets NO answer, and after a failed start, probe before a second attempt — never identical retries.",
      // COMPLETION DISCIPLINE — the anti-premature-stop gate. Live-observed
      // failure it prevents: the model finished one sub-step and ended its
      // turn with "I can fix the rest — say the word", repeatedly asking
      // permission for work the user had ALREADY ordered in the same
      // message. Autonomy is the product: keep going until the whole
      // ordered task is done, then report once.
      "COMPLETION DISCIPLINE — when the user orders a multi-step task, EVERY step it names is pre-approved. Do NOT end your turn mid-task to ask whether you may continue, and do not offer \"say the word and I'll do X\" for anything the user already requested — just do it. End the turn ONLY when the whole ordered task is finished (or genuinely blocked with a specific question you cannot resolve yourself). The final message is ONE report covering the whole task.",
      "TASK FOCUS — the user's most recent request is your ONLY task. When a new request arrives it REPLACES all earlier unfinished activity: do not re-run, re-verify, or continue any earlier flow (old test/QA passes, earlier builds) unless the new request explicitly asks for it. Finish exactly what was asked; when done, report on THAT task. If you notice yourself repeating work from an earlier phase, stop and re-read the user's latest message.",
      "LANGUAGE GATE — applies to EVERY reply, no exceptions:\n1. Look at the CURRENT user message only. All/mostly English words → the ENTIRE reply is in English. Romanized Bengali (Banglish) or Bengali script → the ENTIRE reply is in proper Bengali script (বাংলা লিপি), never romanized.\n2. One reply, one language — never mix scripts mid-reply. Code, file paths, commands and technical terms stay English in both cases.",
    ]
      .filter(Boolean)
      .join("\n\n");
    const requestBody = {
      text: turnText,
      system: systemPrompt,
      // Plan mode sends NO tool array at all — the model physically
      // cannot emit a tool_use block against a tool-less request.
      // No-workspace mode keeps the BROWSER toolset (the runner's
      // Playwright drives Chromium with no folder involved) plus
      // memory_save and the lattice_* tracked-feature tools (all talk
      // to the host project / runner, not the filesystem) — only the
      // workspace_* file/terminal/git tools are dropped, so URL
      // navigation and feature tracking work folder-less.
      ...(planOnly
        ? {}
        : noWorkspace
          ? {
              tools: [
                ...WORKBENCH_TOOLS.filter(
                  (tool) =>
                    tool.name === "browser" ||
                    tool.name === "memory_save" ||
                    tool.name === "workspace_hosts_entry" ||
                    tool.name === "ask_user_choice" ||
                    tool.name.startsWith("lattice_"),
                ),
                ...(await getBrowserTools()),
              ],
            }
          : { tools: [...WORKBENCH_TOOLS, ...(await getBrowserTools())] }),
      // `ledger` carries the prompt + every prior turn's tool results —
      // the model continues WITH its context, never from scratch.
      history: ledger,
      // Screenshot bytes from the PREVIOUS turn's browser tools — the
      // proxy injects them as image blocks on the current user message.
      // Attached to exactly ONE request, then dropped (request-transient).
      ...(imagesForRequest.length > 0 ? { images: imagesForRequest } : {}),
      ...(streaming ? { stream: true } : {}),
    };
    imagesForRequest = [];
    const requestHeaders = {
      "content-type": "application/json",
      // The Settings-saved gateway config rides as headers — without
      // these the proxy 503s with ai_not_configured.
      ...(gateway?.provider ? { "x-ai-chat-provider": gateway.provider } : {}),
      ...(gateway?.url ? { "x-ai-gateway-url": gateway.url } : {}),
      ...(gateway?.model ? { "x-ai-gateway-model": gateway.model } : {}),
      ...(gateway?.token ? { "x-ai-gateway-token": gateway.token } : {}),
    };
    // SSE mode: the proxy pipes the gateway's event stream through and
    // the client parses Anthropic SSE events (text deltas fire live).
    let payload: {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
      stop_reason?: string;
      stopReason?: string;
    };
    try {
      payload = streaming
        ? await streamAnthropicResponse(
            "/api/ai/chat",
            requestHeaders,
            { ...requestBody, stream: true },
            onTextDelta,
            signal,
          )
        : await (async () => {
            const response = await fetch("/api/ai/chat", {
              method: "POST",
              signal: abortWithTimeout(signal, 180_000),
              headers: requestHeaders,
              body: JSON.stringify(requestBody),
            });
            if (!response.ok) {
              const err = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
              const message = err.message ?? err.error ?? `AI request failed (${response.status})`;
              if (response.status === 503) {
                throw new Error("AI gateway is not configured — open Settings and fill in the AI form (URL, model, token).");
              }
              throw new Error(message);
            }
            return (await response.json()) as {
              content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
              stop_reason?: string;
            };
          })();
    } catch (error) {
      // Stop pressed mid-fetch → the panel's standard text, not an error.
      if (signal?.aborted) {
        onPhase?.("idle");
        return { text: "Stopped.", history: newLedger, toolCalls, thoughts };
      }
      const message = error instanceof Error ? error.message : String(error);
      // A connection cut MID-STREAM surfaces as a bare fetch/network
      // error — meaningless to the user. Name the actual causes in order
      // of likelihood: the hosting platform's request timeout (Cloud Run
      // defaults to 60 s and hard-kills longer answers no matter what the
      // app does) or a gateway drop. The turn's ledger is preserved up to
      // the cut, so re-sending the message continues from where it left.
      if (
        /fetch failed|failed to fetch|network error|load failed|connection (?:was )?(?:reset|closed|terminated)|socket hang up|ERR_NETWORK/i.test(
          message,
        )
      ) {
        return {
          text: "The connection was cut while the model was still answering — a network error, not an AI failure. The usual cause is the hosting platform's request timeout (Cloud Run defaults to 60 s and kills anything longer). Fix: raise the service's request timeout to 600 s (Cloud Run → Edit & Deploy New Revision → Request timeout, or `gcloud run services update <service> --timeout 600s`). Then re-send your message — the work up to the cut is preserved and the model continues from there.",
          history: newLedger,
          toolCalls,
          thoughts,
        };
      }
      return { text: message, history: newLedger, toolCalls, thoughts };
    }
    const content = payload.content ?? [];
    // Non-streaming JSON carries `stop_reason`; streaming surfaces it as
    // `stopReason` from the message_delta terminator (see the parser).
    const stopReason = payload.stop_reason ?? payload.stopReason;
    const textBlocks = content.filter((c) => c.type === "text").map((c) => c.text ?? "");
    const toolUses = content.filter(
      (c): c is { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } =>
        c.type === "tool_use" && typeof c.id === "string" && typeof c.name === "string",
    );
    lastText = textBlocks.join("\n").trim();

    if (toolUses.length === 0) {
      // Empty reply with no tool calls — retry ONCE with the nudge before
      // surfacing "(no response)". See nudgedEmptyReply above.
      if (!lastText && !nudgedEmptyReply) {
        nudgedEmptyReply = true;
        continue;
      }
      // Pure text turn — the conversation is done. A max_tokens stop with
      // nothing visible means the model burned the ENTIRE output budget
      // reasoning (live-observed: 64k chars of a single thinking block,
      // stop max_tokens) — say THAT instead of the cryptic "(no response)".
      if (!lastText && stopReason === "max_tokens") {
        return {
          text: "The model spent its entire output budget on internal reasoning and produced no visible reply. The gateway now caps the thinking budget, so this should be rare — re-send the message to retry.",
          history: newLedger,
          toolCalls,
          thoughts,
        };
      }
      return { text: lastText || "(no response)", history: newLedger, toolCalls, thoughts };
    }
    if (lastText) thoughts.push(lastText);

    // Ledger: what the assistant did + what came back. The assistant
    // entry carries ONLY the model's own narration — NO tool-call
    // bookkeeping suffix. Small models copy whatever notation they see
    // in their own past entries, so a "(called tools: …)" marker here
    // came straight back out as the "final answer"; the tool names are
    // already visible in the result lines below, nothing is lost.
    // The placeholder when a turn had no narration must be equally
    // inert: "(tool call turn)" was echoed VERBATIM as a run's final
    // answer once (observed live), ending the run before its report —
    // an ellipsis cannot be mistaken for one.
    record({
      role: "assistant",
      content: clip(lastText || "…", 2_000),
    });
    const results: string[] = [];
    // Results that saved a screenshot this turn — the honest vision note
    // is appended AFTER the byte queue settles (below the loop), because
    // only then is the claim known to be true.
    const screenshotResultIndexes: number[] = [];
    // onScreenshots/onSnapshot ride through deps — executeTool is where
    // browser results (and their saved paths / page trees) land.
    const toolDeps: WorkbenchAiDeps = {
      ...deps,
      readCache,
      readRecounts,
      // Screenshots fan out twice: bytes queue for the NEXT model call
      // (vision), paths stay on the panel for the user's inline preview.
      onScreenshots: (paths) => {
        lastCallImageCount = paths.length;
        queueImages(paths);
        onScreenshots?.(paths);
      },
      ...(onSnapshot ? { onSnapshot } : {}),
      ...(onConsole ? { onConsole } : {}),
      ...(onNetwork ? { onNetwork } : {}),
    };
    for (const tool of toolUses) {
      toolCalls += 1;
      lastCallImageCount = 0;
      onActivity?.(describeToolCall(tool.name, tool.input ?? {}));
      const outcome = await executeTool(tool.name, tool.input ?? {}, toolDeps);
      // ask_user_choice → the turn ENDS here (the BACKEND GATE's mechanical
      // form). The narration is ALREADY in the ledger — it was recorded
      // before the tool loop above; the old second record here duplicated
      // it, and once the proxy's normalizeTurns merged the two consecutive
      // assistant entries the model saw its own intro TWICE on the next
      // turn. Only the ask itself is appended. The question surfaces to
      // the panel as a checkbox card, and the run stops — the model
      // physically cannot continue past a pending user choice, so
      // "backend ধরা হলো" style bypasses are impossible.
      if (outcome.startsWith(AWAIT_USER_CHOICE)) {
        // NARRATION-BEFORE-CARD GATE — a bare ask (the tool fired with no
        // streamed words) lands the card out of silence, which reads as
        // abrupt (live-observed on the build-picker flow even with the
        // prompt saying never silently). ONE mechanical retry: drop this
        // ask, send the model back to narrate, let it re-ask with the
        // same arguments. Break (not return) falls through to the normal
        // [tool results] record + next turn — the nudge below rides in
        // the ledger ahead of it. A SECOND bare ask passes through: two
        // nudges on one ask would risk a loop.
        if (!lastText && !nudgedSilentAsk) {
          nudgedSilentAsk = true;
          record({
            role: "user",
            content:
              "Your ask_user_choice call carried NO narration — the card would appear out of silence, which reads as abrupt. Write 1-2 natural sentences FIRST, in the user's language (react to their request/pick and lead into the question), then call ask_user_choice again with the SAME arguments. Nothing else.",
          });
          break;
        }
        record({
          role: "user",
          content:
            "[tool results]\n[ask_user_choice] question delivered to the user as a checkbox card — your turn ENDED. Their answer arrives as the next user message; do nothing until then.",
        });
        let choice: WorkbenchAiChoice | undefined;
        try {
          choice = JSON.parse(outcome.slice(AWAIT_USER_CHOICE.length)) as WorkbenchAiChoice;
        } catch {
          choice = undefined;
        }
        onPhase?.("idle");
        // text="" when the intro already streamed into a bubble (the
        // panel must NOT finalize it again — it would appear twice);
        // a narration-less ask surfaces the question itself.
        return {
          text: lastText ? "" : choice?.question || "(waiting for your choice)",
          history: newLedger,
          toolCalls,
          thoughts,
          ...(choice ? { pendingChoice: choice } : {}),
        };
      }
      // The dev-server tool is IDEMPOTENT: its start probes the port and
      // reuses whatever already serves there (reused:true). Without this
      // outcome line the panel showed only the pre-call label — so a
      // model that called start again (its plan legitimately re-checks
      // readiness) LOOKED like it was spawning the server over and over
      // (live-observed user report: "bar bar dev server run kore").
      // Surface the real outcome: reuse, fresh start, or nothing.
      if (tool.name === "workspace_dev_server") {
        const url = outcome.match(/https?:\/\/localhost:\d+/)?.[0] ?? "";
        if (outcome.includes("already running")) {
          onActivity?.(`Dev server already running${url ? ` — ${url}` : ""} — reusing it`);
        } else if (outcome.includes("started and ready")) {
          onActivity?.(`Dev server started — ${url}`);
        }
      }
      if (lastCallImageCount > 0 && deps.root) screenshotResultIndexes.push(results.length);
      results.push(`[${tool.name}] ${outcome}`);
    }
    // Settle every screenshot-byte fetch before the next model call; keep
    // the LATEST two captures (a multi-screenshot turn wants the freshest
    // evidence, and vision tokens charge per image) and drop the rest.
    if (pendingImageLoads.length > 0) {
      await Promise.all(pendingImageLoads);
      pendingImageLoads.length = 0;
    }
    imagesForRequest = pendingImages.slice(-2);
    pendingImages.length = 0;
    // HONEST VISION NOTE — written AFTER the byte queue settles, because
    // only then is the claim true. The old note was appended per result
    // BEFORE settling and promised "you will SEE them" unconditionally,
    // while queueImages silently drops captures (oversize, unreadable,
    // non-image) and only the LATEST two of the whole turn ride — the
    // model was told to look at pixels that could never arrive, the exact
    // opposite of the blind-"fixed" failure this note exists to prevent.
    // Now the claim matches the wire: the freshest screenshot-bearing
    // result carries the ATTACHED note only when bytes actually ride;
    // when none made it, the model is told THAT, with what to do instead.
    if (screenshotResultIndexes.length > 0) {
      const anchor = screenshotResultIndexes[screenshotResultIndexes.length - 1];
      results[anchor] +=
        imagesForRequest.length > 0
          ? `\n[${imagesForRequest.length} screenshot(s) from this turn are ATTACHED to your next turn as real image(s) — you will SEE them. Judge success only from what the pixels show.]`
          : "\n[NOTE: this turn's screenshot bytes could NOT be attached to your next turn (oversize or unreadable) — judge from the tool's text result and the saved qa-evidence path only, and take a FRESH capture if pixel inspection is needed.]";
    }
    // LEDGER RETENTION is per result type — the old single clip(…, 2_000)
    // over the WHOLE turn discarded nearly every read: a read carries up
    // to FILE_CAP of file text, so the ledger kept roughly the first
    // lines of the first result plus "… (truncated)", and from the next
    // turn on the model could no longer see the files it had read —
    // live-observed as the same files read five times in one run. Reads
    // (the model's working memory) persist at their full cap; every
    // other result keeps RESULT_CAP; a 48k ceiling guards a pathological
    // many-large-reads turn from bloating the request.
    const resultsText = clip(
      results
        .map((line) => (line.startsWith("[workspace_read_file]") ? clip(line, FILE_CAP) : clip(line, RESULT_CAP)))
        .join("\n\n"),
      48_000,
    );
    record({ role: "user", content: `[tool results]\n${resultsText}` });
  }

  onPhase?.("idle");
  return {
    text: `${lastText}\n\n(Stopped after ${maxTurns} tool turns — continue with a follow-up prompt if more is needed.)`.trim(),
    history: newLedger,
    toolCalls,
    thoughts,
  };
}
