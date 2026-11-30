import type { DataType } from '../model/schemas.js';
import { formatDuration, formatInt } from './util.js';

export type AdapterStatus =
  | 'pending' | 'running' | 'succeeded' | 'failed' | 'blocked'
  | 'skipped_missing_credentials' | 'skipped_unreachable' | 'skipped_robots' | 'cancelled';

export type RunStatus = 'running' | 'success' | 'partial' | 'failed' | 'cancelled';

export interface AdapterSummary {
  id: string;
  name: string;
  version: string;
  strategy: string;
  status: AdapterStatus;
  phase?: string;
  durationMs: number;
  requests: number;
  cachedRequests: number;
  retries: number;
  counts: Record<DataType, number>;
  dataTypes: DataType[];
  rejected: { total: number; topReasons: [string, number][] };
  warnings: Record<string, number>;
  error: { name: string; message: string; trace?: string; screenshot?: string } | null;
  note?: string;
}

export interface RunSummary {
  runId: string;
  toolVersion: string;
  schemaVersion: string;
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
  request: {
    state: string;
    stateName: string;
    county: string;
    countyFullName: string;
    geoid: string;
    dataTypes: DataType[];
    since: string | null;
    until: string | null;
    sources: string[] | null;
    maxRecords: number | null;
  };
  /** Local day the run belongs to (YYYY-MM-DD). */
  day: string;
  /** The day folder: output/<day>/<ST>/<county>/ (combined data for the day). */
  outputDir: string;
  /** This run's own folder: <day folder>/runs/<runId>/ (log, report, raw, rejected). */
  runDir: string;
  adapters: AdapterSummary[];
  /** Records collected by this run. */
  totals: Record<DataType, number> & { rejected: number };
  /** Records in the day's dataset after this run was merged in. */
  dayTotals: Record<DataType, number>;
  duplicates: { idLinks: number; spatialLinks: number };
  credentials: { key: string; origin: string | null; required: boolean; adapters: string[] }[];
  files: { path: string; rows: number; bytes: number; sha256: string }[];
  warnings: string[];
  notes: string[];
  attribution: string[];
}

const STATUS_ICON: Record<string, string> = {
  succeeded: '✅ succeeded', failed: '❌ failed', blocked: '⛔ blocked', cancelled: '⏹ cancelled',
  skipped_missing_credentials: '⏭ skipped (credential)', skipped_unreachable: '⏭ skipped (unreachable)',
  skipped_robots: '⏭ skipped (robots.txt)', running: '… running', pending: '… pending',
};

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

const ORIGIN_TEXT: Record<string, string> = {
  env: 'environment variable', 'project-env': 'project .env', 'user-env': 'user .env', keyring: 'OS credential store', prompt: 'interactive prompt',
};

