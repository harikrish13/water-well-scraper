# 12 — Roadmap and Acceptance Criteria

Milestones are ordered so each one delivers something usable. Each one ends with its acceptance criteria passing.

## Status (2026-11-04)

| Milestone | Status | Evidence |
|---|---|---|
| M0 Skeleton + source verification | ✅ done | All source specs verified against the live sites. Site changes found and handled: TWDB page moved, KGS WIZARD host moved, NC county listing dead, OWRB per-well links retired. |
| M1 Core pipeline | ✅ done | 77 automated tests (unit, RunManager integration with fake adapters, e2e API + UI in Chromium) |
| M2 USGS + WQP | ✅ done | Travis TX: 203 sites = WQP 203 stations; 203 ID links between them |
| M3 Colorado | ✅ done | Weld: permits, level wells and levels (`success`) |
| M4 Web UI | ✅ done | Finney KS run started from the UI, live progress, `wells.csv` downloaded |
| M5 Texas | ✅ done | Travis: GWDB wells/levels/quality + SDR wells (`success`) |
| M6 Kansas + Oklahoma | ✅ done (OK levels unavailable at the source) | Finney KS `success`; Texas County OK `success` |
| M7 North Carolina | ✅ done | Onslow: network wells + levels, 10 s crawl delay honored |
| M8 Hardening | ◑ partly | Resume, cancellation, site-change warnings, live smoke suite, README done. **Not yet done:** an uncapped Harris County performance run, the full `npm run test:live` suite, and the ESLint `no-restricted-imports` rule from M0 (adapters follow the convention, but nothing enforces it yet). |

## Professor feedback (2026-11-11)

| # | Request | Status |
|---|---|---|
| 1 | Explain how the application acquires data, step by step | ✅ [13-how-it-works.md](13-how-it-works.md) |
| 2 | Attempt all approaches equally (API, browser, file download); clean duplicates later | ✅ 9 new adapters; 20 in total. Every state now has an API **and** a browser method; file downloads in TX, KS, OK, NC. CO file download not possible (403); NC has no data API. Records carry `acquisition_method`. |
| 3 | No hardcoded county data; state/county list only | ✅ Known-county test values moved to `test/live/known-counties.json`; county-specific health checks replaced; KS state code and UI text derived at run time |
| 4 | Group runs/records by day | ✅ `output/<day>/<ST>/<county>/`, merged per day, runs under `runs/` |
| 5 | Access stored data through an API | ✅ `/api/data/...` on the local server, optional fixed `WS_API_TOKEN` |

## M0 — Project skeleton and source verification

- Scaffold the repo per [01](01-architecture.md): TypeScript, ESLint (including the `no-restricted-imports` rule for adapters), vitest, `.env.example`, `.gitignore`.
- `scripts/build-geography.ts` → `data/counties.json`, `data/county-geometries.json`.
- **Verify every candidate endpoint** in `specs/sources/*.md`. Use `recon` for SPAs. Fill each spec's
  *Verified endpoints* table and *Terms review*. Update the spec's chosen strategy if reality differs.

**Accept:** `npm test` passes on the skeleton. Every source spec has a status of `verified` or `rejected` with a reason.

## M1 — Core pipeline

Geography, config, credentials, redaction, logger, HttpClient (rate limit/retry/cache), RawStore, output writers,
RunManager, report, and the `scrape` / `counties` / `creds` / `doctor` / `runs` CLI commands, built and tested with fake adapters.

**Accept:** a fake-adapter run produces the full output tree from [09](09-output.md), a correct summary, and the
right exit codes for all five fake adapter behaviors. The redaction test passes.

## M2 — National baseline (USGS + WQP)

`us-usgs-waterdata` (wells, levels) and `us-wqp` (quality). See [sources/usgs-national.md](sources/usgs-national.md).

**Accept:** `scrape --state TX --county Travis` and `--state NC --county Wake` succeed. Counts are within 5% of the source portal's own counts.

## M3 — Colorado

The `co-dwr-*` adapters (API-based). See [sources/colorado.md](sources/colorado.md).

**Accept:** `scrape --state CO --county Weld` succeeds. Permits and water levels are present. The optional API key works when it is set.

## M4 — Web UI

The server, API, SSE, and the four screens from [03](03-web-ui.md). It is placed here so the UI can be tested against real adapters early.

**Accept:** the web UI E2E test passes. A Weld County run started from the UI shows live progress and offers downloads.

## M5 — Texas

The `tx-twdb-gwdb` and `tx-twdb-sdr` (download) adapters, and the `tx-twdb-wdi` browser fallback if M0 found it necessary. See [sources/texas.md](sources/texas.md).

**Accept:** `scrape --state TX --county Travis` collects GWDB wells, levels, and quality, plus SDR wells. Duplicate linking with USGS produces ID links.

## M6 — Kansas and Oklahoma

`ks-kgs-wwc5`, `ks-kgs-wizard`, `ok-owrb-*`. See [sources/kansas.md](sources/kansas.md) and [sources/oklahoma.md](sources/oklahoma.md).

**Accept:** Finney County, KS and Texas County, OK runs succeed with state-specific wells and levels.

## M7 — North Carolina

`nc-dwr-*`. See [sources/north-carolina.md](sources/north-carolina.md).

**Accept:** a Wake County, NC run succeeds with DWR monitoring wells and levels.

## M8 — Hardening

Resume, site-change detection, the live smoke suite, performance on a large county (Harris County, TX:
< 30 min and < 1 GB RAM), README/user guide, and `npm pack` packaging.

**Accept:** all live smoke tests pass. Killing a large run and resuming it produces the same row counts as an uninterrupted run.

## Later (not v1)

- Document/PDF downloads (driller logs, scanned GW-1 reports)
- More states (the adapter template makes each one an isolated task)
- Automatic duplicate merging into a "best record" view
- Scheduled runs, change detection between runs (diffs)
- GeoPackage/Shapefile export
- `renormalize <runId>` and `runs prune`
