# Source: Kansas Geological Survey (KGS)

| | |
|---|---|
| **Adapter IDs** | `ks-kgs-wwc5` (wells), `ks-kgs-wizard` (wells + levels) |
| **States** | KS |
| **Strategy** | WWC5: `download` (statewide archive). WIZARD: `html` (session-based search form → generated CSVs). |
| **Status** | **verified 2026-11-04** |
| **Credentials** | none |
| **Known test county** | Finney (20055): WIZARD 280 wells / ≈17,100 levels |

## Methods (all run; added 2026-11-11)

| Adapter | Method | Verified |
|---|---|---|
| `ks-kgs-wwc5` | download | `wwc5_wells.zip` |
| `ks-kgs-wizard` | html | WIZARD form over HTTP |
| `ks-kgs-wwc5-arcgis` | api | `services2.arcgis.com/ZOdjAzAQ2B0f85zi/arcgis/rest/services/Water_Wells_WWC5/FeatureServer/0` (found in the KGS WWC5 map's web-map configuration); `UPPER(COUNTY)=<county>` (Finney: 5,494). Adds casing diameter, screen intervals, and yield. |
| `ks-kgs-wizard-browser` | browser | WIZARD in Chromium: `select[name=f_c]` ← county FIPS, **Select Wells**, then `wizarddownload.cfm`; CSVs fetched with the browser session |

`f_st` (state) is now taken from the run's state FIPS, not a constant.

## WWC5: verified
- Archive: `https://www.kgs.ku.edu/PRS/Ora_Archive/wwc5_wells.zip` (20 MB; also `wwc5_wells_full.zip`), linked from
  `https://www.kgs.ku.edu/Magellan/WaterWell/index.html`. The entry `wwc5_wells.txt` (118 MB) is a quoted CSV.
- Columns (documented at `Magellan/WaterWell/file_format.html`): `WELL_ID, COUNTY, TOWNSHIP, … LONGITUDE, LATITUDE (NAD27), LONG_LAT_TYPE
  (GPS / From PLSS), OWNER, WELL_USE, COMPLE_DATE (10-Jul-1978), STATUS, OTHER_ID, DWR_NUMBER, DIRECTIONS, WELL_DEPTH, ELEV, STATIC_DEPTH,
  EST_YIELD, DRILLER, WELL_KID, SCANNED, URL, NAD83_LONGITUDE, NAD83_LATITUDE, CONTRACTORS_LICENSE_NUMBER`.
- NAD83 coordinates are preferred. `WELL_KID` → `alt_ids.kgs_well_kid` (links to WIZARD). `URL` is the per-well deep link.

## WIZARD: verified
The server **moved** from `hercules.kgs.ku.edu` (unreachable) to `https://geohydro.kgs.ku.edu/geohydro/wizard/`.

1. `POST wizardviewer.cfm` (multipart) with `f_c=<county FIPS as integer, e.g. 55>`, `f_st=20`, `f_only=Y`, optional `f_dstart`/`f_dend` (MM/DD/YYYY).
   The response is a 302 that sets `CFID`/`CFTOKEN`/`JSESSIONID` cookies → `wizardwelllisting.cfm` ("280 records currently selected").
2. `GET wizarddownload.cfm` (same cookies) → a page linking two generated files on `maps.kgs.ku.edu/gh/geohydro/downloads/`:
   `sites<timestamp>.csv` and `wlevel<timestamp>.csv`.
3. Sites columns: `USGS_ID, …, LATITUDE, LONGITUDE, LAT_LONG_SOURCE, LOCAL_WELL_NUMBER, LAND_SURFACE_ALTITUDE, WELL_CONSTRUCTION_DATE,
   USE_OF_SITE_PRIMARY, USE_OF_WATER_PRIMARY (I/H/P/S/…), DEPTH_OF_HOLE, DEPTH_OF_WELL, INV_WATER_LEVEL(+_DATE), AQUIFER_CODE, ALTITUDE_DATUM,
   LAT_LONG_DATUM, WELL_KID`. Levels columns: `USGS_ID, SEQUENCE_NUMBER, MEASUREMENT_DATE_AND_TIME (MM/DD/YYYY), DEPTH_TO_WATER, STATUS, METHOD, …`.
   Status/method use USGS GWSI codes (mapped in the adapter).

`USGS_ID` → `alt_ids.usgs_site_no`, so WIZARD wells link to USGS sites in dedupe.

## Terms review
KGS disclaimers at `Magellan/WaterWell/disclaim.html` and `wizard/wizarddisclaim.html`. Public data. robots.txt does not restrict these paths.
Attribution: "Kansas Geological Survey". Reviewed 2026-11-04.
