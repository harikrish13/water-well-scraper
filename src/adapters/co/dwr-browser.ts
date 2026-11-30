import { mapWellStatus, mapWellUse } from '../../core/util.js';
import { num, parseDate, str, wellFrom } from '../common.js';
import type { SourceAdapter } from '../types.js';

const TOOL = 'https://dwr.state.co.us/Tools/WellPermits';

/**
 * Colorado, browser method (specs/sources/colorado.md): drives the DWR Well Permits search tool the way
 * a person would (Geographic Location → County → <county> → Search) and captures the grid data the page
 * loads. CDSS bulk shapefiles are not used: cdss.colorado.gov answers automated clients with HTTP 403.
 */
export const coWellPermitsBrowser: SourceAdapter = {
  id: 'co-dwr-wellpermits-browser',
  name: 'Colorado DWR Well Permits search tool (browser)',
  version: '1.0.0',
  homepage: TOOL,
  specPath: 'specs/sources/colorado.md',
  states: ['CO'],
  dataTypes: ['wells'],
  strategy: 'browser',
  hosts: ['dwr.state.co.us'],
  credentials: [],
  rateLimit: { requestsPerSecond: 1, maxConcurrent: 1 },
  attribution: 'Colorado Division of Water Resources',
  expectations: { requiredRawFields: { wells: ['receipt'] } },

  async healthCheck(ctx) {
    await ctx.http.request(TOOL, { timeoutMs: 30_000 });
  },

  async *fetch(ctx, county) {
    const session = await ctx.browser();
    const page = await session.newPage();
    await ctx.http.throttle(TOOL);
    ctx.phase('opening the Well Permits search tool');
    await page.goto(TOOL, { waitUntil: 'networkidle' });
    await session.assertNotBlocked(page);
    await page.locator('#SelectedGeoValue').selectOption({ label: 'County' });
    // County option labels are upper-case names; match the run's county at run time.
    const options = await page.locator('#SelectedCountyId option').evaluateAll((os) => os.map((o) => ({ value: (o as HTMLOptionElement).value, label: o.textContent?.trim() ?? '' })));
    const want = county.countyName.toUpperCase().replace(/\s+/g, ' ');
    const opt = options.find((o) => o.label.toUpperCase() === want);
    if (!opt) throw new Error(`the Well Permits tool has no county option "${want}" (options changed?)`);
    await page.locator('#SelectedCountyId').selectOption(opt.value);
    ctx.phase(`searching permits for ${opt.label}`);
    await ctx.http.throttle(TOOL);
    // Search reloads the page with the county in the URL; the reloaded page then POSTs for its grid data.
    const captured = await session.captureJson(
      page,
      /\/WellPermits\/Search\/GridPage/i,
      async () => {
        await page.locator('#buttonSearch').click({ noWaitAfter: true });
        await page.waitForURL(/SelectedCountyId=/i, { timeout: 180_000 });
        await page.waitForResponse((r) => /\/WellPermits\/Search\/GridPage/i.test(r.url()), { timeout: 180_000 });
      },
      { quietMs: 3000, timeoutMs: 300_000 },
    );
    const grid = captured.filter((c) => Array.isArray(c.body?.Data)).sort((a, b) => b.body.Data.length - a.body.Data.length)[0];
    if (!grid) throw new Error('the search did not return grid data (the tool may have changed)');
    if (typeof grid.body.Total === 'number' && grid.body.Total > grid.body.Data.length) {
      ctx.log.warn({ event: 'adapter.warning', data: { total: grid.body.Total, got: grid.body.Data.length } }, `grid returned ${grid.body.Data.length} of ${grid.body.Total} rows`);
    }
    let n = 0;
    for (const [i, r] of (grid.body.Data as any[]).entries()) {
      yield { kind: 'wells', sourceRecordId: String(r.receipt).trim(), payload: r, rawRef: `${grid.rawRef}#/Data/${i}`, sourceUrl: `${TOOL}/${String(r.receipt).trim()}`, retrievedAt: new Date().toISOString() };
      if (ctx.request.maxRecords && ++n >= ctx.request.maxRecords) break;
    }
  },

  normalize(raw, ctx) {
    const r = raw.payload;
    const receipt = String(r.receipt).trim();
    const done = parseDate(r.date_well_completed) ?? parseDate(r.date_1st_beneficial_use);
    const swl = parseDate(r.static_water_level_date);
    const alt: Record<string, string> = { co_receipt: receipt };
    if (str(r.permit)) alt.co_permit = String(r.permit).trim();
    if (str(r.associated_wdid)) alt.co_wdid = String(r.associated_wdid).trim();
    return [{
      type: 'well',
      record: wellFrom('co-dwr-wellpermits-browser', raw, ctx.county, receipt, {
        alt_ids: alt,
        latitude: num(r.latdecdeg),
        longitude: num(r.longdecdeg),
        location_method: str(r.location_accuracy),
        owner_name: ctx.includePersonalNames && r.assoc_type === 'Owner' ? str(r.contact_name) : null,
        well_use: mapWellUse(r.associated_uses),
        well_use_raw: str(r.associated_uses),
        well_status: r.date_well_plugged ? 'plugged' : mapWellStatus(r.permit_current_status_descr),
        well_depth_ft: num(r.depth_total, { allowZero: false }),
        screen_top_ft: num(r.top_perforated_casing, { allowZero: false }),
        screen_bottom_ft: num(r.bottom_perforated_casing, { allowZero: false }),
        aquifer_name: str(r.associated_aquifers),
        land_surface_elevation_ft: num(r.elev, { allowZero: false }),
        completion_date: done?.date ?? null,
        completion_date_precision: done?.precision ?? null,
        static_water_level_ft: num(r.static_water_level),
        static_water_level_date: swl?.date ?? null,
        yield_gpm: num(r.pump_test_yield),
        permit_number: str(r.permit),
        source_url: str(r.more_info)?.trim() ?? `${TOOL}/${receipt}`,
      }),
    }];
  },
};
