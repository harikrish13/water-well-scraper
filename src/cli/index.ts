#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command, Option } from 'commander';
import { ADAPTERS, credentialCatalog, getAdapter } from '../adapters/registry.js';
import { loadConfig, userAgent, type Config } from '../core/config.js';
import { CredentialResolver, keyringError, loadOsKeyring } from '../core/credentials.js';
import { InputError } from '../core/errors.js';
import { countiesInState, resolveState } from '../core/geography.js';
import { renderConsoleSummary, type RunSummary } from '../core/report.js';
import { findRunDir, listRuns, planRun, startRun, type RunHandle, type RunRequest } from '../core/run-manager.js';
import { standaloneContext } from '../core/standalone.js';
import { STATES } from '../core/states.js';
import { formatInt } from '../core/util.js';
import { DATA_TYPES, type DataType } from '../model/schemas.js';
import { VERSION } from '../version.js';

const program = new Command();
program
  .name('well-scraper')
  .description('Collect public water well data (wells, water levels, water quality) for a US state + county.')
  .version(VERSION)
  .option('--config <path>', 'extra config file (merged last, before flags)')
  .option('--env-file <path>', 'alternate .env file')
  .option('--log-level <level>', 'console log level (trace|debug|info|warn|error)', 'info')
  .option('--json', 'machine output: final result as JSON on stdout, logs on stderr')
  .option('--no-color', 'plain console output');

function globals() {
  const o = program.opts<{ config?: string; envFile?: string; logLevel: string; json?: boolean; color: boolean }>();
  if (!o.color) process.env.NO_COLOR = '1';
  return o;
}

function cfg(overrides: Record<string, unknown> = {}): Config {
  return loadConfig({ configPath: globals().config, overrides });
}

async function credResolver(): Promise<CredentialResolver> {
  return new CredentialResolver({ envFile: globals().envFile, keyring: (await loadOsKeyring()) ?? null });
}

const isTty = () => !!process.stdin.isTTY && !globals().json;

function fail(e: unknown): never {
  if (e instanceof InputError) {
    console.error(`Error: ${e.message}`);
    if (e.suggestions.length) console.error(`Did you mean: ${e.suggestions.join(', ')}?`);
    process.exit(3);
  }
  console.error(`Error: ${(e as Error).message}`);
  process.exit(2);
}

const EXIT: Record<string, number> = { success: 0, partial: 1, failed: 2, cancelled: 130 };

function list(v: string, prev: string[] = []): string[] {
  return [...prev, ...v.split(',').map((s) => s.trim()).filter(Boolean)];
}

