// Playwright MCP bridge — a hand-rolled MCP stdio client to the
// OFFICIAL @playwright/mcp server (pinned). Migrated from
// mcp-server/src/playwrightMcp.ts when that server was retired: same
// behavior, no MCP SDK dependency — the stdio wire is the same
// Content-Length framing the LSP bridge already speaks.
//
//   • lazy singleton child, restarted automatically if it dies
//   • every tool call serialized through a promise chain
//   • VERSION PIN: @playwright/mcp@0.0.82 — `latest` is forbidden here
//     (version drift changed tool behavior mid-walkthrough once).
//   • headed by default — the user SEES the browser the chat drives.

import { spawn } from "node:child_process";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const MCP_PACKAGE = "@playwright/mcp@0.0.82";
const MCP_PROTOCOL_VERSION = "2024-11-05";

let child = null;
let starting = null;
let ready = false;
let nextId = 1;
const pending = new Map();
let toolQueue = Promise.resolve();

// MCP stdio wire = NEWLINE-DELIMITED JSON (not the Content-Length
// framing LSP uses) — one JSON object per line, both directions.
function frameMessage(message) {
  return Buffer.from(JSON.stringify(message) + "\n", "utf8");
}

function createLineParser(onMessage) {
  let buffer = "";
  return function feed(chunk) {
    buffer += chunk.toString("utf8");
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch {
        /* a malformed line never kills the bridge */
      }
    }
  };
}

function ensureChild() {
  if (child && child.exitCode === null) return child;
  const isWin = process.platform === "win32";
  const next = spawn(
    isWin ? "cmd" : "npx",
    // --isolated: the AI gets its OWN ephemeral browser — without this it
    // attached to the shared persistent profile and drove the SAME
    // browser window the developer is testing in.
    // NO --viewport-size pin anymore: the pinned 1440×900 rendered every
    // page at exactly 1440 CSS px regardless of the real window — on a
    // bigger monitor the right side showed as dead white, and on a
    // smaller laptop screen the right part of the page was CLIPPED
    // outright (both live-observed by the user). The viewport now follows
    // the real window, and fitWindowToScreen() grows the window to the
    // monitor once per session.
    [...(isWin ? ["/d", "/s", "/c", "npx"] : []), MCP_PACKAGE, "--isolated"],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  child = next;
  const feed = createLineParser((message) => {
    if (message.id !== undefined && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? "MCP error"));
      else waiter.resolve(message.result);
    }
  });
  next.stdout.on("data", (chunk) => feed(chunk));
  next.stderr.on("data", () => {
    /* npx download progress / server logs — swallowed */
  });
  next.on("exit", () => {
    // Any in-flight requests reject; the next call respawns fresh.
    for (const waiter of pending.values()) waiter.reject(new Error("Playwright MCP child exited"));
    pending.clear();
    ready = false;
    if (child === next) child = null;
  });
  return next;
}

function request(method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const c = ensureChild();
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP ${method} timed out`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    try {
      c.stdin.write(frameMessage({ jsonrpc: "2.0", id, method, params }));
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

async function ensureReady() {
  if (ready) return;
  if (starting) return starting;
  starting = (async () => {
    const c = ensureChild();
    try {
      await request("initialize", {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "lattice-runner-bridge", version: "0.1.0" },
      }, 120_000);
      c.stdin.write(frameMessage({ jsonrpc: "2.0", method: "notifications/initialized" }));
      ready = true;
      // The Chromium window appears shortly after initialize — maximize
      // it with a few retries (npx cold-start + window creation lag), so
      // it fills whatever monitor it opened on and ANY monitor the user
      // later drags it to (native maximized-drag behavior).
      [2000, 5000, 9000].forEach((delay) => setTimeout(() => maximizeChromiumWindow(), delay));
    } catch (error) {
      // A failed initialize poisons the child (a second initialize on the
      // same connection is a protocol error) — kill it so the next call
      // respawns clean. Classic case: npx downloading the package past
      // the timeout on first ever use.
      try {
        c.kill();
      } catch {
        /* already gone */
      }
      if (child === c) child = null;
      ready = false;
      throw error;
    }
  })().finally(() => {
    starting = null;
  });
  return starting;
}

function enqueueTool(task) {
  const next = toolQueue.then(task, task);
  toolQueue = next.catch(() => undefined);
  return next;
}

/** MAXIMIZE the browser window (Windows) — the whole screen-fit story in
 *  one native move: a maximized window fills the monitor it is on, and
 *  when the user DRAGS it to another monitor, Windows itself re-fills
 *  the new monitor — zero runner involvement, no resize racing with the
 *  navigating chatbot (live user rule: "shob screen a properly dekhai").
 *  Finds the Chromium top-level window through the MCP child's process
 *  tree (chrome's parent = the MCP node child), then ShowWindow(SW_MAXIMIZE). */
function maximizeChromiumWindow() {
  if (process.platform !== "win32" || !child || child.exitCode !== null) return;
  const mcpPid = child.pid;
  const script = [
    "Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int c);' -Name W -Namespace N;",
    `$kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=${mcpPid}" | Select-Object -ExpandProperty ProcessId;`,
    "$ws = Get-Process chrome -ErrorAction SilentlyContinue | Where-Object { $kids -contains $PSItem.Id -and $PSItem.MainWindowHandle -ne 0 } | Select-Object -ExpandProperty MainWindowHandle;",
    "foreach ($h in $ws) { [N.W]::ShowWindow([IntPtr]$h, 3) }",
  ].join("\n");
  const ps = spawn("powershell", ["-NoProfile", "-Command", script], {
    stdio: "ignore",
    windowsHide: true,
  });
  ps.on("error", () => undefined); // powershell missing → nothing to do
}

