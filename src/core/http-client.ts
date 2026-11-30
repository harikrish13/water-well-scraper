import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Bottleneck from 'bottleneck';
import type { Config } from './config.js';
import { CredentialRejectedError, HttpError } from './errors.js';
import type { Logger } from './logger.js';
import { redactUrl } from './redaction.js';

export interface HttpStats {
  requests: number;
  cachedRequests: number;
  retries: number;
  bytes: number;
}

export const newStats = (): HttpStats => ({ requests: 0, cachedRequests: 0, retries: 0, bytes: 0 });

/** One Bottleneck limiter per host, shared by every adapter in the process. */
export class LimiterRegistry {
  private limiters = new Map<string, Bottleneck>();
  private consecutive429 = new Map<string, number>();
  private minTimes = new Map<string, number>();

  constructor(private cfg: Pick<Config, 'defaultRateLimit' | 'rateLimits'>, private adapterDefaults = new Map<string, Config['defaultRateLimit']>()) {}

  setAdapterDefault(host: string, rl: Config['defaultRateLimit']): void {
    if (!this.cfg.rateLimits[host]) this.adapterDefaults.set(host, rl);
  }

  get(host: string): Bottleneck {
    let l = this.limiters.get(host);
    if (!l) {
      const rl = this.cfg.rateLimits[host] ?? this.adapterDefaults.get(host) ?? this.cfg.defaultRateLimit;
      const minTime = Math.ceil(1000 / rl.requestsPerSecond);
      this.minTimes.set(host, minTime);
      l = new Bottleneck({ maxConcurrent: rl.maxConcurrent, minTime });
      this.limiters.set(host, l);
    }
    return l;
  }

  /** robots.txt Crawl-delay is honored by raising the host's spacing and serializing requests. */
  applyCrawlDelay(host: string, seconds: number): void {
    const l = this.get(host);
    const ms = Math.ceil(seconds * 1000);
    if (ms > (this.minTimes.get(host) ?? 0)) {
      this.minTimes.set(host, ms);
      l.updateSettings({ minTime: ms, maxConcurrent: 1 });
    }
  }

  /** After 3 consecutive 429s a host's rate is halved for the rest of the process. Returns true when halved. */
  record429(host: string): boolean {
    const n = (this.consecutive429.get(host) ?? 0) + 1;
    this.consecutive429.set(host, n);
    if (n >= 3) {
      this.consecutive429.set(host, 0);
      const mt = (this.minTimes.get(host) ?? 1000) * 2;
      this.minTimes.set(host, mt);
      this.get(host).updateSettings({ minTime: mt });
      return true;
    }
    return false;
  }

  recordOk(host: string): void {
    this.consecutive429.set(host, 0);
  }
}

/** Minimal cookie jar (name=value per host), enough for session-based search forms. */
export class CookieJar {
  private cookies = new Map<string, Map<string, string>>();

  store(url: string, setCookies: string[]): void {
    const host = new URL(url).host;
    let m = this.cookies.get(host);
    if (!m) this.cookies.set(host, (m = new Map()));
    for (const sc of setCookies) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      if (i > 0) m.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }

  header(url: string): string | undefined {
    const m = this.cookies.get(new URL(url).host);
    if (!m || m.size === 0) return undefined;
    return [...m].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | URLSearchParams | FormData;
  /** Read/write the disk cache. Default: true for GET, false otherwise. */
  cache?: boolean;
  ttlHours?: number;
  timeoutMs?: number;
  cookieJar?: CookieJar;
  /** Statuses returned to the caller instead of throwing (e.g. 404 = "no records"). */
  okStatuses?: number[];
  /** Credential key used on this request: 401/403 → CredentialRejectedError. */
  credentialKey?: string;
  /** Override the client's retry budget for this request (e.g. 1 for optional lookups). */
  maxAttempts?: number;
}

export interface HttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>;
  body: Buffer;
  cached: boolean;
  fetchedAt: string;
  text(): string;
  json<T = any>(): T;
}

export interface HttpClientDeps {
  limiters: LimiterRegistry;
  cacheDir: string;
  cacheTtlHours: number;
  noCacheRead?: boolean;
  userAgent: string;
  log: Logger;
  stats: HttpStats;
  signal?: AbortSignal;
  /** Test hooks */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  baseDelayMs?: number;
  maxAttempts?: number;
}

