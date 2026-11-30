import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterContext, SourceAdapter } from '../adapters/types.js';
import { ArcGisClient } from './arcgis.js';
import { userAgent, type Config } from './config.js';
import type { CredentialResolver } from './credentials.js';
import { HttpClient, LimiterRegistry, newStats } from './http-client.js';
import { nullLogger, type Logger } from './logger.js';
import { RawStore } from './raw-store.js';

/** An AdapterContext outside a run (doctor, `creds test`): raw output goes to a temp folder. */
export function standaloneContext(adapter: SourceAdapter, config: Config, creds: CredentialResolver, log: Logger = nullLogger()): AdapterContext {
  const dir = mkdtempSync(join(tmpdir(), 'well-scraper-'));
  const limiters = new LimiterRegistry(config);
  if (adapter.rateLimit) for (const h of adapter.hosts) limiters.setAdapterDefault(h, adapter.rateLimit);
  const http = new HttpClient({ limiters, cacheDir: config.cacheDir, cacheTtlHours: 0, userAgent: userAgent(config), log, stats: newStats(), maxAttempts: 2 });
  const raw = new RawStore(dir, adapter.id);
  const allowed = new Set(adapter.credentials.map((c) => c.key));
  return {
    request: { dataTypes: adapter.dataTypes },
    http,
    arcgis: new ArcGisClient(http),
    raw,
    creds: { get: (k) => (allowed.has(k) ? creds.get(k) : undefined) },
    log,
    browser: () => Promise.reject(new Error('browser not available in standalone context')),
    phase: () => undefined,
    signal: new AbortController().signal,
    tmpDir: dir,
    config: { includePersonalNames: false },
  };
}
