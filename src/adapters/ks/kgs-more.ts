import { csvRows } from '../../core/files.js';
import { inDateRange, mapLevelStatus, mapWellStatus, mapWellUse } from '../../core/util.js';
import { bufferStream, levelFrom, num, parseDate, str, usDate, wellFrom } from '../common.js';
import type { SourceAdapter } from '../types.js';
import { ksWizard } from './kgs.js';

/** Kansas, API and browser methods (specs/sources/kansas.md). */

const WWC5_LAYER = 'https://services2.arcgis.com/ZOdjAzAQ2B0f85zi/arcgis/rest/services/Water_Wells_WWC5/FeatureServer/0';
const WIZ = 'https://geohydro.kgs.ku.edu/geohydro/wizard';

export const ksWwc5Arcgis: SourceAdapter = {
  id: 'ks-kgs-wwc5-arcgis',
  name: 'KGS WWC5 water wells feature service (ArcGIS)',
  version: '1.0.0',
  homepage: 'https://maps.kgs.ku.edu/wwc5/index.html?t=wwc5',
  specPath: 'specs/sources/kansas.md',
  states: ['KS'],
  dataTypes: ['wells'],
  strategy: 'api',
  hosts: ['services2.arcgis.com'],
  credentials: [],
  rateLimit: { requestsPerSecond: 2, maxConcurrent: 2 },
  attribution: 'Kansas Geological Survey (KGS)',
  expectations: { requiredRawFields: { wells: ['INPUT_SEQ_NUMBER', 'COUNTY'] } },

  async healthCheck(ctx) {
    await ctx.arcgis.layerInfo(WWC5_LAYER);
  },

  async *fetch(ctx, county) {
    ctx.phase('querying WWC5 wells (ArcGIS API)');
    let n = 0;
    const where = `UPPER(COUNTY) = '${county.countyName.toUpperCase().replace(/'/g, "''")}'`;
    for await (const f of ctx.arcgis.query(WWC5_LAYER, { where, rawPrefix: 'wwc5' })) {
      yield { kind: 'wells', sourceRecordId: String(f.attributes.INPUT_SEQ_NUMBER ?? f.attributes.OBJECTID), payload: { ...f.attributes, _lon: f.geometry?.x, _lat: f.geometry?.y }, rawRef: f.rawRef, sourceUrl: f.attributes.KGS_URL ?? f.sourceUrl, retrievedAt: new Date().toISOString() };
      if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) return;
    }
  },

  normalize(raw, ctx) {
    const a = raw.payload as Record<string, any>;
    const id = String(a.INPUT_SEQ_NUMBER ?? a.OBJECTID);
    const d = parseDate(a.COMPLETION_DATE) ?? parseDate(a.COMP_DATE_TXT);
    const screensTop = [a.SCREEN_INTERVAL_FROM_1, a.SCREEN_INTERVAL_FROM_2, a.SCREEN_INTERVAL_FROM_3, a.SCREEN_INTERVAL_FROM_4].map((v) => num(v, { allowZero: false })).filter((v): v is number => v !== null);
    const screensBot = [a.SCREEN_INTERVAL_TO_1, a.SCREEN_INTERVAL_TO_2, a.SCREEN_INTERVAL_TO_3, a.SCREEN_INTERVAL_TO_4].map((v) => num(v, { allowZero: false })).filter((v): v is number => v !== null);
    const alt: Record<string, string> = { kgs_wwc5_id: id };
    if (str(a.WELL_KID)) alt.kgs_well_kid = String(a.WELL_KID).trim();
    if (str(a.USGS_ID)) alt.usgs_site_no = String(a.USGS_ID).trim();
    if (str(a.DWR_APPROPRIATION_NUMBER)) alt.ks_dwr_number = String(a.DWR_APPROPRIATION_NUMBER);
    return [{
      type: 'well',
      record: wellFrom('ks-kgs-wwc5-arcgis', raw, ctx.county, id, {
        alt_ids: alt,
        latitude: num(a.NAD83_LATITUDE) ?? num(a._lat),
        longitude: num(a.NAD83_LONGITUDE) ?? num(a._lon),
        location_method: str(a.LONGITUDE_LATITUDE_SOURCE),
        original_crs: 'EPSG:4269',
        owner_name: ctx.includePersonalNames ? str(a.OWNER_NAME) : null,
        well_use: mapWellUse(a.USE_DESC),
        well_use_raw: str(a.USE_DESC),
        well_status: mapWellStatus(a.STATUS),
        well_depth_ft: num(a.DEPTH_OF_COMPLETED_WELL, { allowZero: false }),
        casing_diameter_in: num(a.CASING_DIAM_1, { allowZero: false }),
        screen_top_ft: screensTop.length ? Math.min(...screensTop) : null,
        screen_bottom_ft: screensBot.length ? Math.max(...screensBot) : null,
        aquifer_name: str(a.GEOLOGICAL_FORMATION),
        land_surface_elevation_ft: num(a.ELEVATION_OF_WELL, { allowZero: false }),
        completion_date: d?.date ?? null,
        completion_date_precision: d?.precision ?? null,
        driller_name: str(a.CONTRACTOR_NAME ?? a.CONTRACTOR),
        driller_license: str(a.CONTRACTORS_LICENSE_NUMBER ?? a.CONTRACTORS_LICENSE),
        static_water_level_ft: num(a.STATIC_WATER_LEVEL, { allowZero: false }),
        yield_gpm: num(a.ESTIMETED_YIELD, { allowZero: false }),
        source_url: str(a.KGS_URL),
      }),
    }];
  },
};

