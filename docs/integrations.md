# Integration guide

This guide follows the adapters currently present in Mission Control. Provider approval, scopes, account permissions, and API behavior can change. The linked vendor documentation is the authority for each provider's authorization process. The app remains WIP and individual paths need testing after configuration.

## Credential storage and activation

Run `npm run setup` first. Put secrets in the generated, ignored `data/tokens.json` or `.env`, according to the adapter. `config/tokens.example.json` is the blank schema. Keep the field names and JSON types intact, remove trailing commas, and restart the server after editing.

Leave unused sections blank. `expiresAt` fields for Etsy/eBay/QuickBooks are ISO-8601 timestamps. The token manager persists refreshed credentials back to the local token store. Avoid running two server processes against the same rotating tokens.

`MC_ENABLE_BACKGROUND_WORKERS=1` enables automatic integration/production workers after you have configured them. `INBOX_POLLER=off` independently keeps browser inbox polling off. Recurring backups have separate enable flags. The app can still expose manual actions, so use your own test accounts during setup.

## Etsy

1. Register your application in Etsy's developer tools and determine which shop it will access.
2. Register your own HTTPS redirect URI. Complete the authorization-code flow with PKCE and validate the returned state. The initial OAuth grant is obtained outside Mission Control.
3. Request the scopes your selected features need. Order reading uses transaction access. Listing edits and fulfillment changes require the corresponding write permissions. Start with the smallest scope set you actually use and expand through reauthorization as needed.
4. Enter the resulting values into the `etsy` section of `data/tokens.json`.

| Field | Value |
| --- | --- |
| `clientId` | Your Etsy application keystring/client identifier |
| `apiKey` | The API-key header value required by Etsy for your application |
| `shopId` | Your shop identifier |
| `accessToken` | The complete OAuth access token, including any provider prefix |
| `refreshToken` | Your seller-authorized refresh token |
| `expiresAt` | Access-token expiry timestamp |