// ─────────────────────────── scrape ───────────────────────────
program
  .command('scrape')
  .description('Collect well data for one state + county (repeat --county for several)')
  .option('--state <state>', 'state name, abbreviation, or FIPS (e.g. Texas, TX, 48)')
  .option('--county <county>', 'county name or FIPS; repeatable', (v: string, p: string[] = []) => [...p, v])
  .option('--data <list>', 'data types: wells,levels,quality', list)
  .option('--sources <list>', 'adapter IDs to include; prefix with - to exclude', list)
  .option('--since <date>', 'only levels/quality on or after YYYY-MM-DD')
  .option('--until <date>', 'only levels/quality on or before YYYY-MM-DD')
  .option('--out <dir>', 'output root folder')
  .addOption(new Option('--max-records <n>', 'per-source cap for each data type (testing)').argParser((v) => parseInt(v, 10)))
  .option('--no-cache', 'bypass the HTTP cache for reads')
  .option('--headed', 'show the browser window for browser-based sources')
  .option('--trace', 'keep Playwright traces for browser sources even on success')
  .option('--resume <runId>', 'resume an interrupted run')
  .option('--dry-run', 'resolve, plan and check credentials only')
  .action(async (o) => {
    const g = globals();
    try {
      const config = cfg(o.out ? { outputDir: o.out } : {});
      const creds = await credResolver();
      let state: string | undefined = o.state;
      let counties: string[] = o.county ?? [];
      if (o.resume) {
        const dir = findRunDir(config.outputDir, o.resume);
        if (!dir) throw new InputError(`Run ${o.resume} not found under ${config.outputDir}`);
        const st = JSON.parse(readFileSync(join(dir, 'work', 'state.json'), 'utf8'));
        state = st.request.state;
        counties = [st.request.county];
      }
      if (!state || !counties.length) {
        if (!isTty()) throw new InputError('--state and --county are required when not running interactively');
        const { search } = await import('@inquirer/prompts');
        if (!state) {
          state = await search({
            message: 'State',
            source: (term) => STATES.filter((s) => !term || `${s.name} ${s.abbr}`.toLowerCase().includes(term.toLowerCase())).map((s) => ({ name: `${s.name} (${s.abbr})`, value: s.abbr })),
          });
        }
        const st = resolveState(state!);
        const pool = countiesInState(st.abbr);
        const c = await search({
          message: 'County',
          source: (term) => pool.filter((x) => !term || x.countyFullName.toLowerCase().includes(term.toLowerCase())).slice(0, 30).map((x) => ({ name: x.countyFullName, value: x.countyFips })),
        });
        counties = [c];
      }
      const dataTypes = (o.data as string[] | undefined)?.map((d) => (d === 'level' ? 'levels' : d === 'well' ? 'wells' : d)) as DataType[] | undefined;
      for (const d of dataTypes ?? []) if (!(DATA_TYPES as readonly string[]).includes(d)) throw new InputError(`Unknown data type "${d}"`, [...DATA_TYPES]);

      let worst = 0;
      for (const county of counties) {
        const req: RunRequest = {
          state: state!, county, dataTypes, sources: o.sources, since: o.since, until: o.until, maxRecords: o.maxRecords,
          noCache: o.cache === false, headed: o.headed, trace: o.trace, resume: o.resume,
        };
        let plan;
        try {
          plan = planRun(req, ADAPTERS);
        } catch (e) {
          if (e instanceof InputError && e.suggestions.length > 1 && isTty() && /ambiguous/.test(e.message)) {
            const { select } = await import('@inquirer/prompts');
            req.county = await select({ message: e.message + ' — pick one', choices: e.suggestions.map((s) => ({ name: s, value: s })) });
            plan = planRun(req, ADAPTERS);
          } else throw e;
        }

        if (o.dryRun) {
          const rows = plan.planned.map((a) => ({
            source: a.id, strategy: a.strategy, data: a.dataTypes.filter((t) => plan!.dataTypes.includes(t)).join(','),
            credentials: a.credentials.map((c) => { const d = creds.describe(c.key); return `${c.key}${c.required ? '*' : ''}=${d.origin ?? 'missing'}`; }).join(' ') || '—',
          }));
          if (g.json) console.log(JSON.stringify({ county: plan.county, planned: rows, excluded: plan.excluded }, null, 2));
          else {
            console.log(`Plan for ${plan.county.countyFullName}, ${plan.county.stateName} (GEOID ${plan.county.geoid}) — ${plan.dataTypes.join(', ')}`);
            console.table(rows);
            if (plan.excluded.length) console.log('Not used: ' + plan.excluded.map((x) => `${x.id} (${x.reason})`).join('; '));
          }
          continue;
        }

        // Interactive prompt for required credentials that are missing (CLI + TTY only, specs/07).
        if (isTty()) {
          for (const a of plan.planned) for (const c of a.credentials) {
            if (c.required && !creds.describe(c.key).configured) {
              const { password, confirm } = await import('@inquirer/prompts');
              const v = await password({ message: `${c.key} (${c.description}) — ${c.howToObtain}`, mask: '*' });
              if (v) {
                creds.setPrompted(c.key, v);
                if (await confirm({ message: 'Save to the OS credential store?', default: false })) (await loadOsKeyring())?.set(c.key, v);
              }
            }
          }
        }

        const handle: RunHandle = startRun(req, { config, adapters: ADAPTERS, creds, console: g.logLevel, consoleToStderr: !!g.json });
        let sigints = 0;
        const onSig = () => {
          if (++sigints >= 2) process.exit(130);
          console.error('\nCancelling… (press Ctrl+C again to exit immediately)');
          handle.cancel();
        };
        process.on('SIGINT', onSig);
        const summary: RunSummary = await handle.done;
        process.off('SIGINT', onSig);
        if (g.json) console.log(JSON.stringify(summary, null, 2));
        else {
          console.log('\n' + renderConsoleSummary(summary));
          if (summary.warnings.length) console.log('\nWarnings:\n' + summary.warnings.map((w) => `  - ${w}`).join('\n'));
          const problems = summary.adapters.filter((a) => a.error);
          if (problems.length) console.log('\nProblems:\n' + problems.map((a) => `  - ${a.id}: ${a.error!.message}`).join('\n'));
          console.log(
            `\nData for ${summary.day}: ${summary.outputDir}` +
              `\n  day totals: wells ${formatInt(summary.dayTotals.wells)}, levels ${formatInt(summary.dayTotals.levels)}, quality ${formatInt(summary.dayTotals.quality)} (day-summary.md)` +
              `\nThis run's report: ${join(summary.runDir, 'run-summary.md')}`,
          );
        }
        let code = EXIT[summary.status] ?? 2;
        if (summary.adapters.length && summary.adapters.every((a) => a.status === 'skipped_missing_credentials')) code = 4;
        worst = Math.max(worst, code);
      }
      process.exit(worst);
    } catch (e) {
      fail(e);
    }
  });

