import { csvRows } from '../../core/files.js';
import { inDateRange } from '../../core/util.js';
import { bufferStream, levelFrom, num, parseDate, sameCounty, str, wellFrom } from '../common.js';
import type { AdapterContext, SourceAdapter } from '../types.js';

const HOST = 'https://www.ncwater.org';
const PAGE = `${HOST}/?page=343`;

/** DWR well IDs look like "F  43X1"; detail-page URLs replace each space with "*". */
const quado = (quad: string) => quad.replace(/ /g, '*');
const cleanId = (quad: string) => quad.replace(/\s+/g, '');

/** downloadtable.php generates a fresh CSV and links it; fetch the page, then the CSV. */
async function networkCsv(ctx: AdapterContext, inactive: 'n' | 'y'): Promise<{ body: Buffer; url: string; fetchedAt: string; rawRef: string }> {
  const pageUrl = `${HOST}/Data_and_Modeling/Ground_Water_Databases/downloadtable.php?tab=dwr&inactive=${inactive}`;
  const page = await ctx.http.request(pageUrl, { cache: false, timeoutMs: 120_000 });
  const href = page.text().match(/href=["']([^"']+\.csv)["']/i)?.[1];
  if (!href) throw new Error(`NC DWR download table page did not link a CSV (${pageUrl}) — the site may have changed`);
  const url = new URL(href, pageUrl).toString();
  const csv = await ctx.http.request(url, { cache: false, timeoutMs: 120_000 });
  const rawRef = ctx.raw.saveBuffer(`wells-${inactive === 'n' ? 'active' : 'inactive'}.csv`, csv.body, { url, fetchedAt: csv.fetchedAt });
  return { body: csv.body, url, fetchedAt: csv.fetchedAt, rawRef };
}

export const ncDwrLevels: SourceAdapter = {
  id: 'nc-dwr-gwlevels',
  name: 'NC DWR Groundwater Monitoring Network',
  version: '1.0.0',
  homepage: PAGE,
  specPath: 'specs/sources/north-carolina.md',
  states: ['NC'],
  dataTypes: ['wells', 'levels'],
  strategy: 'download',
  hosts: ['www.ncwater.org'],
  credentials: [],
  attribution: 'NC Department of Environmental Quality, Division of Water Resources',
  summaryNote:
    'NC private-well construction records are kept mostly by county health departments (and as scanned GW-1 forms), so NC wells here are DWR monitoring-network wells plus USGS/WQP sites — not every private well.',
  expectations: {
    requiredRawFields: { wells: ['quad', 'county'], levels: ['date'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(PAGE, { timeoutMs: 45_000 });
  },

  async *fetch(ctx, county) {
    const wells: Record<string, string>[] = [];
    for (const inactive of ['n', 'y'] as const) {
      ctx.phase(`downloading the ${inactive === 'n' ? 'active' : 'inactive'} monitoring-well list`);
      const t = await networkCsv(ctx, inactive);
      for await (const { row, line } of csvRows(bufferStream(t.body), { encoding: 'latin1' })) {
        if (!sameCounty(row.county, county)) continue;
        const payload = { ...row, _inactive: inactive };
        wells.push(payload);
        yield { kind: 'wells', sourceRecordId: cleanId(row.quad), payload, rawRef: `${t.rawRef}#L${line}`, sourceUrl: `${HOST}/?page=536&quado=${quado(row.quad)}`, retrievedAt: t.fetchedAt };
      }
    }
    if (!ctx.request.dataTypes.includes('levels')) return;
    // ncwater.org asks for a 10 s crawl delay (robots.txt); the client honors it, so this is slow by design.
    let i = 0;
    for (const w of wells) {
      if (ctx.request.maxRecords && i >= ctx.request.maxRecords) break;
      ctx.phase(`fetching levels for well ${++i} of ${wells.length} (10 s crawl delay)`);
      const detailUrl = `${HOST}/?page=536&quado=${quado(w.quad)}`;
      const detail = await ctx.http.request(detailUrl, { timeoutMs: 60_000 });
      const href = detail.text().match(/href=["']([^"']+_lev\.csv)["']/i)?.[1];
      if (!href) continue;
      const csvUrl = new URL(href, detailUrl).toString();
      const csv = await ctx.http.request(csvUrl, { okStatuses: [404], timeoutMs: 120_000 });
      if (csv.status === 404) continue;
      const rawRef = ctx.raw.saveBuffer(`levels-${cleanId(w.quad)}.csv`, csv.body, { url: csvUrl, fetchedAt: csv.fetchedAt });
      for await (const { row, line } of csvRows(bufferStream(csv.body))) {
        if (!inDateRange(row.date ?? '', ctx.request.since, ctx.request.until)) continue;
        yield { kind: 'levels', sourceRecordId: `${cleanId(w.quad)}@${row.date}#${line}`, payload: { ...row, _id: cleanId(w.quad) }, rawRef: `${rawRef}#L${line}`, sourceUrl: detailUrl, retrievedAt: csv.fetchedAt };
      }
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload as Record<string, string>;
    if (raw.kind === 'wells') {
      const id = cleanId(r.quad);
      const alt: Record<string, string> = { nc_dwr_id: id };
      if (str(r.usgsid)) alt.usgs_site_no = r.usgsid;
      const d = parseDate(r.datecons);
      return [{
        type: 'well',
        record: wellFrom('nc-dwr-gwlevels', raw, ctx.county, id, {
          alt_ids: alt,
          well_name: str(r.name),
          latitude: num(r.lat),
          longitude: num(r.lon),
          location_method: r.locacc === 'G' ? 'gps' : str(r.locacc),
          original_crs: 'EPSG:4269',
          well_use: 'observation',
          well_status: r._inactive === 'y' || r.existing === 'n' ? 'inactive' : 'active',
          well_depth_ft: num(r.depth, { allowZero: false }),
          casing_diameter_in: num(r.diameter, { allowZero: false }),
          screen_top_ft: num(r.top_scn, { allowZero: false }),
          screen_bottom_ft: num(r.bot_scn, { allowZero: false }),
          aquifer_code: str(r.aquifer),
          land_surface_elevation_ft: num(r.altlndsurf),
          completion_date: d?.date ?? null,
          completion_date_precision: d?.precision ?? null,
          yield_gpm: num(r.yield, { allowZero: false }),
        }),
      }];
    }
    const d = parseDate(r.date);
    if (!d) return [];
    const v = num(r['feet below land surface'], { sentinels: [] });
    // 999.99 = dry well, -222.22 = flowing well (documented on the DWR detail page).
    const dry = v === 999.99, flowing = v === -222.22;
    return [{
      type: 'level',
      record: levelFrom('nc-dwr-gwlevels', raw, r._id, {
        measured_at: d.date,
        date_precision: d.precision,
        depth_to_water_ft: dry || flowing ? null : v,
        water_level_elevation_ft: dry || flowing ? null : num(r.elevation, { sentinels: [] }),
        elevation_datum: null,
        measurement_method: null,
        level_status: dry ? 'dry' : flowing ? 'flowing' : 'static',
        level_status_raw: dry ? '999.99 (dry)' : flowing ? '-222.22 (flowing)' : null,
        measuring_agency: 'NC DWR',
        approval_status: null,
      }),
    }];
  },
};
