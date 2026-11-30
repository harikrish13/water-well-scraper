# 03 — Local Web UI

A small local app for starting runs, watching their progress, browsing past runs, and managing
credentials. It calls the same `RunManager` as the CLI ([01](01-architecture.md)).

## Server

- Fastify, started by `well-scraper ui`. Listens on **127.0.0.1 only**. Port from config `ui.port` (default 4300).
- Serves the built Preact app from `dist/web` and a JSON API under `/api`.
- **Request protection**: at startup the server generates a random token and opens the browser at
  `http://127.0.0.1:4300/?t=<token>`. The app stores the token in `sessionStorage` and sends it as the
  `X-WS-Token` header. The server rejects `/api` requests that have a wrong token, or an `Origin` header
  that is not the server's own origin. This blocks other websites open in the same browser from driving
  the local API.
- Runs are queued. At most `ui.maxConcurrentRuns` (default 1) run at the same time. Queued runs show as `queued`.
- Run state lives in memory while the server is up. History is rebuilt from `run-summary.json` files in `outputDir`.

## HTTP API

| Method & path | Body / query | Returns |
|---|---|---|
| `GET /api/states` | — | `[{abbr, name, fips, supported: boolean}]` (`supported` = has state-specific adapters) |
| `GET /api/states/:abbr/counties` | `?q=` | `[{name, fips, geoid}]` |
| `GET /api/sources` | `?state=TX` | Adapter list with data types, strategy, and credential status |
| `POST /api/runs` | `{state, county, data[], sources[], since?, until?, maxRecords?}` | `{runId}` (202). A bad state/county returns 400 with suggestions. |
| `GET /api/runs` | `?state&county&limit` | Run list (newest first) |
| `GET /api/runs/:id` | — | Run status + summary (once finished) |
| `GET /api/runs/:id/events` | — | **SSE** stream (see below) |
| `POST /api/runs/:id/cancel` | — | 202 |
| `GET /api/runs/:id/files` | — | File list from the manifest |
| `GET /api/runs/:id/files/*` | — | File download. The path must resolve inside that run folder (prevents path traversal). |
| `GET /api/credentials` | — | `[{key, adapters[], required, configured, origin}]`, never values |
| `PUT /api/credentials/:key` | `{value}` | Stores the value in the OS credential store. Returns 204. |
| `DELETE /api/credentials/:key` | — | Removes it from the OS credential store |
| `GET /api/health` | — | `{version, playwright: ok, ...}` (a subset of `doctor`) |

### SSE events (`/api/runs/:id/events`)

Each event is `event: <type>` with `data: <json>`. When a client connects, the server first replays the
current state, then streams new events.

| Event | Data |
|---|---|
| `run.status` | `{status, phase}`; phases: resolve, plan, preflight, fetch, normalize, dedupe, write, report |
| `adapter.status` | `{adapterId, status, counts: {wells, levels, quality}, requests, retries, elapsedMs}` |
| `log` | One log line (level ≥ info, already redacted) |
| `run.finished` | The full `run-summary.json` |

Throttle `adapter.status` to at most 4 events per second per adapter.

## Data API

Read-only endpoints over everything stored in `outputDir` (the day-grouped datasets of [09](09-output.md)). They are served by the same
local server and protected the same way (token + same-origin). For scripts, set a fixed token as the credential `WS_API_TOKEN`
(env, `.env`, or `well-scraper creds set WS_API_TOKEN`) and send it as `X-WS-Token`. Without one, the server picks a random token at start-up.

| Method & path | Returns |
|---|---|
| `GET /api/data` | Self-description of the endpoints |
| `GET /api/data/days` | `[{day, state, county, geoid, totals, runs, updatedAt}]`: every day × county with data |
| `GET /api/data/days/:day` | That day's counties with totals by source and method, duplicate counts, contributing runs, and files |
| `GET /api/data/wells` · `/levels` · `/quality` | `{type, total, offset, limit, returned, records[]}`. Each record gets `collected_day`. |
| `GET /api/data/wells/:wellUid` | `{well, seenOnDays, levels[], quality[]}` |

Query parameters (all optional): `day`, `from`/`to` (day range), `state`, `county` (needs `state`; resolved through the Census list),
`source` and `method` (comma lists, e.g. `method=browser,download`), `well_uid`, `since`/`until` (measurement/sample dates, for levels
and quality), `limit` (default 1,000, max 100,000), `offset`, `format=json|csv`. Bad input → 400 with suggestions.

```bash
curl -H "X-WS-Token: $WS_API_TOKEN" "http://127.0.0.1:4300/api/data/levels?state=OK&county=Texas&since=2015-01-01&format=csv"
```

## Screens

1. **New run**
   - A state dropdown. The 5 supported states are listed first. Other states are marked "USGS/WQP only".
   - County typeahead from `/api/states/:abbr/counties`.
   - Data-type checkboxes (wells, levels, quality).
   - Source checkboxes, filtered by state and data types. Each shows its strategy badge and credential status. An unconfigured required key shows "needs credential" and links to the Credentials screen.
   - Optional date range and an "Advanced" section (max records, no cache, headed browser).
   - **Start** posts the run and navigates to its Run detail screen.
2. **Run detail**
   - Header: state, county, runId, status pill, elapsed time, and a Cancel button.
   - A table with one row per adapter: status, the three counts, requests, retries, and duration.
   - A live log panel with a level filter (info/warn/error) and auto-scroll toggle.
   - When the run finishes: the summary (rendered from `run-summary.json`), a file list with download links, and an "Open folder" hint showing the path.
3. **History**: a filterable table of past runs (date, state, county, status, record totals). Click a row to open its Run detail.
4. **Credentials**: the table from `GET /api/credentials` with Set (password input) and Delete actions. It shows the origin (`env`, `.env`, `user .env`, `keyring`). Values set in env/.env are read-only in the UI and show the label "managed in .env".

## Non-functional

- No external CDN calls. All assets are bundled.
- Works in current Chrome, Edge, and Firefox.
- Tables with more than 500 log lines are virtualized, or the panel keeps only the last 2,000 lines in memory. The full log stays in the file.
