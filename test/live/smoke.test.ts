/**
 * Live smoke tests (specs/10): one per adapter against its known county, using the real sources.
 * Opt-in only: `npm run test:live` (sets LIVE=1). They obey the normal rate limits and User-Agent.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADAPTERS } from '../../src/adapters/registry.js';
import { loadConfig } from '../../src/core/config.js';
import { CredentialResolver, loadOsKeyring } from '../../src/core/credentials.js';
import { startRun } from '../../src/core/run-manager.js';

const live = process.env.LIVE === '1';

describe.runIf(live)('live smoke tests', () => {
  // Test counties live here, not in source code (the app itself is county-agnostic).
  const knownCounties: Record<string, { state: string; county: string; minWells: number }> = JSON.parse(readFileSync(join(import.meta.dirname, 'known-counties.json'), 'utf8'));
  for (const a of ADAPTERS) {
    const known = knownCounties[a.id];
    it.skipIf(!known)(`${a.id} returns wells for ${known?.county}, ${known?.state}`, async () => {
      const config = loadConfig();
      const creds = new CredentialResolver({ keyring: (await loadOsKeyring()) ?? null });
      const h = startRun({ state: known!.state, county: known!.county, sources: [a.id], dataTypes: ['wells'], maxRecords: 50 }, { config, adapters: ADAPTERS, creds });
      const s = await h.done;
      const sum = s.adapters[0];
      expect(sum.status, sum.error?.message).toBe('succeeded');
      expect(sum.counts.wells).toBeGreaterThanOrEqual(Math.min(50, known!.minWells));
      expect(s.warnings.filter((w) => /site change suspected/.test(w))).toEqual([]);
    }, 15 * 60_000);
  }
});

it.skipIf(live)('live tests are skipped unless LIVE=1', () => {
  expect(live).toBe(false);
});
