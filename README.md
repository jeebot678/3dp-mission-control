# Mission Control

A self-hosted operations dashboard for a small 3D-printing business. Mission Control brings orders, production, inventory, shipping, catalog costs, customer conversations, accounting, and collaborator work into one place.

**This is a work in progress. It was entirely vibecoded. Some features are unfinished, fragile, or may no longer work with current platform APIs, browser pages, printer firmware, or operating systems.** The clean release starts with empty stores and your own configuration. Account access, order data, stock levels, cookies, and production backups must be supplied locally by each operator.

Take it apart, fix it, fork it, adapt it to your workflow, or use it as a starting point for something better. Contributions and independent experiments are welcome. Read the license before distributing or monetizing a derivative.

## What it can do

These are implemented workflows in the source. Integration and hardware behavior depends on your configuration and needs testing against your own accounts.

| Area | Workflows |
| --- | --- |
| Orders | Unified Etsy, eBay, and Medusa orders; New, In Progress, Printed, Shipped, and Cancelled/Refunded boards; SKU matching; package choices; per-item production progress |
| Production | Bambu LAN status and commands, printer ribbons, AMS information, sliced 3MF lookup, print submission paths, job tracking, production telemetry, and capacity views |
| Catalog | Products, variants, parts, bills of materials, bundles, filament requirements, inventory, and estimated production costs |
| Shipping | Packing-slip PDFs, Pirateship browser-driven rate and label workflows, saved label reprints, fulfillment updates, and optional print relays |
| Customer support | Browser-driven Etsy/eBay inbox collection, conversation views, internal tickets, order links, and comments |
| Business reporting | Sales and order charts, shipping metrics, product economics, customer summaries, platform fees, and locally cached QuickBooks reports/transactions |
| Collaboration | Local users and roles, job briefs, assignments, attachments, royalty calculations/contracts, and experimental payout helpers |
| Operations | Optional Drive volume/database backups, local backup mirrors, and a GitHub source-backup worker |

The TikTok name appears in shared data structures and filters. A complete TikTok onboarding and order-sync integration is still needed. Bambu Cloud, Bambu Connect automation, browser scraping, and payout helpers are particularly experimental.

## Quick start

Use Node.js 24 LTS and npm. `better-sqlite3` is a native module, so a supported Node version and the usual compiler/build tools may be needed when a prebuilt binary is unavailable. Python, Chrome, printer software, and cloud accounts are optional until you enable their corresponding features.

```bash
git clone https://github.com/jeebot678/mission-control-public.git mission-control
cd mission-control
npm ci
npm run setup
npm run create-user -- owner --role root --name "Your Name"
npm start
```

