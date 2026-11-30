import asyncio
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import latex_service as ls


class NeedsFullTexTests(unittest.TestCase):
    def test_plain_article_is_fast_path(self):
        src = r"\documentclass{article}\usepackage{amsmath,graphicx}\usepackage[margin=1in]{geometry}\begin{document}x\end{document}"
        self.assertFalse(ls.needs_full_tex(src))

    def test_biblatex_default_needs_biber(self):
        self.assertTrue(ls.needs_full_tex(r"\usepackage[style=ieee]{biblatex}"))
        self.assertTrue(ls.needs_full_tex(r"\usepackage{biblatex}"))

    def test_biblatex_with_bibtex_backend_is_fast_path(self):
        self.assertFalse(ls.needs_full_tex(r"\usepackage[backend=bibtex,style=numeric]{biblatex}"))

    def test_shell_escape_packages_need_full_tex(self):
        for pkg in ("minted", "pythontex", "svg"):
            self.assertTrue(ls.needs_full_tex(rf"\usepackage{{{pkg}}}"), pkg)
        self.assertTrue(ls.needs_full_tex(r"\usepackage{amsmath, minted}"))

    def test_write18_and_lua_need_full_tex(self):
        self.assertTrue(ls.needs_full_tex(r"\immediate\write18{ls}"))
        self.assertTrue(ls.needs_full_tex(r"\directlua{print(1)}"))

    def test_listings_tikz_beamer_siunitx_are_fast_path(self):
        src = r"\documentclass{beamer}\usepackage{listings,tikz,pgfplots,siunitx,tcolorbox}"
        self.assertFalse(ls.needs_full_tex(src))


class EngineSelectionTests(unittest.TestCase):
    def test_no_binary_means_latexmk(self):
        with patch.dict(os.environ, {"YGG_TECTONIC": ""}, clear=False), patch.object(ls.shutil, "which", return_value=None):
            self.assertFalse(ls.should_try_tectonic("x", "-pdf"))

    def test_auto_uses_tectonic_for_simple_pdflatex_and_xelatex(self):
        with patch.dict(os.environ, {"YGG_TECTONIC": "/bin/true", "YGG_LATEX_ENGINE": "auto"}):
            self.assertTrue(ls.should_try_tectonic(r"\documentclass{article}", "-pdf"))
            self.assertTrue(ls.should_try_tectonic(r"\documentclass{article}", "-pdfxe"))
            self.assertFalse(ls.should_try_tectonic(r"\documentclass{article}", "-pdflua"))
            self.assertFalse(ls.should_try_tectonic(r"\usepackage{biblatex}", "-pdf"))

    def test_forced_modes(self):
        with patch.dict(os.environ, {"YGG_TECTONIC": "/bin/true", "YGG_LATEX_ENGINE": "latexmk"}):
            self.assertFalse(ls.should_try_tectonic(r"\documentclass{article}", "-pdf"))
        with patch.dict(os.environ, {"YGG_TECTONIC": "/bin/true", "YGG_LATEX_ENGINE": "tectonic"}):
            self.assertTrue(ls.should_try_tectonic(r"\usepackage{biblatex}", "-pdf"))


class CompanionPackageTests(unittest.TestCase):
    def test_biblatex_pulls_in_biber(self):
        self.assertEqual(ls.with_companion_packages(["biblatex"]), ["biblatex", "biber"])
        self.assertEqual(ls.with_companion_packages(["biblatex", "biber"]), ["biblatex", "biber"])
        self.assertEqual(ls.with_companion_packages(["tikz"]), ["tikz"])

    def test_missing_biblatex_is_detected_from_log(self):
        self.assertEqual(ls.packages_from_log("! LaTeX Error: File `biblatex.sty' not found."), ["biblatex"])


class MissingProgramTests(unittest.TestCase):
    def test_biber_command_not_found(self):
        log = "Running 'biber  \"x.bcf\"'\nsh: biber: command not found\nLatexmk: Error return"
        self.assertEqual(ls.packages_from_log(log), ["biber"])

    def test_no_false_positive(self):
        self.assertEqual(ls.packages_from_log("Using biber to make bibliography file(s)."), [])


class BibtexBackendTests(unittest.TestCase):
    def test_adds_backend_to_bare_and_optioned_usepackage(self):
        self.assertIn("[backend=bibtex]{biblatex}", ls.force_bibtex_backend(r"\usepackage{biblatex}"))
        self.assertIn("[style=numeric,backend=bibtex]{biblatex}", ls.force_bibtex_backend(r"\usepackage[style=numeric]{biblatex}"))

    def test_replaces_existing_backend(self):
        out = ls.force_bibtex_backend(r"\usepackage[backend=biber, style=apa]{biblatex}")
        self.assertIn("backend=bibtex", out)
        self.assertNotIn("biber", out)

    def test_none_when_not_applicable(self):
        self.assertIsNone(ls.force_bibtex_backend(r"\usepackage{amsmath}"))
        self.assertIsNone(ls.force_bibtex_backend(r"\usepackage[backend=bibtex]{biblatex}"))


