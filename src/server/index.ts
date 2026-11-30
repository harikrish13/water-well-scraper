import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { ADAPTERS, API_TOKEN_KEY, credentialCatalog } from '../adapters/registry.js';
import type { Config } from '../core/config.js';
import { CredentialResolver as Resolver, keyringError, loadOsKeyring, type CredentialResolver } from '../core/credentials.js';
import { InputError } from '../core/errors.js';
import { countiesInState, resolveState } from '../core/geography.js';
import { LimiterRegistry } from '../core/http-client.js';
import { createLogger, type LogLine } from '../core/logger.js';
import type { AdapterSummary, RunSummary } from '../core/report.js';
import { findRunDir, listRuns, planRun, startRun, type RunHandle, type RunRequest } from '../core/run-manager.js';
import { STATES } from '../core/states.js';
import { DATA_TYPES, type DataType } from '../model/schemas.js';
import { PROJECT_ROOT, VERSION } from '../version.js';
import { registerDataApi } from './data-api.js';

interface LiveRun {
  id: string;
  request: RunRequest;
  queuedAt: string;
  handle?: RunHandle;
  status: string;
  phase: string;
  adapters: Map<string, AdapterSummary>;
  logs: LogLine[];
  summary?: RunSummary;
  label: string;
  error?: string;
}

const SUPPORTED = new Set(ADAPTERS.flatMap((a) => (a.states === '*' ? [] : a.states)));

export interface ServerOptions {
  config: Config;
  creds: CredentialResolver;
  open?: boolean;
  envFile?: string;
  token?: string;
  quiet?: boolean;
}

export interface BuiltServer {
  app: FastifyInstance;
  token: string;
  url: () => string;
  setPort: (port: number) => void;
}

