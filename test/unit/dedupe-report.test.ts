import { describe, expect, it } from 'vitest';
import { linkDuplicates } from '../../src/core/dedupe.js';
import { renderSummaryMarkdown, type RunSummary } from '../../src/core/report.js';
import { emptyWell } from '../../src/core/util.js';
import type { Well } from '../../src/model/schemas.js';

function well(source: string, id: string, extra: Partial<Well> = {}): Well {
  return { ...emptyWell({ well_uid: `${source}:${id}`, source_well_id: id, source, source_record_id: id, retrieved_at: 'x', raw_ref: 'x', state_abbr: 'TX', county_fips: '453', county_name: 'Travis' }), ...extra };
}

describe('linkDuplicates (specs/05)', () => {
  it('links wells sharing a cross-source ID (USGS- prefix ignored)', () => {
    const a = well('tx-twdb-gwdb', '5842501', { alt_ids: { state_well_number: '58-42-501', usgs_site_no: '301234097000001' } });
    const b = well('us-usgs-waterdata', '301234097000001', { alt_ids: { usgs_site_no: 'USGS-301234097000001' } });
    const r = linkDuplicates([a, b]);
    expect(r.idLinks).toBe(1);
    expect(a.possible_duplicate_of).toEqual([b.well_uid]);
    expect(b.possible_duplicate_of).toEqual([a.well_uid]);
  });

  it('links within 30 m with compatible depth, not at 31+ m', () => {
    // 0.00027° latitude ≈ 30 m
    const a = well('s1', 'a', { latitude: 30.0, longitude: -97.0, well_depth_ft: 100 });
    const near = well('s2', 'b', { latitude: 30.00026, longitude: -97.0, well_depth_ft: 105 });
    const far = well('s3', 'c', { latitude: 30.00029, longitude: -97.0, well_depth_ft: 100 });
    const deep = well('s4', 'd', { latitude: 30.0001, longitude: -97.0, well_depth_ft: 300 });
    const r = linkDuplicates([a, near, far, deep]);
    const pairs = r.links.map((l) => [l.well_uid_a, l.well_uid_b].sort().join('|'));
    expect(pairs).toContain('s1:a|s2:b');
    expect(pairs).not.toContain('s1:a|s3:c');
    expect(pairs).not.toContain('s1:a|s4:d');
  });

  it('never links wells from the same source', () => {
    const r = linkDuplicates([well('s', 'a', { latitude: 30, longitude: -97 }), well('s', 'b', { latitude: 30, longitude: -97 })]);
    expect(r.links).toHaveLength(0);
  });
});

describe('renderSummaryMarkdown', () => {
  it('renders the table, problems, credentials and attribution', () => {
    const s = {
      runId: 'r1', toolVersion: '1', schemaVersion: '1.0', status: 'partial', startedAt: '2026-11-04T00:00:00Z', finishedAt: 'x', durationMs: 184000,
      request: { state: 'TX', stateName: 'Texas', county: 'Travis', countyFullName: 'Travis County', geoid: '48453', dataTypes: ['wells', 'levels', 'quality'], since: null, until: null, sources: null, maxRecords: null },
      outputDir: '/o',
      adapters: [
        { id: 'a1', name: 'A1', version: '1', strategy: 'api', status: 'succeeded', durationMs: 61000, requests: 3, cachedRequests: 0, retries: 0, counts: { wells: 1204, levels: 8930, quality: 0 }, dataTypes: ['wells', 'levels'], rejected: { total: 2, topReasons: [['latitude: bad', 2]] }, warnings: {}, error: null },
        { id: 'a2', name: 'A2', version: '1', strategy: 'browser', status: 'failed', durationMs: 30000, requests: 7, cachedRequests: 0, retries: 1, counts: { wells: 0, levels: 0, quality: 0 }, dataTypes: ['wells'], rejected: { total: 0, topReasons: [] }, warnings: {}, error: { name: 'TimeoutError', message: 'waiting for list', trace: 'traces/a2.zip' } },
      ],
      totals: { wells: 1204, levels: 8930, quality: 0, rejected: 2 },
      duplicates: { idLinks: 0, spatialLinks: 0 },
      credentials: [{ key: 'WS_USGS_API_KEY', origin: 'keyring', required: false, adapters: ['a1'] }],
      files: [{ path: 'wells.csv', rows: 1204, bytes: 1882110, sha256: 'x' }],
      warnings: ['4 wells outside'], notes: [], attribution: ['A1 — USGS'],
    } as RunSummary;
    const md = renderSummaryMarkdown(s);
    expect(md).toContain('# Well scrape — Travis County, TX (48453)');
    expect(md).toContain('| a1 | api | ✅ succeeded | 1,204 | 8,930 | — | 2 | 3 | 1m 01s |');
    expect(md).toContain('**a2** failed: TimeoutError: waiting for list (trace: traces/a2.zip)');
    expect(md).toContain('WS_USGS_API_KEY (from OS credential store)');
    expect(md).toContain('| wells.csv | 1,204 | 1.8 MB |');
    expect(md).toContain('## Data sources & attribution');
  });
});
