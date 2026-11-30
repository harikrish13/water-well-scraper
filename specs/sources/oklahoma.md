# Source: Oklahoma Water Resources Board (OWRB)

| | |
|---|---|
| **Adapter IDs** | `ok-owrb-wells` (wells), `ok-owrb-gwlevels` (wells; levels currently unavailable) |
| **States** | OK |
| **Strategy** | `api`: ArcGIS REST MapServer `query` via the shared `ctx.arcgis` helper |
| **Status** | **verified 2026-11-04** (wells). Water-level data links are retired; see below. |
| **Credentials** | none |
| **Known test county** | Texas County, OK (40139): 1,462 OWRB well records |

## Methods (all run; added 2026-11-11)

| Adapter | Method | Verified |
|---|---|---|
| `ok-owrb-wells` | api | `Groundwater_Wells/MapServer/0` |
| `ok-owrb-gwlevels` | api | `Water_Level_Wells/MapServer/3` (wells; per-well level links retired) |
| `ok-owrb-gmap` | api | **Restores Oklahoma water levels.** `services2.arcgis.com/fI5CUOPa2wdhkCHV/arcgis/rest/services/GMAP_Water_Levels/FeatureServer`: layer 0 `GMAP_Well_WL_Points` (2,260 points; `mloc_id`, lat/lon, no county field → selected with the county bbox + polygon), table 2 `GMAP_WL_measurements` (40,028 rows; `act_start_date`, `res_measure_or_limit_numeric`, `res_comments` e.g. "Well Status: Normal") |
| `ok-owrb-gmap-hub` | download | ArcGIS Hub export `hub.arcgis.com/api/download/v1/items/587e55f7f47b4de8b81a40f2d42719c7/csv?layers=0` / `layers=2`. Asynchronous (poll until `Completed`, then download `resultUrl`). CSV headers are field **aliases**, mapped back with the layer metadata. |
| `ok-owrb-viewer` | browser | OWRB "Groundwater Well Record Search" (`experience.arcgis.com/experience/a1f0e568403e484d9ce07e1cfcedb7d8`, linked from the OWRB Open Data hub) loads `Groundwater_Wells/MapServer`; the wells layer is queried from inside the page by county bbox + polygon |

## Verified layers
OWRB publishes its groundwater layers on `https://owrb.csa.ou.edu/server/rest/services/Groundwater/`
(found through a web search; the old `www.owrb.ok.gov` site now 301-redirects to `oklahoma.gov/owrb.html`).

| Layer | URL | Fields |
|---|---|---|
| Groundwater wells | `Groundwater_Wells/MapServer/0` (also 1–4: Groundwater, Monitoring, Other, Reported Well Logs) | `objectid, latitude, longitude, elevation, el_method, well_id, county, work_type, permit, owner_name, quarter1-3, section, township, range, use_class, total_dpth, first_wtr, approx_yld, ll_method, const_date (epoch ms), aquifer_code, basin_code, url`. `maxRecordCount` 2000, pagination supported. |
| Water-level wells | `Water_Level_Wells/MapServer/3` ("All OWRB Water Level Wells"; layers 0–4 also cover GMAP, real-time, and historic mass-measurement wells) | `objectid, well_id, county, total_dpth, aquifer_code, url, url_wl, url_wld`. Texas County: 308 wells. |

Query: `where=UPPER(county)='TEXAS'`, `outFields` listed explicitly (`owner_name` only when `includePersonalNames`), `outSR=4326`.

**Availability:** during verification the query backend failed for about an hour with the Web Adaptor page "Could not access any server
machines" (metadata still loaded), then recovered. When this happens, health checks mark both adapters `skipped_unreachable`, the run
continues with USGS/WQP, and `ArcGisClient` reports "ArcGIS service returned non-JSON (server down?)".

## Retired links
- `url` (`http://www.owrb.ok.gov/wd/reporting/printreport.php?siteid=…`) and `url_wld` / `url_wl`
  (`…/wd/search_test/water_levels.php?siteid=…`, `…/display_graph.php?well_ids=…`) all **301 to the OWRB home page**.
- The adapters drop these links (`source_url` falls back to the ArcGIS query URL), and `ok-owrb-gwlevels` stops trying after 5 consecutive
  unusable responses, logging `adapter.site_change_suspected`. Some features also hold placeholder text such as `"URL_WLD"`, which is ignored.
- **Result:** OWRB water levels are not available until OWRB publishes them somewhere new. Oklahoma levels still come from
  `us-usgs-waterdata` (300 for Texas County in the capped test). `parseLevelTable()` (CSV or HTML table, columns found by header) is ready
  for a new endpoint.

## Live result (Texas County, `--max-records 300`)
`ok-owrb-wells` 300 wells in 3 s. `ok-owrb-gwlevels` 300 wells, 0 levels. Run status `success`.

## Terms review
Public OWRB data. Attribution: "Oklahoma Water Resources Board". Reviewed 2026-11-04.
