// Monaco host for the workbench: one editor instance that swaps
// per-path models (via `path`), tracks the app's manual/auto theme,
// and reports cursor position for the status bar. The instance also
// registers itself in editorActions so the tab strip's undo/redo
// buttons can drive it.
//
// When `diff` is set (a file opened from the Source Control changes
// list), it renders Monaco's DiffEditor instead -- the SCM baseline on
// the left, the live edits on the right, editable there exactly like
// VS Code's SCM diff. The "Open File" button leaves the diff back to
// the plain editor.

import { useEffect, useRef, useState } from "react";
import Editor, { DiffEditor, type OnMount } from "@monaco-editor/react";
import { X, ZoomIn, ZoomOut } from "lucide-react";
import { useT } from "../../../lib/testpilot/i18n";
import { isImagePath } from "../../../lib/workspace/importFiles";
import { languageOf } from "../model/treeModel";
import { setActiveEditor } from "../lib/editorActions";
import { attachPythonFile, pythonDidChange } from "../lib/lspClient";

/** Image viewer — an image file in the workspace renders as a picture,
 *  not as garbage text. Bytes come through the workspace transport seam
 *  (runner /raw or FSA getFile), whatever backend owns this folder.
 *
 *  VS Code-style zoom: the DEFAULT is fit — the whole picture shrinks
 *  into the pane, nothing ever crops. Zoom in / zoom out (buttons or
 *  Ctrl+scroll) scale in 25% steps; a zoomed image is given EXPLICIT
 *  pixel dimensions inside a pannable stage, so "bigger" can never cut
 *  it — you scroll to reach any corner. Fit returns everything to view. */
function ImagePreview({
  path,
  readImage,
}: {
  path: string;
  readImage: (path: string) => Promise<{ mime: string; content: string } | null>;
}) {
  const [state, setState] = useState<{ url?: string; failed?: boolean }>({});
  /** null = fit the pane; a number = scale ×(1 = 100%). */
  const [zoom, setZoom] = useState<number | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setState({});
    setZoom(null);
    setNatural(null);
    let cancelled = false;
    readImage(path)
      .then((raw) => {
        if (cancelled) return;
        if (!raw) setState({ failed: true });
        else setState({ url: `data:${raw.mime};base64,${raw.content}` });
      })
      .catch(() => {
        if (!cancelled) setState({ failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [path, readImage]);

  // Ctrl+scroll zoom — a native NON-passive listener (React's wheel
  // handler is passive and could not preventDefault the browser zoom).
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const onWheel = (event: WheelEvent): void => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      setZoom((current) => {
        const base = current ?? 1;
        return Math.min(5, Math.max(0.1, Number((base * (event.deltaY < 0 ? 1.25 : 0.8)).toFixed(2))));
      });
    };
    pane.addEventListener("wheel", onWheel, { passive: false });
    return () => pane.removeEventListener("wheel", onWheel);
  }, []);

  const step = (direction: 1 | -1): void => {
    setZoom((current) => {
      const base = current ?? 1;
      return Math.min(5, Math.max(0.1, Number((base * (direction > 0 ? 1.25 : 0.8)).toFixed(2))));
    });
  };

  const openFull = (): void => {
    if (!state.url) return;
    try {
      // data: URLs cannot be navigated to top-level — a blob copy can.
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
      <div className="wb-image-preview wb-image-preview-empty">
        Preview unavailable — the file may have been deleted or moved.
      </div>
    );
  }
  return (
    <div className="wb-image-preview" ref={paneRef}>
      <div className="wb-image-preview-toolbar">
        <button aria-label="Zoom out" disabled={!state.url} onClick={() => step(-1)} title="Zoom out (Ctrl+scroll)" type="button">
          <ZoomOut size={13} />
        </button>
        <span className="wb-image-preview-zoom">{zoom === null ? "Fit" : `${Math.round(zoom * 100)}%`}</span>
        <button aria-label="Zoom in" disabled={!state.url} onClick={() => step(1)} title="Zoom in (Ctrl+scroll)" type="button">
          <ZoomIn size={13} />
        </button>
        <button disabled={zoom === 1} onClick={() => setZoom(1)} title="Actual pixels (1:1)" type="button">
          100%
        </button>
        <button disabled={zoom === null} onClick={() => setZoom(null)} title="Fit the whole image" type="button">
          Fit
        </button>
        <span className="wb-image-preview-toolbar-sep" />
        <button disabled={!state.url} onClick={openFull} title="Open full size in a new tab" type="button">
          Open full size
        </button>
        <span className="wb-image-preview-name">{path}</span>
      </div>
      <div className="wb-image-preview-stage" ref={stageRef}>
        {state.url ? (
          <img
            alt={path}
            className={zoom === null ? "fit" : "scaled"}
            onDoubleClick={() => setZoom(null)}
            onLoad={(event) => {
              const w = event.currentTarget.naturalWidth;
              const h = event.currentTarget.naturalHeight;
              setNatural({ w, h });
              // Images that fit the pane at 100% render 1:1 by default —
              // pixel-perfect. The downscale-to-fit blur the full-size
              // tab never has only applies when the picture genuinely
              // cannot fit; then Fit shrinks it and the zoom controls
              // (100% / Ctrl+scroll) give the sharp view on demand.
              const stage = stageRef.current;
              if (stage && w <= stage.clientWidth - 32 && h <= stage.clientHeight - 32) setZoom(1);
            }}
            src={state.url}
            style={
              zoom !== null && natural
                ? { width: Math.round(natural.w * zoom), height: Math.round(natural.h * zoom) }
                : undefined
            }
            title="Double-click to fit · Ctrl+scroll to zoom"
          />
        ) : null}
      </div>
    </div>
  );
}

