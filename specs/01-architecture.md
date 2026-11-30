# 01 — Architecture

## Tech stack

| Concern | Choice | Notes |
|---|---|---|
| Runtime | Node.js ≥ 22 | `engines.node >= 22` (the target machine runs 22 LTS). |
| Language | TypeScript 5.x, ESM | `strict: true`. Build with `tsc`; run in development with `tsx`. |
| Browser automation | `playwright` (Chromium only in v1) | `npx playwright install chromium` runs during setup, and `doctor` checks it. |
| HTTP | Native `fetch` (undici) behind our `HttpClient` wrapper | Rate limiting, retries, disk cache. |
| HTML parsing | `cheerio` | For server-rendered pages. No browser needed for those. |
| Rate limiting | `bottleneck` | One limiter per host. |
| Schemas/validation | `zod` | Normalized records, config, API payloads. |
| CLI | `commander` + `@inquirer/prompts` | Interactive prompts when args are missing on a TTY. |
| Web server | `fastify` + `@fastify/static` | Binds to 127.0.0.1. Uses SSE for progress. |
| Web frontend | Plain HTML + ES modules in `web/` | **Changed from Preact + Vite**: four simple screens didn't justify a second build pipeline. Served as static files by Fastify. |
| Logging | `pino` (+ `pino-pretty` for console) | See [08](08-logging-and-run-report.md). |
| CSV | `csv-stringify` (stream) / `csv-parse` (stream) | Streams to keep memory flat. |
| Zip | `yauzl` | For bulk download sources (TWDB, etc.). |
| Credentials | `dotenv` + `@napi-rs/keyring` | `keytar` is archived and is NOT used. See [07](07-credentials.md). |
| Tests | `vitest` | See [10](10-testing.md). |

## Component diagram

```
              ┌──────────────┐        ┌──────────────────────┐
  user ──────▶│  CLI (cmdr)  │        │ Web UI (Preact SPA)  │◀── browser @ 127.0.0.1
              └──────┬───────┘        └──────────┬───────────┘
                     │                           │ HTTP + SSE
                     │                ┌──────────▼───────────┐
                     │                │  Fastify server      │
                     │                └──────────┬───────────┘
                     ▼                           ▼
              ┌──────────────────────────────────────────────┐
              │                 RunManager                    │
              │ resolve → plan → preflight → fetch → normalize│
              │ → link duplicates → write → report            │
              └──┬──────────┬──────────┬──────────┬──────────┘
                 │          │          │          │
          ┌──────▼──┐ ┌─────▼────┐ ┌───▼─────┐ ┌──▼──────────┐
          │Geography│ │Credential│ │ Logger  │ │ OutputWriter│
          └─────────┘ │ Resolver │ └─────────┘ └─────────────┘
                      └──────────┘
                 │
          ┌──────▼─────────────────────────────────────────┐
          │ AdapterRegistry → [usgs-waterdata, us-wqp,      │
          │   tx-twdb-gwdb, tx-twdb-sdr, co-dwr-..., ...]   │
          └──────┬───────────────────────┬─────────────────┘
                 │                       │
          ┌──────▼──────┐         ┌──────▼──────────┐
          │ HttpClient  │         │ BrowserPool     │
          │ rate limit, │         │ (Playwright)    │
          │ retry, cache│         │ intercept, trace│
          └─────────────┘         └─────────────────┘
```

The CLI and the server are thin shells. **All behavior lives in `RunManager` and below**, so both
interfaces behave the same way.

## Repository layout

```
water-well-scraper/
├─ package.json            # bin: { "well-scraper": "dist/cli/index.js" }
├─ tsconfig.json
├─ .env.example            # every WS_* key, documented, no values
├─ .gitignore              # .env, output/, cache/, dist/, *.zip traces
├─ well-scraper.config.json  # optional user config (see below)
├─ data/
│  ├─ counties.json        # generated: Census county list + bbox (see 04)
│  └─ county-geometries.json  # generated: simplified polygons
├─ scripts/
│  └─ build-geography.ts   # builds data/*.json from Census files
├─ specs/                  # this folder
├─ web/                    # UI: index.html, app.js, style.css (no build)
├─ src/
│  ├─ cli/                 # commander entry, one file per command
│  ├─ server/              # fastify app, routes, SSE
│  ├─ core/
│  │  ├─ run-manager.ts
│  │  ├─ run-context.ts
│  │  ├─ geography.ts
│  │  ├─ config.ts
│  │  ├─ credentials.ts
│  │  ├─ logger.ts
│  │  ├─ redaction.ts
│  │  ├─ http-client.ts
│  │  ├─ browser-pool.ts
│  │  ├─ arcgis.ts         # shared ArcGIS REST query helper (many state portals use it)
│  │  ├─ dedupe.ts
│  │  ├─ report.ts
│  │  └─ output/           # csv-writer.ts, jsonl-writer.ts, raw-store.ts, manifest.ts
│  ├─ model/               # zod schemas: well.ts, water-level.ts, water-quality.ts, run.ts
│  └─ adapters/
│     ├─ registry.ts
│     ├─ types.ts          # SourceAdapter interface (see 06)
│     ├─ us/               # usgs-waterdata.ts, wqp.ts
│     ├─ tx/  co/  ks/  ok/  nc/
├─ test/
│  ├─ unit/  integration/  e2e/  live/
│  └─ fixtures/<adapter-id>/  # recorded responses
├─ cache/                  # HTTP cache (gitignored)
└─ output/                 # run output (gitignored), see 09
```

