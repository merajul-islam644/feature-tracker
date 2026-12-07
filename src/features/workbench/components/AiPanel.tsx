// The embedded AI panel (Copilot-chat style) — a workbench sidebar view
// wired to the OPEN workspace: editor-aware prompts (active file +
// selection), tools that act through the runner, and file edits that
// land as diff proposals instead of raw disk writes.
//
// STREAMING: real SSE token streaming — the proxy relays the gateway's
// event stream, and every text delta renders into the open bubble as it
// arrives (one bubble per model turn; no replay/typewriter pass).
//
// SESSIONS: every conversation persists per project (localStorage) —
// reload-safe, switchable, deletable. The panel restores the most
// recent session on mount, exactly like real AI chat panels.
//
// MEMORY: durable per-project facts (aiMemory.ts) injected into the
// system prompt every turn; the AI saves new ones via the memory_save
// tool or the user via /remember, and both can browse/delete in the
// Memory menu section.
//
// SKILLS: user-authored prompt packages (aiSkills.ts) — click to run,
// authored inline in the Skills menu section, alongside built-ins.
//
// PLAN MODE: tasks first produce a tool-less plan (guaranteed: no tool
// array is sent) shown with an Execute/Discard gate — real work starts
// only after an explicit user approval.
//
// UX: lightweight markdown rendering (fenced code blocks + inline code
// + bold), copy buttons on answers, live tool-activity lines, a
// three-dot menu (sessions / skills / memory / context toggle / export
// / settings / clear) and a proposal counter.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Bot,
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronLeft,
  ClipboardList,
  Copy,
  Square,
  Download,
  FilePlus2,
  FileText,
  Hammer,
  History,
  ImageOff,
  ImageIcon,
  MessageSquarePlus,
  MoreHorizontal,
  Network,
  Paperclip,
  Play,
  Plus,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  Terminal,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import type { Feature, Flow, TestCase } from "@/lib/blocks/data";
import {
  fetchEnvironments,
  fetchSecretVaultPassword,
  fetchSecrets,
  fetchStoredSecretIds,
  fetchTestCases,
  fetchUserPreference,
  fetchVerificationChecks,
  fetchVerificationTargets,
  queryKeys,
  useAddTestCase,
  useAiSessionsQuery,
  useCreateFeature,
  useCreateFlow,
  useDeleteAiSession,
  useDeleteFeature,
  useDeleteFlow,
  useDeleteTestCase,
  useProject,
  useProjectFeatures,
  useProjectFlows,
  useSaveAiSession,
  useUpdateFeature,
  useUpdateFlow,
  useUpdateTestCase,
  useUserAiConfig,
} from "@/lib/blocks/hooks";
import { presignUpload, uploadToPresignedUrl } from "@/lib/blocks/files";
import { useActiveEnv } from "@/contexts/ActiveEnvContext";
import { useAuth } from "@/hooks/useAuth";
import { readBindings } from "@/lib/issueTrackerBindings";
import { localFolder } from "../../../lib/workspace/localFolder";
import { getSelectionText } from "../lib/editorActions";
import { runWorkbenchAiTurn, speakAiLine, type WorkbenchAiContext, type WorkbenchAiTurnResult } from "../lib/workbenchAi";
import { addMemory, loadMemory, memoryPromptBlock, removeMemory, type AiMemoryEntry } from "../lib/aiMemory";
import { addSkill, loadSkills, removeSkill, type AiSkill } from "../lib/aiSkills";
import { loadPlanState, savePlanState, type AiPendingChoice } from "../lib/aiPlanStore";
import {
  loadApprovalMode,
  saveApprovalMode,
  type AiApprovalMode,
} from "../lib/aiApproval";
import type { AiProposal } from "../state/workbenchStore";
import {
  deleteSession,
  loadOpenTabs,
  loadSessions,
  newSessionId,
  saveOpenTabs,
  saveSessions,
  titleFromPrompt,
  upsertSession,
  type AiHistoryEntry,
  type AiSession,
  type ChatEntry,
} from "../lib/aiSessions";

/** Welcome husks persisted by OLDER builds as the first chat entry —
 *  stripped from every restored session so they can never render as a
 *  bubble again. The fresh-chat hero (empty entries) replaces them. */
const LEGACY_WELCOME_TEXTS = new Set([
  "I can read, search, edit (as reviewable diffs), run builds/tests and use git in your open folder. What should we work on?",
  "Open a folder first — then I can read, edit and run things in it.",
]);

/** Preset "skills" — one-click prompts that exercise the AI's tools. */
const SKILLS: { label: string; prompt: string }[] = [
  { label: "Summarize this project", prompt: "Summarize this project — what it is, its stack and structure." },
  { label: "Run the typecheck", prompt: "Run the typecheck and summarize any errors with file locations." },
  { label: "Review my changes", prompt: "Review my uncommitted changes (git status + diff) and point out problems." },
  { label: "Explain the codebase structure", prompt: "Explain the codebase structure — main folders and how they fit together." },
  { label: "Find TODOs", prompt: "Find all TODO/FIXME comments in the workspace and list them." },
  { label: "Write a README intro", prompt: "Propose a short README intro paragraph for this project." },
];

// Titles the Test Cases sheet seeds as skeleton rows ("Test case 1..10"
// on first open, "New test case" on manual insert). The Blocks API
// rejects an empty `title` on insert, so these stand-ins exist only to
// satisfy the schema — an AI-written case must FILL them (edit in
// place) before any new row is inserted, or the sheet ends up with a
// junk band of empty numbered rows above the real cases. Same pattern
// the spreadsheet's own placeholder rendering treats as "no title yet".
const SKELETON_TITLE_PATTERN = /^(Test case \d+|New test case)$/;
const isSkeletonRow = (row: { title: string }): boolean =>
  SKELETON_TITLE_PATTERN.test(row.title.trim());
/** The flow's skeleton rows ("Test case 1..10" / "New test case") in
 *  sheet order — the rows an AI-written case must FILL first. */
const skeletonRowsOf = function <T extends { title: string; order?: string }>(cases: T[]): T[] {
  return cases
    .filter((row) => isSkeletonRow(row))
    .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0));
};

function copyText(text: string): void {
  void navigator.clipboard?.writeText(text).catch(() => undefined);
}

/** base64 → bytes for uploads built from workspace reads (the raw-image
 *  seam returns base64, presign PUT wants a Blob). The atob loop, not
 *  fetch(dataUrl): no re-encode, no CSP surprises. Typed to the exact
 *  ArrayBuffer backing so it satisfies BlobPart under TS 5.6's generic
 *  Uint8Array. */
function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Copy an inline screenshot's bytes to the clipboard. A refusing
 *  clipboard (unsupported mime / permission) falls back to copying the
 *  path text — the copy action never silently no-ops. */
async function copyImageDataUrl(dataUrl: string, fallbackPath: string): Promise<void> {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    if (!/png|jpeg|webp/i.test(blob.type)) throw new Error("clipboard refuses this mime");
    await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
  } catch {
    copyText(fallbackPath);
  }
}

/** Collapsible browser read-out (page snapshot / console / network) —
 *  the AI's live view of the page, one click from the chat. Shared by
 *  all three roles; the copy button inside the summary must not toggle
 *  the collapsible, so its click is swallowed. */
function CollapsibleBrowserLog({
  icon,
  label,
  text,
}: {
  icon: ReactNode;
  label: string;
  text: string;
}) {
  return (
    <details className="wb-ai-snapshot">
      <summary>
        {icon} {label}
        <button
          aria-label={`Copy ${label.toLowerCase()}`}
          className="wb-icon-btn wb-ai-copy-inline"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            copyText(text);
          }}
          title="Copy"
          type="button"
        >
          <Copy size={12} />
        </button>
      </summary>
      <pre className="wb-ai-snapshot-text">{text}</pre>
    </details>
  );
}

/** Inline screenshot bubble. A browser tool saved a capture under the
 *  open workspace (qa-evidence/<file>.png); this fetches its bytes
 *  through the runner's raw-image route and renders them as a data URL.
 *  Failure paths all degrade to readable text — the path alone, never a
 *  broken <img> or a dead bubble: runner down, file deleted between
 *  capture and render, or no root recorded (a legacy entry). The
 *  module-level cache keeps the streaming re-renders (every delta
 *  re-renders the list) from re-fetching the same file — bounded, so a
 *  hundred-screenshot QA run cannot balloon memory. */
const IMAGE_CACHE_LIMIT = 40;
const imageDataUrlCache = new Map<string, string>();

function cacheImageDataUrl(key: string, url: string): void {
  if (imageDataUrlCache.has(key)) imageDataUrlCache.delete(key);
  imageDataUrlCache.set(key, url);
  while (imageDataUrlCache.size > IMAGE_CACHE_LIMIT) {
    const oldest = imageDataUrlCache.keys().next().value;
    if (oldest === undefined) break;
    imageDataUrlCache.delete(oldest);
  }
}

