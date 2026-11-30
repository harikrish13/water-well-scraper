# Source: USGS Water Data + Water Quality Portal (national baseline)

These two adapters run for **every** US county, including counties outside the five v1 states.

| | |
|---|---|
| **Adapter IDs** | `us-usgs-waterdata` (wells, levels), `us-wqp` (wells, quality) |
| **States** | `*` |
| **Strategy** | `api` (documented public OGC API / WQP web services) |
| **Status** | **verified 2026-11-04** |
| **Credentials** | `WS_USGS_API_KEY`: optional; raises the Water Data API rate limit. Free key: https://api.waterdata.usgs.gov/signup/ (sent as the `X-Api-Key` header; the service runs behind api.data.gov "api-umbrella") |
| **Known test counties** | Travis, TX (48453): 203 GW sites; Wake, NC (37183) |

## Methods

Both national sources are public **APIs** by design, and they are what the agencies offer for programmatic access. The USGS and WQP
web pages are front ends to the same services, so a browser method would only repeat these calls. The WQP result query is also a
streamed file download (CSV saved to the download cache).

## `us-usgs-waterdata`: verified endpoints

Base: `https://api.waterdata.usgs.gov/ogcapi/v1/collections` (v1; v0 still answers too).

| Purpose | Request | Notes |
|---|---|---|
| Groundwater sites | `GET monitoring-locations/items?f=json&limit=5000&state_code=48&county_code=453&site_type_code=GW` | GeoJSON. Pagination is cursor-based via `links[rel=next]`. `numberMatched` is not returned. `limit=10000` works. |
| Discrete levels | `GET field-measurements/items?f=json&limit=5000&state_code=48&county_code=453&site_type_code=GW&parameter_code=72019[&datetime=2015-01-01/..]` | **County filters work directly on field-measurements**, so there is no per-site loop. 72019 = depth below land surface (ft). Travis: 3,282 measurements. |
| Health | `GET monitoring-locations?f=json` | |

Fields used: `monitoring_location_number`, `monitoring_location_name`, `altitude`, `vertical_datum`,
`original_horizontal_datum`, `horizontal_position_method_name`, `construction_date` (often year-only),
`national_aquifer_code`/`aquifer_code`, `well_constructed_depth`, `hole_constructed_depth`, geometry (WGS84).
Levels: `value` (string), `time`, `qualifier[]` (e.g. `Static`), `approval_status`, `observing_procedure`.

## `us-wqp`: verified endpoints

| Purpose | Request | Notes |
|---|---|---|
| Well sites | `GET https://www.waterqualitydata.us/data/Station/search?statecode=US:48&countycode=US:48:453&siteType=Well&mimeType=csv&sorted=no&zip=no` | Legacy station profile. Header `Total-Site-Count`. Travis: 203. |
| Results | `GET https://www.waterqualitydata.us/wqx3/Result/search?statecode=…&countycode=…&siteType=Well&mimeType=csv&dataProfile=basicPhysChem[&startDateLo=MM-DD-YYYY]` | WQX 3.0 columns (`Location_Identifier`, `Activity_ActivityIdentifier`, `Activity_StartDate/Time`, `Result_Characteristic`, `Result_Measure`, `Result_MeasureUnit`, `Result_SampleFraction`, `Result_ResultDetectionCondition`, `DetectionLimit_MeasureA/UnitA`, `ResultAnalyticalMethod_Name`, `USGSpcode`, …). |

**Timing:** WQP takes about 20 s to send the first byte and then streams slowly, with long pauses (Travis since 2015: 65 KB in 175 s). Results are
downloaded with a 10-minute idle timeout into the shared download cache, then stream-parsed.

Station rows become minimal wells. A `USGS-` identifier also sets `alt_ids.usgs_site_no`, so dedupe links them to
`us-usgs-waterdata` (Travis: 203 ID links).

## Rate limits
Water Data API: 2 req/s by default (higher with a key). WQP: 1 req/s, 1 concurrent.

## Terms review
U.S. Government work, public domain. Attribution: "U.S. Geological Survey" / "Water Quality Portal (NWQMC: USGS, EPA, USDA ARS)". Reviewed 2026-11-04.

## Expectations
`requiredRawFields`: wells `id`; levels `monitoring_location_id`, `time`. WQP wells `MonitoringLocationIdentifier`.
