#!/usr/bin/env python3
# Capture just the Bambu Studio main window to a PNG.
#
# Approach: per-window CGWindowListCreateImage returns nil for windows
# that render via GPU/OpenGL (Studio's viewport does), so we instead
# capture the full screen and crop to Studio's AX-reported window bounds,
# scaling for the display's backing pixel ratio.
#
# Usage: .venv/bin/python scripts/capture-bambu-window.py /tmp/studio-A.png

import sys

from ApplicationServices import (
    AXUIElementCopyAttributeValue,
    AXUIElementCreateApplication,
    AXValueGetValue,
    kAXErrorSuccess,
    kAXValueCGPointType,
    kAXValueCGSizeType,
)
from Cocoa import NSURL, NSWorkspace
import Quartz


def find_studio_pid():
    for app in NSWorkspace.sharedWorkspace().runningApplications():
        name = (app.localizedName() or "").lower()
        if "bambu" in name and "studio" in name:
            return app.processIdentifier(), app.localizedName()
    return None, None


def ax_get(elem, attr):
    err, value = AXUIElementCopyAttributeValue(elem, attr, None)
    return value if err == kAXErrorSuccess else None


def studio_window_frame_points(pid):
    """(x, y, w, h) of Studio's main window in screen points."""
    app = AXUIElementCreateApplication(pid)
    windows = ax_get(app, "AXWindows") or []
    if not windows:
        return None
    # Pick the window with AXMain == True if any, else the largest one.
    main = None
    for w in windows:
        if ax_get(w, "AXMain"):
            main = w
            break
    if main is None:
        main = windows[0]
    pos_v = ax_get(main, "AXPosition")
    size_v = ax_get(main, "AXSize")
    if not pos_v or not size_v:
        return None
    ok_p, pt = AXValueGetValue(pos_v, kAXValueCGPointType, None)
    ok_s, sz = AXValueGetValue(size_v, kAXValueCGSizeType, None)
    if not (ok_p and ok_s):
        return None
    return (pt.x, pt.y, sz.width, sz.height)


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/studio.png"
    pid, name = find_studio_pid()
    if not pid:
        print("Bambu Studio not running", file=sys.stderr)
        sys.exit(1)
    frame = studio_window_frame_points(pid)
    if not frame:
        print("Could not read Studio window frame from AX", file=sys.stderr)
        sys.exit(2)
    px, py, pw, ph = frame
    print(f"# pid={pid} app={name!r} window-points=({px},{py},{pw},{ph})")

    full = Quartz.CGWindowListCreateImage(
        Quartz.CGRectInfinite,
        Quartz.kCGWindowListOptionOnScreenOnly,
        Quartz.kCGNullWindowID,
        Quartz.kCGWindowImageDefault,
    )
    if not full:
        print("full-screen capture nil — Screen Recording not granted",
              file=sys.stderr)
        sys.exit(3)
    fw = Quartz.CGImageGetWidth(full)
    fh = Quartz.CGImageGetHeight(full)
    # Display points→pixels scale. Studio's window is in points; the full
    # image is in pixels. For the Mac mini's main display this is 2.0
    # (Retina). We compute it from the screen's frame to handle screen-
    # sharing virtual displays which can have arbitrary scales.
    main_screen = Quartz.CGMainDisplayID()
    pt_w = Quartz.CGDisplayPixelsWide(main_screen)
    pt_h = Quartz.CGDisplayPixelsHigh(main_screen)
    sx = fw / float(pt_w)
    sy = fh / float(pt_h)
    print(f"# full-image={fw}x{fh}, display-points={pt_w}x{pt_h}, "
          f"scale=({sx:.2f},{sy:.2f})")

    crop = Quartz.CGRectMake(px * sx, py * sy, pw * sx, ph * sy)
    sub = Quartz.CGImageCreateWithImageInRect(full, crop)
    if not sub:
        print("crop failed", file=sys.stderr)
        sys.exit(4)
    print(f"# cropped to window: "
          f"{Quartz.CGImageGetWidth(sub)}x{Quartz.CGImageGetHeight(sub)}")

    url = NSURL.fileURLWithPath_(out)
    dest = Quartz.CGImageDestinationCreateWithURL(url, "public.png", 1, None)
    Quartz.CGImageDestinationAddImage(dest, sub, None)
    if not Quartz.CGImageDestinationFinalize(dest):
        print("PNG save failed", file=sys.stderr)
        sys.exit(5)
    print(f"# wrote {out}")


if __name__ == "__main__":
    main()
