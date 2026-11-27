# Deployment and operations

## Original operating model

Mission Control began as a locally hosted business tool on a Mac mini. Node served the dashboard and API on port `3001`, SQLite/JSON persisted local state, and a `launchd` service kept the process running. Tailscale supplied private access and HTTPS certificates. A dedicated Chrome session on port `18800` supported shipping and inbox automation. Python helpers used a virtual environment. Product files lived on a mounted/local volume, Bambu printers were reachable over the LAN, and a small print relay/CUPS setup handled packing slips and shipping labels.

The original deployment also used separate user-session helpers for desktop application automation. Those GUI processes need the logged-in user's desktop session and permissions. The cleaned app provides configurable paths and empty stores so each operator can build a deployment around their own machine.

## Start locally first

Complete the README quick start. Leave `HOST=127.0.0.1` and test the UI, local root login, and empty database before configuring an integration. The `PRINTGEEK_*` environment names are retained for compatibility.

For another port, set `PORT` and update `PUBLIC_BASE_URL`. For HTTPS inside Node, provide `TLS_CERT_PATH` and `TLS_KEY_PATH` pointing to a valid matching certificate/key pair. Alternatively, run behind a properly configured HTTPS reverse proxy. OAuth redirects and generated links must use the same externally visible scheme/host/port.

To reach the server from another device, choose an appropriate listening address and network access policy. The authentication and role system should remain enabled. Review the server's security model before wider exposure, especially the credential-editing page and optional browser/hardware operations.

## macOS service setup

You can run `npm start` in a terminal while evaluating the app. For continuous use, create a user `launchd` agent whose program points to your actual Node executable and this repository's absolute `server.js` path. Set its working directory to the repository and its environment to your chosen data location/configuration. Use your own stdout/stderr log paths and ensure the service user can write its runtime data.

Use a user-level service for the Node process. Run desktop-app/browser helpers within the logged-in user's session. Recheck Node's executable path after runtime upgrades and verify that the service inherited the same settings as your interactive shell.

A Linux deployment can use an equivalent user/service-manager process for the Node server, but macOS desktop helpers need replacements. The source does not claim full cross-platform parity.

## Persistent files

The private runtime directory contains a growing set of local files.

| File or directory | Purpose |
| --- | --- |
| `catalog.db` and SQLite sidecars | Product catalog, order ledger, costs, reports, inbox, telemetry, jobs, and related business records |
| `users.db` and sidecars | Local users, roles, password hashes, and sessions |
| `state.json` | Operational caches, inventory, and remaining board state |
| `tokens.json` | Provider credentials and rotating OAuth tokens |
| `lan-printers.json` | Your printer configuration |
| `bambu-cloud-tokens.json` | Optional Bambu account tokens |
| `labels/`, attachments, thumbnails, browser profiles | Generated documents, uploads, cached visuals, and signed-in browser state |
| Backup manifests and logs | Optional backup scheduling/history |

All runtime data is ignored by Git. If `PRINTGEEK_DATA_DIR` is changed, use it consistently for setup, user creation, server startup, and maintenance. Some optional legacy helpers still have assumptions worth reviewing before relocation.

## Optional backups

Backup workers are disabled initially. Enabling the corresponding environment flag allows a worker to initialize, while its manifest/UI settings determine the actual schedule.

- `MC_ENABLE_DRIVE_BACKUPS=1` allows the volume/folder backup workflow. Set `BACKUP_SOURCE_PATH`, `BACKUP_DRIVE_FOLDER_ID`, and optional `BACKUP_LOCAL_MIRROR_DIR` for your own storage.
- `MC_ENABLE_DB_BACKUPS=1` allows local-database/state backup to the configured Drive destination.
- `MC_ENABLE_GITHUB_BACKUPS=1` allows repository auto-commit/push. Set your own `GIT_BACKUP_AUTHOR_NAME` and `GIT_BACKUP_AUTHOR_EMAIL`, remote, branch, and Git authentication.

Drive backup helpers require the optional Python Google libraries plus the system programs they invoke, including `tar`, `zstd`, and SQLite tooling where used. Review `backups.py`, `backups.js`, and `db-backup.js` before scheduling them. Destination permissions, storage quotas, retention pools, encryption, and restore behavior must be tested using your own data.

The GitHub source-backup implementation stages repository changes. Keep every credential, generated record, browser profile, database, and backup archive ignored. Inspect the staged diff before enabling unattended pushes. A source repository is not a substitute for a tested private data-backup system.

Perform a restore into a separate local directory before depending on any backup schedule. Preserve live SQLite consistency when copying data and keep account tokens private. The original deployment's rotating-token behavior makes restoring stale OAuth tokens unreliable; plan to reauthorize integrations when necessary.

## Routine checks

```bash
curl http://localhost:3001/api/health
npm test
```

After a change, verify the relevant normal workflow. For example, inspect a downloaded packing slip after changing branding, confirm one printer's read-only status after a network change, or compare a manually synchronized order with its platform record after changing OAuth scopes.

Logs can contain business data. Redact them before sharing an issue report. Keep the Node runtime, dependencies, browser, operating system, and printer firmware compatible with the integration paths you actually use.
