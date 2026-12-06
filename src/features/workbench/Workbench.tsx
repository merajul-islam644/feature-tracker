// The Tests-tab workbench -- a VS Code-style shell hosting the
// Playwright workspace: activity bar + sidebar (Explorer / Search /
// Source Control / Run), tabbed Monaco editor, bottom panel (Output /
// Test Results), status bar and a dual-mode command palette.
//
// Composition rules that keep this file thin:
//   • workspace data behaviour lives in useTestWorkspace,
//   • chrome/UI state lives in workbenchStore,
//   • pure helpers live in model/treeModel.
// This component only wires the three together plus keyboard shortcuts.

import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Bot, PanelLeft, X } from "lucide-react";
import { ActivityBar } from "./components/ActivityBar";
import { BranchBar } from "./components/BranchBar";
import { ExplorerView } from "./components/ExplorerView";
import { SearchView } from "./components/SearchView";
import { AiPanel } from "./components/AiPanel";
import { SourceControlView } from "./components/SourceControlView";
import { RunView } from "./components/RunView";
import { ProblemsView } from "./components/ProblemsView";
import { EditorTabs } from "./components/EditorTabs";
import { Breadcrumbs } from "./components/Breadcrumbs";
import { EditorHost } from "./components/EditorHost";
import { SidebarSash } from "./components/SidebarSash";
import { BottomPanel } from "./components/BottomPanel";
import { CommandPalette, type WorkbenchCommand } from "./components/CommandPalette";
import { StatusBar } from "./components/StatusBar";
import { useTestWorkspace } from "./data/useTestWorkspace";
import { useGitBranches } from "./data/useGitBranches";
import { workbenchStore, useWorkbench } from "./state/workbenchStore";
import type { AiProposal, SidebarView } from "./state/workbenchStore";
import { basenameOf, buildTree, languageOf } from "./model/treeModel";
import { isRunnableSpecPath } from "../../lib/workspace/importFiles";
import type { Project } from "../../lib/demo/data";
import { ConfirmDialog } from "../../shared/ui/ConfirmDialog";
import { setLspDefinitionJump } from "./lib/lspClient";
import { jumpActive } from "./lib/editorActions";
import { useT } from "../../lib/testpilot/i18n";
import "./workbench.css";

const WATERMARK_ROWS: [string, string][] = [
  ["Show All Commands", "Ctrl + Shift + P"],
  ["Go to File", "Ctrl + P"],
  ["Save File", "Ctrl + S"],
  ["Toggle Terminal", "Ctrl + `"],
  ["Toggle Sidebar", "Ctrl + B"],
  ["Toggle Panel", "Ctrl + J"]
];

/** Last path segment — the replace-guard dialog names folders by leaf. */
const leafOf = (value: string) => value.split(/[\\/]/).filter(Boolean).pop() ?? value;

