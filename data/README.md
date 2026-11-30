# Geography reference data

Generated 2026-11-04 by `npm run build:geography` from the Census Bureau
TIGERweb "Counties" layer (current vintage):
https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/1

- `counties.json`: 3144 counties and equivalents (state, names, FIPS, GEOID, centroid, bbox)
- `county-geometries.json`: generalized polygons (≈200 m tolerance), keyed by GEOID
