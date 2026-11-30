import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { listDayCounties, readJsonl, type DayCountyIndex, type RecordType } from '../core/day-store.js';
import { InputError } from '../core/errors.js';
import { resolveCounty, resolveState } from '../core/geography.js';
import { LEVEL_FIELDS, QUALITY_FIELDS, WELL_FIELDS } from '../model/schemas.js';

/**
 * Read-only API over the stored, day-grouped data (specs/03 "Data API"). Same server, same token as the
 * web UI. Records are read from output/<day>/<ST>/<county>/<type>.jsonl and get a `collected_day` field.
 */

const TYPES: Record<string, { type: RecordType; file: string; fields: readonly string[]; dateField?: string }> = {
  wells: { type: 'wells', file: 'wells.jsonl', fields: WELL_FIELDS as string[] },
  levels: { type: 'levels', file: 'water_levels.jsonl', fields: LEVEL_FIELDS as string[], dateField: 'measured_at' },
  quality: { type: 'quality', file: 'water_quality.jsonl', fields: QUALITY_FIELDS as string[], dateField: 'sampled_at' },
};

export interface DataQuery {
  day?: string;
  from?: string;
  to?: string;
  state?: string;
  county?: string;
  source?: string;
  method?: string;
  well_uid?: string;
  since?: string;
  until?: string;
  limit?: string;
  offset?: string;
  format?: string;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function selectFolders(outputDir: string, q: DataQuery): DayCountyIndex[] {
  for (const [k, v] of Object.entries({ day: q.day, from: q.from, to: q.to, since: q.since, until: q.until })) {
    if (v && !DAY.test(v)) throw new InputError(`${k} must be YYYY-MM-DD`);
  }
  let geoid: string | undefined;
  let state: string | undefined;
  if (q.county) {
    if (!q.state) throw new InputError('county requires state');
    geoid = resolveCounty(q.state, q.county).geoid;
  } else if (q.state) state = resolveState(q.state).abbr;
  return listDayCounties(outputDir).filter(
    (d) =>
      (!q.day || d.day === q.day) &&
      (!q.from || d.day >= q.from) &&
      (!q.to || d.day <= q.to) &&
      (!geoid || d.geoid === geoid) &&
      (!state || d.state === state),
  );
}

async function* scan(outputDir: string, kind: string, q: DataQuery): AsyncGenerator<Record<string, unknown>> {
  const spec = TYPES[kind];
  const sources = q.source?.split(',').filter(Boolean);
  const methods = q.method?.split(',').filter(Boolean);
  for (const folder of selectFolders(outputDir, q)) {
    for await (const r of readJsonl<Record<string, any>>(join(folder.dir, spec.file))) {
      if (sources && !sources.includes(r.source)) continue;
      if (methods && !methods.includes(r.acquisition_method)) continue;
      if (q.well_uid && r.well_uid !== q.well_uid) continue;
      if (spec.dateField && (q.since || q.until)) {
        const d = String(r[spec.dateField] ?? '');
        if (q.since && d.slice(0, 10) < q.since) continue;
        if (q.until && d.slice(0, 10) > q.until) continue;
      }
      yield { collected_day: folder.day, ...r };
    }
  }
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = Array.isArray(v) ? v.join(';') : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function badRequest(reply: FastifyReply, e: unknown) {
  if (e instanceof InputError) return reply.code(400).send({ error: e.message, suggestions: e.suggestions });
  throw e;
}

export function registerDataApi(app: FastifyInstance, outputDir: string): void {
  app.get('/api/data', async () => ({
    description: 'Stored well data, grouped by the day it was collected. All endpoints are read-only.',
    endpoints: {
      'GET /api/data/days': 'every day/state/county with collected totals',
      'GET /api/data/days/:day': 'one day: counties, totals by source and method, contributing runs',
      'GET /api/data/wells | levels | quality': 'records; filters: day, from, to, state, county, source, method, well_uid, since, until (levels/quality); paging: limit (default 1000, max 100000), offset; format=json|csv',
      'GET /api/data/wells/:wellUid': 'one well with its water levels and quality results (filters: day, state, county)',
    },
    auth: 'send the token as the X-WS-Token header or ?t=<token>',
  }));

  app.get('/api/data/days', async () =>
    listDayCounties(outputDir).map((d) => ({
      day: d.day,
      state: d.state,
      county: d.summary?.countyFullName ?? null,
      geoid: d.geoid,
      totals: d.summary?.totals ?? null,
      runs: d.summary?.runs.length ?? 0,
      updatedAt: d.summary?.updatedAt ?? null,
    })),
  );

  app.get<{ Params: { day: string } }>('/api/data/days/:day', async (req, reply) => {
    if (!DAY.test(req.params.day)) return reply.code(400).send({ error: 'day must be YYYY-MM-DD' });
    const rows = listDayCounties(outputDir).filter((d) => d.day === req.params.day);
    if (!rows.length) return reply.code(404).send({ error: `no data collected on ${req.params.day}` });
    return rows.map((d) => ({ day: d.day, state: d.state, geoid: d.geoid, ...(d.summary ? { county: d.summary.countyFullName, totals: d.summary.totals, bySource: d.summary.bySource, duplicates: d.summary.duplicates, runs: d.summary.runs, files: d.summary.files.map((f) => f.path) } : {}) }));
  });

  app.get<{ Params: { kind: string }; Querystring: DataQuery }>('/api/data/:kind', async (req, reply) => {
    const spec = TYPES[req.params.kind];
    if (!spec) return reply.code(404).send({ error: `unknown data type "${req.params.kind}" (use wells, levels, quality)` });
    const q = req.query;
    const limit = Math.min(Math.max(1, Number(q.limit ?? 1000) || 1000), 100_000);
    const offset = Math.max(0, Number(q.offset ?? 0) || 0);
    try {
      selectFolders(outputDir, q); // validate early
    } catch (e) {
      return badRequest(reply, e);
    }
    if (q.format === 'csv') {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${req.params.kind}.csv"` });
      const fields = ['collected_day', ...spec.fields];
      res.write(fields.join(',') + '\r\n');
      let i = 0;
      for await (const r of scan(outputDir, req.params.kind, q)) {
        if (i++ < offset) continue;
        if (i > offset + limit) break;
        if (!res.write(fields.map((f) => csvCell(r[f])).join(',') + '\r\n')) await new Promise((ok) => res.once('drain', ok));
      }
      res.end();
      return reply;
    }
    const records: Record<string, unknown>[] = [];
    let total = 0;
    for await (const r of scan(outputDir, req.params.kind, q)) {
      if (total >= offset && records.length < limit) records.push(r);
      total++;
    }
    return { type: req.params.kind, total, offset, limit, returned: records.length, records };
  });

  app.get<{ Params: { wellUid: string }; Querystring: DataQuery }>('/api/data/wells/:wellUid', async (req, reply) => {
    const q = { ...req.query, well_uid: req.params.wellUid };
    try {
      const wells: Record<string, unknown>[] = [];
      for await (const w of scan(outputDir, 'wells', q)) wells.push(w);
      if (!wells.length) return reply.code(404).send({ error: `well ${req.params.wellUid} not found` });
      const levels: Record<string, unknown>[] = [];
      for await (const l of scan(outputDir, 'levels', q)) levels.push(l);
      const quality: Record<string, unknown>[] = [];
      for await (const x of scan(outputDir, 'quality', q)) quality.push(x);
      return { well: wells[wells.length - 1], seenOnDays: [...new Set(wells.map((w) => w.collected_day))], levels, quality };
    } catch (e) {
      return badRequest(reply, e);
    }
  });
}
