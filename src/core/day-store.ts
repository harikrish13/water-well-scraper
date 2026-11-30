import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { LEVEL_FIELDS, QUALITY_FIELDS, SCHEMA_VERSION, WELL_FIELDS, type Well } from '../model/schemas.js';
import { VERSION } from '../version.js';
import { linkDuplicates } from './dedupe.js';
import type { CountyRef } from './geography.js';
import { CsvWriter, writePair } from './output/writers.js';
import { formatInt } from './util.js';

/**
 * Day-grouped storage (specs/09): every record collected on a given (local) day for a county lives in
 * output/<YYYY-MM-DD>/<ST>/<county-slug>-<geoid>/. Each run merges its records into the day's per-source
 * part files, replacing records with the same key, then the day's combined CSV/JSONL files are rebuilt.
 */

export type RecordType = 'wells' | 'levels' | 'quality';
export const RECORD_TYPES: RecordType[] = ['wells', 'levels', 'quality'];
const BASENAME: Record<RecordType, string> = { wells: 'wells', levels: 'water_levels', quality: 'water_quality' };
const FIELDS: Record<RecordType, readonly string[]> = { wells: WELL_FIELDS as string[], levels: LEVEL_FIELDS as string[], quality: QUALITY_FIELDS as string[] };

/** Local calendar day (the day the user sees on their clock). */
export function localDay(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function dayDirFor(outputDir: string, day: string, county: Pick<CountyRef, 'stateAbbr' | 'slug' | 'geoid'>): string {
  return join(outputDir, day, county.stateAbbr, `${county.slug}-${county.geoid}`);
}

/** Stable identity of a record within a day: newer runs replace older copies of the same record. */
export function recordKey(type: RecordType, r: Record<string, any>): string {
  return type === 'wells' ? `${r.well_uid}` : `${r.source}|${r.source_record_id}`;
}

/** Cross-process lock so two runs for the same county and day never merge at the same time. */
export async function withDayLock<T>(dayDir: string, fn: () => Promise<T>, timeoutMs = 30 * 60_000): Promise<T> {
  mkdirSync(dayDir, { recursive: true });
  const lock = join(dayDir, '.lock');
  const start = Date.now();
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch {
      // A lock older than the timeout is stale (crashed process).
      try { if (Date.now() - statSync(lock).mtimeMs > timeoutMs) unlinkSync(lock); } catch { /* raced */ }
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${lock}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  try {
    return await fn();
  } finally {
    try { unlinkSync(lock); } catch { /* ignore */ }
  }
}

export async function* readJsonl<T = any>(path: string): AsyncGenerator<T> {
  if (!existsSync(path)) return;
  const rl = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) if (line) yield JSON.parse(line) as T;
}

async function writeLines(path: string, lines: AsyncIterable<string>): Promise<void> {
  const ws = createWriteStream(path, 'utf8');
  for await (const l of lines) if (!ws.write(l + '\n')) await once(ws, 'drain');
  await new Promise<void>((res, rej) => ws.end((e?: Error | null) => (e ? rej(e) : res())));
}

/** Merge one adapter's new records of one type into the day's part file (replace by key, keep the rest). */
async function mergePart(newPath: string, partPath: string, type: RecordType): Promise<number> {
  if (!existsSync(newPath) || statSync(newPath).size === 0) return 0;
  const keys = new Set<string>();
  for await (const r of readJsonl(newPath)) keys.add(recordKey(type, r));
  const tmp = `${partPath}.partial`;
  async function* merged(): AsyncGenerator<string> {
    for await (const r of readJsonl(partPath)) if (!keys.has(recordKey(type, r))) yield JSON.stringify(r);
    for await (const r of readJsonl(newPath)) yield JSON.stringify(r);
  }
  await writeLines(tmp, merged());
  renameSync(tmp, partPath);
  return keys.size;
}

export interface DayRunEntry {
  runId: string;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  sources: string[];
  collected: Record<RecordType, number>;
}

export interface DaySummary {
  day: string;
  state: string;
  county: string;
  countyFullName: string;
  geoid: string;
  schemaVersion: string;
  toolVersion: string;
  updatedAt: string;
  runs: DayRunEntry[];
  totals: Record<RecordType, number>;
  bySource: Record<string, { method: string; wells: number; levels: number; quality: number }>;
  duplicates: { idLinks: number; spatialLinks: number };
  files: { path: string; rows: number; bytes: number; sha256: string }[];
}

export function readDaySummary(dayDir: string): DaySummary | undefined {
  const p = join(dayDir, 'day-summary.json');
  if (!existsSync(p)) return undefined;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; }
}

/**
 * Merge a finished run's work files into its day folder and rebuild the day's combined outputs.
 * Must be called inside withDayLock().
 */