// ─────────────────────────── counties ───────────────────────────
program
  .command('counties')
  .description('List counties (with FIPS) for a state')
  .requiredOption('--state <state>')
  .option('--search <text>', 'filter by name')
  .action((o) => {
    try {
      const st = resolveState(o.state);
      const rows = countiesInState(st.abbr).filter((c) => !o.search || c.countyFullName.toLowerCase().includes(String(o.search).toLowerCase()));
      if (globals().json) return console.log(JSON.stringify(rows.map(({ countyFullName, countyFips, geoid }) => ({ name: countyFullName, fips: countyFips, geoid })), null, 2));
      for (const c of rows) console.log(`${c.countyFips}  ${c.geoid}  ${c.countyFullName}`);
      console.log(`${rows.length} counties in ${st.name}`);
    } catch (e) {
      fail(e);
    }
  });

// ─────────────────────────── sources ───────────────────────────
const sources = program.command('sources').description('List and inspect data sources');
sources
  .command('list')
  .option('--state <state>')
  .option('--data <type>')
  .action(async (o) => {
    try {
      const creds = await credResolver();
      const st = o.state ? resolveState(o.state) : undefined;
      const rows = ADAPTERS.filter((a) => !st || a.states === '*' || a.states.includes(st.abbr))
        .filter((a) => !o.data || a.dataTypes.includes(o.data))
        .map((a) => ({
          id: a.id, states: a.states === '*' ? 'all' : a.states.join(','), data: a.dataTypes.join(','), strategy: a.strategy,
          credentials: a.credentials.map((c) => `${c.key}${c.required ? '*' : ''}: ${creds.describe(c.key).origin ?? 'not set'}`).join('; ') || '—',
        }));
      if (globals().json) console.log(JSON.stringify(rows, null, 2));
      else console.table(rows);
    } catch (e) {
      fail(e);
    }
  });
sources
  .command('info <adapterId>')
  .action((id) => {
    const a = getAdapter(id);
    if (!a) fail(new InputError(`Unknown source ${id}`, ADAPTERS.map((x) => x.id)));
    console.log(`${a!.name} (${a!.id} v${a!.version})\n  strategy: ${a!.strategy}\n  states: ${a!.states === '*' ? 'all' : (a!.states as string[]).join(', ')}\n  data: ${a!.dataTypes.join(', ')}\n  homepage: ${a!.homepage}\n  spec: ${a!.specPath}\n  hosts: ${a!.hosts.join(', ')}\n  credentials: ${a!.credentials.map((c) => `${c.key} (${c.required ? 'required' : 'optional'}) — ${c.howToObtain}`).join('; ') || 'none'}${a!.summaryNote ? `\n  note: ${a!.summaryNote}` : ''}`);
  });