/** Connection status for the /mcp slash command. */
export function playwrightStatus() {
  return {
    connected: Boolean(ready && child && child.exitCode === null),
    package: MCP_PACKAGE,
  };
}

/** Drop the MCP connection (kills the child). */
export function playwrightDisconnect() {
  ready = false;
  const c = child;
  child = null;
  for (const waiter of pending.values()) waiter.reject(new Error("Playwright MCP disconnected"));
  pending.clear();
  try {
    c?.kill();
  } catch {
    /* already gone */
  }
  return { disconnected: Boolean(c) };
}

/** Live tool catalog from the official server. */
export async function listPlaywrightTools() {
  await ensureReady();
  const res = await request("tools/list", {}, 60_000);
  return (res?.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
  }));
}

/** Evidence dir for QA runs — the bridge SAVES every image a browser
 *  tool returns (screenshots, failure captures) under qa-evidence/ and
 *  NAMES the path in the result. The chat AI's testing workflow cites
 *  these paths as the Evidence Reference, so the save is part of the
 *  contract — without it the model was told to cite files that never
 *  existed.
 *
 *  The dir comes from the CALLER: /playwright/call resolves the user's
 *  OPEN WORKSPACE and passes <root>/qa-evidence — evidence lands inside
 *  the folder the user has open (visible in the file tree, readable by
 *  the AI's own workspace tools), on EVERY machine, not just wherever
 *  the runner happened to be started from. No root → the runner's CWD
 *  stays the fallback so bare runner consumers keep working. */
async function saveEvidence(name, block, dir) {
  try {
    await mkdir(dir, { recursive: true });
    // Date.now() filenames — ISO colons are illegal on Windows.
    const ext = block.mimeType === "image/jpeg" ? ".jpg" : ".png";
    const file = `${name.replace(/[^a-z0-9_-]/gi, "_")}-${Date.now()}-${evidenceSeq++}${ext}`;
    await writeFile(join(dir, file), Buffer.from(block.data ?? "", "base64"));
    return `qa-evidence/${file}`;
  } catch {
    return null; // evidence saving never breaks the browser call itself
  }
}
let evidenceSeq = 1;

/** Forward one browser tool call; text parts joined, images saved under
 *  the evidence dir (workspace qa-evidence/ when a root rides along).
 *  Returns { text, images } — `images` lists the saved workspace-relative
 *  paths so the chat panel can render them INLINE instead of leaving the
 *  user with a bare path nobody could open.
 *
 *  TWO save paths feed `images`:
 *  1. image content blocks → saved here directly (older behavior);
 *  2. @playwright/mcp@0.0.82's OWN file saves: browser_take_screenshot
 *     (and console/network evidence) write the file THEMSELVES, relative
 *     to the MCP child's cwd (= the runner's CWD — an arbitrary,
 *     machine-dependent directory), and return a TEXT-ONLY result with
 *     markdown links like [Screenshot](qa-evidence\foo.png). No image
 *     block ever arrives, so the files are located, MOVED into the
 *     workspace evidence dir, and reported — evidence lands inside the
 *     folder the user has open, on every machine, and the panel can
 *     render it. */
const EVIDENCE_REF_RE = /qa-evidence[/\\]([A-Za-z0-9 _().\-\\/]+\.(?:png|jpe?g|webp|gif|bmp|svg|log|txt|json))/gi;

