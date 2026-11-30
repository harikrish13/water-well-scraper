import * as cheerio from 'cheerio';
import { csvRows } from '../../core/files.js';
import { inDateRange, mapLevelStatus, mapWellUse } from '../../core/util.js';
import { bufferStream, levelFrom, num, parseDate, str, wellFrom } from '../common.js';
import type { AdapterContext, SourceAdapter } from '../types.js';

const BASE = 'https://owrb.csa.ou.edu/server/rest/services/Groundwater';
const WELLS_LAYER = `${BASE}/Groundwater_Wells/MapServer/0`;
const LEVEL_WELLS_LAYER = `${BASE}/Water_Level_Wells/MapServer/3`;
const common = {
  version: '1.0.0',
  homepage: 'https://oklahoma.gov/owrb/data-and-maps.html',
  specPath: 'specs/sources/oklahoma.md',
  states: ['OK'],
  strategy: 'api' as const,
  hosts: ['owrb.csa.ou.edu'],
  credentials: [],
  attribution: 'Oklahoma Water Resources Board (OWRB)',
};

/** Links on the retired www.owrb.ok.gov site now 301 to the agency home page (2026-11); don't emit them. */
const liveLink = (u: unknown): string | null => {
  const v = str(u);
  return v && /^https?:\/\//i.test(v) && !/\/\/www\.owrb\.ok\.gov\//i.test(v) ? v : null;
};

/** OWRB stores county names; compare case-insensitively. */
const where = (countyName: string) => `UPPER(county) = '${countyName.toUpperCase().replace(/'/g, "''")}'`;

async function probe(ctx: AdapterContext, layer: string): Promise<void> {
  await ctx.arcgis.count(layer, '1=1');
}

export const okWells: SourceAdapter = {
  ...common,
  id: 'ok-owrb-wells',
  name: 'OWRB Groundwater Well Records',
  dataTypes: ['wells'],
  expectations: {
    requiredRawFields: { wells: ['well_id', 'county'] },
  },

  healthCheck: (ctx) => probe(ctx, WELLS_LAYER),

  async *fetch(ctx, county) {
    ctx.phase('querying OWRB well records (ArcGIS)');
    const fields = ['objectid', 'latitude', 'longitude', 'elevation', 'el_method', 'well_id', 'county', 'work_type', 'permit', 'use_class', 'total_dpth', 'first_wtr', 'approx_yld', 'll_method', 'const_date', 'aquifer_code', 'basin_code', 'url'];
    if (ctx.config.includePersonalNames) fields.push('owner_name');
    let n = 0;
    for await (const f of ctx.arcgis.query(WELLS_LAYER, { where: where(county.countyName), outFields: fields, rawPrefix: 'wells' })) {
      yield { kind: 'wells', sourceRecordId: String(f.attributes.well_id ?? f.attributes.objectid), payload: { ...f.attributes, _x: f.geometry?.x, _y: f.geometry?.y }, rawRef: f.rawRef, sourceUrl: liveLink(f.attributes.url) ?? f.sourceUrl, retrievedAt: new Date().toISOString() };
      if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) return;
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload;
    const d = parseDate(r.const_date);
    return [{
      type: 'well',
      record: wellFrom('ok-owrb-wells', raw, ctx.county, String(r.well_id ?? r.objectid), {
        alt_ids: { owrb_well_id: String(r.well_id ?? '') , ...(str(r.permit) ? { ok_permit: String(r.permit) } : {}) },
        latitude: num(r.latitude) ?? num(r._y),
        longitude: num(r.longitude) ?? num(r._x),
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
        source_url: liveLink(r.url),
      }),
    }];
  },
};

/**
 * Parse an OWRB water-level data page/download. The format is not documented, so this accepts
 * either CSV or an HTML table, locating the date and depth columns by header text.
 */
