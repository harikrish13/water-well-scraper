import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { wellFrom, levelFrom } from '../../src/adapters/common.js';
import type { SourceAdapter } from '../../src/adapters/types.js';
import { AdapterBlockedError } from '../../src/core/errors.js';
import { startRun } from '../../src/core/run-manager.js';
import { fakeCreds, testConfig } from '../helpers.js';

function fake(id: string, opts: { wells?: number; levels?: number; throwAfter?: number; blocked?: boolean; slowMs?: number; credential?: string; badEvery?: number; lon?: number } = {}): SourceAdapter {
  return {
    id, name: id, version: '1', homepage: 'https://example.test/', specPath: '', states: ['TX'], dataTypes: ['wells', 'levels'], strategy: 'api', hosts: [],
    credentials: opts.credential ? [{ key: opts.credential, required: true, description: 'x', howToObtain: 'ask' }] : [],
    attribution: 'test', expectations: { requiredRawFields: { wells: ['id'] } },
    async healthCheck() {},
    async *fetch(ctx) {
      for (let i = 0; i < (opts.wells ?? 3); i++) {
        if (opts.throwAfter !== undefined && i >= opts.throwAfter) throw new Error('source exploded');
        if (opts.blocked) throw new AdapterBlockedError('captcha');
        if (opts.slowMs) await new Promise((r, j) => { const t = setTimeout(r, opts.slowMs); ctx.signal.addEventListener('abort', () => { clearTimeout(t); j(ctx.signal.reason); }); });
        yield { kind: 'wells', sourceRecordId: `${i}`, payload: { id: `${i}`, bad: opts.badEvery && i % opts.badEvery === 0 }, rawRef: `raw/${id}/x#${i}`, retrievedAt: new Date().toISOString() };
      }
      for (let i = 0; i < (opts.levels ?? 2); i++) yield { kind: 'levels', sourceRecordId: `L${i}`, payload: { id: '0', d: `2020-01-0${i + 1}` }, rawRef: `raw/${id}/y#${i}`, retrievedAt: new Date().toISOString() };
    },
    normalize(raw, ctx) {
      if (raw.kind === 'wells') {
        return [{ type: 'well', record: wellFrom(id, raw, ctx.county, raw.payload.id, { latitude: 30.27 + Number(raw.payload.id) * 0.01, longitude: opts.lon ?? -97.74, completion_date: raw.payload.bad ? '23/12/1974' : null }) }];
      }
      return [{ type: 'level', record: levelFrom(id, raw, raw.payload.id, { measured_at: raw.payload.d, date_precision: 'day', depth_to_water_ft: 50, water_level_elevation_ft: null, elevation_datum: null, measurement_method: null, level_status: 'static', level_status_raw: null, measuring_agency: null, approval_status: null }) }];
    },
  };
}

const run = (adapters: SourceAdapter[], extra: Record<string, unknown> = {}, config = testConfig(), creds = fakeCreds()) =>
  startRun({ state: 'TX', county: 'Travis', ...extra }, { config, adapters, creds });

