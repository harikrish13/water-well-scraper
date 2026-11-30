import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROJECT_ROOT } from '../version.js';
import { InputError } from './errors.js';
import { STATES, type StateInfo } from './states.js';
import { normalizeName, slugify } from './util.js';

export interface CountyRef {
  stateAbbr: string;
  stateName: string;
  stateFips: string;
  countyName: string;
  countyFullName: string;
  countyFips: string;
  geoid: string;
  bbox: [number, number, number, number];
  centroid: [number, number];
  slug: string;
}

interface CountyRow extends Omit<CountyRef, 'slug'> {
  lsad: string;
}

let countiesCache: CountyRow[] | undefined;
let geomCache: Record<string, { type: string; coordinates: any }> | undefined;

function counties(): CountyRow[] {
  countiesCache ??= JSON.parse(readFileSync(join(PROJECT_ROOT, 'data', 'counties.json'), 'utf8'));
  return countiesCache!;
}

function geometries() {
  geomCache ??= JSON.parse(readFileSync(join(PROJECT_ROOT, 'data', 'county-geometries.json'), 'utf8'));
  return geomCache!;
}

export function resolveState(input: string): StateInfo {
  const s = input.trim();
  const n = normalizeName(s);
  const hit =
    STATES.find((st) => st.abbr.toLowerCase() === n) ??
    STATES.find((st) => st.fips === s.padStart(2, '0') && /^\d{1,2}$/.test(s)) ??
    STATES.find((st) => normalizeName(st.name) === n);
  if (hit) return hit;
  const suggestions = STATES.filter((st) => levenshtein(normalizeName(st.name), n) <= 2 || normalizeName(st.name).startsWith(n))
    .map((st) => st.name)
    .slice(0, 5);
  throw new InputError(`Unknown state "${input}" (territories are not supported in v1)`, suggestions);
}

export function countiesInState(stateAbbr: string): CountyRef[] {
  return counties()
    .filter((c) => c.stateAbbr === stateAbbr)
    .map(toRef)
    .sort((a, b) => a.countyName.localeCompare(b.countyName));
}

const SUFFIXES = ['city and borough', 'census area', 'municipality', 'borough', 'parish', 'county', 'city', 'planning region'];

function canonical(name: string): string {
  let n = normalizeName(name)
    .replace(/\bst\b\.?/g, 'saint')
    .replace(/\bste\b\.?/g, 'sainte');
  return n.replace(/\s+/g, ' ').trim();
}

function stripSuffix(n: string): string {
  for (const suf of SUFFIXES) if (n.endsWith(' ' + suf)) return n.slice(0, -(suf.length + 1));
  return n;
}

function toRef(c: CountyRow): CountyRef {
  return {
    stateAbbr: c.stateAbbr,
    stateName: c.stateName,
    stateFips: c.stateFips,
    countyName: c.countyName,
    countyFullName: c.countyFullName,
    countyFips: c.countyFips,
    geoid: c.geoid,
    bbox: c.bbox,
    centroid: c.centroid,
    slug: slugify(c.countyName),
  };
}

/**
 * Resolve a county within a state (specs/04): name with or without suffix, 3-digit FIPS,
 * or 5-digit GEOID. Ambiguous names (county vs independent city) raise InputError listing both.
 */
export function resolveCounty(stateInput: string, countyInput: string): CountyRef {
  const st = resolveState(stateInput);
  const pool = counties().filter((c) => c.stateAbbr === st.abbr);
  const raw = countyInput.trim();

  if (/^\d{5}$/.test(raw)) {
    const hit = pool.find((c) => c.geoid === raw);
    if (!hit) throw new InputError(`GEOID ${raw} is not a county in ${st.name}`);
    return toRef(hit);
  }
  if (/^\d{1,3}$/.test(raw)) {
    const hit = pool.find((c) => c.countyFips === raw.padStart(3, '0'));
    if (!hit) throw new InputError(`County FIPS ${raw} is not a county in ${st.name}`);
    return toRef(hit);
  }

  const q = canonical(raw);
  // 1. Exact match on the full name ("Baltimore city", "Travis County").
  const full = pool.filter((c) => canonical(c.countyFullName) === q);
  if (full.length === 1) return toRef(full[0]);
  // 2. Exact match with suffixes removed.
  const base = stripSuffix(q);
  const exact = pool.filter((c) => canonical(c.countyName) === base || stripSuffix(canonical(c.countyFullName)) === base);
  if (exact.length === 1) return toRef(exact[0]);
  if (exact.length > 1) {
    throw new InputError(
      `"${countyInput}" is ambiguous in ${st.name}`,
      exact.map((c) => c.countyFullName),
    );
  }
  // 3. Suggestions.
  const suggestions = pool
    .map((c) => ({ c, d: levenshtein(canonical(c.countyName), base) }))
    .filter(({ c, d }) => d <= 2 || canonical(c.countyName).startsWith(base))
    .sort((a, b) => a.d - b.d)
    .slice(0, 5)
    .map(({ c }) => c.countyFullName);
  throw new InputError(`Unknown county "${countyInput}" in ${st.name}`, suggestions);
}

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

type Pt = [number, number];

function pointInRing(x: number, y: number, ring: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Approximate distance in meters from a point to a segment (equirectangular; fine at county scale). */
function distToSegmentM(x: number, y: number, a: Pt, b: Pt): number {
  const kx = 111320 * Math.cos((y * Math.PI) / 180), ky = 110540;
  const px = x * kx, py = y * ky, ax = a[0] * kx, ay = a[1] * ky, bx = b[0] * kx, by = b[1] * ky;
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function polygonFor(ref: Pick<CountyRef, 'geoid'>): { type: string; coordinates: any } | undefined {
  return geometries()[ref.geoid];
}

/** True when the point is inside the county polygon or within bufferMeters of its edge. */
export function pointInCounty(ref: Pick<CountyRef, 'geoid' | 'bbox'>, lon: number, lat: number, bufferMeters = 500): boolean {
  const [minX, minY, maxX, maxY] = ref.bbox;
  const pad = bufferMeters / 90000;
  if (lon < minX - pad || lon > maxX + pad || lat < minY - pad || lat > maxY + pad) return false;
  const geom = polygonFor(ref);
  if (!geom) return true;
  const polys: Pt[][][] = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  for (const poly of polys) {
    if (pointInRing(lon, lat, poly[0]) && !poly.slice(1).some((hole) => pointInRing(lon, lat, hole))) return true;
  }
  if (bufferMeters <= 0) return false;
  for (const poly of polys) for (const ring of poly) {
    for (let i = 1; i < ring.length; i++) if (distToSegmentM(lon, lat, ring[i - 1], ring[i]) <= bufferMeters) return true;
  }
  return false;
}
