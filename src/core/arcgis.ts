import type { HttpClient } from './http-client.js';
import type { RawStore } from './raw-store.js';

export interface ArcGisQueryOptions {
  where?: string;
  outFields?: string[] | '*';
  /** Envelope [xmin, ymin, xmax, ymax] in WGS84 for spatial filtering. */
  envelope?: [number, number, number, number];
  returnGeometry?: boolean;
  pageSize?: number;
  rawPrefix?: string;
}

export interface ArcGisFeature {
  attributes: Record<string, any>;
  geometry?: { x?: number; y?: number; [k: string]: unknown };
  rawRef: string;
  sourceUrl: string;
}

export class ArcGisError extends Error {
  name = 'ArcGisError';
}

function assertJson(res: { text(): string; headers: Record<string, string> }, url: string): any {
  const text = res.text();
  if (!/^\s*[{[]/.test(text)) throw new ArcGisError(`ArcGIS service returned non-JSON (server down?) for ${url}: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160)}`);
  const json = JSON.parse(text);
  if (json.error) throw new ArcGisError(`ArcGIS error ${json.error.code}: ${json.error.message} (${url})`);
  return json;
}

/**
 * Paginated ArcGIS REST `query` (specs/06): resultOffset/resultRecordCount until
 * exceededTransferLimit is false; falls back to returnIdsOnly + objectIds batches when the
 * layer doesn't support pagination.
 */
export class ArcGisClient {
  constructor(private http: HttpClient, private raw?: RawStore) {}

  async layerInfo(layerUrl: string): Promise<any> {
    return assertJson(await this.http.request(`${layerUrl}?f=json`), layerUrl);
  }

  async count(layerUrl: string, where: string): Promise<number> {
    const p = new URLSearchParams({ where, returnCountOnly: 'true', f: 'json' });
    return assertJson(await this.http.request(`${layerUrl}/query?${p}`), layerUrl).count ?? 0;
  }

  async *query(layerUrl: string, opts: ArcGisQueryOptions = {}): AsyncGenerator<ArcGisFeature> {
    const info = await this.layerInfo(layerUrl);
    const pageSize = Math.min(opts.pageSize ?? 2000, info.maxRecordCount ?? 1000);
    const supportsPagination = info.advancedQueryCapabilities?.supportsPagination !== false;
    const base: Record<string, string> = {
      where: opts.where ?? '1=1',
      outFields: opts.outFields === '*' || !opts.outFields ? '*' : opts.outFields.join(','),
      returnGeometry: String(opts.returnGeometry ?? true),
      outSR: '4326',
      f: 'json',
    };
    if (opts.envelope) {
      Object.assign(base, {
        geometry: opts.envelope.join(','),
        geometryType: 'esriGeometryEnvelope',
        inSR: '4326',
        spatialRel: 'esriSpatialRelIntersects',
      });
    }
    let page = 0;
    const emit = (json: any, url: string, rawRef: string) =>
      (json.features ?? []).map((f: any, i: number) => ({ attributes: f.attributes, geometry: f.geometry, rawRef: `${rawRef}#/features/${i}`, sourceUrl: url }));

    if (supportsPagination) {
      for (let offset = 0; ; offset += pageSize) {
        const p = new URLSearchParams({ ...base, resultOffset: String(offset), resultRecordCount: String(pageSize), orderByFields: info.objectIdField ?? 'OBJECTID' });
        const url = `${layerUrl}/query?${p}`;
        const res = await this.http.request(url);
        const json = assertJson(res, layerUrl);
        const rawRef = this.raw ? this.raw.saveJson(`${opts.rawPrefix ?? 'arcgis'}-${String(++page).padStart(4, '0')}.json`, json, { url }) : url;
        yield* emit(json, url, rawRef);
        if (!json.exceededTransferLimit && (json.features?.length ?? 0) < pageSize) break;
        if ((json.features?.length ?? 0) === 0) break;
      }
      return;
    }
    const idsUrl = `${layerUrl}/query?${new URLSearchParams({ ...base, returnIdsOnly: 'true' })}`;
    const ids: number[] = (assertJson(await this.http.request(idsUrl), layerUrl).objectIds ?? []).sort((a: number, b: number) => a - b);
    for (let i = 0; i < ids.length; i += pageSize) {
      const p = new URLSearchParams({ ...base, where: '1=1', objectIds: ids.slice(i, i + pageSize).join(',') });
      const url = `${layerUrl}/query?${p}`;
      const json = assertJson(await this.http.request(url, { method: 'GET' }), layerUrl);
      const rawRef = this.raw ? this.raw.saveJson(`${opts.rawPrefix ?? 'arcgis'}-${String(++page).padStart(4, '0')}.json`, json, { url }) : url;
      yield* emit(json, url, rawRef);
    }
  }
}
