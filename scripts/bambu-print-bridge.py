#!/usr/bin/env python3
# User-session bridge between the (root) backend daemon and Bambu Studio.
#
# Why: macOS gates GUI control behind Automation + Accessibility permissions
# that only apply to processes running in the logged-in user's session.
# The backend runs as root via a LaunchDaemon, so it can't drive Studio
# directly. This bridge runs as the operator via a LaunchAgent and exposes a
# loopback HTTP API the backend can call.
#
# Endpoints (MVP — print orchestration comes after AX probing):
#   GET  /health                     liveness + Studio process state
#   POST /open-project { path }      launch / focus Studio with a .3mf
#   GET  /ax-dump?context=<name>     dump Studio's AX tree to /tmp; return path
#   POST /click-by-label { role, title, contains }
#                                    AX-press the first matching descendant
#                                    of the Studio app element
#
# Production endpoint (stub for now — fills in once AX paths are known):
#   POST /print { fileName, plate, printerName, amsSlots, ... }
#
# Permissions: macOS will refuse AX/Automation calls until the venv's Python
# interpreter is added to:
#   System Settings -> Privacy & Security -> Accessibility   (+ this binary)
#   System Settings -> Privacy & Security -> Automation      (allow Bambu Studio
#                                                              + System Events)
# The installer script prints the exact binary path to add.

import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from ApplicationServices import (
    AXUIElementCopyAttributeValue,
    AXUIElementCreateApplication,
    AXUIElementPerformAction,
    kAXErrorSuccess,
    kAXPressAction,
)
from Cocoa import NSWorkspace


HOST = "127.0.0.1"
PORT = 3010
STUDIO_BUNDLE_ID = "com.bambulab.bambu-studio"
AX_DUMP_DIR = "/tmp/printgeek-ax"
LOG_PREFIX = "[bambu-bridge]"


def log(*args):
    print(LOG_PREFIX, datetime.now().isoformat(timespec="seconds"), *args,
          file=sys.stderr, flush=True)


# --- Studio process discovery -----------------------------------------------

def find_studio():
    """Return (NSRunningApplication, pid, name) or (None, None, None)."""
    for app in NSWorkspace.sharedWorkspace().runningApplications():
        bid = app.bundleIdentifier() or ""
        name = (app.localizedName() or "").lower()
        if bid == STUDIO_BUNDLE_ID or ("bambu" in name and "studio" in name):
            return app, app.processIdentifier(), app.localizedName()
    return None, None, None


def studio_pid():
    _, pid, _ = find_studio()
    return pid


# --- AX helpers -------------------------------------------------------------

def ax_get(elem, attr):
    err, value = AXUIElementCopyAttributeValue(elem, attr, None)
    return value if err == kAXErrorSuccess else None


def ax_press(elem):
    err = AXUIElementPerformAction(elem, kAXPressAction)
    return err == kAXErrorSuccess


def ax_app(pid):
    return AXUIElementCreateApplication(pid)


# Recursive descendant search. Caller specifies any combination of role,
# exact title, or substring match. Returns the first match in DFS order.
def ax_find(elem, role=None, title=None, contains=None, max_depth=20):
    found = []

    def visit(e, depth):
        if found or depth > max_depth:
            return
        r = ax_get(e, "AXRole")
        t = ax_get(e, "AXTitle") or ""
        d = ax_get(e, "AXDescription") or ""
        ok = True
        if role and r != role:
            ok = False
        if ok and title is not None and t != title:
            ok = False
        if ok and contains is not None:
            if contains not in t and contains not in d:
                ok = False
        if ok:
            found.append(e)
            return
        for c in ax_get(e, "AXChildren") or []:
            visit(c, depth + 1)

    visit(elem, 0)
    return found[0] if found else None


# --- AX tree dumper (mirrors scripts/probe-bambu-ax.py logic) ---------------

LABEL_ATTRS = (
    "AXRole", "AXSubrole", "AXRoleDescription", "AXTitle", "AXDescription",
    "AXLabel", "AXValue", "AXIdentifier", "AXPlaceholderValue", "AXHelp",
)


def fmt_value(v):
    if v is None:
        return None
    s = str(v).replace("\n", "\\n")
    return s if len(s) <= 60 else (s[:57] + "...")


def describe(elem):
    parts = []
    for attr in LABEL_ATTRS:
        v = fmt_value(ax_get(elem, attr))
        if v:
            parts.append(f"{attr.replace('AX', '')}={v!r}")
    pos = ax_get(elem, "AXPosition")
    size = ax_get(elem, "AXSize")
    geom = f"  @{pos} {size}" if pos and size else ""
    return ("  ".join(parts) or "<no labels>") + geom