export async function buildServer(opts: ServerOptions): Promise<BuiltServer> {
  const { config } = opts;
  const keyring = (await loadOsKeyring()) ?? null;
  // A fresh resolver per run/request so credentials set in the UI are picked up immediately.
  const freshCreds = () => new Resolver({ envFile: opts.envFile, keyring });
  // A fixed WS_API_TOKEN (env / .env / OS credential store) lets scripts call the API; otherwise a random per-session token.
  const token = opts.token ?? freshCreds().get(API_TOKEN_KEY) ?? randomBytes(18).toString('base64url');
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const appLog = createLogger({ console: false, filePath: join(config.outputDir, '_logs', `server-${new Date().toISOString().slice(0, 10)}.log`) }).log;
  const limiters = new LimiterRegistry(config);
  const live = new Map<string, LiveRun>();
  const aliases = new Map<string, string>();
  const queue: LiveRun[] = [];
  let port = config.ui.port;
  const subscribers = new Map<string, Set<(event: string, data: unknown) => void>>();

  const publish = (id: string, event: string, data: unknown) => subscribers.get(id)?.forEach((fn) => fn(event, data));
  const resolveId = (id: string) => aliases.get(id) ?? id;
  const running = () => [...live.values()].filter((r) => r.handle && !r.summary).length;

  function startNext(): void {
    while (queue.length && running() < config.ui.maxConcurrentRuns) {
      const r = queue.shift()!;
      try {
        const h = startRun(r.request, { config, adapters: ADAPTERS, creds: freshCreds(), console: false, limiters });
        live.delete(r.id);
        aliases.set(r.id, h.runId);
        const oldId = r.id;
        r.id = h.runId;
        r.handle = h;
        r.status = 'running';
        live.set(h.runId, r);
        for (const a of h.summary.adapters) r.adapters.set(a.id, a);
        subscribers.set(h.runId, subscribers.get(oldId) ?? new Set());
        publish(h.runId, 'run.started', { runId: h.runId });
        h.on('status', (s) => { r.phase = s.phase; publish(h.runId, 'run.status', { status: r.status, phase: s.phase }); });
        h.on('adapter', (a: AdapterSummary) => { r.adapters.set(a.id, a); publish(h.runId, 'adapter.status', a); });
        h.on('log', (l: LogLine) => { r.logs.push(l); if (r.logs.length > 2000) r.logs.shift(); publish(h.runId, 'log', l); });
        h.done.then((s) => {
          r.summary = s;
          r.status = s.status;
          publish(h.runId, 'run.finished', s);
          startNext();
        });
      } catch (e) {
        r.status = 'failed';
        r.error = (e as Error).message;
        publish(r.id, 'run.finished', { status: 'failed', error: r.error });
      }
    }
  }

  // Request protection (specs/03): token + same-origin for every /api call.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const origin = req.headers.origin;
    const allowed = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
    if (origin && !allowed.includes(origin)) return reply.code(403).send({ error: 'cross-origin request rejected' });
    const t = (req.headers['x-ws-token'] as string | undefined) ?? (req.query as Record<string, string>)?.t;
    if (t !== token) return reply.code(401).send({ error: 'missing or invalid token' });
  });

  await app.register(fastifyStatic, { root: join(PROJECT_ROOT, 'web'), prefix: '/' });

  app.get('/api/health', async () => {
    let playwright = false;
    try { const { chromium } = await import('playwright'); playwright = existsSync(chromium.executablePath()); } catch { /* not installed */ }
    return { version: VERSION, playwright, keyring: !!keyring, outputDir: config.outputDir };
  });

  app.get('/api/states', async () => STATES.map((s) => ({ ...s, supported: SUPPORTED.has(s.abbr) })));

  app.get<{ Params: { abbr: string }; Querystring: { q?: string } }>('/api/states/:abbr/counties', async (req, reply) => {
    try {
      const st = resolveState(req.params.abbr);
      const q = (req.query.q ?? '').toLowerCase();
      return countiesInState(st.abbr).filter((c) => !q || c.countyFullName.toLowerCase().includes(q)).map((c) => ({ name: c.countyFullName, fips: c.countyFips, geoid: c.geoid }));
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.get<{ Querystring: { state?: string } }>('/api/sources', async (req) => {
    const st = req.query.state ? resolveState(req.query.state) : undefined;
    return ADAPTERS.filter((a) => !st || a.states === '*' || a.states.includes(st.abbr)).map((a) => ({
      id: a.id, name: a.name, states: a.states, dataTypes: a.dataTypes, strategy: a.strategy, homepage: a.homepage, note: a.summaryNote ?? null,
      credentials: a.credentials.map((c) => ({ required: c.required, ...freshCreds().describe(c.key) })),
    }));
  });

  app.post<{ Body: Partial<RunRequest> & { data?: DataType[] } }>('/api/runs', async (req, reply) => {
    const b = req.body ?? {};
    const request: RunRequest = {
      state: String(b.state ?? ''), county: String(b.county ?? ''),
      dataTypes: (b.dataTypes ?? b.data ?? [...DATA_TYPES]) as DataType[], sources: b.sources?.length ? b.sources : undefined,
      since: b.since || undefined, until: b.until || undefined, maxRecords: b.maxRecords ? Number(b.maxRecords) : undefined,
      noCache: !!b.noCache, headed: !!b.headed,
    };
    try {
      const plan = planRun(request, ADAPTERS);
      const id = `queued-${randomBytes(4).toString('hex')}`;
      const r: LiveRun = { id, request, queuedAt: new Date().toISOString(), status: 'queued', phase: 'queued', adapters: new Map(), logs: [], label: `${plan.county.countyFullName}, ${plan.county.stateAbbr}` };
      live.set(id, r);
      queue.push(r);
      appLog.info({ event: 'ui.run_queued', data: { id, request } }, `queued ${r.label}`);
      startNext();
      return reply.code(202).send({ runId: r.id });
    } catch (e) {
      if (e instanceof InputError) return reply.code(400).send({ error: e.message, suggestions: e.suggestions });
      appLog.error({ event: 'ui.error', data: { error: e } }, (e as Error).message);
      return reply.code(500).send({ error: (e as Error).message });
    }
  });

  function liveView(r: LiveRun) {
    return {
      runId: r.id, label: r.label, status: r.status, phase: r.phase, queuedAt: r.queuedAt, request: r.request,
      adapters: [...r.adapters.values()], summary: r.summary ?? null, error: r.error ?? null, runDir: r.handle?.runDir ?? null,
    };
  }

  app.get('/api/runs', async () => {
    const past = listRuns(config.outputDir).map((s) => ({ runId: s.runId, label: `${s.request.countyFullName}, ${s.request.state}`, status: s.status, startedAt: s.startedAt, totals: s.totals, durationMs: s.durationMs }));
    const current = [...live.values()].filter((r) => !r.summary).map((r) => ({ runId: r.id, label: r.label, status: r.status, startedAt: r.queuedAt, totals: null, durationMs: null }));
    return [...current, ...past.filter((p) => !current.some((c) => c.runId === p.runId))];
  });

  app.get<{ Params: { id: string } }>('/api/runs/:id', async (req, reply) => {
    const id = resolveId(req.params.id);
    const r = live.get(id);
    if (r) return liveView(r);
    const dir = findRunDir(config.outputDir, id);
    if (dir && existsSync(join(dir, 'run-summary.json'))) {
      const s: RunSummary = JSON.parse(readFileSync(join(dir, 'run-summary.json'), 'utf8'));
      return { runId: s.runId, label: `${s.request.countyFullName}, ${s.request.state}`, status: s.status, phase: 'report', adapters: s.adapters, summary: s, runDir: dir, request: s.request };
    }
    return reply.code(404).send({ error: 'run not found' });
  });

  app.post<{ Params: { id: string } }>('/api/runs/:id/cancel', async (req, reply) => {
    const id = resolveId(req.params.id);
    const qi = queue.findIndex((q) => q.id === id);
    if (qi >= 0) {
      const [q] = queue.splice(qi, 1);
      q.status = 'cancelled';
      publish(id, 'run.finished', { status: 'cancelled' });
      return reply.code(202).send({});
    }
    const r = live.get(id);
    if (!r?.handle) return reply.code(404).send({ error: 'run not active' });
    r.handle.cancel();
    return reply.code(202).send({});
  });

  app.get<{ Params: { id: string } }>('/api/runs/:id/events', (req, reply) => {
    const id = resolveId(req.params.id);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const r = live.get(id);
    if (r) {
      send('run.status', { status: r.status, phase: r.phase });
      for (const a of r.adapters.values()) send('adapter.status', a);
      for (const l of r.logs.slice(-300)) send('log', l);
      if (r.summary) send('run.finished', r.summary);
    }
    let set = subscribers.get(id);
    if (!set) subscribers.set(id, (set = new Set()));
    let currentSet = set;
    const fn = (event: string, data: unknown) => {
      send(event, data);
      if (event === 'run.started') {
        // The queued alias now has a real runId; follow it.
        const newSet = subscribers.get((data as { runId: string }).runId);
        if (newSet && newSet !== currentSet) { currentSet.delete(fn); newSet.add(fn); currentSet = newSet; }
      }
    };
    set.add(fn);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.raw.on('close', () => { clearInterval(ping); currentSet.delete(fn); });
  });

  function runDirFor(id: string): string | undefined {
    const rid = resolveId(id);
    return live.get(rid)?.handle?.runDir ?? findRunDir(config.outputDir, rid);
  }

  // A run's own files (log, report, rejected) live in runs/<runId>/; the day's combined data two levels up.
  const listFiles = (dir: string, prefix: string) =>
    readdirSync(dir).filter((f) => !f.startsWith('.') && statSync(join(dir, f)).isFile()).map((f) => ({ path: prefix + f, bytes: statSync(join(dir, f)).size, scope: prefix ? 'day' : 'run' }));

  app.get<{ Params: { id: string } }>('/api/runs/:id/files', async (req, reply) => {
    const dir = runDirFor(req.params.id);
    if (!dir) return reply.code(404).send({ error: 'run not found' });
    const dayDir = dirname(dirname(dir));
    return [...listFiles(dayDir, 'day/'), ...listFiles(dir, '')];
  });

  app.get<{ Params: { id: string; '*': string } }>('/api/runs/:id/files/*', async (req, reply) => {
    const runDir = runDirFor(req.params.id);
    if (!runDir) return reply.code(404).send({ error: 'run not found' });
    const wanted = req.params['*'];
    const dir = wanted.startsWith('day/') ? dirname(dirname(runDir)) : runDir;
    const target = resolve(dir, wanted.replace(/^day\//, ''));
    const rel = relative(dir, target);
    if (rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(target) === resolve(dir) || !existsSync(target) || !statSync(target).isFile()) {
      return reply.code(404).send({ error: 'file not found' });
    }
    const name = rel.split(/[\\/]/).pop()!;
    const type = name.endsWith('.csv') ? 'text/csv' : name.endsWith('.md') ? 'text/markdown; charset=utf-8' : name.endsWith('.json') || name.endsWith('.jsonl') ? 'application/json' : 'application/octet-stream';
    reply.header('content-type', type).header('content-disposition', `attachment; filename="${name}"`);
    return reply.send(createReadStream(target));
  });

  app.get('/api/credentials', async () => {
    const fresh = freshCreds();
    return credentialCatalog().map((c) => ({ adapters: c.adapters, required: c.required, description: c.description, howToObtain: c.howToObtain, ...fresh.describe(c.key) }));
  });

  app.put<{ Params: { key: string }; Body: { value?: string } }>('/api/credentials/:key', async (req, reply) => {
    if (!credentialCatalog().some((c) => c.key === req.params.key)) return reply.code(400).send({ error: 'unknown credential key' });
    const v = req.body?.value?.trim();
    if (!v) return reply.code(400).send({ error: 'empty value' });
    if (!keyring) return reply.code(500).send({ error: `OS credential store unavailable: ${keyringError() ?? ''}` });
    keyring.set(req.params.key, v);
    appLog.info({ event: 'ui.credential_set', data: { key: req.params.key } }, `credential ${req.params.key} stored in OS credential store`);
    return reply.code(204).send();
  });

  app.delete<{ Params: { key: string } }>('/api/credentials/:key', async (req, reply) => {
    keyring?.delete(req.params.key);
    return reply.code(204).send();
  });

  registerDataApi(app, config.outputDir);

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    appLog.error({ event: 'ui.error', data: { error: err } }, err.message);
    reply.code(err.statusCode ?? 500).send({ error: err.message });
  });

  return { app, token, url: () => `http://127.0.0.1:${port}/?t=${token}`, setPort: (p) => { port = p; } };
}

export async function startServer(opts: ServerOptions): Promise<void> {
  const built = await buildServer(opts);
  const { app } = built;
  const address = await app.listen({ host: '127.0.0.1', port: opts.config.ui.port });
  const port = Number(new URL(address).port);
  built.setPort(port);
  const url = built.url();
  if (!opts.quiet) console.log(`water-well-scraper UI running at ${url}\n(listening on 127.0.0.1 only — press Ctrl+C to stop)`);
  if (opts.open) {
    const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '""', url.replace(/&/g, '^&')] : [url];
    spawn(cmd, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  }
}
