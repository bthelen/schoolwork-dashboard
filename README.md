# Schoolwork Dashboard

One page per student showing what is not turned in, what is due this week, what is awaiting a grade, and what is graded, pulled from Frontline (Austin ISD parent and student self-serve). Requirements and design notes are in `design_doc.md`.

## How it works

- **Scraper** (`src/scraper/frontline-http.ts`): replays Frontline's form posts with `fetch` and parses the HTML with cheerio, no browser. Parent logins scrape each child in parallel (~10 seconds); student logins scrape the signed-in student directly. How the site behaves, and the gotchas, are in `docs/http-scraper.md`.
- **What is read**: each student's Report Cards tab (not Progress Reports, whose figures lag). Grades and assignments are for the current 9 weeks only.
- **Auth & Privacy (Stateless Encrypted Cookie)**: any Austin ISD parent or student signs in directly with their Frontline username and password. Credentials are validated against Frontline (~1 s) and stored only in an `HttpOnly`, `SameSite=Lax`, `Secure` cookie encrypted with **AES-256-GCM** using a key derived from `SESSION_SECRET`—never in a database. Sessions last ~400 days with daily sliding renewal. If a user changes their Frontline password, the next refresh clears the cookie and prompts them to sign in again.
- **Per-account snapshots**: each account's latest scrape is cached in a bounded in-memory LRU pool and stored encrypted at rest (AES-256-GCM) under an opaque HMAC-derived key (local files in dev, GCS objects with a 7-day lifecycle expiration in production). No database. Signing out deletes the account's cached snapshot immediately.
- **Freshness & limits**: opening the dashboard serves the cached snapshot immediately and starts a background scrape if it is older than 30 minutes. **Reload** forces a scrape (at most one per minute per account, single-flight). Outbound scrapes are capped globally (`MAX_CONCURRENT_SCRAPES`, default 4) and `/auth/login` is rate-limited per IP (10 attempts / 15 min).
- **Status rules** (`src/domain/classify.ts`): Frontline has no "turned in" flag, so status comes from the grade value. `msg` = not turned in. Blank after the due date or `PND` = awaiting status. Blank before the due date (or undated) = upcoming. A score or `PRF` = graded. An unrecognised code is shown under awaiting status with the code visible.

## Local development

Needs Node 22+ (this repo was built on Node 26 via asdf).

```bash
npm install

npm test                 # unit + API tests
npm run typecheck
npm run scrape           # one real scrape -> fixtures/raw/snapshot.json (needs FRONTLINE_USER / FRONTLINE_PASS)

# run the app locally (sign in with any Frontline account, or click "Dev sign-in" if .envrc is loaded)
SESSION_SECRET=$(openssl rand -hex 24) PORT=8099 npx tsx src/server.ts
```

If you source `.envrc` containing `FRONTLINE_USER` and `FRONTLINE_PASS` in non-production mode, the login screen shows a one-click **Dev sign-in (.envrc)** button (always disabled when `NODE_ENV=production`).

`fixtures/` and `data/` hold real student data and are git-ignored.

| Variable | Purpose |
|---|---|
| `SESSION_SECRET` | **Required.** 32+ characters (or comma-separated secrets for zero-downtime key rotation: first encrypts, any decrypts) |
| `SNAPSHOT_BUCKET` | GCS bucket for encrypted per-account snapshots (local dir `data/snapshots/` when unset) |
| `SNAPSHOT_DIR` | Local directory for snapshots when `SNAPSHOT_BUCKET` is unset (default `data/snapshots`) |
| `MAX_CONCURRENT_SCRAPES` | Global cap on simultaneous outbound Frontline scrapes (default `4`) |
| `FRONTLINE_USER`, `FRONTLINE_PASS` | Local dev only: used by `npm run scrape` and the optional local-only dev sign-in button |
| `FRONTLINE_ACCOUNT_TYPE` | Local dev only: `parent` (default) or `student` |

## Deploying to Google Cloud Run

1. **Create a Google Cloud project** with billing enabled, and install/authenticate `gcloud` (`gcloud auth login`).
2. **Deploy** (the script is idempotent):
   ```bash
   PROJECT_ID=your-project ./scripts/deploy.sh
   ```
   It enables the APIs, creates a runtime service account, a private GCS bucket (with a 7-day auto-expiration rule), and a `session-secret` in Secret Manager, then builds the image with Cloud Build and deploys. No OAuth setup or Frontline credentials are required on the server.
3. **Open the printed service URL** and sign in with any Austin ISD Frontline parent or student account.

### Cost

Everything scales to zero. Expected cost for low/moderate use is well under a few dollars a month:

- Cloud Run: no charge while idle. CPU is always allocated while an instance is up (needed so background scrapes are not throttled), using one vCPU and 512 MiB.
- GCS: tiny encrypted snapshot objects that auto-delete after 7 days of inactivity.
- Secret Manager: one secret (`session-secret`), within the free tier.
- Cloud Build / Artifact Registry: a few cents per deploy; storage for one image is pennies.

### Operating notes

- `--max-instances 1` keeps per-account refresh locks and login rate limiting in process while capping costs. Because sessions are stateless encrypted cookies and snapshots live in GCS, raising `--max-instances` works without a database if you ever need more capacity (at the trade-off of per-instance rate limiting/locks).
- **Key rotation**: to rotate `SESSION_SECRET` without logging users out, prepend the new 32+ char secret as `NEW_SECRET,OLD_SECRET` in Secret Manager; active users are transparently re-encrypted on their next request, after which `OLD_SECRET` can be removed.
- If Frontline changes its pages, the dashboard shows a red banner with the error and keeps the last good data. Re-run `npm run scrape` locally to debug. Every scrape logs `scrape ok seconds=N` (or `scrape failed` / `scrape auth_failed`) with no usernames or passwords logged.
- Logs: `gcloud run services logs read schoolwork-dashboard --region us-central1`.
