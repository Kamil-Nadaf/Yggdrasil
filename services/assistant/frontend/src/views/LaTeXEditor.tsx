import { LatexStatusBar } from "../components/LatexStatusBar";
import { useCallback, useEffect, useRef, useState } from "react";
import { EditorView, basicSetup } from "codemirror";
import { keymap, placeholder as cmPlaceholder } from "@codemirror/view";
import { EditorState, Prec, Transaction } from "@codemirror/state";
import { StreamLanguage, HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { undo, redo, historyKeymap } from "@codemirror/commands";
import {
  Group as PanelGroup,
  Panel,
  Separator as PanelResizeHandle,
} from "react-resizable-panels";
import { api, type LatexFile, type LatexDiagnostic } from "../api/client";
import LatexSidePanel, { type SideTab } from "../components/LatexSidePanel";
import { latexDiagnosticsExt, setLineMarks, flashSource } from "../lib/latexDiagnosticsExt";
import { latexMathHover } from "../lib/latexMathHoverExt";
import "pdfjs-dist/web/pdf_viewer.css";
import { LATEX_TEMPLATES, type LatexTemplate } from "../lib/latexTemplates";
import {
  LatexMenuBar,
  LatexShareModal,
  LatexPromptModal,
  pressKeepFocus,
  type LatexViewMode,
} from "../components/LatexMenuBar";
import { WorkspaceLayout } from "../components/WorkspaceLayout";
import { WorkspaceSidebar } from "../components/WorkspaceSidebar";
import { PreviewToolbar, useFullscreenPane, useZoom } from "../components/WorkspacePreviewPane";
import IconFigure from "../components/IconFigure";
import LatexAssetViewer from "../components/LatexAssetViewer";
import LatexFigurePicker from "../components/LatexFigurePicker";
import CitePicker, { type CiteCommand } from "./books/CitePicker";
import NotesImportPicker from "./books/NotesImportPicker";
import CanvasView from "./CanvasView";
import "./canvas/canvas.css";
import { apiErrorMessage } from "../lib/apiError";
import { downloadBlobUrl, downloadBase64 } from "../lib/download";
import { imageExt, imageFileName, imageFilesFrom } from "../lib/pastedImages";

const LATEX_LANG = StreamLanguage.define(stex);

/** Where in `text` does the phrase the user selected in the PDF sit? Tries long phrases first (TeX markup between
 * words is tolerated), then shorter ones. Returns offsets into `text`, or null. */
function findPhrase(text: string, needle: string): { from: number; to: number; words: number } | null {
  const words = needle.replace(/[“”"]/g, "").split(/\s+/).filter((w) => w.length > 0);
  const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // between words TeX may put a space, "~", a closing brace or a command: "the \\emph{lazy} dog"
  const sep = "\\}*[\\s~]+(?:\\\\[a-zA-Z]+\\s*)?\\{?";
  for (let k = Math.min(words.length, 6); k >= 2; k--) {
    for (let start = 0; start + k <= Math.min(words.length, k + 3); start++) {
      const m = new RegExp(words.slice(start, start + k).map(esc).join(sep), "i").exec(text);
      if (m) return { from: m.index, to: m.index + m[0].length, words: k };
    }
  }
  const longest = [...words].sort((x, y) => y.length - x.length)[0];
  if (longest && longest.length >= 5) {
    const m = new RegExp(esc(longest), "i").exec(text);
    if (m) return { from: m.index, to: m.index + m[0].length, words: 1 };
  }
  return null;
}

const DEFAULT_TEMPLATE = LATEX_TEMPLATES[0];
const LATEX_TEMPLATE_SETTINGS_KEY = "yggdrasil:latex-template-settings";

type CustomLatexTemplate = LatexTemplate & { custom: true };

function loadTemplateSettings(): { hidden: string[]; custom: CustomLatexTemplate[]; defaultId?: string } {
  try {
    const raw = localStorage.getItem(LATEX_TEMPLATE_SETTINGS_KEY);
    if (!raw) return { hidden: [], custom: [] };
    const parsed = JSON.parse(raw) as { hidden?: unknown; custom?: unknown; defaultId?: unknown };
    return {
      hidden: Array.isArray(parsed.hidden) ? parsed.hidden.filter((id): id is string => typeof id === "string") : [],
      custom: Array.isArray(parsed.custom) ? parsed.custom.filter((item): item is CustomLatexTemplate => (
        Boolean(item) && typeof item === "object" && typeof (item as CustomLatexTemplate).id === "string" &&
        typeof (item as CustomLatexTemplate).label === "string" && typeof (item as CustomLatexTemplate).source === "string"
      )) : [],
      defaultId: typeof parsed.defaultId === "string" ? parsed.defaultId : undefined,
    };
  } catch {
    return { hidden: [], custom: [] };
  }
}

const NEW_FILE_SOURCE = `\\documentclass[11pt]{article}
\\usepackage[utf8]{inputenc}
\\begin{document}

\\end{document}
`;

/** Pick a project's entry file: main.tex (shallowest) → <folder>.tex → common names → first .tex. */
function findMainTex(folder: string, list: { name: string }[]): string | null {
  const prefix = folder + "/";
  const inside = list.map((f) => f.name).filter((n) => n.startsWith(prefix) && n.toLowerCase().endsWith(".tex"));
  if (!inside.length) return null;
  const depth = (n: string) => n.split("/").length;
  const base = (n: string) => (n.split("/").pop() || "").toLowerCase();
  const folderBase = (folder.split("/").pop() || "").toLowerCase();
  const prefer = ["main.tex", `${folderBase}.tex`, "paper.tex", "manuscript.tex", "ms.tex", "article.tex", "index.tex", "thesis.tex"];
  for (const want of prefer) {
    const hits = inside.filter((n) => base(n) === want).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
    if (hits.length) return hits[0];
  }
  return [...inside].sort((a, b) => depth(a) - depth(b) || a.localeCompare(b))[0];
}

function todayFilename() {
  return `draft-${new Date().toISOString().slice(0, 10)}`;
}

function renameDestination(src: string, typed: string, kind: "file" | "folder" | "asset") {
  const name = typed.trim().replace(/^\/+|\/+$/g, "");
  if (!name) return "";
  const parent = src.includes("/") ? src.slice(0, src.lastIndexOf("/")) : "";
  const leaf = name.includes("/") ? name : parent ? `${parent}/${name}` : name;
  if (kind === "file") {
    return leaf.toLowerCase().endsWith(".tex") ? leaf : `${leaf}.tex`;
  }
  if (kind === "asset") {
    const ext = src.match(/\.[^.]+$/)?.[0] || "";
    if (ext && !leaf.toLowerCase().endsWith(ext.toLowerCase())) return `${leaf}${ext}`;
  }
  return leaf;
}

const editorTheme = EditorView.theme(
  {
    "&": { height: "100%", fontSize: "13px", backgroundColor: "var(--bg)", color: "var(--text)" },
    ".cm-content": { fontFamily: "var(--font-mono)", caretColor: "var(--page-accent)" },
    ".cm-gutters": { backgroundColor: "var(--surface)", color: "var(--muted)", border: "none" },
    ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--page-accent) 10%, transparent)" },
    ".cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--page-accent) 12%, transparent)" },
    "&.cm-focused": { outline: "none" },
    ".cm-selectionBackground, ::selection": { backgroundColor: "color-mix(in srgb, var(--page-accent) 28%, transparent) !important" },
    ".cm-scroller": { overflow: "auto" },
  },
  { dark: true }
);

// Theme-aware syntax colors — CodeMirror's default highlight style uses a
// fixed palette (a saturated blue for strings/brackets) that's hard to read
// against this app's darker themes. Drive it off the same CSS variables the
// rest of the UI uses so it adapts to whichever theme is active.
const latexHighlightStyle = HighlightStyle.define([
  { tag: t.comment, color: "var(--latex-comment)", fontStyle: "italic" },
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword], color: "var(--latex-keyword)", fontWeight: "600" },
  { tag: [t.string, t.special(t.string)], color: "var(--latex-string)" },
  { tag: [t.bracket, t.squareBracket, t.paren, t.brace], color: "var(--latex-bracket)" },
  { tag: [t.variableName, t.propertyName, t.className], color: "var(--text)" },
  { tag: [t.number, t.atom, t.bool], color: "var(--latex-number)" },
  { tag: t.operator, color: "var(--text)" },
  { tag: t.invalid, color: "var(--crit)" },
]);

const TEXT_UPLOAD_EXTS = [".tex", ".bib", ".txt", ".sty", ".cls", ".bst", ".csv", ".dat", ".bbl", ".clo", ".def", ".cfg", ".ist", ".tikz", ".pgf", ".md", ".json"];
const BINARY_UPLOAD_EXTS = [".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg", ".gif", ".tif", ".tiff", ".otf", ".ttf", ".zip"];
const SKIP_UPLOAD_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

type UploadItem = { file: File; relativePath: string };

function isAllowedUpload(name: string): boolean {
  const base = name.split("/").pop()?.toLowerCase() ?? "";
  if (!base || base.startsWith(".") || SKIP_UPLOAD_NAMES.has(base)) return false;
  if (name.split("/").some((part) => part === "__MACOSX" || part.startsWith("."))) return false;
  const lower = base.toLowerCase();
  return TEXT_UPLOAD_EXTS.some((ext) => lower.endsWith(ext)) || BINARY_UPLOAD_EXTS.some((ext) => lower.endsWith(ext));
}

function sanitizeRelPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .split("/")
    // The backend only accepts [A-Za-z0-9._ -] in path segments; "fig (1).png" would otherwise abort the whole upload.
    .map((p) => p.trim().replace(/[^A-Za-z0-9._ -]/g, "_"))
    .filter((p) => p && p !== "." && p !== "..")
    .join("/");
}

function fileListToUploadItems(list: FileList | File[]): UploadItem[] {
  return Array.from(list)
    .map((file) => {
      const withRel = file as File & { webkitRelativePath?: string };
      const relativePath = sanitizeRelPath(withRel.webkitRelativePath || file.name);
      return { file, relativePath };
    })
    .filter((item) => item.relativePath && isAllowedUpload(item.relativePath));
}

async function readDirectoryEntry(
  entry: FileSystemDirectoryEntry,
  prefix: string,
  out: UploadItem[]
): Promise<void> {
  const reader = entry.createReader();
  const readBatch = (): Promise<FileSystemEntry[]> =>
    new Promise((resolve, reject) => reader.readEntries(resolve, reject));

  // readEntries may return partial batches — keep reading until empty
  let batch = await readBatch();
  while (batch.length > 0) {
    for (const child of batch) {
      const childPath = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isFile) {
        const file = await new Promise<File>((resolve, reject) =>
          (child as FileSystemFileEntry).file(resolve, reject)
        );
        if (isAllowedUpload(childPath)) {
          out.push({ file, relativePath: sanitizeRelPath(childPath) });
        }
      } else if (child.isDirectory) {
        if (child.name === "__MACOSX" || child.name.startsWith(".")) continue;
        await readDirectoryEntry(child as FileSystemDirectoryEntry, childPath, out);
      }
    }
    batch = await readBatch();
  }
}

