# 13 — How the Application Acquires Data

A step-by-step account of what happens when you run `well-scraper scrape --state <S> --county <C>`
(or press **Start run** in the web UI). Every step below is in the code as described. Nothing about a specific
county is hardcoded; the only built-in geography is the Census list of states and counties (`data/`).

## 1. The run, end to end

| Step | What happens | Where |
|---|---|---|
| 1. Resolve | The state and county you typed are matched against the Census county list (name, FIPS, or GEOID; accents, "St."/"Saint", and suffixes handled). The result is a `CountyRef`: FIPS codes, names, bounding box, and boundary polygon. Unknown or ambiguous names stop the run with suggestions. | `core/geography.ts` |
| 2. Plan | Every registered source adapter that covers the state (or all states) and offers a requested data type is selected. **All methods run**: API, file download, and browser adapters for the same agency all participate. | `core/run-manager.ts` (`planRun`) |
| 3. Preflight | For each adapter: look up credentials locally (env → `.env` → user `.env` → Windows Credential Manager); read the host's `robots.txt` (a `Crawl-delay` slows that host, and a Disallow skips html/browser adapters); run a cheap health check. Unreachable sources are marked `skipped_unreachable`, and the run continues. | `core/credentials.ts`, `core/robots.ts` |
| 4. Fetch | Adapters run in parallel (3 at a time by default). Every request goes through one rate limiter per host, with retries, backoff, and a 24 h disk cache. Browser adapters wait for the same limiter before each page action. Raw responses are saved under the run's `raw/` folder. | `core/http-client.ts`, `core/browser-pool.ts` |
| 5. Normalize & validate | Each raw record is converted to the common schema (wells, water levels, water-quality results): units in feet/inches/gpm, WGS84 coordinates, ISO dates with precision. Every record is stamped with its **source** and **acquisition_method**. Coordinates are checked against the county polygon (flagged, not dropped). Records that fail the schema go to `rejected.jsonl` with the reason. | `adapters/*`, `model/schemas.ts` |
| 6. Merge into the day | The run's records are merged into **today's** dataset for that county, `output/<YYYY-MM-DD>/<ST>/<county>/`. A record that was already collected today (same source + record ID) is replaced; everything else is kept. The day's combined CSV/JSONL files are rebuilt. | `core/day-store.ts` |
| 7. Link duplicates | Across the whole day's wells, records that are probably the same physical well are **linked, never merged**: shared IDs (USGS site number, state well number, permit, …) or within 30 m with similar depth. The links go to `duplicates.csv` with the methods involved, for cleaning later. | `core/dedupe.ts` |
| 8. Report & log | The run's report (`runs/<runId>/run-summary.md`), structured log (`run.log.jsonl`), and the day summary (`day-summary.md`) are written. The CLI prints a table, and the UI shows it live. | `core/report.ts`, `core/logger.ts` |
| 9. Serve | `well-scraper ui` starts a local server (127.0.0.1) with the web UI and a read-only **data API** over everything stored (`/api/data/...`). | `server/` |

## 2. How each source is acquired, by method

"County" below always means the county resolved at run time: its name, FIPS code, or boundary polygon.

### National, for every US county

| Adapter | Method | Steps |
|---|---|---|
| `us-usgs-waterdata` | API | GET USGS OGC API `monitoring-locations` filtered by state FIPS + county FIPS + site type GW, following `next` links. Then GET `field-measurements` with the same filters, parameter 72019 (depth to water). |
| `us-wqp` | API | GET Water Quality Portal `Station/search` (CSV) for well sites in the county. Then GET `wqx3/Result/search` (CSV, streamed to disk; the service pauses for minutes while it queries) and parse each result row. |

### Texas (TWDB)

| Adapter | Method | Steps |
|---|---|---|
| `tx-twdb-gwdb` | download | Read the TWDB data page and find the `GWDBDownload.zip` link (≈80 MB, cached daily). Stream `WellMain`, `WellCasing`, `WaterLevels*`, and `WaterQuality*` (pipe-delimited) and keep rows whose `County` equals the run's county. |
| `tx-twdb-sdr` | download | Same page → `SDRDownload.zip` (≈150 MB). Keep `WellData` rows for the county, then join borehole depth, casing/screens, static level, and yield from the other files. |
| `tx-twdb-arcgis` | API | Query the public ArcGIS FeatureServers `TWDB_Groundwater_database/0` and `WellReports/0` with `UPPER(County) = <county>`, 1,000–2,000 features per page. |
| `tx-twdb-viewer` | browser | Open the **Groundwater Data Viewer** in Chromium and record which map services the page loads (`Operational/TWDB_Groundwater_dbV2`, `Operational/WellReports`). Query those layers *from inside the page* with the county's bounding box, then keep points inside the county polygon. |

