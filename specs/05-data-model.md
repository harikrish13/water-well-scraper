# 05 — Normalized Data Model

There are three record types: **Well**, **WaterLevel**, and **WaterQualityResult**. Every record carries
provenance. Schemas live in `src/model/` as zod schemas, and TypeScript types are inferred from them.
CSV column order equals the field order below.

## Conventions

- Coordinates: WGS84 decimal degrees, rounded to 6 decimals. Adapters convert from NAD27/NAD83/State
  Plane/UTM (use `proj4`) and record the original CRS in `original_crs`.
- Lengths: **feet**. Diameters: **inches**. Yield: **gallons per minute**. Convert from metric during normalization.
- Dates: ISO 8601. Datetimes in UTC with a `Z` when the timezone is known. Otherwise the local date only, plus
  `date_precision` = `year|month|day|datetime` (many historic records are year-only).
- Enums use lowercase snake_case. Unknown values map to `other`, and the raw value is kept in a `*_raw` field.
- Missing values are `null` (empty cells in CSV). Never use `0`, `-999`, or `"N/A"` as placeholders.
  Adapters MUST convert source sentinel values (e.g. `-9999`) to `null`.

## Provenance (on every record)

| Field | Type | Notes |
|---|---|---|
| `source` | string | Adapter ID, e.g. `tx-twdb-gwdb` |
| `acquisition_method` | enum | `api`, `download`, `html` (web form over HTTP), `browser`. Set by the RunManager from the adapter. *(schema 1.1)* |
| `source_record_id` | string | ID of this row at the source |
| `source_url` | string \| null | Human-viewable URL for the record if one exists, else the query URL |
| `retrieved_at` | datetime | When the raw data was fetched (cache hits keep the original fetch time) |
| `raw_ref` | string | `raw/<adapter>/<file>#<index or json-pointer>` |

## Well

| Field | Type | Notes |
|---|---|---|
| `well_uid` | string | `<source>:<source_well_id>`. Unique within a run. |
| `source_well_id` | string | |
| `alt_ids` | object → JSON string in CSV | e.g. `{"usgs_site_no":"301234097...", "state_well_number":"58-42-501", "permit_no":"..."}` |
| `state_abbr`, `county_fips`, `county_name` | string | From the source if given, else from the run's `CountyRef` |
| `latitude`, `longitude` | number \| null | |
| `location_method` | string \| null | e.g. `gps`, `map`, `address_geocode`, `section_township_range`, `unknown` |
| `location_accuracy_ft` | number \| null | When the source states it |
| `original_crs` | string \| null | e.g. `EPSG:4269` |
| `location_outside_county` | boolean | Set by the core (not adapters) using `pointInCounty` |
| `well_name` | string \| null | |
| `owner_name` | string \| null | **Only when `includePersonalNames` is true**, else always null ([11](11-responsible-scraping.md)) |
| `well_use` | enum | `domestic, irrigation, public_supply, industrial, stock, monitoring, observation, commercial, geothermal, injection, test, other, unknown` |
| `well_use_raw` | string \| null | |
| `well_status` | enum | `active, inactive, plugged, abandoned, destroyed, proposed, unknown` |
| `well_depth_ft` | number \| null | Completed depth |
| `hole_depth_ft` | number \| null | Borehole depth |
| `casing_diameter_in` | number \| null | Primary casing |
| `screen_top_ft`, `screen_bottom_ft` | number \| null | Shallowest top / deepest bottom if there are several intervals |
| `aquifer_name` | string \| null | |
| `aquifer_code` | string \| null | Source code (USGS/state) |
| `land_surface_elevation_ft` | number \| null | |
| `elevation_datum` | string \| null | e.g. `NAVD88` |
| `completion_date` | date \| null | With `completion_date_precision` |
| `driller_name` | string \| null | Business/licensee name (public licensing info) |
| `driller_license` | string \| null | |
| `static_water_level_ft` | number \| null | Depth to water at completion |
| `static_water_level_date` | date \| null | |
| `yield_gpm` | number \| null | |
| `permit_number` | string \| null | |
| `possible_duplicate_of` | string[] → `;`-joined in CSV | Set by dedupe |
| + provenance fields | | |

