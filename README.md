# Dock of the Bay Seafood

A small Angular storefront with a Node.js API and SQLite database. The familiar burgundy, cream, crab logo, and family photos come from the original site.

## Local preview

With Docker Desktop running, from this repository:

```sh
docker compose up --build -d
```

- Storefront: http://localhost:8080
- Daily list and checkout: http://localhost:8080/order
- Admin: http://localhost:8080/admin
- Original site for comparison: http://localhost:8080/legacy/index.html

Local admin password: `dock-local-preview`. You can override it by copying `.env.example` to `.env` and changing `ADMIN_PASSWORD`. Restart the container after changing configuration. The preview binds only to localhost.

The first launch seeds a sample menu for the current Maryland date: regular males, jumbo males, and females by the dozen and bushel; soft crabs by the dozen; and J.O. Crab Spice by the container. Sample prices and quantities are labeled in the interface; they are not actual availability or current business prices. Enter the actual spice container size in admin. Seeding happens once per database. For an empty database, set `SEED_DEMO=false` before the first launch. If demo data already exists, hide those items in admin and enter real inventory before using this for business.

```sh
docker compose down
```

Stopping or rebuilding preserves the database in the `stand-data` Docker volume. Do not use `down -v` unless you intend to erase all local orders and inventory. Back up the volume before putting real customer information in it.

## Running the stand

1. Sign in at `/admin` and choose the stand day.
2. Under **Daily items & prices**, add each item, selling unit, price, and total quantity. Check **Show on the customer's daily list** to publish it.
3. For the next day, choose an empty date and copy a previous day's list. Copied items are hidden drafts: review stock and prices, then publish them individually.
4. Customers choose a pickup date from published menus and send a request with a name and phone number. Pickup is at 4 Friendship Road. A request is explicitly awaiting phone confirmation.
5. Refresh **Pickup requests**, call the customer, then confirm, mark ready, and mark picked up. Cancelling returns the held stock.

Pending, confirmed, ready, and picked-up orders all consume that day's stock. Picked-up inventory stays consumed. Requests remain held until someone cancels them; there is no automatic expiry. The stock field is the total daily quantity, including held units. Admin cannot lower it below existing holds. Available stock is total minus held quantities.

Prices and totals are calculated on the server in integer cents. Saved order lines preserve their prices even if the menu changes. Checkout uses an idempotency key and a SQLite transaction to prevent duplicate requests and overselling. Totals are estimates; taxes, variable weights, and final pickup totals are not calculated in this first version.

Payment and fulfillment are stored separately. The app collects no card data and sends no automatic emails or texts. Pay-at-pickup orders remain unpaid in the app; marking them picked up does not claim a payment was taken. Confirmed orders can optionally get a Square Sandbox checkout link as described below. This build cannot process production payments.

## Development and checks

Node.js 24 is required; Docker supplies it without changing the Mac's Node installation.

```sh
npm ci
npm run build
npm test
ADMIN_PASSWORD=a-long-local-password SEED_DEMO=true npm start
```

For Angular live reload, run the backend on port 3000 and `npm run dev` in another terminal. Visit http://localhost:4200; its proxy routes `/api` to the backend.

`server/orders.test.mjs` checks admin authentication, cross-origin rejection, server-owned pricing, idempotency, concurrent stock limits, atomic basket failure, cancellation, fulfillment, daily menu copying, and database persistence.

## Square Sandbox checkout

Save these values in the ignored local `.env` file. Keep existing admin settings. Never commit or put access tokens into Angular source.

```dotenv
SQUARE_ENVIRONMENT=sandbox
SQUARE_ACCESS_TOKEN=your_sandbox_access_token
SQUARE_LOCATION_ID=your_sandbox_location_id
```

Rebuild/restart with `docker compose up --build -d` after configuration changes. Docker passes the secrets only to the backend at runtime; `.env` is excluded from the image. Native `npm start` also loads `.env` on Node.js 24. The Square client always uses `connect.squareupsandbox.com`, pins API version `2026-11-18`, and refuses production mode.

