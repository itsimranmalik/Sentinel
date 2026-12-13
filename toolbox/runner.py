"""Sentinel toolbox sandbox.

Runs Skill Forge recipes on copies of files. This container has no network access
(it sits on a Docker network marked internal) and a read only filesystem apart from
/jobs and /tmp. Every recipe is checked again here before anything runs, and each
step runs one allowlisted program directly, never through a shell.
"""
import glob
import json
import os
import pathlib
import tempfile
import re
import shutil
import socket
import subprocess
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

JOBS = os.environ.get("JOBS_DIR", "/jobs")
STEP_TIMEOUT = int(os.environ.get("STEP_TIMEOUT", "300"))
TOOLS = {
    "gs": "gs",
    "qpdf": "qpdf",
    "pdftoppm": "pdftoppm",
    "pdftotext": "pdftotext",
    "convert": "convert",
    "pandoc": "pandoc",
    "ffmpeg": "ffmpeg",
    "soffice": "soffice",
    "tesseract": "tesseract",
}
TOKENS = ["{input}", "{inputs}", "{output}", "{outdir}", "{outprefix}", "{outbase}"]
BAD_CHARS = re.compile(r"[`;|&\n\r]|\$\(|\.\.|~")
BAD_PREFIX = re.compile(r"^(msl|ephemeral|url|http|https|ftp|file|text|label|caption|inline|vid|pango|mvg|@)", re.I)
WINDOWS = os.name == "nt"
TMP = tempfile.gettempdir()
HOME = os.path.join(TMP, "sentinel-toolbox-home")
if WINDOWS:
    # Windows tools need a few system variables to start; nothing else from your environment is passed on.
    SAFE_ENV = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PROGRAMFILES", "PROGRAMDATA") if k in os.environ}
    SAFE_ENV.update({"TEMP": TMP, "TMP": TMP, "USERPROFILE": HOME, "APPDATA": HOME, "LOCALAPPDATA": HOME, "HOME": HOME})
else:
    SAFE_ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": HOME, "TMPDIR": TMP, "LANG": "C.UTF-8"}

