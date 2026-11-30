import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ArcGisClient } from '../../src/core/arcgis.js';
import { CredentialRejectedError, HttpError } from '../../src/core/errors.js';
import { CookieJar, HttpClient, LimiterRegistry, newStats } from '../../src/core/http-client.js';
import { nullLogger } from '../../src/core/logger.js';
import { parseRobots } from '../../src/core/robots.js';
import { tempDir, testConfig } from '../helpers.js';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function client(handler: Handler, over: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) {
  const cfg = testConfig({ defaultRateLimit: { requestsPerSecond: 1000, maxConcurrent: 10 } });
  const calls: string[] = [];
  const stats = newStats();
  const sleeps: number[] = [];
  const http = new HttpClient({
    limiters: new LimiterRegistry(cfg),
    cacheDir: tempDir(),
    cacheTtlHours: 24,
    userAgent: 'test',
    log: nullLogger(),
    stats,
    fetchImpl: (async (u: string, init: RequestInit) => { calls.push(u); return handler(u, init); }) as any,
    sleep: async (ms) => { sleeps.push(ms); },
    ...over,
  });
  return { http, calls, stats, sleeps };
}

describe('HttpClient', () => {
  it('retries 503 then succeeds, honoring Retry-After', async () => {
    let n = 0;
    const { http, stats, sleeps } = client(() => (++n < 3 ? new Response('busy', { status: 503, headers: { 'retry-after': '2' } }) : new Response('{"ok":true}')));
    expect(await http.json('https://a.test/x')).toEqual({ ok: true });
    expect(stats.retries).toBe(2);
    expect(sleeps.every((s) => s >= 2000)).toBe(true);
  });

  it('does not retry a plain 400 and throws HttpError', async () => {
    const { http, calls } = client(() => new Response('bad', { status: 400 }));
    await expect(http.request('https://a.test/x')).rejects.toBeInstanceOf(HttpError);
    expect(calls).toHaveLength(1);
  });

  it('returns okStatuses instead of throwing', async () => {
    const { http } = client(() => new Response('none', { status: 404 }));
    expect((await http.request('https://a.test/x', { okStatuses: [404] })).status).toBe(404);
  });

  it('maps 401/403 on authenticated calls to CredentialRejectedError', async () => {
    const { http } = client(() => new Response('no', { status: 403 }));
    await expect(http.request('https://a.test/x', { credentialKey: 'WS_K' })).rejects.toBeInstanceOf(CredentialRejectedError);
  });

  it('serves repeat GETs from the disk cache', async () => {
    const { http, calls, stats } = client(() => new Response('hello'));
    await http.text('https://a.test/c');
    const again = await http.request('https://a.test/c');
    expect(again.cached).toBe(true);
    expect(again.text()).toBe('hello');
    expect(calls).toHaveLength(1);
    expect(stats.cachedRequests).toBe(1);
  });

  it('retries transient network errors', async () => {
    let n = 0;
    const { http } = client(() => { if (++n === 1) throw new TypeError('fetch failed'); return new Response('ok'); });
    expect(await http.text('https://a.test/n')).toBe('ok');
  });

  it('follows redirects manually and keeps cookies (session forms)', async () => {
    const jar = new CookieJar();
    const { http } = client((u, init) => {
      if (u.endsWith('/post')) return new Response(null, { status: 302, headers: { location: '/list', 'set-cookie': 'SID=abc; Path=/' } });
      return new Response(`cookie=${(init.headers as Record<string, string>).cookie ?? ''}`);
    });
    const res = await http.request('https://a.test/post', { method: 'POST', body: 'x=1', cookieJar: jar });
    expect(res.text()).toBe('cookie=SID=abc');
    expect(res.url).toBe('https://a.test/list');
  });

  it('downloads to the shared cache and reuses it within the TTL', async () => {
    const { http, calls } = client(() => new Response('a'.repeat(5000), { headers: { 'last-modified': 'Tue, 03 Nov 2026 01:07:26 GMT' } }));
    const first = await http.download('https://a.test/big.zip');
    expect(first.cached).toBe(false);
    expect(readFileSync(first.path, 'utf8')).toHaveLength(5000);
    const second = await http.download('https://a.test/big.zip');
    expect(second.cached).toBe(true);
    expect(calls).toHaveLength(1);
    expect(existsSync(`${first.path}.json`)).toBe(true);
  });
});

describe('LimiterRegistry', () => {
  it('halves the rate after 3 consecutive 429s', () => {
    const reg = new LimiterRegistry(testConfig());
    reg.get('h');
    expect(reg.record429('h')).toBe(false);
    expect(reg.record429('h')).toBe(false);
    expect(reg.record429('h')).toBe(true);
  });
});

describe('robots.txt', () => {
  const rules = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok$\nCrawl-delay: 10\n\nUser-agent: other\nDisallow: /');
  it('applies longest-match allow/disallow and crawl delay', () => {
    expect(rules.allowed('/public')).toBe(true);
    expect(rules.allowed('/private/x')).toBe(false);
    expect(rules.allowed('/private/ok')).toBe(true);
    expect(rules.crawlDelay).toBe(10);
  });
  it('prefers a group naming our UA', () => {
    expect(parseRobots('User-agent: *\nDisallow:\n\nUser-agent: water-well-scraper\nDisallow: /').allowed('/x')).toBe(false);
  });
});

describe('ArcGisClient', () => {
  it('paginates until exceededTransferLimit is false', async () => {
    const { http } = client((u) => {
      if (u.endsWith('?f=json')) return Response.json({ maxRecordCount: 2, objectIdField: 'OBJECTID', advancedQueryCapabilities: { supportsPagination: true } });
      const off = Number(new URL(u).searchParams.get('resultOffset'));
      const feats = [{ attributes: { id: off } }, { attributes: { id: off + 1 } }].filter((f) => f.attributes.id < 5);
      return Response.json({ features: feats, exceededTransferLimit: off + 2 < 5 });
    });
    const ids: number[] = [];
    for await (const f of new ArcGisClient(http).query('https://a.test/MapServer/0', { where: '1=1' })) ids.push(f.attributes.id);
    expect(ids).toEqual([0, 1, 2, 3, 4]);
  });
  it('reports a down server clearly', async () => {
    const { http } = client(() => new Response('<html><title>Application Error</title>Could not access any server machines</html>'));
    await expect(new ArcGisClient(http).count('https://a.test/MapServer/0', '1=1')).rejects.toThrow(/non-JSON/);
  });
});