async function collectReferencedEvidence(text, evidenceDir) {
  const images = [];
  const seen = new Set();
  for (const match of text.matchAll(EVIDENCE_REF_RE)) {
    const rel = `qa-evidence/${match[1].replace(/^[\\/]+/, "").replace(/\\/g, "/")}`;
    if (seen.has(rel)) continue;
    seen.add(rel);
    // Where the MCP child wrote it: relative to ITS cwd (inherited from
    // this process). Inside the evidence dir already → nothing to move.
    const fileName = rel.slice("qa-evidence/".length);
    const dest = join(evidenceDir, fileName);
    if (dest === join(process.cwd(), "qa-evidence", fileName)) {
      const inPlace = await stat(dest).catch(() => null);
      if (inPlace?.isFile() && /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(fileName)) images.push(rel);
      continue;
    }
    const src = join(process.cwd(), "qa-evidence", fileName);
    const srcStat = await stat(src).catch(() => null);
    if (!srcStat?.isFile()) continue;
    try {
      await mkdir(dirname(dest), { recursive: true });
      await rename(src, dest);
    } catch {
      continue; // a move failure never breaks the browser call itself
    }
    if (/\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(fileName)) images.push(rel);
  }
  return images;
}

/** Canonical browser URL from anything a chat model plausibly meant as a
 *  local path. TWO problems this fixes, both live-observed:
 *  1. The model writes Windows paths the way a human does —
 *     `file://D:\MY PORTFOLIO\…\mockup.html` (two slashes, backslashes,
 *     an unencoded space) is an INVALID URL, page.goto throws "Cannot
 *     navigate to invalid URL".
 *  2. Even the CANONICAL file:/// form is refused — @playwright/mcp
 *     blocks the file: protocol outright ("Access to \"file:\" protocol
 *     is blocked"), so the model concluded "file:// is broken" and
 *     burned the session spawning Python static servers (hung exec,
 *     server.log litter) to view ONE html file.
 *  Fix: normalize the path, then — when a serveBase rides along (the
 *  runner's guarded /workspace-file preview route) — map it onto that
 *  route as a loopback http URL. The absolute path BECOMES the URL
 *  path, so the page's own relative assets (./style.css) resolve
 *  against the same route without any help. No serveBase (bare runner
 *  consumers) → canonical file:/// stays, and the tool's honest error
 *  survives. Accepted inputs:
 *    file:///D:/dir/page.html            (already canonical — re-encoded safely)
 *    file://D:\dir\page.html             (two slashes, backslashes)
 *    file://localhost/D:/dir/page.html   (host form)
 *    D:\dir\page.html  D:/dir/page.html  (bare absolute path, no scheme)
 *    page.html  ./dir/page.html          (relative — resolved against the
 *                                         open workspace root, opts.root)
 *  Non-file schemes (http/https/about/data/blob/chrome…) pass through
 *  untouched; an unresolvable input is returned as-is. POSIX absolute
 *  paths work too — pathToFileURL resolves per the RUNNING platform. */
export function normalizeBrowserUrl(raw, opts = {}) {
  const input = String(raw ?? "").trim();
  if (!input) return input;
  const root = opts?.root;
  const serveBase = opts?.serveBase;
  let p = input;
  if (/^file:/i.test(p)) {
    p = p.replace(/^file:/i, "");
    if (p.startsWith("//")) {
      p = p.slice(2);
      if (/^localhost(?=\/)/i.test(p)) p = p.slice("localhost".length);
      // file:///D:/x — one extra slash before a drive letter only
      if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
    }
    // An already-percent-encoded input must not double-encode (%20 → %2520)
    try { p = decodeURIComponent(p); } catch { /* malformed % — keep raw */ }
  } else {
    // A single letter before the colon is a DRIVE (D:\…), not a scheme —
    // only multi-letter schemes (http:, https:, about:, …) pass through.
    const scheme = p.match(/^([a-z][a-z0-9+.-]*):/i);
    if (scheme && scheme[1].length > 1) return input;
  }
  // A fragment/query the model appended to the FILE path ("page.html#team")
  // belongs on the FINAL url, never inside it — split it off first,
  // re-append after the path is mapped.
  let suffix = "";
  const at = p.search(/[?#]/);
  if (at !== -1) {
    suffix = p.slice(at);
    p = p.slice(0, at);
  }
  p = p.replace(/\\/g, "/");
  const absolute =
    /^[a-zA-Z]:\//.test(p) || p.startsWith("/")
      ? p
      : root && String(root).trim()
        ? join(String(root), p)
        : null;
  if (!absolute) return input;
  if (serveBase && String(serveBase).trim()) {
    // Keep ":" (drive) readable, encode everything that could otherwise
    // change URL meaning (# ? & % and spaces); empties preserved so a
    // POSIX leading slash survives segment encoding.
    const urlPath = absolute
      .replace(/\\/g, "/")
      .split("/")
      .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ":"))
      .join("/");
    return `${serveBase}/${urlPath}${suffix}`;
  }
  return `${pathToFileURL(absolute).href}${suffix}`;
}