export function Workbench({ project, variant = "tests" }: {
  project: Project;
  /** Sidebar-menu design: "tests" = the TestPilot chrome (default);
   *  "workspace" = the retired CodeMirror workspace's Lattice-styled
   *  sidebar (muted panels, inset pill activity buttons) — used by the
   *  /panel page so it keeps its old look on the shared engine. */
  variant?: "tests" | "workspace";
}) {
  const { t } = useT();
  const ws = useTestWorkspace(project);

  const sidebarView = useWorkbench((s) => s.sidebarView);
  const sidebarVisible = useWorkbench((s) => s.sidebarVisible);
  const sidebarWidth = useWorkbench((s) => s.sidebarWidth);
  const panelVisible = useWorkbench((s) => s.panelVisible);
  const panelTab = useWorkbench((s) => s.panelTab);
  const panelMaximized = useWorkbench((s) => s.panelMaximized);
  const panelHeight = useWorkbench((s) => s.panelHeight);
  const aiProposals = useWorkbench((s) => s.aiProposals);
  const aiPanelVisible = useWorkbench((s) => s.aiPanelVisible);
  const zenMode = useWorkbench((s) => s.zenMode);
  const aiRightWidth = useWorkbench((s) => s.aiRightWidth);
  /** The AI chat lives in the RIGHT zone and is GLOBAL: it stays mounted
   *  across every sidebar-view switch until the user closes it. */

  /** Zone sash (the editor ↔ AI boundary): pointer capture keeps moves
   *  flowing; dragging left GROWS the AI column. */
  function startAiZoneResize(event: ReactPointerEvent<HTMLDivElement>): void {
    event.preventDefault();
    const sash = event.currentTarget;
    const startX = event.clientX;
    const startWidth = aiRightWidth;
    const onMove = (move: PointerEvent): void => {
      workbenchStore.setAiRightWidth(startWidth + (startX - move.clientX));
    };
    const onUp = (): void => {
      sash.removeEventListener("pointermove", onMove);
      sash.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    // Capture keeps the drag alive outside the sash's bounds. When it
    // fails (no active pointer — synthetic events, edge cases), fall
    // back to window listeners so the drag still tracks to the end.
    try {
      sash.setPointerCapture(event.pointerId);
      sash.addEventListener("pointermove", onMove);
      sash.addEventListener("pointerup", onUp);
    } catch {
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    }
  }

  /** Panel sash (the editor ↔ bottom-panel boundary): dragging UP GROWS
   *  the panel — the vertical twin of the AI column's sash. */
  function startPanelResize(event: ReactPointerEvent<HTMLDivElement>): void {
    event.preventDefault();
    const sash = event.currentTarget;
    const startY = event.clientY;
    const startHeight = panelHeight;
    const onMove = (move: PointerEvent): void => {
      workbenchStore.setPanelHeight(startHeight + (startY - move.clientY));
    };
    const onUp = (): void => {
      sash.removeEventListener("pointermove", onMove);
      sash.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    // Same capture-with-fallback contract as startAiZoneResize.
    try {
      sash.setPointerCapture(event.pointerId);
      sash.addEventListener("pointermove", onMove);
      sash.addEventListener("pointerup", onUp);
    } catch {
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    }
  }
  const aiProposal = aiProposals[0];
  /** Diff-review surface (opened from the AI panel's "Review diffs"). */
  const [aiReviewOpen, setAiReviewOpen] = useState(false);
  const [aiReviewIndex, setAiReviewIndex] = useState(0);
  const openTabs = useWorkbench((s) => s.openTabs);
  const activePath = useWorkbench((s) => s.activePath);
  const diffTabs = useWorkbench((s) => s.diffTabs);
  const expandedPaths = useWorkbench((s) => s.expanded);
  const paletteMode = useWorkbench((s) => s.palette);

  const [cursor, setCursor] = useState<{ line: number; col: number } | null>(null);
  /** Bumped to pop the explorer's inline new-file input from the palette. */
  const [newFileSignal, setNewFileSignal] = useState(0);

  // One branch-list fetch shared by the SCM section and the sidebar's
  // pinned bottom branch bar (re-reads on switches and git mutations).
  const gitBranches = useGitBranches(ws.root, ws.gitBranch, ws.gitTick);

  const paths = ws.paths;
  const tree = useMemo(() => buildTree(paths), [paths]);
  const expanded = useMemo(() => new Set(expandedPaths), [expandedPaths]);
  const runnablePaths = useMemo(() => new Set(paths.filter((path) => isRunnableSpecPath(path))), [paths]);
  const language = activePath ? languageOf(activePath) : "plaintext";

  // ── Live Explorer while the AI works ─────────────────────────────
  // A mutating AI tool (exec: clone/bootstrap/scaffold, delete, rename,
  // an auto-accepted write) schedules ONE debounced tree re-list, so a
  // freshly cloned repo shows in the sidebar the moment the tool
  // finishes — no more folder reopen to see what landed. The window-
  // focus refresh covers the OTHER behind-the-app writers the tool
  // hook cannot see: the terminal tab (a PTY has no completion hook)
  // and external editors.
  const treeRefreshTimer = useRef<number | null>(null);
  const lastTreeRefreshAt = useRef(0);
  const scheduleTreeRefresh = () => {
    if (treeRefreshTimer.current !== null) window.clearTimeout(treeRefreshTimer.current);
    treeRefreshTimer.current = window.setTimeout(() => {
      treeRefreshTimer.current = null;
      lastTreeRefreshAt.current = Date.now();
      void ws.refreshTree();
    }, 400);
  };
  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - lastTreeRefreshAt.current < 2_000) return;
      lastTreeRefreshAt.current = Date.now();
      void ws.refreshTree();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (treeRefreshTimer.current !== null) window.clearTimeout(treeRefreshTimer.current);
    };
    // ws.root in deps: a root change re-registers with fresh closures;
    // refreshTree itself no-ops on a closed folder, so a stale call
    // after close is harmless by construction.
  }, [ws.root]);

  // Bind the store to this project first: it preloads the saved editor  // session (open tabs / active file / expanded folders) from
  // localStorage so a refresh reopens exactly what was open.
  useEffect(() => {
    workbenchStore.bindProject(project.id);
  }, [project.id]);

  // Cross-file Python definition jumps: open the target as a tab, load
  // its content, then reveal the line (the poll survives the async
  // model swap, same pattern as the Problems view).
  useEffect(() => {
    setLspDefinitionJump((path, line, column) => {
      workbenchStore.openTab(path);
      void ws.ensureLoaded([path]).then(() => {
        const attempt = (tryCount: number) => {
          jumpActive(line, column);
          if (tryCount < 8) setTimeout(() => attempt(tryCount + 1), 150);
        };
        attempt(0);
      });
    });
  });

  /** Accept ALL AI proposals: write each proposed file straight to disk
   *  (the proposals carry their own full content) and mirror them into
   *  the editor state. */
  async function acceptAllAiProposals(): Promise<void> {
    for (const proposal of aiProposals) {
      await ws.saveFileContent(proposal.path, proposal.content);
    }
    // Reveal the freshly written files instantly: expand every parent
    // folder of the accepted paths — the files DID land on disk but
    // stayed invisible inside collapsed parents (live-observed on a
    // full app build: the sidebar kept showing an empty folder).
    const parents = new Set<string>();
    for (const proposal of aiProposals) {
      const segments = proposal.path.split("/");
      for (let i = 1; i < segments.length; i++) parents.add(segments.slice(0, i).join("/"));
    }
    if (parents.size > 0) {
      workbenchStore.setExpanded([...workbenchStore.getState().expanded, ...parents]);
    }
    workbenchStore.clearAiProposals();
    setAiReviewOpen(false);
    setAiReviewIndex(0);
  }

  function rejectAllAiProposals(): void {
    workbenchStore.clearAiProposals();
    setAiReviewOpen(false);
    setAiReviewIndex(0);
  }

  // A new workspace SESSION (initial load or import): restore the saved
  // session when it matches this file set, else start fresh with every
  // folder collapsed (VS Code opens a folder with the tree closed; the
  // user expands what they want, and that choice persists per project).
  useEffect(() => {
    if (!ws.loaded) return;
    if (workbenchStore.consumeFreshSession() || !workbenchStore.restorePersistedSession(paths)) {
      // A file just picked via "Open File from disk" outranks the
      // default first runnable spec — its reveal below opens that file.
      const reveal = ws.createdPath && paths.includes(ws.createdPath) ? ws.createdPath : undefined;
      const first = reveal ?? paths.find((path) => isRunnableSpecPath(path)) ?? paths[0];
      workbenchStore.resetSession(first ?? "", []);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- paths is read fresh at revision bumps
  }, [ws.loaded, ws.revision]);

  // Lazy content loading: every open tab fetches its text from disk the
  // moment it appears (Lattice's restored-tab pre-fetch). ensureLoaded
  // is a no-op for already-loaded paths, so re-runs as the user types
  // cost nothing. Its identity tracks `contents`, keeping the check
  // honest about what is actually loaded.
  useEffect(() => {
    if (!ws.loaded) return;
    void ws.ensureLoaded(openTabs);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ensureLoaded's identity covers contents; ws itself changes every render
  }, [ws.loaded, openTabs, ws.ensureLoaded]);

  // A freshly created file should be visible immediately: expand its
  // parent folders, then open it.
  useEffect(() => {
    if (!ws.createdPath) return;
    const segments = ws.createdPath.split("/");
    const parents: string[] = [];
    for (let i = 1; i < segments.length; i++) parents.push(segments.slice(0, i).join("/"));
    if (parents.length > 0) workbenchStore.setExpanded([...workbenchStore.getState().expanded, ...parents]);
    workbenchStore.openTab(ws.createdPath);
  }, [ws.createdPath]);

  // A rename moves tabs, the active editor and folder expansion with it.
  useEffect(() => {
    if (ws.renameTick > 0) workbenchStore.renamePaths(ws.renameMap);
  }, [ws.renameTick, ws.renameMap]);

  // After a run, surface the results; on a runner failure, the output.
  useEffect(() => {
    if (ws.outcome) workbenchStore.showPanel("results");
  }, [ws.outcome]);
  useEffect(() => {
    if (ws.errorText) workbenchStore.showPanel("output");
  }, [ws.errorText]);
  // A suite reattached after navigation: surface the Output so the live
  // milestones are visible the moment the user is back in the editor —
  // otherwise the run burns invisibly and the panel still says "Run tests".
  useEffect(() => {
    if (ws.reattached) workbenchStore.showPanel("output");
  }, [ws.reattached]);

  // Files that vanished (deleted / replaced) must not leave ghost tabs.
  useEffect(() => {
    if (!ws.loaded) return;
    workbenchStore.prune(paths);
  }, [ws.loaded, paths]);

  // VS Code behaviour: once a diffed file's edits are saved (or reverted),
  // there is nothing left to compare -- collapse the diff back to the
  // plain editor instead of showing two identical panes.
  const activeIsDiff = activePath !== "" && diffTabs.includes(activePath);
  useEffect(() => {
    if (activeIsDiff && activePath && !ws.gitDirtyPaths.has(activePath)) workbenchStore.exitDiff(activePath);
  }, [activeIsDiff, activePath, ws.gitDirtyPaths]);

  // Keyboard layer: VS Code's core chords. Capture phase so they beat
  // the browser (Ctrl+S) and Monaco's own keymap.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const ctrl = event.ctrlKey || event.metaKey;
      if (!ctrl) {
        if (event.key === "Escape") workbenchStore.closePalette();
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "s") {
        event.preventDefault();
        if (activePath && ws.dirtyPaths.has(activePath)) void ws.saveFile(activePath);
      } else if (key === "p" && event.shiftKey) {
        event.preventDefault();
        workbenchStore.openPalette("commands");
      } else if (key === "p") {
        event.preventDefault();
        workbenchStore.openPalette("files");
      } else if (key === "b") {
        event.preventDefault();
        workbenchStore.toggleSidebar();
      } else if (key === "j") {
        event.preventDefault();
        workbenchStore.togglePanel();
      } else if (key === "`") {
        // VS Code's Ctrl+`: focus/toggle the terminal panel tab.
        event.preventDefault();
        const current = workbenchStore.getState();
        if (current.panelVisible && current.panelTab === "terminal") workbenchStore.togglePanel();
        else workbenchStore.showPanel("terminal");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [activePath, ws]);

  const commands: WorkbenchCommand[] = useMemo(() => [
    { id: "wb.run", label: `Tests: ${t("tests.run")} All Specs`, run: () => { workbenchStore.setSidebarView("run"); void ws.run(); } },
    { id: "wb.save", label: `File: ${t("tests.save")}`, run: () => { if (activePath) void ws.saveFile(activePath); } },
    { id: "wb.saveAll", label: "File: Save All", run: () => void ws.saveAll() },
    { id: "wb.newFile", label: "File: New File", run: () => { workbenchStore.setSidebarView("explorer"); setNewFileSignal((v) => v + 1); } },
    { id: "wb.import", label: "Workspace: Open Folder (disk)", run: () => { workbenchStore.setSidebarView("explorer"); void ws.openFolder(); } },
    { id: "wb.openFile", label: "File: Open File from Disk", run: () => { workbenchStore.setSidebarView("explorer"); void ws.openFileFromDisk(); } },
    {id: "wb.gitPull", label: "Git: Pull", run: () => workbenchStore.setSidebarView("scm") },
    { id: "wb.gitPush", label: "Git: Commit & Push", run: () => workbenchStore.setSidebarView("scm") },
    { id: "wb.explorer", label: "View: Explorer", run: () => workbenchStore.setSidebarView("explorer") },
    { id: "wb.search", label: "View: Search", run: () => workbenchStore.setSidebarView("search") },
    { id: "wb.scm", label: "View: Source Control", run: () => workbenchStore.setSidebarView("scm") },
    { id: "wb.runView", label: "View: Run", run: () => workbenchStore.setSidebarView("run") },
    { id: "wb.sidebar", label: "View: Toggle Sidebar", run: () => workbenchStore.toggleSidebar() },
    { id: "wb.zen", label: zenMode ? "View: Exit Zen (Full Screen)" : "View: Zen (Full Screen)", run: () => workbenchStore.toggleZen() },
    { id: "wb.panel", label: "View: Toggle Panel", run: () => workbenchStore.togglePanel() },
    { id: "wb.output", label: "Panel: Show Output", run: () => workbenchStore.showPanel("output") },
    { id: "wb.results", label: "Panel: Show Test Results", run: () => workbenchStore.showPanel("results") },
    { id: "wb.terminal", label: "Panel: Show Terminal", run: () => workbenchStore.showPanel("terminal") }
  ], [t, ws, activePath]);

  // ZEN exits on Escape — the app chrome is hidden behind the overlay,
  // so a keyboard path back is essential.
  useEffect(() => {
    if (!zenMode) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") workbenchStore.setZenMode(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zenMode]);

  return (
    <div className={`wb-root${variant === "workspace" ? " wb-variant-workspace" : ""}${zenMode ? " wb-zen" : ""}`}>
      {/* The sidebar is hidden (Ctrl+B / hide button): keep a visible way back. */}
      {!sidebarVisible ? (
        <button aria-label="Show sidebar" className="wb-sidebar-restore" onClick={() => workbenchStore.toggleSidebar()} title="Show sidebar (Ctrl+B)" type="button">
          <PanelLeft size={15} />
        </button>
      ) : null}
      {/* Maximized panel = VS Code behaviour: the editor row collapses
          entirely and the panel takes the whole frame. The class (not a
          panel style alone) is what lets the GRID re-split the rows —
          on short windows a fixed 62vh panel used to squeeze the editor
          below its chrome height, clipping the tab strip mid-glyph and
          painting its slivers over the panel head. */}
      <div className={`wb-frame${panelMaximized ? " panel-max" : ""}`}>
        <ActivityBar
          active={sidebarView}
          aiPanelVisible={aiPanelVisible}
          changesCount={ws.gitDirtyPaths.size}
          onSelect={(view: SidebarView) => workbenchStore.setSidebarView(view)}
          problemsCount={ws.problems.filter((problem) => problem.severity === "error").length}
          visible={sidebarVisible}
        />

        {sidebarVisible ? (
          <aside className="wb-sidebar" style={{ width: sidebarWidth }}>
            {sidebarView === "explorer" ? (
              <ExplorerView
                activePath={activePath}
                dirtyPaths={ws.gitDirtyPaths}
                expanded={expanded}
                fsaReconnect={ws.fsaReconnect}
                newFileSignal={newFileSignal}
                onImport={() => void ws.openFolder()}
                onOpenFileFromDisk={() => void ws.openFileFromDisk()}
                onReconnectFsa={() => void ws.reconnectFsaWorkspace()}
                onNewFile={async (path) => {
                  const created = await ws.createFile(path);
                  return created;
                }}
                onNewFolder={(path) => ws.createFolder(path)}
                onOpenFile={(path) => workbenchStore.openTab(path)}
                onRename={(from, to) => ws.renamePath(from, to)}
                onRequestDelete={ws.requestDelete}
                onToggleDir={(path) => workbenchStore.toggleDir(path)}
                onToggleSidebar={() => workbenchStore.toggleSidebar()}
                opening={ws.opening}
                root={ws.root}
                runnablePaths={runnablePaths}
                tree={tree}
              />
            ) : null}
            {sidebarView === "search" ? (
              <SearchView
                onOpenFile={(path) => workbenchStore.openTab(path)}
                onSearch={(query) => ws.searchWorkspace(query)}
                root={ws.root}
              />
            ) : null}
            {sidebarView === "scm" ? (
              <SourceControlView
                busy={ws.saving || ws.opening || ws.gitBusy}
                dirtyPaths={ws.gitDirtyPaths}
                gitBranch={ws.gitBranch}
                gitTick={ws.gitTick}
                onReloadBranches={gitBranches.reload}
                root={ws.root}
                onCommit={(paths, message) => ws.commitWorkspace(paths, message)}
                onOpenDiff={(path) => workbenchStore.openDiff(path)}
                onPull={() => ws.pullWorkspace()}
                onPush={() => ws.pushWorkspace()}
                onRevert={ws.revertFile}
                onSaveAll={() => void ws.saveAll()}
                onToggleSidebar={() => workbenchStore.toggleSidebar()}
              />
            ) : null}
            {sidebarView === "run" ? (
              <RunView
                baseURL={ws.baseURL}
                errorText={ws.errorText}
                filesCount={ws.paths.length}
                onBaseURLChange={ws.setBaseURL}
                onCancel={() => ws.cancelRun()}
                onRun={() => void ws.run()}
                onRunCommand={(command) => ws.runCustomCommand(command)}
                onRunScript={(name, command) => ws.runScript(name, command)}
                outcome={ws.outcome}
                runnableCount={ws.runnableCount}
                runnerOnline={ws.runnerOnline}
                runnerUrl={ws.runnerUrl}
                running={ws.running}
                scripts={ws.scripts}
                scriptsRunning={ws.scriptsRunning}
              />
            ) : null}
            {sidebarView === "problems" ? (
              <ProblemsView
                onCheck={() => void ws.runProblems()}
                onOpenProblem={(problem) => void ws.openProblem(problem)}
                problems={ws.problems}
                problemsChecked={ws.problemsChecked}
                problemsNote={ws.problemsNote}
                problemsRunning={ws.problemsRunning}
              />
            ) : null}
            {/* The AI chat lives in the RIGHT zone now (see .wb-right-zone
                below) — the left sidebar keeps file/search/scm/run views. */}
            {/* First open of the Problems view checks immediately — the
                empty state asking the user to find a button was a dead
                end. The hook's `problemsChecked` flag makes this exactly
                once per opened folder. */}
            <ProblemsAutoCheck
              open={sidebarView === "problems"}
              checked={ws.problemsChecked}
              running={ws.problemsRunning}
              onCheck={() => void ws.runProblems()}
            />
            {/* The branch section lives HERE — pinned to the sidebar's foot
                (switcher + new-branch + reload), so it stays visible and
                usable from every view (explorer, search, SCM, run), VS Code
                status-bar style. Source Control carries no branch section
                anymore. ALWAYS rendered with the sidebar (user request):
                when the open folder is not a git clone (or none is open)
                it shows a muted placeholder instead of the picker. */}
            {/* The branch section stays visible in EVERY view — the AI chat
                moved to the right zone, so nothing needs to hide it now. */}
            <div className="wb-sidebar-branch">
              <BranchBar
                branches={gitBranches.branches}
                branchesNote={gitBranches.note}
                busy={ws.saving || ws.opening || ws.gitBusy}
                onCheckout={(name) => ws.checkoutBranch(name)}
                onCreateBranch={(name) => ws.createBranch(name)}
                onReload={gitBranches.reload}
                placeholder={
                  ws.root
                    ? ws.isFsa
                      ? "Git needs the local runner here"
                      : "Not a git repository"
                    : "No folder open"
                }
                value={ws.gitBranch ?? ""}
              />
            </div>
            <SidebarSash />
          </aside>
        ) : null}

        <main className="wb-main">
          {openTabs.length > 0 ? (
            <EditorTabs
              activePath={activePath}
              dirtyPaths={ws.dirtyPaths}
              onClose={(path) => workbenchStore.closeTab(path)}
              onSelect={(path) => workbenchStore.setActivePath(path)}
              paths={openTabs}
              saveState={activePath ? ws.saveStates[activePath] : undefined}
              saving={ws.saving}
            />
          ) : null}
          {activePath ? <Breadcrumbs path={activePath} /> : null}
          {aiReviewOpen && aiProposals.length > 0 ? (
            <>
              <div className="wb-ai-proposal-bar">
                <span className="wb-ai-proposal-label">
                  <Bot size={13} aria-hidden="true" />
                  Reviewing {aiReviewIndex + 1}/{aiProposals.length}: <b>{aiProposals[aiReviewIndex]?.path}</b>
                </span>
                <span className="wb-ai-proposal-nav">
                  <button className="wb-icon-btn" disabled={aiReviewIndex === 0} onClick={() => setAiReviewIndex((i) => Math.max(0, i - 1))} title="Previous file" type="button">‹</button>
                  <span className="wb-ai-review-count">{aiReviewIndex + 1}/{aiProposals.length}</span>
                  <button className="wb-icon-btn" disabled={aiReviewIndex >= aiProposals.length - 1} onClick={() => setAiReviewIndex((i) => Math.min(aiProposals.length - 1, i + 1))} title="Next file" type="button">›</button>
                  <button className="wb-icon-btn" onClick={() => setAiReviewOpen(false)} title="Close review" type="button"><X size={13} /></button>
                </span>
              </div>
              <EditorHost
                diff
                loading={false}
                onChange={() => {
                  /* proposal review is read-only */
                }}
                onCursor={setCursor}
                path={aiProposals[aiReviewIndex]?.path ?? ""}
                readImage={ws.readImage}
                readOnly
                root={ws.root}
                value={aiProposals[aiReviewIndex]?.content ?? ""}
              />
            </>
          ) : (
            <>
              {aiProposal ? (
                <div className="wb-ai-proposal-bar">
                  <span className="wb-ai-proposal-label">
                    <Bot size={13} aria-hidden="true" />
                    {aiProposals.length} AI proposal{aiProposals.length === 1 ? "" : "s"} pending
                  </span>
                  <span className="wb-ai-proposal-actions">
                    <button className="wb-banner-btn" onClick={() => setAiReviewOpen(true)} title="Open the diff review in the editor" type="button">
                      Review diffs
                    </button>
                    <button className="wb-banner-btn wb-banner-accept" onClick={() => void acceptAllAiProposals()} title="Write every proposed file to disk" type="button">
                      ✓ Accept all
                    </button>
                  </span>
                </div>
              ) : null}
              {activePath ? (
                <EditorHost
                  diff={activeIsDiff}
                  loading={activePath ? !ws.isLoaded(activePath) : false}
                  originalValue={ws.gitContentOf(activePath)}
                  onExitDiff={() => workbenchStore.exitDiff(activePath)}
                  onChange={(content) => ws.setContent(activePath, content)}
                  onCursor={setCursor}
                  path={activePath}
                  readImage={ws.readImage}
                  root={ws.root}
                  value={ws.contentOf(activePath)}
                />
              ) : (
                <div className="wb-watermark">
                  <p className="wb-watermark-title">{basenameOf(project.name)} — Workspace</p>
                  <div className="wb-watermark-rows">
                    {WATERMARK_ROWS.map(([label, keys]) => (
                      <div className="wb-watermark-row" key={label}>
                        <span>{label}</span>
                        <span className="wb-watermark-keys">{keys}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </main>

        {aiPanelVisible ? (
          <aside className="wb-right-zone" style={{ width: aiRightWidth }}>
            {/* Zone sash — the editor ↔ AI boundary. */}
            <div
              aria-label="Resize AI panel"
              className="wb-right-sash"
              onPointerDown={startAiZoneResize}
              title="Drag to resize"
            />
            <AiPanel
              projectId={project.id}
              activePath={activePath}
              cursorLine={cursor?.line ?? 0}
              onClose={() => workbenchStore.setAiPanelVisible(false)}
              onExec={(command) => ws.aiExec(command)}
              onOpenFile={async (path) => {
                workbenchStore.openTab(path);
                await ws.ensureLoaded([path]);
              }}
              onProposeEdit={(path, content, summary) =>
                workbenchStore.pushAiProposal({ path, content, summary })
              }
              onApplyEdit={(path, content) => void ws.saveFileContent(path, content)}
              onEvidenceSaved={() => void ws.refreshTree()}
              onWorkspaceMutated={scheduleTreeRefresh}
              proposals={aiProposals}
              onAcceptAll={() => void acceptAllAiProposals()}
              onRejectAll={rejectAllAiProposals}
              onReview={() => { setAiReviewOpen(true); setAiReviewIndex(0); }}
              reviewing={aiReviewOpen}
              readCurrent={async (path) => {
                // ensureLoaded RETURNS the content it fetched — use it
                // FIRST (stale-closure guard; see git history).
                const fetched = await ws.ensureLoaded([path]);
                if (path in fetched) return fetched[path];
                return ws.contentOf(path);
              }}
              root={ws.root}
            />
          </aside>
        ) : null}

        {panelVisible ? (
          <BottomPanel
            height={panelHeight}
            maximized={panelMaximized}
            onClearOutput={ws.clearOutput}
            onClose={() => workbenchStore.togglePanel()}
            onOpenFolder={() => void ws.openFolder()}
            onResizeStart={startPanelResize}
            onTabChange={(tab) => workbenchStore.setPanelTab(tab)}
            onToggleMaximize={() => workbenchStore.togglePanelMaximize()}
            opening={ws.opening}
            outcome={ws.outcome}
            outputLines={ws.outputLines}
            projectId={project.id}
            root={ws.root}
            runnerOnline={ws.runnerOnline}
            runnerUrl={ws.runnerUrl}
            tab={panelTab}
          />
        ) : null}
      </div>

      <StatusBar
        baseURL={ws.baseURL}
        cursor={activePath ? cursor : null}
        filesCount={ws.paths.length}
        gitBranch={ws.gitBranch}
        language={language}
        onOpenScm={() => workbenchStore.setSidebarView("scm")}
        onToggleZen={() => workbenchStore.toggleZen()}
        root={ws.root}
        runnableCount={ws.runnableCount}
        runnerOnline={ws.runnerOnline}
        runnerUrl={ws.runnerUrl}
        scmChanges={ws.gitDirtyPaths.size}
        zenMode={zenMode}
      />

      {paletteMode ? (
        <CommandPalette
          commands={commands}
          mode={paletteMode}
          onClose={() => workbenchStore.closePalette()}
          onOpenFile={(path) => workbenchStore.openTab(path)}
          paths={paths}
        />
      ) : null}

      {ws.pendingDelete ? (
        <ConfirmDialog
          confirmLabel="Delete"
          message={
            ws.pendingDelete.isFolder
              ? `This deletes the folder and its ${ws.pendingDelete.count} file${ws.pendingDelete.count === 1 ? "" : "s"} from disk — unsaved edits are lost too.`
              : "This deletes the file from disk — unsaved edits are lost too."
          }
          onCancel={() => ws.dismissDelete()}
          onConfirm={() => void ws.confirmDelete()}
          title={`Delete ${ws.pendingDelete.path}?`}
        />
      ) : null}

      {ws.pendingOpen ? (
        <ConfirmDialog
          confirmLabel="Replace folder"
          message={`“${leafOf(ws.pendingOpen.current)}” is this project's open workspace. Opening “${leafOf(
            ws.pendingOpen.mode === "runner" ? ws.pendingOpen.path : ws.pendingOpen.dir.name
          )}” replaces it — the project's specs, suites and future runs will read the new folder. Past runs keep their results.`}
          onCancel={() => ws.dismissOpen()}
          onConfirm={() => void ws.confirmOpen()}
          title="Replace the open folder?"
        />
      ) : null}
    </div>
  );
}

/** First open of the Problems view fires a check automatically (once
 *  per opened folder — `checked` flips true when any check completes).
 *  Renders nothing; pure trigger logic. */
function ProblemsAutoCheck({ open, checked, running, onCheck }: {
  open: boolean;
  checked: boolean;
  running: boolean;
  onCheck: () => void;
}) {
  useEffect(() => {
    if (open && !checked && !running) onCheck();
  }, [open, checked, running, onCheck]);
  return null;
}
