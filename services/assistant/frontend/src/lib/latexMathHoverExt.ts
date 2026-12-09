import { hoverTooltip, EditorView, type Tooltip } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import katex from "katex";

/**
 * Overleaf-style math preview: hover over an equation or symbol in the source and a
 * small floating window shows how it looks, without compiling the whole document.
 */

interface MathRegion { from: number; to: number; tex: string; display: boolean }

const MATH_ENVS = ["equation", "equation*", "align", "align*", "alignat", "alignat*", "gather", "gather*", "multline", "multline*", "eqnarray", "eqnarray*", "math", "displaymath"];
const ENV_MAP: Record<string, string> = { align: "aligned", "align*": "aligned", alignat: "aligned", "alignat*": "aligned", eqnarray: "aligned", "eqnarray*": "aligned", gather: "gathered", "gather*": "gathered", multline: "gathered", "multline*": "gathered" };

/** Math regions of the text block around a position (stops at blank lines). */
function mathRegions(text: string, base: number): MathRegion[] {
  const out: MathRegion[] = [];
  const n = text.length;
  let i = 0;
  const lineEnd = (k: number) => { const e = text.indexOf("\n", k); return e < 0 ? n : e; };
  while (i < n) {
    const c = text[i];
    if (c === "%") { i = lineEnd(i); continue; }
    if (c === "\\") {
      const next = text[i + 1];
      if (next === "(" || next === "[") {
        const close = next === "(" ? "\\)" : "\\]";
        const e = text.indexOf(close, i + 2);
        if (e < 0) { i += 2; continue; }
        out.push({ from: i, to: e + 2, tex: text.slice(i + 2, e), display: next === "[" });
        i = e + 2;
        continue;
      }
      const m = /^\\begin\{([a-zA-Z*]+)\}/.exec(text.slice(i, i + 40));
      if (m && MATH_ENVS.includes(m[1])) {
        const endTag = `\\end{${m[1]}}`;
        const e = text.indexOf(endTag, i + m[0].length);
        if (e < 0) { i += m[0].length; continue; }
        const inner = text.slice(i + m[0].length, e);
        const env = ENV_MAP[m[1]];
        out.push({ from: i, to: e + endTag.length, tex: env ? `\\begin{${env}}${inner}\\end{${env}}` : inner, display: m[1] !== "math" });
        i = e + endTag.length;
        continue;
      }
      i += 2; // skip escaped char such as \$ or \%
      continue;
    }
    if (c === "$") {
      const dbl = text[i + 1] === "$";
      const open = dbl ? 2 : 1;
      let j = i + open;
      let found = -1;
      while (j < n) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === "%") { j = lineEnd(j); continue; }
        if (text[j] === "$" && (!dbl || text[j + 1] === "$")) { found = j; break; }
        j++;
      }
      if (found < 0 || found - i > 2000) { i += open; continue; }
      out.push({ from: i, to: found + open, tex: text.slice(i + open, found), display: dbl });
      i = found + open;
      continue;
    }
    i++;
  }
  return out.map((r) => ({ ...r, from: r.from + base, to: r.to + base }));
}

/** Balanced {...} group starting at text[i] === "{"; returns [body, indexAfter] or null. */
function group(text: string, i: number): [string, number] | null {
  if (text[i] !== "{") return null;
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (ch === "\\") { j++; continue; }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return [text.slice(i + 1, j), j + 1];
  }
  return null;
}

/** \newcommand / \renewcommand / \def / \DeclareMathOperator from the document, so the preview knows the user's macros. */
function userMacros(doc: string): Record<string, string> {
  const macros: Record<string, string> = {};
  const re = /\\(?:re)?newcommand\*?\s*\{?\s*(\\[a-zA-Z]+)\s*\}?\s*(?:\[(\d)\])?\s*(?:\[[^\]]*\])?\s*(?=\{)|\\def\s*(\\[a-zA-Z]+)\s*(?=\{)|\\DeclareMathOperator\*?\s*\{(\\[a-zA-Z]+)\}\s*(?=\{)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(doc))) {
    const g = group(doc, re.lastIndex);
    if (!g) continue;
    if (m[4]) macros[m[4]] = `\\operatorname{${g[0]}}`;
    else macros[m[1] || m[3]] = g[0];
    re.lastIndex = g[1];
  }
  return macros;
}

function render(region: MathRegion, doc: string): HTMLElement {
  const dom = document.createElement("div");
  dom.className = "cm-math-tip";
  const tex = region.tex.replace(/\\label\{[^}]*\}/g, "").replace(/\\nonumber/g, "").trim();
  if (!tex) { dom.textContent = "(empty)"; return dom; }
  try {
    dom.innerHTML = katex.renderToString(tex, {
      displayMode: true,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      errorColor: "#e5a05a",
      macros: { ...userMacros(doc) },
      maxExpand: 1000,
    });
  } catch {
    dom.textContent = tex;
  }
  return dom;
}

export const latexMathHover: Extension = [
  hoverTooltip(
    (view, pos): Tooltip | null => {
      const { doc } = view.state;
      const line = doc.lineAt(pos);
      // block = consecutive non-blank lines around the cursor (max 60 lines each way)
      let a = line.number, b = line.number;
      while (a > 1 && line.number - a < 60 && doc.line(a - 1).text.trim() !== "") a--;
      while (b < doc.lines && b - line.number < 60 && doc.line(b + 1).text.trim() !== "") b++;
      const from = doc.line(a).from, to = doc.line(b).to;
      const region = mathRegions(doc.sliceString(from, to), from).find((r) => pos >= r.from && pos <= r.to);
      if (!region) return null;
      return {
        pos: region.from,
        end: region.to,
        above: true,
        arrow: false,
        create: () => ({ dom: render(region, doc.toString()) }),
      };
    },
    { hoverTime: 220, hideOnChange: true }
  ),
  EditorView.baseTheme({
    ".cm-tooltip.cm-tooltip-hover": { border: "none", background: "transparent" },
  }),
];
