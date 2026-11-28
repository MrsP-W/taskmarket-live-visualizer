# Taskmarket Live Market Visualizer (`TSK-BRK611AN`)

A read-only, mobile-first public dashboard for Taskmarket across **Tempo (`4217` · OUSD)** and **Base (`8453` · USDC)**.

- **Live HTTPS URL**: https://taskmarket-visualizer-brk611an.netlify.app/
- **Public Repository**: https://github.com/MrsP-W/taskmarket-live-visualizer
- **License**: MIT ([LICENSE](./LICENSE))

## Architecture & Refresh Cadence

- **Frontend (`public/`)**: Zero-dependency vanilla HTML/CSS/ES modules following the Taskmarket brand kit (self-hosted fonts and marks, strict CSP, no wallet connection, no third-party tracking or third-party logos).
- **Serverless Snapshot Engine (`netlify/functions/`, `lib/`)**:
  - `netlify/functions/refresh-scheduled.mjs` runs every **30 minutes** (`*/30 * * * *`) via Netlify Scheduled Functions.
  - Upstreams are fetched server-side for both chains (`4217` and `8453`) across all four ranges (`7d`, `30d`, `90d`, `all`) and persisted into **Netlify Blobs** (`taskmarket-snapshots`).
  - Weekly distinct posters (`weeklyPosters`) and cohort growth decomposition (`posterCohorts`: `new`, `retained`, `returning` per UTC Monday week) are backfilled incrementally across runs with a persisted cursor and newest-task watermark so refreshes finish well within Netlify's 30-second execution limit.
- **API Endpoint (`netlify/functions/dashboard.mjs`)**:
  - `GET /api/dashboard?chainId=4217|8453&range=7d|30d|90d|all` reads the latest persisted snapshot from Netlify Blobs and serves it with `Cache-Control: public, max-age=60`.
  - If a refresh fails, stale snapshots up to 1 hour old are served with `coverage.cache.stale = true` and `coverage.cache.reason`; older or missing snapshots return HTTP `503` instead of invented values.

## Upstream Endpoints Used

- `https://api.taskmarket.dev/api/market/stats`
- `https://api.taskmarket.dev/api/stats/breakdowns`
- `https://api.taskmarket.dev/api/stats/platform-time-series`
- `https://api.taskmarket.dev/api/stats/activity-heatmap`
- `https://api.taskmarket.dev/api/stats/activity-feed`
- `https://api.taskmarket.dev/api/tasks`

Each response includes `asOf` and `coverage` explaining endpoint scopes (including unverified chain filtering on upstream aggregates and mixed-chain `activityFeed` items). Raw 6-decimal integer token amounts are preserved with `BigInt` formatting, and token symbols (`OUSD` / `USDC`) are applied only when the amount's chain is established.

## One-Command Deploy

Requires Node.js 26+ and a linked Netlify site (`npx netlify-cli login && npx netlify-cli link`):

```bash
npm install && npx netlify-cli deploy --prod --dir=public --functions=netlify/functions
```

## Local Development & Tests

```bash
npm test      # Runs 25 offline unit tests (node --test)
npm start     # Starts local server on http://127.0.0.1:3000/ (set PORT to override)
```

No buyer submission, login, or wallet connection is performed by this application.