// ─────────────────────────── creds ───────────────────────────
const credsCmd = program.command('creds').description('Manage credentials (values are never printed)');
credsCmd.command('list').action(async () => {
  const creds = await credResolver();
  const rows = credentialCatalog().map((c) => {
    const d = creds.describe(c.key);
    return { key: c.key, required: c.required, configured: d.configured, origin: d.origin ?? '—', adapters: c.adapters.join(', ') };
  });
  if (globals().json) console.log(JSON.stringify(rows, null, 2));
  else {
    console.table(rows);
    for (const c of credentialCatalog()) if (!creds.describe(c.key).configured) console.log(`  ${c.key}: ${c.howToObtain}`);
  }
});
credsCmd.command('set <key>').description('store a value in the OS credential store (hidden prompt, or stdin when piped)').action(async (key) => {
  const known = credentialCatalog().map((c) => c.key);
  if (!known.includes(key)) fail(new InputError(`Unknown credential key ${key}`, known));
  const kr = await loadOsKeyring();
  if (!kr) fail(new Error(`OS credential store unavailable: ${keyringError() ?? 'unknown error'}`));
  let value: string;
  if (process.stdin.isTTY) {
    const { password } = await import('@inquirer/prompts');
    value = await password({ message: `Value for ${key}`, mask: '*' });
  } else {
    value = (await new Promise<string>((res) => { let s = ''; process.stdin.on('data', (d) => (s += d)); process.stdin.on('end', () => res(s)); })).trim();
  }
  if (!value) fail(new InputError('Empty value; nothing stored'));
  kr!.set(key, value);
  console.log(`Stored ${key} in the OS credential store.`);
});
credsCmd.command('delete <key>').action(async (key) => {
  const kr = await loadOsKeyring();
  const ok = kr?.delete(key);
  console.log(ok ? `Deleted ${key} from the OS credential store.` : `${key} was not in the OS credential store.`);
  const d = (await credResolver()).describe(key);
  if (d.configured) console.log(`Note: ${key} is still set via ${d.origin}.`);
});
credsCmd.command('test [adapterId]').description("check sources accept the configured credentials").action(async (id) => {
  const config = cfg();
  const creds = await credResolver();
  const targets = id ? [getAdapter(id)].filter(Boolean) : ADAPTERS.filter((a) => a.credentials.length);
  if (!targets.length) fail(new InputError(`Unknown source ${id}`));
  let bad = 0;
  for (const a of targets) {
    try {
      await a!.healthCheck(standaloneContext(a!, config, creds));
      console.log(`✔ ${a!.id}: OK (${a!.credentials.map((c) => `${c.key}=${creds.describe(c.key).origin ?? 'not set'}`).join(', ')})`);
    } catch (e) {
      bad++;
      console.log(`✖ ${a!.id}: ${(e as Error).message}`);
    }
  }
  process.exit(bad ? 1 : 0);
});

// ─────────────────────────── runs ───────────────────────────
const runs = program.command('runs').description('Browse past runs');
runs
  .command('list')
  .option('--state <state>')
  .option('--county <county>')
  .option('--limit <n>', 'max rows', '20')
  .action((o) => {
    const config = cfg();
    let all = listRuns(config.outputDir);
    if (o.state) { const st = resolveState(o.state); all = all.filter((r) => r.request.state === st.abbr); }
    if (o.county) all = all.filter((r) => r.request.county.toLowerCase() === String(o.county).toLowerCase() || r.request.geoid.endsWith(o.county));
    all = all.slice(0, Number(o.limit));
    if (globals().json) return console.log(JSON.stringify(all.map((r) => ({ runId: r.runId, status: r.status, county: r.request.countyFullName, state: r.request.state, totals: r.totals, startedAt: r.startedAt })), null, 2));
    console.table(all.map((r) => ({ runId: r.runId, status: r.status, county: `${r.request.countyFullName}, ${r.request.state}`, wells: formatInt(r.totals.wells), levels: formatInt(r.totals.levels), quality: formatInt(r.totals.quality), started: r.startedAt.slice(0, 16) })));
  });
runs.command('show <runId>').action((id) => {
  const dir = findRunDir(cfg().outputDir, id);
  if (!dir || !existsSync(join(dir, 'run-summary.md'))) fail(new InputError(`Run ${id} not found`));
  console.log(readFileSync(join(dir!, 'run-summary.md'), 'utf8'));
});
runs.command('open <runId>').action((id) => {
  const dir = findRunDir(cfg().outputDir, id);
  if (!dir) fail(new InputError(`Run ${id} not found`));
  const cmd = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(cmd, [dir!], { detached: true, stdio: 'ignore' }).unref();
  console.log(dir);
});

