import type { Page } from 'playwright';
import type { AdapterContext } from '../adapters/types.js';
import type { BrowserSession } from './browser-pool.js';
import type { CountyRef } from './geography.js';
import { pointInCounty } from './geography.js';
import { redactUrl } from './redaction.js';

/**
 * Browser method for agencies whose public site is an ArcGIS map viewer (specs/06).
 * 1. Open the agency's own viewer in Chromium and record which map/feature services the page loads.
 * 2. Query the matching layer *through the page* (same browser session and origin as a person using
 *    the viewer), filtered spatially by the county's bounding box from the Census geometry, then
 *    keep points inside the county polygon. Nothing about the county is hardcoded.
 */
export async function openViewer(ctx: AdapterContext, viewerUrl: string, opts: { quietMs?: number; maxWaitMs?: number; want?: RegExp } = {}): Promise<{ session: BrowserSession; page: Page; services: string[] }> {
  const session = await ctx.browser({ blockResources: ['image', 'font', 'media'] });
  const page = await session.newPage();
  const services = new Set<string>();
  page.on('response', (r) => {
    const m = r.url().match(/^(https?:\/\/[^?#]+?\/(?:MapServer|FeatureServer))(\/\d+)?(?:\/(?:layers|query))?(?:[?#]|$)/i);
    if (m) services.add(m[1] + (m[2] ?? ''));
  });
  await ctx.http.throttle(viewerUrl);
  ctx.phase(`opening ${new URL(viewerUrl).host} viewer in the browser`);
  await page.goto(viewerUrl, { waitUntil: 'domcontentloaded' });
  await session.assertNotBlocked(page);
  const deadline = Date.now() + (opts.maxWaitMs ?? 60_000);
  let lastCount = -1;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await page.waitForTimeout(1000);
    if (services.size !== lastCount) { lastCount = services.size; stableSince = Date.now(); }
    const found = opts.want ? [...services].some((s) => opts.want!.test(s)) : services.size > 0;
    if (found && Date.now() - stableSince > (opts.quietMs ?? 3000)) break;
  }
  ctx.log.info({ event: 'browser.services_discovered', data: { viewer: redactUrl(viewerUrl), services: [...services] } }, `viewer loaded ${services.size} map services`);
  return { session, page, services: [...services] };
}

/** Resolve a discovered service (or layer) URL to a specific layer URL, choosing the layer by name if needed. */
export async function resolveLayer(page: Page, serviceOrLayer: string, layerName?: RegExp): Promise<string> {
  if (/\/\d+$/.test(serviceOrLayer)) return serviceOrLayer;
  const info = await inPageJson(page, `${serviceOrLayer}?f=json`);
  const layers: { id: number; name: string }[] = info.layers ?? [];
  const pick = layerName ? layers.find((l) => layerName.test(l.name)) : layers[0];
  if (!pick) throw new Error(`no layer matching ${layerName} in ${serviceOrLayer}`);
  return `${serviceOrLayer}/${pick.id}`;
}

async function inPageJson(page: Page, url: string): Promise<any> {
  const text: string = await page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: 'omit' });
    return await r.text();
  }, url);
  if (!/^\s*[{[]/.test(text)) throw new Error(`non-JSON response from ${url}: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160)}`);
  const json = JSON.parse(text);
  if (json.error) throw new Error(`ArcGIS error ${json.error.code}: ${json.error.message}`);
  return json;
}

/** Page through a layer's features inside the county's bbox, via fetch() from the viewer page. */
export async function* queryCountyInPage(
  ctx: AdapterContext,
  page: Page,
  layerUrl: string,
  county: CountyRef,
  opts: { outFields?: string[]; rawPrefix: string; pageSize?: number },
): AsyncGenerator<{ attributes: Record<string, any>; lon: number | null; lat: number | null; rawRef: string; sourceUrl: string }> {
  const info = await inPageJson(page, `${layerUrl}?f=json`);
  const pageSize = Math.min(opts.pageSize ?? 1000, info.maxRecordCount ?? 1000);
  const oid = info.objectIdField ?? info.fields?.find((f: any) => f.type === 'esriFieldTypeOID')?.name ?? 'OBJECTID';
  for (let offset = 0, n = 1; ; offset += pageSize, n++) {
    const p = new URLSearchParams({
      where: '1=1',
      geometry: county.bbox.join(','),
      geometryType: 'esriGeometryEnvelope',
      inSR: '4326',
      spatialRel: 'esriSpatialRelIntersects',
      outFields: opts.outFields?.join(',') ?? '*',
      returnGeometry: 'true',
      outSR: '4326',
      orderByFields: oid,
      resultOffset: String(offset),
      resultRecordCount: String(pageSize),
      f: 'json',
    });
    const url = `${layerUrl}/query?${p}`;
    await ctx.http.throttle(url);
    const json = await inPageJson(page, url);
    const rawRef = ctx.raw.saveJson(`${opts.rawPrefix}-${String(n).padStart(4, '0')}.json`, json, { url });
    const feats: any[] = json.features ?? [];
    for (const [i, f] of feats.entries()) {
      const lon = typeof f.geometry?.x === 'number' ? f.geometry.x : null;
      const lat = typeof f.geometry?.y === 'number' ? f.geometry.y : null;
      // The bbox is a rectangle; keep only points that fall inside the county polygon.
      if (lon !== null && lat !== null && !pointInCounty(county, lon, lat, 0)) continue;
      yield { attributes: f.attributes, lon, lat, rawRef: `${rawRef}#/features/${i}`, sourceUrl: url };
    }
    if (!json.exceededTransferLimit && feats.length < pageSize) break;
    if (!feats.length) break;
  }
}