async function collectDataTransferFiles(dataTransfer: DataTransfer): Promise<UploadItem[]> {
  const items = Array.from(dataTransfer.items || []);
  if (items.length > 0 && typeof items[0].webkitGetAsEntry === "function") {
    const out: UploadItem[] = [];
    for (const item of items) {
      const entry = item.webkitGetAsEntry?.();
      if (!entry) continue;
      if (entry.isFile) {
        const file = item.getAsFile();
        if (file && isAllowedUpload(file.name)) {
          out.push({ file, relativePath: sanitizeRelPath(file.name) });
        }
      } else if (entry.isDirectory) {
        await readDirectoryEntry(entry as FileSystemDirectoryEntry, entry.name, out);
      }
    }
    if (out.length > 0) return out;
  }
  return fileListToUploadItems(dataTransfer.files);
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("Failed to read file"));
        return;
      }
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}


function EditorPane({
  editorHostRef,
  lineCol,
  onTool,
}: {
  editorHostRef: React.RefObject<HTMLDivElement>;
  lineCol: string;
  onTool: (action: string) => void;
}) {
  return (
    <div className="latex-editor-pane">
      <div className="latex-format-bar" role="toolbar" aria-label="Formatting">
        <button type="button" className="latex-fmt-btn" title="Undo" aria-label="Undo" {...pressKeepFocus(() => onTool("undo"))}>↶</button>
        <button type="button" className="latex-fmt-btn" title="Redo" aria-label="Redo" {...pressKeepFocus(() => onTool("redo"))}>↷</button>
        <span className="latex-fmt-sep" />
        <button type="button" className="latex-fmt-btn" title="Bold" aria-label="Bold" {...pressKeepFocus(() => onTool("bold"))}><b>B</b></button>
        <button type="button" className="latex-fmt-btn" title="Italic" aria-label="Italic" {...pressKeepFocus(() => onTool("italic"))}><i>I</i></button>
        <button type="button" className="latex-fmt-btn" title="Underline" aria-label="Underline" {...pressKeepFocus(() => onTool("underline"))}><u>U</u></button>
        <span className="latex-fmt-sep" />
        <button type="button" className="latex-fmt-btn" title="Section" aria-label="Section" {...pressKeepFocus(() => onTool("section"))}>§</button>
        <button type="button" className="latex-fmt-btn" title="Bullet list" aria-label="Bullet list" {...pressKeepFocus(() => onTool("itemize"))}>•≡</button>
        <button type="button" className="latex-fmt-btn" title="Numbered list" aria-label="Numbered list" {...pressKeepFocus(() => onTool("enumerate"))}>1.</button>
        <span className="latex-fmt-sep" />
        <button type="button" className="latex-fmt-btn" title="Inline math" aria-label="Inline math" {...pressKeepFocus(() => onTool("math"))}>$x$</button>
        <button type="button" className="latex-fmt-btn" title="Display math" aria-label="Display math" {...pressKeepFocus(() => onTool("displaymath"))}>⟦⟧</button>
        <button type="button" className="latex-fmt-btn" title="Cite" aria-label="Cite" {...pressKeepFocus(() => onTool("cite"))}>cite</button>
        <button type="button" className="latex-fmt-btn" title="Show or hide the Canvas panel" aria-label="Canvas" {...pressKeepFocus(() => onTool("ink"))}>✎ canvas</button>
        <button type="button" className="latex-fmt-btn" title="Import notes from a book" aria-label="Import notes" {...pressKeepFocus(() => onTool("notes"))}>notes</button>
        <button type="button" className="latex-fmt-btn" title="Label" aria-label="Label" {...pressKeepFocus(() => onTool("label"))}>lbl</button>
        <button type="button" className="latex-fmt-btn" title="Reference" aria-label="Reference" {...pressKeepFocus(() => onTool("ref"))}>ref</button>
        <span className="latex-fmt-sep" />
        <button type="button" className="latex-fmt-btn" title="Link" aria-label="Link" {...pressKeepFocus(() => onTool("href"))}>🔗</button>
        <button type="button" className="latex-fmt-btn" title="Figure" aria-label="Figure" {...pressKeepFocus(() => onTool("figure"))}>
          <IconFigure />
        </button>
        <button type="button" className="latex-fmt-btn" title="Comment" aria-label="Comment" {...pressKeepFocus(() => onTool("comment"))}>%</button>
      </div>
      <div ref={editorHostRef} className="latex-editor-host" />
      <div className="latex-status-bar">{lineCol}</div>
    </div>
  );
}