### Colorado (DWR)

| Adapter | Method | Steps |
|---|---|---|
| `co-dwr-wellpermits` | API | GET CDSS REST `wellpermits/wellpermit/?county=<NAME>&pageSize=50000`. |
| `co-dwr-waterlevels` | API | GET `groundwater/waterlevels/wells/?county=<NAME>`, then `wellmeasurements/?wellId=<id>` for each well whose period of record overlaps the date range (the API allows one well per request). |
| `co-dwr-wellpermits-browser` | browser | Open the **Well Permits** search tool. Choose *Geographic Location → County*, pick the county from the page's own dropdown (matched by name at run time), and press **Search**. The page reloads and loads its result grid. Capture that grid's JSON. |
| *(file download)* | — | **Not available:** cdss.colorado.gov (where the statewide shapefiles live) answers automated clients with HTTP 403, and the tool does not get around blocks. |

### Kansas (KGS)

| Adapter | Method | Steps |
|---|---|---|
| `ks-kgs-wwc5` | download | Download the statewide `wwc5_wells.zip` (20 MB) and stream the CSV, keeping rows whose `COUNTY` matches. |
| `ks-kgs-wizard` | html | POST the WIZARD search form over HTTP (county FIPS, state FIPS, optional dates), keep the session cookies, open the download page, and fetch the two generated CSVs (sites, water levels). |
| `ks-kgs-wwc5-arcgis` | API | Query the KGS `Water_Wells_WWC5` FeatureServer with `UPPER(COUNTY) = <county>` (includes casing, screens, and yield). |
| `ks-kgs-wizard-browser` | browser | The same WIZARD flow in Chromium: select the county in the form, click **Select Wells**, go to the download page, and fetch the CSV links with the browser's session. |

### Oklahoma (OWRB)

| Adapter | Method | Steps |
|---|---|---|
| `ok-owrb-wells` | API | Query `Groundwater_Wells/MapServer/0` with `UPPER(county) = <county>`. |
| `ok-owrb-gwlevels` | API | Query `Water_Level_Wells/MapServer/3` for the county's wells. Their per-well level links point at the retired owrb.ok.gov site, so after 5 dead links the adapter stops and logs it. |
| `ok-owrb-gmap` | API | Query the GMAP `GMAP_Water_Levels` feature service: points inside the county's bounding box (then polygon-filtered), then the measurements table for those well IDs in batches of 50. |
| `ok-owrb-gmap-hub` | download | Ask the ArcGIS Hub to export the GMAP points and measurements as CSV, poll until the files are ready, download them, and filter to the county polygon / well IDs. Column aliases are mapped back to field names from the layer's metadata. |
| `ok-owrb-viewer` | browser | Open OWRB's **Groundwater Well Record Search** app in Chromium, record the map services it loads (`Groundwater_Wells`), and query the wells layer from inside the page for the county area. |

### North Carolina (DWR)

| Adapter | Method | Steps |
|---|---|---|
| `nc-dwr-gwlevels` | download | GET the network table page (active and inactive), follow its link to the generated CSV, and keep rows whose `county` matches. For each well, open its detail page, find the `*_lev.csv` link, and download it. ncwater.org asks for a **10 s crawl delay**, which is honored. |
| `nc-dwr-browser` | browser | The same pages navigated in Chromium: open the table page, follow the CSV link, then open each well's detail page and follow its level-CSV link. The 10 s delay applies to every page action. |
| *(API)* | — | **Not available:** the DWR map only serves rendered map images (WMS); there is no data API. |

## 3. What is hardcoded, and what is not

- **Hardcoded (allowed):** the list of states and their counties (`data/counties.json`, generated from the Census).
  Each adapter also declares the agency it reads and which state that agency covers, which is what makes it that source.
- **Decided at run time:** the county's name, FIPS codes, and polygon. They feed the query filters (`county=WELD`, `UPPER(County)='TRAVIS'`,
  `county_code=453`), form selections (the Colorado and Kansas dropdowns are matched against the options the page offers), and
  spatial filters (bounding box + polygon for GMAP and the viewers).
- **Test-only data:** the counties used by live smoke tests live in `test/live/known-counties.json`, not in the application code.

## 4. Why the same well appears more than once

Running every method on purpose fetches the same agency records several ways (for example, TWDB GWDB by zip, by API, and through
the viewer). Each copy keeps its own `source` and `acquisition_method`. `duplicates.csv` lists every likely pair with the basis
(`id` / `spatial`) and the two methods, so the cleaning step can choose which copy to keep.