PF = [os.environ.get("PROGRAMFILES", r"C:\Program Files"), os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")]
WINGET = os.path.join(os.environ.get("LOCALAPPDATA", ""), "Microsoft", "WinGet", "Packages")
# Where each tool lives. On Windows, ImageMagick is "magick" (Windows has its own unrelated convert.exe).
CANDIDATES = {
    "gs": (["gswin64c", "gs"], [r"{pf}\gs\*\bin\gswin64c.exe"]),
    "qpdf": (["qpdf"], [r"{pf}\qpdf*\bin\qpdf.exe", r"{wg}\QPDF.QPDF*\*\bin\qpdf.exe"]),
    "pdftoppm": (["pdftoppm"], [r"{wg}\oschwartz10612.Poppler*\poppler-*\Library\bin\pdftoppm.exe"]),
    "pdftotext": (["pdftotext"], [r"{wg}\oschwartz10612.Poppler*\poppler-*\Library\bin\pdftotext.exe"]),
    "convert": (["magick"] if WINDOWS else ["convert", "magick"], [r"{pf}\ImageMagick*\magick.exe"]),
    "pandoc": (["pandoc"], [r"{pf}\Pandoc\pandoc.exe", r"{wg}\JohnMacFarlane.Pandoc*\pandoc*\pandoc.exe"]),
    "ffmpeg": (["ffmpeg"], [r"{wg}\Gyan.FFmpeg*\ffmpeg-*\bin\ffmpeg.exe"]),
    "soffice": (["soffice"], [r"{pf}\LibreOffice\program\soffice.exe"]),
    "tesseract": (["tesseract"], [r"{pf}\Tesseract-OCR\tesseract.exe"]),
}
_found = {}


def find_tool(tool):
    if tool in _found:
        return _found[tool]
    names, patterns = CANDIDATES.get(tool, ([TOOLS.get(tool, tool)], []))
    path = next((shutil.which(n) for n in names if shutil.which(n)), None)
    if not path and WINDOWS:
        for pat in patterns:
            for pf in PF:
                hits = sorted(glob.glob(pat.format(pf=pf, wg=WINGET)))
                if hits:
                    path = hits[-1]
                    break
            if path:
                break
    _found[tool] = path
    return path


def check(recipe):
    problems = []
    if not isinstance(recipe, dict):
        return ["Recipe is missing"]
    if not re.fullmatch(r"[A-Za-z0-9]{1,8}", str(recipe.get("output_ext", ""))):
        problems.append("bad output_ext")
    steps = recipe.get("steps")
    if not isinstance(steps, list) or not 1 <= len(steps) <= 6:
        return problems + ["a recipe needs 1 to 6 steps"]
    for i, step in enumerate(steps):
        tool = step.get("tool") if isinstance(step, dict) else None
        args = step.get("args") if isinstance(step, dict) else None
        if tool not in TOOLS:
            problems.append(f"step {i + 1}: {tool} is not in the toolbox")
            continue
        if not isinstance(args, list) or not 1 <= len(args) <= 60:
            problems.append(f"step {i + 1}: bad arguments")
            continue
        for a in args:
            if not isinstance(a, str) or len(a) > 300 or a.startswith("/") or BAD_CHARS.search(a) or "://" in a:
                problems.append(f"step {i + 1}: argument not allowed: {a!r}")
            elif tool == "convert" and BAD_PREFIX.match(a):
                problems.append(f"step {i + 1}: ImageMagick argument not allowed: {a!r}")
            elif re.search(r"\{[a-z]+\}", a) and not any(t in a for t in TOKENS):
                problems.append(f"step {i + 1}: unknown placeholder in {a!r}")
        joined = " ".join(a for a in args if isinstance(a, str))
        if tool == "gs":
            if "-dSAFER" not in args:
                problems.append("Ghostscript must run with -dSAFER")
            if re.search(r"NOSAFER|DELAYSAFER|%pipe|%handle|%os", joined, re.I):
                problems.append("unsafe Ghostscript option")
        if i == 0 and not re.search(r"\{inputs?\}", joined):
            problems.append("the first step must use {input} or {inputs}")
        if not re.search(r"\{(output|outdir|outprefix|outbase)\}", joined):
            problems.append(f"step {i + 1}: must write to {{output}}")
    return problems


def run_job(job, inputs, recipe):
    if not re.fullmatch(r"run-\d+", str(job)):
        return {"ok": False, "log": "bad job id"}
    problems = check(recipe)
    if problems:
        return {"ok": False, "log": "Rejected by sandbox: " + "; ".join(problems)}
    root = os.path.join(JOBS, job)
    in_dir, work, out_dir = os.path.join(root, "in"), os.path.join(root, "work"), os.path.join(root, "out")
    os.makedirs(work, exist_ok=True)
    os.makedirs(out_dir, exist_ok=True)
    os.makedirs(HOME, exist_ok=True)
    files = []
    for name in inputs:
        if "/" in name or name.startswith("."):
            return {"ok": False, "log": f"bad input name {name}"}
        p = os.path.join(in_dir, name)
        if not os.path.isfile(p):
            return {"ok": False, "log": f"missing input {name}"}
        files.append(p)

    ext = recipe["output_ext"]
    log = []
    current = files
    steps = recipe["steps"]
    for i, step in enumerate(steps):
        n = i + 1
        output = os.path.join(work, f"step{n}.{ext}")
        outdir = os.path.join(work, f"step{n}_dir")
        os.makedirs(outdir, exist_ok=True)
        prefix = os.path.join(outdir, f"step{n}")
        subs = {"{input}": current[0], "{output}": output, "{outdir}": outdir, "{outprefix}": prefix, "{outbase}": prefix}
        args = []
        for a in step["args"]:
            if a == "{inputs}":
                args.extend(current)
                continue
            for k, v in subs.items():
                a = a.replace(k, v)
            args.append(a)
        exe = find_tool(step["tool"])
        if not exe:
            return {"ok": False, "log": "\n".join(log + [f"{step['tool']} is not installed. Run Install-Sentinel.ps1 and choose the Skill Forge tools."])}
        cmd = [exe]
        if step["tool"] == "soffice":
            cmd.append("-env:UserInstallation=" + pathlib.Path(TMP, "sentinel-lo-profile").as_uri())
        cmd += args
        log.append("$ " + " ".join([step["tool"]] + step["args"]))
        try:
            p = subprocess.run(cmd, cwd=work, env=SAFE_ENV, capture_output=True, text=True, timeout=STEP_TIMEOUT)
        except FileNotFoundError:
            return {"ok": False, "log": "\n".join(log + [f"{step['tool']} could not be started"])}
        except subprocess.TimeoutExpired:
            return {"ok": False, "log": "\n".join(log + [f"step {n} took longer than {STEP_TIMEOUT} seconds"])}
        tail = (p.stdout + p.stderr).strip().splitlines()[-15:]
        log += tail
        if p.returncode != 0:
            return {"ok": False, "log": "\n".join(log + [f"step {n} exited with code {p.returncode}"])}
        if os.path.isfile(output) and os.path.getsize(output) > 0:
            current = [output]
        else:
            made = sorted(os.path.join(outdir, f) for f in os.listdir(outdir) if os.path.isfile(os.path.join(outdir, f)))
            if not made:
                return {"ok": False, "log": "\n".join(log + [f"step {n} produced no file"])}
            current = made

    if len(current) == 1:
        final_ext = os.path.splitext(current[0])[1] or f".{ext}"
        final = os.path.join(out_dir, f"result{final_ext}")
        shutil.copyfile(current[0], final)
    else:
        final = os.path.join(out_dir, "result.zip")
        with zipfile.ZipFile(final, "w", zipfile.ZIP_DEFLATED) as z:
            for f in current:
                z.write(f, os.path.basename(f))
    shutil.rmtree(work, ignore_errors=True)
    return {"ok": True, "output": os.path.relpath(final, root), "log": "\n".join(log)}


def network_isolated():
    try:
        socket.create_connection(("1.1.1.1", 53), timeout=1.5).close()
        return False
    except OSError:
        return True


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            tools = {k: bool(find_tool(k)) for k in TOOLS}
            mode = "docker" if os.path.exists("/.dockerenv") else "local"
            self._send(200, {"ok": True, "tools": tools, "mode": mode, "network": "isolated" if network_isolated() else ("not isolated (laptop mode)" if mode == "local" else "OPEN")})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/run":
            return self._send(404, {"error": "not found"})
        try:
            length = min(int(self.headers.get("content-length", "0")), 1_000_000)
            req = json.loads(self.rfile.read(length) or b"{}")
            self._send(200, run_job(req.get("job"), req.get("inputs") or [], req.get("recipe")))
        except Exception as e:  # report, never crash the server
            self._send(200, {"ok": False, "log": f"sandbox error: {e}"})

    def log_message(self, fmt, *args):
        print("[toolbox]", fmt % args, flush=True)


if __name__ == "__main__":
    port = int(os.environ.get("TOOLBOX_PORT", os.environ.get("PORT", "8090")))
    host = os.environ.get("TOOLBOX_HOST", "0.0.0.0")
    print(f"[toolbox] listening on {host}:{port}, network {'isolated' if network_isolated() else 'OPEN (check docker-compose)'}", flush=True)
    ThreadingHTTPServer((host, port), Handler).serve_forever()