1. Sign in to admin and use **Test Square connection** to validate the credentials and active USD Sandbox location.
2. Confirm a pickup request.
3. Review **Agreed payment total**, including any applicable taxes or agreed adjustments. The app does not calculate tax automatically.
4. Choose **Create Square test payment link**. Open or copy the resulting Square-hosted checkout URL. Link delivery is manual; the app sends no messages.
5. The Sandbox link opens Square's **Checkout API Sandbox Testing Panel**. Choose **Next**, then **Test Payment** to simulate a completed payment. **Preview Link** shows the customer-facing checkout design but cannot take a payment. This Sandbox flow does not charge a real card.
6. The server checks outstanding Square payments automatically about every 20 seconds. Admin refreshes its list every 10 seconds while visible, so the order changes to **Paid** without clicking anything. **Check payment** remains available for an immediate check. A browser redirect is never treated as proof of payment.

Payment-link delivery can be manual or use the test-only Twilio setup below. With SMS configured, **Confirm & text test link** confirms the request, creates checkout, and submits the text in one action. A plain **Confirm for payment at pickup** does not text or create checkout. Creating a payment link alone also does not send a message.

Background checks continue with admin closed while the server is running, process up to five outstanding orders per pass, skip completed/cancelled orders, and retry temporary errors on later passes. Existing payment validation and per-order locking are shared with manual checks and webhooks. Admin refreshes preserve an agreed total being typed and pause while editing inventory. Large backlogs or a slow Square response can take longer than one pass.

Checkout uses saved order lines, with a separately itemized adjustment/discount when the agreed amount differs from the original estimate. It exports the order reference, item descriptions, and pickup date to Square; it does not export customer names, phone numbers, or notes. Amounts and idempotency keys are persisted before the API call so retries and restarts recover the same checkout. The amount is fixed when creation begins.

The backend verifies the Square order, location, USD currency, completed payment amount, and refunds. Paid or partially refunded orders cannot be cancelled until refunded through Square and checked again. Unpaid checkouts must be cancelled in Square and reconciled before releasing stock. Failed or uncertain cancellations keep the stock held. Orders with Square checkout require a completed payment before being marked picked up. Local fulfillment statuses are not mirrored into Square fulfillment in this version.

### Optional automatic notifications

Automatic background payment checks work locally without public hosting. For immediate event-driven updates, including refunds on already paid orders, optionally configure a public HTTPS callback at `/api/square/webhook`, subscribe to payment and refund events in the Square Sandbox developer console, and set:

```dotenv
SQUARE_WEBHOOK_SIGNATURE_KEY=your_webhook_signature_key
SQUARE_WEBHOOK_NOTIFICATION_URL=https://your-host/api/square/webhook
```

The exact notification URL must match Square's subscription. The raw request signature is verified before the event is accepted, and the backend fetches the current payment/order from Square. Duplicate or out-of-order events cannot overwrite payment state based on an old event payload. Without both settings the endpoint is disabled. No tunnel or public exposure is set up automatically.

### Test SMS with Twilio

Twilio's current trial only sends predefined messages. A custom payment link is rejected with code `572006`; upgrade the account and configure an owned sending number before testing payment-link delivery. Trial numbers cannot be kept after upgrading. Complete any sender registration Twilio requires. The site keeps the confirmed request and checkout link when SMS fails, so you can retry the same order after correcting the account setup.

Add these settings to the private `.env` file and restart Docker. The actual test recipient belongs only in `.env`, not source control.

```dotenv
SMS_ENABLED=true
SMS_MODE=test
SMS_TEST_TO=your_approved_test_mobile_in_international_format
TWILIO_ACCOUNT_SID=AC_your_account_sid
TWILIO_API_KEY_SID=SK_your_restricted_api_key_sid
TWILIO_API_KEY_SECRET=your_private_key_secret
TWILIO_FROM_NUMBER=your_twilio_sending_number_in_international_format
```

Use a US1 Restricted API key with only **Messaging > Messages > Create, Read, List** permissions. The API key SID and secret authenticate requests; the Account SID identifies the account in the API URL. The sending number must be assigned to Twilio; a personal mobile number is the recipient, not the sender.

