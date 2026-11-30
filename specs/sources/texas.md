# Source: Texas Water Development Board (TWDB)

| | |
|---|---|
| **Adapter IDs** | `tx-twdb-gwdb` (wells, levels, quality), `tx-twdb-sdr` (wells) |
| **States** | TX |
| **Strategy** | `download`: official statewide bulk archives, stream-filtered to the county |
| **Status** | **verified 2026-11-04** |
| **Credentials** | none |
| **Known test county** | Travis (48453) |

## Methods (all run; added 2026-11-11)

| Adapter | Method | Verified |
|---|---|---|
| `tx-twdb-gwdb` | download | GWDBDownload.zip (wells, levels, quality) |
| `tx-twdb-sdr` | download | SDRDownload.zip (driller reports) |
| `tx-twdb-arcgis` | api | `services.twdb.texas.gov/arcgis/rest/services/Public/TWDB_Groundwater_database/FeatureServer/0` (Travis: 1,526 wells) and `Public/WellReports/FeatureServer/0`, filtered `UPPER(County)=<county>` |
| `tx-twdb-viewer` | browser | Groundwater Data Viewer (`www3.twdb.texas.gov/.../GroundwaterDataViewer/?map=gwdb`) loads `Operational/TWDB_Groundwater_dbV2/MapServer/0` and `Operational/WellReports/MapServer/0`; those are queried from inside the page by county bbox + polygon |

Note: `www3.twdb.texas.gov` serves an incomplete TLS certificate chain. Chromium repairs it, but Node rejects it, so the viewer
adapter's health check probes `services.twdb.texas.gov` instead. Levels and quality are only published in the bulk download.

## Site change found during verification
The old page `groundwater/data/gwdbrpt.asp` now says "Relocated". Downloads now live on
`https://www.twdb.texas.gov/groundwater/data/data-well-reports.asp`. The adapters **read the download links from that
page** and fall back to the known URLs (logging `adapter.site_change_suspected`) if the links disappear.

## Verified downloads

| File | Size (2026-11) | Format |
|---|---|---|
| `/groundwater/data/GWDBDownload.zip` | 83 MB zip (≈1.8 GB uncompressed) | pipe-delimited `.txt`, header row, no text qualifier, cp1252 |
| `/groundwater/data/SDRDownload.zip` | 152 MB zip | pipe-delimited `.txt`, same conventions |
| `/groundwater/data/WellDataDownloads.csv`, `WaterLevelsDownloads.csv` | 65 MB / 625 MB | **Not used**: the water-level CSV has unquoted commas inside fields (e.g. aquifer descriptions), so its columns are unreliable. |

GWDB entries used (under `GWDBDownload/`): `WellMain`, `WellCasing`, `WaterLevels{Major,Minor,Combination,OtherUnassigned}`,
`WaterQuality{Major,Minor,Combination,OtherUnassigned}` (WaterQualityMajor alone is ≈1 GB uncompressed).
SDR entries used (under `SDRDownload/`): `WellData` (300 MB), `WellBoreHole`, `WellCasing`, `WellLevels`, `WellTest`.

Archives are cached in `cache/downloads/` (24 h TTL). After the TTL, a conditional request (`If-Modified-Since`) avoids a
re-download when TWDB hasn't republished.

## County mapping
Both archives have a `County` name column (e.g. `Travis`, `DeWitt`). Compared after normalization, and memoized per distinct value so 1 GB files aren't normalized line by line.

## Field mapping (verified headers)
**WellMain** → Well: `StateWellNumber` (id, `alt_ids.state_well_number`), `LatitudeDD`/`LongitudeDD` (NAD83),
`CoordinateSource`, `WellDepth`, `LandSurfaceElevation`, `Aquifer`/`AquiferCode`, `WellUse`, `Driller`,
`DrillingEndDate` (else Y/M/D parts), `USGSSiteNumber` (→ dedupe), `WellReportTrackingNumber` (→ SDR link),
`PluggingReportTrackingNumber` (→ plugged), `Owner` (personal-names rule). `WellCasing` adds diameter and screen interval.

**WaterLevels*** → WaterLevel: `MeasurementDate` (or parts), `DepthFromLSD`, `WaterElevation`, `Status` (Publishable/Questionable/No Measurement → `approval_status`),
`MethodOfMeasurement`, `MeasuringAgency`, `Remarks`+`Comments` → `level_status` (e.g. "Unable to measure because tape hangs" → `obstructed`).

**WaterQuality*** → WaterQualityResult: `SampleDate`, `SampleNumber`, `ParameterCode`, `ParameterDescription`, `ParameterUnitOfMeasure`,
`ParameterFlag` (`<` → not detected), `ParameterValue`, `AnalyzedLab`, `SampleTopInterval`.

**SDR WellData** → Well: `WellReportTrackingNumber`, `CoordDDLat`/`CoordDDLong`, `HorizontalDatumType`, `Elevation`, `ProposedUse`,
`DrillingStartDate`/`EndDate`, `CompanyName`, `LicenseNumber`, `PluggedWithin48Hrs`. Joined: max `WellBoreHole.BottomDepth` (depth),
`WellCasing` screen interval + blank-casing diameter, first `WellLevels.Measurement` (static level), first `WellTest.Yield`.
Owner name/address fields are dropped unless `includePersonalNames`.

## Per-well links
TWDB has no stable per-well deep link (`GetReports.aspx?Num=…` renders only a lookup form when tested in Chromium). `source_url` points at the
GWDB (`?map=gwdb`) or SDR (`?map=sdr`) viewer. The IDs are in `source_well_id` / `alt_ids`.

## Live result (Travis, `--since 2015-01-01 --max-records 500`)
GWDB: 500 wells / 500 levels / 500 quality in 30 s (download cached). SDR: 500 wells in 27 s. Run status `success`.

## Terms review
TWDB public data; attribution "Texas Water Development Board". robots.txt only disallows `/calendar/`. Reviewed 2026-11-04.
