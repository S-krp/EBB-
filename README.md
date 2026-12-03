# EBB Watch

A dark-mode natural gas operations dashboard for notices published on public pipeline Electronic Bulletin Boards. Use the table or card layout, search the title or notice body, filter by board, type and posted date, and open any notice to see its full text and original posting.

## Run locally

Requires Node.js 22.13 or newer (Node 24 recommended).

```sh
npm ci
npm run sweep       # initial live ingestion
npm run dev         # http://localhost:3000
```

No variables are required for local development. SQLite defaults to `.data/notices.sqlite`; the app creates its tables automatically. To run the production build locally: `npm run build && npm start`.

The dashboard and feed are public. To enable **Run sweep**, set a strong, random server-side `MANUAL_SWEEP_SECRET` separate from `CRON_SECRET` (in `.env.local` for local development). Enter it at the dashboard prompt, or send it as an `Authorization: Bearer <token>` header with `POST /api/sweep`. The dashboard keeps the token for the current tab and forgets it if the server rejects it. When the secret is unset, manual HTTP sweeps are disabled; the CLI and scheduled sweeps do not need this secret.

Boards are independent: an upstream failure is shown in Board Status without clearing notices or the last successful sweep. A healthy board can report zero notices. The feed refreshes every minute. `/api/feed` sends an `ETag` per query, so unchanged polls can return an empty `304 Not Modified`. A successful sweep deletes a board's notices that are no longer posted on it once both their posted date and their end date are more than 90 days old; undated and open-ended notices are kept.

Without paging parameters, `/api/feed` still returns every matching notice. Pass repeatable `board` and `category` values (for example, `?category=OFO`) to narrow the results. The dashboard also uses `q` (text search, at most 200 characters and 16 search terms), `pid` (location IDs), `critical=1`, and inclusive Central dates `from` and `through` (`YYYY-MM-DD`). Add `limit` (1–100, defaults to 25 when only `offset` is set) or `offset` (defaults to 0) to get a page. Paged responses add `paging` with the applied `limit`, `offset`, matching `total`, and `nextOffset` (`null` on the last page), plus whole-feed `counts` for the dashboard. Each feed notice carries `lifted`, true when its title says the order was lifted, rescinded, cancelled or terminated.

All sweeps share a 270-second work budget. Set `SWEEP_TIMEOUT_MS` to a smaller positive integer in milliseconds to shorten it. Once the deadline expires, the sweep cancels upstream requests and does not start new board writes. Already-saved boards are kept; boards that could not be saved are reported as timed out in the sweep result without replacing their stored status. In-flight database work and lock cleanup may take longer.

## Sources and coverage

| Board | Public source and scope |
| --- | --- |
| EPNG, NGPL, GCX, PHP | Kinder Morgan public DART informational postings: Critical, Non-Critical, and Planned Service Outage; the first window rendered by each board's notice grid |
| Enbridge LINK | LINK's public current Critical Notices listing and the per-pipeline notice body endpoint |
| Transwestern, Oasis Pipeline | Energy Transfer iPost Critical, Non-Critical, and Planned Service Outage (assets TW and OPL); current public listings |
| Carlsbad Gateway, Agua Blanca, Matterhorn Express, Waha Gas Storage | WhiteWater's public Quorum Critical and Non-Critical notices with pagination (TSP 701, 401, 502 and 801). Quorum serves notice pages only for Carlsbad, so the other three show no source link |
| Double E | The public Trellis infopost notice list, read with the anonymous session cookie the home page sets |
| Northern Natural Gas | Public Critical and Non-Critical notice JSON, with each notice body from its detail endpoint |

No login-walled boards are queried. The scraper captures the published inline text, not binary attachments; the original link is included for verification. Source timestamps without offsets are interpreted as Central Time. Notices are keyed by board, pipeline and notice ID; rows are only rewritten when their SHA-256 hash or derived fields change.

After upgrading an existing database, run `npm run renormalize` once to refresh stored LINK, Transwestern and Oasis notices that are no longer listed by their boards. Current listings are refreshed by the next sweep.