/** Track the app's manual/auto theme so the editor matches the shell. */
function useMonacoTheme(): "vs" | "vs-dark" {
  const read = (): "vs" | "vs-dark" => {
    const explicit = document.documentElement.getAttribute("data-theme");
    if (explicit) return explicit === "dark" ? "vs-dark" : "vs";
    // The shell's dark state also rides the Tailwind `dark` class (a
    // browser can hold the class without the attribute) — without this
    // check the editor painted white on a dark shell.
    if (document.documentElement.classList.contains("dark")) return "vs-dark";
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "vs-dark" : "vs";
  };
  const [theme, setTheme] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setTheme(read());
    media.addEventListener("change", onChange);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", onChange);
    };
  }, []);
  return theme;
}

const EDITOR_OPTIONS = {
  automaticLayout: true,
  fontSize: 13,
  fontFamily: "ui-monospace, 'Cascadia Code', Consolas, monospace",
  minimap: { enabled: true, maxColumn: 70, renderCharacters: false },
  padding: { top: 10, bottom: 10 },
  renderLineHighlight: "all" as const,
  scrollBeyondLastLine: false,
  tabSize: 2
};

export function EditorHost({ path, value, originalValue, diff, loading, onExitDiff, onChange, onCursor, root, readOnly, readImage }: {
  path: string;
  value: string;
  /** Baseline (loaded / pulled / pushed) content; the left side of the diff view. */
  originalValue?: string;
  /** Render as a diff editor (SCM click) instead of a plain editor. */
  diff?: boolean;
  /** Content still streaming from disk (lazy load) — editor is read-only. */
  loading?: boolean;
  /** Close the diff view: the tab stays open as a plain editor with the
   *  edits intact (the "seen the changes, back to the file" path). */
  onExitDiff?: () => void;
  /** Absolute workspace root — the Python LSP client scopes itself to it. */
  root: string | null;
  /** Read-only editor (AI proposal review). */
  readOnly?: boolean;
  /** Image byte fetcher (transport seam) — image paths render the
   *  picture viewer instead of Monaco. */
  readImage: (path: string) => Promise<{ mime: string; content: string } | null>;
  onChange: (content: string) => void;
  onCursor: (position: { line: number; col: number }) => void;
}) {
  const { t } = useT();
  const monacoTheme = useMonacoTheme();
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const monacoRef = useRef<Parameters<OnMount>[1] | null>(null);

  // Python LSP attach: when the on-screen model is a .py file, point the
  // shared client at it (didOpen + diagnostics markers + providers).
  // The model swap by `path` lands inside a commit — poll briefly until
  // the editor's model matches, then attach once per path.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco || !root || diff || loading) return;
    if (!path || languageOf(path) !== "python") return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      const model = editor.getModel();
      if (model && model.uri.toString().endsWith(path)) {
        window.clearInterval(timer);
        void attachPythonFile(
          monaco as never,
          model as never,
          root,
          path,
        );
      } else if (tries >= 10) {
        window.clearInterval(timer);
      }
    }, 100);
    return () => window.clearInterval(timer);
  }, [path, root, diff, loading, value]);

  // The tab strip's undo/redo buttons drive the registry's editor.
  // Clear it when the plain editor goes away (diff mode, no open tab)
  // so a stale instance never answers a click.
  useEffect(() => {
    if (diff) setActiveEditor(null);
    return () => setActiveEditor(null);
  }, [diff]);

  return (
    <div className="wb-editor">
      {path && isImagePath(path) ? (
        <ImagePreview path={path} readImage={readImage} />
      ) : diff ? (
        <>
          <div className="wb-diff-bar">
            <span className="wb-diff-label">
              <span className="wb-diff-side">Baseline</span>
              <span className="wb-diff-arrow">↔</span>
              <span className="wb-diff-side">Your edits</span>
            </span>
            <span className="wb-diff-actions">
              <button
                aria-label="Close diff"
                className="wb-diff-open"
                onClick={onExitDiff}
                title="Close diff — the file stays open with your edits"
                type="button"
              >
                <X size={13} />
                Close
              </button>
            </span>
          </div>
          <div className="wb-diff-host">
            <DiffEditor
              height="100%"
              language={path ? languageOf(path) : "javascript"}
              loading={<span className="muted">{t("common.loading")}</span>}
              options={{
                ...EDITOR_OPTIONS,
                originalEditable: false,
                renderOverviewRuler: false,
                readOnly
              }}
              original={originalValue ?? ""}
              theme={monacoTheme}
              modified={value}
              onMount={(diffEditor) => {
                // onMount hands us the IStandaloneDiffEditor; the panes the
                // user actually types in and reads the cursor from are its
                // *modified* editor. Content changes are wired by hand --
                // DiffEditor has no onChange prop.
                const modifiedPane = diffEditor.getModifiedEditor();
                modifiedPane.onDidChangeCursorPosition((event) => {
                  onCursor({ line: event.position.lineNumber, col: event.position.column });
                });
                modifiedPane.onDidChangeModelContent(() => onChange(modifiedPane.getValue()));
              }}
            />
          </div>
        </>
      ) : loading ? (
        // Monaco mounts only with REAL content. Mounting on the empty
        // "" placeholder makes the wrapper full-range-replace the model
        // once the lazy load lands — with an explicit undo stop on top,
        // so toolbar-Undo could wipe chunks of the file (seen live).
        // Waiting for the load gives the model its text at creation.
        <div className="wb-editor-placeholder" />
      ) : (
        <Editor
          defaultLanguage="javascript"
          height="100%"
          language={path ? languageOf(path) : "javascript"}
          loading={<span className="muted">{t("common.loading")}</span>}
          options={readOnly ? { readOnly: true } : undefined}
          onMount={(editor, monaco) => {
            setActiveEditor(editor);
            editorRef.current = editor;
            monacoRef.current = monaco;
            editor.onDidChangeCursorPosition((event) => {
              onCursor({ line: event.position.lineNumber, col: event.position.column });
            });
          }}
          path={path || "draft"}
          theme={monacoTheme}
          value={value}
          onChange={(next) => {
            onChange(next ?? "");
            // Python LSP full-text sync (debounced inside the manager).
            if (path && languageOf(path) === "python" && next !== undefined) {
              pythonDidChange(path, next);
            }
          }}
        />
      )}
      {/* Image paths never load text (ensureLoaded skips them), so this
          overlay would sit over the picture forever like a watermark —
          the image viewer is self-loading and never shows it. */}
      {loading && !(path && isImagePath(path)) ? (
        <div className="wb-editor-loading">
          <span className="muted">{t("common.loading")}</span>
        </div>
      ) : null}
    </div>
  );
}
