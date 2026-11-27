#!/usr/bin/env python3
"""
Drive backup helper.

Subcommands:
  upload   --file PATH --folder FOLDER_ID --name NAME
  list     --folder FOLDER_ID
  delete   --file-id ID
  prune    --folder FOLDER_ID --keep N

Auth: same service account file used by lookup_print_file.py. The Drive folder
must be shared with the SA's email as Editor before this works.

Progress: upload prints `progress {pct}` lines to stderr so the Node runner can
stream them into the per-run log file. Final result is a single JSON line on
stdout.
"""

import argparse
import os
import json
import sys
import warnings
from pathlib import Path

# python 3.9 EOL warnings from google-auth/api-core would otherwise pollute
# the per-run log file. Suppressed here, not project-wide.
warnings.filterwarnings("ignore", category=FutureWarning)

from google.oauth2 import service_account
from google.oauth2.credentials import Credentials as UserCredentials
from googleapiclient.discovery import build
from googleapiclient.http import MediaFileUpload, MediaIoBaseDownload, MediaInMemoryUpload
from googleapiclient.errors import HttpError

SERVICE_ACCOUNT = Path(os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", str(Path.home() / ".config" / "gcloud" / "mission-control-sa.json")))
SCOPES = ["https://www.googleapis.com/auth/drive"]
CHUNK = 256 * 1024 * 1024  # 256 MiB resumable chunks

# Repo-relative path to tokens.json. We prefer OAuth user credentials over
# the SA because SAs have zero quota in personal Drive — every SA-uploaded
# file fails with `storageQuotaExceeded`. The SA stays as a no-quota
# fallback only for read-only ops like list/prune-of-already-existing-files
# (none today) and to keep the script importable when bootstrap hasn't run.
TOKENS_FILE = Path(os.environ.get("PRINTGEEK_DATA_DIR", str(Path(__file__).parent / "data"))) / "tokens.json"


def drive_client(auth="auto"):
    """Build a Drive v3 client using the requested credential strategy.

    auth=auto   — OAuth user creds preferred; SA as fallback (existing behavior).
    auth=oauth  — OAuth only; raise if not configured.
    auth=sa     — Service account only. Useful for ops where the SA has
                  broader access (e.g. Shared-Drive Manager role) than the
                  OAuth user, such as trashing user-created placeholder slots.
    """
    if auth == "oauth":
        creds = _load_oauth_creds()
        if not creds:
            raise SystemExit("OAuth creds requested but not configured in tokens.json")
    elif auth == "sa":
        creds = _load_sa_creds()
    else:
        creds = _load_oauth_creds() or _load_sa_creds()
    return build("drive", "v3", credentials=creds, cache_discovery=False)


def _load_oauth_creds():
    """Build a user-OAuth credential from tokens.json googleDrive section.

    Returns None if not configured. The Credentials object will auto-refresh
    its access token using the refresh_token before each API call (the
    google-auth library handles this transparently).
    """
    try:
        with open(TOKENS_FILE) as f:
            tokens = json.load(f)
    except FileNotFoundError:
        return None
    gd = tokens.get("googleDrive")
    if not gd or not gd.get("refreshToken"):
        return None
    return UserCredentials(
        token=None,
        refresh_token=gd["refreshToken"],
        client_id=gd["clientId"],
        client_secret=gd["clientSecret"],
        token_uri=gd.get("tokenUri", "https://oauth2.googleapis.com/token"),
        scopes=[gd.get("scope", "https://www.googleapis.com/auth/drive.file")],
    )


def _load_sa_creds():
    return service_account.Credentials.from_service_account_file(
        str(SERVICE_ACCOUNT), scopes=SCOPES
    )


def _find_oldest_slot(drive, folder, name_prefix):
    """Find the slot in `folder` matching `name_prefix` whose modifiedTime is
    the oldest. That's the slot we overwrite next.

    Returns None if no slots found (operator error — placeholders not set up).
    """
    files = _list_files(drive, folder, "id,name,modifiedTime")
    matching = [f for f in files if f["name"].startswith(name_prefix)]
    if not matching:
        return None
    # Slots that were never updated have only a createdTime ≈ modifiedTime
    # from when they were uploaded, so this sort still picks deterministically.
    matching.sort(key=lambda f: f.get("modifiedTime", ""))
    return matching[0]


def cmd_upload(args):
    """Overwrite the oldest user-owned placeholder slot with `args.file`.

    SAs can't create files in personal Drive (no quota). They can update
    existing user-owned files without changing ownership, so storage gets
    charged against the user. The user pre-creates a fixed pool of
    placeholder files (e.g. mission-control-db-slot-01..10), and each backup
    rotates by overwriting the slot whose modifiedTime is oldest.
    """
    drive = drive_client(args.auth)
    slot = _find_oldest_slot(drive, args.folder, args.name_prefix)
    if not slot:
        raise SystemExit(
            f"no placeholder slots found in folder {args.folder} with prefix "
            f"'{args.name_prefix}'. Create them in your personal Drive first "
            f"(see scripts/test-sa-update-slot.py for the naming scheme)."
        )

    media = MediaFileUpload(
        args.file, mimetype="application/zstd", resumable=True, chunksize=CHUNK
    )
    body = {}
    if args.description:
        body["description"] = args.description

    request = drive.files().update(
        fileId=slot["id"],
        body=body or None,
        media_body=media,
        fields="id,name,size,modifiedTime,description,mimeType",
        supportsAllDrives=True,
    )
    response = None
    while response is None:
        status, response = request.next_chunk()
        if status:
            print(f"progress {int(status.progress() * 100)}", file=sys.stderr, flush=True)
    print(json.dumps(response))


def _list_files(drive, folder_id, fields):
    files = []
    page_token = None
    while True:
        r = drive.files().list(
            q=f"'{folder_id}' in parents and trashed=false",
            fields=f"nextPageToken,files({fields})",
            orderBy="createdTime desc",
            pageSize=100,
            pageToken=page_token,
            includeItemsFromAllDrives=True,
            supportsAllDrives=True,
        ).execute()
        files.extend(r.get("files", []))
        page_token = r.get("nextPageToken")
        if not page_token:
            break
    return files


def _filter_by_name(files, name_prefix, exclude_prefix):
    if name_prefix:
        files = [f for f in files if f["name"].startswith(name_prefix)]
    if exclude_prefix:
        files = [f for f in files if not f["name"].startswith(exclude_prefix)]
    return files


def cmd_list(args):
    drive = drive_client(args.auth)
    # modifiedTime is what the UI actually wants — under slot rotation,
    # createdTime is when the placeholder was first uploaded (months ago,
    # meaningless for backup recency), while modifiedTime is when the slot
    # was last `files.update()`d, i.e. when the backup landed.
    # description carries the run id so the UI can cross-reference.
    files = _list_files(drive, args.folder, "id,name,size,createdTime,modifiedTime,description")
    files = _filter_by_name(files, args.name_prefix, args.exclude_prefix)
    print(json.dumps(files))


def cmd_delete(args):
    drive = drive_client(args.auth)
    drive.files().delete(fileId=args.file_id, supportsAllDrives=True).execute()
    print(json.dumps({"ok": True, "id": args.file_id}))


def cmd_trash(args):
    """Move a file to the OAuth user's Drive trash. Used in preference to
    `delete` for slot retirement because hard-delete requires file ownership
    (returns 403 insufficientFilePermissions if the OAuth user is only an
    Editor), while trashing only needs Edit. Trashed files are filtered out
    by `_list_files` (q=trashed=false) so they're invisible to subsequent
    backup runs immediately. Drive auto-purges trash after 30 days.
    """
    drive = drive_client(args.auth)
    response = drive.files().update(
        fileId=args.file_id,
        body={"trashed": True},
        fields="id,name,trashed",
        supportsAllDrives=True,
    ).execute()
    print(json.dumps({"ok": True, **response}))


def cmd_download(args):
    """Download a Drive file by id to a local path. Read-only — works with
    the SA, no OAuth needed. Streams in CHUNK-sized resumable reads and
    prints `progress {pct}` lines on stderr so the Node runner can surface
    the same progress UI used during upload.
    """
    drive = drive_client(args.auth)
    request = drive.files().get_media(fileId=args.file_id, supportsAllDrives=True)
    with open(args.out, "wb") as f:
        downloader = MediaIoBaseDownload(f, request, chunksize=CHUNK)
        done = False
        while not done:
            status, done = downloader.next_chunk()
            if status:
                print(f"progress {int(status.progress() * 100)}", file=sys.stderr, flush=True)
    meta = drive.files().get(
        fileId=args.file_id,
        fields="id,name,size,modifiedTime,description",
        supportsAllDrives=True,
    ).execute()
    print(json.dumps(meta))


def cmd_create_slot(args):
    """Create a placeholder file with backdated modifiedTime so the rotation
    treats it as the "oldest" slot and fills it on the next backup. Used when
    growing the slot pool — without backdating, new placeholders sort newest
    and would only get filled after every existing slot has been overwritten,
    defeating the point of growing capacity.
    """
    drive = drive_client(args.auth)
    body = {
        "name": args.name,
        "parents": [args.folder],
        "modifiedTime": "1970-01-01T00:00:00Z",
        "description": args.description or "placeholder slot",
        "mimeType": "application/zstd",
    }
    media = MediaInMemoryUpload(b"\x00", mimetype="application/zstd")
    response = drive.files().create(
        body=body,
        media_body=media,
        fields="id,name,size,modifiedTime,description",
        supportsAllDrives=True,
    ).execute()
    print(json.dumps(response))


def cmd_prune(args):
    # No-op under the placeholder-rotation design: the slot pool is a fixed
    # size, and each new backup overwrites the oldest slot. Rotation IS the
    # retention; there's nothing to delete. Kept as a subcommand so callers
    # don't need to special-case the absence.
    print(json.dumps({"kept": [], "deleted": [], "noop": True}))


def main():
    # allow_abbrev=False so a stale caller passing `--name FOO` doesn't get
    # silently auto-matched to `--name-prefix FOO` (cost us a broken run
    # when the daemon was running old JS against new Python).
    p = argparse.ArgumentParser(allow_abbrev=False)
    p.add_argument("--auth", choices=["auto", "oauth", "sa"], default="auto",
                   help="auth strategy: auto (oauth then sa fallback), oauth (oauth only), "
                        "sa (service account only — use when the SA has broader Drive access "
                        "than the OAuth user, e.g. trashing user-owned slots)")
    sub = p.add_subparsers(dest="cmd", required=True)

    up = sub.add_parser("upload")
    up.add_argument("--file", required=True)
    up.add_argument("--folder", required=True)
    up.add_argument("--name-prefix", required=True,
                    help="prefix of slot files to rotate through, e.g. mission-control-db-")
    up.add_argument("--description", default=None,
                    help="goes into the slot's Drive description field — typically the run id")
    up.set_defaults(func=cmd_upload)

    ls = sub.add_parser("list")
    ls.add_argument("--folder", required=True)
    ls.add_argument("--name-prefix", default=None)
    ls.add_argument("--exclude-prefix", default=None)
    ls.set_defaults(func=cmd_list)

    rm = sub.add_parser("delete")
    rm.add_argument("--file-id", required=True)
    rm.set_defaults(func=cmd_delete)

    tr = sub.add_parser("trash")
    tr.add_argument("--file-id", required=True)
    tr.set_defaults(func=cmd_trash)

    dn = sub.add_parser("download")
    dn.add_argument("--file-id", required=True)
    dn.add_argument("--out", required=True)
    dn.set_defaults(func=cmd_download)

    pr = sub.add_parser("prune")
    pr.add_argument("--folder", required=True)
    pr.add_argument("--keep", type=int, required=True)
    pr.add_argument("--name-prefix", default=None)
    pr.add_argument("--exclude-prefix", default=None)
    pr.set_defaults(func=cmd_prune)

    cs = sub.add_parser("create-slot")
    cs.add_argument("--folder", required=True)
    cs.add_argument("--name", required=True,
                    help="filename for the new placeholder slot")
    cs.add_argument("--description", default=None)
    cs.set_defaults(func=cmd_create_slot)

    args = p.parse_args()
    try:
        args.func(args)
    except HttpError as e:
        print(json.dumps({"error": f"drive: {e}"}))
        sys.exit(1)
    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