export function parseLevelTable(body: string): { date: string; depth: string; raw: Record<string, string> }[] {
  const out: { date: string; depth: string; raw: Record<string, string> }[] = [];
  const pick = (headers: string[]) => ({
    di: headers.findIndex((h) => /date/i.test(h)),
    vi: headers.findIndex((h) => /depth|water\s*level|dtw|below/i.test(h) && !/well depth|total/i.test(h)),
  });
  if (/<table/i.test(body)) {
    const $ = cheerio.load(body);
    $('table').each((_, t) => {
      const rows = $(t).find('tr').toArray().map((tr) => $(tr).find('th,td').toArray().map((c) => $(c).text().trim()));
      const hi = rows.findIndex((r) => pick(r).di >= 0 && pick(r).vi >= 0);
      if (hi < 0) return;
      const headers = rows[hi];
      const { di, vi } = pick(headers);
      for (const r of rows.slice(hi + 1)) if (r[di] && r[vi]) out.push({ date: r[di], depth: r[vi], raw: Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])) });
    });
    return out;
  }
  const lines = body.split(/\r?\n/).filter(Boolean);
  const headers = (lines[0] ?? '').split(',').map((h) => h.replace(/"/g, '').trim());
  const { di, vi } = pick(headers);
  if (di < 0 || vi < 0) return out;
  for (const l of lines.slice(1)) {
    const c = l.split(',').map((x) => x.replace(/"/g, '').trim());
    if (c[di] && c[vi]) out.push({ date: c[di], depth: c[vi], raw: Object.fromEntries(headers.map((h, i) => [h, c[i] ?? ''])) });
  }
  return out;
}

export const okLevels: SourceAdapter = {
  ...common,
  id: 'ok-owrb-gwlevels',
  name: 'OWRB Groundwater Level Wells',
  dataTypes: ['wells', 'levels'],
  expectations: {
    requiredRawFields: { wells: ['well_id'] },
  },

  healthCheck: (ctx) => probe(ctx, LEVEL_WELLS_LAYER),

  async *fetch(ctx, county) {
    ctx.phase('querying OWRB water-level wells (ArcGIS)');
    const wells: any[] = [];
    for await (const f of ctx.arcgis.query(LEVEL_WELLS_LAYER, { where: where(county.countyName), outFields: '*', rawPrefix: 'level-wells' })) {
      const payload = { ...f.attributes, _x: f.geometry?.x, _y: f.geometry?.y };
      wells.push(payload);
      yield { kind: 'wells', sourceRecordId: String(f.attributes.well_id), payload, rawRef: f.rawRef, sourceUrl: liveLink(f.attributes.url) ?? f.sourceUrl, retrievedAt: new Date().toISOString() };
    }
    if (!ctx.request.dataTypes.includes('levels')) return;
    let i = 0;
    let unusable = 0;
    for (const w of wells) {
      const link = str(w.url_wld) ?? str(w.url_wl);
      if (!link || !/^https?:/i.test(link)) continue;
      // Stop early when the per-well level links are dead (as of 2026-11 they redirect to the OWRB home page).
      if (unusable >= 5) {
        ctx.log.warn({ event: 'adapter.site_change_suspected', data: { example: link } }, 'OWRB water-level links no longer return data (they redirect to the agency home page); skipping levels for the remaining wells');
        break;
      }
      ctx.phase(`fetching levels for well ${++i} of ${wells.length}`);
      const res = await ctx.http.request(link, { okStatuses: [404], timeoutMs: 60_000 });
      if (res.status === 404 || !/water_levels|display_graph|search/i.test(new URL(res.url).pathname)) {
        unusable++;
        continue;
      }
      const rawRef = ctx.raw.saveText(ctx.raw.nextName(`levels-${w.well_id}`, /<html/i.test(res.text()) ? 'html' : 'csv'), res.text(), { url: res.url, status: res.status, fetchedAt: res.fetchedAt });
      const rows = parseLevelTable(res.text());
      if (!rows.length) {
        unusable++;
        ctx.log.warn({ event: 'adapter.warning', data: { url: res.url } }, `no level table recognized for well ${w.well_id}`);
      } else unusable = 0;
      for (const [j, row] of rows.entries()) {
        const d = parseDate(row.date);
        if (d && !inDateRange(d.date, ctx.request.since, ctx.request.until)) continue;
        yield { kind: 'levels', sourceRecordId: `${w.well_id}@${row.date}#${j}`, payload: { well_id: w.well_id, ...row }, rawRef: `${rawRef}#row${j}`, sourceUrl: res.url, retrievedAt: res.fetchedAt };
      }
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload;
    if (raw.kind === 'wells') {
      return [{
        type: 'well',
        record: wellFrom('ok-owrb-gwlevels', raw, ctx.county, String(r.well_id), {
          alt_ids: { owrb_well_id: String(r.well_id) },
          latitude: num(r._y),
          longitude: num(r._x),
          well_use: 'observation',
          well_depth_ft: num(r.total_dpth, { allowZero: false }),
          aquifer_code: str(r.aquifer_code),
          source_url: liveLink(r.url),
        }),
      }];
    }
    const d = parseDate(r.date);
    if (!d) return [];
    const depth = num(r.depth, { sentinels: [] });
    const status = Object.values(r.raw ?? {}).join(' ');
    return [{
      type: 'level',
      record: levelFrom('ok-owrb-gwlevels', raw, String(r.well_id), {
        measured_at: d.date,
        date_precision: d.precision,
        depth_to_water_ft: depth,
        water_level_elevation_ft: null,
        elevation_datum: null,
        measurement_method: null,
        level_status: depth === null ? mapLevelStatus(status) : 'static',
        level_status_raw: null,
        measuring_agency: 'OWRB',
        approval_status: null,
      }),
    }];
  },
};

export { csvRows, bufferStream };