/**
 * WIZARD driven in a real browser: choose the county in the search form, submit, open the download
 * page and fetch the generated CSVs with the browser session's cookies.
 */
export const ksWizardBrowser: SourceAdapter = {
  ...ksWizard,
  id: 'ks-kgs-wizard-browser',
  name: 'KGS WIZARD water levels (browser)',
  strategy: 'browser',

  async *fetch(ctx, county) {
    const session = await ctx.browser();
    const page = await session.newPage();
    const index = `${WIZ}/index.html`;
    await ctx.http.throttle(index);
    ctx.phase('opening the WIZARD search form');
    await page.goto(index, { waitUntil: 'domcontentloaded' });
    await session.assertNotBlocked(page);
    // County options use the county FIPS number as their value; select from the run's county, not a list in code.
    await page.locator('select[name="f_c"]').selectOption(String(Number(county.countyFips)));
    if (ctx.request.since || ctx.request.until) {
      await page.locator('input[name="f_dstart"]').fill(usDate(ctx.request.since ?? '1900-01-01'));
      await page.locator('input[name="f_dend"]').fill(usDate(ctx.request.until ?? new Date().toISOString().slice(0, 10)));
    }
    await ctx.http.throttle(index);
    ctx.phase('submitting the county search');
    await Promise.all([page.waitForURL(/wizardwelllisting|wizarderror/i, { timeout: 180_000 }), page.getByRole('button', { name: /select wells/i }).first().click()]);
    if (/wizarderror/i.test(page.url())) throw new Error(`WIZARD rejected the search: ${decodeURIComponent(page.url().split('wizarderror=')[1] ?? '')}`);
    ctx.raw.saveText('listing.html', await page.content(), { url: page.url() });
    if (/(^|[^0-9])0 records currently selected/i.test(await page.locator('body').innerText())) return;
    await ctx.http.throttle(index);
    await page.goto(`${WIZ}/wizarddownload.cfm`, { waitUntil: 'domcontentloaded' });
    const links = await page.locator('a[href$=".csv"]').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href));
    const sitesUrl = links.find((l) => /\/sites[^/]*\.csv$/i.test(l));
    const levelsUrl = links.find((l) => /\/wlevel[^/]*\.csv$/i.test(l));
    if (!sitesUrl) throw new Error('WIZARD download page did not link a sites CSV');
    const get = async (u: string) => {
      await ctx.http.throttle(u);
      const r = await page.request.get(u, { timeout: 300_000 });
      return Buffer.from(await r.body());
    };
    ctx.phase('downloading the WIZARD well list');
    const sites = await get(sitesUrl);
    const sitesRef = ctx.raw.saveBuffer('sites.csv', sites, { url: sitesUrl });
    const now = new Date().toISOString();
    for await (const { row, line } of csvRows(bufferStream(sites), { encoding: 'latin1' })) {
      yield { kind: 'wells', sourceRecordId: row.USGS_ID, payload: row, rawRef: `${sitesRef}#L${line}`, sourceUrl: `${WIZ}/wizardwelldetail.cfm?usgs_id=${row.USGS_ID}`, retrievedAt: now };
    }
    if (!ctx.request.dataTypes.includes('levels') || !levelsUrl) return;
    ctx.phase('downloading WIZARD water levels');
    const lv = await get(levelsUrl);
    const lvRef = ctx.raw.saveBuffer('wlevels.csv', lv, { url: levelsUrl });
    let n = 0;
    for await (const { row, line } of csvRows(bufferStream(lv), { encoding: 'latin1' })) {
      const d = parseDate(row.MEASUREMENT_DATE_AND_TIME);
      if (d && !inDateRange(d.date, ctx.request.since, ctx.request.until)) continue;
      yield { kind: 'levels', sourceRecordId: `${row.USGS_ID}#${row.SEQUENCE_NUMBER}`, payload: row, rawRef: `${lvRef}#L${line}`, sourceUrl: `${WIZ}/wizardwelldetail.cfm?usgs_id=${row.USGS_ID}`, retrievedAt: now };
      if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) return;
    }
  },

  normalize(raw, ctx) {
    // Same CSVs as ks-kgs-wizard; reuse its mapping but attribute records to this adapter.
    return ksWizard.normalize(raw, ctx).map((r) => {
      const rec: any = { ...r.record, source: 'ks-kgs-wizard-browser' };
      rec.well_uid = rec.well_uid.replace(/^ks-kgs-wizard:/, 'ks-kgs-wizard-browser:');
      return { ...r, record: rec } as typeof r;
    });
  },
};

export { mapLevelStatus, levelFrom };
