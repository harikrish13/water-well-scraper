import { aliasRenamer, hubExportCsv } from '../../core/arcgis-hub.js';
import { openViewer, queryCountyInPage, resolveLayer } from '../../core/arcgis-viewer.js';
import { csvRows, fileStream } from '../../core/files.js';
import { pointInCounty } from '../../core/geography.js';
import { inDateRange, mapLevelStatus, mapWellUse } from '../../core/util.js';
import { levelFrom, num, parseDate, str, wellFrom } from '../common.js';
import type { NormalizeContext, RawRecord, SourceAdapter } from '../types.js';

/**
 * Oklahoma, additional methods (specs/sources/oklahoma.md):
 *  - ok-owrb-gmap      API: GMAP water-level wells + measurements (hosted feature service)
 *  - ok-owrb-gmap-hub  download: the same GMAP data as CSV files via the ArcGIS Hub export
 *  - ok-owrb-viewer    browser: OWRB "Groundwater Well Record Search" app
 * GMAP points carry no county field, so they are selected spatially with the county polygon at run time.
 */

const GMAP = 'https://services2.arcgis.com/fI5CUOPa2wdhkCHV/arcgis/rest/services/GMAP_Water_Levels/FeatureServer';
const GMAP_ITEM = '587e55f7f47b4de8b81a40f2d42719c7';
const VIEWER = 'https://experience.arcgis.com/experience/a1f0e568403e484d9ce07e1cfcedb7d8';
const common = {
  version: '1.0.0',
  specPath: 'specs/sources/oklahoma.md',
  states: ['OK'],
  credentials: [],
  attribution: 'Oklahoma Water Resources Board (OWRB)',
};

function gmapWell(source: string, raw: RawRecord, ctx: NormalizeContext) {
  const a = raw.payload;
  const id = String(a.mloc_id);
  return wellFrom(source, raw, ctx.county, id, {
    alt_ids: { owrb_gmap_id: id, ...(str(a.mloc_name) && a.mloc_name !== id ? { owrb_well_name: String(a.mloc_name) } : {}) },
    well_name: str(a.mloc_name),
    latitude: num(a.latitude) ?? num(a._lat),
    longitude: num(a.longitude) ?? num(a._lon),
    well_use: 'observation',
    source_url: 'https://experience.arcgis.com/experience/a1f0e568403e484d9ce07e1cfcedb7d8',
  });
}

function gmapLevel(source: string, raw: RawRecord) {
  const a = raw.payload;
  const d = parseDate(a.act_start_date);
  if (!d) return [];
  const status = [a.res_comments, a.act_comments].map(str).filter(Boolean).join('; ') || null;
  const value = num(a.res_measure_or_limit_numeric, { sentinels: [] });
  return [{
    type: 'level' as const,
    record: levelFrom(source, raw, String(a.mloc_id), {
      measured_at: d.date,
      date_precision: d.precision,
      depth_to_water_ft: value,
      water_level_elevation_ft: null,
      elevation_datum: null,
      measurement_method: null,
      level_status: mapLevelStatus(status?.replace(/^Well Status:\s*/i, '') ?? null),
      level_status_raw: status,
      measuring_agency: 'OWRB',
      approval_status: null,
    }),
  }];
}

const inCounty = (county: Parameters<typeof pointInCounty>[0], lon: unknown, lat: unknown) => {
  const x = num(lon), y = num(lat);
  return x !== null && y !== null && pointInCounty(county, x, y, 0);
};

