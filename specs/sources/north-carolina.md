# Source: North Carolina DEQ — Division of Water Resources (NC DWR)

| | |
|---|---|
| **Adapter IDs** | `nc-dwr-gwlevels` (wells + levels) |
| **States** | NC |
| **Strategy** | `html`: generated CSV downloads + per-well detail pages |
| **Status** | **verified 2026-11-04** |
| **Credentials** | none |
| **Known test county** | Onslow (37133): 76 active network wells. Wake has 1 active DWR well. |

## Methods (all run; added 2026-11-11)

| Adapter | Method | Verified |
|---|---|---|
| `nc-dwr-gwlevels` | download | Network CSVs + per-well level CSVs (relabeled from `html`: what it really does is download files) |
| `nc-dwr-browser` | browser | Same pages in Chromium (table page → CSV link; detail page → `*_lev.csv` link). The 10 s crawl delay applies to every page action. |
| API | **not available** | The DWR map (`/GWMS/openlayers/ol.php`) only requests rendered images from MapServer WMS (`/cgi-bin/mapserv.exe?...REQUEST=GetMap`); there is no feature/data endpoint. |

## Coverage gap (shown in every NC run summary)
NC private-well permits and construction records are kept by county health departments, and DWR's GW-1 construction records are
scanned documents (out of scope for v1). NC wells therefore come from the DWR monitoring network plus the USGS/WQP baseline.
DWR has active wells in 69 of 100 counties.

## Verified flow
1. `GET https://www.ncwater.org/Data_and_Modeling/Ground_Water_Databases/downloadtable.php?tab=dwr&inactive=n` (and `inactive=y`)
   → an HTML page ("695 records created…") linking freshly generated files under `/Data_and_Modeling/Ground_Water_Databases/potmaps/gwbdatafiles/`
   (`dwr_active<n>.csv` and `.txt`). The CSV has columns:
   `quad, usgsid, lat, lon, northing83, easting83, locacc, name, county, aquifer, datecons, depth, diameter, yield, altlndsurf, top_scn, bot_scn, existing, recbox, netname, mp, temperature, multiscreen`.
2. Filter by `county`. The well ID is `quad` (e.g. `F  43X1`).
3. Well detail page `GET https://www.ncwater.org/?page=536&quado=F**43X1` (each space → `*`) links `…/gwbdatafiles/<id>_<n>_lev.csv`.
4. Level CSV: `date, feet below land surface, elevation`. **Sentinels:** `999.99` = dry well, `-222.22` = flowing well (stated on the detail page).

The county well listing linked from the main page (`?page=537&…&countyname=w`) now returns "Page Not Found". The adapter doesn't use it.

## Etiquette
`robots.txt` sets **`Crawl-delay: 10`**. The run honors it automatically (the per-host limiter is set to 1 request per 10 s), so the
level step takes about 20 s per well (detail page + CSV). Use `--since` / `--max-records` for quick looks.

## Terms review
Public DEQ data. robots.txt disallows `/GWadmin/*` (not used) and other admin paths. Attribution: "NC DEQ Division of Water Resources". Reviewed 2026-11-04.