export async function callPlaywrightTool(name, args, opts = {}) {
  const evidenceDir = opts.evidenceDir ?? join(process.cwd(), "qa-evidence");
  return enqueueTool(async () => {
    await ensureReady();
    // Screenshots ALWAYS get a filename under qa-evidence/ — without one
    // the official MCP saves into its own temp output dir and returns a
    // path nothing downstream can find (live-observed: several captures
    // in one run, only the ones the model itself named under
    // qa-evidence/ ever surfaced). The model's chosen basename survives;
    // any directory/traversal part of it is stripped.
    let callArgs = args ?? {};
    if (/screenshot/i.test(name)) {
      const supplied = typeof callArgs.filename === "string" ? callArgs.filename.trim() : "";
      const base =
        supplied.replace(/\\/g, "/").split("/").pop() ||
        `${name.replace(/[^a-z0-9_-]/gi, "_")}-${Date.now()}-${evidenceSeq++}.png`;
      callArgs = { ...callArgs, filename: `qa-evidence/${base}` };
    }
    // Network lists ALWAYS include static resources. The default (false)
    // answers with a "11 static requests not shown" note — and on pages
    // whose only traffic at call time is static, that note is the WHOLE
    // result: the panel's network bubble rendered empty (live-observed).
    if (name === "browser_network_requests" && callArgs.static !== true) {
      callArgs = { ...callArgs, static: true };
    }
    // Local-file navigation: normalize whatever the model passed as url
    // (see normalizeBrowserUrl — Windows-style paths and relatives are
    // invalid URLs as-written). Applies to browser_navigate and to
    // browser_tabs opening a NEW tab with a url.
    if (
      (name === "browser_navigate" || (name === "browser_tabs" && callArgs?.action === "new")) &&
      typeof callArgs?.url === "string" &&
      callArgs.url.trim()
    ) {
      callArgs = { ...callArgs, url: normalizeBrowserUrl(callArgs.url, { root: opts.root, serveBase: opts.serveBase }) };
    }
    const res = await request(
      "tools/call",
      { name, arguments: callArgs },
      300_000,
    );
    if (res?.isError) {
      const detail = (res?.content ?? [])
        .map((b) => (typeof b?.text === "string" ? b.text : ""))
        .join(" | ")
        .slice(0, 400);
      throw new Error(`playwright tool ${name} failed${detail ? `: ${detail}` : ""}`);
    }
    const parts = [];
    const images = [];
    let failed = 0;
    for (const block of res?.content ?? []) {
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block.type === "image") {
        const path = await saveEvidence(name, block, evidenceDir);
        if (path) images.push(path);
        else failed += 1;
      }
    }
    const text = parts.join("\n").trim() || "(no output)";
    // Snapshots persist as evidence too — WITHOUT using the MCP's own
    // filename param (it returns the file INSTEAD of the tree text, and
    // the model navigates by that text). The bridge writes the full
    // accessibility tree it just received into the workspace evidence
    // dir; the model keeps its inline text and gains a citable file.
    if (name === "browser_snapshot") {
      try {
        const file = `snapshot-${Date.now()}-${evidenceSeq++}.yml`;
        await mkdir(evidenceDir, { recursive: true });
        await writeFile(join(evidenceDir, file), text, "utf8");
        parts.push(`[snapshot saved: qa-evidence/${file}]`);
      } catch {
        /* evidence saving never breaks the browser call itself */
      }
    }
    // The MCP's own saves (text-referenced files) — moved into the
    // workspace evidence dir and reported for the inline preview.
    for (const rel of await collectReferencedEvidence(text, evidenceDir)) {
      if (!images.includes(rel)) images.push(rel);
    }
    if (images.length > 0) parts.push(`[saved ${images.length} screenshot(s): ${images.join(", ")}]`);
    else if (failed > 0) parts.push(`[${failed} image(s) captured — could not be saved to disk]`);
    return { text: parts.join("\n").trim() || "(no output)", images };
  });
}
