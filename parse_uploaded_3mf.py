#!/usr/bin/env python3
"""
Parse plate metadata from an uploaded sliced .gcode.3mf sitting in the
shared print-files cache.

Usage: parse_uploaded_3mf.py <filename>

Expects the file at /tmp/printgeek-files/<filename>. Emits JSON:
  {
    "fileName": "<filename>",
    "plates": [
      { "number": 1, "weight_g": 42.1, "time_min": 73,
        "filaments": [{"id":1,"type":"PLA","color":"#FF8833","used_g":20.0}, ...] },
      ...
    ]
  }

Reuses parse_sliced_metadata() from find_sliced_print_file.py so the
output schema matches what the catalog-driven lookup produces — the
printer detail page uses the same plate shape regardless of origin.
"""
import io
import json
import sys
from pathlib import Path

# find_sliced_print_file lives next to this script.
sys.path.insert(0, str(Path(__file__).parent))
from find_sliced_print_file import parse_sliced_metadata  # noqa: E402

TEMP_DIR = Path("/tmp/printgeek-files")


def fail(msg):
    print(json.dumps({"error": msg}))
    sys.exit(0)


def main():
    if len(sys.argv) < 2:
        fail("Usage: parse_uploaded_3mf.py <filename>")
    filename = sys.argv[1]
    # Defensive: only accept a basename, never a traversal path.
    safe = Path(filename).name
    src = TEMP_DIR / safe
    if not src.exists():
        fail(f"File not in cache: {safe}")

    try:
        with open(src, "rb") as f:
            buf = io.BytesIO(f.read())
    except Exception as e:
        fail(f"Read failed: {e}")

    try:
        meta = parse_sliced_metadata(buf)
    except Exception as e:
        fail(f"Parse failed: {e}")

    plates = []
    for num in sorted(meta.keys()):
        p = meta[num] or {}
        plates.append({
            "number": num,
            "weight_g": p.get("weight_g", 0),
            "time_min": p.get("time_min", 0),
            "filaments": p.get("filaments", []),
        })

    print(json.dumps({"fileName": safe, "plates": plates}))


if __name__ == "__main__":
    main()
