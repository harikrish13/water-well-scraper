import { Readable } from 'node:stream';
import type { CountyRef } from '../core/geography.js';
import { emptyWell, normalizeName, num, parseDate, str } from '../core/util.js';
import type { WaterLevel, WaterQualityResult, Well } from '../model/schemas.js';
import type { RawRecord } from './types.js';

/** Start a Well for adapter `source` from a raw record; callers fill the fields they know. */
export function wellFrom(source: string, raw: RawRecord, county: CountyRef, id: string, extra: Partial<Well> = {}): Well {
  return {
    ...emptyWell({
      well_uid: `${source}:${id}`,
      source_well_id: id,
      source,
      source_record_id: raw.sourceRecordId,
      retrieved_at: raw.retrievedAt,
      raw_ref: raw.rawRef,
      state_abbr: county.stateAbbr,
      county_fips: county.countyFips,
      county_name: county.countyName,
    }),
    source_url: raw.sourceUrl ?? null,
    ...extra,
  };
}

export function levelFrom(source: string, raw: RawRecord, wellId: string, fields: Omit<WaterLevel, 'well_uid' | 'source' | 'source_record_id' | 'retrieved_at' | 'raw_ref' | 'source_url' | 'acquisition_method'> & { source_url?: string | null }): WaterLevel {
  return {
    well_uid: `${source}:${wellId}`,
    source,
    acquisition_method: 'api', // set by the RunManager
    source_record_id: raw.sourceRecordId,
    retrieved_at: raw.retrievedAt,
    raw_ref: raw.rawRef,
    source_url: fields.source_url ?? raw.sourceUrl ?? null,
    ...fields,
  };
}

export function qualityFrom(source: string, raw: RawRecord, wellId: string, fields: Omit<WaterQualityResult, 'well_uid' | 'source' | 'source_record_id' | 'retrieved_at' | 'raw_ref' | 'source_url' | 'acquisition_method'> & { source_url?: string | null }): WaterQualityResult {
  return {
    well_uid: `${source}:${wellId}`,
    source,
    acquisition_method: 'api', // set by the RunManager
    source_record_id: raw.sourceRecordId,
    retrieved_at: raw.retrievedAt,
    raw_ref: raw.rawRef,
    source_url: fields.source_url ?? raw.sourceUrl ?? null,
    ...fields,
  };
}

/** Same county? Compares names after normalization ("DeWitt" = "De Witt", "St. Clair" = "Saint Clair"). */
export function sameCounty(a: string | undefined | null, county: CountyRef): boolean {
  if (!a) return false;
  const n = (s: string) => normalizeName(s).replace(/\bst\b/g, 'saint').replace(/ county$/, '').replace(/[\s-]/g, '');
  return n(a) === n(county.countyName);
}

/** Result value parsing shared by quality adapters: "<0.5" → not detected, value null. */
export function parseResult(text: string | null | undefined, flag?: string | null): { value: number | null; text: string; detection: string | null } {
  const t = (text ?? '').trim();
  const f = (flag ?? '').trim();
  if (f === '<' || /^</.test(t) || /^(nd|not detected|bdl)$/i.test(t)) return { value: null, text: f === '<' ? `<${t}` : t, detection: 'not_detected' };
  const v = num(t.replace(/^[>~]/, ''), { sentinels: [] });
  return { value: v, text: t, detection: f === '>' ? 'above_quantitation' : null };
}

export { num, str, parseDate };

export function bufferStream(buf: Buffer): Readable {
  return Readable.from([buf]);
}

/** MM/DD/YYYY or MM-DD-YYYY for sources that want US-style dates. */
export function usDate(iso: string, sep = '/'): string {
  const [y, m, d] = iso.split('-');
  return [m, d, y].join(sep);
}
