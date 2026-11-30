import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { levelFrom, wellFrom } from '../../src/adapters/common.js';
import type { SourceAdapter } from '../../src/adapters/types.js';
import { localDay } from '../../src/core/day-store.js';
import { startRun } from '../../src/core/run-manager.js';
import { buildServer, type BuiltServer } from '../../src/server/index.js';
import { fakeCreds, testConfig } from '../helpers.js';

let srv: BuiltServer;
let base: string;

/** A stored day of data to query: 3 wells (browser method) with 2 levels each, Travis County, TX. */
const seed: SourceAdapter = {
  id: 'seed', name: 'seed', version: '1', homepage: 'https://example.test/', specPath: '', states: ['TX'], dataTypes: ['wells', 'levels'],
  strategy: 'browser', hosts: [], credentials: [], attribution: 'test', expectations: { requiredRawFields: {} },
  async healthCheck() {},
  async *fetch() {
    for (let i = 0; i < 3; i++) {
      yield { kind: 'wells', sourceRecordId: `w${i}`, payload: { i }, rawRef: 'x', retrievedAt: '2026-11-11T00:00:00Z' };
      for (const d of ['2001-05-01', '2020-05-01']) yield { kind: 'levels', sourceRecordId: `w${i}@${d}`, payload: { i, d }, rawRef: 'x', retrievedAt: '2026-11-11T00:00:00Z' };
    }
  },
  normalize(raw, ctx) {
    const id = `w${raw.payload.i}`;
    if (raw.kind === 'wells') return [{ type: 'well', record: wellFrom('seed', raw, ctx.county, id, { latitude: 30.27, longitude: -97.74 + raw.payload.i / 100 }) }];
    return [{ type: 'level', record: levelFrom('seed', raw, id, { measured_at: raw.payload.d, date_precision: 'day', depth_to_water_ft: 10, water_level_elevation_ft: null, elevation_datum: null, measurement_method: null, level_status: 'static', level_status_raw: null, measuring_agency: null, approval_status: null }) }];
  },
};

beforeAll(async () => {
  const config = testConfig({ ui: { port: 0, maxConcurrentRuns: 1 } });
  await startRun({ state: 'TX', county: 'Travis' }, { config, adapters: [seed], creds: fakeCreds() }).done;
  srv = await buildServer({ config, creds: fakeCreds(), quiet: true, token: 'test-token' });
  const addr = await srv.app.listen({ host: '127.0.0.1', port: 0 });
  const port = Number(new URL(addr).port);
  srv.setPort(port);
  base = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  await srv?.app.close();
});

const get = (p: string, headers: Record<string, string> = { 'x-ws-token': 'test-token' }) => fetch(base + p, { headers });

describe('web API protection (specs/03)', () => {
  it('rejects requests without the token', async () => {
    expect((await get('/api/states', {})).status).toBe(401);
    expect((await get('/api/states', { 'x-ws-token': 'wrong' })).status).toBe(401);
  });
  it('rejects cross-origin requests even with the token', async () => {
    expect((await get('/api/states', { 'x-ws-token': 'test-token', origin: 'https://evil.example' })).status).toBe(403);
  });
  it('accepts the token in a header or ?t= (EventSource/downloads)', async () => {
    expect((await get('/api/states')).status).toBe(200);
    expect((await get('/api/states?t=test-token', {})).status).toBe(200);
  });
});

describe('web API', () => {
  it('lists states with support flags and counties', async () => {
    const states = await (await get('/api/states')).json();
    expect(states.find((s: any) => s.abbr === 'TX').supported).toBe(true);
    expect(states.find((s: any) => s.abbr === 'WY').supported).toBe(false);
    const counties = await (await get('/api/states/TX/counties?q=trav')).json();
    expect(counties).toEqual([{ name: 'Travis County', fips: '453', geoid: '48453' }]);
  });
  it('lists sources for a state', async () => {
    const sources = await (await get('/api/sources?state=CO')).json();
    expect(sources.map((s: any) => s.id)).toEqual(expect.arrayContaining(['us-usgs-waterdata', 'co-dwr-wellpermits']));
    expect(sources.some((s: any) => s.id.startsWith('tx-'))).toBe(false);
  });
  it('returns 400 with suggestions for a bad county', async () => {
    const res = await fetch(base + '/api/runs', { method: 'POST', headers: { 'x-ws-token': 'test-token', 'content-type': 'application/json' }, body: JSON.stringify({ state: 'TX', county: 'Travs' }) });
    expect(res.status).toBe(400);
    expect((await res.json()).suggestions).toContain('Travis County');
  });
  it('lists credentials without values', async () => {
    const creds = await (await get('/api/credentials')).json();
    expect(creds.map((c: any) => c.key)).toContain('WS_USGS_API_KEY');
    expect(JSON.stringify(creds)).not.toMatch(/"value"/);
  });
  it('blocks path traversal on file downloads', async () => {
    expect((await get('/api/runs/does-not-exist/files/..%2F..%2Fpackage.json')).status).toBe(404);
  });
});