export const okGmap: SourceAdapter = {
  ...common,
  id: 'ok-owrb-gmap',
  name: 'OWRB GMAP water levels (ArcGIS API)',
  homepage: GMAP,
  dataTypes: ['wells', 'levels'],
  strategy: 'api',
  hosts: ['services2.arcgis.com'],
  rateLimit: { requestsPerSecond: 2, maxConcurrent: 2 },
  expectations: { requiredRawFields: { wells: ['mloc_id'], levels: ['mloc_id', 'act_start_date'] } },

  async healthCheck(ctx) {
    await ctx.arcgis.layerInfo(`${GMAP}/0`);
  },

  async *fetch(ctx, county) {
    ctx.phase('querying GMAP wells inside the county (spatial)');
    const ids: string[] = [];
    for await (const f of ctx.arcgis.query(`${GMAP}/0`, { envelope: county.bbox, rawPrefix: 'gmap-wells' })) {
      if (!inCounty(county, f.attributes.longitude ?? f.geometry?.x, f.attributes.latitude ?? f.geometry?.y)) continue;
      ids.push(String(f.attributes.mloc_id));
      yield { kind: 'wells', sourceRecordId: String(f.attributes.mloc_id), payload: { ...f.attributes, _lon: f.geometry?.x, _lat: f.geometry?.y }, rawRef: f.rawRef, sourceUrl: f.sourceUrl, retrievedAt: new Date().toISOString() };
    }
    if (!ctx.request.dataTypes.includes('levels') || !ids.length) return;
    let n = 0;
    for (let i = 0; i < ids.length; i += 50) {
      ctx.phase(`fetching GMAP measurements (wells ${i + 1}–${Math.min(i + 50, ids.length)} of ${ids.length})`);
      const where = `mloc_id IN (${ids.slice(i, i + 50).map((x) => `'${x.replace(/'/g, "''")}'`).join(',')})`;
      for await (const f of ctx.arcgis.query(`${GMAP}/2`, { where, returnGeometry: false, rawPrefix: 'gmap-levels' })) {
        const d = parseDate(f.attributes.act_start_date);
        if (d && !inDateRange(d.date, ctx.request.since, ctx.request.until)) continue;
        yield { kind: 'levels', sourceRecordId: String(f.attributes.OBJECTID), payload: f.attributes, rawRef: f.rawRef, sourceUrl: f.sourceUrl, retrievedAt: new Date().toISOString() };
        if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) return;
      }
    }
  },

  normalize: (raw, ctx) => (raw.kind === 'wells' ? [{ type: 'well', record: gmapWell('ok-owrb-gmap', raw, ctx) }] : gmapLevel('ok-owrb-gmap', raw)),
};

