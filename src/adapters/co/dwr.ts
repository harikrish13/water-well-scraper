import type { CountyRef } from '../../core/geography.js';
import { inDateRange, mapLevelStatus, mapWellStatus, mapWellUse } from '../../core/util.js';
import { levelFrom, num, parseDate, str, wellFrom } from '../common.js';
import type { AdapterContext, RawRecord, SourceAdapter } from '../types.js';

const BASE = 'https://dwr.state.co.us/Rest/GET/api/v2';
const KEY = 'WS_CO_DWR_API_KEY';
const credentials = [
  { key: KEY, required: false, description: 'Colorado DWR REST API key (higher request quota)', howToObtain: 'Sign in at https://dwr.state.co.us/Rest/GET/Help and copy "My Api Key"' },
];
const common = {
  version: '1.0.0',
  homepage: 'https://dwr.state.co.us/Rest/GET/Help',
  specPath: 'specs/sources/colorado.md',
  states: ['CO'],
  strategy: 'api' as const,
  hosts: ['dwr.state.co.us'],
  credentials,
  rateLimit: { requestsPerSecond: 2, maxConcurrent: 2 },
  attribution: 'Colorado Division of Water Resources / Colorado’s Decision Support Systems (CDSS)',
};

/** DWR uses upper-case county names ("EL PASO"). */
const coCounty = (c: CountyRef) => c.countyName.toUpperCase();

function url(ctx: AdapterContext, path: string, params: Record<string, string>): string {
  const p = new URLSearchParams({ format: 'json', ...params });
  const key = ctx.creds.get(KEY);
  if (key) p.set('apiKey', key);
  return `${BASE}/${path}?${p}`;
}

/** Page through a CDSS endpoint (PageNumber / PageCount envelope). "No records" comes back as 404. */
async function* cdssPages(ctx: AdapterContext, path: string, params: Record<string, string>, prefix: string, pageSize = 50000): AsyncGenerator<{ rows: any[]; url: string; rawName: string; fetchedAt: string }> {
  for (let page = 1; ; page++) {
    const u = url(ctx, path, { ...params, pageSize: String(pageSize), pageIndex: String(page) });
    const res = await ctx.http.request(u, { okStatuses: [404], timeoutMs: 300_000, credentialKey: ctx.creds.get(KEY) ? KEY : undefined });
    if (res.status === 404) return;
    const text = res.text();
    if (!text.startsWith('{')) {
      if (/no records|not found/i.test(text)) return;
      throw new Error(`Unexpected CDSS response: ${text.slice(0, 200)}`);
    }
    const json = JSON.parse(text);
    const rawName = `${prefix}-${String(page).padStart(4, '0')}.json`;
    ctx.raw.saveText(rawName, text, { url: u, status: res.status, fetchedAt: res.fetchedAt });
    yield { rows: json.ResultList ?? [], url: u, rawName, fetchedAt: res.fetchedAt };
    if (!json.PageCount || page >= json.PageCount) return;
  }
}

function coDate(v: unknown) {
  return parseDate(typeof v === 'string' ? v.replace(/T00:00:00(-0\d:00)?$/, '') : v);
}