The user-creation command prompts for a password. Open [http://localhost:3001](http://localhost:3001), sign in, and configure the empty catalog and inventory for your own products. The root role is created once through the CLI. Additional operational roles include `cofounder`, `builder`, and `collab`.

`npm run setup` creates the initial local databases, blank platform credentials, configuration, an empty printer list, and `.env` if they are absent. Existing local stores are preserved. To change the data location, export `PRINTGEEK_DATA_DIR` before setup, user creation, and server startup so all commands use the same directory.

The fresh app binds to `127.0.0.1` on port `3001`. Background integration workers, recurring backups, and relay printing start disabled. Manual integration actions become available after you configure your accounts. Review each workflow before using it with real orders.

## Configuration

Edit the generated `.env` and the ignored files in `data/`. The checked-in `.env.example` and `config/tokens.example.json` describe the starting shape.

| Setting | Purpose |
| --- | --- |
| `HOST`, `PORT` | Listening address and port |
| `PUBLIC_BASE_URL` | Your browser-facing URL, used for generated application links |
| `TLS_CERT_PATH`, `TLS_KEY_PATH` | Optional HTTPS certificate and private-key files |
| `PRINTGEEK_DATA_DIR` | Alternate private runtime-data directory |
| `MC_ENABLE_BACKGROUND_WORKERS` | Set to `1` to enable periodic integration/production workers after configuration |
| `INBOX_POLLER` | Keep `off` until the dedicated browser session is ready |
| `MC_PRINT_MODE` | Starts as `download`; use `relay` only after configuring and testing printers |
| `MC_ENABLE_DRIVE_BACKUPS`, `MC_ENABLE_DB_BACKUPS`, `MC_ENABLE_GITHUB_BACKUPS` | Separate opt-ins for backup workers |
| `PRINTGEEK_PRODUCTS_ROOT` | Root of your local or mounted sliced-product files |
| `RESEND_API_KEY`, `MC_EMAIL_FROM` | Transactional email key and your verified sender |

Changing `.env` or platform-token configuration generally requires restarting the server. Service-manager environments and shell variables take precedence over the server's `.env` loader. Read [the integration guide](docs/integrations.md) for the remaining platform-specific fields.

## Integrating your platforms

A practical setup order is catalog/SKUs, one sales platform, local print files, one printer, packing-slip downloads, then shipping and reporting. Connect one service at a time so errors are easier to identify.

- **Etsy** uses your developer application, shop ID, and OAuth tokens. Initial authorization uses Etsy's PKCE flow outside the app; Mission Control stores and refreshes the resulting tokens.
- **eBay** uses your developer application and a seller-authorized OAuth grant. The current adapter targets production endpoints.
- **Medusa v2** uses your backend URL and secret admin API key. Fulfillment also needs your own stock-location ID.
- **QuickBooks Online** has an in-app connection flow using your Intuit application credentials and an exact registered callback URL. Start with a sandbox company.
- **Google Sheets/Drive** helpers use your service-account credentials and explicitly shared resources. The current SKU print-file workflow primarily reads a local/mounted product directory.
- **Bambu printers** need your own LAN addresses, serials, and access codes. Cloud and desktop-connect paths require additional account/software setup.
- **Pirateship and inbox workflows** attach to a dedicated signed-in Chrome session on CDP port `18800`. They depend on website layouts and can require repairs.

See [the full integration guide](docs/integrations.md) for token fields, setup steps, prerequisites, and current limitations.

## How this was originally run

The original installation ran locally on a Mac mini. A Node server served the HTML/JavaScript dashboard and JSON API on port `3001`. SQLite and JSON files stored the business state on the host. Tailscale provided private access and HTTPS certificates. A macOS `launchd` service kept the server running, while a separate signed-in Chrome session supported browser-based workflows. Python helpers accessed Google resources and parsed print files. Bambu printers were reached across the LAN, and dedicated paper printers handled packing slips and labels through a relay/CUPS setup.

That deployment accumulated machine-specific services, browser sessions, mounted folders, and hardware assumptions. Recreate the pieces you need using your own paths and credentials. [The deployment guide](docs/deployment.md) explains the process layout, optional dependencies, persistence, and backup configuration.

## Work-in-progress limitations

- Browser-driven inbox, shipping, IOSS lookup, and desktop-app workflows can break after website or application updates. They require a visible, signed-in session and sometimes human intervention.
- Several platform connections require developer accounts, approval, permissions, and manual OAuth bootstrap. This release does not provide a complete self-service onboarding wizard for every service.
- Hardware submission, camera/relay behavior, firmware compatibility, label purchasing, fulfillment writes, email, and payout behavior need operator verification. Installing dependencies does not validate those integrations.
- Cost, fee, royalty, tax, and profit figures are operational estimates whose accuracy depends on your own catalog mappings and source data. Review them before relying on them for business decisions.
- The PrintPi client includes configurable relay assumptions. Adapt its routes/headers to your actual relay implementation.
- Venmo helpers use an unofficial integration path and are experimental. A complete bootstrap workflow is still needed.
- Optional STEP previews require an operator-installed renderer. The historical renderer bundle is excluded from this clean release; see the integration guide.
- macOS-specific Bambu Connect and GUI automation need macOS. Other operating systems will need equivalent helpers or a narrower set of enabled features.

## Data and maintenance

`data/` is private runtime state. It includes order caches, the product catalog, users, tokens, attachments, printer configuration, label caches, and backup manifests after the app begins running. Keep the entire directory out of source control. This repository starts with fresh history and excludes former production records.

Never copy another operator's token store, user database, customer records, or browser profile into your installation. Back up your own state using a storage destination you control. The optional GitHub worker stages repository changes, so inspect your ignore rules before enabling it.

```bash
npm test
curl http://localhost:3001/api/health
```

The tests cover the checks implemented in this release. External API and hardware workflows require separate account-specific testing. If a feature fails, include the affected page, reproducible steps, relevant versions, and a redacted error when opening an issue. Remove tokens, cookies, addresses, order records, and financial details from diagnostic material.

## Project layout

| Path | Contents |
| --- | --- |
| `server.js` | Node HTTP/HTTPS server, page routes, and application API |
| `public/` | Vanilla HTML, CSS, JavaScript, and local visual assets |
| `db.js`, `users-db.js` | SQLite schemas and migrations |
| `orders-api.js`, `token-manager.js` | Sales-platform adapters and token lifecycle |
| `lan-printer.js`, `print-files-api.js`, `print-job-tracker.js` | Printer and sliced-file workflows |
| `quickbooks-*.js`, `inbox-*.js`, `pirateship-*.js` | Optional reporting and browser integrations |
| `scripts/` | Setup, user creation, and selected utility helpers |
| `config/` | Blank checked-in configuration templates |
| `data/` | Ignored local state, created during setup/use |
| `docs/` | Integration and deployment guides |

## License and reuse

Mission Control is source-available under the terms in [LICENSE](LICENSE). The license permits internal business use, modification, and free redistribution subject to its notices. Its Commons Clause condition restricts selling the software and substantially equivalent paid offerings. Read the license's definition of “Sell” before monetizing a derivative or service. This is a restricted source-available license rather than an OSI-approved open-source license.

Third-party components retain their own terms. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The invitation to fork and experiment is subject to those licenses.
