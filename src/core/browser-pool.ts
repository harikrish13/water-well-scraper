import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page, Response } from 'playwright';
import type { Config } from './config.js';
import { AdapterBlockedError } from './errors.js';
import type { Logger } from './logger.js';
import { redactUrl } from './redaction.js';
import type { RawStore } from './raw-store.js';

const CHALLENGE = /captcha|are you a robot|verify you are human|cf-challenge|challenge-platform\/h\/|access denied/i;

/**
 * Playwright sessions for SPA sources (specs/06). One Chromium per process, one isolated
 * BrowserContext per adapter. The preferred pattern is captureJson(): drive the UI, but read the
 * JSON the app fetches instead of scraping the DOM.
 */
export class BrowserPool {
  private browser?: Browser;
  private baseUa = '';
  private sessions: BrowserSession[] = [];

  constructor(private cfg: Config['browser'], private userAgent: string, private opts: { headed?: boolean; trace?: boolean } = {}) {}

  async session(adapterId: string, runDir: string, log: Logger, raw: RawStore, sopts: { handlesLogin?: boolean; blockResources?: string[] } = {}): Promise<BrowserSession> {
    if (!this.browser) {
      const { chromium } = await import('playwright');
      this.browser = await chromium.launch({ headless: this.opts.headed ? false : this.cfg.headless });
      // Standard Chromium UA with our tool name appended (no spoofing, specs/11).
      const probe = await this.browser.newPage();
      this.baseUa = await probe.evaluate(() => navigator.userAgent);
      await probe.close();
    }
    const context = await this.browser.newContext({
      viewport: { width: 1366, height: 900 },
      locale: 'en-US',
      userAgent: `${this.baseUa} ${this.userAgent}`,
    });
    const block = new Set(sopts.blockResources ?? this.cfg.blockResources);
    if (block.size) await context.route('**/*', (route) => (block.has(route.request().resourceType()) ? route.abort() : route.continue()));
    context.setDefaultNavigationTimeout(this.cfg.navigationTimeoutMs);
    // Tracing always runs so a trace can be kept on failure; it is discarded on success unless --trace.
    // Login flows are never traced, so typed secrets are not captured (specs/07).
    const tracing = !sopts.handlesLogin;
    if (tracing) await context.tracing.start({ screenshots: true, snapshots: true });
    const s = new BrowserSession(adapterId, context, runDir, log, raw, { keepTrace: !!this.opts.trace, tracing });
    this.sessions.push(s);
    return s;
  }

  async close(): Promise<void> {
    for (const s of this.sessions) await s.close(false).catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    this.browser = undefined;
  }
}

export class BrowserSession {
  private shots = 0;
  private closed = false;

  constructor(
    readonly adapterId: string,
    readonly context: BrowserContext,
    private runDir: string,
    private log: Logger,
    private raw: RawStore,
    private o: { keepTrace: boolean; tracing: boolean },
  ) {}

  async newPage(): Promise<Page> {
    const page = await this.context.newPage();
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) this.log.debug({ event: 'browser.navigate', data: { url: redactUrl(f.url()) } }, `navigate ${redactUrl(f.url())}`);
    });
    return page;
  }

  /** Throw AdapterBlockedError when the page is a CAPTCHA / bot challenge (specs/11). */
  async assertNotBlocked(page: Page): Promise<void> {
    const title = await page.title().catch(() => '');
    const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '');
    if (CHALLENGE.test(title) || CHALLENGE.test(text.slice(0, 2000))) throw new AdapterBlockedError(`bot challenge / CAPTCHA at ${redactUrl(page.url())}`);
  }

  /**
   * Register a response listener, run `action`, wait until matching requests go quiet, and
   * return every matching JSON body (each one is also saved to the raw store).
   */
  async captureJson(page: Page, match: RegExp | ((url: string) => boolean), action: () => Promise<unknown>, opts: { quietMs?: number; timeoutMs?: number } = {}): Promise<{ url: string; body: any; rawRef: string }[]> {
    const test = typeof match === 'function' ? match : (u: string) => match.test(u);
    const out: { url: string; body: any; rawRef: string }[] = [];
    const pending = new Set<Promise<void>>();
    let last = Date.now();
    const onResponse = (res: Response) => {
      if (!test(res.url())) return;
      last = Date.now();
      const p = (async () => {
        try {
          const body = await res.json();
          const rawRef = this.raw.saveJson(this.raw.nextName('capture', 'json'), body, { url: res.url(), status: res.status() });
          out.push({ url: res.url(), body, rawRef });
          this.log.debug({ event: 'browser.capture', data: { url: redactUrl(res.url()), status: res.status() } }, `captured ${redactUrl(res.url())}`);
        } catch {
          /* not JSON */
        } finally {
          last = Date.now();
        }
      })();
      pending.add(p);
      p.finally(() => pending.delete(p));
    };
    page.on('response', onResponse);
    try {
      await action();
      const quiet = opts.quietMs ?? 1500;
      const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
      while (Date.now() < deadline && (pending.size > 0 || Date.now() - last < quiet)) await page.waitForTimeout(250);
      await Promise.all(pending);
    } finally {
      page.off('response', onResponse);
    }
    return out;
  }

  /** Save trace + screenshot into the run folder (called on failure, or always with --trace). */
  async saveArtifacts(page?: Page): Promise<{ trace?: string; screenshot?: string }> {
    const result: { trace?: string; screenshot?: string } = {};
    if (page && !page.isClosed()) {
      mkdirSync(join(this.runDir, 'screenshots'), { recursive: true });
      result.screenshot = `screenshots/${this.adapterId}-${++this.shots}.png`;
      await page.screenshot({ path: join(this.runDir, result.screenshot), fullPage: true }).catch(() => (result.screenshot = undefined));
    }
    if (this.o.tracing) {
      mkdirSync(join(this.runDir, 'traces'), { recursive: true });
      result.trace = `traces/${this.adapterId}.zip`;
      await this.context.tracing.stop({ path: join(this.runDir, result.trace) }).catch(() => (result.trace = undefined));
      this.o.tracing = false;
    }
    return result;
  }

  async close(failed: boolean): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.o.tracing) {
      if (failed || this.o.keepTrace) await this.saveArtifacts();
      else await this.context.tracing.stop().catch(() => undefined);
    }
    await this.context.close().catch(() => undefined);
  }
}
