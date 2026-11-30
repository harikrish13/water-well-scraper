import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { adapterSupports, type AdapterContext, type RawRecord, type SourceAdapter } from '../adapters/types.js';
import {
  DATA_TYPES, LEVEL_FIELDS, QUALITY_FIELDS, SCHEMA_VERSION, WELL_FIELDS, WaterLevelSchema, WaterQualitySchema, WellSchema,
  type DataType, type NormalizedRecord, type Well,
} from '../model/schemas.js';
import { VERSION } from '../version.js';
import { ArcGisClient } from './arcgis.js';
import { BrowserPool, type BrowserSession } from './browser-pool.js';
import { userAgent, type Config } from './config.js';
import type { CredentialResolver } from './credentials.js';
import { dayDirFor, localDay, mergeRunIntoDay, readJsonl, withDayLock } from './day-store.js';
import { AdapterBlockedError, CancelledError, InputError } from './errors.js';
import { pointInCounty, resolveCounty, type CountyRef } from './geography.js';
import { HttpClient, LimiterRegistry, newStats, type HttpStats } from './http-client.js';
import { createLogger, type LogLine, type Logger } from './logger.js';
import { JsonlWriter, sha256File } from './output/writers.js';
import { RawStore } from './raw-store.js';
import { renderSummaryMarkdown, type AdapterStatus, type AdapterSummary, type RunStatus, type RunSummary } from './report.js';
import { fetchRobots } from './robots.js';
import { formatInt } from './util.js';

export interface RunRequest {
  state: string;
  county: string;
  dataTypes?: DataType[];
  /** Adapter IDs to include; a leading "-" excludes (e.g. ["-us-wqp"]). */
  sources?: string[];
  since?: string;
  until?: string;
  maxRecords?: number;
  noCache?: boolean;
  headed?: boolean;
  trace?: boolean;
  /** Reuse an interrupted run's folder; adapters that already succeeded are skipped. */
  resume?: string;
}

export interface RunDeps {
  config: Config;
  adapters: SourceAdapter[];
  creds: CredentialResolver;
  /** Console log level, or false (server mode). */
  console?: string | false;
  consoleToStderr?: boolean;
  /** Shared limiter registry (the server keeps one across runs). */
  limiters?: LimiterRegistry;
  fetchImpl?: typeof fetch;
}

export interface PlanResult {
  county: CountyRef;
  dataTypes: DataType[];
  planned: SourceAdapter[];
  excluded: { id: string; reason: string }[];
}

