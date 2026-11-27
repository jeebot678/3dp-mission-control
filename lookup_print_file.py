#!/usr/bin/env python3
"""
Look up a 3MF print file from Google Drive and extract plate info.
Usage: python3 lookup_print_file.py <filename>
Outputs JSON to stdout.
"""

import os
import json
import sys
import io
import re
import zipfile
from pathlib import Path

from google.oauth2 import service_account
from googleapiclient.discovery import build
from googleapiclient.http import MediaIoBaseDownload

SERVICE_ACCOUNT = Path(os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", str(Path.home() / ".config" / "gcloud" / "mission-control-sa.json")))
TEMP_DIR = Path("/tmp/printgeek-files")
TEMP_DIR.mkdir(exist_ok=True)


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "No filename provided"}))
        sys.exit(1)

    search_name = sys.argv[1]

    creds = service_account.Credentials.from_service_account_file(
        str(SERVICE_ACCOUNT),
        scopes=["https://www.googleapis.com/auth/drive.readonly"],
    )
    drive = build("drive", "v3", credentials=creds)

    # Search for file
    r = (
        drive.files()
        .list(
            q=f"name='{search_name}'",
            fields="files(id, name, size)",
            includeItemsFromAllDrives=True,
            supportsAllDrives=True,
        )
        .execute()
    )
    files = r.get("files", [])
    if not files:
        print(json.dumps({"error": "File not found in Drive"}))
        sys.exit(0)

    f = files[0]
    file_id = f["id"]

    # Download the 3MF
    request = drive.files().get_media(fileId=file_id)
    buf = io.BytesIO()
    downloader = MediaIoBaseDownload(buf, request)
    done = False
    while not done:
        _, done = downloader.next_chunk()

    # Save to temp
    buf.seek(0)
    temp_path = TEMP_DIR / search_name
    temp_path.write_bytes(buf.read())

    # Extract plate info
    buf.seek(0)
    plates = []
    with zipfile.ZipFile(buf) as z:
        # Plate names from model_settings.config
        if "Metadata/model_settings.config" in z.namelist():
            config_data = z.read("Metadata/model_settings.config").decode(
                "utf-8", errors="replace"
            )
            plate_blocks = re.findall(r"<plate>(.*?)</plate>", config_data, re.DOTALL)
            for block in plate_blocks:
                pid = re.search(r'key="plater_id"\s+value="(\d+)"', block)
                pname = re.search(r'key="plater_name"\s+value="([^"]*)"', block)
                if pid and pname:
                    plates.append(
                        {"number": int(pid.group(1)), "name": pname.group(1)}
                    )

        # Per-plate metadata from slice_info.config
        if "Metadata/slice_info.config" in z.namelist():
            slice_data = z.read("Metadata/slice_info.config").decode(
                "utf-8", errors="replace"
            )
            plate_configs = re.findall(
                r"<plate>(.*?)</plate>", slice_data, re.DOTALL
            )
            for pc in plate_configs:
                idx_m = re.search(r'key="index"\s+value="(\d+)"', pc)
                wt_m = re.search(r'key="weight"\s+value="([\d.]+)"', pc)
                tm_m = re.search(r'key="prediction"\s+value="(\d+)"', pc)
                if idx_m:
                    idx = int(idx_m.group(1))
                    for plate in plates:
                        if plate["number"] == idx:
                            if wt_m:
                                plate["weight_g"] = float(wt_m.group(1))
                            if tm_m:
                                plate["time_min"] = round(int(tm_m.group(1)) / 60)

    result = {
        "fileId": file_id,
        "fileName": f["name"],
        "fileSize": int(f.get("size", 0)),
        "localPath": str(temp_path),
        "plates": plates,
    }
    print(json.dumps(result))


if __name__ == "__main__":
    main()
