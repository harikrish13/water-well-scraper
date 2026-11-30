import { inDateRange, mapLevelStatus } from '../../core/util.js';
import { levelFrom, num, parseDate, str, wellFrom } from '../common.js';
import type { AdapterContext, SourceAdapter } from '../types.js';

const BASE = 'https://api.waterdata.usgs.gov/ogcapi/v1/collections';
const KEY = 'WS_USGS_API_KEY';
const ID = 'us-usgs-waterdata';

function headers(ctx: AdapterContext): Record<string, string> {
  const key = ctx.creds.get(KEY);
  return key ? { 'X-Api-Key': key, accept: 'application/geo+json' } : { accept: 'application/geo+json' };
}

/** Follow OGC API `next` links, saving each page to the raw store. */
async function* pages(ctx: AdapterContext, firstUrl: string, prefix: string): AsyncGenerator<{ features: any[]; url: string; rawName: string; fetchedAt: string }> {
  let url: string | undefined = firstUrl;
  let n = 0;
  while (url) {
    const res = await ctx.http.request(url, { headers: headers(ctx), credentialKey: ctx.creds.get(KEY) ? KEY : undefined });
    const json = res.json();
    const rawName = `${prefix}-${String(++n).padStart(4, '0')}.json`;
    ctx.raw.saveJson(rawName, json, { url, status: res.status, fetchedAt: res.fetchedAt });
    ctx.log.debug({ event: 'adapter.page', data: { prefix, page: n, count: json.features?.length ?? 0 } }, `${prefix} page ${n}: ${json.features?.length ?? 0}`);
    yield { features: json.features ?? [], url, rawName, fetchedAt: res.fetchedAt };
    url = json.links?.find((l: any) => l.rel === 'next')?.href;
  }
}

export const usgsWaterData: SourceAdapter = {
  id: ID,
  name: 'USGS Water Data (groundwater sites & levels)',
  version: '1.0.0',
  homepage: 'https://api.waterdata.usgs.gov/',
  specPath: 'specs/sources/usgs-national.md',
  states: '*',
  dataTypes: ['wells', 'levels'],
  strategy: 'api',
  hosts: ['api.waterdata.usgs.gov'],
  credentials: [
    { key: KEY, required: false, description: 'USGS Water Data API key (higher rate limit)', howToObtain: 'Free key: https://api.waterdata.usgs.gov/signup/' },
  ],
  rateLimit: { requestsPerSecond: 2, maxConcurrent: 2 },
  attribution: 'U.S. Geological Survey, public domain',
  expectations: {
    requiredRawFields: { wells: ['id'], levels: ['monitoring_location_id', 'time'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(`${BASE}/monitoring-locations?f=json`, { headers: headers(ctx), timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    const limit = Math.min(5000, ctx.request.maxRecords ?? 5000);
    const common = `state_code=${county.stateFips}&county_code=${county.countyFips}&site_type_code=GW`;
    const cap = ctx.request.maxRecords ?? Infinity;
    if (ctx.request.dataTypes.includes('wells')) {
      ctx.phase('fetching groundwater monitoring locations');
      let n = 0;
      wells: for await (const p of pages(ctx, `${BASE}/monitoring-locations/items?f=json&limit=${limit}&${common}`, 'monitoring-locations')) {
        for (const [i, f] of p.features.entries()) {
          yield { kind: 'wells', sourceRecordId: f.id, payload: { ...f.properties, _geometry: f.geometry }, rawRef: `raw/${ID}/${p.rawName}#/features/${i}`, sourceUrl: `https://waterdata.usgs.gov/monitoring-location/${f.properties.monitoring_location_number}/`, retrievedAt: p.fetchedAt };
          if (++n >= cap) break wells;
        }
      }
    }
    if (ctx.request.dataTypes.includes('levels')) {
      ctx.phase('fetching field water-level measurements');
      const dt = ctx.request.since || ctx.request.until ? `&datetime=${ctx.request.since ?? '..'}/${ctx.request.until ?? '..'}` : '';
      // 72019 = depth to water level, feet below land surface.
      let n = 0;
      levels: for await (const p of pages(ctx, `${BASE}/field-measurements/items?f=json&limit=${limit}&${common}&parameter_code=72019${dt}`, 'field-measurements')) {
        for (const [i, f] of p.features.entries()) {
          const props = f.properties;
          if (!inDateRange(String(props.time ?? ''), ctx.request.since, ctx.request.until)) continue;
          yield { kind: 'levels', sourceRecordId: f.id, payload: props, rawRef: `raw/${ID}/${p.rawName}#/features/${i}`, sourceUrl: p.url, retrievedAt: p.fetchedAt };
          if (++n >= cap) break levels;
        }
      }
    }
  },

  normalize(raw, ctx) {
    const p = raw.payload;
    if (raw.kind === 'wells') {
      const site = String(p.monitoring_location_number ?? String(p.id).replace(/^USGS-/, ''));
      const geom = p._geometry;
      const cd = parseDate(p.construction_date);
      return [{
        type: 'well',
        record: wellFrom(ID, raw, ctx.county, site, {
          alt_ids: { usgs_site_no: site },
          well_name: str(p.monitoring_location_name),
          latitude: geom?.coordinates ? num(geom.coordinates[1]) : null,
          longitude: geom?.coordinates ? num(geom.coordinates[0]) : null,
          location_method: str(p.horizontal_position_method_name),
          original_crs: str(p.original_horizontal_datum),
          well_use: 'unknown',
          well_use_raw: str(p.site_type),
          well_depth_ft: num(p.well_constructed_depth),
          hole_depth_ft: num(p.hole_constructed_depth),
          aquifer_code: str(p.aquifer_code) ?? str(p.national_aquifer_code),
          land_surface_elevation_ft: num(p.altitude),
          elevation_datum: str(p.vertical_datum),
          completion_date: cd?.date ?? null,
          completion_date_precision: cd?.precision ?? null,
        }),
      }];
    }
    const site = String(p.monitoring_location_id).replace(/^USGS-/, '');
    const d = parseDate(p.time);
    if (!d) return [];
    const quals: string[] = Array.isArray(p.qualifier) ? p.qualifier : p.qualifier ? [String(p.qualifier)] : [];
    const qualText = quals.join(', ') || null;
    return [{
      type: 'level',
      record: levelFrom(ID, raw, site, {
        measured_at: d.date,
        date_precision: d.precision,
        depth_to_water_ft: num(p.value, { sentinels: [] }),
        water_level_elevation_ft: null,
        elevation_datum: null,
        measurement_method: str(p.observing_procedure),
        level_status: mapLevelStatus(qualText),
        level_status_raw: qualText,
        measuring_agency: str(p.measuring_agency),
        approval_status: str(p.approval_status)?.toLowerCase() ?? null,
        source_url: `https://waterdata.usgs.gov/monitoring-location/${site}/`,
      }),
    }];
  },
};