describe('RunManager', () => {
  it('writes the full output tree and a consistent summary (success)', async () => {
    const h = run([fake('a', { wells: 4, levels: 3 }), fake('b', { wells: 2, levels: 0 })]);
    const s = await h.done;
    expect(s.status).toBe('success');
    expect(s.totals).toMatchObject({ wells: 6, levels: 3, quality: 0 });
    // Day folder output/<YYYY-MM-DD>/TX/travis-48453/ holds the combined data; the run's own files are in runs/<runId>/.
    expect(h.dayDir).toBe(join(testOutput(h), h.day, 'TX', 'travis-48453'));
    expect(h.runDir).toBe(join(h.dayDir, 'runs', h.runId));
    for (const f of ['wells.csv', 'wells.jsonl', 'water_levels.csv', 'water_quality.csv', 'duplicates.csv', 'day-summary.json', 'day-summary.md', 'manifest.json']) {
      expect(existsSync(join(h.dayDir, f)), f).toBe(true);
    }
    for (const f of ['rejected.jsonl', 'run.log.jsonl', 'run-summary.json', 'run-summary.md', 'manifest.json']) expect(existsSync(join(h.runDir, f)), f).toBe(true);
    expect(existsSync(join(h.runDir, 'work'))).toBe(false);
    const csv = readFileSync(join(h.dayDir, 'wells.csv'), 'utf8');
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.trim().split('\r\n')).toHaveLength(7);
    const manifest = JSON.parse(readFileSync(join(h.dayDir, 'manifest.json'), 'utf8'));
    expect(manifest.files.find((f: any) => f.path === 'wells.csv').rows).toBe(6);
    expect(s.dayTotals).toMatchObject({ wells: 6, levels: 3 });
    // Every record carries the method that obtained it.
    expect(csv.split('\r\n')[0]).toContain('acquisition_method');
    const day = JSON.parse(readFileSync(join(h.dayDir, 'day-summary.json'), 'utf8'));
    expect(day.runs.map((r: any) => r.runId)).toEqual([h.runId]);
    expect(day.bySource.a).toMatchObject({ method: 'api', wells: 4, levels: 3 });
    // Same coordinates from two sources → spatial duplicate links.
    expect(s.duplicates.spatialLinks).toBeGreaterThan(0);
    const log = readFileSync(join(h.runDir, 'run.log.jsonl'), 'utf8');
    expect(log).toContain('"event":"run.started"');
    expect(log).toContain('"event":"run.finished"');
  });

  it('keeps records from an adapter that fails midway → partial', async () => {
    const s = await run([fake('ok'), fake('boom', { wells: 5, throwAfter: 2 })]).done;
    expect(s.status).toBe('partial');
    const boom = s.adapters.find((a) => a.id === 'boom')!;
    expect(boom.status).toBe('failed');
    expect(boom.error?.message).toBe('source exploded');
    expect(boom.counts.wells).toBe(2);
    expect(s.totals.wells).toBe(5);
  });

  it('skips adapters with a missing required credential, and runs them when it is set', async () => {
    const s = await run([fake('ok'), fake('needs', { credential: 'WS_NEEDS' })]).done;
    expect(s.adapters.find((a) => a.id === 'needs')!.status).toBe('skipped_missing_credentials');
    expect(s.status).toBe('partial');
    const s2 = await run([fake('needs', { credential: 'WS_NEEDS' })], {}, testConfig(), fakeCreds({ WS_NEEDS: 'secret-value-1' })).done;
    expect(s2.status).toBe('success');
    expect(s2.credentials[0]).toMatchObject({ key: 'WS_NEEDS', origin: 'env' });
    expect(readFileSync(join(s2.runDir, 'run.log.jsonl'), 'utf8')).not.toContain('secret-value-1');
  });

  it('marks CAPTCHA/bot walls as blocked and continues', async () => {
    const s = await run([fake('ok'), fake('wall', { blocked: true })]).done;
    expect(s.adapters.find((a) => a.id === 'wall')!.status).toBe('blocked');
    expect(s.status).toBe('partial');
  });

  it('fails when nothing succeeds', async () => {
    const s = await run([fake('boom', { throwAfter: 0 })]).done;
    expect(s.status).toBe('failed');
  });

  it('rejects invalid records into rejected.jsonl with reasons', async () => {
    const s = await run([fake('a', { wells: 4, badEvery: 2 })]).done;
    expect(s.totals.rejected).toBe(2);
    expect(s.adapters[0].rejected.topReasons[0][0]).toMatch(/completion_date/);
    const rej = readFileSync(join(s.runDir, 'rejected.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rej[0]).toMatchObject({ type: 'well', source: 'a' });
  });

  it('flags coordinates outside the county and fixes positive longitudes', async () => {
    const s = await run([fake('far', { wells: 1, levels: 0, lon: -90 }), fake('pos', { wells: 1, levels: 0, lon: 97.74 })]).done;
    const wells = readFileSync(join(s.outputDir, 'wells.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(wells.find((w) => w.source === 'far').location_outside_county).toBe(true);
    expect(wells.find((w) => w.source === 'pos').longitude).toBe(-97.74);
    expect(s.warnings.join(' ')).toMatch(/outside Travis County/);
  });

  it('honors maxRecords per data type', async () => {
    const s = await run([fake('a', { wells: 50, levels: 50 })], { maxRecords: 5 }).done;
    expect(s.totals).toMatchObject({ wells: 5, levels: 5 });
  });

  it('cancels gracefully and still writes partial output', async () => {
    const h = run([fake('slow', { wells: 100, slowMs: 50 })]);
    setTimeout(() => h.cancel(), 400);
    const s = await h.done;
    expect(s.status).toBe('cancelled');
    expect(s.totals.wells).toBeGreaterThan(0);
    expect(existsSync(join(h.runDir, 'run-summary.md'))).toBe(true);
  });

  it('resumes: skips adapters that already succeeded', async () => {
    const config = testConfig();
    const h = run([fake('ok'), fake('slow', { wells: 100, slowMs: 50 })], {}, config);
    setTimeout(() => h.cancel(), 400);
    const first = await h.done;
    expect(first.status).toBe('cancelled');
    const state = JSON.parse(readFileSync(join(h.runDir, 'work', 'state.json'), 'utf8'));
    expect(state.adapters.find((a: any) => a.id === 'ok').status).toBe('succeeded');
    let okFetches = 0;
    const ok = fake('ok');
    const counted: SourceAdapter = { ...ok, async *fetch(ctx, c) { okFetches++; yield* ok.fetch(ctx, c); } };
    const s = await startRun({ state: 'TX', county: 'Travis', resume: h.runId }, { config, adapters: [counted, fake('slow', { wells: 3 })], creds: fakeCreds() }).done;
    expect(okFetches).toBe(0);
    expect(s.status).toBe('success');
    expect(s.totals.wells).toBe(6);
    expect(s.runId).toBe(h.runId);
  });

  it('merges runs on the same day: new records added, same records replaced (not duplicated)', async () => {
    const config = testConfig();
    const first = await run([fake('a', { wells: 3, levels: 2 })], {}, config).done;
    expect(first.dayTotals).toMatchObject({ wells: 3, levels: 2 });
    // Same source again (same record IDs) plus a different source that uses another method.
    const browserSrc: SourceAdapter = { ...fake('b', { wells: 2, levels: 0 }), strategy: 'browser' };
    const second = await run([fake('a', { wells: 3, levels: 2 }), browserSrc], {}, config).done;
    expect(second.outputDir).toBe(first.outputDir);
    expect(second.totals).toMatchObject({ wells: 5, levels: 2 });
    expect(second.dayTotals).toMatchObject({ wells: 5, levels: 2 });
    const day = JSON.parse(readFileSync(join(second.outputDir, 'day-summary.json'), 'utf8'));
    expect(day.runs).toHaveLength(2);
    expect(day.bySource.b.method).toBe('browser');
    const wells = readFileSync(join(second.outputDir, 'wells.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(wells.filter((w) => w.source === 'b').every((w) => w.acquisition_method === 'browser')).toBe(true);
    // A later run of only one source keeps the other source's records for the day.
    const third = await run([fake('b', { wells: 1, levels: 0 })], {}, config).done;
    expect(third.dayTotals.wells).toBe(5);
  });

  it('rejects bad input before creating a run', () => {
    expect(() => run([fake('a')], { county: 'Nowhere' })).toThrow(/Unknown county/);
    expect(() => run([fake('a')], { sources: ['nope'] })).toThrow(/Unknown source/);
    expect(() => run([fake('a')], { since: '01/01/2020' })).toThrow(/YYYY-MM-DD/);
  });
});

/** The output root a run wrote into (its day folder is <root>/<day>/<ST>/<county>). */
function testOutput(h: { dayDir: string }): string {
  return join(h.dayDir, '..', '..', '..');
}

export { writeFileSync };