export const coWellPermits: SourceAdapter = {
  ...common,
  id: 'co-dwr-wellpermits',
  name: 'Colorado DWR Well Permits',
  dataTypes: ['wells'],
  expectations: {
    requiredRawFields: { wells: ['receipt', 'county'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(url(ctx, 'referencetables/county/', { pageSize: '1' }), { cache: false, timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    ctx.phase('fetching well permits');
    const pageSize = ctx.request.maxRecords ? Math.min(50000, ctx.request.maxRecords) : 50000;
    for await (const p of cdssPages(ctx, 'wellpermits/wellpermit/', { county: coCounty(county) }, 'wellpermits', pageSize)) {
      for (const [i, r] of p.rows.entries()) {
        yield { kind: 'wells', sourceRecordId: String(r.receipt).trim(), payload: r, rawRef: `raw/co-dwr-wellpermits/${p.rawName}#/ResultList/${i}`, sourceUrl: str(r.moreInformation)?.trim() ?? p.url, retrievedAt: p.fetchedAt };
      }
      if (ctx.request.maxRecords) return;
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload;
    const receipt = String(r.receipt).trim();
    const completed = coDate(r.dateWellCompleted) ?? coDate(r.date1stBeneficialUse);
    const swl = coDate(r.staticWaterLevelDate);
    const alt: Record<string, string> = { co_receipt: receipt };
    if (str(r.permit)) alt.co_permit = String(r.permit).trim();
    if (str(r.wdid)) alt.co_wdid = String(r.wdid).trim();
    let status = mapWellStatus(r.permitCurrentStatusDescr);
    if (r.dateWellPlugged) status = 'plugged';
    return [{
      type: 'well',
      record: wellFrom('co-dwr-wellpermits', raw, ctx.county, receipt, {
        alt_ids: alt,
        latitude: num(r.latitude),
        longitude: num(r.longitude),
        location_method: str(r.locationAccuracy),
        original_crs: 'EPSG:4326',
        owner_name: ctx.includePersonalNames && r.contactType === 'Owner' ? str(r.contactName) : null,
        well_use: mapWellUse(r.associatedUses),
        well_use_raw: str(r.associatedUses),
        well_status: status,
        well_depth_ft: num(r.depthTotal, { allowZero: false }),
        screen_top_ft: num(r.topPerforatedCasing, { allowZero: false }),
        screen_bottom_ft: num(r.bottomPerforatedCasing, { allowZero: false }),
        aquifer_name: str(r.asBuiltAquifers) ?? str(r.associatedAquifers),
        land_surface_elevation_ft: num(r.elevation, { allowZero: false }),
        completion_date: completed?.date ?? null,
        completion_date_precision: completed?.precision ?? null,
        driller_name: str(r.driller),
        driller_license: str(r.drillerLic),
        static_water_level_ft: num(r.staticWaterLevel),
        static_water_level_date: swl?.date ?? null,
        yield_gpm: num(r.pumpTestYield),
        permit_number: str(r.permit),
        source_url: str(r.moreInformation)?.trim() ?? null,
      }),
    }];
  },
};

export const coWaterLevels: SourceAdapter = {
  ...common,
  id: 'co-dwr-waterlevels',
  name: 'Colorado DWR Groundwater Levels',
  dataTypes: ['wells', 'levels'],
  expectations: {
    requiredRawFields: { wells: ['wellId'], levels: ['wellId', 'measurementDate'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(url(ctx, 'referencetables/county/', { pageSize: '1' }), { cache: false, timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    ctx.phase('fetching water-level monitoring wells');
    const wells: any[] = [];
    for await (const p of cdssPages(ctx, 'groundwater/waterlevels/wells/', { county: coCounty(county) }, 'wells')) {
      for (const [i, r] of p.rows.entries()) {
        wells.push(r);
        yield { kind: 'wells', sourceRecordId: String(r.wellId), payload: r, rawRef: `raw/co-dwr-waterlevels/${p.rawName}#/ResultList/${i}`, sourceUrl: str(r.moreInformation) ?? p.url, retrievedAt: p.fetchedAt };
      }
    }
    if (!ctx.request.dataTypes.includes('levels')) return;
    // Measurements must be requested one well at a time; skip wells whose period of record misses the range.
    const todo = wells.filter((w) => (w.porCount ?? 1) > 0 && (!ctx.request.since || !w.porEnd || String(w.porEnd).slice(0, 10) >= ctx.request.since) && (!ctx.request.until || !w.porStart || String(w.porStart).slice(0, 10) <= ctx.request.until));
    let n = 0;
    let levels = 0;
    for (const w of todo) {
      if (ctx.request.maxRecords && levels >= ctx.request.maxRecords) break;
      ctx.phase(`fetching measurements for well ${++n} of ${todo.length}`);
      for await (const p of cdssPages(ctx, 'groundwater/waterlevels/wellmeasurements/', { wellId: String(w.wellId) }, `measurements-${w.wellId}`)) {
        for (const [i, m] of p.rows.entries()) {
          const d = String(m.measurementDate ?? '').slice(0, 10);
          if (!inDateRange(d, ctx.request.since, ctx.request.until)) continue;
          levels++;
          yield { kind: 'levels', sourceRecordId: `${m.wellId}@${m.measurementDate}#${i}`, payload: m, rawRef: `raw/co-dwr-waterlevels/${p.rawName}#/ResultList/${i}`, sourceUrl: `https://dwr.state.co.us/Tools/GroundWater/WaterLevels/${m.wellId}`, retrievedAt: p.fetchedAt };
        }
      }
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload;
    if (raw.kind === 'wells') {
      const alt: Record<string, string> = { co_dwr_wellid: String(r.wellId) };
      if (str(r.receipt)) alt.co_receipt = String(r.receipt).trim();
      if (str(r.permit)) alt.co_permit = String(r.permit).trim();
      if (str(r.usgsSiteId)) alt.usgs_site_no = String(r.usgsSiteId).trim();
      return [{
        type: 'well',
        record: wellFrom('co-dwr-waterlevels', raw, ctx.county, String(r.wellId), {
          alt_ids: alt,
          well_name: str(r.wellName),
          latitude: num(r.latitude),
          longitude: num(r.longitude),
          location_method: str(r.locationAccuracy),
          well_use: 'observation',
          well_use_raw: str(r.publicationName),
          well_depth_ft: num(r.wellDepth, { allowZero: false }),
          screen_top_ft: num(r.topPerforatedCasing, { allowZero: false }),
          screen_bottom_ft: num(r.bottomPerforatedCasing, { allowZero: false }),
          aquifer_name: str(r.aquifers),
          land_surface_elevation_ft: num(r.elevation, { allowZero: false }),
          permit_number: str(r.permit),
          source_url: str(r.moreInformation),
        }),
      }];
    }
    const d = coDate(r.measurementDate);
    if (!d) return [];
    const depth = num(r.depthWaterBelowLandSurface) ?? num(r.depthToWater);
    return [{
      type: 'level',
      record: levelFrom('co-dwr-waterlevels', raw, String(r.wellId), {
        measured_at: d.date,
        date_precision: d.precision,
        depth_to_water_ft: depth,
        water_level_elevation_ft: num(r.elevationOfWater),
        elevation_datum: null,
        measurement_method: null,
        level_status: mapLevelStatus(null),
        level_status_raw: null,
        measuring_agency: str(r.dataSource),
        approval_status: r.published === 'Yes' ? 'approved' : str(r.published),
      }),
    }];
  },
};

export type { RawRecord };
