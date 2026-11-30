"""
latex_service.py — Yggdrasil LaTeX compile + vault-storage service.

Routes:
  POST   /compile                 compile LaTeX (project-aware when under a folder)
  POST   /save                    write .tex to /vault/70-LaTeX/{path}.tex
  POST   /folders                 create a folder under 70-LaTeX/
  DELETE /folders/{path}          delete a folder (recursive)
  GET    /files                   list .tex files, assets, and folders
  GET    /files/{filename}        read a saved .tex file's source
  DELETE /files/{filename}        delete a .tex file
  POST   /assets                  write a binary asset (png/pdf/bib/…) via base64
  POST   /import-zip              extract an uploaded project .zip into its own folder
  GET    /assets/{path}           serve an asset (image/pdf/text) for in-app preview
  DELETE /assets/{path}           delete a non-.tex asset
  GET    /zip/{path}              zip a project folder or single .tex (base64)
  POST   /rename                  move/rename a file or folder under 70-LaTeX/

This service only ever touches /vault/70-LaTeX/.
"""

import asyncio
import base64
import gzip
import io
import json
import os
import re
import shutil
import tempfile
import time
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

VAULT = Path(os.environ.get("VAULT_PATH", "/vault"))
LATEX_DIR = VAULT / "70-LaTeX"
WORK_DIR = Path("/tmp/latex-build")
COMPILE_TIMEOUT = 120  # seconds
BUNDLED_SUPPORT_DIR = Path(__file__).resolve().parent

# Asset extensions that may live alongside a main.tex (images, bib, chapters as .tex are separate).
ASSET_EXTS = {
    ".png", ".jpg", ".jpeg", ".pdf", ".eps", ".svg",
    ".bib", ".bst", ".cls", ".sty", ".txt", ".csv", ".dat",
    # Common in real-world / Overleaf projects
    ".bbl", ".clo", ".def", ".cfg", ".ist", ".gif", ".tif", ".tiff",
    ".tikz", ".pgf", ".otf", ".ttf", ".md", ".json",
}

app = FastAPI(title="Yggdrasil LaTeX Service")

# Letters, digits, dot, underscore, dash, space — blocks path traversal ("/", "..").
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._ -]+$")


def safe_rel_path(path_value: str) -> str:
    """Validate a relative path and reject traversal / invalid segments."""
    name = path_value.strip().strip("/")
    if not name or name in (".", ".."):
        raise HTTPException(status_code=400, detail="Invalid path")

    parts = []
    for part in name.split("/"):
        part = part.strip()
        if part in ("", ".", "..") or not SAFE_NAME_RE.match(part):
            raise HTTPException(status_code=400, detail="Invalid path")
        parts.append(part)

    return "/".join(parts)


def safe_stem(filename: str) -> str:
    """Validate a filename and strip a trailing .tex, returning a bare stem."""
    name = safe_rel_path(filename)
    if name.endswith(".tex"):
        name = name[: -len(".tex")]
    if not name:
        raise HTTPException(status_code=400, detail="Invalid filename")
    return name


def under_latex(rel: str) -> Path:
    """Resolve a relative path under LATEX_DIR, rejecting escapes."""
    target = (LATEX_DIR / rel).resolve()
    root = LATEX_DIR.resolve()
    if target != root and root not in target.parents:
        raise HTTPException(status_code=400, detail="Path escapes LaTeX directory")
    return target


# Optional per-document engine selection via a magic comment near the top:
#   % !TEX program = lualatex
_TEX_PROGRAM_RE = re.compile(
    r"^\s*%+\s*!TE?X\s+(?:TS-)?program\s*=\s*([A-Za-z]+)", re.IGNORECASE | re.MULTILINE
)
_ENGINE_FLAGS = {
    "pdflatex": "-pdf",
    "lualatex": "-pdflua",
    "luatex": "-pdflua",
    "xelatex": "-pdfxe",
    "xetex": "-pdfxe",
}


def latexmk_engine_flag(source: str) -> str:
    match = _TEX_PROGRAM_RE.search(source)
    if match:
        return _ENGINE_FLAGS.get(match.group(1).lower(), "-pdf")
    return "-pdf"


_MISSING_TEX_RE = re.compile(
    r"File [`']([^`']+)[`'] not found",
    re.IGNORECASE,
)
_MISSING_FONT_RE = re.compile(r"I can't find file [`']([^`']+)[`']", re.IGNORECASE)
_STY_TO_PKG = {
    "epsf.sty": "epsf",
    "graphicx.sty": "graphics",
    "graphics.sty": "graphics",
    "color.sty": "graphics",
    "trig.sty": "graphics",
    "xcolor.sty": "xcolor",
    "hyperref.sty": "hyperref",
    "natbib.sty": "natbib",
    "booktabs.sty": "booktabs",
    "url.sty": "url",
    "amsmath.sty": "amsmath",
    "amssymb.sty": "amsfonts",
    "fontawesome5.sty": "fontawesome5",
    "tikzposter.cls": "tikzposter",
    "beamerposter.sty": "beamerposter",
    "pgfplots.sty": "pgfplots",
    "lipsum.sty": "lipsum",
    "phvr": "helvet",
    "phvb": "helvet",
    "phvbo": "helvet",
    "phvro": "helvet",
}


