# Water Well Scraper

Collects **public water well data** — well locations and construction, water levels, and water quality — for any
US **state + county**, and writes normalized CSV/JSON plus a log and a run report.

- **State sources:** Texas (TWDB), Colorado (DWR), Kansas (KGS), Oklahoma (OWRB), North Carolina (DWR), each acquired by **every
  method the agency offers**: public API, file download, and browser navigation (Playwright), all in the same run
- **Every county in the US:** USGS Water Data API (sites + levels) and the Water Quality Portal (quality)
- Data grouped **by day** (`output/<YYYY-MM-DD>/<ST>/<county>/`), queryable through a local **data API**
- CLI **and** a local web UI · credentials from `.env` or the Windows Credential Manager · no county data hardcoded

How the data is acquired, step by step for every source and method: [specs/13-how-it-works.md](specs/13-how-it-works.md).

The design is documented in [`specs/`](specs/README.md). Each source's verified endpoints are in [`specs/sources/`](specs/sources/).

## Setup

Requires Node.js 22+.

```bash
npm install          # also downloads Playwright's Chromium
npm run build        # compiles to dist/ (optional; `npm run cli -- …` runs from source)
npm link             # optional: puts `well-scraper` on your PATH
```

Check everything with:

```bash
well-scraper doctor          # or: npm run cli -- doctor
```

## Usage

```bash
well-scraper scrape --state Texas --county Travis
well-scraper scrape --state CO --county "El Paso" --data wells,levels --since 2010-01-01
well-scraper scrape --state KS --county Finney --county Haskell --sources -us-wqp
well-scraper scrape --state OK --county Texas          # Texas County, Oklahoma
well-scraper scrape --state NC --county Wake --dry-run # shows the plan and credential status only
well-scraper scrape                                     # interactive: pick state and county
```

| Option | Meaning |
|---|---|
| `--data wells,levels,quality` | Data types (default: all) |
| `--sources a,b` / `--sources -a` | Only these sources / exclude a source (`well-scraper sources list`) |
| `--since` / `--until YYYY-MM-DD` | Date range for levels and quality |
| `--max-records N` | Cap per data type per source, for quick looks |
| `--resume <runId>` | Continue an interrupted run (Ctrl+C cancels gracefully) |
| `--no-cache` | Ignore the 24 h HTTP/download cache |
| `--json` | Print the run summary as JSON (for scripts) |

Exit codes: `0` success · `1` partial (some sources failed or were skipped) · `2` failed · `3` bad input · `4` credentials missing · `130` cancelled.

### Web UI

```bash
well-scraper ui        # opens http://127.0.0.1:4300/?t=<token>
```

The UI has four screens: **New run** (state, county, data types, sources, date range), **Run detail** (live progress per source, a log stream, and downloads),
**History**, and **Credentials**. It listens on 127.0.0.1 only and requires the per-session token in the printed link.

### Other commands

```bash
well-scraper counties --state TX --search trav
well-scraper sources list --state CO
well-scraper runs list                     # past runs
well-scraper runs show <runId>             # prints run-summary.md
well-scraper runs open <runId>             # opens the folder
well-scraper recon --url <spa-url>         # developer tool: find the JSON API behind an SPA
```

## Output (grouped by day)

```
output/<YYYY-MM-DD>/<ST>/<county>-<geoid>/
  wells.csv / .jsonl            everything collected for this county that day (all runs merged)
  water_levels.csv / .jsonl
  water_quality.csv / .jsonl    long format: one row per analyte per sample
  duplicates.csv                likely same well across sources/methods (flagged, never merged)
  day-summary.md / .json        totals by source and method; the runs that contributed
  manifest.json                 files, row counts, SHA-256
  runs/<runId>/                 each run: run-summary.md/.json, run.log.jsonl, rejected.jsonl, raw/
```

Every record has `source` (adapter ID) and `acquisition_method` (`api`, `download`, `html`, `browser`). Re-running a county on the
same day adds new records and replaces records it fetched again. Field definitions: [specs/05-data-model.md](specs/05-data-model.md).

