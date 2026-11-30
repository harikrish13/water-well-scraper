import type { AdapterContext } from '../adapters/types.js';
import { sleep } from './util.js';

/**
 * Hub CSV exports label columns with field *aliases* ("Monitoring Location ID"); map them back to field
 * names ("mloc_id") using the layer's own metadata, read at run time.
 */
export async function aliasRenamer(ctx: AdapterContext, layerUrl: string): Promise<(row: Record<string, string>) => Record<string, string>> {
  const info = await ctx.arcgis.layerInfo(layerUrl);
  const byAlias = new Map<string, string>();
  for (const f of info.fields ?? []) {
    byAlias.set(String(f.alias ?? f.name).trim().toLowerCase(), f.name);
    byAlias.set(String(f.name).toLowerCase(), f.name);
  }
  return (row) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(row)) out[byAlias.get(k.trim().toLowerCase()) ?? k] = v;
    return out;
  };
}

const HUB = 'https://hub.arcgis.com/api/download/v1/items';

/**
 * File download of a public ArcGIS Online hosted layer via the ArcGIS Hub export API (specs/06,
 * "download" method). Exports are generated asynchronously: poll until Completed, then stream the
 * resulting CSV into the shared download cache.
 */
export async function hubExportCsv(ctx: AdapterContext, itemId: string, layer: number, opts: { maxWaitMs?: number } = {}): Promise<{ path: string; url: string; fetchedAt: string; bytes: number }> {
  const statusUrl = `${HUB}/${itemId}/csv?redirect=false&layers=${layer}`;
  const deadline = Date.now() + (opts.maxWaitMs ?? 15 * 60_000);
  for (;;) {
    const res = await ctx.http.request(statusUrl, { cache: false, timeoutMs: 120_000 });
    const s = res.json<{ status?: string; resultUrl?: string; progressInPercent?: number; message?: string }>();
    if (s.status === 'Completed' && s.resultUrl) {
      const dl = await ctx.http.download(s.resultUrl, { name: `hub-${itemId}-${layer}.csv`, idleTimeoutMs: 300_000 });
      return { ...dl, url: s.resultUrl };
    }
    if (/fail|error/i.test(s.status ?? '')) throw new Error(`ArcGIS Hub export failed for item ${itemId} layer ${layer}: ${s.message ?? s.status}`);
    if (Date.now() > deadline) throw new Error(`ArcGIS Hub export for item ${itemId} layer ${layer} did not finish in time (last status: ${s.status})`);
    ctx.phase(`waiting for ArcGIS Hub to generate the export (${s.status ?? 'pending'}${s.progressInPercent !== undefined ? ` ${s.progressInPercent}%` : ''})`);
    await sleep(5000, ctx.signal);
  }
}