export const okGmapHub: SourceAdapter = {
  ...common,
  id: 'ok-owrb-gmap-hub',
  name: 'OWRB GMAP water levels (Hub CSV download)',
  homepage: `https://www.arcgis.com/home/item.html?id=${GMAP_ITEM}`,
  dataTypes: ['wells', 'levels'],
  strategy: 'download',
  hosts: ['hub.arcgis.com', 'services2.arcgis.com'],
  rateLimit: { requestsPerSecond: 1, maxConcurrent: 1 },
  expectations: { requiredRawFields: { wells: ['mloc_id'], levels: ['mloc_id'] } },

  async healthCheck(ctx) {
    await ctx.http.request(`https://www.arcgis.com/sharing/rest/content/items/${GMAP_ITEM}?f=json`, { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    ctx.phase('requesting the GMAP wells CSV export');
    const pts = await hubExportCsv(ctx, GMAP_ITEM, 0);
    const ptsRef = ctx.raw.linkDownload(pts.url, pts.path, pts.fetchedAt, pts.bytes);
    const ids = new Set<string>();
    const renamePts = await aliasRenamer(ctx, `${GMAP}/0`);
    for await (const { row: rawRow, line } of csvRows(fileStream(pts.path))) {
      const row = renamePts(rawRow);
      if (!inCounty(county, row.longitude ?? row.x, row.latitude ?? row.y)) continue;
      ids.add(String(row.mloc_id));
      yield { kind: 'wells', sourceRecordId: String(row.mloc_id), payload: row, rawRef: `${ptsRef}#L${line}`, sourceUrl: pts.url, retrievedAt: pts.fetchedAt };
    }
    if (!ctx.request.dataTypes.includes('levels') || !ids.size) return;
    ctx.phase('requesting the GMAP measurements CSV export');
    const ms = await hubExportCsv(ctx, GMAP_ITEM, 2);
    const msRef = ctx.raw.linkDownload(ms.url, ms.path, ms.fetchedAt, ms.bytes);
    let n = 0;
    const renameMs = await aliasRenamer(ctx, `${GMAP}/2`);
    for await (const { row: rawRow, line } of csvRows(fileStream(ms.path))) {
      const row = renameMs(rawRow);
      if (!ids.has(String(row.mloc_id))) continue;
      const d = parseDate(row.act_start_date);
      if (d && !inDateRange(d.date, ctx.request.since, ctx.request.until)) continue;
      yield { kind: 'levels', sourceRecordId: String(row.OBJECTID ?? `${row.mloc_id}@${row.act_start_date}`), payload: row, rawRef: `${msRef}#L${line}`, sourceUrl: ms.url, retrievedAt: ms.fetchedAt };
      if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) return;
    }
  },

  normalize: (raw, ctx) => (raw.kind === 'wells' ? [{ type: 'well', record: gmapWell('ok-owrb-gmap-hub', raw, ctx) }] : gmapLevel('ok-owrb-gmap-hub', raw)),
};

export const okViewer: SourceAdapter = {
  ...common,
  id: 'ok-owrb-viewer',
  name: 'OWRB Groundwater Well Record Search (browser)',
  homepage: VIEWER,
  dataTypes: ['wells'],
  strategy: 'browser',
  hosts: ['experience.arcgis.com', 'owrb.csa.ou.edu'],
  rateLimit: { requestsPerSecond: 1, maxConcurrent: 1 },
  expectations: { requiredRawFields: { wells: ['well_id'] } },

  async healthCheck(ctx) {
    await ctx.http.request(VIEWER, { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    const { page, services } = await openViewer(ctx, VIEWER, { want: /Groundwater_Wells\/MapServer/i, maxWaitMs: 90_000 });
    const svc = services.find((s) => /Groundwater_Wells\/MapServer/i.test(s));
    if (!svc) throw new Error('the Well Record Search app no longer loads the Groundwater_Wells service');
    const layer = await resolveLayer(page, svc.replace(/\/\d+$/, ''), /overview|groundwater wells/i);
    ctx.phase('reading well records through the viewer');
    const fields = ['objectid', 'latitude', 'longitude', 'elevation', 'well_id', 'county', 'work_type', 'permit', 'use_class', 'total_dpth', 'first_wtr', 'approx_yld', 'll_method', 'const_date', 'aquifer_code'];
    if (ctx.config.includePersonalNames) fields.push('owner_name');
    let n = 0;
    for await (const f of queryCountyInPage(ctx, page, layer, county, { outFields: fields, rawPrefix: 'viewer-wells' })) {
      yield { kind: 'wells', sourceRecordId: String(f.attributes.well_id ?? f.attributes.objectid), payload: { ...f.attributes, _lon: f.lon, _lat: f.lat }, rawRef: f.rawRef, sourceUrl: VIEWER, retrievedAt: new Date().toISOString() };
      if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) return;
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload;
    const d = parseDate(r.const_date);
    return [{
      type: 'well',
      record: wellFrom('ok-owrb-viewer', raw, ctx.county, String(r.well_id ?? r.objectid), {
        alt_ids: { owrb_well_id: String(r.well_id ?? ''), ...(str(r.permit) ? { ok_permit: String(r.permit) } : {}) },
        latitude: num(r.latitude) ?? num(r._lat),
        longitude: num(r.longitude) ?? num(r._lon),
        location_method: str(r.ll_method),
        owner_name: ctx.includePersonalNames ? str(r.owner_name) : null,
        well_use: mapWellUse(r.use_class),
        well_use_raw: str(r.use_class),
        well_status: /plug/i.test(r.work_type ?? '') ? 'plugged' : 'unknown',
        well_depth_ft: num(r.total_dpth, { allowZero: false }),
        aquifer_code: str(r.aquifer_code),
        land_surface_elevation_ft: num(r.elevation, { allowZero: false }),
        completion_date: d?.date ?? null,
        completion_date_precision: d?.precision ?? null,
        static_water_level_ft: num(r.first_wtr, { allowZero: false }),
        yield_gpm: num(r.approx_yld, { allowZero: false }),
        permit_number: str(r.permit),
        source_url: VIEWER,
      }),
    }];
  },
};