const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function hash(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function headersToObject(h: Headers): Record<string, string> {
  const o: Record<string, string> = {};
  h.forEach((v, k) => (o[k] = v));
  return o;
}

function makeResponse(r: Omit<HttpResponse, 'text' | 'json'>): HttpResponse {
  return {
    ...r,
    text: () => r.body.toString('utf8'),
    json: () => JSON.parse(r.body.toString('utf8')),
  };
}

export class HttpClient {
  constructor(private d: HttpClientDeps) {}

  get stats(): HttpStats {
    return this.d.stats;
  }

  private sleep(ms: number): Promise<void> {
    if (this.d.sleep) return this.d.sleep(ms);
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      this.d.signal?.addEventListener('abort', () => { clearTimeout(t); reject(this.d.signal!.reason); }, { once: true });
    });
  }

  private cachePaths(key: string) {
    const dir = join(this.d.cacheDir, 'http', key.slice(0, 2));
    return { dir, meta: join(dir, `${key}.json`), body: join(dir, `${key}.body`) };
  }

  /** One HTTP exchange with rate limiting, retries, manual redirects (for cookies). */
  private async fetchWithRetry(url: string, opts: RequestOptions): Promise<{ res: Response; finalUrl: string; body: Buffer | null; stream?: boolean }> {
    const host = new URL(url).host;
    const limiter = this.d.limiters.get(host);
    const fetchImpl = this.d.fetchImpl ?? fetch;
    const maxAttempts = opts.maxAttempts ?? this.d.maxAttempts ?? 5;
    const base = this.d.baseDelayMs ?? 1000;
    let attempt = 0;
    for (;;) {
      attempt++;
      this.d.signal?.throwIfAborted();
      const started = Date.now();
      try {
        const out = await limiter.schedule(async () => {
          let current = url;
          let method = opts.method ?? 'GET';
          let body: RequestOptions['body'] | undefined = opts.body;
          for (let hop = 0; hop < 10; hop++) {
            const headers: Record<string, string> = { 'user-agent': this.d.userAgent, 'accept-encoding': 'gzip, deflate, br', ...opts.headers };
            const cookie = opts.cookieJar?.header(current);
            if (cookie) headers.cookie = cookie;
            const signals = [AbortSignal.timeout(opts.timeoutMs ?? 120_000)];
            if (this.d.signal) signals.push(this.d.signal);
            const res = await fetchImpl(current, { method, headers, body: body as any, redirect: 'manual', signal: AbortSignal.any(signals) });
            if (opts.cookieJar) opts.cookieJar.store(current, res.headers.getSetCookie?.() ?? []);
            const loc = res.headers.get('location');
            if (res.status >= 300 && res.status < 400 && loc) {
              await res.body?.cancel();
              current = new URL(loc, current).toString();
              if (res.status !== 307 && res.status !== 308) { method = 'GET'; body = undefined; }
              continue;
            }
            const buf = Buffer.from(await res.arrayBuffer());
            return { res, finalUrl: current, body: buf };
          }
          throw new Error(`Too many redirects for ${redactUrl(url)}`);
        });
        this.d.stats.requests++;
        this.d.stats.bytes += out.body?.length ?? 0;
        this.d.log.debug(
          { event: 'http.request', data: { method: opts.method ?? 'GET', url: redactUrl(url), status: out.res.status, ms: Date.now() - started, bytes: out.body?.length ?? 0, cached: false, attempt } },
          `${opts.method ?? 'GET'} ${redactUrl(url)} → ${out.res.status}`,
        );
        if (RETRY_STATUSES.has(out.res.status) && attempt < maxAttempts) {
          if (out.res.status === 429 && this.d.limiters.record429(host)) {
            this.d.log.warn({ event: 'http.rate_halved', data: { host } }, `3 consecutive 429s from ${host}: halving request rate`);
          }
          const ra = out.res.headers.get('retry-after');
          const raMs = ra ? (Number.isFinite(Number(ra)) ? Number(ra) * 1000 : Math.max(0, Date.parse(ra) - Date.now())) : 0;
          const wait = Math.max(raMs, Math.random() * Math.min(60_000, base * 2 ** (attempt - 1)));
          this.d.stats.retries++;
          this.d.log.warn({ event: 'http.retry', data: { url: redactUrl(url), attempt, reason: `HTTP ${out.res.status}`, waitMs: Math.round(wait) } }, `retrying ${redactUrl(url)} in ${Math.round(wait / 1000)}s (HTTP ${out.res.status})`);
          await this.sleep(wait);
          continue;
        }
        this.d.limiters.recordOk(host);
        return out;
      } catch (e) {
        const err = e as Error;
        if (this.d.signal?.aborted) throw this.d.signal.reason ?? err;
        const transient = err.name === 'TimeoutError' || err.name === 'TypeError' || /ECONN|ETIMEDOUT|EAI_AGAIN|socket|fetch failed|terminated/i.test(err.message + String((err as any).cause ?? ''));
        if (!transient || attempt >= maxAttempts) throw err;
        const wait = Math.random() * Math.min(60_000, base * 2 ** (attempt - 1));
        this.d.stats.retries++;
        this.d.log.warn({ event: 'http.retry', data: { url: redactUrl(url), attempt, reason: err.message, waitMs: Math.round(wait) } }, `retrying ${redactUrl(url)} after ${err.message}`);
        await this.sleep(wait);
      }
    }
  }

  async request(url: string, opts: RequestOptions = {}): Promise<HttpResponse> {
    const method = opts.method ?? 'GET';
    const cacheable = (opts.cache ?? method === 'GET') && !(opts.body instanceof FormData);
    const key = hash(`${method} ${url} ${opts.body ? String(opts.body) : ''}`);
    const paths = this.cachePaths(key);
    const ttlMs = (opts.ttlHours ?? this.d.cacheTtlHours) * 3600_000;

    if (cacheable && !this.d.noCacheRead && existsSync(paths.meta) && existsSync(paths.body)) {
      try {
        const meta = JSON.parse(readFileSync(paths.meta, 'utf8'));
        if (Date.now() - Date.parse(meta.fetchedAt) < ttlMs) {
          this.d.stats.cachedRequests++;
          this.d.log.debug({ event: 'http.request', data: { method, url: redactUrl(url), status: meta.status, cached: true } }, `${method} ${redactUrl(url)} (cache)`);
          return makeResponse({ status: meta.status, url: meta.url, headers: meta.headers, body: readFileSync(paths.body), cached: true, fetchedAt: meta.fetchedAt });
        }
      } catch {
        /* corrupt cache entry → refetch */
      }
    }

    const { res, finalUrl, body } = await this.fetchWithRetry(url, opts);
    const fetchedAt = new Date().toISOString();
    const response = makeResponse({ status: res.status, url: finalUrl, headers: headersToObject(res.headers), body: body ?? Buffer.alloc(0), cached: false, fetchedAt });

    if ((res.status === 401 || res.status === 403) && opts.credentialKey) throw new CredentialRejectedError(opts.credentialKey);
    if (res.status >= 400 && !opts.okStatuses?.includes(res.status)) {
      throw new HttpError(res.status, redactUrl(url), response.text().slice(0, 300));
    }
    if (cacheable && res.status < 400) {
      mkdirSync(paths.dir, { recursive: true });
      writeFileSync(paths.body, response.body);
      writeFileSync(paths.meta, JSON.stringify({ url: finalUrl, status: res.status, headers: response.headers, fetchedAt }));
    }
    return response;
  }

  /**
   * Wait for a slot on `url`'s host limiter without making the request here. Browser adapters call
   * this before each page action, so rate limits and robots.txt crawl delays apply to them too.
   */
  async throttle(url: string): Promise<void> {
    this.d.signal?.throwIfAborted();
    await this.d.limiters.get(new URL(url).host).schedule(async () => undefined);
    this.d.stats.requests++;
  }

  async json<T = any>(url: string, opts: RequestOptions = {}): Promise<T> {
    return (await this.request(url, opts)).json<T>();
  }

  async text(url: string, opts: RequestOptions = {}): Promise<string> {
    return (await this.request(url, opts)).text();
  }

  /**
   * Stream a (possibly large) file into the shared download cache. Within the TTL the cached file
   * is reused with no request at all; after it, a conditional request (If-Modified-Since / ETag)
   * avoids re-downloading unchanged statewide files.
   */
  async download(url: string, opts: { ttlHours?: number; headers?: Record<string, string>; name?: string; idleTimeoutMs?: number } = {}): Promise<{ path: string; fetchedAt: string; cached: boolean; bytes: number }> {
    const key = hash(`DOWNLOAD ${url}`);
    const dir = join(this.d.cacheDir, 'downloads');
    mkdirSync(dir, { recursive: true });
    const base = (opts.name ?? new URL(url).pathname.split('/').pop() ?? 'file').replace(/[^\w.\-]+/g, '_');
    const path = join(dir, `${key.slice(0, 12)}-${base}`);
    const metaPath = `${path}.json`;
    const ttlMs = (opts.ttlHours ?? this.d.cacheTtlHours) * 3600_000;
    let meta: any;
    if (existsSync(path) && existsSync(metaPath)) {
      try { meta = JSON.parse(readFileSync(metaPath, 'utf8')); } catch { meta = undefined; }
    }
    if (meta && !this.d.noCacheRead && Date.now() - Date.parse(meta.fetchedAt) < ttlMs) {
      this.d.stats.cachedRequests++;
      this.d.log.debug({ event: 'http.request', data: { method: 'GET', url: redactUrl(url), cached: true, bytes: meta.bytes } }, `download ${redactUrl(url)} (cache)`);
      return { path, fetchedAt: meta.fetchedAt, cached: true, bytes: meta.bytes };
    }

    const host = new URL(url).host;
    const limiter = this.d.limiters.get(host);
    const fetchImpl = this.d.fetchImpl ?? fetch;
    const maxAttempts = this.d.maxAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      this.d.signal?.throwIfAborted();
      const started = Date.now();
      try {
        const result = await limiter.schedule(async () => {
          const headers: Record<string, string> = { 'user-agent': this.d.userAgent, ...opts.headers };
          if (meta?.lastModified) headers['if-modified-since'] = meta.lastModified;
          if (meta?.etag) headers['if-none-match'] = meta.etag;
          const res = await fetchImpl(url, { headers, signal: this.d.signal });
          this.d.stats.requests++;
          if (res.status === 304 && meta) {
            await res.body?.cancel();
            return { status: 304, bytes: meta.bytes, res };
          }
          if (!res.ok || !res.body) {
            await res.body?.cancel();
            return { status: res.status, bytes: 0, res };
          }
          // Idle timeout: abort if no bytes arrive for a while (some services pause minutes while querying).
          let idle: NodeJS.Timeout | undefined;
          const ac = new AbortController();
          const idleMs = opts.idleTimeoutMs ?? 120_000;
          const bump = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(new Error(`download idle for ${Math.round(idleMs / 1000)}s`)), idleMs); };
          bump();
          let bytes = 0;
          const counter = new Transform({ transform(chunk, _e, cb) { bytes += chunk.length; bump(); cb(null, chunk); } });
          const tmp = `${path}.partial`;
          try {
            await pipeline(Readable.fromWeb(res.body as any), counter, createWriteStream(tmp), { signal: AbortSignal.any([ac.signal, ...(this.d.signal ? [this.d.signal] : [])]) });
          } finally {
            clearTimeout(idle);
          }
          renameSync(tmp, path);
          return { status: res.status, bytes, res };
        });
        const fetchedAt = new Date().toISOString();
        this.d.log.debug({ event: 'http.request', data: { method: 'GET', url: redactUrl(url), status: result.status, ms: Date.now() - started, bytes: result.bytes, attempt } }, `download ${redactUrl(url)} → ${result.status}`);
        if (result.status === 304) {
          writeFileSync(metaPath, JSON.stringify({ ...meta, fetchedAt }));
          return { path, fetchedAt, cached: true, bytes: meta.bytes };
        }
        if (RETRY_STATUSES.has(result.status) && attempt < maxAttempts) throw Object.assign(new Error(`HTTP ${result.status}`), { retryable: true });
        if (result.status >= 400) throw new HttpError(result.status, redactUrl(url));
        this.d.stats.bytes += result.bytes;
        writeFileSync(metaPath, JSON.stringify({ url, fetchedAt, bytes: result.bytes, lastModified: result.res.headers.get('last-modified'), etag: result.res.headers.get('etag') }));
        return { path, fetchedAt, cached: false, bytes: result.bytes };
      } catch (e) {
        if (this.d.signal?.aborted) throw this.d.signal.reason ?? e;
        if (e instanceof HttpError || attempt >= maxAttempts) throw e;
        try { if (existsSync(`${path}.partial`)) unlinkSync(`${path}.partial`); } catch { /* ignore */ }
        const wait = Math.random() * Math.min(60_000, (this.d.baseDelayMs ?? 1000) * 2 ** (attempt - 1));
        this.d.stats.retries++;
        this.d.log.warn({ event: 'http.retry', data: { url: redactUrl(url), attempt, reason: (e as Error).message, waitMs: Math.round(wait) } }, `retrying download ${redactUrl(url)}`);
        await this.sleep(wait);
      }
    }
  }
}

export function fileSize(path: string): number {
  try { return statSync(path).size; } catch { return 0; }
}
