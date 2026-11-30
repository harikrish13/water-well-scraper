import type { ArcGisClient } from '../core/arcgis.js';
import type { BrowserSession } from '../core/browser-pool.js';
import type { Config } from '../core/config.js';
import type { CredentialRequirement } from '../core/credentials.js';
import type { CountyRef } from '../core/geography.js';
import type { HttpClient } from '../core/http-client.js';
import type { Logger } from '../core/logger.js';
import type { RawStore } from '../core/raw-store.js';
import type { DataType, NormalizedRecord } from '../model/schemas.js';

export type { DataType, NormalizedRecord, CredentialRequirement };

/** api > download > html > browser, in order of preference (specs/06). */
export type Strategy = 'api' | 'download' | 'html' | 'browser';

export interface RunRequestOptions {
  dataTypes: DataType[];
  since?: string;
  until?: string;
  maxRecords?: number;
}

export interface RawRecord {
  kind: DataType;
  sourceRecordId: string;
  payload: any;
  rawRef: string;
  sourceUrl?: string;
  retrievedAt: string;
}

export interface AdapterContext {
  request: RunRequestOptions;
  http: HttpClient;
  arcgis: ArcGisClient;
  raw: RawStore;
  creds: { get(key: string): string | undefined };
  log: Logger;
  /** Lazily opens a Playwright session for this adapter. */
  browser(opts?: { handlesLogin?: boolean; blockResources?: string[] }): Promise<BrowserSession>;
  /** Tell the user what the adapter is doing (shown in the CLI status line / UI). */
  phase(text: string): void;
  signal: AbortSignal;
  tmpDir: string;
  config: Pick<Config, 'includePersonalNames'>;
}

export interface NormalizeContext {
  county: CountyRef;
  includePersonalNames: boolean;
}

export interface AdapterExpectations {
  requiredRawFields: Partial<Record<DataType, string[]>>;
}

export interface SourceAdapter {
  id: string;
  name: string;
  version: string;
  homepage: string;
  specPath: string;
  states: string[] | '*';
  dataTypes: DataType[];
  strategy: Strategy;
  hosts: string[];
  credentials: CredentialRequirement[];
  /** Per-host rate limit when the source documents a higher (or lower) one than the default. */
  rateLimit?: { requestsPerSecond: number; maxConcurrent: number };
  expectations: AdapterExpectations;
  /** Extra note always added to the run summary (e.g. known coverage gaps). */
  summaryNote?: string;
  attribution: string;

  supports?(county: CountyRef): boolean;
  /** Cheap reachability probe; throws when the source is unreachable. */
  healthCheck(ctx: AdapterContext): Promise<void>;
  fetch(ctx: AdapterContext, county: CountyRef): AsyncIterable<RawRecord>;
  /** Pure: raw → normalized records. No I/O. */
  normalize(raw: RawRecord, ctx: NormalizeContext): NormalizedRecord[];
}

export function adapterSupports(a: SourceAdapter, county: CountyRef): boolean {
  if (a.supports) return a.supports(county);
  return a.states === '*' || a.states.includes(county.stateAbbr);
}
