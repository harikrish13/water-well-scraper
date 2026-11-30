import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactUrl, scrub } from './redaction.js';

/**
 * Saves raw source responses under raw/<adapter>/ so a run can be re-normalized later.
 * Large statewide downloads are not copied: request-index.jsonl records the URL, the shared
 * cache path, and the fetch time instead (specs/09).
 */
export class RawStore {
  readonly dir: string;
  private seq = 0;

  constructor(runDir: string, private adapterId: string) {
    this.dir = join(runDir, 'raw', adapterId);
    mkdirSync(this.dir, { recursive: true });
  }

  private index(entry: Record<string, unknown>): void {
    appendFileSync(join(this.dir, 'request-index.jsonl'), JSON.stringify(entry) + '\n');
  }

  private ref(name: string): string {
    return `raw/${this.adapterId}/${name}`;
  }

  nextName(prefix: string, ext: string): string {
    return `${prefix}-${String(++this.seq).padStart(4, '0')}.${ext}`;
  }

  saveText(name: string, text: string, meta: { url?: string; status?: number; fetchedAt?: string } = {}): string {
    writeFileSync(join(this.dir, name), scrub(text));
    this.index({ file: name, url: meta.url ? redactUrl(meta.url) : undefined, status: meta.status, fetched_at: meta.fetchedAt ?? new Date().toISOString() });
    return this.ref(name);
  }

  saveJson(name: string, obj: unknown, meta: { url?: string; status?: number; fetchedAt?: string } = {}): string {
    return this.saveText(name, JSON.stringify(obj), meta);
  }

  saveBuffer(name: string, buf: Buffer, meta: { url?: string; fetchedAt?: string } = {}): string {
    writeFileSync(join(this.dir, name), buf);
    this.index({ file: name, url: meta.url ? redactUrl(meta.url) : undefined, fetched_at: meta.fetchedAt ?? new Date().toISOString() });
    return this.ref(name);
  }

  /** Path inside the raw folder for a file the adapter streams itself. */
  pathFor(name: string): string {
    return join(this.dir, name);
  }

  /** Record a shared-cache download without copying it. Returns the rawRef prefix for rows in it. */
  linkDownload(url: string, cachePath: string, fetchedAt: string, bytes: number): string {
    this.index({ download: true, url: redactUrl(url), cache_path: cachePath, fetched_at: fetchedAt, bytes });
    return `cache:${cachePath.split(/[\\/]/).pop()}`;
  }
}