class BackoffTests(unittest.TestCase):
    def tearDown(self):
        ls._tectonic_disabled_until = 0.0

    def test_network_failure_disables_tectonic_for_a_while(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            p = tmp / "tectonic"
            p.write_text("#!/bin/sh\necho 'error: failed to download bundle (connection timed out)'; exit 1\n")
            p.chmod(p.stat().st_mode | stat.S_IEXEC)
            with patch.dict(os.environ, {"YGG_TECTONIC": str(p), "YGG_LATEX_ENGINE": "auto"}):
                self.assertTrue(ls.should_try_tectonic(r"\documentclass{article}", "-pdf"))
                asyncio.run(ls.run_tectonic(tmp, "main.tex"))
                self.assertFalse(ls.should_try_tectonic(r"\documentclass{article}", "-pdf"))
            with patch.dict(os.environ, {"YGG_TECTONIC": str(p), "YGG_LATEX_ENGINE": "tectonic"}):
                self.assertTrue(ls.should_try_tectonic(r"\documentclass{article}", "-pdf"))

    def test_timeout_disables_tectonic(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            p = tmp / "tectonic"
            p.write_text("#!/bin/sh\nsleep 5\n")
            p.chmod(p.stat().st_mode | stat.S_IEXEC)
            with patch.dict(os.environ, {"YGG_TECTONIC": str(p), "YGG_LATEX_ENGINE": "auto"}), patch.object(ls, "TECTONIC_TIMEOUT", 1):
                code, _ = asyncio.run(ls.run_tectonic(tmp, "main.tex"))
                self.assertEqual(code, 124)
                self.assertFalse(ls.should_try_tectonic("x", "-pdf"))


class RunTectonicTests(unittest.TestCase):
    def _fake(self, tmp: Path, body: str) -> str:
        p = tmp / "tectonic"
        p.write_text("#!/bin/sh\n" + body)
        p.chmod(p.stat().st_mode | stat.S_IEXEC)
        return str(p)

    def test_success_reads_tex_log_and_args(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            fake = self._fake(tmp, 'echo "$@" > args.txt; echo "TEXLOG" > main.log; echo pdf > main.pdf; exit 0\n')
            (tmp / "main.tex").write_text("x")
            with patch.dict(os.environ, {"YGG_TECTONIC": fake}):
                code, log = asyncio.run(ls.run_tectonic(tmp, "main.tex"))
            self.assertEqual(code, 0)
            self.assertIn("TEXLOG", log)
            args = (tmp / "args.txt").read_text()
            self.assertIn("-X compile main.tex", args)
            self.assertIn("--keep-logs", args)

    def test_failure_returns_nonzero(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d)
            fake = self._fake(tmp, 'echo "error: boom"; exit 1\n')
            with patch.dict(os.environ, {"YGG_TECTONIC": fake}):
                code, log = asyncio.run(ls.run_tectonic(tmp, "main.tex"))
            self.assertEqual(code, 1)
            self.assertIn("boom", log)


class SynctexLookupTests(unittest.TestCase):
    """Click in the PDF -> .tex file and line, from a small hand-written SyncTeX file."""

    SYNCTEX = "\n".join([
        "SyncTeX Version:1",
        "Input:1:/job/./main.tex",
        "Input:2:/job/./sections/one.tex",
        "Input:3:/usr/share/texlive/texmf-dist/tex/latex/base/article.cls",
        "Output:pdf", "Magnification:1000", "Unit:1", "X Offset:0", "Y Offset:0", "Content:",
        "{1",
        "[1,5:4736286,9000000:26000000,40000000,0",
        "(1,5:4736286,9000000:26000000,500000,100000",
        "k1,5:4736286,9000000:100",
        "h1,6:5000000,9000000:3000000,500000,100000",
        ")",
        "(2,3:4736286,12000000:26000000,500000,100000",
        "h2,3:4736286,12000000:3000000,500000,100000",
        "h2,4:9000000,12000000:3000000,500000,100000",
        ")",
        "(3,7:4736286,15000000:26000000,500000,100000",
        "h3,7:4736286,15000000:3000000,500000,100000",
        ")",
        "]", "}1", "Postamble:", "Count:9",
    ])

    def _idx(self, tmp: Path):
        f = tmp / "a.synctex"
        f.write_text(self.SYNCTEX)
        return ls.parse_synctex(f), {"job": "/job", "build": "/job", "top": "Paper"}

    def _pt(self, sp_x: int, sp_y: int):
        k = 1 / 65536.0 * (72.0 / 72.27)
        return sp_x * k, sp_y * k

    def test_maps_text_to_project_file_and_line(self):
        with tempfile.TemporaryDirectory() as d:
            idx, meta = self._idx(Path(d))
            x, y = self._pt(5_500_000, 12_000_000 - 200_000)
            self.assertEqual(ls.synctex_edit(idx, meta, 1, x, y), {"file": "Paper/sections/one.tex", "line": 3})
            x, y = self._pt(10_000_000, 12_000_000 - 200_000)
            self.assertEqual(ls.synctex_edit(idx, meta, 1, x, y), {"file": "Paper/sections/one.tex", "line": 4})
            x, y = self._pt(5_200_000, 9_000_000 - 200_000)
            self.assertEqual(ls.synctex_edit(idx, meta, 1, x, y), {"file": "Paper/main.tex", "line": 6})

    def test_nothing_near_returns_none(self):
        with tempfile.TemporaryDirectory() as d:
            idx, meta = self._idx(Path(d))
            self.assertIsNone(ls.synctex_edit(idx, meta, 1, 300.0, 700.0))
            self.assertIsNone(ls.synctex_edit(idx, meta, 9, 100.0, 100.0))

    def test_system_files_are_not_project_files(self):
        with tempfile.TemporaryDirectory() as d:
            idx, meta = self._idx(Path(d))
            self.assertIsNone(ls._project_path(idx, meta, 3))
            self.assertEqual(ls._project_path(idx, meta, 1), "Paper/main.tex")

    def test_flat_file_has_no_project_prefix(self):
        with tempfile.TemporaryDirectory() as d:
            idx, meta = self._idx(Path(d))
            meta["top"] = ""
            self.assertEqual(ls._project_path(idx, meta, 2), "sections/one.tex")


if __name__ == "__main__":
    unittest.main()