// ─────────────────────────── ui ───────────────────────────
program
  .command('ui')
  .description('Start the local web UI (127.0.0.1 only)')
  .option('--port <port>', 'port', (v) => parseInt(v, 10))
  .option('--no-open', 'do not open the browser')
  .action(async (o) => {
    const { startServer } = await import('../server/index.js');
    const config = cfg(o.port ? { ui: { ...cfg().ui, port: o.port } } : {});
    await startServer({ config, creds: await credResolver(), open: o.open !== false, envFile: globals().envFile });
  });

// ─────────────────────────── recon ───────────────────────────
program
  .command('recon')
  .description('Developer tool: record the network traffic of an SPA to find its JSON API')
  .requiredOption('--url <url>')
  .option('--out <dir>', 'output folder', './recon/latest')
  .addOption(new Option('--filter <kind>', 'json|all').choices(['json', 'all']).default('json'))
  .action(async (o) => {
    const { runRecon } = await import('./recon.js');
    await runRecon(o.url, o.out, o.filter);
  });

// ─────────────────────────── doctor ───────────────────────────
program
  .command('doctor')
  .description('Check the environment, credentials and source reachability')
  .option('--offline', 'skip network checks')
  .action(async (o) => {
    const checks: { item: string; result: 'pass' | 'warn' | 'fail'; detail: string }[] = [];
    const add = (item: string, result: 'pass' | 'warn' | 'fail', detail = '') => {
      checks.push({ item, result, detail });
      if (!globals().json) console.log(`${result === 'pass' ? '✔' : result === 'warn' ? '!' : '✖'} ${item}${detail ? ` — ${detail}` : ''}`);
    };
    const major = Number(process.versions.node.split('.')[0]);
    add('Node.js version', major >= 22 ? 'pass' : 'fail', process.versions.node);
    let config: Config | undefined;
    try { config = cfg(); add('Config valid', 'pass'); } catch (e) { add('Config valid', 'fail', (e as Error).message); }
    if (config) {
      add('contactEmail set (identifies the tool to source sites)', config.contactEmail ? 'pass' : 'warn', config.contactEmail ? userAgent(config) : 'optional: set "contactEmail" in well-scraper.config.json');
      for (const [name, dir] of [['Output dir writable', config.outputDir], ['Cache dir writable', config.cacheDir]] as const) {
        try { mkdirSync(dir, { recursive: true }); accessSync(dir, constants.W_OK); add(name, 'pass', dir); } catch (e) { add(name, 'fail', (e as Error).message); }
      }
    }
    try {
      const { chromium } = await import('playwright');
      add('Playwright Chromium installed', existsSync(chromium.executablePath()) ? 'pass' : 'fail', existsSync(chromium.executablePath()) ? '' : 'run: npx playwright install chromium');
    } catch (e) { add('Playwright Chromium installed', 'fail', (e as Error).message); }
    const kr = await loadOsKeyring();
    add('OS credential store reachable', kr ? 'pass' : 'warn', kr ? '' : keyringError() ?? '');
    if (existsSync('.env') && existsSync('.git')) {
      const gi = existsSync('.gitignore') ? readFileSync('.gitignore', 'utf8') : '';
      add('.env is git-ignored', /^\.env$/m.test(gi) ? 'pass' : 'warn', /^\.env$/m.test(gi) ? '' : 'add .env to .gitignore');
    }
    const creds = await credResolver();
    for (const c of credentialCatalog()) {
      const d = creds.describe(c.key);
      add(`Credential ${c.key}`, d.configured ? 'pass' : c.required ? 'fail' : 'warn', d.configured ? `from ${d.origin}` : `${c.required ? 'required' : 'optional'} — ${c.howToObtain}`);
    }
    if (config && !o.offline) {
      await Promise.all(
        ADAPTERS.map(async (a) => {
          try {
            await Promise.race([a.healthCheck(standaloneContext(a, config!, creds)), new Promise((_, r) => setTimeout(() => r(new Error('timed out')), 45_000))]);
            add(`Source ${a.id} reachable`, 'pass');
          } catch (e) {
            add(`Source ${a.id} reachable`, 'warn', (e as Error).message.slice(0, 160));
          }
        }),
      );
    }
    if (globals().json) console.log(JSON.stringify(checks, null, 2));
    process.exit(checks.some((c) => c.result === 'fail') ? 1 : 0);
  });

program.parseAsync(process.argv).catch(fail);