describe('stored-data API (specs/03)', () => {
  const today = localDay();
  it('lists collected days per county', async () => {
    const days = await (await get('/api/data/days')).json();
    expect(days).toEqual([expect.objectContaining({ day: today, state: 'TX', geoid: '48453', county: 'Travis County', totals: { wells: 3, levels: 6, quality: 0 }, runs: 1 })]);
    const one = await (await get(`/api/data/days/${today}`)).json();
    expect(one[0].bySource.seed).toMatchObject({ method: 'browser', wells: 3, levels: 6 });
    expect((await get('/api/data/days/2000-01-01')).status).toBe(404);
  });
  it('queries records with filters and paging', async () => {
    const all = await (await get(`/api/data/wells?state=TX&county=Travis&day=${today}`)).json();
    expect(all).toMatchObject({ type: 'wells', total: 3, returned: 3 });
    expect(all.records[0]).toMatchObject({ collected_day: today, source: 'seed', acquisition_method: 'browser' });
    const page = await (await get('/api/data/levels?limit=2&offset=1')).json();
    expect(page).toMatchObject({ total: 6, offset: 1, limit: 2, returned: 2 });
    const recent = await (await get('/api/data/levels?since=2010-01-01')).json();
    expect(recent.total).toBe(3);
    expect((await (await get('/api/data/wells?method=api')).json()).total).toBe(0);
    expect((await (await get('/api/data/wells?state=OK')).json()).total).toBe(0);
  });
  it('returns CSV when asked', async () => {
    const res = await get('/api/data/levels?format=csv');
    expect(res.headers.get('content-type')).toMatch(/text\/csv/);
    const lines = (await res.text()).trim().split('\r\n');
    expect(lines[0].startsWith('collected_day,well_uid,measured_at')).toBe(true);
    expect(lines).toHaveLength(7);
  });
  it('returns one well with its levels', async () => {
    const w = await (await get('/api/data/wells/seed%3Aw1')).json();
    expect(w.well.well_uid).toBe('seed:w1');
    expect(w.levels).toHaveLength(2);
    expect(w.seenOnDays).toEqual([today]);
    expect((await get('/api/data/wells/nope')).status).toBe(404);
  });
  it('validates input and requires the token', async () => {
    expect((await get('/api/data/wells?day=yesterday')).status).toBe(400);
    expect((await get('/api/data/wells?county=Travis')).status).toBe(400);
    expect((await get('/api/data/elevations')).status).toBe(404);
    expect((await get('/api/data/wells', {})).status).toBe(401);
  });
});

describe('web UI in a real browser', () => {
  it('renders the New run form with counties and sources', async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${base}/?t=test-token`);
      await page.getByRole('heading', { name: 'New run' }).waitFor();
      await page.locator('#state').selectOption('CO');
      await page.getByText('Colorado DWR Well Permits', { exact: true }).waitFor();
      // Every method a source offers is listed: the browser method appears alongside the API.
      await page.getByText('Colorado DWR Well Permits search tool (browser)').waitFor();
      expect(await page.locator('#county-list option').count()).toBe(64);
      await page.getByRole('link', { name: 'Credentials' }).click();
      await page.getByText('WS_CO_DWR_API_KEY').waitFor();
      // Without a token the UI explains how to get in.
      const p2 = await browser.newPage();
      await p2.goto(`${base}/`);
      await p2.getByText('Open the UI from the command line').waitFor();
    } finally {
      await browser.close();
    }
  }, 60_000);
});
