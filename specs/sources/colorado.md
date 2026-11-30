# Source: Colorado Division of Water Resources (CDSS REST API)

| | |
|---|---|
| **Adapter IDs** | `co-dwr-wellpermits` (wells), `co-dwr-waterlevels` (wells + levels) |
| **States** | CO |
| **Strategy** | `api`: public CDSS REST API v2 |
| **Status** | **verified 2026-11-04** |
| **Credentials** | `WS_CO_DWR_API_KEY`: optional; passed as `apiKey=` (redacted in logs). Sign in at https://dwr.state.co.us/Rest/GET/Help → "My Api Key". |
| **Known test county** | Weld (08123): 46,743 permits; 2,776 water-level wells |

## Methods (all run; added 2026-11-11)

| Adapter | Method | Verified |
|---|---|---|
| `co-dwr-wellpermits` | api | CDSS REST `wellpermits/wellpermit` |
| `co-dwr-waterlevels` | api | CDSS REST `groundwater/waterlevels/*` |
| `co-dwr-wellpermits-browser` | browser | `dwr.state.co.us/Tools/WellPermits`: select *Geographic Location = County* (the county dropdown is hidden until then), pick the county option by name, press **Search**. The page reloads and POSTs `/Tools/WellPermits/Search/GridPage`, which returns every row as JSON (Baca: 5,567) with client-side paging. Dates arrive as `/Date(ms)/`. |
| file download | **not available** | The statewide "Well Applications" shapefile is on cdss.colorado.gov, which returns **HTTP 403** to automated clients (and a CloudFront error page to headless Chromium). The tool does not get around blocks. The tool's own "Export to CSV" button is not reachable from the results view. |

Health checks use `referencetables/county/` (no county-specific request).

## Verified endpoints
Base `https://dwr.state.co.us/Rest/GET/api/v2/`, always `format=json`. Envelope: `{PageNumber, PageCount, ResultCount, ResultList}`.

| Purpose | Path | Notes |
|---|---|---|
| Well permits | `wellpermits/wellpermit/?county=WELD&pageSize=50000&pageIndex=1` | `pageSize=50000` is accepted. Weld fits in 1 page (≈50 MB JSON). |
| Water-level wells | `groundwater/waterlevels/wells/?county=WELD&pageSize=50000` | Includes `porStart`/`porEnd`/`porCount`, used to skip wells outside `--since/--until`. |
| Measurements | `groundwater/waterlevels/wellmeasurements/?wellId=112&pageSize=50000` | **One well per request.** County queries return `"Error: (wellId or modified) required"`, and comma-separated IDs are rejected. Large counties therefore take a while (2 req/s ≈ 23 min for Weld), and the HTTP cache makes reruns fast. |

County parameter: upper-case county name; multi-word names URL-encoded (`EL%20PASO` verified).

## Field mapping (verified)
Permits: `receipt` (id, trimmed; `alt_ids.co_receipt`), `permit`, `permitCurrentStatusDescr`, `dateWellPlugged` (→ plugged), `latitude`/`longitude`,
`locationAccuracy`, `associatedUses`, `associatedAquifers`/`asBuiltAquifers`, `depthTotal`, `top/bottomPerforatedCasing`, `elevation`,
`dateWellCompleted`/`date1stBeneficialUse`, `staticWaterLevel`(+Date), `pumpTestYield`, `driller`, `drillerLic`, `moreInformation` (deep link),
`contactName` (only when `contactType=Owner` and `includePersonalNames`).

Level wells: `wellId`, `wellName`, `receipt`/`permit`/`usgsSiteId` (→ dedupe), `wellDepth`, `aquifers`, `elevation`, `latitude`/`longitude`.
Measurements: `measurementDate`, `depthWaterBelowLandSurface` (fallback `depthToWater`), `elevationOfWater`, `dataSource`, `published`.

Water quality: not provided by DWR; covered by `us-wqp`.

## Terms review
robots.txt rules cover `/structures`, `/stations`, `/administrativecalls` web pages only; the REST API is documented for public use.
Attribution: "Colorado Division of Water Resources / CDSS". Reviewed 2026-11-04.