## Deploy

Settings are documented in [`.env.example`](.env.example). CI runs `npm run lint`, `npm run typecheck`, `npm run test:coverage` (fails below 90% lines, 80% branches or 75% functions) and `npm run build` on Node 24; `npm test` on Node 22.13; `npm run test:pg` against Postgres 16 (set `TEST_DATABASE_URL` to a throwaway database to run it locally; the tests drop its tables); `npm run test:e2e`, a Playwright smoke test of the dashboard against seeded SQLite (run `npm run build` and `npx playwright install chromium` first); and `npm run typecheck`, `npm test` and `npm run build` in `v2/`.

### Railway (Docker)

1. Deploy this GitHub repository as a service. Railway uses `railway.json` and the included `Dockerfile`.
2. Attach a Railway PostgreSQL service and set `DATABASE_URL` to its connection string. Alternatively, for a single replica, mount a volume at `/app/.data` and leave `DATABASE_URL` unset. Persist the volume across deployments and make it writable by the container's `node` user.
3. Under **Networking**, generate a Railway domain; no custom domain is required. To populate a new database from the dashboard, configure `MANUAL_SWEEP_SECRET` and enter it after clicking **Run sweep**. Railway checks database readiness at `/api/health` before routing traffic to the new deployment. The in-process schedule is enabled by default.

The default image runs the standalone server. To run `npm run renormalize` in Docker, build the maintenance image with `docker build --target maintenance -t ebb-maintenance .` and run it with the same database settings or SQLite volume as the application. For example, with `DATABASE_URL` already exported in your shell: `docker run --rm -e DATABASE_URL ebb-maintenance`.

### Vercel

1. Import this repository as two Next.js projects with Node.js 24. Use the repository root for **EBB Watch (v1)** and `v2` as the Root Directory for **Permian Flow (v2)**. Keep Vercel's system environment variables available and use the public production `.vercel.app` domains, without deployment authentication on those domains.
2. For **v1**, in the Production environment set `DATABASE_URL` (or `POSTGRES_URL`) to a persistent PostgreSQL connection string; use a pooled URL if available. The app creates its tables on first use. SQLite is not supported on Vercel. Set a strong random `CRON_SECRET`; Vercel sends it as an Authorization Bearer token to `/api/cron`. Fluid compute is enabled to allow up to five minutes for a sweep. To populate the database from the dashboard after deployment, configure a separate `MANUAL_SWEEP_SECRET` and enter it after clicking **Run sweep**. Check that `/api/feed` returns JSON without signing in.
3. For **v2**, set `V1_NOTICE_FEED_URL` in the Production environment to `https://<v1-production-domain>/api/feed`, then deploy. No Neo4j or capacity feed is required. See [v2's README](v2/README.md) for optional settings.

Sweep slots start at **09:00, 13:00, 18:00, and 22:00 America/Chicago**. The Railway/Node worker uses Central time directly, with retry opportunities at :20 and :40. Vercel uses one daily cron entry per candidate UTC hour, which fits [Hobby's once-daily cron limit](https://vercel.com/docs/cron-jobs/usage-and-pricing). The **Scheduled EBB sweep** GitHub Actions fallback calls the production endpoint at :17 and :47 in each candidate UTC hour for both Central offsets. It uses a short-lived GitHub OIDC token for `S-krp/EBB-` on `main`; no repository secret is needed.

The cron endpoint, including manual workflow dispatch from `main`, targets the latest due slot if it started less than 3 hours 30 minutes ago. The database prevents overlapping sweeps and permits up to three scheduled attempts per slot. A sweep completes the slot when at least one board succeeds and the sweep does not time out; failed boards still report errors and keep their existing notices. A timeout or total failure leaves the slot eligible for retry while it is inside the window and has attempts left.

Use one scheduling setup per database. If a Railway service shares the database used by Vercel cron and its GitHub fallback, set `ENABLE_WORKER=false` on Railway. The worker uses the same database lease and slot check if both are enabled.

Configure deployment-level access controls before exposing a private dashboard.