def walk(elem, out, depth=0, max_depth=12):
    out.write("  " * depth + describe(elem) + "\n")
    if depth >= max_depth:
        n = len(ax_get(elem, "AXChildren") or [])
        if n:
            out.write("  " * depth + f"  ... {n} children (depth limit)\n")
        return
    for c in ax_get(elem, "AXChildren") or []:
        walk(c, out, depth + 1, max_depth)


def dump_ax(context):
    pid = studio_pid()
    if not pid:
        return None, "Bambu Studio is not running"
    os.makedirs(AX_DUMP_DIR, exist_ok=True)
    safe_ctx = "".join(c if c.isalnum() or c in "-_" else "_" for c in context)
    ts = datetime.now().strftime("%H%M%S")
    path = os.path.join(AX_DUMP_DIR, f"{ts}-{safe_ctx}.txt")
    app = ax_app(pid)
    children = ax_get(app, "AXChildren")
    if children is None:
        return None, ("AXChildren returned nil — Accessibility permission "
                      "not granted to this Python interpreter")
    with open(path, "w") as f:
        f.write(f"# Bambu Studio AX (pid={pid}, ctx={context!r}, "
                f"ts={datetime.now().isoformat()})\n\n")
        f.write("## Windows\n")
        for w in ax_get(app, "AXWindows") or []:
            walk(w, f)
            f.write("\n")
    return path, None


# --- HTTP handler -----------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    # Quiet the default per-request access log; we log meaningfully ourselves.
    def log_message(self, fmt, *args):
        return

    def _json(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return None

    def do_GET(self):  # noqa: N802 (BaseHTTPRequestHandler convention)
        u = urlparse(self.path)
        if u.path == "/health":
            return self._handle_health()
        if u.path == "/ax-dump":
            qs = parse_qs(u.query)
            ctx = (qs.get("context") or ["snapshot"])[0]
            return self._handle_ax_dump(ctx)
        return self._json(404, {"error": f"unknown path {u.path}"})

    def do_POST(self):  # noqa: N802
        u = urlparse(self.path)
        body = self._read_json()
        if body is None:
            return self._json(400, {"error": "invalid JSON"})
        if u.path == "/open-project":
            return self._handle_open_project(body)
        if u.path == "/click-by-label":
            return self._handle_click(body)
        if u.path == "/print":
            return self._json(501, {"error": "print orchestration not yet "
                                             "implemented — AX probe pending"})
        return self._json(404, {"error": f"unknown path {u.path}"})

    # --- handlers -----------------------------------------------------------

    def _handle_health(self):
        _, pid, name = find_studio()
        self._json(200, {
            "ok": True,
            "studio": {"running": bool(pid), "pid": pid, "name": name},
            "version": 1,
        })

    def _handle_open_project(self, body):
        path = body.get("path") or ""
        if not path or not os.path.exists(path):
            return self._json(400,
                              {"error": f"path missing or not found: {path!r}"})
        try:
            # `open -a BambuStudio <file>` reuses the running instance if
            # Studio is already up; otherwise it cold-starts it.
            subprocess.run(
                ["/usr/bin/open", "-a", "BambuStudio", path],
                check=True, timeout=15,
            )
        except subprocess.CalledProcessError as e:
            return self._json(500, {"error": f"open failed: {e}"})
        # Wait briefly for Studio to register (cold start can take a while;
        # caller should poll /health if it needs a strong guarantee).
        for _ in range(20):
            if studio_pid():
                break
            time.sleep(0.25)
        log(f"open-project {path}")
        self._json(200, {"ok": True, "studio_pid": studio_pid()})

    def _handle_ax_dump(self, ctx):
        path, err = dump_ax(ctx)
        if err:
            return self._json(503, {"error": err})
        log(f"ax-dump ctx={ctx!r} -> {path}")
        self._json(200, {"ok": True, "path": path})

    def _handle_click(self, body):
        pid = studio_pid()
        if not pid:
            return self._json(503, {"error": "Bambu Studio not running"})
        role = body.get("role")
        title = body.get("title")
        contains = body.get("contains")
        if not (role or title or contains):
            return self._json(400, {"error":
                                    "specify at least role, title, or contains"})
        elem = ax_find(ax_app(pid), role=role, title=title, contains=contains)
        if not elem:
            return self._json(404, {"error": "no matching element",
                                    "criteria": body})
        ok = ax_press(elem)
        log(f"click role={role!r} title={title!r} contains={contains!r} "
            f"-> {'pressed' if ok else 'press_failed'}")
        self._json(200, {"ok": ok,
                         "element": {"role": role, "title": title,
                                     "contains": contains}})


def main():
    log(f"starting on {HOST}:{PORT}, pid={os.getpid()}")
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("shutting down")
        server.shutdown()


if __name__ == "__main__":
    main()