/** Resolve the county and choose adapters (specs/01 steps 1–2). Throws InputError. */
export function planRun(req: RunRequest, adapters: SourceAdapter[]): PlanResult {
  const county = resolveCounty(req.state, req.county);
  const dataTypes = (req.dataTypes?.length ? req.dataTypes : [...DATA_TYPES]).filter((t) => (DATA_TYPES as readonly string[]).includes(t));
  if (!dataTypes.length) throw new InputError('No valid data types requested (use wells, levels, quality)');
  for (const d of [req.since, req.until]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new InputError(`Dates must be YYYY-MM-DD (got "${d}")`);
  const include = (req.sources ?? []).filter((s) => !s.startsWith('-'));
  const exclude = (req.sources ?? []).filter((s) => s.startsWith('-')).map((s) => s.slice(1));
  for (const id of [...include, ...exclude]) if (!adapters.some((a) => a.id === id)) throw new InputError(`Unknown source "${id}"`, adapters.map((a) => a.id));
  const planned: SourceAdapter[] = [];
  const excluded: { id: string; reason: string }[] = [];
  for (const a of adapters) {
    if (!adapterSupports(a, county)) excluded.push({ id: a.id, reason: `does not cover ${county.stateAbbr}` });
    else if (!a.dataTypes.some((t) => dataTypes.includes(t))) excluded.push({ id: a.id, reason: `provides none of: ${dataTypes.join(', ')}` });
    else if (include.length && !include.includes(a.id)) excluded.push({ id: a.id, reason: 'not in --sources' });
    else if (exclude.includes(a.id)) excluded.push({ id: a.id, reason: 'excluded by --sources' });
    else planned.push(a);
  }
  if (!planned.length) throw new InputError(`No sources cover ${county.countyFullName}, ${county.stateAbbr} for ${dataTypes.join(', ')}`);
  return { county, dataTypes, planned, excluded };
}

function makeRunId(county: CountyRef): string {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${ts}-${county.stateAbbr.toLowerCase()}-${county.slug}-${randomBytes(2).toString('hex')}`;
}

/** All run folders: <outputDir>/<YYYY-MM-DD>/<ST>/<county>/runs/<runId>/ */
function runDirs(outputDir: string): string[] {
  const out: string[] = [];
  const dirs = (p: string) => { try { return readdirSync(p).filter((d) => !d.startsWith('.') && !d.startsWith('_')); } catch { return []; } };
  for (const day of dirs(outputDir).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) {
    for (const st of dirs(join(outputDir, day))) {
      for (const c of dirs(join(outputDir, day, st))) {
        for (const r of dirs(join(outputDir, day, st, c, 'runs'))) out.push(join(outputDir, day, st, c, 'runs', r));
      }
    }
  }
  return out;
}

export function findRunDir(outputDir: string, runId: string): string | undefined {
  if (!existsSync(outputDir)) return undefined;
  return runDirs(outputDir).find((d) => basename(d) === runId);
}

export function listRuns(outputDir: string): RunSummary[] {
  const out: RunSummary[] = [];
  for (const d of runDirs(outputDir)) {
    const f = join(d, 'run-summary.json');
    if (existsSync(f)) {
      try { out.push(JSON.parse(readFileSync(f, 'utf8'))); } catch { /* skip */ }
    }
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

const emptyCounts = (): Record<DataType, number> => ({ wells: 0, levels: 0, quality: 0 });

interface AdapterRuntime {
  adapter: SourceAdapter;
  summary: AdapterSummary;
  stats: HttpStats;
  rejectReasons: Map<string, number>;
  missingRequired: Map<DataType, number>;
  rawSeen: Record<DataType, number>;
  credsUsed: string[];
}

/**
 * One run for one state + county. Emits:
 *  'status'   {status, phase}
 *  'adapter'  AdapterSummary (throttled)
 *  'log'      LogLine (info+, redacted)
 *  'finished' RunSummary
 */
export class RunHandle extends EventEmitter {
  readonly runId: string;
  readonly runDir: string;
  /** output/<YYYY-MM-DD>/<ST>/<county>/: everything collected for this county on this day. */
  readonly dayDir: string;
  readonly day: string;
  readonly county: CountyRef;
  readonly summary: RunSummary;
  readonly done: Promise<RunSummary>;
  phase = 'resolve';
  private ac = new AbortController();
  private log!: Logger;
  private closeLog!: () => Promise<void>;
  private runtimes: AdapterRuntime[] = [];
  private lastEmit = new Map<string, number>();
  private browserPool?: BrowserPool;
  private plan: PlanResult;

  constructor(private req: RunRequest, private deps: RunDeps) {
    super();
    this.setMaxListeners(50);
    this.plan = planRun(req, deps.adapters);
    this.county = this.plan.county;
    let resumeState: any;
    if (req.resume) {
      const dir = findRunDir(deps.config.outputDir, req.resume);
      if (!dir) throw new InputError(`Run ${req.resume} not found under ${deps.config.outputDir}`);
      const statePath = join(dir, 'work', 'state.json');
      if (!existsSync(statePath)) throw new InputError(`Run ${req.resume} has no resumable state (it already finished?)`);
      resumeState = JSON.parse(readFileSync(statePath, 'utf8'));
      this.runId = req.resume;
      this.runDir = dir;
      this.dayDir = dirname(dirname(dir));
      this.day = basename(dirname(dirname(this.dayDir)));
    } else {
      this.runId = makeRunId(this.county);
      this.day = localDay();
      this.dayDir = dayDirFor(deps.config.outputDir, this.day, this.county);
      this.runDir = join(this.dayDir, 'runs', this.runId);
    }
    mkdirSync(join(this.runDir, 'work'), { recursive: true });
    const { county, dataTypes } = this.plan;
    this.summary = {
      runId: this.runId,
      toolVersion: VERSION,
      schemaVersion: SCHEMA_VERSION,
      status: 'running',
      startedAt: resumeState?.startedAt ?? new Date().toISOString(),
      finishedAt: null,
      durationMs: 0,
      request: {
        state: county.stateAbbr, stateName: county.stateName, county: county.countyName, countyFullName: county.countyFullName, geoid: county.geoid,
        dataTypes, since: req.since ?? null, until: req.until ?? null, sources: req.sources ?? null, maxRecords: req.maxRecords ?? null,
      },
      day: this.day,
      outputDir: this.dayDir,
      runDir: this.runDir,
      adapters: [],
      totals: { ...emptyCounts(), rejected: 0 },
      dayTotals: emptyCounts(),
      duplicates: { idLinks: 0, spatialLinks: 0 },
      credentials: [],
      files: [],
      warnings: [],
      notes: [],
      attribution: [],
    };
    for (const a of this.plan.planned) {
      const prev: AdapterSummary | undefined = resumeState?.adapters?.find((s: AdapterSummary) => s.id === a.id);
      const summary: AdapterSummary = prev?.status === 'succeeded'
        ? prev
        : {
            id: a.id, name: a.name, version: a.version, strategy: a.strategy, status: 'pending', durationMs: 0, requests: 0, cachedRequests: 0, retries: 0,
            counts: emptyCounts(), dataTypes: a.dataTypes, rejected: { total: 0, topReasons: [] }, warnings: {}, error: null, note: a.summaryNote,
          };
      this.summary.adapters.push(summary);
      this.runtimes.push({ adapter: a, summary, stats: newStats(), rejectReasons: new Map(), missingRequired: new Map(), rawSeen: emptyCounts(), credsUsed: [] });
    }
    const { log, close } = createLogger({
      console: deps.console ?? false,
      consoleToStderr: deps.consoleToStderr,
      filePath: join(this.runDir, 'run.log.jsonl'),
      base: { runId: this.runId },
      onLine: (line: LogLine) => this.emit('log', line),
    });
    this.log = log;
    this.closeLog = close;
    this.done = this.execute();
    this.done.catch(() => undefined);
  }

  cancel(): void {
    if (!this.ac.signal.aborted) {
      this.log.warn({ event: 'run.cancelled', data: { phase: this.phase } }, `Cancelling run (phase: ${this.phase})`);
      this.ac.abort(new CancelledError());
    }
  }

  get cancelled(): boolean {
    return this.ac.signal.aborted;
  }

  private setPhase(phase: string): void {
    this.phase = phase;
    this.emit('status', { status: this.summary.status, phase });
  }

  private emitAdapter(rt: AdapterRuntime, force = false): void {
    rt.summary.requests = rt.stats.requests;
    rt.summary.cachedRequests = rt.stats.cachedRequests;
    rt.summary.retries = rt.stats.retries;
    const now = Date.now();
    if (!force && now - (this.lastEmit.get(rt.adapter.id) ?? 0) < 250) return;
    this.lastEmit.set(rt.adapter.id, now);
    this.emit('adapter', { ...rt.summary });
  }

  private saveState(): void {
    writeFileSync(join(this.runDir, 'work', 'state.json'), JSON.stringify({ request: this.req, startedAt: this.summary.startedAt, adapters: this.summary.adapters }, null, 1));
  }

  private async execute(): Promise<RunSummary> {
    const t0 = Date.now();
    const { config } = this.deps;
    const { county, dataTypes } = this.plan;
    const limiters = this.deps.limiters ?? new LimiterRegistry(config);
    try {
      this.log.info({ event: 'run.started', data: { request: this.summary.request, toolVersion: VERSION, resume: !!this.req.resume } }, `Run ${this.runId} started: ${county.countyFullName}, ${county.stateAbbr} — ${dataTypes.join(', ')}`);
      this.log.info({ event: 'run.county_resolved', data: { ...county, bbox: county.bbox } }, `Resolved ${county.countyFullName}, ${county.stateName} (GEOID ${county.geoid})`);
      this.log.info({ event: 'run.planned', data: { planned: this.plan.planned.map((a) => a.id), excluded: this.plan.excluded } }, `Sources: ${this.plan.planned.map((a) => a.id).join(', ')}`);
      try {
        const free = statfsSync(this.runDir);
        if (free.bavail * free.bsize < 2 * 1024 ** 3) this.summary.warnings.push(`Less than 2 GB free on the output volume`);
      } catch { /* statfs unsupported */ }

      // Preflight: credentials, robots, health.
      this.setPhase('preflight');
      const credIndex = new Map<string, RunSummary['credentials'][number]>();
      for (const rt of this.runtimes) {
        const a = rt.adapter;
        if (a.rateLimit) for (const h of a.hosts) limiters.setAdapterDefault(h, a.rateLimit);
        for (const req of a.credentials) {
          const d = this.deps.creds.describe(req.key);
          const entry = credIndex.get(req.key) ?? { key: req.key, origin: d.origin, required: req.required, adapters: [] };
          entry.adapters.push(a.id);
          credIndex.set(req.key, entry);
          this.log.info({ event: 'credentials.resolved', data: { key: req.key, origin: d.origin } }, `${req.key}: ${d.origin ? `found (${d.origin})` : 'not set'}`);
          if (d.configured) rt.credsUsed.push(req.key);
          else if (req.required && rt.summary.status !== 'succeeded') {
            rt.summary.status = 'skipped_missing_credentials';
            rt.summary.error = { name: 'MissingCredential', message: `${req.key} is required. ${req.howToObtain}` };
            this.log.warn({ event: 'credentials.required_missing', adapter: a.id, data: { key: req.key, howToObtain: req.howToObtain } }, `${req.key} missing — skipping ${a.id}`);
          } else if (!req.required) {
            this.log.info({ event: 'credentials.optional_missing', adapter: a.id, data: { key: req.key, howToObtain: req.howToObtain } }, `${req.key} not set (optional): ${req.howToObtain}`);
          }
        }
      }
      this.summary.credentials = [...credIndex.values()];

      const pending = this.runtimes.filter((rt) => rt.summary.status === 'pending');
      await Promise.all(
        pending.map(async (rt) => {
          const ctx = this.makeContext(rt, limiters);
          // robots.txt applies to html/browser strategies; Crawl-delay applies to every strategy.
          for (const host of rt.adapter.hosts) {
            const rules = await fetchRobots(ctx.http, `https://${host}`);
            if (rules.crawlDelay) {
              limiters.applyCrawlDelay(host, rules.crawlDelay);
              this.log.info({ event: 'robots.crawl_delay', adapter: rt.adapter.id, data: { host, seconds: rules.crawlDelay } }, `${host} asks for a ${rules.crawlDelay}s crawl delay — honoring it`);
            }
            if ((rt.adapter.strategy === 'html' || rt.adapter.strategy === 'browser') && host === new URL(rt.adapter.homepage).host && !rules.allowed(new URL(rt.adapter.homepage).pathname)) {
              rt.summary.status = 'skipped_robots';
              rt.summary.error = { name: 'RobotsDisallowed', message: `robots.txt disallows ${rt.adapter.homepage}` };
            }
          }
          if (rt.summary.status !== 'pending') return;
          try {
            await Promise.race([rt.adapter.healthCheck(ctx), new Promise((_, rej) => setTimeout(() => rej(new Error('health check timed out after 45s')), 45_000))]);
          } catch (e) {
            if (this.ac.signal.aborted) return;
            rt.summary.status = 'skipped_unreachable';
            rt.summary.error = { name: (e as Error).name, message: (e as Error).message };
            this.log.warn({ event: 'adapter.health_failed', adapter: rt.adapter.id, data: { error: (e as Error).message } }, `${rt.adapter.id} unreachable: ${(e as Error).message}`);
          }
          this.emitAdapter(rt, true);
        }),
      );
      this.saveState();

      // Fetch + normalize, maxConcurrentAdapters at a time.
      this.setPhase('fetch');
      const queue = this.runtimes.filter((rt) => rt.summary.status === 'pending');
      const workers = Array.from({ length: Math.min(config.maxConcurrentAdapters, queue.length) }, async () => {
        for (let rt = queue.shift(); rt; rt = queue.shift()) {
          if (this.ac.signal.aborted) { rt.summary.status = 'cancelled'; continue; }
          await this.runAdapter(rt, limiters);
          this.saveState();
        }
      });
      await Promise.all(workers);
      await this.browserPool?.close();

      // Merge this run's records into the day's dataset (dedupe runs over the whole day).
      for (const rt of this.runtimes) for (const t of DATA_TYPES) this.summary.totals[t] += rt.summary.counts[t];
      this.setPhase('write');
      await this.writeOutputs(this.deriveStatus());
    } catch (e) {
      this.summary.status = 'failed';
      this.summary.warnings.push(`Run failed: ${(e as Error).message}`);
      this.log.error({ event: 'run.error', data: { error: e } }, `Run failed: ${(e as Error).message}`);
    } finally {
      await this.browserPool?.close().catch(() => undefined);
    }

    if (this.summary.status !== 'failed') this.summary.status = this.deriveStatus();
    this.summary.finishedAt = new Date().toISOString();
    this.summary.durationMs = Date.now() - Date.parse(this.summary.startedAt) || Date.now() - t0;
    this.setPhase('report');
    for (const rt of this.runtimes) {
      if (rt.adapter.summaryNote) this.summary.notes.push(`${rt.adapter.id}: ${rt.adapter.summaryNote}`);
      this.summary.attribution.push(`${rt.adapter.name} — ${rt.adapter.attribution} (${rt.adapter.homepage})`);
    }
    writeFileSync(join(this.runDir, 'run-summary.json'), JSON.stringify(this.summary, null, 2));
    writeFileSync(join(this.runDir, 'run-summary.md'), renderSummaryMarkdown(this.summary));
    if (this.summary.status === 'success' || this.summary.status === 'partial') rmSync(join(this.runDir, 'work'), { recursive: true, force: true });
    this.log.info(
      { event: 'run.finished', data: { status: this.summary.status, totals: this.summary.totals, durationMs: this.summary.durationMs } },
      `Run finished: ${this.summary.status.toUpperCase()} — wells ${formatInt(this.summary.totals.wells)}, levels ${formatInt(this.summary.totals.levels)}, quality ${formatInt(this.summary.totals.quality)}`,
    );
    await this.closeLog();
    this.emit('finished', this.summary);
    return this.summary;
  }

  /** Run status (specs/01) from adapter outcomes. */
  private deriveStatus(): RunStatus {
    const statuses = this.summary.adapters.map((a) => a.status);
    const anyData = this.summary.totals.wells + this.summary.totals.levels + this.summary.totals.quality > 0;
    if (this.ac.signal.aborted) return 'cancelled';
    if (statuses.every((s) => s === 'succeeded')) return 'success';
    if (statuses.includes('succeeded') || anyData) return 'partial';
    return 'failed';
  }

  private makeContext(rt: AdapterRuntime, limiters: LimiterRegistry): AdapterContext {
    const { config } = this.deps;
    const log = this.log.child({ adapter: rt.adapter.id });
    const http = new HttpClient({
      limiters, cacheDir: config.cacheDir, cacheTtlHours: config.cacheTtlHours, noCacheRead: this.req.noCache,
      userAgent: userAgent(config), log, stats: rt.stats, signal: this.ac.signal, fetchImpl: this.deps.fetchImpl,
    });
    const raw = new RawStore(this.runDir, rt.adapter.id);
    const allowed = new Set(rt.adapter.credentials.map((c) => c.key));
    let session: BrowserSession | undefined;
    const tmpDir = join(this.runDir, 'work', 'tmp', rt.adapter.id);
    return {
      request: { dataTypes: this.plan.dataTypes, since: this.req.since, until: this.req.until, maxRecords: this.req.maxRecords },
      http,
      arcgis: new ArcGisClient(http, raw),
      raw,
      creds: { get: (key) => (allowed.has(key) ? this.deps.creds.get(key) : undefined) },
      log,
      browser: async (o) => {
        this.browserPool ??= new BrowserPool(config.browser, userAgent(config), { headed: this.req.headed, trace: this.req.trace });
        session ??= await this.browserPool.session(rt.adapter.id, this.runDir, log, raw, o);
        (rt as any).session = session;
        return session;
      },
      phase: (text) => {
        rt.summary.phase = text;
        log.info({ event: 'adapter.phase', data: { phase: text } }, text);
        this.emitAdapter(rt, true);
      },
      signal: this.ac.signal,
      tmpDir,
      config: { includePersonalNames: config.includePersonalNames },
    };
  }

  private async runAdapter(rt: AdapterRuntime, limiters: LimiterRegistry): Promise<void> {
    const a = rt.adapter;
    const started = Date.now();
    rt.summary.status = 'running';
    rt.summary.counts = emptyCounts();
    this.emitAdapter(rt, true);
    this.log.info({ event: 'adapter.started', adapter: a.id, data: { strategy: a.strategy } }, `${a.name}: started (${a.strategy})`);
    const ctx = this.makeContext(rt, limiters);
    mkdirSync(ctx.tmpDir, { recursive: true });
    const work = join(this.runDir, 'work');
    const writers = {
      well: new JsonlWriter(join(work, `${a.id}.wells.jsonl`)),
      level: new JsonlWriter(join(work, `${a.id}.levels.jsonl`)),
      quality: new JsonlWriter(join(work, `${a.id}.quality.jsonl`)),
      rejected: new JsonlWriter(join(work, `${a.id}.rejected.jsonl`)),
    };
    const nctx = { county: this.county, includePersonalNames: this.deps.config.includePersonalNames };
    const wanted = a.dataTypes.filter((t) => this.plan.dataTypes.includes(t));
    const cap = this.req.maxRecords;
    let lastProgressLog = Date.now();
    let failed = false;
    const iterator = a.fetch(ctx, this.county)[Symbol.asyncIterator]();
    try {
      for (;;) {
        this.ac.signal.throwIfAborted();
        const next = await iterator.next();
        if (next.done) break;
        const raw: RawRecord = next.value;
        rt.rawSeen[raw.kind]++;
        const req = a.expectations.requiredRawFields[raw.kind];
        if (req && raw.payload && typeof raw.payload === 'object') {
          for (const f of req) {
            const v = raw.payload[f];
            if (v === undefined || v === null || v === '') rt.missingRequired.set(raw.kind, (rt.missingRequired.get(raw.kind) ?? 0) + 1);
          }
        }
        let records: NormalizedRecord[];
        try {
          records = a.normalize(raw, nctx);
        } catch (e) {
          await this.reject(rt, writers.rejected, raw.kind, raw.sourceRecordId, raw.rawRef, [`normalize threw: ${(e as Error).message}`]);
          continue;
        }
        for (const r of records) await this.accept(rt, r, writers, wanted, cap);
        if (cap && wanted.every((t) => rt.summary.counts[t] >= cap)) {
          this.log.info({ event: 'adapter.max_records', adapter: a.id }, `reached --max-records ${cap} for every data type; stopping`);
          await iterator.return?.(undefined);
          break;
        }
        this.emitAdapter(rt);
        if (Date.now() - lastProgressLog > 5000) {
          lastProgressLog = Date.now();
          const c = rt.summary.counts;
          this.log.info({ event: 'adapter.records', adapter: a.id, data: { ...c } }, `progress: wells ${formatInt(c.wells)}  levels ${formatInt(c.levels)}  quality ${formatInt(c.quality)}`);
        }
      }
      rt.summary.status = 'succeeded';
    } catch (e) {
      failed = true;
      const err = e as Error;
      if (this.ac.signal.aborted) {
        rt.summary.status = 'cancelled';
      } else {
        rt.summary.status = err instanceof AdapterBlockedError ? 'blocked' : 'failed';
        rt.summary.error = { name: err.name, message: err.message };
        this.log.error({ event: err instanceof AdapterBlockedError ? 'adapter.blocked' : 'adapter.error', adapter: a.id, data: { error: err } }, `${a.id} ${rt.summary.status}: ${err.message}`);
      }
    } finally {
      const session: BrowserSession | undefined = (rt as any).session;
      if (session) {
        if (failed) {
          const pages = session.context.pages();
          const art = await session.saveArtifacts(pages[pages.length - 1]).catch(() => ({} as { trace?: string; screenshot?: string }));
          if (rt.summary.error) Object.assign(rt.summary.error, art);
        }
        await session.close(failed).catch(() => undefined);
      }
      for (const w of Object.values(writers)) await w.finalize();
      rmSync(ctx.tmpDir, { recursive: true, force: true });
    }
    rt.summary.durationMs = Date.now() - started;
    rt.summary.rejected.topReasons = [...rt.rejectReasons.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5);
    // Site-change detection (specs/06).
    for (const [kind, missing] of rt.missingRequired) {
      const seen = rt.rawSeen[kind];
      const fields = a.expectations.requiredRawFields[kind]?.length ?? 1;
      if (seen && missing / (seen * fields) > 0.2) {
        const msg = `${a.id}: site change suspected — ${Math.round((missing / (seen * fields)) * 100)}% of ${kind} records lack required fields (${a.expectations.requiredRawFields[kind]!.join(', ')})`;
        this.summary.warnings.push(msg);
        this.log.warn({ event: 'adapter.site_change_suspected', adapter: a.id, data: { kind, missing, seen } }, msg);
      }
    }
    for (const [k, n] of Object.entries(rt.summary.warnings)) {
      if (k === 'location_outside_county') this.summary.warnings.push(`${a.id}: ${formatInt(n)} wells have coordinates outside ${this.county.countyFullName} (flagged, kept)`);
      else this.summary.warnings.push(`${a.id}: ${formatInt(n)} × ${k.replace(/_/g, ' ')}`);
    }
    const c = rt.summary.counts;
    this.log.info(
      { event: 'adapter.finished', adapter: a.id, data: { status: rt.summary.status, counts: c, durationMs: rt.summary.durationMs, requests: rt.stats.requests } },
      `${a.name}: ${rt.summary.status} — wells ${formatInt(c.wells)}, levels ${formatInt(c.levels)}, quality ${formatInt(c.quality)}`,
    );
    this.emitAdapter(rt, true);
  }

  private warn(rt: AdapterRuntime, kind: string): void {
    rt.summary.warnings[kind] = (rt.summary.warnings[kind] ?? 0) + 1;
  }

  private async reject(rt: AdapterRuntime, w: JsonlWriter, type: string, id: string, rawRef: string, errors: string[]): Promise<void> {
    rt.summary.rejected.total++;
    for (const e of errors) rt.rejectReasons.set(e, (rt.rejectReasons.get(e) ?? 0) + 1);
    this.log.debug({ event: 'normalize.rejected', adapter: rt.adapter.id, data: { type, source_record_id: id, errors } }, `rejected ${type} ${id}`);
    await w.write({ type, source: rt.adapter.id, source_record_id: id, errors, raw_ref: rawRef });
  }

  /** Soft checks (warn, fix) then schema validation (reject). specs/05 */
  private async accept(rt: AdapterRuntime, r: NormalizedRecord, w: { well: JsonlWriter; level: JsonlWriter; quality: JsonlWriter; rejected: JsonlWriter }, wanted: DataType[], cap?: number): Promise<void> {
    const kind: DataType = r.type === 'well' ? 'wells' : r.type === 'level' ? 'levels' : 'quality';
    if (!wanted.includes(kind)) return;
    if (cap && rt.summary.counts[kind] >= cap) return;
    const rec: any = r.record;
    rec.acquisition_method = rt.adapter.strategy;
    if (r.type === 'well') {
      const well = rec as Well;
      well.state_abbr ||= this.county.stateAbbr;
      well.county_fips ||= this.county.countyFips;
      well.county_name ||= this.county.countyName;
      if (!this.deps.config.includePersonalNames) well.owner_name = null;
      if (well.latitude !== null && well.longitude !== null) {
        if (well.latitude === 0 && well.longitude === 0) {
          well.latitude = well.longitude = null;
          this.warn(rt, 'zero_coordinates');
        } else if (well.longitude > 0 && well.latitude > 0 && pointInCounty(this.county, -well.longitude, well.latitude)) {
          well.longitude = -well.longitude;
          this.warn(rt, 'positive_longitude_fixed');
        } else if (Math.abs(well.latitude) > 90 || (well.latitude < 0 && well.longitude > 0)) {
          well.latitude = well.longitude = null;
          this.warn(rt, 'swapped_or_invalid_coordinates');
        }
      }
      if (well.latitude !== null && well.longitude !== null) {
        well.location_outside_county = !pointInCounty(this.county, well.longitude, well.latitude, 500);
        if (well.location_outside_county) this.warn(rt, 'location_outside_county');
      }
      for (const f of ['well_depth_ft', 'hole_depth_ft'] as const) {
        const v = well[f];
        if (v !== null && (v < 0 || v > 15000)) { well[f] = null; this.warn(rt, `implausible_${f}`); }
      }
    }
    const schema = r.type === 'well' ? WellSchema : r.type === 'level' ? WaterLevelSchema : WaterQualitySchema;
    const parsed = schema.safeParse(rec);
    if (!parsed.success) {
      const errors = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.') || r.type}: ${i.message}`);
      await this.reject(rt, w.rejected, r.type, rec.source_record_id ?? '?', rec.raw_ref ?? '', errors);
      return;
    }
    rt.summary.counts[kind]++;
    await (r.type === 'well' ? w.well : r.type === 'level' ? w.level : w.quality).write(parsed.data);
  }

  private async writeOutputs(status: RunStatus): Promise<void> {
    const work = join(this.runDir, 'work');
    const ids = this.runtimes.map((rt) => rt.adapter.id);

    // Per run: rejected records and a raw-file manifest.
    const rej = new JsonlWriter(join(this.runDir, 'rejected.jsonl'));
    for (const id of ids) for await (const r of readJsonl<object>(join(work, `${id}.rejected.jsonl`))) await rej.write(r);
    this.summary.totals.rejected = (await rej.finalize()).rows;
    const rawDir = join(this.runDir, 'raw');
    const raw = existsSync(rawDir)
      ? readdirSync(rawDir).map((adapter) => {
          const ents = readdirSync(join(rawDir, adapter));
          let bytes = 0;
          for (const e of ents) bytes += fileBytes(join(rawDir, adapter, e));
          return { adapter, files: ents.length, bytes };
        })
      : [];
    writeFileSync(join(this.runDir, 'manifest.json'), JSON.stringify({ runId: this.runId, schemaVersion: SCHEMA_VERSION, toolVersion: VERSION, raw }, null, 2));

    // Per day: merge into the day's dataset under a lock (another run for the same county may be finishing).
    this.log.info({ event: 'day.merge', data: { dayDir: this.dayDir } }, `Merging into the ${this.day} dataset for ${this.county.countyFullName}`);
    const t = this.summary.totals;
    const day = await withDayLock(this.dayDir, () =>
      mergeRunIntoDay({
        dayDir: this.dayDir, workDir: work, adapterIds: ids, day: this.day, county: this.county, bom: this.deps.config.csv.bom,
        run: { runId: this.runId, startedAt: this.summary.startedAt, finishedAt: new Date().toISOString(), status, sources: ids, collected: { wells: t.wells, levels: t.levels, quality: t.quality } },
      }),
    );
    this.summary.files = day.files;
    this.summary.dayTotals = day.totals;
    this.summary.duplicates = day.duplicates;
    const nDup = day.duplicates.idLinks + day.duplicates.spatialLinks;
    this.log.info({ event: 'dedupe.summary', data: day.duplicates }, `Duplicate check over the day: ${day.duplicates.idLinks} ID links, ${day.duplicates.spatialLinks} spatial links`);
    if (nDup) this.summary.warnings.push(`${formatInt(nDup)} possible duplicate wells across sources/methods in the ${this.day} dataset (see duplicates.csv)`);
    for (const f of day.files) this.log.info({ event: 'output.file_written', data: f }, `wrote ${f.path} (${formatInt(f.rows)} rows for the day)`);
  }
}

function fileBytes(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

/** Convenience wrapper used by the CLI and server. */
export function startRun(req: RunRequest, deps: RunDeps): RunHandle {
  return new RunHandle(req, deps);
}

export { sha256File };
export type { AdapterStatus, RunStatus };
