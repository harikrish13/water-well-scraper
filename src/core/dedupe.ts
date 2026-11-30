import type { Well } from '../model/schemas.js';

export interface DuplicateLink {
  well_uid_a: string;
  well_uid_b: string;
  basis: 'id' | 'spatial';
  distance_m: number | null;
}

/** ID kinds that identify the same physical well across sources. */
const CROSS_SOURCE_IDS = new Set(['usgs_site_no', 'state_well_number', 'co_receipt', 'co_permit', 'kgs_well_kid', 'sdr_tracking_number', 'owrb_well_id', 'nc_dwr_id']);

function normId(kind: string, v: string): string {
  let s = v.trim().toUpperCase().replace(/^USGS-/, '');
  if (kind === 'state_well_number') s = s.replace(/[^0-9A-Z]/g, '');
  return `${kind}:${s}`;
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371008.8, toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad, dLon = (lon2 - lon1) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function depthsCompatible(a: number | null, b: number | null): boolean {
  if (a === null || b === null) return true;
  const max = Math.max(Math.abs(a), Math.abs(b));
  return max === 0 || Math.abs(a - b) / max <= 0.1;
}

/**
 * Flag (never merge) likely cross-source duplicates (specs/05):
 * 1. shared cross-source identifier, 2. within maxDistanceM with compatible depths.
 * Mutates possible_duplicate_of on the wells and returns the links for duplicates.csv.
 */
export function linkDuplicates(wells: Well[], maxDistanceM = 30): { links: DuplicateLink[]; idLinks: number; spatialLinks: number } {
  const links: DuplicateLink[] = [];
  const seen = new Set<string>();
  const add = (a: Well, b: Well, basis: 'id' | 'spatial', d: number | null) => {
    if (a.source === b.source || a.well_uid === b.well_uid) return;
    const key = a.well_uid < b.well_uid ? `${a.well_uid}|${b.well_uid}` : `${b.well_uid}|${a.well_uid}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ well_uid_a: a.well_uid, well_uid_b: b.well_uid, basis, distance_m: d === null ? null : Math.round(d * 10) / 10 });
    a.possible_duplicate_of.push(b.well_uid);
    b.possible_duplicate_of.push(a.well_uid);
  };

  // 1. Explicit ID links.
  const byId = new Map<string, Well[]>();
  for (const w of wells) {
    for (const [k, v] of Object.entries(w.alt_ids)) {
      if (!v || !CROSS_SOURCE_IDS.has(k)) continue;
      const key = normId(k, v);
      let arr = byId.get(key);
      if (!arr) byId.set(key, (arr = []));
      arr.push(w);
    }
  }
  for (const group of byId.values()) {
    if (group.length < 2 || group.length > 50) continue;
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) add(group[i], group[j], 'id', null);
  }
  const idLinks = links.length;

  // 2. Spatial links via a ~0.001° grid (O(n) on average).
  const cell = 0.001;
  const grid = new Map<string, Well[]>();
  const cellKey = (x: number, y: number) => `${x},${y}`;
  for (const w of wells) {
    if (w.latitude === null || w.longitude === null) continue;
    const k = cellKey(Math.floor(w.longitude / cell), Math.floor(w.latitude / cell));
    let arr = grid.get(k);
    if (!arr) grid.set(k, (arr = []));
    arr.push(w);
  }
  for (const w of wells) {
    if (w.latitude === null || w.longitude === null) continue;
    const cx = Math.floor(w.longitude / cell), cy = Math.floor(w.latitude / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const bucket = grid.get(cellKey(cx + dx, cy + dy));
      if (!bucket) continue;
      for (const o of bucket) {
        if (o === w || o.source === w.source || o.well_uid < w.well_uid) continue;
        const d = haversineM(w.latitude, w.longitude, o.latitude!, o.longitude!);
        if (d <= maxDistanceM && depthsCompatible(w.well_depth_ft, o.well_depth_ft)) add(w, o, 'spatial', d);
      }
    }
  }
  return { links, idLinks, spatialLinks: links.length - idLinks };
}