# Helper programs (not .sty files) that latexmk calls; "sh: biber: command not found" -> install the TeX Live package.
_MISSING_PROGRAM_RE = re.compile(r"(?:^|\s)(biber|makeindex|bibtex8|upmendex)\s*:\s*(?:command )?not found", re.MULTILINE)


def packages_from_log(log: str) -> list[str]:
    names = list(dict.fromkeys(_MISSING_PROGRAM_RE.findall(log)))
    missing = _MISSING_TEX_RE.findall(log) + _MISSING_FONT_RE.findall(log)
    for fname in missing:
        key = Path(fname).stem.lower()
        names.append(_STY_TO_PKG.get(key, key))
    return list(dict.fromkeys(names))


TLMGR_NOTES: list[str] = []  # tlmgr output of the current request, appended to the compile log on failure


_BIBLATEX_USE_RE = re.compile(r"\\usepackage\s*(?:\[([^\]]*)\])?\s*\{biblatex\}")


def force_bibtex_backend(source: str) -> str | None:
    """Rewrite \\usepackage[...]{biblatex} to use backend=bibtex (for machines without biber).

    Returns None when the source has no biblatex or already uses the bibtex backend.
    """
    def repl(m: re.Match) -> str:
        opts = m.group(1)
        if opts is None:
            opts = "backend=bibtex"
        elif re.search(r"backend\s*=", opts):
            opts = re.sub(r"backend\s*=\s*\w+", "backend=bibtex", opts)
        else:
            opts = opts.rstrip() + ",backend=bibtex" if opts.strip() else "backend=bibtex"
        return "\\usepackage[" + opts + "]{biblatex}"

    new = _BIBLATEX_USE_RE.sub(repl, source, count=1)
    return None if new == source else new