function ChatImage({
  entry,
  fallbackRoot,
}: {
  entry: { text: string; root?: string };
  fallbackRoot?: string;
}) {
  const key = `${entry.root ?? fallbackRoot ?? ""}::${entry.text}`;
  const [state, setState] = useState<{ url?: string; failed?: boolean }>(() =>
    imageDataUrlCache.has(key) ? { url: imageDataUrlCache.get(key) } : {},
  );
  useEffect(() => {
    if (state.url || state.failed) return;
    const root = entry.root ?? fallbackRoot;
    if (!root) {
      setState({ failed: true });
      return;
    }
    let cancelled = false;
    localFolder
      .readRawImage({ root, path: entry.text })
      .then((raw) => {
        if (cancelled) return;
        if (!raw) {
          setState({ failed: true });
          return;
        }
        const url = `data:${raw.mime};base64,${raw.content}`;
        cacheImageDataUrl(key, url);
        setState({ url });
      })
      .catch(() => {
        if (!cancelled) setState({ failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [key, state.url, state.failed, entry.root, entry.text, fallbackRoot]);

  const openFull = (): void => {
    if (!state.url) return;
    try {
      const [meta, b64] = state.url.split(",");
      const mime = /:(.*?);/.exec(meta)?.[1] ?? "image/png";
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
      window.open(blobUrl, "_blank");
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } catch {
      /* opening the full size is a nicety — never a crash */
    }
  };

  if (state.failed) {
    return (
      <p className="wb-ai-activity">
        <ImageOff size={11} aria-hidden="true" /> Screenshot unavailable — {entry.text}
      </p>
    );
  }
  if (!state.url) {
    return (
      <p className="wb-ai-activity muted">
        <ImageIcon size={11} aria-hidden="true" /> Loading screenshot — {entry.text}
      </p>
    );
  }
  return (
    <figure className="wb-ai-shot">
      <button
        aria-label="Open screenshot full size"
        className="wb-ai-shot-open"
        onClick={openFull}
        title="Open full size"
        type="button"
      >
        <img
          alt={`Screenshot ${entry.text}`}
          loading="lazy"
          onLoad={(event) => {
            // The bytes just landed — the shot must be visible the moment
            // it renders, not a "Loading…" stub swapped for something
            // below the fold. Only when the user is reading near the
            // bottom: someone scrolled up mid-run keeps their place.
            const list = document.querySelector<HTMLElement>(".wb-ai-messages");
            const figure = (event.currentTarget as HTMLElement).closest("figure");
            const listBox = list?.getBoundingClientRect();
            const figureBox = figure?.getBoundingClientRect();
            if (!list || !figure || !listBox || !figureBox) return;
            const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 160;
            if (!nearBottom || figureBox.top < listBox.bottom) return;
            figure.scrollIntoView({ block: "nearest", behavior: "smooth" });
          }}
          src={state.url}
        />
      </button>
      <figcaption className="wb-ai-shot-path">
        <span>{entry.text}</span>
        <button
          aria-label="Copy screenshot"
          className="wb-icon-btn wb-ai-copy-inline"
          onClick={() => {
            // Narrowing doesn't reach this closure — re-check the url.
            if (state.url) void copyImageDataUrl(state.url, entry.text);
          }}
          title="Copy image"
          type="button"
        >
          <Copy size={12} />
        </button>
      </figcaption>
    </figure>
  );
}

/** One selectable row of an AI question card (the BACKEND GATE). */
type AiChoice = { id: string; label: string; hint?: string };
type AiChoiceSpec = { multi?: boolean; options: AiChoice[]; answeredId?: string; recommendedId?: string };

/** Lenient parse of a ```wb-choices fenced block. Anything malformed →
 *  null — the renderer then falls back to a plain code box, never a crash. */
function parseChoiceSpec(raw: string): AiChoiceSpec | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const spec = parsed as { multi?: unknown; options?: unknown; answeredId?: unknown };
    if (!Array.isArray(spec.options) || spec.options.length === 0) return null;
    const options = spec.options
      .filter(
        (option): option is AiChoice =>
          !!option &&
          typeof option === "object" &&
          typeof (option as AiChoice).id === "string" &&
          typeof (option as AiChoice).label === "string",
      )
      .map((option) => ({
        id: option.id,
        label: option.label,
        ...(typeof option.hint === "string" && option.hint ? { hint: option.hint } : {}),
      }));
    if (options.length === 0) return null;
    return {
      multi: spec.multi === true,
      options,
      ...(typeof spec.answeredId === "string" && spec.answeredId ? { answeredId: spec.answeredId } : {}),
    };
  } catch {
    return null;
  }
}

/** Text for an assistant entry that keeps a choice card in the
 *  conversation: the question as a line, then a ```wb-choices fenced
 *  block. WITH answeredId the card renders resolved (picked row checked,
 *  rows disabled); WITHOUT one it renders live — re-answerable right in
 *  the history — so a DISMISSED card can be answered later in place.
 *  recommendedId drives the badge; pickerKind tags build-picker cards so
 *  a late answer routes back into the build flow. Entries persist via
 *  sessions, so reloads keep all of this readable. */
function resolvedChoiceEntryText(
  question: string,
  options: { id: string; label: string; hint?: string }[],
  answeredId?: string,
  recommendedId?: string,
  pickerKind?: string,
): string {
  const spec = JSON.stringify({
    options,
    ...(answeredId ? { answeredId } : {}),
    ...(recommendedId ? { recommendedId } : {}),
    ...(pickerKind ? { pickerKind } : {}),
  });
  return `${question}\n\n\`\`\`wb-choices\n${spec}\n\`\`\``;
}

/** Interactive answer card rendered from a ```wb-choices fenced block —
 *  the BACKEND GATE's options arrive as real clickable rows. One click
 *  selects (single-select by default; multi when the block says so), the
 *  send button answers through the NORMAL chat flow, and the chosen ids
 *  are baked back into the persisted entry (answeredId) so a restored
 *  session shows the card resolved, not re-askable. A trailing "অন্য
 *  কিছু" row opens a free-text input — anything the fixed list missed
 *  (a platform the card doesn't know, a combination, a constraint) can
 *  still be answered in the user's own words. */
function ChoiceCard({
  spec,
  rawBlock,
  disabled,
  onAnswer,
}: {
  spec: AiChoiceSpec;
  rawBlock: string;
  disabled?: boolean;
  onAnswer: (answerText: string, rawBlock: string, answeredId: string) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  /** The "অন্য কিছু" row's free text — its pseudo-id rides in `selected`
   *  like a real option, but the answer text comes from this field. */
  const [customText, setCustomText] = useState("");
  /** Double-submit guard: Enter-held-repeat or Enter+click in the same
   *  tick would fire two send() calls (React state is async) and start
   *  TWO runs on one answer. One answer ever, per mounted card. */
  const submittedRef = useRef(false);
  const CUSTOM_ID = "__custom__";
  const answered = spec.answeredId ?? "";
  const answeredIds = answered ? answered.split(",") : [];
  const customPicked = selected.includes(CUSTOM_ID);
  const customReady = customPicked && customText.trim().length > 0;
  const canSend =
    !answered && !disabled && selected.length > 0 && (!customPicked || customReady);
  const toggle = (id: string): void => {
    if (answered || disabled) return;
    setSelected((prev) =>
      spec.multi
        ? prev.includes(id)
          ? prev.filter((entry) => entry !== id)
          : [...prev, id]
        : prev.includes(id)
          ? []
          : [id],
    );
  };
  const sendAnswer = (): void => {
    if (submittedRef.current || !canSend) return;
    submittedRef.current = true;
    const picked = spec.options.filter((option) => selected.includes(option.id));
    const parts: string[] = [];
    // 500-char cap on the free text — a runaway essay would dominate the
    // next model turn; the chat box is the right place for long answers.
    if (customPicked) parts.push(customText.trim().slice(0, 500));
    for (const option of picked) parts.push(`${option.label}${option.hint ? ` — ${option.hint}` : ""}`);
    const answerText = parts.join("; ");
    const answeredId = [...selected].join(",");
    onAnswer(answerText, rawBlock, answeredId);
  };
  const isOn = (id: string): boolean =>
    answered ? answeredIds.includes(id) : selected.includes(id);
  return (
    <div className={`wb-ai-choices${answered ? " done" : ""}`}>
      {spec.options.map((option) => {
        const checked = isOn(option.id);
        return (
          <button
            aria-pressed={checked}
            className={`wb-ai-choice${checked ? " on" : ""}`}
            disabled={Boolean(answered) || disabled}
            key={option.id}
            onClick={() => toggle(option.id)}
            type="button"
          >
            <span aria-hidden="true" className="wb-ai-choice-box">
              {checked ? <Check size={11} /> : null}
            </span>
            <span className="wb-ai-choice-text">
              <span className="wb-ai-choice-label-row">
                <span className="wb-ai-choice-label">{option.label}</span>
                {spec.recommendedId === option.id ? (
                  <span className="wb-ai-choice-badge">Recommended</span>
                ) : null}
              </span>
              {option.hint ? <span className="wb-ai-choice-hint">{option.hint}</span> : null}
            </span>
          </button>
        );
      })}
      {/* অন্য কিছু — the escape hatch: select it and a free-text input
          opens so the user can answer beyond the fixed list. */}
      <button
        aria-pressed={customPicked || answeredIds.includes(CUSTOM_ID)}
        className={`wb-ai-choice${isOn(CUSTOM_ID) ? " on" : ""}`}
        disabled={Boolean(answered) || disabled}
        onClick={() => toggle(CUSTOM_ID)}
        type="button"
      >
        <span aria-hidden="true" className="wb-ai-choice-box">
          {isOn(CUSTOM_ID) ? <Check size={11} /> : null}
        </span>
        <span className="wb-ai-choice-text">
          <span className="wb-ai-choice-label">অন্য কিছু</span>
          <span className="wb-ai-choice-hint">তালিকার বাইরে কিছু হলে নিজে লিখুন</span>
        </span>
      </button>
      {customPicked && !answered && !disabled ? (
        <div className="wb-ai-choice-custom">
          <input
            autoFocus
            className="wb-ai-choice-custom-input"
            onChange={(event) => setCustomText(event.target.value)}
            onKeyDown={(event) => {
              // IME composition (Bengali/Chinese phonetic typing): Enter
              // while composing commits the candidate text — it must NOT
              // submit. Also ignore key-held repeats (double-submit).
              if (event.nativeEvent.isComposing || event.repeat) return;
              if (event.key === "Enter") {
                event.preventDefault();
                sendAnswer();
              }
            }}
            placeholder="নিজের উত্তর লিখুন… (যেমন: Appwrite, Mongo Atlas, Django…)"
            type="text"
            value={customText}
          />
        </div>
      ) : null}
      {answered ? (
        <p className="wb-ai-choices-done">
          <Check size={12} aria-hidden="true" /> উত্তর দেওয়া হয়েছে
        </p>
      ) : (
        <div className="wb-ai-choices-actions">
          <button
            className="wb-ai-choices-send"
            disabled={!canSend}
            onClick={sendAnswer}
            title="Send your selection as the reply"
            type="button"
          >
            <Send size={12} /> উত্তর পাঠান
          </button>
        </div>
      )}
    </div>
  );
}

function formatChatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Drop legacy welcome husks from a restored session — older builds
 *  persisted one as the first entry; it must never render as a bubble. */
function stripLegacyHusk(entries: ChatEntry[]): ChatEntry[] {
  return entries.filter(
    (entry) =>
      !(entry.role === "assistant" && LEGACY_WELCOME_TEXTS.has(entry.text)),
  );
}

/** Dependency-free rich rendering, block-aware: fenced code boxes
 *  (language label + copy button), markdown headings, bullet / numbered
 *  lists, `inline code`, **bold** and [links](url). Plain lines group
 *  into paragraphs. Built for narrow sidebars — compact margins. */
function renderRich(text: string, opts?: { onChoiceAnswer?: (answerText: string, rawBlock: string, answeredId: string) => void; choicesDisabled?: boolean }): ReactNode[] {
  const out: ReactNode[] = [];
  let key = 0;
  const segments = text.split("```");
  segments.forEach((segment, segmentIndex) => {
    if (segmentIndex % 2 === 1) {
      // Fenced code — the first line may carry a language tag.
      const newline = segment.indexOf("\n");
      const lang = newline !== -1 ? segment.slice(0, newline).trim() : "";
      const body = newline !== -1 ? segment.slice(newline + 1) : segment;
      // AI question card (BACKEND GATE): a wb-choices block renders as an
      // interactive checkbox card instead of a code box. Parse failure or
      // no handler falls through to the ordinary code box — never a crash.
      if (lang.toLowerCase() === "wb-choices" && opts?.onChoiceAnswer) {
        const spec = parseChoiceSpec(body.trim());
        if (spec) {
          out.push(
            <ChoiceCard
              disabled={opts.choicesDisabled}
              key={`choices-${key++}`}
              onAnswer={opts.onChoiceAnswer}
              rawBlock={body.trim()}
              spec={spec}
            />,
          );
          return;
        }
      }
      out.push(
        <div className="wb-ai-codebox" key={`code-${key++}`}>
          <div className="wb-ai-codebox-head">
            <span className="wb-ai-codebox-lang">{lang || "code"}</span>
            <button
              className="wb-ai-codebox-copy"
              onClick={() => copyText(body)}
              type="button"
            >
              Copy
            </button>
          </div>
          <pre className="wb-ai-code">
            <code>{body}</code>
          </pre>
        </div>,
      );
      return;
    }
    if (!segment) return;
    const lines = segment.split("\n");
    let paragraph: string[] = [];
    const flushParagraph = (): void => {
      if (paragraph.length === 0) return;
      out.push(
        <p className="wb-ai-msg-text" key={`p-${key++}`}>
          {renderInline(paragraph.join("\n"))}
        </p>,
      );
      paragraph = [];
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const heading = /^(#{1,3})\s+(.*)$/.exec(line);
      const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      const tableRow = /^\s*\|(.+)\|\s*$/.exec(line);
      if (heading) {
        flushParagraph();
        out.push(
          <p className={`wb-ai-h wb-ai-h${heading[1].length}`} key={`h-${key++}`}>
            {renderInline(heading[2])}
          </p>,
        );
        i += 1;
      } else if (tableRow) {
        flushParagraph();
        // Markdown table — gather the row run, drop the |---| separator
        // row, first remaining row becomes the header.
        const rows: string[][] = [];
        while (i < lines.length) {
          const row = /^\s*\|(.+)\|\s*$/.exec(lines[i]);
          if (!row) break;
          if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) {
            rows.push(row[1].split("|").map((cell) => cell.trim()));
          }
          i += 1;
        }
        if (rows.length > 0) {
          const [head, ...body] = rows;
          out.push(
            <table className="wb-ai-table" key={`t-${key++}`}>
              <thead>
                <tr>
                  {head.map((cell, cellIndex) => (
                    <th key={cellIndex}>{renderInline(cell)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {body.map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {row.map((cell, cellIndex) => (
                      <td key={cellIndex}>{renderInline(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>,
          );
        }
      } else if (bullet || numbered) {
        flushParagraph();
        const ordered = Boolean(numbered);
        const itemPattern = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*•]\s+(.*)$/;
        // Group the run of consecutive same-kind items into one list.
        const items: string[] = [];
        while (i < lines.length) {
          const item = itemPattern.exec(lines[i]);
          if (!item) break;
          items.push(item[1]);
          i += 1;
        }
        const ListTag = ordered ? "ol" : "ul";
        out.push(
          <ListTag className="wb-ai-list" key={`l-${key++}`}>
            {items.map((item, itemIndex) => (
              <li key={itemIndex}>{renderInline(item)}</li>
            ))}
          </ListTag>,
        );
      } else if (line.trim() === "") {
        flushParagraph();
        i += 1;
      } else {
        paragraph.push(line);
        i += 1;
      }
    }
    flushParagraph();
  });
  return out;
}

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  // **bold** · `code` · [label](https://…) — links only ever open
  // http(s) URLs in a new tab.
  const pattern = /(\*\*[^*]+\*\*|`[^`\n]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) out.push(text.slice(lastIndex, match.index));
    const token = match[0];
    if (token.startsWith("**")) {
      out.push(<strong key={`b${key++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`")) {
      out.push(<code className="wb-ai-inline-code" key={`c${key++}`}>{token.slice(1, -1)}</code>);
    } else {
      const link = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/.exec(token);
      if (link) {
        out.push(
          <a
            className="wb-ai-link"
            href={link[2]}
            key={`a${key++}`}
            rel="noreferrer noopener"
            target="_blank"
          >
            {link[1]}
          </a>,
        );
      }
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) out.push(text.slice(lastIndex));
  return out;
}

/** Fresh-chat BUILD PICKER — the "I want to build something" quick-start
 *  data. TWO levels: the user first picks a build TYPE, then sees that
 *  type's full CATEGORY card (the taxonomy below). The final pick rides
 *  into the chat prompt, so the AI's own APP IDEA CARD / BACKEND GATE
 *  sequence takes over from there. `phrase` builds the natural prompt
 *  ("I want to build an app in the … category"). */
type BuildCategory = { id: string; label: string; hint: string };
type BuildType = { id: string; label: string; hint: string; phrase: string; categories: BuildCategory[] };

const BUILD_TYPES: BuildType[] = [
  {
    id: "app",
    label: "App",
    hint: "ফিচার-সমৃদ্ধ application — todo, tracker, dashboard, chat",
    phrase: "an app",
    categories: [
      { id: "productivity", label: "Productivity", hint: "Task Manager, To-do, Notes" },
      { id: "education-learning", label: "Education & Learning", hint: "Learning, Quiz, Flashcards" },
      { id: "health-fitness", label: "Health & Fitness", hint: "Workout, Health Tracker" },
      { id: "finance-banking", label: "Finance & Banking", hint: "Expense Tracker, Budget" },
      { id: "business-enterprise", label: "Business & Enterprise", hint: "CRM, ERP, HRM" },
      { id: "social-community", label: "Social & Community", hint: "Social Network, Community" },
      { id: "communication", label: "Communication", hint: "Chat, Messaging, Video Call" },
      { id: "ecommerce-shopping", label: "E-commerce & Shopping", hint: "Online Store, Marketplace" },
      { id: "lifestyle", label: "Lifestyle", hint: "Daily Planner, Habit Tracker" },
      { id: "travel-navigation", label: "Travel & Navigation", hint: "Travel Planner, Booking" },
      { id: "food-restaurant", label: "Food & Restaurant", hint: "Food Delivery, Recipe" },
      { id: "entertainment", label: "Entertainment", hint: "Music, Video Streaming" },
      { id: "ai-automation", label: "AI & Automation", hint: "AI Assistant, AI Tools" },
      { id: "utility-tools", label: "Utility & Tools", hint: "Calculator, Converter" },
      { id: "real-estate", label: "Real Estate", hint: "Property Management" },
      { id: "news-media", label: "News & Media", hint: "News Reader, Magazine" },
      { id: "security-privacy", label: "Security & Privacy", hint: "Password Manager" },
      { id: "developer-tools", label: "Developer Tools", hint: "Code Editor, API Tools" },
    ],
  },
  {
    id: "website",
    label: "Website",
    hint: "landing page, portfolio, বা marketing site",
    phrase: "a website",
    categories: [
      { id: "business", label: "Business", hint: "Corporate websites" },
      { id: "portfolio", label: "Portfolio", hint: "Personal and professional portfolios" },
      { id: "ecommerce", label: "E-commerce", hint: "Online shopping websites" },
      { id: "blog", label: "Blog", hint: "Personal and professional blogs" },
      { id: "news-magazine", label: "News & Magazine", hint: "News portals" },
      { id: "education", label: "Education", hint: "Schools, Universities, Courses" },
      { id: "saas", label: "SaaS", hint: "Software-as-a-Service platforms" },
      { id: "landing-page", label: "Landing Page", hint: "Product and marketing pages" },
      { id: "agency", label: "Agency", hint: "Digital and creative agencies" },
      { id: "community", label: "Community", hint: "Forums and online communities" },
      { id: "documentation", label: "Documentation", hint: "Technical documentation" },
      { id: "non-profit", label: "Non-profit", hint: "NGO and charity websites" },
      { id: "entertainment", label: "Entertainment", hint: "Media and entertainment" },
      { id: "healthcare", label: "Healthcare", hint: "Hospital and clinic websites" },
      { id: "real-estate", label: "Real Estate", hint: "Property listing websites" },
      { id: "restaurant", label: "Restaurant", hint: "Restaurant and food websites" },
      { id: "travel", label: "Travel", hint: "Tourism and travel websites" },
      { id: "government", label: "Government", hint: "Government service portals" },
      { id: "directory", label: "Directory", hint: "Business and service directories" },
      { id: "event", label: "Event", hint: "Event and conference websites" },
    ],
  },
  {
    id: "game",
    label: "Game",
    hint: "ব্রাউজারে চলা খেলা — puzzle, arcade, quiz",
    phrase: "a game",
    categories: [
      { id: "action", label: "Action", hint: "Fast-paced action games" },
      { id: "adventure", label: "Adventure", hint: "Exploration and storytelling" },
      { id: "arcade", label: "Arcade", hint: "Classic arcade-style games" },
      { id: "puzzle", label: "Puzzle", hint: "Brain-teasing games" },
      { id: "strategy", label: "Strategy", hint: "Tactical and strategic games" },
      { id: "simulation", label: "Simulation", hint: "Real-world simulation" },
      { id: "racing", label: "Racing", hint: "Car, bike and racing games" },
      { id: "sports", label: "Sports", hint: "Football, Cricket, Basketball" },
      { id: "rpg", label: "Role-Playing (RPG)", hint: "Character-based progression" },
      { id: "educational", label: "Educational", hint: "Learning-based games" },
      { id: "casual", label: "Casual", hint: "Simple and relaxing games" },
      { id: "multiplayer", label: "Multiplayer", hint: "Online multiplayer games" },
      { id: "board-card", label: "Board & Card", hint: "Chess, Poker, Ludo" },
      { id: "platformer", label: "Platformer", hint: "Jumping and obstacle games" },
      { id: "survival", label: "Survival", hint: "Survival-based challenges" },
      { id: "horror", label: "Horror", hint: "Horror and suspense games" },
    ],
  },
  {
    id: "deck",
    label: "Deck / Slides",
    hint: "প্রেজেন্টেশন স্লাইড বা flashcard deck",
    phrase: "a deck (presentation slides)",
    categories: [
      { id: "business-proposal", label: "Business Proposal", hint: "Business proposals" },
      { id: "pitch-deck", label: "Pitch Deck", hint: "Startup and investor pitches" },
      { id: "sales-deck", label: "Sales Deck", hint: "Sales presentations" },
      { id: "marketing", label: "Marketing", hint: "Marketing strategies" },
      { id: "education", label: "Education", hint: "Educational presentations" },
      { id: "training", label: "Training", hint: "Employee and professional training" },
      { id: "company-profile", label: "Company Profile", hint: "Company introduction" },
      { id: "project-report", label: "Project Report", hint: "Project progress and reports" },
      { id: "financial-report", label: "Financial Report", hint: "Financial presentations" },
      { id: "strategy", label: "Strategy", hint: "Business strategies" },
      { id: "product-showcase", label: "Product Showcase", hint: "Product presentations" },
      { id: "portfolio", label: "Portfolio", hint: "Work and achievement showcase" },
      { id: "research", label: "Research", hint: "Research findings" },
      { id: "case-study", label: "Case Study", hint: "Real-world case studies" },
      { id: "conference", label: "Conference", hint: "Conference presentations" },
      { id: "personal", label: "Personal", hint: "Personal presentations" },
    ],
  },
  {
    id: "slider",
    label: "Slider",
    hint: "image carousel / slider component",
    phrase: "a slider (carousel)",
    categories: [
      { id: "hero-slider", label: "Hero Slider", hint: "Homepage hero banners" },
      { id: "product-slider", label: "Product Slider", hint: "Product showcases" },
      { id: "product-gallery", label: "Product Gallery", hint: "Product image galleries" },
      { id: "testimonial-slider", label: "Testimonial Slider", hint: "Customer reviews" },
      { id: "team-slider", label: "Team Slider", hint: "Team member showcases" },
      { id: "portfolio-slider", label: "Portfolio Slider", hint: "Creative work showcases" },
      { id: "brand-slider", label: "Brand Slider", hint: "Brand and partner logos" },
      { id: "blog-slider", label: "Blog Slider", hint: "Featured blog posts" },
      { id: "news-slider", label: "News Slider", hint: "Latest news" },
      { id: "image-slider", label: "Image Slider", hint: "Image galleries" },
      { id: "video-slider", label: "Video Slider", hint: "Video showcases" },
      { id: "promotional-slider", label: "Promotional Slider", hint: "Offers and promotions" },
      { id: "feature-slider", label: "Feature Slider", hint: "Product features" },
      { id: "client-slider", label: "Client Slider", hint: "Client showcases" },
      { id: "event-slider", label: "Event Slider", hint: "Upcoming events" },
      { id: "review-slider", label: "Review Slider", hint: "Ratings and reviews" },
    ],
  },
];

/** Speak-first greetings for the build picker — DYNAMIC on two axes:
 *  the language follows the USER's own words (the most recent user text
 *  across this project's prior sessions decides: Bengali script or
 *  Banglish keywords → Bengali, plain English → English, no history →
 *  Bengali, this panel's home audience), and the wording rotates per
 *  click so repeat visits never hear the same line twice. */
const BANGLISH_HINTS =
  /\b(koro|kore|korbo|korlam|korchen|korchhi|amar|ami|tumi|apni|apnar|banate|banabo|banao|chai|chahi|dekho|dekhi|dekhen|lagbe|hobe|hocche|kichu|kotha|bolo|bolbo|bolchen|dao|din|ekta|jeta|shei|oi|kibhabe|kothay|kaj|bhalo|valo|shuru|shohoj|parbo|pari|dorkar|proyojon|bujhe|bujhci)\b/;
const BUILD_GREETINGS: Record<"bn" | "en", string[]> = {
  bn: [
    "স্বাগতম! 🙌 চমৎকার সিদ্ধান্ত — চলুন একসাথে কিছু সুন্দর বানাই।\n\nপ্রথমে শুধু এটুকু ঠিক করে নিন আপনি কী বানাতে চান — নিচের কার্ডে কয়েকটা বিভাগ দিয়ে দিয়েছি, পছন্দ হলে ক্লিক করে নিন। আর মনে নিজের কোনো আইডিয়া গজালে সেটাও লিখে দিতে পারেন; আমি ঠিক সেই ভাবনা থেকেই কাজ শুরু করে দেব। 😊",
    "বাহ, দারুণ উদ্যোগ! 🎉 চলুন ভেবে বসি আমরা কী বানাবো। নিচের কার্ডে বিভাগগুলো সাজিয়ে রেখেছি — পছন্দেরটায় ক্লিক করে নিন, অথবা মনের আইডিয়াটা নিজের ভাষায় লিখে দিন; সেখান থেকেই কাজ শুরু হবে। ✨",
    "অসাধারণ! 😊 শুরুর আগে শুধু একটা পথ ঠিক করে নিই — আপনি কী বানাতে চান? নিচের কার্ডে অপশনগুলো পাবেন; মনের মতো কিছু থাকলে টাইপ করে বলুন, আমি ঠিক সেই দিকেই এগোবো। 🚀",
    "চলুন কিছু বানাই! 🛠️ প্রথম ধাপটা ছোট — শুধু বলুন কী বানাবেন। নিচে বিভাগের কার্ড খুলে দিয়েছি, আর নিজের বানানো আইডিয়া থাকলে সেটাও আমার কাছে সমান ভালো; যেভাবে খুশি শুরু করুন। 🙌",
  ],
  en: [
    "Welcome! 🙌 Great decision — let's build something lovely together.\n\nFirst, just pick WHAT to build: the card below has a few categories — click the one that fits. If an idea of your own is already brewing, type it instead and I'll start exactly there. 😊",
    "Ooh, exciting! 🎉 Let's figure out what we're making. The card below lists a few categories — click whichever fits, or simply describe your idea in your own words and I'll run with it. ✨",
    "Love it! 😊 One quick thing before we dive in — what should we build? Pick a category from the card below, or tell me your idea in your own words and we'll go from there. 🚀",
    "Let's make something! 🛠️ The first step is small — just tell me what to build. The category card is open below, and a custom idea of your own works just as well; start whichever way feels right. 🙌",
  ],
};
/** The greeting/dismiss language follows the user's own words: the most
 *  recent user text across this project's prior sessions decides —
 *  Bengali script or Banglish keywords → Bengali, plain English →
 *  English, no history → Bengali (this panel's home audience). */
function detectLanguage(sessions: AiSession[]): "bn" | "en" {
  outer: for (const session of sessions) {
    for (let index = session.entries.length - 1; index >= 0; index -= 1) {
      const entry = session.entries[index];
      if (entry.role !== "user") continue;
      return /[ঀ-৿]/.test(entry.text) || BANGLISH_HINTS.test(entry.text.toLowerCase())
        ? "bn"
        : "en";
    }
  }
  return "bn";
}
function pickLine(pool: string[]): string {
  return pool[Math.floor(Math.random() * pool.length)];
}
/** FALLBACK lines for the panel's speak-first moments — used ONLY when
 *  the model itself is unreachable (gateway down, timeout, empty reply).
 *  The primary voice is speakFromModel: the model writes the moment's
 *  line live. These pools keep the flow moving when it can't. */
function fallbackLine(
  kind: "greeting" | "typePick" | "dismiss",
  sessions: AiSession[],
  label?: string,
): string {
  const language = detectLanguage(sessions);
  const pool =
    kind === "greeting"
      ? BUILD_GREETINGS[language]
      : kind === "typePick"
        ? TYPE_PICK_LINES[language]
        : DISMISS_LINES[language];
  const line = pickLine(pool);
  return label ? line.split("{label}").join(label) : line;
}
/** Type-pick transition lines — FALLBACK pool (primary voice is
 *  speakFromModel). {label} becomes the chosen type's name. */
const TYPE_PICK_LINES: Record<"bn" | "en", string[]> = {
  bn: [
    "চমৎকার — {label} হলো! 👌 এবার ঠিক করুন কোন বিভাগে কাজ করবেন — অপশনগুলো নিচের কার্ডে।",
    "{label} পিক হলো ✅ দারুণ! এবার শুধু বিভাগটা বেছে নিন — নিচের কার্ডে সব সাজানো আছে।",
  ],
  en: [
    "Great choice — {label}! 👌 Now pick which category of {label} we're building — the options are on the card below.",
    "{label} it is ✅ Now just choose the category — everything's laid out on the card below.",
  ],
};
/** Dismiss notes — FALLBACK pool (primary voice is speakFromModel). */
const DISMISS_LINES: Record<"bn" | "en", string[]> = {
  bn: [
    "কার্ডটা উপরে কথার ভেতরেই রেখে দিলাম — পরে মন বদলালে সরাসরি ওখানেই উত্তর দিন, অথবা লিখে দিলেও চলবে।",
    "ঠিক আছে, তাড়াহুড়া নেই 😊 প্রশ্ন আর কার্ড দুটোই ওপরে কথার ভেতরে জমা আছে — খুশি হলে ওখানেই ক্লিক করে উত্তর দিন, বা লিখে জানান।",
    "কোনো সমস্যা নেই! কার্ডটা কথোপকথনেই রেখে দিয়েছি — সিদ্ধান্তটা মাথায় আসতেই ওই কার্ডে উত্তর দিলে কাজ আবার চলতে বসবে। ✨",
  ],
  en: [
    "No rush 😊 I've kept the card right up there in the conversation — answer it in place whenever you're ready, or just type your pick.",
    "All good! The question and card stay in the thread above — click your answer there later, or type it and we'll move on. ✨",
    "Sure — take your time. The card lives in the conversation now; answering it in place (or typing) restarts the flow instantly. 🙌",
  ],
};

export function AiPanel({ projectId, root, activePath, cursorLine, readCurrent, onProposeEdit, onApplyEdit, onExec, onOpenFile, onEvidenceSaved, onWorkspaceMutated, onClose, proposals, onAcceptAll, onRejectAll, onReview, reviewing }: {
  /** Project id — sessions persist keyed by it. */
  projectId: string;
  /** Absolute workspace root (null = no folder open). */
  root: string | null;
  /** The file on screen — auto-attached as context. */
  activePath: string | null;
  /** 1-based cursor line on screen. */
  cursorLine: number;
  /** Load + return current content (proposal baselines). */
  readCurrent: (path: string) => Promise<string>;
  onProposeEdit: (path: string, content: string, summary: string) => void;
  /** AUTO mode: write the file to disk immediately (no review card). */
  onApplyEdit: (path: string, content: string) => void;
  /** Blocking exec — output mirrors into the Output panel. */
  onExec: (command: string) => Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    truncated: boolean;
  }>;
  onOpenFile: (path: string) => Promise<void>;
  /** Files just landed on disk behind the app's back (the AI's
   *  qa-evidence/ screenshots) — the Explorer re-lists so they show. */
  onEvidenceSaved: () => void;
  /** A mutating tool (exec/clone/delete/rename) finished — the host
   *  schedules a debounced Explorer re-list so the sidebar stays live. */
  onWorkspaceMutated?: () => void;
  onClose: () => void;
  /** The AI-proposed file changes awaiting review. */
  proposals: AiProposal[];
  /** Write + save every proposed file. */
  onAcceptAll: () => void;
  /** Discard every proposed file. */
  onRejectAll: () => void;
  /** Open the diff-review surface in the editor. */
  onReview: () => void;
  /** True while the review surface is open (hides the card's CTA). */
  reviewing: boolean;
}) {
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [history, setHistory] = useState<AiHistoryEntry[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  /** Polled — the editor's selection changes don't re-render this panel. */
  const [hasSelection, setHasSelection] = useState(false);
  /** Live progress while the AI works — seconds elapsed + current step,
   *  so "working" is visibly different from "stuck". */
  const [elapsed, setElapsed] = useState(0);
  const [currentStep, setCurrentStep] = useState("");
  /** "thinking" while the model call is in flight, "tools" while tools run. */
  const [phase, setPhase] = useState<"thinking" | "tools" | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  /** Approval-mode dropdown open state (the header's Manual/Auto picker). */
  const [modeOpen, setModeOpen] = useState(false);
  /** Which menu section is expanded: "sessions" | "skills" | "memory" | null. */
  const [openSection, setOpenSection] = useState<"sessions" | "skills" | "memory" | null>(null);
  /** Saved sessions (localStorage, per project). */
  const [sessions, setSessions] = useState<AiSession[]>([]);
  const [sessionId, setSessionId] = useState<string>(() => newSessionId());
  const [createdAt, setCreatedAt] = useState(() => Date.now());
  /** OPEN SESSION TABS — multiple chats alive at once (VS Code/Claude
   *  style). Switching tabs swaps conversations instantly; each session
   *  keeps its own history in the registry. */
  const [openTabs, setOpenTabs] = useState<{ id: string; title: string }[]>([]);
  /** Persistent project memory — injected into every turn's system prompt. */
  const [memory, setMemory] = useState<AiMemoryEntry[]>([]);
  /** User-authored skills (localStorage, per project). */
  const [skills, setSkills] = useState<AiSkill[]>([]);
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillPrompt, setNewSkillPrompt] = useState("");
  /** PLAN MODE — when on, the next task first produces a plan that the
   *  user approves before any tool runs. Both fields persist per
   *  project: a produced plan must survive a reload, because the
   *  approval card IS the user's pending decision. */
  const [planMode, setPlanMode] = useState(false);
  const [pendingPlan, setPendingPlan] = useState<string | null>(null);
  /** PENDING USER CHOICE — the ask_user_choice card (the BACKEND GATE's
   *  mechanical form). The model's turn ended awaiting this pick; it
   *  persists per project so a reload doesn't lose the question. */
  const [pendingChoice, setPendingChoice] = useState<AiPendingChoice | null>(null);
  /** Fresh-chat BUILD PICKER — the "I want to build something" quick
   *  start. Pure panel state: open card, pick a build type, the pick
   *  flows through the normal send() flow as a user message. */
  const [buildPickerOpen, setBuildPickerOpen] = useState(false);
  /** The build TYPE whose CATEGORY card is showing (null = the type
   *  card is showing). Two-level picker: type → category → chat. */
  const [buildKind, setBuildKind] = useState<string | null>(null);
  /** SPEECH PLAYING — a model-voiced panel line is mid-stream. While it
   *  plays, the picker card area stays EMPTY: the next card may only
   *  appear after the last word of the speech lands (user rule: the
   *  speech finishes first, then the card). */
  const [speechPlaying, setSpeechPlaying] = useState(false);
  /** APPROVAL MODE — "manual" = edits land as Accept/Reject diff cards;
   *  "auto" = edits write to disk directly, no gate. Persisted per
   *  project so the choice survives reloads. DEFAULT "auto": the gate
   *  stalled autonomous runs on unaccepted diff cards while the model
   *  re-verified in circles; the user asked for auto as the default. */
  const [approvalMode, setApprovalMode] = useState<AiApprovalMode>("auto");
  /** Memory page quick-add box. */
  const [newMemoryText, setNewMemoryText] = useState("");
  /** The session restored on mount — once true, saves start flowing.
   *  Declared BEFORE the save effects so they can guard on it: on a
   *  fresh mount the save effects must not fire with default state and
   *  clobber the persisted values before the restore effect reads them
   *  (that race reset the approval mode to Manual on every reload). */
  const restoredRef = useRef(false);
  /** STATE mirror of restoredRef — persist effects guard on this so they
   *  never fire with the component's INITIAL state on the mount commit:
   *  restoredRef flips true inside the restore effect in the SAME commit,
   *  so a guard on the ref let the tab-persist effect run with
   *  openTabs=[] and a fresh sessionId — writing an empty strip over the
   *  saved one and collapsing every open tab to one (observed live via
   *  an instrumented localStorage.setItem stack). A state flip lands in
   *  the NEXT commit, after the restore's setStates, so the persist
   *  effects always see the restored values. */
  const [sessionsRestored, setSessionsRestored] = useState(false);
  /** The approval mode loaded from storage on restore. Saves are skipped
   *  while the state still equals it — a stale re-run of the save effect
   *  (StrictMode remount, project switch) must never write the
   *  pre-hydration default back over the persisted value. */
  const loadedApprovalRef = useRef<AiApprovalMode>("auto");
  /** Same guard for the plan-state persistence. */
  const loadedPlanRef = useRef<{ planMode: boolean; pendingPlan: string | null; pendingChoice: AiPendingChoice | null }>({
    planMode: false,
    pendingPlan: null,
    pendingChoice: null,
  });
  useEffect(() => {
    if (!projectId) return;
    if (
      planMode === loadedPlanRef.current.planMode &&
      pendingPlan === loadedPlanRef.current.pendingPlan &&
      pendingChoice === loadedPlanRef.current.pendingChoice
    ) {
      return;
    }
    savePlanState(projectId, { planMode, pendingPlan, pendingChoice });
    loadedPlanRef.current = { planMode, pendingPlan, pendingChoice };
  }, [projectId, planMode, pendingPlan, pendingChoice]);
  useEffect(() => {
    if (!projectId || approvalMode === loadedApprovalRef.current) return;
    saveApprovalMode(projectId, approvalMode);
    loadedApprovalRef.current = approvalMode;
  }, [projectId, approvalMode]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** ALWAYS-FRESH proposal list for send()'s closing summary — send runs
   *  for minutes, and a plain `proposals` reference inside it is the
   *  render snapshot from the moment send() was CALLED, so proposals
   *  created MID-RUN were invisible to the "awaiting review" activity
   *  line (it either never fired or showed a stale count). The ref is
   *  reassigned on every render, so the async body reads the live list. */
  const proposalsRef = useRef(proposals);
  proposalsRef.current = proposals;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  /** Text files attached via the paperclip — their content joins the
   *  next message as fenced blocks (capped; binary files are refused). */
  const [attachments, setAttachments] = useState<{ name: string; content: string }[]>([]);
  /** Aborts the in-flight AI turn — the Stop control. */
  const abortRef = useRef<AbortController | null>(null);
  // The Settings-saved AI gateway config — attached to every model call.
  const aiConfigQuery = useUserAiConfig();
  const gatewayConfig = aiConfigQuery.data ?? undefined;
  // HOST PROJECT identity — which Lattice project/env this panel lives
  // in, plus its tracked feature names. Injected into the system prompt
  // so the AI can answer "which project are you in" and reason about
  // what the tracked app might be, with or without a folder open.
  // Shares the React Query cache with every other useProject/
  // useProjectFeatures call — no extra network cost.
  const activeEnv = useActiveEnv();
  const projectQuery = useProject(projectId);
  const featuresQuery = useProjectFeatures(projectId, activeEnv?.envSlug);
  // Tracked-feature management — the SAME mutations the Features page
  // uses, so tester guards, cache invalidation and inbox notifications
  // apply to AI-driven creates/renames/deletes identically.
  const createFeatureMutation = useCreateFeature();
  const updateFeatureMutation = useUpdateFeature();
  const deleteFeatureMutation = useDeleteFeature();
  // Flows — project-wide read for name resolution, plus the same three
  // mutations the Features page uses (tester guards, cascades and cache
  // invalidation all inherited).
  const flowsQuery = useProjectFlows(projectId, activeEnv?.envSlug);
  const createFlowMutation = useCreateFlow();
  const updateFlowMutation = useUpdateFlow();
  const deleteFlowMutation = useDeleteFlow();
  // Test cases — the spreadsheet's own mutations (no tester guard: testers
  // author cases by design). Reads go through fetchTestCases (fresh
  // gateway fetch) so mid-run writes are visible to the next tool call.
  const addTestCaseMutation = useAddTestCase();
  const updateTestCaseMutation = useUpdateTestCase();
  const deleteTestCaseMutation = useDeleteTestCase();
  const queryClient = useQueryClient();
  const { currentUser } = useAuth();
  const userId = currentUser?.id ?? "";
  // ── Cloud session mirror (Blocks Data `AiSession`) ──
  // localStorage stays the working store (instant, offline-safe); the
  // cloud copy makes a conversation survive browser moves AND the
  // reload-mid-run case where the restored session's history was stale.
  // Cloud reads MERGE into the mirror (newer updatedAt wins per session,
  // the OPEN session is never clobbered from the cloud while busy);
  // cloud writes are debounced mirrors of every persisted change.
  const saveAiSessionMutation = useSaveAiSession();
  const deleteAiSessionMutation = useDeleteAiSession();
  const deleteAiSessionRef = useRef(deleteAiSessionMutation);
  deleteAiSessionRef.current = deleteAiSessionMutation;
  const cloudSessionsQuery = useAiSessionsQuery(userId, projectId, restoredRef.current);
  const cloudSaveTimerRef = useRef<number | null>(null);
  const saveAiSessionRef = useRef(saveAiSessionMutation);
  saveAiSessionRef.current = saveAiSessionMutation;
  /** Await the feature-list refetch the mutations' invalidation kicked
   *  off. mutateAsync resolves when the CACHE is invalidated, but the
   *  refetch lands later — observed live, the AI's very next tool call
   *  read the STALE list (old names), concluded a rename that HAD
   *  applied "didn't happen", and burned 4 turns probing. Awaiting the
   *  refetch makes findFeature see reality on the next call. */
  const refreshFeatureList = async (): Promise<void> => {
    await queryClient.refetchQueries({ queryKey: ["features", userId, projectId] });
  };
  /** Exact case-insensitive name → feature row. Returns an error string
   *  when the name matches nothing (with the available names listed) or
   *  is ambiguous — the AI tool relays it verbatim for self-correction.
   *  The model only ever sees feature NAMES, so the panel — not the
   *  model — resolves the real record id here. */
  const findFeature = (name: string): { feature: Feature } | { error: string } => {
    // LIVE cache read — NOT the render-captured featuresQuery.data. The
    // deps close over THIS render's query results for the whole send, so
    // a list captured before the run can't see records the same run
    // created (observed live: feature created, then a flow under it in
    // the SAME run mislabeled the fresh feature "not in scope").
    // getQueryData sees whatever refreshFeatureList has already fetched.
    const list =
      queryClient.getQueryData<Feature[]>(
        queryKeys.features(userId, projectId, activeEnv?.envSlug),
      ) ?? [];
    const matches = list.filter(
      (feature) => feature.name.trim().toLowerCase() === name.trim().toLowerCase(),
    );
    if (matches.length === 0) {
      const names = list.slice(0, 15).map((feature) => `"${feature.name}"`).join(", ");
      return {
        error: `No tracked feature named "${name}" in this project scope. Tracked features: ${names || "(none)"}.`,
      };
    }
    if (matches.length > 1) {
      return {
        error: `Multiple tracked features named "${name}" exist — rename one via the Features page first, then retry.`,
      };
    }
    return { feature: matches[0] };
  };
  /** featureName + flowName → resolved pair. Feature resolution first
   *  (its error names the tracked features), then the flow within that
   *  feature's scope — an unknown flow error lists the feature's actual
   *  flows so the AI can self-correct on the next turn. */
  const findFlow = (
    featureName: string,
    flowName: string,
  ): { feature: Feature; flow: Flow } | { error: string } => {
    const featureResolved = findFeature(featureName);
    if ("error" in featureResolved) return featureResolved;
    // Same live-cache rule as findFeature — useProjectFlows' key is the
    // features key with "flows" appended (see hooks.ts).
    const featureFlows = (
      queryClient.getQueryData<Flow[]>([
        ...queryKeys.features(userId, projectId, activeEnv?.envSlug),
        "flows",
      ]) ?? []
    ).filter((flow) => flow.featureId === featureResolved.feature.id);
    const flowMatches = featureFlows.filter(
      (flow) => flow.name.trim().toLowerCase() === flowName.trim().toLowerCase(),
    );
    if (flowMatches.length === 0) {
      const names = featureFlows
        .slice(0, 12)
        .map((flow) => `"${flow.name}"`)
        .join(", ");
      return {
        error: `Feature "${featureResolved.feature.name}" has no flow named "${flowName}". Its flows: ${names || "(none)"}.`,
      };
    }
    if (flowMatches.length > 1) {
      return {
        error: `Multiple flows named "${flowName}" exist under "${featureResolved.feature.name}" — rename one via the Features page first, then retry.`,
      };
    }
    return { feature: featureResolved.feature, flow: flowMatches[0] };
  };
  /** Per-feature flow list refetch — the flow mutations invalidate the
   *  ["flows", userId, featureId] cache, but the refetch lands later;
   *  awaiting it keeps the Features page's flow rows (and any follow-up
   *  AI call) honest, same rationale as refreshFeatureList. */
  const refreshFeatureFlows = async (featureId: string): Promise<void> => {
    await queryClient.refetchQueries({ queryKey: queryKeys.flows(userId, featureId) });
  };
  /** Resolve a test case by title inside an already-resolved flow —
   *  FRESH gateway fetch (not cache), so a case written earlier in the
   *  same AI run is visible to the next tool call. */
  const findCaseInFlow = async (
    flowId: string,
    flowTitle: string,
    caseTitle: string,
  ): Promise<{ row: TestCase } | { error: string }> => {
    const cases = await fetchTestCases(flowId);
    const matches = cases.filter(
      (c) => c.title.trim().toLowerCase() === caseTitle.trim().toLowerCase(),
    );
    if (matches.length === 0) {
      const names = cases.slice(0, 12).map((c) => `"${c.title}"`).join(", ");
      return {
        error: `Flow "${flowTitle}" has no test case named "${caseTitle}". Its cases: ${names || "(none)"}.`,
      };
    }
    if (matches.length > 1) {
      return {
        error: `Multiple test cases named "${caseTitle}" exist under "${flowTitle}" — rename one via the Test Cases sheet first, then retry.`,
      };
    }
    return { row: matches[0] };
  };
  const featureNames = useMemo(
    () =>
      (featuresQuery.data ?? [])
        .map((feature) => feature.name)
        .filter(Boolean)
        .slice(0, 25),
    [featuresQuery.data],
  );
  const aiProject = projectQuery.data?.name
    ? {
        name: projectQuery.data.name,
        env: activeEnv?.envSlug,
        features: featureNames,
      }
    : undefined;
  /** Cross-session recall — one digest line per OTHER session, newest
   *  first, injected into every run's system prompt as PRIOR
   *  CONVERSATIONS. A fresh chat therefore knows what earlier
   *  conversations covered without any of their raw history. */
  const priorSessionDigest = useMemo(
    () =>
      sessions
        .filter((session) => session.id !== sessionId)
        .filter((session) => session.entries.some((entry) => entry.role === "user"))
        .slice(0, 12)
        .map((session) => {
          const lastAssistant = [...session.entries]
            .reverse()
            .find((entry) => entry.role === "assistant");
          const outcome = (lastAssistant?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
          const when = new Date(session.updatedAt || session.createdAt).toLocaleDateString();
          return `• [${when}] "${session.title}"${outcome ? ` → শেষ অবস্থা: ${outcome}` : ""}`;
        }),
    [sessions, sessionId],
  );
  /** Editor-aware context toggle (menu). On by default — Claude-like. */
  const [includeFileContext, setIncludeFileContext] = useState(true);

  // ── Session persistence ────────────────────────────────────────────
  // Restore the newest saved session on mount AND on project switch (a
  // stale conversation must never leak across projects); persist on
  // every turn completion. Restored entries have any half-streamed
  // bubble sealed — a mid-run unmount flush can persist the flag, and
  // an open bubble would swallow the NEXT turn's deltas.
  const sealEntries = (entries: ChatEntry[]): ChatEntry[] =>
    entries.map((entry) => {
      if (entry.role === "assistant" && entry.streaming) {
        // Sealing drops ONLY the streaming flag — ts/durationMs must
        // survive (they render under the bubble after restore).
        const { streaming: _sealed, ...rest } = entry;
        void _sealed;
        return rest;
      }
      return entry;
    });
  useEffect(() => {
    if (!projectId) return;
    restoredRef.current = true;
    setSessionsRestored(true);
    const saved = loadSessions(projectId);
    setSessions(saved);
    // Memory, skills and plan state are per-project too — a stale
    // project's facts must never leak into this one. The plan state is
    // LOADED (not reset): a produced plan survives reloads and view
    // switches, because the approval card is the user's pending decision.
    setMemory(loadMemory(projectId));
    setSkills(loadSkills(projectId));
    const plan = loadPlanState(projectId);
    setPlanMode(plan.planMode);
    setPendingPlan(plan.pendingPlan);
    setPendingChoice(plan.pendingChoice);
    loadedPlanRef.current = plan;
    const loadedApproval = loadApprovalMode(projectId);
    loadedApprovalRef.current = loadedApproval;
    setApprovalMode(loadedApproval);
    if (saved.length > 0) {
      const last = saved[0];
      // Restore the FULL open-tab strip — refresh used to collapse it to
      // a single tab (live-observed). Saved tab ids resolve against the
      // stored sessions (deleted ones drop out); the saved ACTIVE id
      // wins over "newest" when it still exists.
      const byId = new Map(saved.map((session) => [session.id, session]));
      const tabState = loadOpenTabs(projectId);
      const restoredTabs = tabState.ids
        .map((id) => byId.get(id))
        .filter((session): session is AiSession => Boolean(session))
        .map((session) => ({ id: session.id, title: session.title }));
      if (!restoredTabs.some((tab) => tab.id === last.id)) {
        restoredTabs.unshift({ id: last.id, title: last.title });
      }
      const activeId =
        tabState.activeId && byId.has(tabState.activeId) ? tabState.activeId : last.id;
      const activeSession = byId.get(activeId) ?? last;
      setSessionId(activeSession.id);
      setEntries(stripLegacyHusk(sealEntries(activeSession.entries)));
      setHistory(activeSession.history);
      setCreatedAt(activeSession.createdAt || Date.now());
      setOpenTabs(restoredTabs);
    } else {
      // Fresh project: a brand-new empty chat — never carry the previous
      // project's conversation across the switch.
      const fresh = newSessionId();
      setSessionId(fresh);
      setEntries([]);
      setHistory([]);
      setCreatedAt(Date.now());
      setOpenTabs([{ id: fresh, title: "New chat" }]);
    }
  }, [projectId]);

  // Latest snapshot refs — the unmount flush reads these (view switch
  // mid-AI-run must never lose the conversation).
  const saveRef = useRef({
    sessionId,
    createdAt,
    entries,
    history,
    root,
    userId,
  });
  saveRef.current = { sessionId, createdAt, entries, history, root, userId };

  /** Debounced cloud mirror of the ACTIVE session — every persisted
   *  change reschedules; the timer fires one upsert against the
   *  latest `saveRef` snapshot. Failure-tolerant by design: the hook's
   *  error is swallowed here because the localStorage mirror already
   *  holds the write (cloud is a durability layer, not a gate). */
  const scheduleCloudSave = (title: string): void => {
    if (!userId || !projectId) return;
    if (cloudSaveTimerRef.current !== null) window.clearTimeout(cloudSaveTimerRef.current);
    cloudSaveTimerRef.current = window.setTimeout(() => {
      cloudSaveTimerRef.current = null;
      const snap = saveRef.current;
      if (!snap.entries.some((entry) => entry.role === "user")) return;
      const updatedAt = Date.now();
      saveAiSessionRef.current.mutate({
        userId: snap.userId,
        projectId,
        sessionId: snap.sessionId,
        title,
        createdAt: snap.createdAt,
        updatedAt,
        dataJson: JSON.stringify({
          id: snap.sessionId,
          title,
          createdAt: snap.createdAt,
          updatedAt,
          entries: snap.entries,
          history: snap.history,
        }),
      });
    }, 2500);
  };

  // Cloud → mirror merge. When the cloud read lands, sessions NEWER than
  // their local copy overwrite it — that is what carries a conversation
  // across browsers/profiles. The OPEN session is skipped (its truth is
  // the in-memory state, possibly mid-run). Cloud failures are handled
  // in the hook: the mirror just stays as-is.
  useEffect(() => {
    const cloud = cloudSessionsQuery.data;
    if (!cloud || cloud.length === 0 || !projectId) return;
    let local = loadSessions(projectId);
    let changed = false;
    for (const row of cloud) {
      if (row.sessionId === sessionId) continue;
      let parsed: AiSession | null = null;
      try {
        parsed = JSON.parse(row.dataJson) as AiSession;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.entries)) continue;
      const mine = local.find((session) => session.id === parsed!.id);
      if (!mine || row.updatedAt > mine.updatedAt) {
        local = [
          { ...parsed, updatedAt: Math.max(parsed.updatedAt ?? 0, row.updatedAt) },
          ...local.filter((session) => session.id !== parsed!.id),
        ];
        changed = true;
      }
    }
    if (changed) {
      // Mirror the store's own 20-session cap (aiSessions.MAX_SESSIONS).
      const capped = local.slice(0, 20);
      saveSessions(projectId, capped);
      setSessions(capped);
    }
  }, [cloudSessionsQuery.data, projectId, sessionId]);

  useEffect(() => {
    if (!projectId || !sessionsRestored) return;
    // NEVER persist a welcome-only session — that husk would hijack the
    // next restore (it carried the newest timestamp).
    if (!entries.some((entry) => entry.role === "user")) return;
    const title =
      entries.find((entry) => entry.role === "user")?.text ||
      titleFromPrompt("New chat");
    const savedList = upsertSession(projectId, {
      id: sessionId,
      title,
      createdAt,
      updatedAt: Date.now(),
      entries,
      history,
    });
    setSessions(savedList);
    // Keep the tab strip's label in step with the auto-generated title.
    const savedCurrent = savedList.find((session) => session.id === sessionId);
    if (savedCurrent) {
      setOpenTabs((tabs) =>
        tabs.map((tab) => (tab.id === sessionId ? { ...tab, title: savedCurrent.title } : tab)),
      );
    }
    // Cloud mirror of the same change (debounced — bursts of entries/
    // history updates while a run streams collapse into one upsert).
    scheduleCloudSave(savedCurrent?.title ?? title);
  }, [projectId, entries, history, sessionId, createdAt]);

  // Persist the open-tab strip on every change (new tab, close, switch,
  // rename) — restore reads this back after a refresh. Guarded on the
  // restored STATE (not the ref) so the mount-commit can never write the
  // component's initial empty strip over the saved one.
  useEffect(() => {
    if (!projectId || !sessionsRestored) return;
    saveOpenTabs(projectId, { ids: openTabs.map((tab) => tab.id), activeId: sessionId });
  }, [projectId, openTabs, sessionId, sessionsRestored]);

  // Flush on unmount (switching sidebar views / navigating mid-run) —
  // the refs carry the latest snapshot past the closure.
  const unmountRef = useRef({ projectId, sessionId, createdAt, entries, history, root, userId });
  unmountRef.current = { projectId, sessionId, createdAt, entries, history, root, userId };
  useEffect(
    () => () => {
      const snap = unmountRef.current;
      if (!snap.projectId || snap.entries.length === 0) return;
      const title =
        snap.entries.find((entry) => entry.role === "user")?.text ||
        titleFromPrompt("New chat");
      upsertSession(snap.projectId, {
        id: snap.sessionId,
        title,
        createdAt: snap.createdAt,
        updatedAt: Date.now(),
        entries: snap.entries,
        history: snap.history,
      });
      // Fire-and-forget cloud flush — completes on view switches (the
      // page stays alive); a hard tab close keeps the debounced write.
      if (snap.userId) {
        const updatedAt = Date.now();
        saveAiSessionRef.current.mutate({
          userId: snap.userId,
          projectId: snap.projectId,
          sessionId: snap.sessionId,
          title,
          createdAt: snap.createdAt,
          updatedAt,
          dataJson: JSON.stringify({
            id: snap.sessionId,
            title,
            createdAt: snap.createdAt,
            updatedAt,
            entries: snap.entries,
            history: snap.history,
          }),
        });
      }
    },
    [],
  );

  useEffect(() => {
    const timer = window.setInterval(() => {
      setHasSelection(getSelectionText().length > 0);
    }, 500);
    return () => window.clearInterval(timer);
  }, []);

  // Working-time counter — resets per turn, ticks while busy.
  useEffect(() => {
    if (!busy) {
      setElapsed(0);
      setPhase(null);
      return;
    }
    const timer = window.setInterval(() => setElapsed((v) => v + 1), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  // Stick-to-bottom: follow new content (tool lines, text deltas,
  // screenshots) only while the user is ALREADY at the bottom. A manual
  // scroll-up (reading an earlier answer mid-run) is never yanked back —
  // the old always-jump behavior fought the reader and still missed the
  // moment that matters: an image bubble loading grows the list AFTER
  // the entry landed, which could leave the shot below the fold.
  const stickToBottomRef = useRef(true);
  useEffect(() => {
    const list = listRef.current;
    if (!list || !stickToBottomRef.current) return;
    // "instant" overrides the pane's CSS smooth-scroll — a streaming run
    // lands deltas many times a second and animating each would lag
    // behind the content it is trying to follow.
    list.scrollTo({ top: list.scrollHeight, behavior: "instant" });
  }, [entries, busy]);

  function selection(): string {
    return getSelectionText().slice(0, 4_000);
  }

  function push(entry: ChatEntry): void {
    setEntries((prev) => [...prev, entry]);
  }

/** Panel-side MODEL speech — NO canned strings: the model writes this
 *  moment's line live (context + language per the user's words), it
 *  streams into a bubble exactly like a real AI turn, and the flow
 *  resumes once the line is fully "said". If the gateway is unreachable
 *  the rotating fallback pools speak instead — decoration must never
 *  stall the flow it decorates. */
function speakFromModel(
  instruction: string,
  onDone: (() => void) | undefined,
  fallbackKind: "greeting" | "typePick" | "dismiss",
  fallbackLabel?: string,
): void {
  const lineTs = Date.now();
  setSpeechPlaying(true);
  push({ role: "assistant", text: "", streaming: true, ts: lineTs });
  const append = (delta: string): void => {
    setEntries((prev) => {
      for (let i = prev.length - 1; i >= 0; i -= 1) {
        const entry = prev[i];
        if (entry.role === "assistant" && entry.streaming && entry.ts === lineTs) {
          const copy = [...prev];
          copy[i] = { role: "assistant", text: entry.text + delta, streaming: true, ts: lineTs };
          return copy;
        }
      }
      return prev;
    });
  };
  const seal = (text: string): void => {
    setEntries((prev) =>
      prev.map((entry) =>
        entry.role === "assistant" && entry.streaming && entry.ts === lineTs
          ? { role: "assistant", text, ts: lineTs }
          : entry,
      ),
    );
    // Speech done — the card zone may live again. onDone (which opens
    // the next card) runs after this flip lands.
    setSpeechPlaying(false);
  };
  speakAiLine({
    instruction,
    language: detectLanguage(sessions),
    history: entries
      .filter(
        (entry): entry is Extract<ChatEntry, { role: "user" | "assistant" }> =>
          entry.role === "user" || entry.role === "assistant",
      )
      .slice(-6)
      .map((entry) => ({ role: entry.role, content: entry.text })),
    gateway: gatewayConfig
      ? {
          provider: gatewayConfig.provider,
          url: gatewayConfig.gatewayUrl,
          model: gatewayConfig.model,
          token: gatewayConfig.token,
        }
      : undefined,
    onDelta: append,
    signal: AbortSignal.timeout(30_000),
  })
    .then((full) => {
      seal(full);
      onDone?.();
    })
    .catch(() => {
      // Gateway unreachable / timeout / empty — speak from the rotating
      // pools so the flow (card opening, dismiss continue) never stalls.
      seal(fallbackLine(fallbackKind, sessions, fallbackLabel));
      onDone?.();
    });
}

  /** Start a fresh conversation (the old one stays in Sessions). */
  function newChat(): void {
    openSessionTab();
  }

  function restoreSession(session: AiSession): void {
    setSessionId(session.id);
    setEntries(stripLegacyHusk(sealEntries(session.entries)));
    setHistory(session.history);
    setOpenSection(null);
  }

  /** Switch to another OPEN tab: flush the current conversation into the
   *  registry first, then load the target's entries. A tab whose session
   *  was never saved (fresh, empty) just gets a fresh empty chat. */
  function switchSession(id: string): void {
    if (busy || id === sessionId) return;
    // Flush current: same record the save-effect would write.
    if (entries.some((entry) => entry.role === "user")) {
      const title = entries.find((entry) => entry.role === "user")?.text || titleFromPrompt("New chat");
      setSessions(upsertSession(projectId, { id: sessionId, title, createdAt, updatedAt: Date.now(), entries, history }));
    }
    const savedSession = loadSessions(projectId).find((session) => session.id === id);
    setSessionId(id);
    setEntries(savedSession ? stripLegacyHusk(sealEntries(savedSession.entries)) : []);
    setHistory(savedSession ? savedSession.history : []);
    setCreatedAt(savedSession?.createdAt || Date.now());
    setOpenTabs((tabs) =>
      tabs.map((tab) => (tab.id === id ? { ...tab, title: savedSession?.title || tab.title } : tab)),
    );
  }

  /** Open a brand-new chat tab (the "+" button, menu "New chat", /new). */
  function openSessionTab(): void {
    if (busy) return;
    const id = newSessionId();
    setOpenTabs((tabs) => [...tabs, { id, title: "New chat" }]);
    setSessionId(id);
    setEntries([]);
    setHistory([]);
    setCreatedAt(Date.now());
    setOpenSection(null);
    // Fresh chat = fresh context: a gate/plan from the old conversation
    // would render here with nothing it refers to.
    setPendingPlan(null);
    setPendingChoice(null);
  }

  /** Close a tab. The session itself stays in the registry (close ≠
   *  delete) — only the tab goes away. Closing the active tab switches
   *  to its nearest neighbour; closing the last tab opens a fresh chat. */
  function closeSessionTab(id: string): void {
    if (busy) return;
    const index = openTabs.findIndex((tab) => tab.id === id);
    const next = openTabs.filter((tab) => tab.id !== id);
    setOpenTabs(next);
    if (id !== sessionId) return;
    if (next.length === 0) {
      const fresh = newSessionId();
      setOpenTabs([{ id: fresh, title: "New chat" }]);
      setSessionId(fresh);
      setEntries([]);
      setHistory([]);
      setCreatedAt(Date.now());
      return;
    }
    const target = next[Math.max(0, Math.min(index, next.length - 1))];
    switchSession(target.id);
  }

  function removeSession(id: string): void {
    setSessions(deleteSession(projectId, id));
    // Cloud copy must go too — otherwise the next mount's cloud-to-mirror
    // merge resurrects the deleted session (newer-wins sees a cloud row
    // with no local copy and restores it). Resolved FRESH at delete time
    // by the composite key — a cached query snapshot can be stale (a
    // session created after the last fetch has no row in it, and its
    // cloud delete then silently never fires). Fire-and-forget.
    if (userId) deleteAiSessionRef.current.mutate({ userId, projectId, sessionId: id });
    // If the removed session held an open tab, close that tab too —
    // closeSessionTab handles the active-tab neighbour switch.
    if (openTabs.some((tab) => tab.id === id)) closeSessionTab(id);
  }

  function clearChat(): void {
    setEntries([]);
    setHistory([]);
    setOpenSection(null);
    // Wiped context can't answer a pending question — the card would sit
    // there referencing a conversation that no longer exists.
    setPendingPlan(null);
    setPendingChoice(null);
  }

  function exportSession(): void {
    const lines = entries
      .filter((entry) => !["activity", "snapshot", "console", "network"].includes(entry.role))
      .map((entry) =>
        entry.role === "image"
          ? `## Screenshot\n\n${entry.text}`
          : `## ${entry.role === "user" ? "You" : "AI"}\n\n${entry.text}`,
      )
      .join("\n\n");
    const blob = new Blob([`# Workspace AI chat\n\n${lines}\n`], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `workspace-ai-chat-${new Date().toISOString().slice(0, 10)}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  function copyConversation(): void {
    const lines = entries
      .filter((entry) => !["activity", "snapshot", "console", "network"].includes(entry.role))
      .map((entry) =>
        entry.role === "image"
          ? `Screenshot: ${entry.text}`
          : `${entry.role === "user" ? "You" : "AI"}: ${entry.text}`,
      )
      .join("\n\n");
    void navigator.clipboard?.writeText(lines).catch(() => undefined);
  }

  function copyEntry(text: string): void {
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  }

  /** Slash-command system — the AI system's control surface. Every
   *  manageable lever (sessions, skills, memory, context, dev server,
   *  Playwright MCP, export, settings) has a command; unknown names get
   *  /help. */
  async function handleSlashCommand(raw: string): Promise<void> {
    const [name, ...rest] = raw.slice(1).trim().split(/\s+/);
    const arg = rest.join(" ").trim().toLowerCase();
    switch (name) {
      case "help":
        push({ role: "assistant", text: "Commands: /help — this list | /new — new chat | /clear | /sessions — saved sessions | /skills — preset skills | /memory — project memory | /remember <fact> — save a memory | /plan — toggle plan mode | /export — download session | /context — toggle file context | /mcp — toggle Playwright tools | /git — git status | /settings — AI settings" });
        return;
      case "new":
        // No activity line here — the fresh-chat hero IS the "new" state;
        // an extra entry would break the fresh-chat rendering.
        newChat();
        return;
      case "clear":
        clearChat();
        return;
      case "sessions":
        setOpenSection("sessions");
        setMenuOpen(false);
        return;
      case "skills":
        setOpenSection("skills");
        setMenuOpen(false);
        return;
      case "memory":
        setOpenSection("memory");
        setMenuOpen(false);
        return;
      case "remember": {
        const fact = rest.join(" ").trim();
        if (!fact) {
          push({ role: "activity", text: "Usage: /remember <fact> — e.g. /remember CSS uses BEM naming" });
          return;
        }
        setMemory(addMemory(projectId, fact));
        push({ role: "activity", text: `Memory saved: ${fact}` });
        return;
      }
      case "plan": {
        setPlanMode((value) => !value);
        push({ role: "activity", text: `Plan mode ${planMode ? "OFF" : "ON"} — tasks will produce a plan for approval first.` });
        return;
      }
      case "export":
        exportSession();
        push({ role: "activity", text: "Session exported as markdown." });
        return;
      case "context":
        setIncludeFileContext((value) => !value);
        push({ role: "activity", text: `Active-file context ${includeFileContext ? "OFF" : "ON"}.` });
        return;
      case "mcp": {
        try {
          const status = await localFolder.playwrightStatus();
          const want = arg === "on" || arg === "off" ? arg : status.connected ? "off" : "on";
          if (want === "off") {
            const res = await localFolder.playwrightDisconnect();
            push({ role: "activity", text: res.disconnected ? "Playwright MCP disconnected." : "Playwright MCP was not connected." });
          } else {
            const tools = await localFolder.playwrightCall(" NOOP", {});
            void tools;
            const list = await fetch("/api/playwright/tools").then((r) => r.json() as Promise<{ tools?: { name: string }[] }>).catch(() => null);
            push({ role: "activity", text: list?.tools ? `Playwright MCP connected — ${list.tools.length} browser tools available (browser_navigate, browser_snapshot, browser_click…).` : "Playwright MCP failed to connect — is the runner running?" });
          }
        } catch (error) {
          push({ role: "activity", text: `Playwright MCP error: ${error instanceof Error ? error.message : String(error)}` });
        }
        return;
      }
      case "git": {
        if (!root) { push({ role: "activity", text: "Open a folder first." }); return; }
        push({ role: "activity", text: "Checking git status" });
        const res = await localFolder.runGit({ root, op: "status" });
        push({ role: "activity", text: clipGit(res.stdout || res.stderr) });
        return;
      }
      case "settings":
        window.location.href = "/settings";
        return;
      default:
        push({ role: "activity", text: `Unknown command "/${name}" — type /help for the list.` });
    }
  }

  function clipGit(text: string): string {
    return text.trim().slice(0, 600) || "(clean)";
  }

  /** Read the picked files and attach them to the next message. Text
   *  only — NUL bytes mean binary, and binary content would dump
   *  garbage into the model's context (refused with a readable line). */
  async function pickAttachments(files: File[]): Promise<void> {
    if (files.length === 0) return;
    const picked: { name: string; content: string }[] = [];
    for (const file of files) {
      if (file.size > 100_000) {
        push({ role: "activity", text: `Skipped ${file.name} — over 100 KB (attach smaller text files).` });
        continue;
      }
      const content = await file.text();
      if (content.includes("\u0000")) {
        push({ role: "activity", text: `Skipped ${file.name} — binary files can't be attached (text files only).` });
        continue;
      }
      picked.push({ name: file.name, content });
    }
    if (picked.length > 0) {
      setAttachments((prev) => [...prev, ...picked].slice(0, 5));
      setOpenSection(null);
    }
  }

  async function send(prompt: string, opts?: { executingPlan?: boolean }): Promise<void> {
    const text = prompt.trim();
    if (!text || busy) return;
    // No folder? The chat still runs — noWorkspace mode sends no tools,
    // so the model answers conversationally and can't touch files.
    setInput("");
    setMenuOpen(false);
    // A typed answer supersedes a pending choice card — the user replying
    // in free text IS the answer (e.g. "supabase diye koro" or a follow-up
    // differences question). The card goes away either way.
    setPendingChoice(null);
    if (text.startsWith("/")) {
      // Slash commands drive the UI themselves — no user bubble needed
      // (a /new bubble would be wiped by the reset anyway, and the old
      // code left the command text stuck in the input here).
      await handleSlashCommand(text);
      return;
    }
    const selected = includeFileContext ? selection() : "";
    // Attachments ride with THIS message only — captured, then cleared.
    const attached = attachments;
    if (attached.length > 0) setAttachments([]);
    const fence = "```";
    const attachBlock = attached
      .map((file) => `Attached file: ${file.name}\n${fence}\n${file.content}\n${fence}`)
      .join("\n\n");
    const fullPrompt = attachBlock ? `${text}\n\n${attachBlock}` : text;
    push({
      role: "user",
      text: opts?.executingPlan
        ? "▶ Plan approved — execute it"
        : selected
          ? `${text} (on the selected code)`
          : attached.length > 0
            ? `${text}\n📎 ${attached.map((file) => file.name).join(", ")}`
            : text,
      ts: Date.now(),
    });
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    // PLAN MODE: the first call runs with planOnly — NO tools exist on
    // that wire, so the model can only return a plan. Execution is a
    // separate, user-gated send() (executingPlan: true) — never assumed.
    const planPhase = planMode && !opts?.executingPlan;
    // ── REAL SSE streaming ── deltas arrive from the proxy as the model
    // speaks (workbenchAi → onTextDelta). Each model turn narrates into
    // its OWN bubble: a bubble opens on the first delta and seals when
    // tools start / the turn ends, so interim plans and the final answer
    // stay visually separate. There is no replay pass — what streamed is
    // what stays.
    /** Live-append one delta to the open streaming bubble (or open one). */
    const appendDelta = (delta: string): void => {
      setEntries((prev) => {
        const copy = [...prev];
        const last = copy[copy.length - 1];
        if (last && last.role === "assistant" && last.streaming) {
          copy[copy.length - 1] = { role: "assistant", text: last.text + delta, streaming: true };
        } else {
          // New bubble opens — this moment is its arrival time.
          copy.push({ role: "assistant", text: delta, streaming: true, ts: Date.now() });
        }
        return copy;
      });
    };
    /** Seal open streaming bubbles — their streamed text is final. */
    const sealStreaming = (): void => {
      setEntries((prev) =>
        prev.map((entry) =>
          entry.role === "assistant" && entry.streaming
            ? { role: "assistant", text: entry.text }
            : entry,
        ),
      );
    };
    /** Pin the authoritative final answer onto the last streaming bubble
     *  (or push one when the turn streamed nothing). durationMs = whole
     *  send's wall time — shown as "· 3.2s" beside the arrival time. */
    const finalize = (finalText: string, durationMs?: number): void => {
      setEntries((prev) => {
        const copy = [...prev];
        for (let i = copy.length - 1; i >= 0; i -= 1) {
          const entry = copy[i];
          if (entry.role === "assistant" && entry.streaming) {
            copy[i] = {
              role: "assistant",
              text: finalText,
              ts: entry.ts ?? Date.now(),
              ...(durationMs !== undefined ? { durationMs } : {}),
            };
            return copy;
          }
        }
        copy.push({
          role: "assistant",
          text: finalText,
          ts: Date.now(),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
        return copy;
      });
    };
    try {
      const context: WorkbenchAiContext = includeFileContext
        ? { path: activePath, cursorLine, selection: selected }
        : { path: null, cursorLine: 0, selection: "" };
      // AUTO MODE: the AI keeps working across turn bounds — the loop
      // auto-continues until the task reports completion (bounded by a
      // continuation guard so a confused model can't spin forever).
      let turnPrompt = fullPrompt;
      let combinedHistory = history.slice(-60);
      let continuation = 0;
      const MAX_CONTINUATIONS = 8;
      let turnResult: WorkbenchAiTurnResult | null = null;
      // Whole-send wall clock — lands on the final bubble as durationMs.
      const turnStart = Date.now();
      for (;;) {
        const result = await runWorkbenchAiTurn({
          prompt: turnPrompt,
          history: combinedHistory,
          context,
          deps: {
            // Never used in noWorkspace mode (no tools are sent) — an
            // empty string satisfies the type honestly.
            root: root ?? "",
            readCurrent: readCurrent,
            proposeEdit: onProposeEdit,
            // Auto-accept mode: write edits straight to disk, no cards.
            applyEdit: onApplyEdit,
            autoAccept: approvalMode === "auto",
            exec: onExec,
            onWorkspaceMutated: onWorkspaceMutated,
            openFile: onOpenFile,
            saveMemory: (fact) => {
              setMemory(addMemory(projectId, fact));
              push({ role: "activity", text: `Memory saved: ${fact}` });
            },
            // Feature creation goes through the SAME useCreateFeature the
            // modal uses. Undefined until the host project resolves — the
            // tool then reports a readable error instead of failing blind.
            // The active env rides along, so the feature lands in the SAME
            // env this panel's feature list is scoped to.
            createFeature: projectQuery.data
              ? async (input) => {
                  const feature = await createFeatureMutation.mutateAsync({
                    projectId,
                    name: input.name,
                    envSlug: activeEnv?.envSlug,
                    ...(input.githubLink ? { githubLink: input.githubLink } : {}),
                  });
                  await refreshFeatureList();
                  return { id: feature.id, name: feature.name };
                }
              : undefined,
            // Rename/delete resolve the feature by NAME first — an
            // unknown or ambiguous name throws a readable error the
            // model relays (and corrects) on the next turn.
            //
            // Both report the values the CALLER knows are true, never
            // the mutation's mapped echo: the cloud's ack-shaped update
            // response maps to name: undefined (observed live), which
            // printed "undefined" into the tool result and sent the
            // model chasing a failure that never existed.
            updateFeature: projectQuery.data
              ? async (input) => {
                  const found = findFeature(input.name);
                  if ("error" in found) throw new Error(found.error);
                  await updateFeatureMutation.mutateAsync({
                    id: found.feature.id,
                    projectId,
                    patch: { name: input.newName },
                  });
                  await refreshFeatureList();
                  return { id: found.feature.id, name: input.newName };
                }
              : undefined,
            deleteFeature: projectQuery.data
              ? async (input) => {
                  const found = findFeature(input.name);
                  if ("error" in found) throw new Error(found.error);
                  await deleteFeatureMutation.mutateAsync({
                    id: found.feature.id,
                    projectId,
                  });
                  await refreshFeatureList();
                  return { id: found.feature.id, name: found.feature.name };
                }
              : undefined,
            // Flow tools — same discipline as the feature tools: resolve
            // names → ids HERE (the model only sees names), await the
            // refetches before returning, and report values the caller
            // knows are true rather than the mutation's mapped echo.
            createFlow: projectQuery.data
              ? async (input) => {
                  const found = findFeature(input.featureName);
                  if ("error" in found) throw new Error(found.error);
                  const flow = await createFlowMutation.mutateAsync({
                    projectId,
                    featureId: found.feature.id,
                    name: input.name,
                    envSlug: activeEnv?.envSlug,
                    ...(input.description ? { description: input.description } : {}),
                    ...(input.steps && input.steps.length > 0 ? { steps: input.steps } : {}),
                  });
                  await refreshFeatureList();
                  await refreshFeatureFlows(found.feature.id);
                  return { id: flow.id, name: flow.name, featureName: found.feature.name };
                }
              : undefined,
            updateFlow: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.name);
                  if ("error" in found) throw new Error(found.error);
                  // `status` is required on every flow update (requiredOn: 3)
                  // — echo the flow's CURRENT status unchanged; this tool
                  // renames only. `?? "active"` preserves what the UI shows
                  // for legacy records with no stored status.
                  await updateFlowMutation.mutateAsync({
                    id: found.flow.id,
                    projectId,
                    featureId: found.feature.id,
                    status: found.flow.status ?? "active",
                    patch: { name: input.newName },
                  });
                  await refreshFeatureList();
                  await refreshFeatureFlows(found.feature.id);
                  return { id: found.flow.id, name: input.newName, featureName: found.feature.name };
                }
              : undefined,
            deleteFlow: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.name);
                  if ("error" in found) throw new Error(found.error);
                  await deleteFlowMutation.mutateAsync({
                    id: found.flow.id,
                    projectId,
                    featureId: found.feature.id,
                  });
                  await refreshFeatureList();
                  await refreshFeatureFlows(found.feature.id);
                  return { id: found.flow.id, name: found.flow.name, featureName: found.feature.name };
                }
              : undefined,
            // Test-case tools — reads are fresh gateway fetches, so a case
            // written mid-run is visible to the very next tool call; the
            // mutations are the spreadsheet's own (its cache invalidation
            // rides along).
            readCases: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.flowName);
                  if ("error" in found) throw new Error(found.error);
                  const cases = await fetchTestCases(found.flow.id);
                  return {
                    featureName: found.feature.name,
                    flowName: found.flow.name,
                    cases: cases.map((c) => ({
                      title: c.title,
                      status: c.status,
                      priority: c.priority,
                      steps: c.steps,
                      expectedResult: c.expectedResult,
                      tags: c.tags,
                      mediaNames: c.mediaAttachments.map((a) => a.name),
                    })),
                  };
                }
              : undefined,
            // Verification-target read — the Issue Tracker's Targets page
            // data via a fresh gateway fetch (same per-user + env scoping
            // the Targets page itself uses), so the AI answers "what
            // targets are set?" from the real rows instead of claiming
            // it can't see them. Undefined outside an env route — the
            // tool then reports a readable error.
            readTargets:
              projectQuery.data && activeEnv
                ? async () => {
                    const targets = await fetchVerificationTargets(
                      userId,
                      activeEnv.projectId,
                      activeEnv.envSlug,
                    );
                    return {
                      envSlug: activeEnv.envSlug,
                      targets: targets.map((t) => ({
                        applicationName: t.applicationName,
                        url: t.url,
                        enabled: t.enabled,
                        environment: t.environment,
                        lastStatus: t.lastStatus,
                        lastVerifiedAt: t.lastVerifiedAt,
                      })),
                    };
                  }
                : undefined,
            // Secret read — the Secrets page's credential display rows,
            // same fresh env-scoped fetch. Passwords ride the wire
            // MASKED (display rows only), so this exposes exactly what
            // the page shows — never a usable credential; that resolves
            // through `useSecret` just-in-time. `hasStoredPassword`
            // probes the RLS-locked SecretVault mirror so the AI knows
            // which rows ARE usable before it tries. Bindings join from
            // the app's local mirror (the cloud row strips credentialId)
            // so the AI can also answer "which target is this credential
            // bound to?".
            readSecrets:
              projectQuery.data && activeEnv
                ? async () => {
                    const [secrets, targets, storedIds] = await Promise.all([
                      fetchSecrets(userId, activeEnv.projectId, activeEnv.envSlug),
                      fetchVerificationTargets(userId, activeEnv.projectId, activeEnv.envSlug),
                      fetchStoredSecretIds(
                        userId,
                        activeEnv.projectId,
                        activeEnv.envSlug,
                      ),
                    ]);
                    const bindings = readBindings(activeEnv);
                    const targetName = new Map(
                      targets.map((t) => [t.id, t.applicationName]),
                    );
                    return {
                      envSlug: activeEnv.envSlug,
                      secrets: secrets.map((s) => ({
                        id: s.id,
                        name: s.name,
                        email: s.email,
                        passwordMasked: s.passwordMasked,
                        enabled: s.enabled,
                        hasStoredPassword: storedIds.has(s.id),
                        boundTargets: (bindings[s.id] ?? []).flatMap((id) => {
                          const name = targetName.get(id);
                          return name ? [name] : [];
                        }),
                      })),
                    };
                  }
                : undefined,
            // Secret USE — the RLS-locked vault read behind
            // lattice_use_secret. Resolves the row by id or display name
            // from the same env-scoped fetch, refuses disabled rows, then
            // reads the plaintext one-shot (owner-only at the gateway).
            // The prompt layer (tool description + system rules) binds
            // the model to fill forms silently and never echo it.
            useSecret:
              projectQuery.data && activeEnv
                ? async (nameOrId: string) => {
                    const [secrets, targets] = await Promise.all([
                      fetchSecrets(userId, activeEnv.projectId, activeEnv.envSlug),
                      fetchVerificationTargets(userId, activeEnv.projectId, activeEnv.envSlug),
                    ]);
                    const wanted = nameOrId.trim().toLowerCase();
                    const row = secrets.find(
                      (s) =>
                        s.id === nameOrId.trim() ||
                        s.name.trim().toLowerCase() === wanted,
                    );
                    if (!row) {
                      return { found: false, reason: "no_row" };
                    }
                    if (!row.enabled) {
                      return {
                        found: false,
                        id: row.id,
                        name: row.name,
                        reason: "disabled",
                      };
                    }
                    const bindings = readBindings(activeEnv);
                    const targetName = new Map(
                      targets.map((t) => [t.id, t.applicationName]),
                    );
                    const boundTargets = (bindings[row.id] ?? []).flatMap(
                      (id) => {
                        const name = targetName.get(id);
                        return name ? [name] : [];
                      },
                    );
                    let password: string | null = null;
                    try {
                      password = await fetchSecretVaultPassword(
                        userId,
                        activeEnv.projectId,
                        activeEnv.envSlug,
                        row.id,
                      );
                    } catch {
                      return {
                        found: false,
                        id: row.id,
                        name: row.name,
                        boundTargets,
                        reason: "vault_error",
                      };
                    }
                    if (!password) {
                      return {
                        found: false,
                        id: row.id,
                        name: row.name,
                        boundTargets,
                        reason: "not_stored",
                      };
                    }
                    return {
                      found: true,
                      id: row.id,
                      name: row.name,
                      email: row.email,
                      password,
                      boundTargets,
                    };
                  }
                : undefined,
            // Scope read — the Scopes page's per-env check selection plus
            // the device preset, fresh gateway fetches. The env row id is
            // resolved first (check rows key off blx_Environments.ItemId);
            // when it can't be resolved the tool reports the deployment
            // gap instead of pretending the scope is empty.
            readScope:
              projectQuery.data && activeEnv
                ? async () => {
                    const envs = await fetchEnvironments(activeEnv.projectId);
                    const environmentId =
                      envs.find((e) => e.slug === activeEnv.envSlug)?.id ?? "";
                    if (!environmentId) {
                      return {
                        envSlug: activeEnv.envSlug,
                        deploymentGap: true,
                        checks: [],
                      };
                    }
                    const [checks, pref] = await Promise.all([
                      fetchVerificationChecks(
                        activeEnv.projectId,
                        environmentId,
                      ),
                      fetchUserPreference(userId),
                    ]);
                    return {
                      envSlug: activeEnv.envSlug,
                      ...(pref.device ? { device: pref.device } : {}),
                      checks: checks.map((c) => ({
                        checkId: c.checkId,
                        label: c.label,
                        description: c.description,
                        enabled: c.enabled,
                        source: c.source,
                        ...(c.recommended ? { recommended: true } : {}),
                      })),
                    };
                  }
                : undefined,
            createCase: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.flowName);
                  if ("error" in found) throw new Error(found.error);
                  // Skeleton-first (same rule as the bulk writer): a
                  // one-off case lands IN the first seeded row before
                  // any new row is appended.
                  const existing = await fetchTestCases(found.flow.id);
                  const target = skeletonRowsOf(existing)[0];
                  if (target) {
                    await updateTestCaseMutation.mutateAsync({
                      id: target.id,
                      featureId: found.flow.featureId,
                      flowId: found.flow.id,
                      status: (target.status ?? "untested") as TestCase["status"],
                      title: input.title,
                      ...(input.steps !== undefined ? { steps: input.steps } : {}),
                      ...(input.expectedResult !== undefined
                        ? { expectedResult: input.expectedResult }
                        : {}),
                      ...(input.priority ? { priority: input.priority } : {}),
                      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
                    });
                  } else {
                    await addTestCaseMutation.mutateAsync({
                      featureId: found.flow.featureId,
                      flowId: found.flow.id,
                      title: input.title,
                      ...(input.steps !== undefined ? { steps: input.steps } : {}),
                      ...(input.expectedResult !== undefined
                        ? { expectedResult: input.expectedResult }
                        : {}),
                      ...(input.priority ? { priority: input.priority } : {}),
                      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
                    });
                  }
                  return { title: input.title, flowName: found.flow.name };
                }
              : undefined,
            // Bulk writer — ROW-PER-SCENARIO IS ENFORCED HERE, in code:
            // the model hands over its scenario ledger once and this loop
            // writes every entry as its own registry row with its run
            // status. Observed live: left to its own discipline, the model
            // kept summarizing the run into a handful of cases instead of
            // writing each edge/worst case separately.
            //
            // SKELETON-FIRST IS ALSO ENFORCED HERE: the sheet's seeded
            // rows ("Test case 1..10" / "New test case") are FILLED with
            // the ledger's first scenarios before a single new row is
            // inserted. Observed live: the writer appended 20 real rows
            // under a flow whose 10 empty skeleton rows sat above them —
            // a junk band the user then had to stare at. New rows are
            // added ONLY once the skeleton is exhausted.
            writeCases: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.flowName);
                  if ("error" in found) throw new Error(found.error);
                  const existing = await fetchTestCases(found.flow.id);
                  const skeleton = skeletonRowsOf(existing);
                  let written = 0;
                  let filled = 0;
                  const titles: string[] = [];
                  for (const c of input.cases) {
                    const target = skeleton[filled];
                    if (target) {
                      await updateTestCaseMutation.mutateAsync({
                        id: target.id,
                        featureId: found.flow.featureId,
                        flowId: found.flow.id,
                        status: (c.status ?? target.status ?? "untested") as TestCase["status"],
                        title: c.title,
                        ...(c.steps !== undefined ? { steps: c.steps } : {}),
                        ...(c.expectedResult !== undefined ? { expectedResult: c.expectedResult } : {}),
                        ...(c.actualResult !== undefined ? { actualResult: c.actualResult } : {}),
                        ...(c.priority ? { priority: c.priority } : {}),
                        ...(c.tags && c.tags.length > 0 ? { tags: c.tags } : {}),
                      });
                      filled += 1;
                    } else {
                      await addTestCaseMutation.mutateAsync({
                        featureId: found.flow.featureId,
                        flowId: found.flow.id,
                        title: c.title,
                        ...(c.steps !== undefined ? { steps: c.steps } : {}),
                        ...(c.expectedResult !== undefined ? { expectedResult: c.expectedResult } : {}),
                        ...(c.actualResult !== undefined ? { actualResult: c.actualResult } : {}),
                        ...(c.status ? { status: c.status } : {}),
                        ...(c.priority ? { priority: c.priority } : {}),
                        ...(c.tags && c.tags.length > 0 ? { tags: c.tags } : {}),
                      });
                    }
                    written += 1;
                    titles.push(c.title);
                  }
                  await refreshFeatureList();
                  await refreshFeatureFlows(found.feature.id);
                  return {
                    written,
                    filled,
                    flowName: found.flow.name,
                    featureName: found.feature.name,
                    titles,
                  };
                }
              : undefined,
            editCase: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.flowName);
                  if ("error" in found) throw new Error(found.error);
                  const caseFound = await findCaseInFlow(
                    found.flow.id,
                    found.flow.name,
                    input.title,
                  );
                  if ("error" in caseFound) throw new Error(caseFound.error);
                  const row = caseFound.row;
                  const nextTitle = input.newTitle ?? row.title;
                  await updateTestCaseMutation.mutateAsync({
                    id: row.id,
                    featureId: found.flow.featureId,
                    flowId: found.flow.id,
                    // requiredOn: "Both" echoes — fill from the CURRENT row
                    // anything the caller didn't ask to change.
                    status: (input.status ?? row.status) as TestCase["status"],
                    title: nextTitle,
                    ...(input.steps !== undefined ? { steps: input.steps } : {}),
                    ...(input.expectedResult !== undefined
                      ? { expectedResult: input.expectedResult }
                      : {}),
                    ...(input.actualResult !== undefined
                      ? { actualResult: input.actualResult }
                      : {}),
                    ...(input.priority !== undefined ? { priority: input.priority } : {}),
                    ...(input.tags !== undefined ? { tags: input.tags } : {}),
                  });
                  return { title: nextTitle, flowName: found.flow.name };
                }
              : undefined,
            deleteCase: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.flowName);
                  if ("error" in found) throw new Error(found.error);
                  const caseFound = await findCaseInFlow(
                    found.flow.id,
                    found.flow.name,
                    input.title,
                  );
                  if ("error" in caseFound) throw new Error(caseFound.error);
                  const row = caseFound.row;
                  // The auto-created placeholder rows the spreadsheet
                  // stamps on first open are isDeletable: false — the UI
                  // refuses them and so does this tool.
                  if (!row.isDeletable) {
                    throw new Error(
                      `"${row.title}" is a placeholder row managed by the Test Cases sheet and cannot be deleted.`,
                    );
                  }
                  await deleteTestCaseMutation.mutateAsync({
                    id: row.id,
                    flowId: found.flow.id,
                  });
                  return { title: row.title, flowName: found.flow.name };
                }
              : undefined,
            // Media attach — turns a saved qa-evidence capture (screenshot
            // png OR the page-snapshot .yml / console-network .log) into
            // the case's REAL attachment: bytes read through the workspace,
            // uploaded provider-direct (presign → PUT, never through the
            // Blocks API host), then PATCHed as mediaName + mediaFileId —
            // the identical pipeline the sheet's paperclip uses, so the
            // preview modal and download URL just work. MULTI-ATTACH: the
            // case keeps a LIST — screenshot and page snapshot collect
            // TOGETHER on one row; same-name re-attach swaps that entry.
            attachCaseMedia: projectQuery.data
              ? async (input) => {
                  const found = findFlow(input.featureName, input.flowName);
                  if ("error" in found) throw new Error(found.error);
                  const caseFound = await findCaseInFlow(
                    found.flow.id,
                    found.flow.name,
                    input.title,
                  );
                  if ("error" in caseFound) throw new Error(caseFound.error);
                  const row = caseFound.row;
                  if (!root) {
                    throw new Error(
                      "No workspace folder is open — the evidence file lives in the open workspace. Open the folder (Explorer → Open Folder) and retry.",
                    );
                  }
                  const raw = await localFolder.readRawFile({
                    root,
                    // Windows-style separators sometimes echo back from the
                    // model; the workspace seam speaks forward slashes only.
                    path: input.path.replace(/\\/g, "/"),
                  });
                  if (!raw) {
                    throw new Error(
                      `"${input.path}" was not found under the open workspace — the capture may have been moved/deleted, or it never landed. Check the Explorer tree and re-take the screenshot if needed.`,
                    );
                  }
                  const fileName = input.path.split(/[\\/]/).pop() || "evidence";
                  const { uploadUrl, fileId } = await presignUpload({
                    fileName,
                    contentType: raw.mime,
                    tags: "test-case-media",
                  });
                  await uploadToPresignedUrl(
                    uploadUrl,
                    new Blob([base64ToBytes(raw.content)], { type: raw.mime }),
                    raw.mime,
                  );
                  // MULTI-ATTACH: the case keeps a LIST of attachments —
                  // screenshot AND page snapshot live TOGETHER. Same-name
                  // re-attach swaps that entry's fileId; a new name is
                  // appended. The legacy first-attachment pair mirrors
                  // entry #0 so older readers stay correct.
                  const attachments = [...row.mediaAttachments];
                  const replaced = attachments.some((a) => a.name === fileName);
                  const next = replaced
                    ? attachments.map((a) =>
                        a.name === fileName ? { name: fileName, fileId } : a,
                      )
                    : [...attachments, { name: fileName, fileId }];
                  await updateTestCaseMutation.mutateAsync({
                    id: row.id,
                    featureId: found.flow.featureId,
                    flowId: found.flow.id,
                    // requiredOn: "Both" echoes — same as editCase.
                    status: row.status as TestCase["status"],
                    title: row.title,
                    mediaName: next[0].name,
                    mediaFileId: next[0].fileId,
                    mediaAttachmentsJson: JSON.stringify(next),
                  });
                  return {
                    title: row.title,
                    flowName: found.flow.name,
                    mediaNames: next.map((a) => a.name),
                  };
                }
              : undefined,
          },
          // Project memory rides into the system prompt every turn.
          memory: memory.map((entry) => entry.text),
          // Prior-conversation digests — cross-session recall. Built from
          // the sessions store (cloud-merged), so a fresh chat still knows
          // what every earlier conversation covered.
          priorSessions: priorSessionDigest,
          planOnly: planPhase,
          noWorkspace: !root,
          project: aiProject,
          autoAccept: approvalMode === "auto",
          gateway: gatewayConfig
            ? {
                provider: gatewayConfig.provider,
                url: gatewayConfig.gatewayUrl,
                model: gatewayConfig.model,
                token: gatewayConfig.token,
              }
            : undefined,
          onActivity: (line) => {
            // A model turn ended — seal its bubble before the tool
            // activity lands, so the next turn's narration opens fresh.
            sealStreaming();
            setCurrentStep(line);
            push({ role: "activity", text: line });
          },
          onScreenshots: (paths) => {
            // Each saved capture becomes its own inline bubble, the
            // moment it lands — the user SEES the evidence instead of
            // reading a bare path nobody could open before. The entry
            // snapshots the root: a session restored after the folder
            // changed still resolves its images.
            for (const path of paths) {
              push({ role: "image", text: path, root: root || undefined, ts: Date.now() });
            }
            // The files landed on disk behind the Explorer's back —
            // re-list the workspace so qa-evidence/ appears in the tree.
            onEvidenceSaved();
          },
          onSnapshot: (text) => {
            // The AI's page view, live. Clipped — a full accessibility
            // tree can reach tens of KB, and this persists to sessions.
            // The runner also saves the full tree as qa-evidence/*.yml,
            // so the Explorer re-lists like it does for screenshots.
            push({ role: "snapshot", text: text.slice(0, 8_000) });
            onEvidenceSaved();
          },
          onConsole: (text) => {
            push({ role: "console", text: text.slice(0, 8_000) });
          },
          onNetwork: (text) => {
            push({ role: "network", text: text.slice(0, 8_000) });
          },
          signal: controller.signal,
          streaming: true,
          onTextDelta: appendDelta,
          onPhase: (phase) => {
            // Fresh second count for EVERY thinking step (per model call).
            setElapsed(0);
            setPhase(phase === "thinking" ? "thinking" : "tools");
          },
        });
        combinedHistory = [...combinedHistory, ...result.history].slice(-60);
        turnResult = result;
        // A pending ask_user_choice ENDED the run at the gate — the intro
        // narration already streamed into its (sealed) bubble when the
        // model narrated, so NOTHING is finalized here: the question
        // lives in the card head while it waits. When the user answers,
        // answerPendingChoice lands the question + a RESOLVED card in the
        // conversation — the ask stays readable instead of vanishing with
        // the state. No continuation: nothing runs past a pending choice.
        if (result.pendingChoice) {
          sealStreaming();
          setHistory((prev) => [...prev, ...result.history].slice(-60));
          setPendingChoice(result.pendingChoice);
          break;
        }
        // Interim narration already streamed live into its own bubble —
        // result.thoughts is the same text; pushing it again would echo.
        const boundHit = /Stopped after \d+ tool turns/.test(result.text);
        if (boundHit && continuation < MAX_CONTINUATIONS && !controller.signal.aborted) {
          continuation += 1;
          // Registry-duplication guard (observed live): a long QA run
          // continues after the turn bound, and the continued model
          // re-created a parallel feature/flow/case set because it no
          // longer "saw" what the earlier turns had made. The read-first
          // rule is restated here because the continuation turn is where
          // it gets lost.
          turnPrompt =
            "Continue — finish ALL remaining steps, then give the final pass/fail report. Use tools. IMPORTANT: earlier turns of THIS run may have already created features/flows/test cases in the registry — read the relevant flows (lattice_read_cases) BEFORE creating anything and record results against those existing entries; never create a parallel set.";
          sealStreaming();
          push({ role: "activity", text: `auto: continuing (${continuation}/${MAX_CONTINUATIONS})` });
          continue;
        }
        // 60-entry window — a credentials message must survive a long
        // tool-heavy stretch (each tool call spends 2 entries).
        setHistory((prev) => [...prev, ...result.history].slice(-60));
        finalize(result.text || "(no response)", Date.now() - turnStart);
        break;
      }
      if (planPhase) {
        // The plan streamed in as a normal bubble — hand it to the user
        // for an explicit Execute/Discard decision. Nothing runs until
        // the user clicks.
        setPendingPlan(turnResult?.text || "(no plan)");
        push({ role: "activity", text: "Plan ready — approve below to execute." });
      }
      // Read through the ref — the closure's `proposals` is the snapshot
      // from the render where send() started; proposals created DURING
      // the run live only in the fresh list.
      if (proposalsRef.current.length > 0) {
        push({ role: "activity", text: `${proposalsRef.current.length} proposal(s) awaiting review — Accept/Reject below.` });
      }
    } catch (error) {
      // A half-streamed bubble never survives an error — seal it, then
      // surface the failure as its own message.
      sealStreaming();
      const message = error instanceof Error ? error.message : String(error);
      if (/abort/i.test(message)) {
        push({ role: "assistant", text: "Stopped.", ts: Date.now() });
      } else {
        push({ role: "assistant", text: `Error: ${message}`, ts: Date.now() });
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
      inputRef.current?.focus();
    }
  }

  /** USER-GATED plan execution — the only path from a produced plan to
   *  real work. The plan text goes verbatim into the follow-up prompt so
   *  the model executes exactly what was approved. */
  function executePlan(): void {
    const plan = pendingPlan;
    setPendingPlan(null);
    if (!plan || plan === "(no plan)") return;
    void send(
      `Execute this approved plan now, step by step, and verify each step as you go:\n\n${plan}`,
      { executingPlan: true },
    );
  }

  function discardPlan(): void {
    setPendingPlan(null);
    push({ role: "activity", text: "Plan discarded — nothing was executed." });
  }

  /** Answer an AI question card (BACKEND GATE): bake the chosen ids back
   *  into the persisted assistant entry (the card then renders resolved —
   *  including after reloads, because the answeredId lives in the entry
   *  text itself), and push the composed answer through the NORMAL send()
   *  flow so the model receives it as an ordinary user reply. */
  function answerChoiceCard(answerText: string, rawBlock: string, answeredId: string): void {
    // Historical BUILD-PICKER cards carry pickerKind in their raw block
    // and route back into the build flow instead of the plain chat send:
    // "types" → the composed build intent for that type, a type id → the
    // composed category intent. Everything else keeps the legacy path.
    let pickerKind = "";
    try {
      pickerKind = String((JSON.parse(rawBlock) as { pickerKind?: unknown }).pickerKind ?? "");
    } catch {
      /* malformed block → plain path */
    }
    setEntries((prev) =>
      prev.map((entry) => {
        if (entry.role !== "assistant" || !entry.text.includes(rawBlock)) return entry;
        const spec = parseChoiceSpec(rawBlock);
        if (!spec) return entry;
        return { ...entry, text: entry.text.replace(rawBlock, JSON.stringify({ ...spec, answeredId })) };
      }),
    );
    if (pickerKind === "types") {
      if (answeredId === "__custom__") {
        void send(`I want to build: ${answerText}`);
        return;
      }
      const kind = BUILD_TYPES.find((type) => type.id === answeredId);
      void send(kind ? `I want to build ${kind.phrase}` : `I want to build: ${answerText}`);
      return;
    }
    if (pickerKind) {
      const kind = BUILD_TYPES.find((type) => type.id === pickerKind);
      if (answeredId === "__custom__" || !kind) {
        void send(`I want to build ${kind?.phrase ?? "something"}: ${answerText}`);
        return;
      }
      const category = kind.categories.find((entry) => entry.id === answeredId);
      void send(
        `I want to build ${kind.phrase} in the "${category?.label ?? answerText}" category${
          category ? ` — e.g. ${category.hint}` : ""
        }`,
      );
      return;
    }
    void send(answerText);
  }

  /** Answer the STATE-driven pending choice card (the ask_user_choice
   *  gate): the question + a RESOLVED card (picked row checked, rows
   *  disabled) land in the conversation FIRST — the state card vanishes,
   *  but the exchange stays readable, even after reloads — then the
   *  composed answer runs through the normal send() flow. */
  function answerPendingChoice(answerText: string, answeredId: string): void {
    const choice = pendingChoice;
    setPendingChoice(null);
    if (choice) {
      push({
        role: "assistant",
        text: resolvedChoiceEntryText(choice.question, choice.options, answeredId, choice.recommended),
        ts: Date.now(),
      });
    }
    void send(answerText);
  }

  /** Fresh chat = no messages yet — the messages area then shows a
   *  centered hero instead of a first card. */
  const isFreshChat = !busy && entries.length === 0;
  const gatewayReady = Boolean(gatewayConfig?.token);
  /** CARD GATE — while a shown card awaits its answer (the AI gate card
   *  or the build picker), the chat input's send paths are disabled: the
   *  card IS the answer channel until it is answered or dismissed. The
   *  card's own "উত্তর পাঠান" button is unaffected, and card answers call
   *  send() directly, so this gate never blocks the flow it serves. */
  const cardGateActive = !busy && (pendingChoice !== null || buildPickerOpen);

  return (
    <div className="wb-view wb-ai-panel">
      <div className="wb-view-head wb-ai-head">
        <span className="wb-view-title wb-ai-title">
          <Bot size={18} aria-hidden="true" />
          AI
        </span>
        <span className="wb-view-actions">
          {/* New chat — one click starts a fresh session tab. */}
          <button
            aria-label="New chat session"
            className="wb-ai-newchat"
            disabled={busy}
            onClick={openSessionTab}
            title="New chat session"
            type="button"
          >
            <Plus size={13} aria-hidden="true" />
            New Chat
          </button>
          {/* Approval mode — Auto = edits apply instantly, no gate;
              Manual = every edit lands as an Accept/Reject card. */}
          <span className="wb-ai-mode-wrap">
            <button
              aria-expanded={modeOpen}
              aria-haspopup="menu"
              aria-label="AI approval mode"
              className={`wb-ai-mode-btn${modeOpen ? " open" : ""}${approvalMode === "auto" ? " auto" : ""}`}
              onClick={() => setModeOpen((open) => !open)}
              title="Approval mode — how the AI's file edits apply"
              type="button"
            >
              {approvalMode === "auto" ? (
                <Zap aria-hidden="true" size={12} />
              ) : (
                <ShieldCheck aria-hidden="true" size={12} />
              )}
              {approvalMode === "auto" ? "Auto" : "Manual"}
              <ChevronDown aria-hidden="true" className="wb-ai-mode-caret" size={11} />
            </button>
            {modeOpen ? (
              <>
                <div
                  aria-hidden="true"
                  className="wb-ai-menu-shield"
                  onClick={() => setModeOpen(false)}
                />
                <div className="wb-ai-mode-menu" role="menu">
                  <p className="wb-ai-mode-label">File-edit approval</p>
                  <button
                    aria-checked={approvalMode === "manual"}
                    className={`wb-ai-mode-item${approvalMode === "manual" ? " on" : ""}`}
                    onClick={() => {
                      setApprovalMode("manual");
                      setModeOpen(false);
                    }}
                    role="menuitemradio"
                    type="button"
                  >
                    <ShieldCheck aria-hidden="true" size={14} />
                    <span className="wb-ai-mode-item-text">
                      <b>Manual review</b>
                      <small>Every edit waits for your Accept / Reject</small>
                    </span>
                    {approvalMode === "manual" ? (
                      <Check aria-hidden="true" className="wb-ai-mode-check" size={13} />
                    ) : null}
                  </button>
                  <button
                    aria-checked={approvalMode === "auto"}
                    className={`wb-ai-mode-item${approvalMode === "auto" ? " on" : ""}`}
                    onClick={() => {
                      setApprovalMode("auto");
                      setModeOpen(false);
                    }}
                    role="menuitemradio"
                    type="button"
                  >
                    <Zap aria-hidden="true" size={14} />
                    <span className="wb-ai-mode-item-text">
                      <b>Auto-accept</b>
                      <small>Edits apply instantly — no review gate</small>
                    </span>
                    {approvalMode === "auto" ? (
                      <Check aria-hidden="true" className="wb-ai-mode-check" size={13} />
                    ) : null}
                  </button>
                </div>
              </>
            ) : null}
          </span>
          {proposals.length > 0 ? (
            <span className="wb-activity-badge" style={{ position: "static" }}>
              {proposals.length}
            </span>
          ) : null}
          <button
            aria-label="AI menu"
            className={`wb-icon-btn${menuOpen ? " active" : ""}`}
            onClick={() => setMenuOpen((open) => !open)}
            title="Sessions, skills and AI actions"
            type="button"
          >
            <MoreHorizontal size={14} />
          </button>
          <button aria-label="Close AI panel" className="wb-icon-btn" onClick={onClose} title="Close" type="button">
            <X size={13} />
          </button>
        </span>
      </div>

      {menuOpen ? (
        <>
          <div
            aria-hidden="true"
            className="wb-ai-menu-shield"
            onClick={() => setMenuOpen(false)}
          />
          <div className="wb-ai-menu">
            {/* Connection status row — which gateway/model answers. */}
            <div className="wb-ai-menu-info">
              <span className={`health-dot ${gatewayReady ? "ok" : ""}`} />
              <span className="wb-ai-menu-model">
                {gatewayConfig?.model || "AI gateway not configured"}
              </span>
            </div>
            <div className="wb-ai-menu-sep" />
            <button className="wb-ai-menu-item" onClick={() => { newChat(); setMenuOpen(false); }} type="button">
              <MessageSquarePlus size={13} /> New chat
            </button>
            <button
              className={`wb-ai-menu-item${openSection === "sessions" ? " active" : ""}`}
              onClick={() => { setOpenSection("sessions"); setMenuOpen(false); }}
              type="button"
            >
              <History size={13} /> Sessions
            </button>
            <button
              className={`wb-ai-menu-item${openSection === "skills" ? " active" : ""}`}
              onClick={() => { setOpenSection("skills"); setMenuOpen(false); }}
              type="button"
            >
              <Zap size={13} /> Skills
            </button>
            <button
              className={`wb-ai-menu-item${openSection === "memory" ? " active" : ""}`}
              onClick={() => { setOpenSection("memory"); setMenuOpen(false); }}
              type="button"
            >
              <BrainCircuit size={13} /> Memory
              <span className={`wb-ai-menu-check${memory.length > 0 ? " on" : ""}`}>
                {memory.length > 0 ? String(memory.length) : ""}
              </span>
            </button>
            <button className="wb-ai-menu-item" onClick={() => setPlanMode((value) => !value)} type="button">
              <ClipboardList size={13} />
              Plan mode — plan first, execute on approval
              <span className={`wb-ai-menu-check${planMode ? " on" : ""}`}>
                {planMode ? "✓" : ""}
              </span>
            </button>
            <button
              className="wb-ai-menu-item"
              onClick={() => setIncludeFileContext((value) => !value)}
              type="button"
            >
              <Paperclip size={13} />
              Include active file
              <span className={`wb-ai-menu-check${includeFileContext ? " on" : ""}`}>
                {includeFileContext ? "✓" : ""}
              </span>
            </button>
            <div className="wb-ai-menu-sep" />
            <button className="wb-ai-menu-item" onClick={() => { copyConversation(); setMenuOpen(false); }} type="button">
              <Copy size={13} /> Copy conversation
            </button>
            <button className="wb-ai-menu-item" onClick={() => { exportSession(); setMenuOpen(false); }} type="button">
              <Download size={13} /> Export session (.md)
            </button>
            <button
              className="wb-ai-menu-item"
              onClick={() => {
                window.location.href = "/settings";
                setMenuOpen(false);
              }}
              type="button"
            >
              <Settings size={13} /> AI settings (gateway / key)
            </button>
            <div className="wb-ai-menu-sep" />
            <button
              className="wb-ai-menu-item"
              disabled={busy || entries.length <= 1}
              onClick={() => {
                clearChat();
                setMenuOpen(false);
              }}
              type="button"
            >
              <Trash2 size={13} /> Clear chat
            </button>
          </div>
        </>
      ) : null}

      {openSection ? (
        <div className="wb-ai-page">
          <div className="wb-ai-page-head">
            <button
              aria-label="Back to chat"
              className="wb-icon-btn"
              onClick={() => setOpenSection(null)}
              title="Back to chat"
              type="button"
            >
              <ChevronLeft size={15} />
            </button>
            <span className="wb-ai-page-title">
              {openSection === "sessions" ? "Sessions" : openSection === "skills" ? "Skills" : "Memory"}
            </span>
            <span className="wb-ai-page-count">
              {openSection === "sessions"
                ? sessions.length
                : openSection === "skills"
                  ? skills.length
                  : memory.length}
            </span>
          </div>
          <div className="wb-ai-page-body">
            {openSection === "sessions" ? (
              sessions.length === 0 ? (
                <div className="wb-ai-page-empty">
                  <History size={20} aria-hidden="true" />
                  <p>No saved sessions yet — chats save automatically.</p>
                </div>
              ) : (
                <div className="wb-ai-card-list">
                  {sessions.map((session) => (
                    <div className={`wb-ai-item${session.id === sessionId ? " current" : ""}`} key={session.id}>
                      <button
                        className="wb-ai-item-main"
                        onClick={() => {
                          // Open as a TAB (not a replace) — multiple
                          // sessions can be alive at once; switching is
                          // instant and nothing is lost.
                          if (!openTabs.some((tab) => tab.id === session.id)) {
                            setOpenTabs((tabs) => [...tabs, { id: session.id, title: session.title }]);
                          }
                          switchSession(session.id);
                          setOpenSection(null);
                        }}
                        title={session.title}
                        type="button"
                      >
                        <span className="wb-ai-item-title">{session.title}</span>
                        <span className="wb-ai-item-meta">
                          {new Date(session.updatedAt).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })} · {session.entries.length} messages
                        </span>
                      </button>
                      <button
                        aria-label={`Delete session: ${session.title}`}
                        className="wb-icon-btn"
                        onClick={() => removeSession(session.id)}
                        title="Delete this session"
                        type="button"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )
            ) : openSection === "memory" ? (
              <>
                <p className="wb-ai-page-note">
                  These facts are injected into every chat — the AI reads them before answering. Tell the AI
                  &quot;মনে রাখো: …&quot;, use /remember, or add one here.
                </p>
                {memory.length === 0 ? (
                  <div className="wb-ai-page-empty">
                    <BrainCircuit size={20} aria-hidden="true" />
                    <p>Memory is empty.</p>
                  </div>
                ) : (
                  <div className="wb-ai-card-list">
                    {memory.map((entry) => (
                      <div className="wb-ai-item" key={entry.id}>
                        <div className="wb-ai-item-main static">
                          <span className="wb-ai-item-text">{entry.text}</span>
                          <span className="wb-ai-item-meta">
                            {new Date(entry.createdAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short" })}
                          </span>
                        </div>
                        <button
                          aria-label="Forget this fact"
                          className="wb-icon-btn"
                          onClick={() => setMemory(removeMemory(projectId, entry.id))}
                          title="Forget this fact"
                          type="button"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <p className="wb-ai-group-label">Add a fact</p>
                <div className="wb-ai-form">
                  <textarea
                    aria-label="New memory fact"
                    className="wb-ai-form-input wb-ai-form-area"
                    onChange={(event) => setNewMemoryText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey && newMemoryText.trim()) {
                        event.preventDefault();
                        setMemory(addMemory(projectId, newMemoryText));
                        setNewMemoryText("");
                      }
                    }}
                    placeholder="e.g. Deploy target is Vercel"
                    rows={2}
                    value={newMemoryText}
                  />
                  <button
                    className="wb-ai-form-save"
                    disabled={!newMemoryText.trim()}
                    onClick={() => {
                      setMemory(addMemory(projectId, newMemoryText));
                      setNewMemoryText("");
                    }}
                    type="button"
                  >
                    <Plus size={13} /> Add to memory
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="wb-ai-group-label">Your skills — click to run</p>
                {skills.length === 0 ? (
                  <div className="wb-ai-page-empty">
                    <Zap size={20} aria-hidden="true" />
                    <p>No saved skills yet — create one below.</p>
                  </div>
                ) : (
                  <div className="wb-ai-card-list">
                    {skills.map((skill) => (
                      <div className="wb-ai-item" key={skill.id}>
                        <button
                          className="wb-ai-item-main"
                          onClick={() => {
                            setOpenSection(null);
                            void send(skill.prompt);
                          }}
                          title={skill.prompt}
                          type="button"
                        >
                          <span className="wb-ai-item-title">{skill.name}</span>
                          <span className="wb-ai-item-meta">
                            {skill.prompt.length > 90 ? `${skill.prompt.slice(0, 90)}…` : skill.prompt}
                          </span>
                        </button>
                        <button
                          aria-label={`Delete skill: ${skill.name}`}
                          className="wb-icon-btn"
                          onClick={() => setSkills(removeSkill(projectId, skill.id))}
                          title="Delete this skill"
                          type="button"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <p className="wb-ai-group-label">Create a skill</p>
                <div className="wb-ai-form">
                  <label className="wb-ai-form-label" htmlFor="wb-skill-name">
                    Name
                  </label>
                  <input
                    className="wb-ai-form-input"
                    id="wb-skill-name"
                    onChange={(event) => setNewSkillName(event.target.value)}
                    placeholder="e.g. Fix tests"
                    value={newSkillName}
                  />
                  <label className="wb-ai-form-label" htmlFor="wb-skill-prompt">
                    Prompt
                  </label>
                  <textarea
                    className="wb-ai-form-input wb-ai-form-area"
                    id="wb-skill-prompt"
                    onChange={(event) => setNewSkillPrompt(event.target.value)}
                    placeholder="What the AI should do when this skill runs…"
                    rows={4}
                    value={newSkillPrompt}
                  />
                  <button
                    className="wb-ai-form-save"
                    disabled={!newSkillName.trim() || !newSkillPrompt.trim()}
                    onClick={() => {
                      setSkills(addSkill(projectId, newSkillName, newSkillPrompt));
                      setNewSkillName("");
                      setNewSkillPrompt("");
                    }}
                    type="button"
                  >
                    <Plus size={13} /> Save skill
                  </button>
                </div>
                <p className="wb-ai-group-label">Built-in skills</p>
                <div className="wb-ai-card-list">
                  {SKILLS.map((skill) => (
                    <button
                      className="wb-ai-item"
                      key={skill.label}
                      onClick={() => {
                        setOpenSection(null);
                        void send(skill.prompt);
                      }}
                      type="button"
                    >
                      <span className="wb-ai-item-main">
                        <span className="wb-ai-item-title">{skill.label}</span>
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      ) : (
        <>
        {/* Session tabs — multiple chats alive at once, VS Code/Claude
            style. Switching is instant (registry-backed) and while a
            turn runs the other tabs lock, so a stream can never bleed
            into the wrong conversation. */}
        {openTabs.length > 0 ? (
          <div className="wb-ai-tabs">
            {openTabs.map((tab) => (
              <button
                aria-current={tab.id === sessionId ? "true" : undefined}
                className={`wb-ai-tab${tab.id === sessionId ? " active" : ""}`}
                disabled={busy && tab.id !== sessionId}
                key={tab.id}
                onClick={() => switchSession(tab.id)}
                title={tab.title}
                type="button"
              >
                <Bot aria-hidden="true" className="wb-ai-tab-icon" size={10} />
                <span className="wb-ai-tab-title">{tab.title}</span>
                {openTabs.length > 1 ? (
                  <span
                    aria-label={`Close tab: ${tab.title}`}
                    className="wb-ai-tab-close"
                    onClick={(event) => {
                      event.stopPropagation();
                      closeSessionTab(tab.id);
                    }}
                    role="button"
                    tabIndex={-1}
                  >
                    <X size={10} />
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
        <div
          className="wb-ai-messages"
          onScroll={() => {
            const list = listRef.current;
            if (!list) return;
            stickToBottomRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
          }}
          ref={listRef}
        >
        {isFreshChat ? (
          <div className="wb-ai-welcome">
            <Sparkles aria-hidden="true" className="wb-ai-welcome-icon" size={24} />
            <p className="wb-ai-welcome-title">What should we work on?</p>
            <p className="wb-ai-welcome-sub">
              {root
                ? "I can read, edit, run and use git across your open folder — just ask in plain language."
                : "Chat and live URL checks work right away — open a folder to unlock file, terminal and git tools."}
            </p>
            <button
              className="wb-ai-newchat wb-ai-build-start"
              onClick={() => {
                // The card alone lands abruptly — SPEAK FIRST: the MODEL
                // writes this moment's greeting live (context + language),
                // it streams in, and the picker opens only once the line
                // is fully "said". Unreachable gateway → rotating fallback
                // pools keep the flow alive.
                speakFromModel(
                  'The user just clicked "I want to build something" in a fresh chat. Greet them warmly in 1-2 sentences and invite them to pick what they want to build from the picker card opening below.',
                  () => window.setTimeout(() => setBuildPickerOpen(true), 400),
                  "greeting",
                );
              }}
              title="কী বানাবেন — বেছে নিন"
              type="button"
            >
              <Hammer size={13} aria-hidden="true" />
              I want to build something
            </button>
          </div>
        ) : (
          entries.map((entry, index) =>
          entry.role === "thought" ? (
            // Legacy renderer — saved sessions from before real SSE
            // streaming may carry collapsible thought rows; new turns
            // narrate live into their own bubbles instead.
            <details className="wb-ai-thought" key={index}>
              <summary>
                <Sparkles size={11} aria-hidden="true" /> Thought {(entry as { seconds: number }).seconds}s
              </summary>
              <p className="wb-ai-thought-text">{entry.text}</p>
            </details>
          ) : entry.role === "activity" ? (
            <p className="wb-ai-activity" key={index}>
              <Wrench size={11} aria-hidden="true" /> {entry.text}
            </p>
          ) : entry.role === "snapshot" ? (
            // Collapsible page snapshot — the AI's view of the page,
            // collapsed by default (the YAML is long), one click to see
            // exactly what the model was looking at when it navigated.
            <CollapsibleBrowserLog
              icon={<FileText size={11} aria-hidden="true" />}
              key={index}
              label="Page snapshot"
              text={entry.text}
            />
          ) : entry.role === "console" ? (
            <CollapsibleBrowserLog
              icon={<Terminal size={11} aria-hidden="true" />}
              key={index}
              label="Console messages"
              text={entry.text}
            />
          ) : entry.role === "network" ? (
            <CollapsibleBrowserLog
              icon={<Network size={11} aria-hidden="true" />}
              key={index}
              label="Network requests"
              text={entry.text}
            />
          ) : entry.role === "image" ? (
            <ChatImage entry={entry} fallbackRoot={root ?? undefined} key={index} />
          ) : (
            <div className={`wb-ai-msg ${entry.role}`} key={index}>
              {renderRich(entry.text, { choicesDisabled: busy, onChoiceAnswer: answerChoiceCard })}
              {entry.role === "assistant" && entry.streaming ? (
                <span aria-hidden="true" className="wb-ai-caret" />
              ) : null}
              {/* Arrival time — user text and AI responses alike. The
                  final AI bubble of a send also carries its duration. */}
              {(entry.role === "user" || entry.role === "assistant") && entry.ts ? (
                <span className="wb-ai-msg-time">
                  {formatChatTime(entry.ts)}
                  {entry.role === "assistant" && entry.durationMs
                    ? ` · ${(entry.durationMs / 1000).toFixed(1)}s`
                    : ""}
                </span>
              ) : null}
              {(entry.role === "assistant" || entry.role === "user") && entry.text ? (
                <button
                  aria-label={entry.role === "user" ? "Copy your message" : "Copy answer"}
                  className="wb-icon-btn wb-ai-copy"
                  onClick={() => copyEntry(entry.text)}
                  title="Copy"
                  type="button"
                >
                  <Copy size={12} />
                </button>
              ) : null}
            </div>
          ),
          ))
        }
        {busy ? (
          <p className="wb-ai-activity muted">
            <Bot size={11} className="wb-spin" style={{ verticalAlign: -2 }} />
            {phase === "thinking" ? `Thinking… ${elapsed}s` : `Working… ${elapsed}s`}
            {currentStep ? ` — ${currentStep}` : ""}
          </p>
        ) : null}
      </div>

      {hasSelection && !busy ? (
        <div className="wb-ai-quick">
          <span className="wb-ai-quick-label">Selection:</span>
          <button className="wb-ai-quick-btn" onClick={() => send("Explain the selected code.")} type="button">Explain</button>
          <button className="wb-ai-quick-btn" onClick={() => send("Refactor the selected code — cleaner, same behavior. Propose the change.")} type="button">Refactor</button>
          <button className="wb-ai-quick-btn" onClick={() => send("Find and fix the problem in the selected code. Propose the fix.")} type="button">Fix</button>
        </div>
      ) : null}

      {/* Fresh-chat BUILD PICKER — the "I want to build something" quick
          start, in TWO levels: the type card (app / website / game /
          deck / slider), then the picked type's full CATEGORY card. The
          final pick flows through the NORMAL send() flow as a user
          message ("I want to build an app in the Productivity category
          — e.g. Task Manager, To-do, Notes"), so the AI's own APP IDEA
          CARD / BACKEND GATE sequence takes over from there. The
          free-text "অন্য কিছু" row works on BOTH levels. The picker
          lives while the chat holds no REAL user message yet — the
          speak-first greeting above is an assistant entry and does not
          count; busy hides it, the first typed/picked answer retires it
          for good. */}
      {buildPickerOpen && !busy && !speechPlaying && !entries.some((entry) => entry.role === "user") ? (
        <div className="wb-ai-plan-card wb-ai-choice-gate">
          <div className="wb-ai-plan-head">
            <Hammer size={13} aria-hidden="true" />
            <span>
              {buildKind
                ? `${BUILD_TYPES.find((type) => type.id === buildKind)?.label ?? "Build"} — which category?`
                : "What do you want to build?"}
            </span>
            {/* Back — from the category card to the type card. */}
            {buildKind ? (
              <button
                aria-label="Back to all build types"
                className="wb-ai-choice-dismiss"
                onClick={() => setBuildKind(null)}
                title="পেছনে — সব ধরন"
                type="button"
              >
                <ChevronLeft size={11} />
              </button>
            ) : null}
            <button
              aria-label="Dismiss — type your own idea instead"
              className="wb-ai-choice-dismiss"
              onClick={() => {
                // Dismissing still speaks, and the card lands in the
                // conversation UNANSWERED — re-answerable right there
                // later (the raw block carries pickerKind so a late
                // answer routes back into the build flow).
                if (buildKind === null) {
                  push({
                    role: "assistant",
                    text: resolvedChoiceEntryText(
                      "What do you want to build?",
                      BUILD_TYPES.map(({ id, label, hint }) => ({ id, label, hint })),
                      undefined,
                      undefined,
                      "types",
                    ),
                    ts: Date.now(),
                  });
                } else {
                  const kind = BUILD_TYPES.find((type) => type.id === buildKind);
                  if (kind) {
                    push({
                      role: "assistant",
                      text: resolvedChoiceEntryText(
                        `${kind.label} — which category?`,
                        kind.categories,
                        undefined,
                        undefined,
                        kind.id,
                      ),
                      ts: Date.now(),
                    });
                  }
                }
                speakFromModel(
                  "The user dismissed the build-picker card (the type or category step) without answering. Write 1-2 short, reassuring sentences telling them the card stays in the conversation above and they can answer it in place later, or simply type their idea.",
                  undefined,
                  "dismiss",
                );
                setBuildKind(null);
                setBuildPickerOpen(false);
              }}
              title="এখন নয় — বন্ধ করো"
              type="button"
            >
              <X size={11} />
            </button>
          </div>
          {buildKind === null ? (
            <ChoiceCard
              onAnswer={(answerText, _rawBlock, answeredId) => {
                // A known type opens its CATEGORY card; the "অন্য কিছু"
                // free text goes straight to the chat — with the type
                // question + resolved card left in the conversation.
                if (answeredId === "__custom__") {
                  push({
                    role: "assistant",
                    text: resolvedChoiceEntryText(
                      "What do you want to build?",
                      BUILD_TYPES.map(({ id, label, hint }) => ({ id, label, hint })),
                      answeredId,
                    ),
                    ts: Date.now(),
                  });
                  setBuildPickerOpen(false);
                  void send(`I want to build: ${answerText}`);
                } else {
                  // The answered TYPE card lands in the conversation too —
                  // resolved (pick checked, rows locked) — so the two-level
                  // flow reads as a chat trail: type card → category card →
                  // answer, never a bottom-card swap. A short streamed
                  // transition line bridges the two cards (never a silent
                  // swap), and the category card opens only once it is
                  // fully "said".
                  const kind = BUILD_TYPES.find((type) => type.id === answeredId);
                  const kindLabel = kind?.label ?? answeredId;
                  // ORDER MATTERS: the answered type card drops into the
                  // conversation IMMEDIATELY (the pick is a fact), THEN the
                  // transition line streams BETWEEN the two cards, and only
                  // when the last word lands does the category card open.
                  // speechPlaying keeps the bottom card zone empty during
                  // the line, so the speech always sits in the middle.
                  push({
                    role: "assistant",
                    text: resolvedChoiceEntryText(
                      "What do you want to build?",
                      BUILD_TYPES.map(({ id, label, hint }) => ({ id, label, hint })),
                      answeredId,
                    ),
                    ts: Date.now(),
                  });
                  speakFromModel(
                    `The user just picked "${kindLabel}" as what they want to build. Write 1-2 short, encouraging sentences that lead into the category-selection card opening next.`,
                    () => setBuildKind(answeredId),
                    "typePick",
                    kindLabel,
                  );
                }
              }}
              rawBlock="wb-build-picker-types"
              spec={{ multi: false, options: BUILD_TYPES.map(({ id, label, hint }) => ({ id, label, hint })) }}
            />
          ) : (
            <ChoiceCard
              onAnswer={(answerText, _rawBlock, answeredId) => {
                const kind = BUILD_TYPES.find((type) => type.id === buildKind);
                // The category ask + resolved card land in the conversation
                // BEFORE the picker closes — the pick stays readable as
                // part of the chat, not just as the sent message.
                if (kind) {
                  push({
                    role: "assistant",
                    text: resolvedChoiceEntryText(`${kind.label} — which category?`, kind.categories, answeredId),
                    ts: Date.now(),
                  });
                }
                setBuildKind(null);
                setBuildPickerOpen(false);
                if (!kind || answeredId === "__custom__") {
                  void send(`I want to build ${kind?.phrase ?? "something"}: ${answerText}`);
                } else {
                  const category = kind.categories.find((entry) => entry.id === answeredId);
                  void send(
                    `I want to build ${kind.phrase} in the "${category?.label ?? answerText}" category${
                      category ? ` — e.g. ${category.hint}` : ""
                    }`,
                  );
                }
              }}
              key={buildKind}
              rawBlock={`wb-build-picker-cats-${buildKind}`}
              spec={{
                multi: false,
                options: BUILD_TYPES.find((type) => type.id === buildKind)?.categories ?? [],
              }}
            />
          )}
        </div>
      ) : null}

      {/* Pending ask_user_choice — the BACKEND GATE's mechanical checkbox
          card. The model's turn ended awaiting this pick; answering runs
          the choice through the normal send() flow. */}
      {pendingChoice && !busy ? (
        <div className="wb-ai-plan-card wb-ai-choice-gate">
          <div className="wb-ai-plan-head">
            <ClipboardList size={13} aria-hidden="true" />
            <span>{pendingChoice.question}</span>
            {/* Dismiss — closes the card WITHOUT answering; the run stays
                paused and the user resumes whenever they type anything. */}
            <button
              aria-label="Dismiss this question without answering"
              className="wb-ai-choice-dismiss"
              onClick={() => {
                // Dismissing keeps the ask alive: the question + the
                // UNANSWERED card land in the conversation (re-answerable
                // in place later), and a line says so.
                const choice = pendingChoice;
                setPendingChoice(null);
                if (choice) {
                  push({
                    role: "assistant",
                    text: resolvedChoiceEntryText(choice.question, choice.options, undefined, choice.recommended),
                    ts: Date.now(),
                  });
                }
                speakFromModel(
                  "The user dismissed the backend-choice card without answering. Write 1-2 short, reassuring sentences telling them the card stays in the conversation above and they can answer it in place later, or simply type their pick.",
                  undefined,
                  "dismiss",
                );
              }}
              title="এখন নয় — card বন্ধ করো (পরে লিখলেই চলবে)"
              type="button"
            >
              <X size={11} />
            </button>
          </div>
          <ChoiceCard
            key={`gate-${pendingChoice.question}`}
            onAnswer={(answerText, _rawBlock, answeredId) => answerPendingChoice(answerText, answeredId)}
            rawBlock={JSON.stringify(pendingChoice)}
            spec={{ multi: pendingChoice.multi, options: pendingChoice.options, recommendedId: pendingChoice.recommended }}
          />
        </div>
      ) : null}

      {/* Plan awaiting approval — plan mode's user gate. The plan text
          itself is the assistant bubble above; this card only decides. */}
      {pendingPlan && !busy ? (
        <div className="wb-ai-plan-card">
          <div className="wb-ai-plan-head">
            <ClipboardList size={13} aria-hidden="true" />
            <span>Plan ready</span>
            <span className="wb-ai-plan-hint">nothing runs without your approval</span>
          </div>
          <div className="wb-ai-plan-actions">
            <button className="wb-ai-plan-execute" onClick={executePlan} type="button">
              <Play size={12} aria-hidden="true" /> Execute plan
            </button>
            <button className="wb-ai-plan-discard" onClick={discardPlan} type="button">
              Discard
            </button>
          </div>
        </div>
      ) : null}

      {/* AI-proposed changes — ONE recommended action card (per-file
          accept/reject cards confused users; the summary card + optional
          diff review is the recommended system). */}
      {proposals.length > 0 && !reviewing ? (
        <div className="wb-ai-card">
          <p className="wb-ai-card-title">
            <Sparkles size={12} aria-hidden="true" />
            {proposals.length} change{proposals.length === 1 ? "" : "s"} proposed
          </p>
          <p className="wb-ai-card-files">
            {proposals.map((proposal) => proposal.path).join(", ")}
          </p>
          <div className="wb-ai-card-actions">
            <button className="wb-ai-card-accept" onClick={onAcceptAll} type="button">
              ✓ Accept all
            </button>
            <button className="wb-ai-card-review" onClick={onReview} type="button">
              🔍 Review diffs
            </button>
            <button className="wb-ai-card-reject" onClick={onRejectAll} type="button">
              ✕ Reject all
            </button>
          </div>
        </div>
      ) : null}

      {/* Composer — chat-only. Page views (sessions / skills / memory)
          replace the ENTIRE area below the header, composer included. */}
      {attachments.length > 0 ? (
        <div className="wb-ai-attachments">
          {attachments.map((file, index) => (
            <span className="wb-ai-attach-chip" key={`${file.name}-${index}`}>
              <Paperclip size={11} aria-hidden="true" />
              {file.name}
              <button
                aria-label={`Remove attachment: ${file.name}`}
                className="wb-icon-btn"
                onClick={() => setAttachments((prev) => prev.filter((_, entryIndex) => entryIndex !== index))}
                title="Remove this attachment"
                type="button"
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="wb-ai-input-row">
        <button
          aria-label="Attach a text file"
          className="wb-icon-btn wb-ai-attach"
          disabled={busy}
          onClick={() => fileInputRef.current?.click()}
          title="Attach a text file — its content joins your message"
          type="button"
        >
          <Paperclip size={14} />
        </button>
        <textarea
          aria-label="Ask the AI"
          className="wb-ai-input wb-ai-input-area"
          disabled={busy}
          onChange={(event) => {
            setInput(event.target.value);
            const el = event.target;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
          }}
          onKeyDown={(event) => {
            // Enter sends; Shift+Enter is a newline (chat convention).
            // The card gate blocks the Enter bypass — same rule as the
            // disabled Send button: answer or dismiss the card first.
            if (event.key === "Enter" && !event.shiftKey && input.trim() && !cardGateActive) {
              event.preventDefault();
              void send(input);
            }
          }}
          placeholder={root ? "Ask, edit, run — scoped to your open folder…" : "Ask anything — open a folder to unlock file tools…"}
          ref={inputRef}
          rows={2}
          value={input}
        />
        {busy ? (
          <button
            aria-label="Stop"
            className="wb-icon-btn wb-ai-send wb-ai-stop"
            onClick={() => abortRef.current?.abort()}
            title="Stop the current AI work"
            type="button"
          >
            <Square size={14} />
          </button>
        ) : (
          <button
            aria-label="Send"
            className="wb-icon-btn wb-ai-send"
            disabled={!input.trim() || cardGateActive}
            onClick={() => void send(input)}
            title={cardGateActive ? "আগে কার্ডের উত্তর দিন বা ✕ চাপুন" : "Send"}
            type="button"
          >
            <Send size={14} />
          </button>
        )}
      </div>
      <input
        aria-hidden="true"
        multiple
        onChange={(event) => {
          // Materialize the FileList FIRST — input.value = "" empties the
          // live list, and the async reader would get nothing.
          const pickedFiles = Array.from(event.target.files ?? []);
          event.target.value = "";
          void pickAttachments(pickedFiles);
        }}
        ref={fileInputRef}
        style={{ display: "none" }}
        type="file"
      />
        </>
      )}
    </div>
  );
}
