# 08 — Logging and Run Report

Every run produces:
1. **`run.log.jsonl`**: a structured log of everything that happened (debug level and above).
2. **`run-summary.json`**: a machine-readable report.
3. **`run-summary.md`**: a human-readable report, also printed to the console at the end of the run.

All three live in the run folder ([09](09-output.md)). Every sink is redacted ([07](07-credentials.md#redaction-must)).

## Logger

- `pino` root logger with two destinations:
  - Console: `pino-pretty`, at `--log-level` (default `info`), to stderr when `--json` is used.
  - Run file: `run.log.jsonl`, level `debug`, one JSON object per line, flushed when the run ends (also on crash, through `pino.final`/flush on exit).
- The server additionally writes an application log to `<outputDir>/_logs/server-YYYY-MM-DD.log` (startup, API errors). It rotates daily and keeps 14 days.
- Child loggers carry `runId` and `adapter`.

### Line shape

```json
{"time":"2026-11-04T15:30:14.512Z","level":"info","runId":"20261104T153012Z-tx-travis-a1b2",
 "adapter":"tx-twdb-gwdb","event":"adapter.records","msg":"Parsed WellMain","data":{"kind":"wells","count":1204}}
```

`event` is required on every line. It comes from the catalog below, so logs can be filtered and aggregated.

### Event catalog

| Event | Level | Data |
|---|---|---|
| `run.started` | info | request (state, county, data, sources, since/until), tool version, config hash |
| `run.county_resolved` | info | `CountyRef` (no geometry) |
| `run.planned` | info | adapter IDs + reasons excluded |
| `credentials.resolved` | info | `{key, origin}` per key, **no values** |
| `credentials.optional_missing` / `credentials.required_missing` | info / warn | key, howToObtain |
| `adapter.started` / `adapter.finished` | info | status, counts, duration |
| `adapter.health_failed` | warn | error |
| `http.request` | debug | method, redacted URL, status, ms, bytes, cached, attempt |
| `http.retry` | warn | URL, attempt, reason, waitMs |
| `browser.navigate` / `browser.capture` | debug | URL, matched responses |
| `adapter.page` | debug | page/offset, count |
| `adapter.records` | info | kind, count (batched, at most every 5 s) |
| `adapter.site_change_suspected` | warn | details |
| `adapter.blocked` | error | reason (captcha, 403 bot wall) |
| `adapter.error` | error | error name, message, stack, last URL |
| `normalize.rejected` | debug | source_record_id, errors (counts are aggregated in the summary) |
| `validate.warning` | debug | kind (outside_county, swapped_coords, …), record id |
| `dedupe.summary` | info | id links, spatial links |
| `output.file_written` | info | path, rows, bytes, sha256 |
| `run.cancelled` | warn | phase |
| `run.finished` | info | status, totals, duration |

## `run-summary.json`

```jsonc
{
  "runId": "20261104T153012Z-tx-travis-a1b2",
  "toolVersion": "1.0.0",
  "status": "partial",                       // success | partial | failed | cancelled
  "startedAt": "...", "finishedAt": "...", "durationMs": 184233,
  "request": { "state": "TX", "county": "Travis", "geoid": "48453",
               "dataTypes": ["wells","levels","quality"], "since": null, "until": null, "sources": null },
  "adapters": [
    { "id": "tx-twdb-gwdb", "version": "1.0.0", "strategy": "download", "status": "succeeded",
      "durationMs": 61200, "requests": 3, "cachedRequests": 0, "retries": 0,
      "counts": { "wells": 1204, "levels": 8930, "quality": 15220 },
      "rejected": { "total": 12, "topReasons": [["latitude: Expected number", 9], ["measured_at: in future", 3]] },
      "warnings": { "location_outside_county": 4 },
      "error": null },
    { "id": "tx-twdb-wdi", "status": "failed", "error": { "name": "TimeoutError", "message": "...", "trace": "traces/tx-twdb-wdi.zip" } }
  ],
  "totals": { "wells": 5320, "levels": 40211, "quality": 61002, "rejected": 40 },
  "duplicates": { "idLinks": 812, "spatialLinks": 97 },
  "credentials": [ { "key": "WS_USGS_API_KEY", "origin": "keyring" } ],
  "files": [ { "path": "wells.csv", "rows": 5320, "bytes": 1882110, "sha256": "..." } ],
  "warnings": [ "tx-twdb-wdi: site change suspected — 0 wells returned" ]
}
```

## `run-summary.md` (template)

```markdown
# Well scrape — Travis County, TX (48453)

**Status:** PARTIAL · **Run:** 20261104T153012Z-tx-travis-a1b2 · **Duration:** 3m 04s
**Requested:** wells, levels, quality · all dates

| Source | Status | Wells | Levels | Quality | Rejected | Requests | Time |
|---|---|---:|---:|---:|---:|---:|---:|
| tx-twdb-gwdb | ✅ succeeded | 1,204 | 8,930 | 15,220 | 12 | 3 | 1m 01s |
| us-usgs-waterdata | ✅ succeeded | 410 | 31,281 | — | 0 | 46 | 1m 40s |
| tx-twdb-wdi | ❌ failed | 0 | 0 | — | 0 | 7 | 0m 30s |
| **Total** | | **5,320** | **40,211** | **61,002** | **40** | | |

## Problems
- **tx-twdb-wdi** failed: TimeoutError waiting for well list (trace: traces/tx-twdb-wdi.zip)

## Warnings
- 4 wells have coordinates outside Travis County (flagged, kept)
- 97 possible duplicate wells across sources (see duplicates.csv)

## Credentials used
- WS_USGS_API_KEY (from OS credential store)

## Files
| File | Rows | Size |
|---|---:|---:|
| wells.csv | 5,320 | 1.8 MB |
| ...
```

Formatting: numbers with thousands separators, durations as `XmYYs`, and a `—` for data types the adapter doesn't provide.