export async function mergeRunIntoDay(opts: {
  dayDir: string;
  workDir: string;
  adapterIds: string[];
  day: string;
  county: CountyRef;
  run: DayRunEntry;
  bom: boolean;
}): Promise<DaySummary> {
  const { dayDir, workDir } = opts;
  const parts = join(dayDir, 'parts');
  mkdirSync(parts, { recursive: true });
  for (const id of opts.adapterIds) {
    for (const t of RECORD_TYPES) await mergePart(join(workDir, `${id}.${t}.jsonl`), join(parts, `${id}.${t}.jsonl`), t);
  }

  // Rebuild combined day files from every source part collected today.
  const partFiles = readdirSync(parts).filter((f) => f.endsWith('.jsonl')).sort();
  const of = (t: RecordType) => partFiles.filter((f) => f.endsWith(`.${t}.jsonl`)).map((f) => join(parts, f));
  const bySource: DaySummary['bySource'] = {};
  const bump = (r: any, t: RecordType) => {
    const s = (bySource[r.source] ??= { method: r.acquisition_method, wells: 0, levels: 0, quality: 0 });
    s[t]++;
  };

  const wells: Well[] = [];
  for (const f of of('wells')) for await (const w of readJsonl<Well>(f)) { w.possible_duplicate_of = []; wells.push(w); bump(w, 'wells'); }
  const dup = linkDuplicates(wells);
  const files: DaySummary['files'] = [];
  const rel = (x: { path: string; rows: number; bytes: number; sha256: string }) => ({ ...x, path: relative(dayDir, x.path).replace(/\\/g, '/') });
  files.push(...(await writePair(join(dayDir, BASENAME.wells), FIELDS.wells, opts.bom, wells as any)).map(rel));
  for (const t of ['levels', 'quality'] as const) {
    async function* all() { for (const f of of(t)) for await (const r of readJsonl(f)) { bump(r, t); yield r; } }
    files.push(...(await writePair(join(dayDir, BASENAME[t]), FIELDS[t], opts.bom, all())).map(rel));
  }
  const byUid = new Map(wells.map((w) => [w.well_uid, w]));
  const dcsv = new CsvWriter(join(dayDir, 'duplicates.csv'), ['well_uid_a', 'well_uid_b', 'basis', 'distance_m', 'methods'], opts.bom);
  for (const l of dup.links) await dcsv.write({ ...l, methods: `${byUid.get(l.well_uid_a)?.acquisition_method}/${byUid.get(l.well_uid_b)?.acquisition_method}` });
  files.push(rel(await dcsv.finalize()));

  const prev = readDaySummary(dayDir);
  const runs = [...(prev?.runs ?? []).filter((r) => r.runId !== opts.run.runId), opts.run].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const rows = (name: string) => files.find((f) => f.path === name)?.rows ?? 0;
  const summary: DaySummary = {
    day: opts.day,
    state: opts.county.stateAbbr,
    county: opts.county.countyName,
    countyFullName: opts.county.countyFullName,
    geoid: opts.county.geoid,
    schemaVersion: SCHEMA_VERSION,
    toolVersion: VERSION,
    updatedAt: new Date().toISOString(),
    runs,
    totals: { wells: rows('wells.csv'), levels: rows('water_levels.csv'), quality: rows('water_quality.csv') },
    bySource,
    duplicates: { idLinks: dup.idLinks, spatialLinks: dup.spatialLinks },
    files,
  };
  writeFileSync(join(dayDir, 'day-summary.json'), JSON.stringify(summary, null, 2));
  writeFileSync(join(dayDir, 'day-summary.md'), renderDayMarkdown(summary));
  writeFileSync(join(dayDir, 'manifest.json'), JSON.stringify({ day: opts.day, geoid: opts.county.geoid, schemaVersion: SCHEMA_VERSION, toolVersion: VERSION, files }, null, 2));
  return summary;
}

export function renderDayMarkdown(s: DaySummary): string {
  const L: string[] = [];
  L.push(`# Well data collected ${s.day} — ${s.countyFullName}, ${s.state} (${s.geoid})`, '');
  L.push(`**Totals for the day:** ${formatInt(s.totals.wells)} wells · ${formatInt(s.totals.levels)} water levels · ${formatInt(s.totals.quality)} quality results`, '');
  L.push('## By source and method', '| Source | Method | Wells | Levels | Quality |', '|---|---|---:|---:|---:|');
  for (const [id, c] of Object.entries(s.bySource).sort()) L.push(`| ${id} | ${c.method} | ${formatInt(c.wells)} | ${formatInt(c.levels)} | ${formatInt(c.quality)} |`);
  L.push('', `Possible duplicates across sources/methods: ${formatInt(s.duplicates.idLinks + s.duplicates.spatialLinks)} (see duplicates.csv)`, '');
  L.push('## Runs that contributed', '| Run | Started | Status | Sources | Wells | Levels | Quality |', '|---|---|---|---|---:|---:|---:|');
  for (const r of s.runs) L.push(`| runs/${r.runId} | ${r.startedAt.slice(11, 19)} | ${r.status} | ${r.sources.join(', ')} | ${formatInt(r.collected.wells)} | ${formatInt(r.collected.levels)} | ${formatInt(r.collected.quality)} |`);
  L.push('', 'Each run folder holds its own run-summary.md, run.log.jsonl, rejected.jsonl and raw/ source responses.', '');
  return L.join('\n');
}

export interface DayCountyIndex {
  day: string;
  state: string;
  geoid: string;
  dir: string;
  summary?: DaySummary;
}

/** Every day/state/county folder under outputDir (newest day first). */
export function listDayCounties(outputDir: string): DayCountyIndex[] {
  const out: DayCountyIndex[] = [];
  if (!existsSync(outputDir)) return out;
  for (const day of readdirSync(outputDir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort().reverse()) {
    for (const st of safeDirs(join(outputDir, day))) {
      for (const c of safeDirs(join(outputDir, day, st))) {
        const dir = join(outputDir, day, st, c);
        out.push({ day, state: st, geoid: c.split('-').pop() ?? '', dir, summary: readDaySummary(dir) });
      }
    }
  }
  return out;
}

function safeDirs(p: string): string[] {
  try { return readdirSync(p).filter((d) => !d.startsWith('.') && !d.startsWith('_') && statSync(join(p, d)).isDirectory()); } catch { return []; }
}
