import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { parse as parseCsv } from 'csv-parse';
import yauzl from 'yauzl';

function openZip(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) =>
    yauzl.open(path, { lazyEntries: true, autoClose: false }, (err, zip) => (err ? reject(err) : resolve(zip!))),
  );
}

export async function listZipEntries(path: string): Promise<{ name: string; size: number }[]> {
  const zip = await openZip(path);
  const out: { name: string; size: number }[] = [];
  await new Promise<void>((resolve, reject) => {
    zip.on('entry', (e: yauzl.Entry) => { out.push({ name: e.fileName, size: e.uncompressedSize }); zip.readEntry(); });
    zip.on('end', resolve);
    zip.on('error', reject);
    zip.readEntry();
  });
  zip.close();
  return out;
}

/** Open one entry (matched by exact path or by suffix, e.g. "/WellMain.txt") as a stream. */
export async function openZipEntry(path: string, match: string | ((name: string) => boolean)): Promise<{ stream: Readable; name: string; close: () => void } | undefined> {
  const zip = await openZip(path);
  const test = typeof match === 'string' ? (n: string) => n === match || n.endsWith('/' + match) || n.endsWith(match) : match;
  const entry = await new Promise<yauzl.Entry | undefined>((resolve, reject) => {
    zip.on('entry', (e: yauzl.Entry) => (test(e.fileName) && !e.fileName.endsWith('/') ? resolve(e) : zip.readEntry()));
    zip.on('end', () => resolve(undefined));
    zip.on('error', reject);
    zip.readEntry();
  });
  if (!entry) { zip.close(); return undefined; }
  const stream = await new Promise<Readable>((resolve, reject) => zip.openReadStream(entry, (err, s) => (err ? reject(err) : resolve(s!))));
  stream.on('end', () => zip.close());
  return { stream, name: entry.fileName, close: () => { stream.destroy(); zip.close(); } };
}

/** Lines of a text stream (handles CRLF). */
export async function* lines(stream: Readable, encoding: BufferEncoding = 'utf8'): AsyncGenerator<string> {
  stream.setEncoding(encoding);
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) yield line;
  } finally {
    rl.close();
  }
}

/**
 * Rows of a delimited file with no text qualifier (TWDB pipe files). Each row is an object keyed
 * by header; `filter` sees the raw split line first so non-matching rows skip object creation.
 */
export async function* delimitedRows(
  stream: Readable,
  opts: { delimiter: string; encoding?: BufferEncoding; filter?: (cols: string[], idx: Record<string, number>) => boolean },
): AsyncGenerator<{ row: Record<string, string>; line: number }> {
  let header: string[] | undefined;
  let idx: Record<string, number> = {};
  let n = 0;
  for await (const line of lines(stream, opts.encoding ?? 'latin1')) {
    n++;
    if (!header) {
      header = line.replace(/^﻿/, '').split(opts.delimiter).map((h) => h.trim());
      idx = Object.fromEntries(header.map((h, i) => [h, i]));
      continue;
    }
    if (!line) continue;
    const cols = line.split(opts.delimiter);
    if (opts.filter && !opts.filter(cols, idx)) continue;
    const row: Record<string, string> = {};
    for (let i = 0; i < header.length; i++) row[header[i]] = (cols[i] ?? '').trim();
    yield { row, line: n };
  }
}

/** Rows of a quoted CSV stream (RFC 4180) keyed by header. */
export async function* csvRows(stream: Readable, opts: { encoding?: BufferEncoding; delimiter?: string } = {}): AsyncGenerator<{ row: Record<string, string>; line: number }> {
  const parser = stream.pipe(
    parseCsv({ columns: (h: string[]) => h.map((c) => c.trim()), bom: true, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, delimiter: opts.delimiter ?? ',', encoding: opts.encoding ?? 'utf8', info: true }),
  );
  for await (const rec of parser) yield { row: rec.record as Record<string, string>, line: rec.info.lines };
}

export function fileStream(path: string): Readable {
  return createReadStream(path);
}
