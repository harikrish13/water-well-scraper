import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawRecord } from '../src/adapters/types.js';
import { ConfigSchema, type Config } from '../src/core/config.js';
import { CredentialResolver, type KeyringBackend } from '../src/core/credentials.js';
import { resolveCounty } from '../src/core/geography.js';

export function tempDir(prefix = 'wst-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function testConfig(over: Partial<Config> = {}): Config {
  const dir = tempDir();
  return { ...ConfigSchema.parse({}), outputDir: join(dir, 'output'), cacheDir: join(dir, 'cache'), ...over };
}

export class FakeKeyring implements KeyringBackend {
  store = new Map<string, string>();
  get(k: string) { return this.store.get(k); }
  set(k: string, v: string) { this.store.set(k, v); }
  delete(k: string) { return this.store.delete(k); }
}

export function fakeCreds(env: Record<string, string> = {}, keyring = new FakeKeyring()): CredentialResolver {
  return new CredentialResolver({ cwd: tempDir(), env, keyring });
}

export const travis = () => resolveCounty('TX', 'Travis');

export function raw(kind: RawRecord['kind'], payload: any, id = 'x'): RawRecord {
  return { kind, sourceRecordId: id, payload, rawRef: 'raw/test/1.json#0', sourceUrl: 'https://example.test/', retrievedAt: '2026-11-04T00:00:00.000Z' };
}
