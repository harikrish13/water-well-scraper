import type { DATE_PRECISIONS, LEVEL_STATUSES, WELL_STATUSES, WELL_USES, Well } from '../model/schemas.js';

export type DatePrecision = (typeof DATE_PRECISIONS)[number];

/** Lowercase, strip diacritics, collapse whitespace, drop punctuation except hyphens. */
export function normalizeName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\- ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugify(s: string): string {
  return normalizeName(s).replace(/[\s]+/g, '-');
}

const SENTINELS = new Set([-9999, -999, -99999, 9999.99]);

/** Parse a number; blank, non-numeric and known sentinel values become null. */
export function num(v: unknown, opts: { allowZero?: boolean; sentinels?: number[] } = {}): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().replace(/,/g, '');
  if (s === '' || /^(n\/?a|null|none|unknown|-+)$/i.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  if (SENTINELS.has(n) || opts.sentinels?.includes(n)) return null;
  if (n === 0 && opts.allowZero === false) return null;
  return Math.round(n * 1e6) / 1e6;
}

export function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n: number | string) => String(n).padStart(2, '0');

function valid(y: number, m: number, d: number): boolean {
  if (y < 1800 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1;
}

/**
 * Parse the many date shapes sources use into ISO + precision.
 * Handles: 1974, 1974-12, 1974-12-23, 1974-12-23T10:00:00(Z), 12/23/1974, 23-Dec-1974,
 * epoch milliseconds, and "0000-00-00" (→ null).
 */
export function parseDate(v: unknown): { date: string; precision: DatePrecision } | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : { date: d.toISOString().slice(0, 10), precision: 'day' };
  }
  const s = String(v).trim();
  let m: RegExpMatchArray | null;
  // .NET JSON dates: /Date(-38253600000)/ (milliseconds since epoch)
  if ((m = s.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/))) return parseDate(Number(m[1]));
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/))) {
    const [, y, mo, d, h, mi, se, tz] = m;
    if (!valid(+y, +mo, +d)) return null;
    // Midnight with no real time component in many APIs → keep as day precision.
    if (h === '00' && mi === '00' && (!se || se === '00')) return { date: `${y}-${mo}-${d}`, precision: 'day' };
    if (tz) {
      const iso = new Date(`${y}-${mo}-${d}T${h}:${mi}:${se ?? '00'}${tz.length === 5 ? tz.slice(0, 3) + ':' + tz.slice(3) : tz}`);
      if (!isNaN(iso.getTime())) return { date: iso.toISOString().replace('.000Z', 'Z'), precision: 'datetime' };
    }
    return { date: `${y}-${mo}-${d}T${h}:${mi}:${se ?? '00'}`, precision: 'datetime' };
  }
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) {
    if (m[1] === '0000') return null;
    if (m[2] === '00') return { date: m[1], precision: 'year' };
    if (m[3] === '00') return valid(+m[1], +m[2], 1) ? { date: `${m[1]}-${m[2]}`, precision: 'month' } : null;
    return valid(+m[1], +m[2], +m[3]) ? { date: s, precision: 'day' } : null;
  }
  if ((m = s.match(/^(\d{4})-(\d{2})$/))) return valid(+m[1], +m[2], 1) ? { date: s, precision: 'month' } : null;
  if ((m = s.match(/^(\d{4})$/))) return +m[1] >= 1800 && +m[1] <= 2100 ? { date: s, precision: 'year' } : null;
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)?$/i))) {
    return valid(+m[3], +m[1], +m[2]) ? { date: `${m[3]}-${pad(m[1])}-${pad(m[2])}`, precision: 'day' } : null;
  }
  if ((m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/))) {
    const mo = MONTHS[m[2].toLowerCase()];
    let y = +m[3];
    if (m[3].length === 2) y += y > 30 ? 1900 : 2000;
    return mo && valid(y, mo, +m[1]) ? { date: `${y}-${pad(mo)}-${pad(m[1])}`, precision: 'day' } : null;
  }
  return null;
}

/** Build a date from separate year/month/day parts (any may be blank). */
export function dateFromParts(y: unknown, m: unknown, d: unknown): { date: string; precision: DatePrecision } | null {
  const yy = num(y), mm = num(m), dd = num(d);
  if (!yy || yy < 1800) return null;
  if (!mm) return { date: String(yy), precision: 'year' };
  if (!dd) return valid(yy, mm, 1) ? { date: `${yy}-${pad(mm)}`, precision: 'month' } : { date: String(yy), precision: 'year' };
  return valid(yy, mm, dd) ? { date: `${yy}-${pad(mm)}-${pad(dd)}`, precision: 'day' } : { date: String(yy), precision: 'year' };
}