export function renderSummaryMarkdown(s: RunSummary): string {
  const cell = (a: AdapterSummary, t: DataType) => (a.dataTypes.includes(t) && s.request.dataTypes.includes(t) ? formatInt(a.counts[t]) : '—');
  const lines: string[] = [];
  lines.push(`# Well scrape — ${s.request.countyFullName}, ${s.request.state} (${s.request.geoid})`, '');
  lines.push(`**Status:** ${s.status.toUpperCase()} · **Run:** ${s.runId} · **Duration:** ${formatDuration(s.durationMs)}`);
  const range = s.request.since || s.request.until ? `${s.request.since ?? '…'} to ${s.request.until ?? '…'}` : 'all dates';
  lines.push(`**Requested:** ${s.request.dataTypes.join(', ')} · ${range}${s.request.maxRecords ? ` · max ${s.request.maxRecords} records per type per source` : ''}`, '');
  lines.push('| Source | Method | Status | Wells | Levels | Quality | Rejected | Requests | Time |', '|---|---|---|---:|---:|---:|---:|---:|---:|');
  for (const a of s.adapters) {
    lines.push(`| ${a.id} | ${a.strategy} | ${STATUS_ICON[a.status] ?? a.status} | ${cell(a, 'wells')} | ${cell(a, 'levels')} | ${cell(a, 'quality')} | ${formatInt(a.rejected.total)} | ${formatInt(a.requests)}${a.cachedRequests ? ` (+${formatInt(a.cachedRequests)} cached)` : ''} | ${formatDuration(a.durationMs)} |`);
  }
  lines.push(`| **Total (this run)** | | | **${formatInt(s.totals.wells)}** | **${formatInt(s.totals.levels)}** | **${formatInt(s.totals.quality)}** | **${formatInt(s.totals.rejected)}** | | |`, '');
  if (s.dayTotals) {
    lines.push(`**${s.day} dataset after this run:** ${formatInt(s.dayTotals.wells)} wells · ${formatInt(s.dayTotals.levels)} levels · ${formatInt(s.dayTotals.quality)} quality results (in \`${s.outputDir}\`)`, '');
  }

  const problems = s.adapters.filter((a) => a.error || a.status.startsWith('skipped') || a.status === 'blocked');
  if (problems.length) {
    lines.push('## Problems');
    for (const a of problems) {
      const what = a.error ? `${a.error.name}: ${a.error.message}` : a.status;
      const extra = [a.error?.trace && `trace: ${a.error.trace}`, a.error?.screenshot && `screenshot: ${a.error.screenshot}`].filter(Boolean).join(', ');
      lines.push(`- **${a.id}** ${a.status}: ${what}${extra ? ` (${extra})` : ''}`);
    }
    lines.push('');
  }
  if (s.warnings.length) {
    lines.push('## Warnings', ...s.warnings.map((w) => `- ${w}`), '');
  }
  for (const a of s.adapters) {
    if (a.rejected.total) {
      lines.push(`### Rejected records — ${a.id}`, ...a.rejected.topReasons.map(([r, n]) => `- ${r}: ${formatInt(n)}`), '');
    }
  }
  if (s.notes.length) lines.push('## Notes', ...s.notes.map((n) => `- ${n}`), '');
  const used = s.credentials.filter((c) => c.origin);
  lines.push('## Credentials used');
  lines.push(used.length ? used.map((c) => `- ${c.key} (from ${ORIGIN_TEXT[c.origin!] ?? c.origin})`).join('\n') : '- none');
  const missingOptional = s.credentials.filter((c) => !c.origin && !c.required);
  if (missingOptional.length) lines.push(...missingOptional.map((c) => `- ${c.key} not set (optional — ${c.adapters.join(', ')} ran without it)`));
  lines.push('');
  if (s.files.length) {
    lines.push('## Day files (combined)', '| File | Rows | Size |', '|---|---:|---:|');
    for (const f of s.files) lines.push(`| ${f.path} | ${formatInt(f.rows)} | ${fmtBytes(f.bytes)} |`);
    lines.push('');
  }
  if (s.attribution.length) lines.push('## Data sources & attribution', ...s.attribution.map((a) => `- ${a}`), '');
  lines.push('_raw/ holds the source data exactly as published (it may include owner names and addresses) — treat it as sensitive._', '');
  return lines.join('\n');
}

/** Compact table for the console. */
export function renderConsoleSummary(s: RunSummary): string {
  const rows = s.adapters.map((a) => [`${a.id} (${a.strategy})`, a.status, String(a.counts.wells), String(a.counts.levels), String(a.counts.quality), formatDuration(a.durationMs)]);
  const head = ['source', 'status', 'wells', 'levels', 'quality', 'time'];
  const all = [head, ...rows, ['TOTAL', s.status, String(s.totals.wells), String(s.totals.levels), String(s.totals.quality), formatDuration(s.durationMs)]];
  const widths = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  const fmt = (r: string[]) => r.map((c, i) => (i >= 2 && i <= 4 ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join('  ');
  return [fmt(head), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(fmt), widths.map((w) => '-'.repeat(w)).join('  '), fmt(all[all.length - 1])].join('\n');
}
