import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { PROJECT_ROOT, VERSION } from '../version.js';

const RateLimit = z.object({
  requestsPerSecond: z.number().positive(),
  maxConcurrent: z.number().int().positive(),
});

export const ConfigSchema = z.object({
  outputDir: z.string().default('./output'),
  cacheDir: z.string().default('./cache'),
  cacheTtlHours: z.number().nonnegative().default(24),
  contactEmail: z.string().default(''),
  maxConcurrentAdapters: z.number().int().positive().default(3),
  defaultRateLimit: RateLimit.default({ requestsPerSecond: 1, maxConcurrent: 2 }),
  rateLimits: z.record(z.string(), RateLimit).default({}),
  browser: z
    .object({
      headless: z.boolean().default(true),
      blockResources: z.array(z.string()).default(['image', 'font', 'media']),
      navigationTimeoutMs: z.number().default(60000),
    })
    .default({ headless: true, blockResources: ['image', 'font', 'media'], navigationTimeoutMs: 60000 }),
  includePersonalNames: z.boolean().default(false),
  csv: z.object({ bom: z.boolean().default(true) }).default({ bom: true }),
  ui: z
    .object({ port: z.number().int().default(4300), maxConcurrentRuns: z.number().int().positive().default(1) })
    .default({ port: 4300, maxConcurrentRuns: 1 }),
  logLevel: z.string().default('info'),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Folder for per-user files (config, .env): %APPDATA%\water-well-scraper or ~/.config/water-well-scraper. */
export function userConfigDir(): string {
  if (process.platform === 'win32' && process.env.APPDATA) return join(process.env.APPDATA, 'water-well-scraper');
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'water-well-scraper');
}

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`Invalid JSON in config file ${path}: ${(e as Error).message}`);
  }
}

function deepMerge(a: any, b: any): any {
  if (b === undefined) return a;
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out: any = { ...a };
    for (const k of Object.keys(b)) out[k] = deepMerge(a[k], b[k]);
    return out;
  }
  return b;
}

/** WS_CONFIG_OUTPUT_DIR=... style overrides for top-level scalar keys. */
function envOverrides(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const map: Record<string, string> = {
    WS_CONFIG_OUTPUT_DIR: 'outputDir',
    WS_CONFIG_CACHE_DIR: 'cacheDir',
    WS_CONFIG_CONTACT_EMAIL: 'contactEmail',
    WS_CONFIG_LOG_LEVEL: 'logLevel',
  };
  for (const [env, key] of Object.entries(map)) if (process.env[env]) out[key] = process.env[env];
  if (process.env.WS_CONFIG_CACHE_TTL_HOURS) out.cacheTtlHours = Number(process.env.WS_CONFIG_CACHE_TTL_HOURS);
  return out;
}

/**
 * Merge order (later wins): defaults → project well-scraper.config.json → user config.json →
 * WS_CONFIG_* env → --config file → explicit overrides (CLI flags).
 */
export function loadConfig(opts: { configPath?: string; overrides?: Record<string, unknown>; cwd?: string } = {}): Config {
  const cwd = opts.cwd ?? process.cwd();
  let merged: any = {};
  const projectFile = existsSync(join(cwd, 'well-scraper.config.json'))
    ? join(cwd, 'well-scraper.config.json')
    : join(PROJECT_ROOT, 'well-scraper.config.json');
  merged = deepMerge(merged, readJson(projectFile));
  merged = deepMerge(merged, readJson(join(userConfigDir(), 'config.json')));
  merged = deepMerge(merged, envOverrides());
  if (opts.configPath) merged = deepMerge(merged, readJson(resolve(cwd, opts.configPath)));
  merged = deepMerge(merged, opts.overrides ?? {});
  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`Invalid config at "${issue.path.join('.')}": ${issue.message}`);
  }
  const cfg = parsed.data;
  // Relative dirs are relative to the project root when the cwd has no config of its own.
  const base = existsSync(join(cwd, 'well-scraper.config.json')) ? cwd : PROJECT_ROOT;
  cfg.outputDir = resolve(base, cfg.outputDir);
  cfg.cacheDir = resolve(base, cfg.cacheDir);
  return cfg;
}

/** The User-Agent: a contact is added only when the user set contactEmail on purpose (see specs/11). */
export function userAgent(cfg: Config): string {
  return cfg.contactEmail ? `water-well-scraper/${VERSION} (+mailto:${cfg.contactEmail})` : `water-well-scraper/${VERSION}`;
}
