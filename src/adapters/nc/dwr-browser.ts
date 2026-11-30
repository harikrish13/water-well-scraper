import { csvRows } from '../../core/files.js';
import { inDateRange } from '../../core/util.js';
import { bufferStream, sameCounty } from '../common.js';
import type { SourceAdapter } from '../types.js';
import { ncDwrLevels } from './dwr.js';

const HOST = 'https://www.ncwater.org';

/**
 * North Carolina, browser method (specs/sources/north-carolina.md): the same DWR network pages,
 * navigated in Chromium: open the download-table page and follow its CSV link, then visit each
 * well's detail page and follow its water-level CSV link. robots.txt asks for a 10 s crawl delay;
 * every page action waits for the host's limiter, so the delay applies here too.
 */
export const ncDwrBrowser: SourceAdapter = {
  ...ncDwrLevels,
  id: 'nc-dwr-browser',
  name: 'NC DWR Groundwater Monitoring Network (browser)',
  strategy: 'browser',

  async *fetch(ctx, county) {
    const session = await ctx.browser();
    const page = await session.newPage();
    const get = async (u: string) => {
      await ctx.http.throttle(u);
      const r = await page.request.get(u, { timeout: 120_000 });
      return Buffer.from(await r.body());
    };
    const wells: Record<string, string>[] = [];
    for (const inactive of ['n', 'y'] as const) {
      const tableUrl = `${HOST}/Data_and_Modeling/Ground_Water_Databases/downloadtable.php?tab=dwr&inactive=${inactive}`;
      ctx.phase(`opening the ${inactive === 'n' ? 'active' : 'inactive'} well table page`);
      await ctx.http.throttle(tableUrl);
      await page.goto(tableUrl, { waitUntil: 'domcontentloaded' });
      await session.assertNotBlocked(page);
      const href = await page.locator('a[href$=".csv"]').first().getAttribute('href');
      if (!href) throw new Error('the download table page no longer links a CSV');
      const csvUrl = new URL(href, page.url()).toString();
      const body = await get(csvUrl);
      const rawRef = ctx.raw.saveBuffer(`wells-${inactive === 'n' ? 'active' : 'inactive'}.csv`, body, { url: csvUrl });
      for await (const { row, line } of csvRows(bufferStream(body), { encoding: 'latin1' })) {
        if (!sameCounty(row.county, county)) continue;
        const payload = { ...row, _inactive: inactive };
        wells.push(payload);
        yield { kind: 'wells', sourceRecordId: row.quad.replace(/\s+/g, ''), payload, rawRef: `${rawRef}#L${line}`, sourceUrl: `${HOST}/?page=536&quado=${row.quad.replace(/ /g, '*')}`, retrievedAt: new Date().toISOString() };
      }
    }
    if (!ctx.request.dataTypes.includes('levels')) return;
    let i = 0;
    for (const w of wells) {
      if (ctx.request.maxRecords && i >= ctx.request.maxRecords) break;
      const id = w.quad.replace(/\s+/g, '');
      const detail = `${HOST}/?page=536&quado=${w.quad.replace(/ /g, '*')}`;
      ctx.phase(`opening well ${++i} of ${wells.length} in the browser (10 s crawl delay)`);
      await ctx.http.throttle(detail);
      await page.goto(detail, { waitUntil: 'domcontentloaded' });
      const href = await page.locator('a[href$="_lev.csv"]').first().getAttribute('href').catch(() => null);
      if (!href) continue;
      const csvUrl = new URL(href, page.url()).toString();
      const body = await get(csvUrl);
      const rawRef = ctx.raw.saveBuffer(`levels-${id}.csv`, body, { url: csvUrl });
      for await (const { row, line } of csvRows(bufferStream(body))) {
        if (!inDateRange(row.date ?? '', ctx.request.since, ctx.request.until)) continue;
        yield { kind: 'levels', sourceRecordId: `${id}@${row.date}#${line}`, payload: { ...row, _id: id }, rawRef: `${rawRef}#L${line}`, sourceUrl: detail, retrievedAt: new Date().toISOString() };
      }
    }
  },

  normalize(raw, ctx) {
    return ncDwrLevels.normalize(raw, ctx).map((r) => {
      const rec: any = { ...r.record, source: 'nc-dwr-browser' };
      rec.well_uid = rec.well_uid.replace(/^nc-dwr-gwlevels:/, 'nc-dwr-browser:');
      return { ...r, record: rec } as typeof r;
    });
  },
};