Restart, inspect `/api/tokens/status`, and try a manual order sync. The token manager saves refreshed tokens locally. An expired/revoked refresh grant requires fresh authorization. Refer to [Etsy authentication and PKCE](https://developers.etsy.com/documentation/essentials/authentication/) for the current grant and header requirements.

## eBay

Create an eBay Developers Program application and obtain its production client ID and secret. Configure the application's redirect identity and complete the seller-consent authorization-code grant externally. An application-only token does not grant access to seller orders. Review the API methods you intend to use and request their assigned scopes. [eBay authorization guide](https://developer.ebay.com/develop/guides/sell/authorization)

Fill `ebay.clientId`, `clientSecret`, `accessToken`, `refreshToken`, and `expiresAt` in the local token store. The adapter reads Fulfillment API orders and can submit fulfillment/tracking updates. Additional listing/image features can need different APIs or permissions. The source currently uses production eBay hosts; sandbox support needs adapter changes before using sandbox credentials.

Set `EBAY_POSTAL_CODE` in `.env` to your own shipping-origin postal code before creating eBay listings.

Restart and try a manual sync. A permission error can mean the seller grant is missing a scope even when token refresh works.

## Medusa v2

Create a secret API key for your own Medusa backend. Mission Control's adapter calls `/admin` endpoints and builds HTTP Basic authentication from the configured key. Check compatibility with your deployed Medusa version and policies. [Medusa admin authentication](https://docs.medusajs.com/api/admin/)

Set the `medusa` section as follows.

```json
{
  "baseUrl": "https://your-backend.example",
  "apiKey": "YOUR_SECRET_ADMIN_API_KEY",
  "storefrontUrl": "https://your-store.example"
}
```

Use the backend origin as `baseUrl`, without appending `/admin`. Set `MEDUSA_STOCK_LOCATION_ID` in `.env` to the location used by your own fulfillment workflow. Configure catalog SKUs to agree across Mission Control and Medusa. Review the fulfillment provider, shipping-option IDs, and inventory assumptions in `medusa-fulfillment.js` before enabling writes. `STOREFRONT_URL` can configure storefront revalidation where that workflow is implemented.

## QuickBooks Online

Create an Intuit app and select the correct sandbox or production credentials for the company you will authorize. Register the exact callback URL, including scheme, host, port, and path. Intuit uses OAuth 2.0 with registered application credentials and user authorization. [Intuit credentials](https://developer.intuit.com/app/developer/qbo/docs/get-started/get-client-id-and-client-secret), [OAuth flow](https://static.developer.intuit.com/output_html/qbo/docs/develop/authentication-and-authorization/oauth-2.0.html)

Set these `quickbooks` fields before starting the flow.

```json
{
  "clientId": "YOUR_CLIENT_ID",
  "clientSecret": "YOUR_CLIENT_SECRET",
  "redirectUri": "http://localhost:3001/api/integrations/quickbooks/callback",
  "scopes": "com.intuit.quickbooks.accounting",
  "realmId": "",
  "accessToken": "",
  "refreshToken": "",
  "expiresAt": "",
  "environment": "sandbox"
}
```

Use a redirect accepted by Intuit for your application/environment. Restart the server, open Accounting, and use the QuickBooks connection/reconnection flow. The callback exchanges the grant and saves company/token information. Sync accounts, transactions, and reports, then compare them with the company books. Local reporting reads the saved ledger after synchronization. Switching environments requires the matching Intuit credentials and company authorization.

## Catalog, SKU mapping, and sliced files

Create your own products, parts, filament inventory, and bills of materials through the database/inventory pages. Match product SKUs to the SKUs returned by your sales platforms. Set costs, quantities, and product variants for your own process. No original catalog or stock is bundled.

Set `PRINTGEEK_PRODUCTS_ROOT` to your local or mounted product directory. Its default is `data/products`. The current SKU path resolves sliced files from that filesystem tree. Use the fields expected by `print-files-api.js` and `find_sliced_print_file.py`, including matching SKU folders and `.gcode.3mf` output. Test one SKU lookup and verify the returned plates, material, and file before sending it to hardware.

A legacy Google Drive filename helper remains in `lookup_print_file.py`; it is separate from the current local SKU workflow. It needs the Google setup below. Some historical migration/seed helpers have been excluded, so enter your own catalog or build an importer suited to your data.

## Google Sheets and optional Drive helpers

Enable the relevant Sheets/Drive APIs in your own Google Cloud project. Create a service account, store its JSON key outside version control, and explicitly share the target sheet or Drive resources with that service account. Cloud IAM roles alone do not grant access to a spreadsheet. [Google Workspace credential setup](https://developers.google.com/workspace/guides/create-credentials)

Install the optional Python packages.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install google-api-python-client google-auth google-auth-httplib2 google-auth-oauthlib
```

Configure `GOOGLE_APPLICATION_CREDENTIALS` with the key file path, `GOOGLE_PARTS_SPREADSHEET_ID` with your own sheet ID, and `GOOGLE_PARTS_SHEET_NAME` with its tab name. `check_parts.py` uses timestamp-based tracking and expects the request-table columns its code reads. Review your headers before syncing. Restart the Node process after `.env` changes so child helpers inherit them.

Drive backup uploads need a writable folder, appropriate account permissions/storage, and the optional backup settings in the deployment guide. Reading a shared sheet successfully does not validate Drive upload permissions.

## Bambu LAN printers

Enable LAN access in the printer's network settings as supported by your model/firmware. Record your printer's LAN address, serial, model, and LAN access code. Add an entry to the ignored `data/lan-printers.json` list.

```json
[
  {
    "name": "Printer 1",
    "ip": "192.0.2.20",
    "serial": "YOUR_PRINTER_SERIAL",
    "model": "P1S",
    "access_code": "${BAMBU_ACCESS_CODE_PRINTER_1}"
  }
]
```

The address above is a documentation placeholder. Replace it with your actual printer address and put the code in `.env` as `BAMBU_ACCESS_CODE_PRINTER_1`. The variable suffix derives from the uppercased printer name with non-alphanumeric characters replaced by underscores.

The implementation uses MQTT for status/commands and FTPS for file upload. Camera feeds and cross-network uploads may need additional relays. Enable background workers, restart, and verify read-only status first. Validate plate selection and AMS mapping with a controlled print before using the production queue.

## Bambu Cloud and Bambu Connect

These paths are experimental. The cloud code was built against observed Bambu services and assumes a region-specific API/MQTT configuration. There is no complete account-login wizard in this release. It expects a locally obtained `data/bambu-cloud-tokens.json` with `accessToken`, `refreshToken`, expiry metadata, and user identity as required by the implementation. Region, token acquisition, and firmware changes can require source changes. `BAMBU_CLOUD_PRINTER_PATTERN` optionally narrows the printers used by the cloud-status path.

The Bambu Connect path drives the installed desktop app through a helper and local socket. It depends on macOS, the desktop app version, a user-session process, and GUI/automation permissions. Review `bambu-connect-helper.js`, `bambu-connect.js`, and the selected scripts before installing a persistent helper. The clean release does not install a machine-specific background service automatically.

## Dedicated Chrome session, Pirateship, and inbox

Install Chrome or Chrome for Testing. `puppeteer-core` attaches to an existing browser and does not download one. Run a separate browser profile with debugging bound to loopback. For example, on macOS, from the repository directory.

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=18800 \
  --user-data-dir="$PWD/data/browser-profile"
```

Modern Chrome requires a non-default data directory for these debugging switches. The dedicated profile stores its own account sessions. [Chrome remote-debugging changes](https://developer.chrome.com/blog/remote-debugging-port)

Sign in manually to the sites you will use within that profile. Pirateship workflows use import, shipping, rate, history, and label pages. Etsy/eBay inbox workflows use their corresponding signed-in web pages. These are browser automation paths and rely on current page layouts. Set `INBOX_POLLER=on` together with enabled background workers when ready to poll messages.

Keep the debugging endpoint local. Check `http://127.0.0.1:18800/json/version` if the app cannot attach. A successful connection does not establish that the right site account is signed in or that selectors still match. Review label-purchase and message-send actions carefully because they affect real accounts.

## Packing slips, labels, and USPS pickup

Download mode is the initial print mode. Packing-slip PDF generation still needs the configured browser renderer. Test rendering and inspect the document before enabling relay printing.

The relay adapter reads `data/printpi.json` and `PRINTPI_URL`. It can send PDFs to configured HTTP endpoints or CUPS queues. The built-in path conventions are assumptions you may need to adapt. Example shape.

```json
{
  "baseUrl": "http://your-print-relay.local",
  "brother": {"path": "/print/brother", "method": "POST", "contentType": "application/pdf"},
  "rollo": {"path": "/print/rollo", "method": "POST", "contentType": "application/pdf"}
}
```

Choose `MC_PRINT_MODE=relay` only after the queue names, server address, PDF handling, and paper sizes have been tested. Configure `PACKING_SLIP_NOTE`, `SUPPORT_EMAIL`, and store/email identity for your business. Shipping-label overlays require both `SHIPPING_LABEL_BOTTOM_LOGO` and `SHIPPING_LABEL_CORNER_LOGO` if you want custom branding.

USPS pickup automation requires the `USPS_PICKUP_*` contact/address fields in `.env`. It is browser-driven and must be reviewed against the current form. Do not inherit another operator's shipping profile or pickup details.

## Email

Set `RESEND_API_KEY` and `MC_EMAIL_FROM` to your own verified sender. The app uses Resend for supported transactional/onboarding messages. `PUBLIC_BASE_URL`, `STORE_PUBLIC_URL`, and `SUPPORT_EMAIL` supply application/business links and contact information where used. Test with an address you control before enabling customer-facing messages. [Resend domain setup](https://resend.com/docs/dashboard/domains/introduction)

## Royalties, contracts, payouts, and STEP previews

Populate your own author/user associations, royalty arrangements, and contract template before relying on collaborator totals. Inspect `royalties.js`, `royalty-contracts.js`, and `contract-terms.js` to align them with your business. The Venmo adapter uses an unofficial API helper, and a complete authentication bootstrap is still needed in this cleaned release. Avoid enabling payment actions until you have implemented and verified your own account flow.

Optional STEP rendering uses `occt-import-js`. The historical bundled renderer is excluded. If you need it, install a suitable upstream version in your local tooling and place its `dist/occt-import-js.js` and corresponding `.wasm` under `public/vendor/occt/`. Those files are ignored. Follow the renderer's LGPL terms, including source/relinking obligations that apply to your distribution. STL preview uses the separately attributed Three.js components.
