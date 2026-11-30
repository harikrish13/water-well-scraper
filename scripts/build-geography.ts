/**
 * Builds data/counties.json and data/county-geometries.json from the Census TIGERweb
 * "Counties" layer (current vintage). Run with: npm run build:geography
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STATES } from '../src/core/states.js';
import { PROJECT_ROOT } from '../src/version.js';

const LAYER = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/1';

type Ring = [number, number][];

function bboxOf(geom: { type: string; coordinates: any }): [number, number, number, number] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const polys: Ring[][] = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  for (const poly of polys) for (const ring of poly) for (const [x, y] of ring) {
    if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY].map((v) => Math.round(v * 1e5) / 1e5) as [number, number, number, number];
}

async function fetchState(fips: string): Promise<any[]> {
  const params = new URLSearchParams({
    where: `STATE='${fips}'`,
    outFields: 'GEOID,STATE,COUNTY,BASENAME,NAME,LSADC,CENTLAT,CENTLON',
    returnGeometry: 'true',
    maxAllowableOffset: '0.002',
    geometryPrecision: '5',
    outSR: '4326',
    f: 'geojson',
  });
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`${LAYER}/query?${params}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json: any = await res.json();
      if (!json.features) throw new Error(JSON.stringify(json).slice(0, 200));
      return json.features;
    } catch (e) {
      if (attempt === 4) throw e;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  return [];
}

const counties: any[] = [];
const geometries: Record<string, unknown> = {};
for (const st of STATES) {
  const feats = await fetchState(st.fips);
  for (const f of feats) {
    const p = f.properties;
    counties.push({
      stateAbbr: st.abbr,
      stateName: st.name,
      stateFips: st.fips,
      countyName: p.BASENAME,
      countyFullName: p.NAME,
      countyFips: p.COUNTY,
      geoid: p.GEOID,
      lsad: p.LSADC,
      centroid: [Number(p.CENTLON), Number(p.CENTLAT)],
      bbox: f.geometry ? bboxOf(f.geometry) : null,
    });
    if (f.geometry) geometries[p.GEOID] = f.geometry;
  }
  process.stdout.write(`${st.abbr}:${feats.length} `);
}
counties.sort((a, b) => a.geoid.localeCompare(b.geoid));
mkdirSync(join(PROJECT_ROOT, 'data'), { recursive: true });
writeFileSync(join(PROJECT_ROOT, 'data', 'counties.json'), JSON.stringify(counties));
writeFileSync(join(PROJECT_ROOT, 'data', 'county-geometries.json'), JSON.stringify(geometries));
writeFileSync(
  join(PROJECT_ROOT, 'data', 'README.md'),
  `# Geography reference data\n\nGenerated ${new Date().toISOString().slice(0, 10)} by \`npm run build:geography\` from the Census Bureau\nTIGERweb "Counties" layer (current vintage):\n${LAYER}\n\n- \`counties.json\`: ${counties.length} counties and equivalents (state, names, FIPS, GEOID, centroid, bbox)\n- \`county-geometries.json\`: generalized polygons (≈200 m tolerance), keyed by GEOID\n`,
);
console.log(`\nWrote ${counties.length} counties.`);