## WaterLevel

| Field | Type | Notes |
|---|---|---|
| `well_uid` | string | Must reference a Well from the **same source**. If the source has levels without well metadata, the adapter emits a minimal Well. |
| `measured_at` | date/datetime | + `date_precision` |
| `depth_to_water_ft` | number \| null | Below land surface. Positive = below. Negative = above (flowing). |
| `water_level_elevation_ft` | number \| null | |
| `elevation_datum` | string \| null | |
| `measurement_method` | string \| null | e.g. `steel_tape`, `electric_tape`, `transducer`, `airline`, `reported` |
| `level_status` | enum | `static, pumping, recently_pumped, flowing, dry, obstructed, estimated, other` |
| `level_status_raw` | string \| null | |
| `measuring_agency` | string \| null | |
| `approval_status` | string \| null | `approved` / `provisional` where the source provides it (USGS) |
| + provenance | | `source_record_id` = source measurement ID, or `<well id>@<timestamp>` |

A level must have `depth_to_water_ft` or `water_level_elevation_ft`, or `level_status ∈ {dry, obstructed, flowing}`.

## WaterQualityResult (long format: one row per analyte per sample)

| Field | Type | Notes |
|---|---|---|
| `well_uid` | string | |
| `sample_id` | string | Source activity/sample ID |
| `sampled_at` | date/datetime | + `date_precision` |
| `sample_depth_ft` | number \| null | |
| `characteristic` | string | Analyte name as published, e.g. `Nitrate`, `Arsenic` |
| `characteristic_code` | string \| null | e.g. USGS parameter code `00618` |
| `cas_number` | string \| null | |
| `fraction` | string \| null | `dissolved`, `total`, … |
| `result_value` | number \| null | Null for non-detects |
| `result_text` | string | Value exactly as published (`<0.5`, `ND`, `12.3`) |
| `unit` | string \| null | As published, trimmed (`mg/L`, `ug/L`). **No unit conversion** in v1. |
| `detection_condition` | string \| null | e.g. `not_detected`, `detected_not_quantified` |
| `detection_limit`, `detection_limit_unit` | number/string \| null | |
| `result_qualifier` | string \| null | |
| `analytical_method` | string \| null | |
| `lab_name` | string \| null | |
| + provenance | | |

## Validation

- Every normalized record passes its zod schema. Failures go to `rejected.jsonl` as
  `{type, source, source_record_id, errors[], raw_ref}` and are counted in the summary (top 5 reasons).
- Soft checks become **warnings**, not rejections:
  - Coordinates outside the county (+500 m buffer) → `location_outside_county = true`
  - Lat/lon of `0,0`, or swapped (the longitude is positive for a US county) → set both to null and warn
  - `well_depth_ft` > 15,000 or < 0 → null + warn
  - `measured_at` in the future → reject

## Duplicates

> Since 2026-11-11 every source is fetched by every method it offers, so the same agency record often appears 2–3 times
> (e.g. `tx-twdb-gwdb` / `tx-twdb-arcgis` / `tx-twdb-viewer`). This is intended. They are linked here, and `duplicates.csv` has a
> `methods` column (e.g. `download/browser`) for the later cleaning step. Linking runs over the **whole day's** dataset.

The same physical well often appears in several sources (e.g. a TWDB GWDB well is also a USGS site).
The v1 policy is **flag, don't merge**:

1. **Explicit link**: when a record's `alt_ids` contains an ID that matches another source's
   `source_well_id` or `alt_ids` (e.g. a USGS site number), link them.
2. **Spatial link**: within 30 m (haversine), with depths within 10% (or either depth null), and
   different sources. Mark this as a *possible* duplicate.
3. Write both directions into `possible_duplicate_of`, and record the link basis (`id`/`spatial`) in `duplicates.csv`
   (`well_uid_a, well_uid_b, basis, distance_m`).

Use a grid index (≈0.001° cells) so spatial linking stays O(n) for counties with 100k+ wells.