/** "YYYY" | "YYYY-MM" | "YYYY-MM-DD..." compared against a since/until ISO day. */
export function inDateRange(date: string, since?: string, until?: string): boolean {
  if (since && date.slice(0, since.length) < since.slice(0, date.length)) return false;
  if (until && date.slice(0, until.length) > until.slice(0, date.length)) return false;
  return true;
}

export function mapWellUse(raw: string | null | undefined): (typeof WELL_USES)[number] {
  if (!raw) return 'unknown';
  const s = raw.toLowerCase();
  if (/domestic|household|residen/.test(s)) return 'domestic';
  if (/irrig/.test(s)) return 'irrigation';
  if (/public|municipal|community|pws/.test(s)) return 'public_supply';
  if (/industr|manufact|mining|oil|gas|frac|rig supply|dewater/.test(s)) return 'industrial';
  if (/stock|livestock|feedlot/.test(s)) return 'stock';
  if (/monitor|environmental|piezometer|remediation/.test(s)) return 'monitoring';
  if (/observ/.test(s)) return 'observation';
  if (/commerc|institution/.test(s)) return 'commercial';
  if (/geotherm|heat pump|closed loop|closed-loop/.test(s)) return 'geothermal';
  if (/inject|recharge|disposal/.test(s)) return 'injection';
  if (/test|explor/.test(s)) return 'test';
  if (/unused|unknown|not used/.test(s)) return 'unknown';
  return 'other';
}

export function mapWellStatus(raw: string | null | undefined): (typeof WELL_STATUSES)[number] {
  if (!raw) return 'unknown';
  const s = raw.toLowerCase();
  if (/plug/.test(s)) return 'plugged';
  if (/abandon/.test(s)) return 'abandoned';
  if (/destroy/.test(s)) return 'destroyed';
  if (/inactive|unused|not in use/.test(s)) return 'inactive';
  if (/proposed|application|pending|issued|permit/.test(s)) return 'proposed';
  if (/active|constructed|complete|existing|in use|yes|reconstructed|well constructed/.test(s)) return 'active';
  return 'unknown';
}

export function mapLevelStatus(raw: string | null | undefined): (typeof LEVEL_STATUSES)[number] {
  if (!raw) return 'static';
  const s = raw.toLowerCase();
  if (/\bdry\b/.test(s)) return 'dry';
  if (/flow/.test(s)) return 'flowing';
  if (/obstruct|unable to measure|tape hangs|could not (get|measure|reach)/.test(s)) return 'obstructed';
  if (/recently pump|recent pump|pumped recently/.test(s)) return 'recently_pumped';
  if (/pump/.test(s)) return 'pumping';
  if (/estimat|reported/.test(s)) return 'estimated';
  if (/static|normal|accurately|publishable|^$/.test(s)) return 'static';
  return 'other';
}

/** A Well with every optional field null, so adapters only set what they know. */
export function emptyWell(base: Pick<Well, 'well_uid' | 'source_well_id' | 'source' | 'source_record_id' | 'retrieved_at' | 'raw_ref' | 'state_abbr' | 'county_fips' | 'county_name'>): Well {
  return {
    alt_ids: {},
    latitude: null,
    longitude: null,
    location_method: null,
    location_accuracy_ft: null,
    original_crs: null,
    location_outside_county: false,
    well_name: null,
    owner_name: null,
    well_use: 'unknown',
    well_use_raw: null,
    well_status: 'unknown',
    well_depth_ft: null,
    hole_depth_ft: null,
    casing_diameter_in: null,
    screen_top_ft: null,
    screen_bottom_ft: null,
    aquifer_name: null,
    aquifer_code: null,
    land_surface_elevation_ft: null,
    elevation_datum: null,
    completion_date: null,
    completion_date_precision: null,
    driller_name: null,
    driller_license: null,
    static_water_level_ft: null,
    static_water_level_date: null,
    yield_gpm: null,
    permit_number: null,
    possible_duplicate_of: [],
    source_url: null,
    acquisition_method: 'api', // overwritten by the RunManager from the adapter's strategy
    ...base,
  };
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, '0')}s`;
}

export function formatInt(n: number): string {
  return n.toLocaleString('en-US');
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}