## Data API

`well-scraper ui` also serves read-only data endpoints (127.0.0.1 only):

```bash
well-scraper creds set WS_API_TOKEN            # optional: a fixed token for scripts (else random per start)
well-scraper ui --no-open
curl -H "X-WS-Token: <token>" http://127.0.0.1:4300/api/data/days
curl -H "X-WS-Token: <token>" "http://127.0.0.1:4300/api/data/wells?state=TX&county=Travis&day=2026-11-11&method=browser"
curl -H "X-WS-Token: <token>" "http://127.0.0.1:4300/api/data/levels?state=OK&county=Texas&since=2015-01-01&format=csv"
curl -H "X-WS-Token: <token>" http://127.0.0.1:4300/api/data/wells/tx-twdb-gwdb:5842501
```

Filters: `day`, `from`/`to`, `state`, `county`, `source`, `method`, `well_uid`, `since`/`until`; paging `limit`/`offset`;
`format=json|csv`. Details: [specs/03-web-ui.md](specs/03-web-ui.md#data-api).

## Credentials

No source requires a login today. Two optional API keys raise rate limits, and one optional token fixes the data-API token:

| Key | Used by | Get it |
|---|---|---|
| `WS_API_TOKEN` | local data API / web UI | any long random string |
| `WS_USGS_API_KEY` | USGS Water Data | https://api.waterdata.usgs.gov/signup/ |
| `WS_CO_DWR_API_KEY` | Colorado DWR | https://dwr.state.co.us/Rest/GET/Help → My Api Key |

Lookup order: environment variable → `./.env` → `%APPDATA%\water-well-scraper\.env` → Windows Credential Manager.
To store a key in the Credential Manager: `well-scraper creds set WS_USGS_API_KEY` (or use the UI's Credentials screen).
Values are never printed or logged. `well-scraper creds list` shows only where each key was found.

## Configuration

`well-scraper.config.json` (project), or `%APPDATA%\water-well-scraper\config.json` (per user):

```jsonc
{
  "outputDir": "./output",
  "cacheDir": "./cache",
  "cacheTtlHours": 24,
  "contactEmail": "",            // optional: added to the User-Agent so source sites can contact you
  "maxConcurrentAdapters": 3,
  "includePersonalNames": false, // include well owner names in normalized output
  "csv": { "bom": true },        // Excel-friendly UTF-8
  "ui": { "port": 4300, "maxConcurrentRuns": 1 }
}
```

## How long does a run take?

| Source | Typical | Why |
|---|---|---|
| USGS / WQP | seconds to a few minutes | WQP streams slowly for big counties |
| TWDB (TX) | ~1 min first time, then seconds | downloads 80 + 150 MB statewide archives once per day, then filters locally |
| KGS (KS) | under a minute | 20 MB statewide archive + one WIZARD export |
| CO DWR levels | up to ~25 min for big counties | the API returns one well's measurements per request |
| NC DWR levels | ~20 s per well (per method) | ncwater.org asks for a 10 s crawl delay, which the tool honors |
| Browser methods | 10–60 s each | Chromium opens the agency's own page or viewer |
| OK Hub download | ~1 min | ArcGIS Hub generates the export first |

## Testing

```bash
npm test             # unit, integration and e2e tests (no network)
npm run test:live    # live smoke tests against every source (slow; opt-in)
npm run typecheck
```

## Adding a source

Copy [specs/sources/_template.md](specs/sources/_template.md), use `well-scraper recon` if the site is an SPA, then implement a
`SourceAdapter` ([specs/06](specs/06-adapter-framework.md)) under `src/adapters/<state>/`, register it in `src/adapters/registry.ts`,
and add a contract test with real sample rows in `test/integration/adapters.test.ts`.

## Responsible use

The tool collects public government data only. It identifies itself in its User-Agent, rate-limits every host, honors robots.txt
(including crawl delays), caches responses, and stops on any CAPTCHA or bot wall instead of trying to get past it.
See [specs/11-responsible-scraping.md](specs/11-responsible-scraping.md).
