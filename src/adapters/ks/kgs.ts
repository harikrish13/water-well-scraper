import { csvRows, openZipEntry } from '../../core/files.js';
import { CookieJar } from '../../core/http-client.js';
import { inDateRange, mapLevelStatus, mapWellStatus, mapWellUse } from '../../core/util.js';
import { bufferStream, levelFrom, num, parseDate, sameCounty, str, usDate, wellFrom } from '../common.js';
import type { SourceAdapter } from '../types.js';

// ───────────────────────────── WWC5 ─────────────────────────────

const WWC5_PAGE = 'https://www.kgs.ku.edu/Magellan/WaterWell/index.html';
const WWC5_ZIP = 'https://www.kgs.ku.edu/PRS/Ora_Archive/wwc5_wells.zip';

export const ksWwc5: SourceAdapter = {
  id: 'ks-kgs-wwc5',
  name: 'KGS Water Well Completion Records (WWC5)',
  version: '1.0.0',
  homepage: WWC5_PAGE,
  specPath: 'specs/sources/kansas.md',
  states: ['KS'],
  dataTypes: ['wells'],
  strategy: 'download',
  hosts: ['www.kgs.ku.edu'],
  credentials: [],
  attribution: 'Kansas Geological Survey (KGS) and Kansas Department of Health and Environment',
  expectations: {
    requiredRawFields: { wells: ['WELL_ID', 'COUNTY'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(WWC5_PAGE, { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    ctx.phase('downloading the statewide WWC5 archive (≈20 MB; cached and shared across runs)');
    const dl = await ctx.http.download(WWC5_ZIP);
    const ref = ctx.raw.linkDownload(WWC5_ZIP, dl.path, dl.fetchedAt, dl.bytes);
    const z = await openZipEntry(dl.path, (n) => /wwc5_wells.*\.txt$/i.test(n));
    if (!z) throw new Error('wwc5_wells.txt not found in the KGS archive — layout may have changed');
    ctx.phase('reading well records');
    const memo = new Map<string, boolean>();
    let n = 0;
    try {
      for await (const { row, line } of csvRows(z.stream, { encoding: 'latin1' })) {
        let hit = memo.get(row.COUNTY);
        if (hit === undefined) memo.set(row.COUNTY, (hit = sameCounty(row.COUNTY, county)));
        if (!hit) continue;
        yield { kind: 'wells', sourceRecordId: row.WELL_ID, payload: row, rawRef: `${ref}!${z.name}#L${line}`, sourceUrl: row.URL || WWC5_PAGE, retrievedAt: dl.fetchedAt };
        if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) break;
      }
    } finally {
      z.close();
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload as Record<string, string>;
    const nad83 = num(r.NAD83_LATITUDE) !== null;
    const d = parseDate(r.COMPLE_DATE);
    const alt: Record<string, string> = { kgs_wwc5_id: r.WELL_ID };
    if (str(r.WELL_KID)) alt.kgs_well_kid = r.WELL_KID;
    if (str(r.DWR_NUMBER)) alt.ks_dwr_number = r.DWR_NUMBER;
    if (str(r.OTHER_ID)) alt.other_id = r.OTHER_ID;
    return [{
      type: 'well',
      record: wellFrom('ks-kgs-wwc5', raw, ctx.county, r.WELL_ID, {
        alt_ids: alt,
        latitude: nad83 ? num(r.NAD83_LATITUDE) : num(r.LATITUDE),
        longitude: nad83 ? num(r.NAD83_LONGITUDE) : num(r.LONGITUDE),
        location_method: /gps/i.test(r.LONG_LAT_TYPE) ? 'gps' : /plss/i.test(r.LONG_LAT_TYPE) ? 'section_township_range' : str(r.LONG_LAT_TYPE),
        original_crs: nad83 ? 'EPSG:4269' : 'EPSG:4267',
        owner_name: ctx.includePersonalNames ? str(r.OWNER) : null,
        well_use: mapWellUse(r.WELL_USE),
        well_use_raw: str(r.WELL_USE),
        well_status: mapWellStatus(r.STATUS),
        well_depth_ft: num(r.WELL_DEPTH),
        land_surface_elevation_ft: num(r.ELEV, { allowZero: false }),
        completion_date: d?.date ?? null,
        completion_date_precision: d?.precision ?? null,
        driller_name: str(r.DRILLER),
        driller_license: str(r.CONTRACTORS_LICENSE_NUMBER),
        static_water_level_ft: num(r.STATIC_DEPTH),
        yield_gpm: num(r.EST_YIELD),
        source_url: str(r.URL),
      }),
    }];
  },
};

// ───────────────────────────── WIZARD ─────────────────────────────

const WIZ = 'https://geohydro.kgs.ku.edu/geohydro/wizard';

/** USGS GWSI water-level status codes used by WIZARD. */
const WL_STATUS: Record<string, string> = {
  D: 'dry', E: 'flowing', F: 'flowing', G: 'flowing', H: 'flowing', N: 'pumping', O: 'obstructed', P: 'pumping', R: 'recently pumped', S: 'recently pumped', T: 'recently pumped', V: 'other', W: 'other', X: 'other',
};
const WL_METHOD: Record<string, string> = {
  A: 'airline', B: 'analog_recorder', C: 'calibrated_airline', E: 'estimated', G: 'pressure_gage', L: 'geophysical_log', M: 'manometer', N: 'nonrecording_gage', O: 'observed', R: 'reported', S: 'steel_tape', T: 'electric_tape', V: 'calibrated_electric_tape', Z: 'other',
};

export const ksWizard: SourceAdapter = {
  id: 'ks-kgs-wizard',
  name: 'KGS WIZARD Water Levels',
  version: '1.0.0',
  homepage: `${WIZ}/index.html`,
  specPath: 'specs/sources/kansas.md',
  states: ['KS'],
  dataTypes: ['wells', 'levels'],
  strategy: 'html',
  hosts: ['geohydro.kgs.ku.edu', 'maps.kgs.ku.edu'],
  credentials: [],
  attribution: 'Kansas Geological Survey WIZARD database (KGS, Kansas DWR, GMDs, USGS)',
  expectations: {
    requiredRawFields: { wells: ['USGS_ID'], levels: ['USGS_ID', 'MEASUREMENT_DATE_AND_TIME'] },
  },

  async healthCheck(ctx) {
    await ctx.http.request(`${WIZ}/index.html`, { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    // Session-based form: POST the search, then the download page links two generated CSVs.
    ctx.phase('submitting the WIZARD county search');
    const jar = new CookieJar();
    const form = new FormData();
    form.set('f_c', String(Number(county.countyFips)));
    form.set('f_st', String(Number(county.stateFips)));
    form.set('f_only', 'Y');
    // WIZARD rejects the search unless both dates are given ("Both Start and End Date boxes need a value").
    if (ctx.request.since || ctx.request.until) {
      form.set('f_dstart', usDate(ctx.request.since ?? '1900-01-01'));
      form.set('f_dend', usDate(ctx.request.until ?? new Date().toISOString().slice(0, 10)));
    }
    const listing = await ctx.http.request(`${WIZ}/wizardviewer.cfm`, { method: 'POST', body: form, cookieJar: jar, timeoutMs: 180_000 });
    ctx.raw.saveText('listing.html', listing.text(), { url: listing.url, status: listing.status, fetchedAt: listing.fetchedAt });
    const listingText = listing.text();
    const formError = listing.url.match(/wizarderror=([^&]+)/)?.[1];
    if (formError) throw new Error(`WIZARD rejected the search: ${decodeURIComponent(formError.replace(/\+/g, ' '))}`);
    if (/(^|[^0-9])0 records currently selected/i.test(listingText)) return;
    const page = await ctx.http.request(`${WIZ}/wizarddownload.cfm`, { cookieJar: jar, cache: false, timeoutMs: 180_000 });
    ctx.raw.saveText('download.html', page.text(), { url: page.url, status: page.status, fetchedAt: page.fetchedAt });
    const links = [...page.text().matchAll(/href=["']([^"']+\.csv)["']/gi)].map((m) => new URL(m[1], page.url).toString());
    const sitesUrl = links.find((l) => /\/sites[^/]*\.csv$/i.test(l));
    const levelsUrl = links.find((l) => /\/wlevel[^/]*\.csv$/i.test(l));
    if (!sitesUrl) throw new Error('WIZARD download page did not link a sites CSV — the site may have changed');

    ctx.phase('downloading WIZARD well list');
    const sites = await ctx.http.request(sitesUrl, { cache: false, timeoutMs: 300_000 });
    const sitesRef = ctx.raw.saveBuffer('sites.csv', sites.body, { url: sitesUrl, fetchedAt: sites.fetchedAt });
    for await (const { row, line } of csvRows(bufferStream(sites.body), { encoding: 'latin1' })) {
      yield { kind: 'wells', sourceRecordId: row.USGS_ID, payload: row, rawRef: `${sitesRef}#L${line}`, sourceUrl: `${WIZ}/wizardwelldetail.cfm?usgs_id=${row.USGS_ID}`, retrievedAt: sites.fetchedAt };
    }
    if (!ctx.request.dataTypes.includes('levels') || !levelsUrl) return;
    ctx.phase('downloading WIZARD water levels');
    const lv = await ctx.http.request(levelsUrl, { cache: false, timeoutMs: 600_000 });
    const lvRef = ctx.raw.saveBuffer('wlevels.csv', lv.body, { url: levelsUrl, fetchedAt: lv.fetchedAt });
    for await (const { row, line } of csvRows(bufferStream(lv.body), { encoding: 'latin1' })) {
      const d = parseDate(row.MEASUREMENT_DATE_AND_TIME);
      if (d && !inDateRange(d.date, ctx.request.since, ctx.request.until)) continue;
      yield { kind: 'levels', sourceRecordId: `${row.USGS_ID}#${row.SEQUENCE_NUMBER}`, payload: row, rawRef: `${lvRef}#L${line}`, sourceUrl: `${WIZ}/wizardwelldetail.cfm?usgs_id=${row.USGS_ID}`, retrievedAt: lv.fetchedAt };
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload as Record<string, string>;
    if (raw.kind === 'wells') {
      const alt: Record<string, string> = { usgs_site_no: r.USGS_ID };
      if (str(r.WELL_KID)) alt.kgs_well_kid = r.WELL_KID.trim();
      if (str(r.LOCAL_WELL_NUMBER)) alt.local_well_number = r.LOCAL_WELL_NUMBER;
      const d = parseDate(r.WELL_CONSTRUCTION_DATE);
      const useCode: Record<string, string> = { I: 'irrigation', H: 'domestic', P: 'public supply', S: 'stock', U: 'unused', N: 'industrial', C: 'commercial', Q: 'aquaculture', R: 'recreation', T: 'institution', Z: 'other' };
      const useRaw = useCode[r.USE_OF_WATER_PRIMARY] ?? str(r.USE_OF_WATER_PRIMARY);
      const swl = parseDate(r.INV_WATER_LEVEL_DATE);
      return [{
        type: 'well',
        record: wellFrom('ks-kgs-wizard', raw, ctx.county, r.USGS_ID, {
          alt_ids: alt,
          well_name: str(r.LOCAL_WELL_NUMBER),
          latitude: num(r.LATITUDE),
          longitude: num(r.LONGITUDE),
          location_method: str(r.LAT_LONG_SOURCE),
          original_crs: str(r.LAT_LONG_DATUM),
          well_use: r.USE_OF_SITE_PRIMARY === 'O' ? 'observation' : mapWellUse(useRaw),
          well_use_raw: useRaw,
          well_depth_ft: num(r.DEPTH_OF_WELL),
          hole_depth_ft: num(r.DEPTH_OF_HOLE),
          aquifer_code: str(r.AQUIFER_CODE),
          land_surface_elevation_ft: num(r.LAND_SURFACE_ALTITUDE),
          elevation_datum: str(r.ALTITUDE_DATUM),
          completion_date: d?.date ?? null,
          completion_date_precision: d?.precision ?? null,
          static_water_level_ft: num(r.INV_WATER_LEVEL),
          static_water_level_date: swl?.date ?? null,
        }),
      }];
    }
    const d = parseDate(r.MEASUREMENT_DATE_AND_TIME);
    if (!d) return [];
    const statusRaw = str(r.STATUS);
    return [{
      type: 'level',
      record: levelFrom('ks-kgs-wizard', raw, r.USGS_ID, {
        measured_at: d.date,
        date_precision: d.precision,
        depth_to_water_ft: num(r.DEPTH_TO_WATER, { sentinels: [] }),
        water_level_elevation_ft: null,
        elevation_datum: null,
        measurement_method: WL_METHOD[r.METHOD] ?? str(r.METHOD),
        level_status: statusRaw ? mapLevelStatus(WL_STATUS[statusRaw] ?? statusRaw) : 'static',
        level_status_raw: statusRaw,
        measuring_agency: str(r.AGENCY),
        approval_status: null,
      }),
    }];
  },
};