async def tlmgr_install(packages: list[str]) -> list[str]:
    tlmgr = shutil.which("tlmgr")
    if not tlmgr:
        TLMGR_NOTES.append("tlmgr not found on PATH; cannot install missing packages automatically")
    if not tlmgr or not packages:
        return []
    installed: list[str] = []
    for pkg in packages:
        proc = await asyncio.create_subprocess_exec(tlmgr, "install", pkg, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=180)
            TLMGR_NOTES.append(f"$ tlmgr install {pkg}  (exit {proc.returncode})\n" + out.decode(errors="replace")[-600:])
        except asyncio.TimeoutError:
            TLMGR_NOTES.append(f"$ tlmgr install {pkg}  timed out after 180s")
            proc.kill()
            await proc.wait()
            continue
        if proc.returncode != 0:
            init = await asyncio.create_subprocess_exec(tlmgr, "init-usertree", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
            await asyncio.wait_for(init.communicate(), timeout=120)
            proc = await asyncio.create_subprocess_exec(tlmgr, "--usermode", "install", pkg, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
            try:
                await asyncio.wait_for(proc.communicate(), timeout=180)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                continue
        if proc.returncode == 0:
            installed.append(pkg)
    return installed


# ── Fast engine: Tectonic (single binary, no TeX Live needed) ────────────────
# Used first for ordinary documents; anything that needs a full TeX distribution
# (biber, shell-escape tools, LuaTeX) or that Tectonic fails to build is retried
# with latexmk exactly as before. YGG_LATEX_ENGINE = auto (default) | tectonic | latexmk.
_FULL_TEX_PACKAGES = {
    "minted", "pythontex", "gnuplottex", "svg", "luacode", "shellesc", "asymptote", "sagetex",
}
_WRITE18_RE = re.compile(r"\\(?:immediate\s*)?write18|\\directlua|\\luaexec")
_USEPKG_RE = re.compile(r"\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}")


def needs_full_tex(source: str) -> bool:
    """True when the document relies on tools Tectonic does not provide."""
    if _WRITE18_RE.search(source):
        return True
    for m in _USEPKG_RE.finditer(source):
        opts = m.group(1) or ""
        pkgs = [p.strip() for p in m.group(2).split(",")]
        if any(p in _FULL_TEX_PACKAGES for p in pkgs):
            return True
        if "biblatex" in pkgs and not re.search(r"backend\s*=\s*bibtex", opts):
            return True  # biblatex defaults to biber, which Tectonic cannot run
    return False


def tectonic_binary() -> str | None:
    return os.environ.get("YGG_TECTONIC") or shutil.which("tectonic")


TECTONIC_TIMEOUT = int(os.environ.get("YGG_TECTONIC_TIMEOUT", "75"))  # seconds; cold runs download packages
_TECTONIC_BACKOFF_S = 1800
_tectonic_disabled_until = 0.0
_NETWORK_FAIL_RE = re.compile(r"download|network|connect|resolve|timed out|dns|certificate", re.IGNORECASE)


def _tectonic_backoff() -> None:
    """Tectonic can't reach its package bundle (offline / blocked): skip it for a while."""
    global _tectonic_disabled_until
    _tectonic_disabled_until = time.monotonic() + _TECTONIC_BACKOFF_S


def should_try_tectonic(source: str, engine_flag: str) -> bool:
    mode = os.environ.get("YGG_LATEX_ENGINE", "auto").lower()
    if mode == "latexmk" or not tectonic_binary():
        return False
    if mode == "auto" and time.monotonic() < _tectonic_disabled_until:
        return False
    if mode == "tectonic":
        return True
    return engine_flag in ("-pdf", "-pdfxe") and not needs_full_tex(source)


async def run_tectonic(build_dir: Path, source_name: str, synctex: bool = True) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(
        tectonic_binary(),
        "-X", "compile", source_name,
        "--outdir", str(build_dir),
        "--keep-logs", "--keep-intermediates",
        *(["--synctex"] if synctex else []),
        cwd=str(build_dir),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=TECTONIC_TIMEOUT)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        _tectonic_backoff()  # most likely stuck downloading its bundle
        return 124, "Tectonic exceeded the time limit and was killed."
    out = stdout.decode(errors="replace")
    if synctex and (proc.returncode or 0) != 0 and re.search(r"unexpected argument|unrecognized|--synctex", out[-1500:], re.I) and not (build_dir / source_name).with_suffix(".log").exists():
        return await run_tectonic(build_dir, source_name, synctex=False)  # older tectonic without --synctex
    if (proc.returncode or 0) != 0 and _NETWORK_FAIL_RE.search(out[-2000:]):
        _tectonic_backoff()
    # --keep-logs writes a normal TeX log; prefer it so error parsing is unchanged.
    log_file = (build_dir / source_name).with_suffix(".log")
    if log_file.exists():
        out = log_file.read_text(errors="replace") + "\n" + out
    return proc.returncode or 0, out


def with_companion_packages(missing: list[str]) -> list[str]:
    """biblatex needs the biber program as well; install both in one go."""
    out = list(missing)
    if "biblatex" in out and "biber" not in out:
        out.append("biber")
    return out


# latexmk engine flag -> (latexmk option that sets the command, program). Used to add -synctex=1 so the preview
# can map a click in the PDF back to the .tex line.
_SYNCTEX_CMD = {
    "-pdf": ("-pdflatex", "pdflatex"),
    "-pdfxe": ("-xelatex", "xelatex"),
    "-pdflua": ("-lualatex", "lualatex"),
}


async def run_latexmk(build_dir: Path, source_name: str, engine_flag: str, force: bool = False) -> tuple[int, str]:
    synctex_args: list[str] = []
    if engine_flag in _SYNCTEX_CMD:
        opt, prog = _SYNCTEX_CMD[engine_flag]
        synctex_args = [f"{opt}={prog} -synctex=1 -interaction=nonstopmode -shell-escape %O %S"]
    proc = await asyncio.create_subprocess_exec(
        "latexmk",
        engine_flag,
        *synctex_args,
        *(["-g"] if force else []),  # -g: rerun even though latexmk remembers an earlier failure
        "-interaction=nonstopmode",
        "-shell-escape",  # minted / svg / pythontex / gnuplot call external programs
        f"-output-directory={build_dir}",
        source_name,
        cwd=str(build_dir),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=COMPILE_TIMEOUT)
        return proc.returncode or 0, stdout.decode(errors="replace")
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, "Compilation exceeded the time limit and was killed."


def extract_errors(log: str) -> list[str]:
    lines = log.splitlines()
    errors = []
    for i, line in enumerate(lines):
        if not line.startswith("!"):
            continue
        msg = line.lstrip("!").strip()
        line_no = ""
        for look in lines[i : i + 5]:
            m = re.match(r"^l\.(\d+)", look)
            if m:
                line_no = m.group(1)
                break
        errors.append(f"line {line_no}: {msg}" if line_no else msg)
    return errors


def project_root_for(stem: str) -> Path | None:
    """
    If stem is 'MyPaper/main' or 'MyPaper/chapters/intro', the project root is
    the top-level folder under 70-LaTeX (MyPaper/). Root-level files return None.
    """
    if "/" not in stem:
        return None
    top = stem.split("/", 1)[0]
    root = under_latex(top)
    return root if root.is_dir() else None


class CompileRequest(BaseModel):
    source: str
    filename: str = "draft"
    # Extra files (flat name → base64) copied beside the source for this compile only.
    assets: dict[str, str] = {}


class SaveRequest(BaseModel):
    filename: str
    source: str


class AssetUploadRequest(BaseModel):
    path: str  # relative path under 70-LaTeX, e.g. MyPaper/images/fig1.png
    content_b64: str


class RenameRequest(BaseModel):
    src: str
    dest: str


@app.post("/compile")
async def compile_latex(payload: CompileRequest):
    """
    Compile editor source. If the file lives under a project folder
    (e.g. MyPaper/main.tex), copy that whole folder into the scratch
    workdir first so \\input{chapters/...} and images/ resolve.
    """
    stem = safe_stem(payload.filename)
    job = WORK_DIR / uuid.uuid4().hex
    job.mkdir(parents=True, exist_ok=True)

    try:
        # The desktop bundle ships journal/poster support files next to this
        # service. Put them on the compile job's search path so bundled
        # templates work without requiring a separate TeX installation.
        for support_name in ("aastex", "posters"):
            support_dir = BUNDLED_SUPPORT_DIR / support_name
            if support_dir.is_dir():
                for support_file in support_dir.iterdir():
                    if support_file.is_file():
                        shutil.copy2(support_file, job / support_file.name)

        proj = project_root_for(stem)
        if proj is not None:
            # Mirror the project tree so relative \\input / \\includegraphics work.
            shutil.copytree(proj, job, dirs_exist_ok=True)
            # stem is "MyPaper/main" → write relative "main.tex" inside the copy
            rel_inside = stem.split("/", 1)[1]
            source_path = job / f"{rel_inside}.tex"
            source_path.parent.mkdir(parents=True, exist_ok=True)
        else:
            # Flat file at 70-LaTeX root. Also mirror sibling asset files sitting
            # next to it (bib/cls/bst/sty/images/…) so \bibliography, \includegraphics,
            # and \documentclass{aa}-style custom classes resolve just like they do
            # for a project-folder compile — a multi-file "select files" import that
            # never created a subfolder still needs its companions on the search path.
            for sibling in LATEX_DIR.iterdir():
                if sibling.is_file() and sibling.suffix.lower() in ASSET_EXTS:
                    shutil.copy2(sibling, job / sibling.name)
            bare = stem.split("/")[-1]
            source_path = job / f"{bare}.tex"

        source_path.write_text(payload.source)
        build_dir = source_path.parent

        for asset_name, asset_b64 in (payload.assets or {}).items():
            if not re.fullmatch(r"[A-Za-z0-9_-]+\.(png|jpe?g|pdf)", asset_name):
                continue
            try:
                (build_dir / asset_name).write_bytes(base64.b64decode(asset_b64))
            except Exception:
                continue

        engine_flag = latexmk_engine_flag(payload.source)
        engine_used = "latexmk"
        returncode: int | None = None
        log = ""
        if should_try_tectonic(payload.source, engine_flag):
            t_code, t_log = await run_tectonic(build_dir, source_path.name)
            if t_code == 0 and source_path.with_suffix(".pdf").exists():
                returncode, log, engine_used = t_code, t_log, "tectonic"
            else:
                # Fall back to the full TeX toolchain (biber, extra packages, offline use).
                for stale in build_dir.glob(f"{source_path.stem}.*"):
                    if stale != source_path:
                        stale.unlink(missing_ok=True)
        if returncode is None:
            returncode, log = await run_latexmk(build_dir, source_path.name, engine_flag)
        if returncode == 124:
            return JSONResponse(
                status_code=422,
                content={
                    "log": log,
                    "errors": [f"Compilation timed out after {COMPILE_TIMEOUT}s"],
                },
            )

        # TinyTeX is minimal. If a paper needs epsf.sty (or similar), install
        # the TeX Live package and retry instead of leaving a dead compile.
        attempted: set[str] = set()
        TLMGR_NOTES.clear()
        for _ in range(3 if engine_used == "latexmk" else 0):
            missing = [p for p in with_companion_packages(packages_from_log(log)) if p not in attempted]
            if not missing:
                break
            attempted.update(missing)
            installed = await tlmgr_install(missing)
            if not installed:
                break
            returncode, log = await run_latexmk(build_dir, source_path.name, engine_flag, force=True)
            if returncode == 0:
                break

        notice = None
        if returncode != 0 and engine_used == "latexmk" and _MISSING_PROGRAM_RE.search(log) and "biber" in log:
            # biber cannot be installed (e.g. a root-owned system TeX Live): use biblatex's bibtex backend instead.
            alt = force_bibtex_backend(source_path.read_text(encoding="utf-8", errors="replace"))
            if alt is not None:
                source_path.write_text(alt, encoding="utf-8")
                # Drop everything from the biber run (.bcf, .aux, latexmk's .fdb_latexmk, ...) or latexmk keeps using biber.
                for stale in build_dir.glob(f"{source_path.stem}.*"):
                    if stale != source_path:
                        stale.unlink(missing_ok=True)
                returncode, log = await run_latexmk(build_dir, source_path.name, engine_flag, force=True)
                if returncode == 0:
                    notice = "biber is not installed; compiled with biblatex backend=bibtex instead (some biblatex features may differ)."

        pdf_path = source_path.with_suffix(".pdf")
        if returncode != 0 or not pdf_path.exists():
            errors = extract_errors(log) or ["Compilation failed — see log for details"]
            if TLMGR_NOTES:
                log += "\n\n--- automatic package install (tlmgr) ---\n" + "\n".join(TLMGR_NOTES)
            return JSONResponse(status_code=422, content={"log": log, "errors": errors, "engine": engine_used})

        pdf_b64 = base64.b64encode(pdf_path.read_bytes()).decode("ascii")
        result = {"pdf_b64": pdf_b64, "log": log, "errors": [], "engine": engine_used}
        try:
            sid = save_synctex(source_path, job, stem)
            if sid:
                result["synctex_id"] = sid
        except Exception:  # source mapping is a bonus; never fail a compile over it
            pass
        if notice:
            result["notice"] = notice
        return result
    finally:
        shutil.rmtree(job, ignore_errors=True)


# ── SyncTeX: click / select in the PDF -> the .tex file and line ────────────────
SYNCTEX_DIR = WORK_DIR / "_synctex"
SYNCTEX_KEEP = 6  # most recent compiles kept for lookups
_SYNCTEX_CACHE: dict[str, dict] = {}


def save_synctex(source_path: Path, job: Path, stem: str) -> str | None:
    """Keep the compile's .synctex(.gz) after the job dir is deleted, with what is needed to name files."""
    found = None
    for suffix in (".synctex.gz", ".synctex"):
        cand = source_path.with_name(source_path.stem + suffix)
        if cand.exists():
            found = cand
            break
    if found is None:
        return None
    SYNCTEX_DIR.mkdir(parents=True, exist_ok=True)
    sid = uuid.uuid4().hex[:16]
    dest = SYNCTEX_DIR / f"{sid}{'.synctex.gz' if found.name.endswith('.gz') else '.synctex'}"
    shutil.copy2(found, dest)
    top = stem.split("/", 1)[0] if "/" in stem else ""
    meta = {"job": str(job), "build": str(source_path.parent), "top": top}
    (SYNCTEX_DIR / f"{sid}.json").write_text(json.dumps(meta))
    # prune old ones
    metas = sorted(SYNCTEX_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in metas[SYNCTEX_KEEP:]:
        for f in SYNCTEX_DIR.glob(old.stem + ".*"):
            f.unlink(missing_ok=True)
        _SYNCTEX_CACHE.pop(old.stem, None)
    return sid


_NODE_RE = re.compile(
    r"^([\[(hvkgx$])(\d+),(-?\d+)(?:,-?\d+)?:(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?"
)


def parse_synctex(path: Path) -> dict:
    """Parse a .synctex(.gz) into {inputs, unit, mag, xoff, yoff, pages: {n: [node, ...]}}.
    A node is [kind, tag, line, x, y, w, h, d, parent_index]; boxes keep their children via parent_index."""
    raw = gzip.open(path, "rt", errors="replace").read() if path.name.endswith(".gz") else path.read_text(errors="replace")
    inputs: dict[int, str] = {}
    unit = mag = 1.0
    xoff = yoff = 0.0
    pages: dict[int, list] = {}
    nodes: list | None = None
    stack: list[int] = []
    for ln in raw.splitlines():
        if not ln:
            continue
        c = ln[0]
        if nodes is None:
            if ln.startswith("Input:"):
                _, n, p = ln.split(":", 2)
                inputs[int(n)] = p
            elif ln.startswith("Unit:"):
                unit = float(ln[5:] or 1)
            elif ln.startswith("Magnification:"):
                mag = float(ln[14:] or 1000) / 1000.0
            elif ln.startswith("X Offset:"):
                xoff = float(ln[9:] or 0)
            elif ln.startswith("Y Offset:"):
                yoff = float(ln[9:] or 0)
            elif c == "{":
                nodes = pages.setdefault(int(ln[1:]), [])
                stack = []
            continue
        if c == "{":
            nodes = pages.setdefault(int(ln[1:]), [])
            stack = []
        elif c == "}":
            nodes = None
            stack = []
        elif c in "])":
            if stack:
                stack.pop()
        elif ln.startswith("Postamble"):
            break
        else:
            m = _NODE_RE.match(ln)
            if not m:
                continue
            kind, tag, line, x, y, a, b, d = m.groups()
            parent = stack[-1] if stack else -1
            if kind in "[(":
                nodes.append([kind, int(tag), int(line), int(x), int(y), int(a or 0), int(b or 0), int(d or 0), parent])
                stack.append(len(nodes) - 1)
            elif kind in "hv":
                nodes.append([kind, int(tag), int(line), int(x), int(y), int(a or 0), int(b or 0), int(d or 0), parent])
            elif kind == "k":
                nodes.append([kind, int(tag), int(line), int(x), int(y), int(a or 0), 0, 0, parent])
            else:  # g, x, $
                nodes.append([kind, int(tag), int(line), int(x), int(y), 0, 0, 0, parent])
    return {"inputs": inputs, "unit": unit, "mag": mag, "xoff": xoff, "yoff": yoff, "pages": pages}


def _synctex_index(sid: str) -> tuple[dict, dict]:
    if not re.fullmatch(r"[0-9a-f]{16}", sid or ""):
        raise HTTPException(status_code=400, detail="Bad synctex id")
    meta_path = SYNCTEX_DIR / f"{sid}.json"
    if not meta_path.exists():
        raise HTTPException(status_code=404, detail="Synctex data expired — recompile")
    meta = json.loads(meta_path.read_text())
    idx = _SYNCTEX_CACHE.get(sid)
    if idx is None:
        f = next(iter(SYNCTEX_DIR.glob(sid + ".synctex*")), None)
        if f is None:
            raise HTTPException(status_code=404, detail="Synctex data expired — recompile")
        idx = _SYNCTEX_CACHE[sid] = parse_synctex(f)
    return idx, meta


def _project_path(idx: dict, meta: dict, tag: int) -> str | None:
    raw = idx["inputs"].get(tag)
    if not raw:
        return None
    p = Path(raw)
    build, job = Path(meta["build"]), Path(meta["job"])
    abs_p = (p if p.is_absolute() else build / p)
    try:
        rel = os.path.normpath(abs_p).replace("\\", "/")
        rel = os.path.relpath(rel, str(job)).replace("\\", "/")
    except ValueError:
        return None
    if rel.startswith(".."):
        return None  # a system file (class / package), not part of the project
    return f"{meta['top']}/{rel}" if meta["top"] else rel


def synctex_edit(idx: dict, meta: dict, page: int, x_pt: float, y_pt: float) -> dict | None:
    """x_pt / y_pt: position on the page in PDF points (1/72 in) from the top-left corner."""
    nodes = idx["pages"].get(page)
    if not nodes:
        return None
    # SyncTeX units -> PDF points (bp)
    k = idx["unit"] * idx["mag"] / 65536.0 * (72.0 / 72.27)
    # xelatex (xdvipdfmx) keeps the 1in page origin in "X/Y Offset" (same units as the values); pdflatex bakes it in (offset 0)
    px = lambda v: (v + idx["xoff"]) * k
    py = lambda v: (v + idx["yoff"]) * k
    children: dict[int, list[int]] = {}
    for i, n in enumerate(nodes):
        children.setdefault(n[8], []).append(i)
    best = None  # (area, box_index)
    for i, n in enumerate(nodes):
        if n[0] not in "(h" or n[2] <= 0 and not children.get(i):
            continue
        x0, y_base = px(n[3]), py(n[4])
        w, h, d = n[5] * k, n[6] * k, n[7] * k
        top, bottom = y_base - h, y_base + d
        pad = 2.0
        if x0 - pad <= x_pt <= x0 + w + pad and top - pad <= y_pt <= bottom + pad:
            kids = [nodes[c] for c in children.get(i, []) if nodes[c][2] > 0]
            if not kids and n[2] <= 0:
                continue
            area = max(w, 1.0) * max(h + d, 1.0)
            if best is None or area < best[0]:
                best = (area, i)
    if best is None:
        # nothing under the point: fall back to the nearest text line vertically
        near = None
        for i, n in enumerate(nodes):
            if n[0] != "(" or n[2] <= 0:
                continue
            kids = [nodes[c] for c in children.get(i, []) if nodes[c][2] > 0]
            if not kids:
                continue
            y_base = py(n[4])
            dist = abs(y_base - y_pt)
            if near is None or dist < near[0]:
                near = (dist, i)
        if near is None or near[0] > 40:
            return None
        best = (0, near[1])
    box = nodes[best[1]]
    kids = [nodes[c] for c in children.get(best[1], []) if nodes[c][2] > 0 and nodes[c][0] in "kgx$h("]
    # "x" nodes only mark where the engine's position was; they can carry the line of whatever follows the text
    cands = [c for c in kids if c[0] != "x"] or kids or [box]
    pick = min(cands, key=lambda c: abs(px(c[3]) - x_pt))
    # the last child starting at/left of the point is the best owner of what is under it
    left = [c for c in cands if px(c[3]) <= x_pt + 0.5]
    if left:
        pick = max(left, key=lambda c: px(c[3]))
    file = _project_path(idx, meta, pick[1])
    if not file:
        # a node from a package/class file: use the nearest project-owned child instead
        owned = [(c, _project_path(idx, meta, c[1])) for c in cands]
        owned = [(c, f) for c, f in owned if f]
        if not owned:
            return None
        pick, file = min(owned, key=lambda cf: abs(px(cf[0][3]) - x_pt))
    return {"file": file, "line": pick[2]}


class SynctexEditRequest(BaseModel):
    id: str
    page: int
    x: float
    y: float


@app.post("/synctex/edit")
async def synctex_edit_route(payload: SynctexEditRequest):
    idx, meta = _synctex_index(payload.id)
    hit = synctex_edit(idx, meta, payload.page, payload.x, payload.y)
    if hit is None:
        raise HTTPException(status_code=404, detail="No source found at that position")
    return hit


@app.post("/save")
async def save_file(payload: SaveRequest):
    name = safe_stem(payload.filename)
    LATEX_DIR.mkdir(parents=True, exist_ok=True)
    path = under_latex(f"{name}.tex")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(payload.source)
    return {"path": f"70-LaTeX/{name}.tex"}


@app.post("/folders")
async def create_folder(payload: dict):
    folder = safe_rel_path(payload.get("path", ""))
    target = under_latex(folder)
    target.mkdir(parents=True, exist_ok=True)
    return {"path": folder}


@app.delete("/folders/{folder_path:path}")
async def delete_folder(folder_path: str):
    folder = safe_rel_path(folder_path)
    target = under_latex(folder)
    if not target.exists():
        raise HTTPException(status_code=404, detail=f"Folder not found: {folder}")
    if not target.is_dir():
        raise HTTPException(status_code=400, detail="Not a folder")
    if target.resolve() == LATEX_DIR.resolve():
        raise HTTPException(status_code=400, detail="Cannot delete LaTeX root")
    shutil.rmtree(target)
    return {"ok": True, "path": folder}


@app.get("/files")
async def list_files():
    LATEX_DIR.mkdir(parents=True, exist_ok=True)
    folders = []
    for p in sorted(LATEX_DIR.rglob("*")):
        if p.is_dir() and p != LATEX_DIR and not p.name.startswith("_") and not any(
            part.startswith("_") for part in p.relative_to(LATEX_DIR).parts
        ):
            folders.append(str(p.relative_to(LATEX_DIR)).replace("\\", "/"))

    files = []
    for p in sorted(LATEX_DIR.rglob("*.tex")):
        if any(part.startswith("_") for part in p.relative_to(LATEX_DIR).parts):
            continue
        stat = p.stat()
        files.append(
            {
                "name": str(p.relative_to(LATEX_DIR)).replace("\\", "/"),
                "modified": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
                "size": stat.st_size,
                "kind": "tex",
            }
        )

    assets = []
    for p in sorted(LATEX_DIR.rglob("*")):
        if not p.is_file():
            continue
        if p.suffix.lower() == ".tex":
            continue
        if p.suffix.lower() not in ASSET_EXTS:
            continue
        if any(part.startswith("_") for part in p.relative_to(LATEX_DIR).parts):
            continue
        stat = p.stat()
        assets.append(
            {
                "name": str(p.relative_to(LATEX_DIR)).replace("\\", "/"),
                "modified": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
                "size": stat.st_size,
                "kind": "asset",
            }
        )

    return {"folders": folders, "files": files, "assets": assets}


@app.get("/files/{filename:path}")
async def get_file(filename: str):
    name = safe_stem(filename)
    path = under_latex(f"{name}.tex")
    if not path.exists():
        raise HTTPException(status_code=404, detail=f"File not found: {name}.tex")
    return {"source": path.read_text()}


@app.delete("/files/{filename:path}")
async def delete_file(filename: str):
    name = safe_stem(filename)
    path = under_latex(f"{name}.tex")
    if not path.exists():
        raise HTTPException(status_code=404, detail=f"File not found: {name}.tex")
    path.unlink()
    return {"ok": True}


@app.post("/assets")
async def upload_asset(payload: AssetUploadRequest):
    rel = safe_rel_path(payload.path)
    suffix = Path(rel).suffix.lower()
    if suffix not in ASSET_EXTS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported asset type '{suffix}'. Allowed: {', '.join(sorted(ASSET_EXTS))}",
        )
    path = under_latex(rel)
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        data = base64.b64decode(payload.content_b64, validate=False)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid base64: {exc}") from exc
    path.write_bytes(data)
    return {"path": f"70-LaTeX/{rel}", "size": len(data)}


# ── Project .zip import ──────────────────────────────────────────────────────
ZIP_MAX_FILES = 5000
ZIP_MAX_BYTES = 300 * 1024 * 1024  # total uncompressed


class ZipImportRequest(BaseModel):
    name: str  # original zip filename, used to name the project folder
    content_b64: str


def _clean_segment(part: str) -> str:
    """Make one path segment pass SAFE_NAME_RE (e.g. 'fig (1).png' → 'fig _1_.png')."""
    cleaned = re.sub(r"[^A-Za-z0-9._ -]", "_", part).strip()
    return cleaned.lstrip(".") or "_"


@app.post("/import-zip")
async def import_zip(payload: ZipImportRequest):
    """
    Extract an uploaded project .zip (e.g. an Overleaf download) into
    70-LaTeX/<ProjectName>/. Drops __MACOSX/hidden files and unsupported
    types, sanitises unsafe file names, strips a single wrapper folder, and
    refuses zip-slip paths.
    """
    try:
        raw = base64.b64decode(payload.content_b64, validate=False)
        zf = zipfile.ZipFile(io.BytesIO(raw))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Not a valid .zip file: {exc}") from exc

    infos = [i for i in zf.infolist() if not i.is_dir()]
    if len(infos) > ZIP_MAX_FILES or sum(i.file_size for i in infos) > ZIP_MAX_BYTES:
        raise HTTPException(status_code=413, detail="Zip is too large to import")

    # Normalise member paths; skip junk and anything escaping the archive root.
    members: list[tuple[zipfile.ZipInfo, list[str]]] = []
    for info in infos:
        parts = [p for p in info.filename.replace("\\", "/").split("/") if p not in ("", ".")]
        if not parts or ".." in parts:
            continue
        if parts[0] == "__MACOSX" or any(p.startswith(".") for p in parts):
            continue
        members.append((info, parts))
    if not members:
        raise HTTPException(status_code=400, detail="Zip contains no files")

    # Strip one wrapper folder (Project.zip → Project/…) so we don't nest twice.
    if all(len(parts) > 1 for _, parts in members) and len({parts[0] for _, parts in members}) == 1:
        members = [(i, parts[1:]) for i, parts in members]

    stem = Path(payload.name).stem or "Imported"
    project = _clean_segment(stem)
    base_project, n = project, 2
    while under_latex(project).exists():
        project = f"{base_project}-{n}"
        n += 1

    written: list[str] = []
    renamed: list[str] = []
    skipped: list[str] = []
    for info, parts in members:
        clean = [_clean_segment(p) for p in parts]
        rel = "/".join(clean)
        suffix = Path(rel).suffix.lower()
        if suffix != ".tex" and suffix not in ASSET_EXTS:
            skipped.append("/".join(parts))
            continue
        if clean != parts:
            renamed.append(f"{'/'.join(parts)} → {rel}")
        target = under_latex(f"{project}/{rel}")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(zf.read(info))
        written.append(rel)

    tex_files = sorted((w for w in written if w.lower().endswith(".tex")), key=lambda w: (w.count("/"), w))
    main = None
    for w in tex_files:
        try:
            if "\\documentclass" in (under_latex(f"{project}/{w}").read_text(errors="ignore")):
                main = w
                break
        except OSError:
            continue
    main = main or (tex_files[0] if tex_files else None)

    return {
        "project": project,
        "main": main[: -len(".tex")] if main else None,
        "files": len(written),
        "skipped": skipped[:50],
        "skipped_count": len(skipped),
        "renamed": renamed[:50],
    }


@app.post("/rename")
async def rename_path(payload: RenameRequest):
    src = safe_rel_path(payload.src)
    dest = safe_rel_path(payload.dest)
    src_path = under_latex(src)
    dest_path = under_latex(dest)
    if not src_path.exists():
        raise HTTPException(status_code=404, detail=f"Not found: {src}")
    if dest_path.exists():
        raise HTTPException(status_code=409, detail=f"Already exists: {dest}")
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    src_path.rename(dest_path)
    return {"ok": True, "src": src, "dest": dest}


@app.get("/assets/{asset_path:path}")
async def get_asset(asset_path: str):
    """Serve an uploaded asset so the editor can preview images / PDFs / text files."""
    rel = safe_rel_path(asset_path)
    path = under_latex(rel)
    if not path.exists() or not path.is_file() or path.suffix.lower() not in ASSET_EXTS:
        raise HTTPException(status_code=404, detail=f"Asset not found: {rel}")
    media = {
        ".svg": "image/svg+xml", ".pdf": "application/pdf", ".eps": "application/postscript",
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
        ".tif": "image/tiff", ".tiff": "image/tiff",
    }.get(path.suffix.lower(), "text/plain; charset=utf-8")
    headers = {"Content-Disposition": "inline", "X-Content-Type-Options": "nosniff"}
    if path.suffix.lower() == ".svg":
        # Uploaded SVG is untrusted: never let it run script in the app origin.
        # (Not applied to PDFs — Chrome refuses to render sandboxed PDFs.)
        headers["Content-Security-Policy"] = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'"
    return FileResponse(path, media_type=media, headers=headers)


@app.delete("/assets/{asset_path:path}")
async def delete_asset(asset_path: str):
    rel = safe_rel_path(asset_path)
    path = under_latex(rel)
    if not path.exists() or not path.is_file():
        raise HTTPException(status_code=404, detail=f"Asset not found: {rel}")
    if path.suffix.lower() == ".tex":
        raise HTTPException(status_code=400, detail="Use /files to delete .tex files")
    path.unlink()
    return {"ok": True}


@app.get("/zip/{rel:path}")
async def zip_download(rel: str):
    """Zip a project folder, or a single root-level .tex (nested stems zip the parent folder)."""
    rel_path = safe_rel_path(rel)
    as_dir = under_latex(rel_path)
    buf = io.BytesIO()

    if as_dir.is_dir():
        root = as_dir
        zip_basename = root.name
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for p in sorted(root.rglob("*")):
                if not p.is_file():
                    continue
                if any(part.startswith(".") for part in p.relative_to(root).parts):
                    continue
                zf.write(p, arcname=str(Path(zip_basename) / p.relative_to(root)))
    else:
        name = safe_stem(rel)
        tex = under_latex(f"{name}.tex")
        if not tex.exists():
            raise HTTPException(status_code=404, detail=f"Nothing to zip: {rel_path}")
        if "/" in name:
            root = tex.parent
            zip_basename = root.name
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
                for p in sorted(root.rglob("*")):
                    if not p.is_file():
                        continue
                    if any(part.startswith(".") for part in p.relative_to(root).parts):
                        continue
                    zf.write(p, arcname=str(Path(zip_basename) / p.relative_to(root)))
        else:
            zip_basename = tex.stem
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
                zf.write(tex, arcname=tex.name)

    return {
        "filename": f"{zip_basename}.zip",
        "zip_b64": base64.b64encode(buf.getvalue()).decode("ascii"),
    }


@app.on_event("startup")
async def cleanup_work_dir():
    shutil.rmtree(WORK_DIR, ignore_errors=True)
    WORK_DIR.mkdir(parents=True, exist_ok=True)


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("LATEX_BIND", "0.0.0.0")
    port = int(os.environ.get("LATEX_PORT", "9000"))
    uvicorn.run(app, host=host, port=port, reload=False)