function PreviewPane({
  pdfUrl,
  pdfName,
  compiling,
  pdfOnly,
  onShowEditor,
  onPick,
}: {
  pdfUrl: string | null;
  pdfName: string;
  compiling: boolean;
  pdfOnly?: boolean;
  onShowEditor?: () => void;
  /** A click (Cmd/Ctrl+click) or text selection in the PDF: page and x/y in PDF points from the page's top-left. */
  onPick?: (p: { page: number; x: number; y: number; text: string }) => void;
}) {
  const [syncOn, setSyncOn] = useState(() => { try { return localStorage.getItem("yggdrasil:latex-pdf-sync") !== "off"; } catch { return true; } });
  const hostRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const { zoom, zoomIn, zoomOut, atMinZoom, atMaxZoom } = useZoom();
  const { fullscreen, setFullscreen } = useFullscreenPane();

  useEffect(() => {
    const host = hostRef.current;
    if (!pdfUrl || !host) {
      if (host) host.innerHTML = "";
      setPageCount(0);
      setRenderError(null);
      return;
    }

    let cancelled = false;
    host.innerHTML = "";
    setRenderError(null);

    (async () => {
      try {
        const pdfjs = await import("pdfjs-dist");
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(
          "pdfjs-dist/build/pdf.worker.min.mjs",
          import.meta.url
        ).toString();

        const pdf = await pdfjs.getDocument(pdfUrl).promise;
        if (cancelled) return;
        setPageCount(pdf.numPages);

        const baseWidth = Math.max((host.clientWidth || paneRef.current?.clientWidth || 480) - 24, 280);
        const width = baseWidth * zoom;
        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
          const page = await pdf.getPage(pageNum);
          if (cancelled) return;
          const unscaled = page.getViewport({ scale: 1 });
          const scale = width / unscaled.width;
          const viewport = page.getViewport({ scale });
          const wrap = document.createElement("div");
          wrap.className = "latex-pdf-pagewrap";
          wrap.dataset.page = String(pageNum);
          wrap.dataset.wpt = String(unscaled.width);
          wrap.dataset.hpt = String(unscaled.height);
          wrap.style.width = `${viewport.width}px`;
          wrap.style.height = `${viewport.height}px`;
          wrap.style.setProperty("--scale-factor", String(viewport.scale));
          wrap.style.setProperty("--total-scale-factor", String(viewport.scale));
          const canvas = document.createElement("canvas");
          canvas.className = "latex-pdf-page";
          // Draw at device resolution (and through the app's CSS zoom), otherwise the page is
          // rasterised at CSS-pixel size and looks blurry on Retina / zoomed screens.
          const cssZoom = host.offsetWidth ? host.getBoundingClientRect().width / host.offsetWidth : 1;
          let outScale = Math.min(Math.max((window.devicePixelRatio || 1) * (cssZoom || 1), 2), 4);
          const maxPixels = 24_000_000; // keep very long/zoomed pages within canvas memory limits
          outScale = Math.min(outScale, Math.sqrt(maxPixels / Math.max(1, viewport.width * viewport.height)));
          canvas.width = Math.floor(viewport.width * outScale);
          canvas.height = Math.floor(viewport.height * outScale);
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;
          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          await page.render({
            canvasContext: ctx,
            viewport,
            transform: [outScale, 0, 0, outScale, 0, 0],
          }).promise;
          if (cancelled) return;
          wrap.appendChild(canvas);
          // selectable / searchable text over the page image
          const tl = document.createElement("div");
          tl.className = "textLayer";
          wrap.appendChild(tl);
          host.appendChild(wrap);
          try {
            await new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: tl, viewport }).render();
          } catch { /* the page still shows without selectable text */ }
          if (cancelled) return;
        }
      } catch (e: unknown) {
        if (!cancelled) {
          setRenderError(e instanceof Error ? e.message : "PDF preview failed");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdfUrl, zoom, fullscreen]);

  function pageAt(x: number, y: number): { page: number; px: number; py: number } | null {
    const host = hostRef.current;
    if (!host) return null;
    for (const w of Array.from(host.querySelectorAll<HTMLElement>(".latex-pdf-pagewrap"))) {
      const r = w.getBoundingClientRect();
      if (y >= r.top - 4 && y <= r.bottom + 4 && x >= r.left - 4 && x <= r.right + 4 && r.width > 0) {
        const wpt = Number(w.dataset.wpt), hpt = Number(w.dataset.hpt);
        return { page: Number(w.dataset.page), px: ((x - r.left) / r.width) * wpt, py: ((y - r.top) / r.height) * hpt };
      }
    }
    return null;
  }

  /** Selecting text (or Cmd/Ctrl+clicking) in the PDF reports where, so the editor can jump to that source line. */
  function onPagesMouseUp(e: React.MouseEvent<HTMLDivElement>) {
    if (!onPick) return;
    const sel = window.getSelection();
    const text = sel && !sel.isCollapsed ? sel.toString().replace(/\s+/g, " ").trim() : "";
    let x: number, y: number;
    if (text && sel && sel.rangeCount && syncOn) {
      const range = sel.getRangeAt(0);
      if (!hostRef.current?.contains(range.commonAncestorContainer)) return;
      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      x = rect.left + 1;
      y = rect.top + rect.height / 2;
    } else if (e.metaKey || e.ctrlKey) {
      x = e.clientX;
      y = e.clientY;
    } else {
      return;
    }
    const at = pageAt(x, y);
    if (at) onPick({ page: at.page, x: at.px, y: at.py, text });
  }

  return (
    <div
      ref={paneRef}
      className={`latex-preview-pane${fullscreen ? " is-fullscreen" : ""}`}
    >
      {pdfOnly && onShowEditor && !fullscreen && (
        <div className="latex-pdf-only-bar">
          <span>PDF only — the editor is hidden</span>
          <button type="button" className="btn" onClick={onShowEditor}>
            Show editor
          </button>
        </div>
      )}
      {pdfUrl ? (
        <>
          <PreviewToolbar
            statusLabel={pageCount ? `${pageCount} page${pageCount === 1 ? "" : "s"}` : "Rendering…"}
            zoom={zoom}
            atMinZoom={atMinZoom}
            atMaxZoom={atMaxZoom}
            onZoomIn={zoomIn}
            onZoomOut={zoomOut}
            fullscreen={fullscreen}
            onEnterFullscreen={() => setFullscreen(true)}
            onExitFullscreen={() => setFullscreen(false)}
            downloadLabel="Download PDF"
            onDownload={() =>
              downloadBlobUrl(pdfUrl, pdfName.endsWith(".pdf") ? pdfName : `${pdfName || "document"}.pdf`)
            }
            extra={onPick ? (
              <button
                type="button"
                className="latex-pdf-sync"
                aria-pressed={syncOn}
                title={syncOn ? "Selecting text in the PDF jumps to its place in the source (click to turn off; Cmd/Ctrl+click always jumps)" : "Source jump on selection is off (Cmd/Ctrl+click in the PDF still jumps)"}
                onClick={() => setSyncOn((v) => { const n = !v; try { localStorage.setItem("yggdrasil:latex-pdf-sync", n ? "on" : "off"); } catch { /* ignore */ } return n; })}
              >⇄ Source</button>
            ) : undefined}
          />
          {renderError ? (
            <div className="latex-preview-empty">Preview error: {renderError}</div>
          ) : (
            <div ref={hostRef} className="latex-pdf-pages" onMouseUp={onPagesMouseUp} />
          )}
        </>
      ) : (
        <div className="latex-preview-empty">
          {compiling ? "Compiling…" : "No preview — click Recompile"}
        </div>
      )}
    </div>
  );
}

export default function LaTeXEditor() {
  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const pdfObjectUrlRef = useRef<string | null>(null);

  const [files, setFiles] = useState<LatexFile[]>([]);
  const [assets, setAssets] = useState<LatexFile[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [currentFolder, setCurrentFolder] = useState("");
  const [selected, setSelected] = useState("");
  const [filename, setFilename] = useState("");
  const [renaming, setRenaming] = useState(false);
  const renameOriginalRef = useRef<string>("");
  const renameKindRef = useRef<"file" | "folder" | "asset">("file");
  const [searchTerm, setSearchTerm] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<LatexDiagnostic[]>([]);
  const [compileLog, setCompileLog] = useState("");
  const [compiled, setCompiled] = useState(false);
  const [mainFile, setMainFile] = useState("");
  const [sideOpen, setSideOpen] = useState(() => localStorage.getItem("yggdrasil:latex-side") === "open");
  const [sideTab, setSideTab] = useState<SideTab>("problems");
  const [historyTick, setHistoryTick] = useState(0);
  const pendingJumpRef = useRef<number | null>(null);
  const pendingProjectRef = useRef<string | null>(null);
  const pendingNeedleRef = useRef<string | null | undefined>(undefined); // set when the jump comes from the PDF
  const flashTimerRef = useRef<number | undefined>(undefined);
  const [synctexId, setSynctexId] = useState<string | null>(null);
  const saveCompileRef = useRef<() => void>(() => {});
  function clearDiags() {
    setDiagnostics([]);
    setCompileLog("");
    setCompiled(false);
    applyMarks([]);
  }
  function applyMarks(list: LatexDiagnostic[], main = mainFile) {
    const view = viewRef.current;
    if (!view) return;
    const cur = filename.trim().split("/").pop() || "";
    const marks = list
      .filter((d) => d.line && d.kind !== "typesetting")
      .filter((d) => {
        const f = (d.file || "").split("/").pop()?.replace(/\.tex$/i, "") ?? "";
        return !d.file || f === cur || f === (main || "").replace(/\.tex$/i, "");
      })
      .map((d) => ({ line: d.line as number, kind: d.kind as "error" | "warning", message: d.message }));
    view.dispatch({ effects: setLineMarks.of(marks) });
  }
  function jumpToLine(line: number | null) {
    const view = viewRef.current;
    if (!view || !line) return;
    const n = Math.min(Math.max(1, line), view.state.doc.lines);
    const ln = view.state.doc.line(n);
    view.dispatch({
      selection: { anchor: ln.from, head: ln.to },
      effects: EditorView.scrollIntoView(ln.from, { y: "center" }),
    });
    view.focus();
  }
  /** Show where a click in the PDF landed: scroll there and flash the line (and the matched words) without taking focus. */
  function revealSource(line: number | null, needle?: string | null) {
    const view = viewRef.current;
    if (!view || !line) return;
    const doc = view.state.doc;
    const n = Math.min(Math.max(1, line), doc.lines);
    const ln = doc.line(n);
    let from = -1, to = -1;
    if (needle) {
      // the line SyncTeX reports is where the paragraph piece starts: look a little before and well after it
      const a = doc.line(Math.max(1, n - 6)).from;
      const b = doc.line(Math.min(doc.lines, n + 25)).to;
      const win = doc.sliceString(a, b);
      const hit = findPhrase(win, needle);
      if (hit) { from = a + hit.from; to = a + hit.to; }
    }
    const anchor = from >= 0 ? from : ln.from;
    view.dispatch({
      selection: { anchor },
      effects: [EditorView.scrollIntoView(anchor, { y: "center" }), flashSource.of({ lineFrom: doc.lineAt(anchor).from, from, to })],
    });
    window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => viewRef.current?.dispatch({ effects: flashSource.of(null) }), 2600);
  }
  /** No SyncTeX data (or no hit): find the selected words in the open file and the project's other .tex files. */
  async function findInSources(text: string): Promise<{ file: string; line: number } | null> {
    const cur = filename.trim();
    const search = (src: string): number | null => {
      const hit = findPhrase(src, text);
      return hit && hit.words >= Math.min(2, text.split(/\s+/).length) ? src.slice(0, hit.from).split("\n").length : null;
    };
    const here = search(getSource());
    if (here) return { file: cur, line: here };
    const top = cur.includes("/") ? cur.split("/")[0] + "/" : "";
    for (const f of files.filter((x) => x.name.startsWith(top) && x.name.replace(/\.tex$/, "") !== cur).slice(0, 40)) {
      try {
        const r = await api.latex.getFile(f.name.replace(/\.tex$/, ""));
        const l = search(r.source);
        if (l) return { file: f.name, line: l };
      } catch { /* skip unreadable file */ }
    }
    return null;
  }
  async function handlePdfPick(p: { page: number; x: number; y: number; text: string }) {
    let hit: { file: string; line: number } | null = null;
    if (synctexId) {
      try { hit = await api.latex.synctexEdit(synctexId, p.page, p.x, p.y); } catch { hit = null; }
    }
    if (!hit && p.text) hit = await findInSources(p.text);
    if (!hit) {
      setSaveMsg({ text: synctexId ? "Couldn't find that spot in the source" : "Recompile once to enable jumping from the PDF to the source", ok: false });
      return;
    }
    jumpTo(hit.file, hit.line, p.text || null, true);
  }
  function jumpTo(file: string, line: number | null, needle?: string | null, fromPdf = false) {
    if (viewMode === "pdf") changeViewMode("split");
    const norm = (file || "").replace(/^\.\//, "");
    const stem = norm.replace(/\.tex$/i, "");
    const cur = filename.trim();
    const dir = cur.includes("/") ? cur.slice(0, cur.lastIndexOf("/")) : "";
    const full = dir && !stem.startsWith(dir + "/") ? `${dir}/${stem}` : stem;
    const isCurrent = !stem || full === cur || stem === cur || stem === cur.split("/").pop() || stem === (mainFile || "").replace(/\.tex$/i, "");
    if (isCurrent) {
      window.setTimeout(() => (fromPdf ? revealSource(line, needle) : jumpToLine(line)), 60);
      return;
    }
    const hit = files.find((f) => f.name === `${full}.tex` || f.name === `${stem}.tex`);
    if (hit) {
      pendingJumpRef.current = line;
      pendingNeedleRef.current = fromPdf ? (needle ?? null) : undefined;
      const sameProject = (hit.name.split("/")[0] || "") === (cur.split("/")[0] || "") && cur.includes("/");
      void handleSelectFile(hit.name, { keepPdf: sameProject && Boolean(pdfUrl) });
    } else {
      setSaveMsg({ text: `Cannot open ${norm} (not a .tex file in the vault)`, ok: false });
    }
  }
  const problemCount = diagnostics.filter((d) => d.kind === "error").length;
  const [lineCol, setLineCol] = useState("Line 1, Col 1");
  const [filesCollapsed, setFilesCollapsed] = useState(() => {
    const next = localStorage.getItem("yggdrasil:latex-sidebar");
    if (next === "collapsed" || next === "open") return next === "collapsed";
    // Older key hid the tree with no visible way to bring it back.
    return false;
  });
  const [viewMode, setViewMode] = useState<LatexViewMode>(() => {
    const saved = localStorage.getItem("yggdrasil:latex-view");
    return saved === "editor" || saved === "pdf" || saved === "split" ? saved : "split";
  });
  const [shareOpen, setShareOpen] = useState(false);
  const [prompt, setPrompt] = useState<
    | { type: "folder" }
    | { type: "file" }
    | { type: "rename"; src: string; fileKind: "file" | "folder" | "asset" }
    | null
  >(null);
  const [historyStatus, setHistoryStatus] = useState<{
    is_repo: boolean;
    remote?: string | null;
    branch?: string | null;
    last_commit?: string | null;
    dirty_files?: number;
  } | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyMsg, setHistoryMsg] = useState<string | null>(null);
  const [templateSettings, setTemplateSettings] = useState(loadTemplateSettings);
  const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
  const [customTemplateLabel, setCustomTemplateLabel] = useState("");
  const [customTemplateFilename, setCustomTemplateFilename] = useState("");
  const [customTemplateSource, setCustomTemplateSource] = useState("");
  const sourceRef = useRef("");
  const [viewAsset, setViewAsset] = useState<string | null>(null);
  const [figureOpen, setFigureOpen] = useState(false);
  const [citeOpen, setCiteOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [inkDock, setInkDockState] = useState(() => localStorage.getItem("yggdrasil:latex-ink") === "1");
  const setInkDock = (on: boolean) => { setInkDockState(on); localStorage.setItem("yggdrasil:latex-ink", on ? "1" : "0"); };
  // Always points at the latest closure so the CodeMirror paste/drop handlers (created once) see current state.
  const imageInsertRef = useRef<(files: File[]) => void>(() => {});
  const editorVisible = viewMode !== "pdf";
  const availableTemplates = [
    ...LATEX_TEMPLATES.filter((tpl) => !templateSettings.hidden.includes(tpl.id)),
    ...templateSettings.custom,
  ];
  const defaultTemplate = availableTemplates.find((tpl) => tpl.id === templateSettings.defaultId)
    || availableTemplates[0]
    || DEFAULT_TEMPLATE;
  

  function persistTemplateSettings(next: typeof templateSettings) {
    setTemplateSettings(next);
    localStorage.setItem(LATEX_TEMPLATE_SETTINGS_KEY, JSON.stringify(next));
  }

  function hideTemplate(id: string) {
    if (id === defaultTemplate.id) return;
    persistTemplateSettings({ ...templateSettings, hidden: [...new Set([...templateSettings.hidden, id])] });
  }

  function setDefaultTemplate(id: string) {
    persistTemplateSettings({
      ...templateSettings,
      defaultId: id,
      hidden: templateSettings.hidden.filter((hiddenId) => hiddenId !== id),
    });
  }

  function restoreTemplate(id: string) {
    persistTemplateSettings({ ...templateSettings, hidden: templateSettings.hidden.filter((hiddenId) => hiddenId !== id) });
  }

  function addCustomTemplate() {
    const label = customTemplateLabel.trim();
    const source = customTemplateSource.trim();
    if (!label || !source) return;
    const id = `custom-${Date.now()}`;
    const custom: CustomLatexTemplate = {
      id,
      label,
      description: "User template",
      filename: customTemplateFilename.trim() || "custom-template",
      source,
      custom: true,
    };
    persistTemplateSettings({ ...templateSettings, custom: [...templateSettings.custom, custom] });
    setCustomTemplateLabel("");
    setCustomTemplateFilename("");
    setCustomTemplateSource("");
    setTemplateManagerOpen(false);
  }

  function clearPdfUrl() {
    if (pdfObjectUrlRef.current) {
      URL.revokeObjectURL(pdfObjectUrlRef.current);
      pdfObjectUrlRef.current = null;
    }
    setPdfUrl(null);
  }

  function setPdfFromBase64(b64: string) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    const prev = pdfObjectUrlRef.current;
    pdfObjectUrlRef.current = url;
    setPdfUrl(url);
    if (prev) URL.revokeObjectURL(prev);
  }

  function setFilesOpen(open: boolean) {
    setFilesCollapsed(!open);
    localStorage.setItem("yggdrasil:latex-sidebar", open ? "open" : "collapsed");
  }
  function getSource() {
    if (viewRef.current) {
      sourceRef.current = viewRef.current.state.doc.toString();
    }
    return sourceRef.current;
  }

  function setSource(text: string, opts?: { recordHistory?: boolean }) {
    sourceRef.current = text;
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      ...(opts?.recordHistory === false
        ? { annotations: Transaction.addToHistory.of(false) }
        : {}),
    });
  }

  /** Insert \\citep{keys} at the cursor; make sure the document loads references.bib. */
  function insertCitation(keys: string[], command: CiteCommand, bibPath: string) {
    setCiteOpen(false);
    const view = viewRef.current;
    if (!view || keys.length === 0) return;
    const sel = view.state.selection.main;
    const text = `${command}{${keys.join(",")}}`;
    const changes: { from: number; to?: number; insert: string }[] = [{ from: sel.from, to: sel.to, insert: text }];
    const doc = view.state.doc.toString();
    let note = `Cited ${keys.length} reference${keys.length === 1 ? "" : "s"} — saved to ${bibPath.replace(/^70-LaTeX\//, "")}`;
    if (!/\\bibliography\s*\{|\\addbibresource|\\begin\{thebibliography\}|\\printbibliography/.test(doc)) {
      const end = doc.lastIndexOf("\\end{document}");
      if (end >= 0) {
        changes.push({ from: end, insert: "\\bibliographystyle{plain}\n\\bibliography{references}\n\n" });
        note += "; added \\bibliography{references}";
      }
    }
    view.dispatch({ changes, selection: { anchor: sel.from + text.length } });
    view.focus();
    setDirty(true);
    setSaveMsg({ text: note, ok: true });
    setTimeout(() => setSaveMsg(null), 4000);
  }

  /** Insert handwriting converted by the Canvas at the cursor, on its own lines. */
  function insertInk(latex: string) {
    const view = viewRef.current;
    if (!view || !latex.trim()) return;
    const sel = view.state.selection.main;
    const text = `\n${latex.trim()}\n`;
    const doc = view.state.doc.toString();
    let note = "Inserted handwriting";
    // A cursor in the preamble (or at the very top) would put the equation before \begin{document}: place it just inside the body instead.
    const bodyAt = doc.indexOf("\\begin{document}");
    const bodyEnd = bodyAt >= 0 ? bodyAt + "\\begin{document}".length : -1;
    const inPreamble = bodyEnd >= 0 && sel.from < bodyEnd;
    const changes: { from: number; to?: number; insert: string }[] = inPreamble
      ? [{ from: bodyEnd, insert: `\n${text}` }]
      : [{ from: sel.from, to: sel.to, insert: text }];
    if (inPreamble) note += " at the start of the document";
    if (/\\begin\{align\*?\}/.test(latex) && !/\\usepackage(\[[^\]]*\])?\{[^}]*amsmath/.test(doc)) {
      const at = doc.indexOf("\\begin{document}");
      if (at >= 0) { changes.push({ from: at, insert: "\\usepackage{amsmath}\n" }); note += "; added \\usepackage{amsmath}"; }
    }
    view.dispatch({ changes, selection: { anchor: (inPreamble ? bodyEnd + 1 : sel.from) + text.length } });
    view.focus();
    setDirty(true);
    setSaveMsg({ text: note, ok: true });
    setTimeout(() => setSaveMsg(null), 4000);
  }

  /** Insert LaTeX built from a book's saved notes at the cursor; make sure the document loads references.bib. */
  function insertNotes(latex: string, count: number, bibPath: string) {
    setNotesOpen(false);
    const view = viewRef.current;
    if (!view || !latex.trim()) return;
    const sel = view.state.selection.main;
    const changes: { from: number; to?: number; insert: string }[] = [{ from: sel.from, to: sel.to, insert: latex }];
    const doc = view.state.doc.toString();
    let note = `Imported ${count} note${count === 1 ? "" : "s"}`;
    if (bibPath && !/\\bibliography\s*\{|\\addbibresource|\\begin\{thebibliography\}|\\printbibliography/.test(doc)) {
      const end = doc.lastIndexOf("\\end{document}");
      if (end >= 0) {
        changes.push({ from: end, insert: "\\bibliographystyle{plain}\n\\bibliography{references}\n\n" });
        note += "; added \\bibliography{references}";
      }
    }
    view.dispatch({ changes, selection: { anchor: sel.from + latex.length } });
    view.focus();
    setDirty(true);
    setSaveMsg({ text: note, ok: true });
    setTimeout(() => setSaveMsg(null), 4000);
  }

  function wrapOrInsert(before: string, after: string, placeholder = "") {
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    const selected = view.state.sliceDoc(sel.from, sel.to);
    const inner = selected || placeholder;
    const insert = before + inner + after;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: selected
        ? { anchor: sel.from + before.length, head: sel.from + before.length + inner.length }
        : { anchor: sel.from + before.length, head: sel.from + before.length + inner.length },
    });
    view.focus();
    setDirty(true);
  }

  /** Paste / drop images into the .tex editor: upload next to the document, insert a figure block. */
  async function insertImages(files: File[]) {
    const usable = files.filter((f) => ["png", "jpg"].includes(imageExt(f) ?? ""));
    if (usable.length === 0) {
      setSaveMsg({ text: "LaTeX figures must be PNG or JPG (or PDF/EPS via the upload button)", ok: false });
      setTimeout(() => setSaveMsg(null), 3000);
      return;
    }
    // Project files (MyPaper/main) compile with the whole project folder copied, so keep
    // images in <project>/figures/. Flat root files only see sibling files, so keep them at the root.
    const parts = filename.split("/");
    const inProject = parts.length > 1;
    const up = inProject ? "../".repeat(parts.length - 2) : "";
    try {
      for (let i = 0; i < usable.length; i++) {
        const name = imageFileName(usable[i], i);
        const uploadPath = inProject ? `${parts[0]}/figures/${name}` : name;
        const refPath = inProject ? `${up}figures/${name}` : name;
        await api.latex.uploadAsset(uploadPath, await fileToBase64(usable[i]));
        const label = name.replace(/\.[^.]+$/, "").toLowerCase();
        ensureGraphicx();
        insertBlock(
          `\\begin{figure}[ht]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${refPath}}\n  \\caption{Caption}\\label{fig:${label}}\n\\end{figure}\n`
        );
      }
      refreshFiles();
      setSaveMsg({ text: `Added ${usable.length} image${usable.length === 1 ? "" : "s"}`, ok: true });
    } catch (e: unknown) {
      setSaveMsg({ text: apiErrorMessage(e, "Image upload failed"), ok: false });
    }
    setTimeout(() => setSaveMsg(null), 2500);
  }
  imageInsertRef.current = (files) => void insertImages(files);

  /** Path of an asset as \includegraphics must spell it from the open .tex file. */
  function figureRelPath(assetName: string) {
    const parts = filename.split("/");
    const project = parts.length > 1 ? parts[0] : "";
    const depth = parts.length > 2 ? parts.length - 2 : 0;
    const inside = project && assetName.startsWith(`${project}/`) ? assetName.slice(project.length + 1) : assetName;
    return "../".repeat(depth) + inside;
  }

  /** \includegraphics needs graphicx; add it after \documentclass when the preamble lacks it. */
  function ensureGraphicx() {
    const view = viewRef.current;
    if (!view) return;
    const text = view.state.doc.toString();
    if (!/\\documentclass/.test(text) || /\\usepackage(\[[^\]]*\])?\{[^}]*graphicx[^}]*\}/.test(text)) return;
    const m = /\\documentclass(\[[^\]]*\])?\{[^}]*\}[^\n]*/.exec(text);
    if (!m) return;
    const at = m.index + m[0].length;
    view.dispatch({ changes: { from: at, insert: "\n\\usepackage{graphicx}" } });
  }

  function insertFigures(relPaths: string[]) {
    ensureGraphicx();
    const blocks = relPaths.map((rel) => {
      const label = (rel.split("/").pop() || "figure").replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9]+/g, "-").toLowerCase();
      return `\\begin{figure}[ht]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${rel}}\n  \\caption{Caption}\\label{fig:${label}}\n\\end{figure}\n`;
    });
    insertBlock(blocks.join("\n"));
  }

  function handleSelectAsset(name: string) {
    setViewAsset(name);
    if (viewMode === "editor") changeViewMode("split");
  }

  function insertBlock(text: string) {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    const sel = view.state.selection.main;
    let from = sel.from;
    let to = sel.to;
    let prefix = "";
    const line = doc.lineAt(from);
    // Never split a line: if the cursor sits mid-line, drop the block on the next line.
    if (from !== line.from) {
      from = to = Math.max(line.to, sel.to);
      prefix = "\n";
    }
    // Never land in the preamble: move to just after \begin{document}.
    const m = /\\begin\{document\}/.exec(doc.toString());
    if (m && from <= m.index) {
      const bl = doc.lineAt(m.index);
      from = to = bl.to;
      prefix = "\n\n";
    }
    view.dispatch({
      changes: { from, to, insert: prefix + text },
      selection: { anchor: from + prefix.length + text.length },
      scrollIntoView: true,
    });
    view.focus();
    setDirty(true);
  }

  function runTool(action: string) {
    const view = viewRef.current;
    if (!view && action !== "undo" && action !== "redo") return;
    switch (action) {
      case "undo":
        if (view) undo(view);
        break;
      case "redo":
        if (view) redo(view);
        break;
      case "bold":
        wrapOrInsert("\\textbf{", "}", "bold");
        break;
      case "italic":
        wrapOrInsert("\\textit{", "}", "italic");
        break;
      case "underline":
        wrapOrInsert("\\underline{", "}", "text");
        break;
      case "section":
        wrapOrInsert("\\section{", "}", "Section title");
        break;
      case "subsection":
        wrapOrInsert("\\subsection{", "}", "Subsection title");
        break;
      case "subsubsection":
        wrapOrInsert("\\subsubsection{", "}", "Subsubsection title");
        break;
      case "itemize":
        insertBlock("\\begin{itemize}\n  \\item \n\\end{itemize}\n");
        break;
      case "enumerate":
        insertBlock("\\begin{enumerate}\n  \\item \n\\end{enumerate}\n");
        break;
      case "math":
        wrapOrInsert("$", "$", "x");
        break;
      case "displaymath":
        insertBlock("\\begin{equation}\n  \n\\end{equation}\n");
        break;
      case "cite":
        setCiteOpen(true);
        break;
      case "notes":
        setNotesOpen(true);
        break;
      case "ink":
        if (inkDock) setInkDock(false);
        else { setInkDock(true); setFilesOpen(false); if (viewMode === "editor") changeViewMode("split"); }
        break;
      case "label":
        wrapOrInsert("\\label{", "}", "sec:id");
        break;
      case "ref":
        wrapOrInsert("\\ref{", "}", "sec:id");
        break;
      case "href":
        wrapOrInsert("\\href{https://example.com}{", "}", "link text");
        break;
      case "figure":
        setFigureOpen(true);
        break;
      case "table":
        insertBlock(
          "\\begin{table}[ht]\n  \\centering\n  \\begin{tabular}{cc}\n    A & B \\\\\n    C & D\n  \\end{tabular}\n  \\caption{Caption}\\label{tab:id}\n\\end{table}\n"
        );
        break;
      case "comment": {
        if (!view) return;
        const sel = view.state.selection.main;
        const line = view.state.doc.lineAt(sel.from);
        view.dispatch({
          changes: { from: line.from, insert: "% " },
        });
        view.focus();
        setDirty(true);
        break;
      }
      default:
        break;
    }
  }

  function applyTemplate(tpl: LatexTemplate) {
    if (dirty && !window.confirm("Replace current editor content with this template? Unsaved changes will be lost in the buffer (vault file unchanged until Save).")) {
      return;
    }
    setSource(tpl.source, { recordHistory: false });
    setFilename(tpl.filename);
    setSelected("");
    setDirty(true);
    setSaveMsg({ text: `Loaded template: ${tpl.label}`, ok: true });
    setTimeout(() => setSaveMsg(null), 2500);
  }

  function updateLineCol() {
    const view = viewRef.current;
    if (!view) return;
    const pos = view.state.selection.main.head;
    const line = view.state.doc.lineAt(pos).number;
    const col = pos - view.state.doc.line(line).from + 1;
    setLineCol(`Line ${line}, Col ${col}`);
  }

  function changeViewMode(mode: LatexViewMode) {
    getSource(); // stash doc before possible unmount
    setViewMode(mode);
    localStorage.setItem("yggdrasil:latex-view", mode);
  }

  function uniqueDraftName() {
    const base = todayFilename();
    const existing = new Set(
      files.map((f) => {
        const stem = f.name.replace(/\.tex$/i, "");
        return currentFolder && stem.startsWith(currentFolder + "/")
          ? stem.slice(currentFolder.length + 1)
          : stem.split("/").pop() || stem;
      })
    );
    let candidate = base;
    let suffix = 1;
    while (existing.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    return candidate;
  }

  useEffect(() => {
    if (!editorVisible) {
      getSource();
      viewRef.current?.destroy();
      viewRef.current = null;
      return;
    }
    let view: EditorView | null = null;
    const t = window.setTimeout(() => {
      const host = editorHostRef.current;
      if (!host) return;
      host.innerHTML = "";
      view = new EditorView({
        state: EditorState.create({
          doc: sourceRef.current,
          extensions: [
            basicSetup,
            Prec.highest(
              keymap.of([
                ...historyKeymap,
                { key: "Mod-z", run: undo, preventDefault: true },
                { key: "Mod-y", run: redo, preventDefault: true },
                { key: "Mod-Shift-z", run: redo, preventDefault: true },
              ])
            ),
            LATEX_LANG,
            cmPlaceholder("No file open — pick a project in the sidebar, or upload a folder / .zip."),
            latexDiagnosticsExt,
            latexMathHover,
            EditorView.domEventHandlers({
              paste(event) {
                const images = imageFilesFrom(event.clipboardData);
                if (images.length === 0) return false;
                event.preventDefault();
                imageInsertRef.current(images);
                return true;
              },
              dragover(event) {
                if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) event.preventDefault();
                return false;
              },
              drop(event) {
                const images = imageFilesFrom(event.dataTransfer);
                if (images.length === 0) return false;
                event.preventDefault();
                imageInsertRef.current(images);
                return true;
              },
            }),
            editorTheme,
            syntaxHighlighting(latexHighlightStyle),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                setDirty(true);
                sourceRef.current = update.state.doc.toString();
              }
              if (update.selectionSet) updateLineCol();
            }),
          ],
        }),
        parent: host,
      });
      viewRef.current = view;
      updateLineCol();
      view.requestMeasure();
    }, 0);
    return () => {
      window.clearTimeout(t);
      if (view) {
        sourceRef.current = view.state.doc.toString();
        view.destroy();
      }
      if (viewRef.current === view) viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorVisible]);

  useEffect(() => {
    // A project's "Paper writing" tab asks to land in one of its LaTeX folders.
    try {
      const f = localStorage.getItem("yggdrasil:latex-open-folder");
      if (f) {
        localStorage.removeItem("yggdrasil:latex-open-folder");
        setCurrentFolder(f);
        pendingProjectRef.current = f.split("/")[0];
      }
    } catch { /* optional */ }
    refreshFiles();
    return () => {
      if (pdfObjectUrlRef.current) {
        URL.revokeObjectURL(pdfObjectUrlRef.current);
        pdfObjectUrlRef.current = null;
      }
    };
  }, []);

  function refreshFiles() {
    api.latex
      .listFiles()
      .then((r) => {
        setFolders((r.folders ?? []).filter((folder) => !folder.startsWith("_")));
        const fs = (r.files ?? []).filter((f) => !f.name.startsWith("_"));
        setFiles(fs);
        setAssets((r.assets ?? []).filter((f) => !f.name.startsWith("_")));
        const pending = pendingProjectRef.current;
        if (pending) {
          pendingProjectRef.current = null;
          void openProject(pending, fs);
        }
      })
      .catch(() => {});
  }

  const visibleFolders = currentFolder
    ? folders.filter((folder) => {
        const relative = folder.slice(currentFolder.length + 1);
        return folder.startsWith(currentFolder + "/") && relative && !relative.includes("/");
      })
    : folders.filter((folder) => !folder.includes("/"));

  const visibleFiles = currentFolder
    ? files.filter((file) => {
        const relative = file.name.slice(currentFolder.length + 1);
        return file.name.startsWith(currentFolder + "/") && relative && !relative.includes("/");
      })
    : files.filter((file) => !file.name.includes("/"));

  const visibleAssets = currentFolder
    ? assets.filter((file) => {
        const relative = file.name.slice(currentFolder.length + 1);
        return file.name.startsWith(currentFolder + "/") && relative && !relative.includes("/");
      })
    : assets.filter((file) => !file.name.includes("/"));

  async function handleSelectFile(name: string, opts?: { keepPdf?: boolean }) {
    setViewAsset(null);
    setSelected(name);
    setSaveMsg(null);
    // Jumping between files of one project (e.g. from a PDF click) keeps the compiled PDF.
    if (!opts?.keepPdf) {
      clearPdfUrl();
      clearDiags();
    }
    if (!name) {
      setFilename("");
      setSource("", { recordHistory: false });
      setDirty(false);
      return;
    }
    const stem = name.replace(/\.tex$/, "");
    setFilename(stem);
    try {
      const r = await api.latex.getFile(stem);
      setSource(r.source, { recordHistory: false });
      setDirty(false);
      api.latex.saveVersion(stem, r.source).catch(() => {});
      setHistoryTick((n) => n + 1);
      if (pendingJumpRef.current) {
        const ln = pendingJumpRef.current;
        const needle = pendingNeedleRef.current;
        pendingJumpRef.current = null;
        pendingNeedleRef.current = undefined;
        window.setTimeout(() => (needle !== undefined ? revealSource(ln, needle) : jumpToLine(ln)), 120);
      }
    } catch {
      setSaveMsg({ text: "Failed to load file", ok: false });
    }
  }

  async function handleSave() {
    const stem = filename.trim();
    if (!stem) return;
    setSaving(true);
    setSaveMsg(null);
    try {
      const text = getSource();
      await api.latex.save(stem, text);
      api.latex.saveVersion(stem, text).then(() => setHistoryTick((n) => n + 1)).catch(() => {});
      setDirty(false);
      setSaveMsg({ text: "Saved", ok: true });
      setSelected(`${stem}.tex`);
      refreshFiles();
    } catch {
      setSaveMsg({ text: "Save failed", ok: false });
    } finally {
      setSaving(false);
    }
  }

  function openSide(tab?: SideTab) {
    if (tab) setSideTab(tab);
    setSideOpen(true);
    localStorage.setItem("yggdrasil:latex-side", "open");
  }
  function closeSide() {
    setSideOpen(false);
    localStorage.setItem("yggdrasil:latex-side", "closed");
  }
  function toggleSide() {
    if (sideOpen) closeSide();
    else openSide();
  }

  async function saveAndCompile() {
    if (compiling || saving) return;
    if (filename.trim()) await handleSave();
    await handleCompile();
    setHistoryTick((n) => n + 1);
  }
  saveCompileRef.current = () => void saveAndCompile();

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        saveCompileRef.current();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  async function handleCompile(override?: { source: string; name: string }) {
    if (!override && !filename.trim()) {
      setSaveMsg({ text: "Open a project or create a file first", ok: false });
      return;
    }
    setViewAsset(null);
    setCompiling(true);
    clearDiags();
    try {
      const r = await api.latex.compile(override ? override.source : getSource(), override ? override.name : filename.trim());
      setPdfFromBase64(r.pdf_b64);
      setSynctexId(r.synctex_id ?? null);
      const ds = r.diagnostics ?? [];
      setDiagnostics(ds);
      setCompileLog(r.log || "");
      setMainFile(r.main_file || "");
      setCompiled(true);
      applyMarks(ds, r.main_file || "");
      if (viewMode === "editor") changeViewMode("split");
    } catch (e: unknown) {
      const err = e as Error & { data?: { log?: string; errors?: string[]; diagnostics?: LatexDiagnostic[]; main_file?: string } };
      clearPdfUrl();
      setSynctexId(null);
      let ds = err.data?.diagnostics ?? [];
      if (!ds.length) {
        const msgs = err.data?.errors?.length ? err.data.errors : [err.message || "Compile failed"];
        ds = msgs.map((m) => ({ kind: "error" as const, message: m, file: "", line: null }));
      }
      setDiagnostics(ds);
      setCompileLog(err.data?.log || "");
      setMainFile(err.data?.main_file || "");
      setCompiled(true);
      applyMarks(ds, err.data?.main_file || "");
      openSide("problems");
      if (viewMode === "editor") changeViewMode("split");
    } finally {
      setCompiling(false);
    }
  }

  async function handleDelete(name: string) {
    if (!window.confirm(`Delete ${name}?`)) return;
    try {
      await api.latex.deleteFile(name.replace(/\.tex$/, ""));
      if (selected === name) handleSelectFile("");
      setSaveMsg({ text: `Deleted ${name}`, ok: true });
      refreshFiles();
    } catch {
      setSaveMsg({ text: `Failed to delete ${name}`, ok: false });
    }
  }

  async function handleDeleteFolder(folder: string) {
    if (!window.confirm(`Delete folder "${folder}" and everything inside it?`)) return;
    try {
      await api.latex.deleteFolder(folder);
      if (currentFolder === folder || currentFolder.startsWith(folder + "/")) {
        setCurrentFolder("");
      }
      if (selected.startsWith(folder + "/")) handleSelectFile("");
      setSaveMsg({ text: `Deleted folder ${folder}`, ok: true });
      refreshFiles();
    } catch {
      setSaveMsg({ text: `Failed to delete folder ${folder}`, ok: false });
    }
  }

  async function handleDeleteAsset(name: string) {
    if (!window.confirm(`Delete asset ${name}?`)) return;
    try {
      await api.latex.deleteAsset(name);
      if (viewAsset === name) setViewAsset(null);
      setSaveMsg({ text: `Deleted ${name}`, ok: true });
      refreshFiles();
    } catch {
      setSaveMsg({ text: `Failed to delete ${name}`, ok: false });
    }
  }

  const refreshHistory = useCallback(async () => {
    try {
      const s = await api.vault.gitStatus();
      setHistoryStatus(s);
      setHistoryMsg(null);
    } catch (e: unknown) {
      setHistoryMsg(e instanceof Error ? e.message : "Failed to load git status");
    }
  }, []);

  async function syncHistory() {
    setHistoryBusy(true);
    setHistoryMsg(null);
    try {
      const r = await api.vault.gitSync();
      setHistoryMsg(r.message || (r.ok ? "Synced" : "Sync failed"));
      await refreshHistory();
    } catch (e: unknown) {
      setHistoryMsg(e instanceof Error ? e.message : "Sync failed");
    } finally {
      setHistoryBusy(false);
    }
  }

  async function handleClipboard(action: "cut" | "copy" | "paste") {
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    try {
      if (action === "paste") {
        const text = await navigator.clipboard.readText();
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: text },
          selection: { anchor: sel.from + text.length },
        });
        setDirty(true);
      } else {
        const selected = view.state.sliceDoc(sel.from, sel.to);
        if (!selected) return;
        await navigator.clipboard.writeText(selected);
        if (action === "cut") {
          view.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" } });
          setDirty(true);
        }
      }
      view.focus();
    } catch {
      setSaveMsg({ text: "Clipboard permission denied", ok: false });
      setTimeout(() => setSaveMsg(null), 2500);
    }
  }

  function handleDownloadPdf() {
    if (!pdfUrl) return;
    const base = (filename.trim() || selected || "document").replace(/\.tex$/i, "");
    downloadBlobUrl(pdfUrl, `${base}.pdf`);
  }

  async function handleDownloadSource() {
    const target = (selected || filename.trim()).replace(/\.tex$/i, "");
    if (!target) {
      setSaveMsg({ text: "Nothing to download", ok: false });
      setTimeout(() => setSaveMsg(null), 2500);
      return;
    }
    try {
      const zipPath = target.includes("/")
        ? target.slice(0, target.lastIndexOf("/"))
        : target;
      const r = await api.latex.zip(zipPath);
      downloadBase64(r.zip_b64, r.filename, "application/zip");
    } catch {
      // Unsaved buffer — download current .tex
      const source = getSource();
      const base = target.split("/").pop() || "document";
      const url = URL.createObjectURL(new Blob([source], { type: "application/x-tex" }));
      downloadBlobUrl(url, `${base}.tex`);
      URL.revokeObjectURL(url);
      setSaveMsg({ text: "Downloaded current buffer (.tex). Save the project for a full .zip.", ok: true });
      setTimeout(() => setSaveMsg(null), 3500);
    }
  }

  async function handleDeleteSelected() {
    const target = selected || filename.trim().replace(/\.tex$/i, "");
    if (!target) {
      setSaveMsg({ text: "Select a file in the tree to delete", ok: false });
      setTimeout(() => setSaveMsg(null), 2500);
      return;
    }
    // Prefer exact selected name; filename may omit .tex
    const name = selected || (files.some((f) => f.name === target || f.name === `${target}.tex`)
      ? (files.find((f) => f.name === target || f.name === `${target}.tex`)?.name.replace(/\.tex$/, "") ?? target)
      : target);
    await handleDelete(name.replace(/\.tex$/, ""));
  }

  function startRename() {
    if (selected) {
      const fileKind = assets.some((a) => a.name === selected) ? "asset" : "file";
      setPrompt({ type: "rename", src: selected, fileKind });
      return;
    }
    // No tree item selected — this is the currently-open document shown
    // top-center in the toolbar; edit it inline instead of via a modal.
    beginInlineRename();
  }

  /** Inline rename of the top-center filename label — click to edit, Enter to commit. */
  function beginInlineRename() {
    const stem = filename.trim().replace(/\.tex$/i, "");
    let src = `${stem || uniqueDraftName()}.tex`;
    let kind: "file" | "folder" | "asset" = "file";
    const fileMatch = files.find((f) => f.name === stem || f.name === `${stem}.tex`);
    if (fileMatch) {
      src = fileMatch.name;
      kind = "file";
    } else {
      const folderMatch = folders.find((f) => f === stem || f === filename);
      if (folderMatch) {
        src = folderMatch;
        kind = "folder";
      } else {
        const assetMatch = assets.find((a) => a.name === filename);
        if (assetMatch) {
          src = assetMatch.name;
          kind = "asset";
        }
      }
    }
    renameOriginalRef.current = src;
    renameKindRef.current = kind;
    setRenaming(true);
  }

  async function commitInlineRename() {
    if (!renaming) return;
    setRenaming(false);
    const src = renameOriginalRef.current;
    const dest = renameDestination(src, filename, renameKindRef.current);
    if (!dest || dest === src) return;
    await handleRenamePath(src, dest);
  }

  function cancelInlineRename() {
    setRenaming(false);
    setFilename(renameOriginalRef.current.replace(/\.tex$/i, ""));
  }

  function requestTreeRename(path: string, fileKind: "file" | "folder" | "asset") {
    setPrompt({ type: "rename", src: path, fileKind });
  }

  /** Drag a file/asset row onto a folder row to move it there. */
  async function handleMoveIntoFolder(path: string, folder: string) {
    const base = path.split("/").pop() || path;
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (parent === folder) return; // already there
    const dest = `${folder}/${base}`;
    if (dest === path) return;
    await handleRenamePath(path, dest);
  }

  async function handleRenamePath(src: string, dest: string) {
    if (!dest.trim() || dest === src) return;
    const onDisk =
      files.some((f) => f.name === src) ||
      folders.includes(src) ||
      assets.some((a) => a.name === src);
    if (!onDisk) {
      setFilename(dest.replace(/\.tex$/i, ""));
      setDirty(true);
      setSaveMsg({ text: `Will save as ${dest.replace(/\.tex$/i, "")}.tex`, ok: true });
      setTimeout(() => setSaveMsg(null), 2500);
      return;
    }
    try {
      await api.latex.rename(src, dest);
      const srcStem = src.replace(/\.tex$/i, "");
      const destStem = dest.replace(/\.tex$/i, "");
      if (selected === src || selected === `${srcStem}.tex`) {
        setSelected(dest);
      }
      if (filename === srcStem || filename === src) {
        setFilename(dest.endsWith(".tex") ? destStem : dest);
      }
      if (currentFolder === src) setCurrentFolder(dest);
      else if (currentFolder.startsWith(src + "/")) {
        setCurrentFolder(dest + currentFolder.slice(src.length));
      }
      setSaveMsg({ text: `Renamed → ${dest}`, ok: true });
      refreshFiles();
      setTimeout(() => setSaveMsg(null), 2500);
    } catch (e: unknown) {
      setSaveMsg({ text: apiErrorMessage(e, "Rename failed"), ok: false });
      setTimeout(() => setSaveMsg(null), 2500);
    }
  }

  async function applyPromptRename(typed: string) {
    if (!prompt || prompt.type !== "rename") return;
    const dest = renameDestination(prompt.src, typed, prompt.fileKind);
    setPrompt(null);
    if (!dest || dest === prompt.src) return;
    await handleRenamePath(prompt.src, dest);
  }

  /** Open a project folder: show its main .tex and compile it straight away. */
  async function openProject(folder: string, list: { name: string }[] = files) {
    setCurrentFolder(folder);
    setViewAsset(null);
    setSaveMsg(null);
    clearPdfUrl();
    clearDiags();
    try { localStorage.setItem("yggdrasil:latex-last-project", folder); } catch { /* optional */ }
    const main = findMainTex(folder, list);
    if (!main) {
      setSelected("");
      setFilename("");
      setSource("", { recordHistory: false });
      setDirty(false);
      setSaveMsg({ text: `No .tex file in "${folder}" yet`, ok: false });
      return;
    }
    const stem = main.replace(/\.tex$/i, "");
    try {
      const r = await api.latex.getFile(stem);
      setFilename(stem);
      setSelected(main);
      setSource(r.source, { recordHistory: false });
      setDirty(false);
      await handleCompile({ source: r.source, name: stem });
    } catch {
      setSaveMsg({ text: `Could not open ${main}`, ok: false });
    }
  }

  /** Re-list the vault and open the given project (used after an upload / zip import). */
  async function refreshAndOpenProject(folder: string) {
    try {
      const l = await api.latex.listFiles();
      const fs = (l.files ?? []).filter((f) => !f.name.startsWith("_"));
      setFolders((l.folders ?? []).filter((x) => !x.startsWith("_")));
      setFiles(fs);
      setAssets((l.assets ?? []).filter((f) => !f.name.startsWith("_")));
      await openProject(folder, fs);
    } catch {
      refreshFiles();
    }
  }

  function handleOpenFolder(folder: string) {
    const isProject = folder !== "" && !folder.includes("/");
    if (isProject && !(folder === currentFolder && selected.startsWith(folder + "/"))) {
      void openProject(folder);
      return;
    }
    setCurrentFolder(folder);
    if (folder === "" || !selected.startsWith(folder + "/")) setSelected("");
    setSaveMsg(null);
  }

  function handleNewFile() {
    setPrompt({ type: "file" });
  }

  async function createFileFromPrompt(raw: string) {
    setPrompt(null);
    const stem = raw.trim().replace(/\.tex$/i, "").replace(/^\/+|\/+$/g, "");
    if (!stem) return;
    const rel = currentFolder ? `${currentFolder}/${stem}` : stem;
    const destName = `${rel}.tex`;
    if (files.some((f) => f.name === destName || f.name === rel)) {
      if (!window.confirm(`${destName} already exists. Open it instead?`)) return;
      await handleSelectFile(destName);
      return;
    }
    if (dirty && !window.confirm("Create a new file? Unsaved editor changes will be lost.")) {
      return;
    }
    try {
      await api.latex.save(rel, NEW_FILE_SOURCE);
      if (viewMode === "pdf") changeViewMode("split");
      setFilename(rel);
      setSelected(destName);
      setSource(NEW_FILE_SOURCE, { recordHistory: false });
      setDirty(false);
      setSaveMsg({ text: `Created ${destName}`, ok: true });
      clearPdfUrl();
      clearDiags();
      refreshFiles();
      setTimeout(() => setSaveMsg(null), 2500);
    } catch (e: unknown) {
      setSaveMsg({ text: apiErrorMessage(e, "Could not create file"), ok: false });
      setTimeout(() => setSaveMsg(null), 2500);
    }
  }

  async function handleUploadFiles() {
    fileInputRef.current?.click();
  }

  async function handleUploadFolder() {
    const el = folderInputRef.current;
    if (!el) return;
    // Set the directory flags right before opening the picker; React does not
    // reliably forward these non-standard attributes, which left only file selection.
    const dirEl = el as HTMLInputElement & { webkitdirectory?: boolean; directory?: boolean };
    dirEl.webkitdirectory = true;
    dirEl.directory = true;
    el.setAttribute("webkitdirectory", "");
    el.setAttribute("directory", "");
    el.removeAttribute("accept");
    el.click();
  }

  /** Import a project .zip (e.g. Overleaf "Download source") as its own project folder. */
  async function importZipFile(file: File) {
    setSaveMsg({ text: `Importing ${file.name}…`, ok: true });
    try {
      const r = await api.latex.importZip(file.name, await fileToBase64(file));
      await refreshAndOpenProject(r.project);
      const notes = [
        r.renamed.length ? `${r.renamed.length} renamed` : "",
        r.skipped_count ? `${r.skipped_count} unsupported skipped` : "",
      ].filter(Boolean);
      setSaveMsg({
        text: `Imported "${r.project}" (${r.files} files${notes.length ? `, ${notes.join(", ")}` : ""})`,
        ok: true,
      });
      if (r.renamed.length) console.info("Renamed on import:", r.renamed);
      setTimeout(() => setSaveMsg(null), 6000);
    } catch (e: unknown) {
      setSaveMsg({ text: apiErrorMessage(e, `Could not import ${file.name}`), ok: false });
    }
  }

  async function uploadItems(allItems: UploadItem[]) {
    let items = allItems;
    const zips = items.filter((i) => i.relativePath.toLowerCase().endsWith(".zip"));
    if (zips.length > 0) {
      for (const z of zips) await importZipFile(z.file);
      items = items.filter((i) => !i.relativePath.toLowerCase().endsWith(".zip"));
      if (items.length === 0) return;
    }
    if (items.length === 0) {
      setSaveMsg({ text: "No supported files (.tex, .bib, images, …)", ok: false });
      return;
    }

    // Everything uploaded outside a project becomes a project folder of its own,
    // so the root stays a clean list of projects instead of a pile of loose files.
    let baseFolder = currentFolder;
    if (!baseFolder) {
      const clean = items.map((i) => sanitizeRelPath(i.relativePath)).filter(Boolean);
      const hasFolder = clean.some((r) => r.includes("/"));
      if (hasFolder) {
        const top = clean.find((r) => r.includes("/"))!.split("/")[0];
        if (folders.includes(top) && !window.confirm(`Project "${top}" already exists. Merge the upload into it?`)) return;
      } else {
        const firstTex = clean.find((r) => r.toLowerCase().endsWith(".tex"));
        if (firstTex) {
          const stem = firstTex.replace(/\.tex$/i, "");
          let name = stem.replace(/^draft-/, "paper-") || "project";
          let n = 2;
          while (folders.includes(name)) name = `${stem}-${n++}`;
          baseFolder = name;
        }
      }
    }

    let uploaded = 0;
    const failed: string[] = [];
    let projectRoot: string | null = baseFolder ? baseFolder.split("/")[0] : null;

    for (const { file, relativePath } of items) {
      const rel = sanitizeRelPath(relativePath);
      if (!rel || !isAllowedUpload(rel)) continue;

      const targetRel = baseFolder ? `${baseFolder}/${rel}` : rel;
      const lower = rel.toLowerCase();
      const isText = TEXT_UPLOAD_EXTS.some((ext) => lower.endsWith(ext));

      if (!projectRoot && rel.includes("/")) projectRoot = rel.split("/")[0];

      try {
        if (isText && lower.endsWith(".tex")) {
          const source = await file.text();
          await api.latex.save(targetRel.replace(/\.tex$/i, ""), source);
        } else if (isText) {
          const source = await file.text();
          const b64 = btoa(unescape(encodeURIComponent(source)));
          await api.latex.uploadAsset(targetRel, b64);
        } else {
          const b64 = await fileToBase64(file);
          await api.latex.uploadAsset(targetRel, b64);
        }
        uploaded += 1;
      } catch {
        // Keep going: one bad file shouldn't abort the rest of the project.
        failed.push(rel);
      }
    }

    if (projectRoot) await refreshAndOpenProject(projectRoot);
    else refreshFiles();
    setSaveMsg({
      text:
        (uploaded === 1 ? `Uploaded ${uploaded} file` : `Uploaded ${uploaded} files`) +
        (projectRoot ? ` into "${projectRoot}"` : "") +
        (failed.length ? ` — ${failed.length} failed (${failed.slice(0, 3).join(", ")}${failed.length > 3 ? ", …" : ""})` : ""),
      ok: failed.length === 0,
    });
  }

  async function handleNewFolder() {
    setPrompt({ type: "folder" });
  }

  async function createFolderFromPrompt(trimmed: string) {
    setPrompt(null);
    if (!trimmed) return;
    const cleaned = trimmed.replace(/^\/+|\/+$/g, "");
    if (!cleaned) return;
    const folderPath = currentFolder ? `${currentFolder}/${cleaned}` : cleaned;
    try {
      await api.latex.createFolder(folderPath);
      setSaveMsg({ text: `Created ${folderPath}`, ok: true });
      refreshFiles();
    } catch (e: unknown) {
      setSaveMsg({ text: apiErrorMessage(e, "Folder creation failed"), ok: false });
    }
  }

  async function handleDroppedFiles(dataTransfer: DataTransfer) {
    const items = await collectDataTransferFiles(dataTransfer);
    await uploadItems(items);
  }

  async function onUploadFile(event: React.ChangeEvent<HTMLInputElement>) {
    if (!event.target.files?.length) return;
    await uploadItems(fileListToUploadItems(event.target.files));
    event.target.value = "";
  }

  async function onUploadFolder(event: React.ChangeEvent<HTMLInputElement>) {
    if (!event.target.files?.length) return;
    await uploadItems(fileListToUploadItems(event.target.files));
    event.target.value = "";
  }

  const projectMeta: Record<string, { main: string | null; count: number }> = {};
  for (const folder of folders.filter((f) => !f.includes("/"))) {
    const main = findMainTex(folder, files);
    const count = files.filter((f) => f.name.startsWith(folder + "/")).length + assets.filter((a) => a.name.startsWith(folder + "/")).length;
    projectMeta[folder] = { main: main ? main.slice(folder.length + 1) : null, count };
  }
  const filteredFiles = visibleFiles.filter((f) => f.name.toLowerCase().includes(searchTerm.toLowerCase()));
  const filteredAssets = visibleAssets.filter((f) => f.name.toLowerCase().includes(searchTerm.toLowerCase()));
  const filteredFolders = visibleFolders.filter((folder) => folder.toLowerCase().includes(searchTerm.toLowerCase()));

  const menuBar = (
      <LatexMenuBar
        filename={filename}
        renaming={renaming}
        onStartRename={startRename}
        onFilenameChange={setFilename}
        onCommitRename={commitInlineRename}
        onCancelRename={cancelInlineRename}
        dirty={dirty}
        saveMsg={saveMsg}
        compiling={compiling}
        saving={saving}
        viewMode={viewMode}
        inkDock={inkDock}
        onInkDock={setInkDock}
        filesCollapsed={filesCollapsed}
        canDelete={
          Boolean(selected) ||
          files.some(
            (f) =>
              f.name === filename.trim() ||
              f.name === `${filename.trim().replace(/\.tex$/i, "")}.tex`
          )
        }
        canDownloadPdf={Boolean(pdfUrl)}
        canDownloadSource={Boolean(filename.trim() || selected)}
        templates={availableTemplates.map((t) => ({ id: t.id, label: t.label }))}
        onCompile={saveAndCompile}
        onSave={saveAndCompile}
        onNewFile={handleNewFile}
        onNewFolder={handleNewFolder}
        onUploadFiles={() => fileInputRef.current?.click()}
        onUploadFolder={handleUploadFolder}
        onDownloadPdf={handleDownloadPdf}
        onDownloadSource={handleDownloadSource}
        onDelete={handleDeleteSelected}
        onUndo={() => runTool("undo")}
        onRedo={() => runTool("redo")}
        onCut={() => void handleClipboard("cut")}
        onCopy={() => void handleClipboard("copy")}
        onPaste={() => void handleClipboard("paste")}
        onTool={runTool}
        onViewMode={changeViewMode}
        onToggleFiles={() => setFilesOpen(filesCollapsed)}
        onTemplate={(id) => {
          const tpl = availableTemplates.find((t) => t.id === id);
          if (tpl) applyTemplate(tpl);
        }}
        onManageTemplates={() => setTemplateManagerOpen(true)}
        onHistoryRefresh={refreshHistory}
        onHistorySync={syncHistory}
        historyStatus={historyStatus}
        historyBusy={historyBusy}
        historyMsg={historyMsg}
        onShare={() => setShareOpen(true)}
        sideOpen={sideOpen}
        problemCount={problemCount}
        onToggleSide={toggleSide}
      />
  );

  const sidebar = (
    <WorkspaceSidebar
      files={filteredFiles}
      assets={filteredAssets}
      folders={filteredFolders}
      selected={selected}
      currentFolder={currentFolder}
      groupRoot
      projectMeta={projectMeta}
      mainFile={currentFolder ? findMainTex(currentFolder.split("/")[0], files) ?? "" : ""}
      onSelect={handleSelectFile}
      onOpenFolder={handleOpenFolder}
      onDelete={handleDelete}
      onDeleteFolder={handleDeleteFolder}
      onDeleteAsset={handleDeleteAsset}
      onSelectAsset={handleSelectAsset}
      selectedAsset={viewAsset ?? ""}
      onRequestRename={requestTreeRename}
      onNew={handleNewFile}
      onNewFolder={handleNewFolder}
      onUploadFiles={handleUploadFiles}
      onUploadFolder={handleUploadFolder}
      onDropFiles={handleDroppedFiles}
      onMoveIntoFolder={handleMoveIntoFolder}
      searchTerm={searchTerm}
      onSearchChange={setSearchTerm}
      onCollapse={() => setFilesOpen(false)}
    />
  );

  return (
    <>
      <LatexShareModal open={shareOpen} onClose={() => setShareOpen(false)} />
      <LatexFigurePicker
        open={figureOpen}
        filename={filename}
        assets={assets}
        onClose={() => setFigureOpen(false)}
        onInsert={insertFigures}
        onUpload={() => {
          const top = filename.includes("/") ? filename.split("/")[0] : "";
          if (top) setCurrentFolder(top);
          fileInputRef.current?.click();
        }}
      />
      {notesOpen && (
        <NotesImportPicker
          project={filename.includes("/") ? filename.split("/")[0] : ""}
          onClose={() => setNotesOpen(false)}
          onInsert={insertNotes}
        />
      )}
      {citeOpen && (
        <CitePicker
          project={filename.includes("/") ? filename.split("/")[0] : ""}
          onClose={() => setCiteOpen(false)}
          onInsert={insertCitation}
        />
      )}
      <LatexPromptModal
        open={Boolean(prompt)}
        title={
          prompt?.type === "file"
            ? "New file"
            : prompt?.type === "rename"
              ? "Rename"
              : "New folder"
        }
        label={
          prompt?.type === "file"
            ? `File name${currentFolder ? ` (in ${currentFolder}/)` : ""}`
            : prompt?.type === "rename"
              ? "New name"
              : "Folder name"
        }
        initial={
          prompt?.type === "file"
            ? uniqueDraftName()
            : prompt?.type === "rename"
              ? prompt.src.split("/").pop() || prompt.src
              : ""
        }
        confirmLabel={prompt?.type === "rename" ? "Rename" : "Create"}
        onClose={() => setPrompt(null)}
        onConfirm={(v) => {
          if (prompt?.type === "file") void createFileFromPrompt(v);
          else if (prompt?.type === "rename") void applyPromptRename(v);
          else void createFolderFromPrompt(v);
        }}
      />

      {templateManagerOpen && (
        <div className="latex-template-modal-backdrop" onClick={() => setTemplateManagerOpen(false)}>
          <div className="card latex-template-modal" onClick={(event) => event.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>Manage templates</h2>
            <div className="muted" style={{ marginBottom: 12 }}>
              Hide built-in templates that do not compile, or save your own source for later use.
            </div>
            <div className="latex-template-list">
              {LATEX_TEMPLATES.map((tpl) => {
                const hidden = templateSettings.hidden.includes(tpl.id);
                const isDefault = tpl.id === defaultTemplate.id;
                return (
                  <div className="latex-template-row" key={tpl.id}>
                    <span>{tpl.label}</span>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <button type="button" className="btn" disabled={isDefault || hidden} onClick={() => setDefaultTemplate(tpl.id)}>
                        {isDefault ? "Default" : "Make default"}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={isDefault}
                        onClick={() => {
                          if (hidden) {
                            restoreTemplate(tpl.id);
                          } else if (window.confirm(`Delete the ${tpl.label} template? You can restore it later.`)) {
                            hideTemplate(tpl.id);
                          }
                        }}
                      >
                        {hidden ? "Restore" : "Delete"}
                      </button>
                    </div>
                  </div>
                );
              })}
              {templateSettings.custom.map((tpl) => (
                <div className="latex-template-row" key={tpl.id}>
                  <span>{tpl.label} <span className="muted mono">custom</span></span>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" className="btn" disabled={tpl.id === defaultTemplate.id} onClick={() => setDefaultTemplate(tpl.id)}>
                      {tpl.id === defaultTemplate.id ? "Default" : "Make default"}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={tpl.id === defaultTemplate.id}
                      onClick={() => persistTemplateSettings({
                        ...templateSettings,
                        custom: templateSettings.custom.filter((item) => item.id !== tpl.id),
                      })}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="latex-template-form">
              <div className="slot-label">Add custom template</div>
              <input value={customTemplateLabel} onChange={(event) => setCustomTemplateLabel(event.target.value)} placeholder="Template name" />
              <input value={customTemplateFilename} onChange={(event) => setCustomTemplateFilename(event.target.value)} placeholder="Default filename (optional)" />
              <textarea
                value={customTemplateSource}
                onChange={(event) => setCustomTemplateSource(event.target.value)}
                placeholder="Paste your complete .tex source here"
                rows={8}
                className="mono"
              />
              <div style={{ display: "flex", gap: 8 }}>
                <button type="button" className="btn btn-primary" disabled={!customTemplateLabel.trim() || !customTemplateSource.trim()} onClick={addCustomTemplate}>
                  Add template
                </button>
                <button type="button" className="btn" onClick={() => setTemplateManagerOpen(false)}>Close</button>
              </div>
            </div>
          </div>
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,.tex,.bib,.txt,.png,.jpg,.jpeg,.pdf,.eps,.svg,.gif,.sty,.cls,.bst,.csv,.bbl"
        multiple
        style={{ display: "none" }}
        onChange={onUploadFile}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={onUploadFolder}
      />

      <WorkspaceLayout
        panelGroupId="latex"
        variant="cards"
        footer={<LatexStatusBar compiling={compiling} compiled={compiled} dirty={dirty} diagnostics={diagnostics} lineCol={lineCol} />}
        menuBar={menuBar}
        sidebar={sidebar}
        sidebarCollapsed={filesCollapsed}
        onShowSidebar={() => setFilesOpen(true)}
        sidebarSize={{ default: 22, min: 16, max: 40 }}
      >
        {inkDock && (
          <>
            <Panel id="latex-ink" defaultSize={String(viewMode === "split" ? (filesCollapsed ? 36 : 28) : viewMode === "pdf" ? (filesCollapsed ? 50 : 40) : (filesCollapsed ? 45 : 38))} minSize="20" className="latex-panel">
              <CanvasView
                embedded
                title="Canvas"
                insertLabel="Insert at cursor"
                insertAllLabel="Insert all blocks"
                onInsert={(latex) => insertInk(latex)}
                onClose={() => setInkDock(false)}
              />
            </Panel>
            <PanelResizeHandle className="latex-resize-handle" />
          </>
        )}
        {editorVisible && (
          <>
            <Panel
              id="latex-editor"
              defaultSize={
                viewMode === "split"
                  ? inkDock ? (filesCollapsed ? "34" : "28") : filesCollapsed ? "55" : "50"
                  : inkDock ? (filesCollapsed ? "55" : "44") : filesCollapsed ? "100" : "82"
              }
              minSize="25"
              className="latex-panel"
            >
              <EditorPane editorHostRef={editorHostRef} lineCol={lineCol} onTool={runTool} />
            </Panel>
            {viewMode === "split" && <PanelResizeHandle className="latex-resize-handle" />}
          </>
        )}

        {viewMode !== "editor" && (
          <Panel
            id="latex-preview"
            defaultSize={
              viewMode === "split"
                ? inkDock ? (filesCollapsed ? "30" : "22") : filesCollapsed ? "45" : "32"
                : inkDock ? (filesCollapsed ? "50" : "38") : filesCollapsed ? "100" : "82"
            }
            minSize="25"
            className="latex-panel"
          >
            {viewAsset ? (
              <LatexAssetViewer
                path={viewAsset}
                onClose={() => setViewAsset(null)}
                onInsert={(p) => insertFigures([figureRelPath(p)])}
              />
            ) : (
            <PreviewPane
              pdfUrl={pdfUrl}
              pdfName={filename.trim() || selected || "document"}
              compiling={compiling}
              pdfOnly={viewMode === "pdf"}
              onShowEditor={() => changeViewMode("split")}
              onPick={(p) => void handlePdfPick(p)}
            />
            )}
          </Panel>
        )}

        {sideOpen && (
          <>
            <PanelResizeHandle className="latex-resize-handle" />
            <Panel id="latex-side" defaultSize="24" minSize="16" className="latex-panel">
              <LatexSidePanel
                tab={sideTab}
                onTab={setSideTab}
                onCollapse={closeSide}
                diagnostics={diagnostics}
                log={compileLog}
                compiling={compiling}
                compiled={compiled}
                mainFile={mainFile}
                onJump={jumpTo}
                filename={filename}
                getSource={getSource}
                onRestore={(text) => {
                  setSource(text);
                  setDirty(true);
                }}
                historyTick={historyTick}
              />
            </Panel>
          </>
        )}
      </WorkspaceLayout>
    </>
  );
}