## Configuration

Config is merged in this order (later wins): built-in defaults → `well-scraper.config.json` in the
project root → user config at `%APPDATA%\water-well-scraper\config.json` (Windows) or
`~/.config/water-well-scraper/config.json` → `WS_CONFIG_*` env vars → CLI flags. It is validated with zod,
and an invalid config fails fast with the path of the bad key.

```jsonc
{
  "outputDir": "./output",
  "cacheDir": "./cache",
  "cacheTtlHours": 24,
  "userAgent": "water-well-scraper/{version}",   // " (+mailto:<contactEmail>)" appended only when set
  "contactEmail": "",               // set by the user on purpose; never auto-filled (see 11)
  "maxConcurrentAdapters": 3,
  "defaultRateLimit": { "requestsPerSecond": 1, "maxConcurrent": 2 },
  "rateLimits": { "api.waterdata.usgs.gov": { "requestsPerSecond": 5, "maxConcurrent": 4 } },
  "browser": { "headless": true, "blockResources": ["image", "font", "media"], "navigationTimeoutMs": 60000 },
  "includePersonalNames": false,    // see 11
  "csv": { "bom": true },
  "ui": { "port": 4300, "maxConcurrentRuns": 1 },
  "logLevel": "info"
}
```

## Run lifecycle

`RunManager.start(request) → RunHandle` (it emits events and is awaitable).

1. **Resolve.** Turn state + county input into a `CountyRef` ([04](04-geography.md)). If the county is unknown or ambiguous, stop with `InputError` and suggestions.
2. **Plan.** Ask the registry which adapters support this `CountyRef` and the requested data types. Apply the `--sources` include/exclude filters. A plan with zero adapters is an error.
3. **Preflight.** For each planned adapter, in parallel:
   - Resolve its credentials ([07](07-credentials.md)). If a required credential is missing, mark the adapter `skipped_missing_credentials`.
   - Run its `healthCheck()` (a cheap reachability probe). If it fails, mark the adapter `skipped_unreachable` but continue.
4. **Fetch.** Run adapters with concurrency `maxConcurrentAdapters`. Each adapter yields raw records, and they are streamed to the raw store and on to normalization. Adapters share the per-host rate limiters.
5. **Normalize and validate.** Each raw record goes through `adapter.normalize()`, then zod validation. Valid records stream to the temp output writers. Invalid ones go to `rejected.jsonl`.
6. **Link duplicates.** After all adapters finish, `dedupe.ts` flags likely cross-source duplicates ([05](05-data-model.md#duplicates)).
7. **Write.** Finalize the CSV/JSONL files, the manifest, and the `latest.json` pointer ([09](09-output.md)).
8. **Report.** Build `run-summary.json` and `.md`, log `run.finished`, and print the summary in the CLI.

### Failure isolation and run status

- An adapter that throws is caught, logged with `adapter.error`, and marked `failed`. Records it already yielded are **kept**.
- Run status:
  - `success`: every planned adapter succeeded.
  - `partial`: at least one adapter succeeded and at least one failed or was skipped.
  - `failed`: no adapter produced data, or a core step (resolve/write) failed.
  - `cancelled`: the user cancelled (Ctrl+C or the UI button). Partial output is still written and the summary marks it as cancelled.
- Ctrl+C triggers a graceful cancel through `AbortSignal`. A second Ctrl+C exits immediately.

### Resume

Each adapter writes its normalized records to `work/<adapter>.<type>.jsonl` and its status to `work/state.json`.
`--resume <runId>` reuses that run folder, keeps the work files of adapters already marked `succeeded`, and re-runs
the rest. **Changed from the original plan:** there are no mid-adapter checkpoints. Re-running an adapter is cheap
because every response is in the HTTP/download cache, so a resumed adapter replays from disk at local speed.

### Run ID

`<UTC yyyymmddThhmmssZ>-<st>-<county-slug>-<4 hex>`, e.g. `20261104T153012Z-tx-travis-a1b2`.
