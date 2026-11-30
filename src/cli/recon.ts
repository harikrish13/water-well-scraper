import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

interface Seen {
  method: string;
  host: string;
  path: string;
  params: Set<string>;
  status: number;
  contentType: string;
  shape: string;
  sample: string;
  count: number;
}

function shapeOf(body: string, contentType: string): string {
  if (!/json/i.test(contentType) && !/^\s*[[{]/.test(body)) return contentType || 'unknown';
  try {
    const j = JSON.parse(body);
    if (Array.isArray(j)) return `array[${j.length}]`;
    return `object keys: ${Object.keys(j).slice(0, 15).join(', ')}`;
  } catch {
    return contentType;
  }
}

/**
 * Developer tool (specs/02, specs/06): open a headed browser, let the developer use an SPA by hand,
 * record every XHR/fetch, and summarize endpoints so a JSON API behind the SPA can be found.
 */
export async function runRecon(url: string, outDir: string, filter: 'json' | 'all'): Promise<void> {
  const { chromium } = await import('playwright');
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ recordHar: { path: join(out, 'network.har'), content: 'embed' }, viewport: null });
  const seen = new Map<string, Seen>();
  context.on('response', async (res) => {
    const req = res.request();
    if (!['xhr', 'fetch'].includes(req.resourceType())) return;
    const ct = res.headers()['content-type'] ?? '';
    if (filter === 'json' && !/json|javascript|text\/plain/i.test(ct)) return;
    const u = new URL(res.url());
    const key = `${req.method()} ${u.host}${u.pathname}`;
    let body = '';
    try { body = (await res.text()).slice(0, 200_000); } catch { /* streaming / redirect */ }
    const s = seen.get(key) ?? { method: req.method(), host: u.host, path: u.pathname, params: new Set<string>(), status: res.status(), contentType: ct, shape: '', sample: '', count: 0 };
    s.count++;
    for (const k of u.searchParams.keys()) s.params.add(k);
    if (req.postData()) for (const k of new URLSearchParams(req.postData() ?? '').keys()) s.params.add(`(body) ${k}`);
    if (!s.sample && body) { s.sample = body.slice(0, 1500); s.shape = shapeOf(body, ct); }
    seen.set(key, s);
    process.stdout.write(`  ${req.method()} ${u.host}${u.pathname} → ${res.status()}\n`);
  });
  const page = await context.newPage();
  console.log(`Recon: browse ${url}, perform a county search, then close the browser window.\nRecording XHR/fetch traffic${filter === 'json' ? ' (JSON only)' : ''}…`);
  await page.goto(url).catch((e) => console.error(`navigation: ${e.message}`));
  await new Promise<void>((done) => {
    page.on('close', () => done());
    browser.on('disconnected', () => done());
  });
  await context.close().catch(() => undefined);
  await browser.close().catch(() => undefined);

  const byHost = new Map<string, Seen[]>();
  for (const s of seen.values()) byHost.set(s.host, [...(byHost.get(s.host) ?? []), s]);
  const md: string[] = [`# Recon: ${url}`, '', `Recorded ${new Date().toISOString()}. Full traffic: \`network.har\`.`, ''];
  for (const [host, list] of byHost) {
    md.push(`## ${host}`, '');
    for (const s of list.sort((a, b) => b.count - a.count)) {
      md.push(`### ${s.method} ${s.path}`, `- calls: ${s.count}, status: ${s.status}, content-type: ${s.contentType}`, `- params: ${[...s.params].join(', ') || '—'}`, `- response: ${s.shape}`);
      if (s.sample) md.push('', '```', s.sample, '```');
      md.push('');
    }
  }
  if (!seen.size) md.push('_No XHR/fetch requests were recorded._');
  writeFileSync(join(out, 'endpoints.md'), md.join('\n'));
  console.log(`\nWrote ${join(out, 'endpoints.md')} (${seen.size} endpoints) and network.har`);
}