This build supports only SMS test mode. Every text goes to `SMS_TEST_TO` regardless of the order's phone number. Only Square Sandbox links can be texted. Messages contain a TEST prefix, order reference, agreed amount, and payment link; customer names, notes, and phone numbers are not exported to Twilio.

After checking stock and the agreed amount, choose **Confirm & text test link**. SMS delivery is tracked separately from confirmation and payment: **Queued with Twilio** does not mean **Delivered**. Admin refresh and the background delivery checker update the state automatically. **Check SMS delivery** can also refresh immediately. A definitive failure can be retried with **Retry test SMS**. An uncertain network outcome is not automatically resent: the app first looks for the previously submitted message to avoid duplicates.

Twilio trial accounts may require verified recipients and limit messages to predefined templates. Custom payment-link texts may require upgrading and completing sender verification. The app cannot bypass carrier or trial restrictions. A successful API connection only verifies the key and List permission; an actual delivery confirms that the sender and Create permission are working.

### Payment checks

`npm test` includes isolated payment tests covering auth, confirmed-order gating, concurrent creation, restart recovery, provider errors, payment validation, refunds, cancellation races, and signed callbacks. These tests use a fake Square adapter and never charge anything.

`npm run test:square` is an explicit live Sandbox integration check. It uses a temporary local database, creates a Square-hosted checkout, opens the test draft order through the Orders API, makes a simulated $1 payment with a Square test token, verifies it as paid, and requests a Sandbox refund. This API-only test does not operate the hosted checkout UI; use the Sandbox Testing Panel above for that. Those test records remain visible in the Square Sandbox account. With Docker:

```sh
docker compose run --rm --no-deps web npm test
docker compose run --rm --no-deps web npm run test:square
```

## Render demo deployment

`render.yaml` defines one Docker web service with 512 MB RAM and a 1 GB persistent disk mounted at `/app/data`. It deploys the `render-demo` branch. The existing GitHub Pages site on `master` stays separate. Automatic deployments are disabled, so pushing code alone does not redeploy the demo.

1. In Render, create a **Blueprint** from this repository's `render-demo` branch. Review the paid service and disk before creating it.
2. Render generates a unique `ADMIN_PASSWORD`. Retrieve it privately from the service's **Environment** page; the local preview password will not sign in to the hosted demo.
3. Open the service's HTTPS address. Admin is at `/admin`. The first launch creates the sample crab menu; the demo database starts fresh and does not contain the local test orders.
4. Edit the daily menu in admin. Orders and items persist on the attached disk across restarts and deployments. Sessions expire on restart, so sign in again afterward.
5. To update the service, push reviewed changes to `render-demo` and choose **Manual Deploy** in Render.

Payment processing and SMS start disconnected. To test Square, add `SQUARE_ACCESS_TOKEN` and `SQUARE_LOCATION_ID` privately in Render's Environment settings, using Sandbox values only. Add optional webhook settings after the hosted URL is known; background payment checks work without a webhook. Twilio settings are optional: keep `SMS_MODE=test` and `SMS_TEST_TO` set to the approved test mobile. Set `SMS_ENABLED=true` in Render to enable the test integration; Twilio trial accounts still reject custom payment-link messages. Credentials, the test recipient, and `SMS_ENABLED` are managed directly in Render. The Blueprint omits those values so future syncs preserve the service's private settings. Never copy `.env`, database files, or local test records into GitHub.

The Blueprint uses HTTPS-only admin cookies and a new admin password. Keep this as a demonstration with sample prices until the business is ready to accept real orders. Back up SQLite with a database-aware backup before using the service for business; provider disk snapshots do not replace a verified database backup. Run only one instance with the current SQLite setup.

## Before public hosting

This is a local prototype. Choose hosting and backups, remove sample inventory, set a unique admin password, and serve over HTTPS with `COOKIE_SECURE=true`. Sessions currently live in memory and expire after eight hours or a restart. Confirm business hours, actual prices, sales tax handling, pickup rules, and customer contact procedures before accepting real requests.

The original root HTML/CSS files and photos are retained. The new frontend is in `src/`, the API is in `server/`, and `dist/` is generated. The previous Nginx configuration is retained as a reference but is no longer used by Docker.
