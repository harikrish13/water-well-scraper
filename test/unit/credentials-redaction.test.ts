import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialResolver } from '../../src/core/credentials.js';
import { createLogger, type LogLine } from '../../src/core/logger.js';
import { RawStore } from '../../src/core/raw-store.js';
import { clearSecrets, redactUrl, scrub } from '../../src/core/redaction.js';
import { FakeKeyring, tempDir } from '../helpers.js';

afterEach(() => clearSecrets());

describe('CredentialResolver order (specs/07)', () => {
  it('env > project .env > keyring', () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, '.env'), 'A=from-dotenv\nB=from-dotenv\n');
    const kr = new FakeKeyring();
    kr.set('A', 'from-keyring');
    kr.set('B', 'from-keyring');
    kr.set('C', 'from-keyring');
    const r = new CredentialResolver({ cwd, env: { A: 'from-env' }, keyring: kr });
    expect(r.resolve('A')).toMatchObject({ value: 'from-env', origin: 'env' });
    expect(r.resolve('B')).toMatchObject({ value: 'from-dotenv', origin: 'project-env' });
    expect(r.resolve('C')).toMatchObject({ value: 'from-keyring', origin: 'keyring' });
    expect(r.resolve('D')).toMatchObject({ origin: null });
    expect(r.describe('A')).toEqual({ key: 'A', configured: true, origin: 'env' });
  });
  it('supports an alternate env file', () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, 'alt.env'), 'K=alt\n');
    const r = new CredentialResolver({ cwd, envFile: 'alt.env', env: {}, keyring: null });
    expect(r.get('K')).toBe('alt');
  });
});

describe('redaction never leaks a secret (specs/07 MUST)', () => {
  const SECRET = 'sk-test-SUPERSECRET-123456';

  it('scrubs strings and URLs', () => {
    const r = new CredentialResolver({ cwd: tempDir(), env: { WS_X: SECRET }, keyring: null });
    r.get('WS_X');
    expect(scrub(`token=${SECRET}`)).toBe('token=***');
    expect(redactUrl(`https://h/x?apiKey=${SECRET}&county=WELD`)).toBe('https://h/x?apiKey=***&county=WELD');
    expect(redactUrl('https://h/x?key=abc')).toContain('key=***');
  });

  it('keeps the secret out of the console, run log, SSE stream and raw store', async () => {
    const r = new CredentialResolver({ cwd: tempDir(), env: { WS_X: SECRET }, keyring: null });
    r.get('WS_X');
    const dir = tempDir();
    const lines: LogLine[] = [];
    const { log, close } = createLogger({ console: false, filePath: join(dir, 'run.log.jsonl'), onLine: (l) => lines.push(l) });
    log.info({ event: 'test', data: { url: `https://h/?apiKey=${SECRET}`, headers: { 'x-api-key': SECRET }, nested: { deep: `Bearer ${SECRET}` } } }, `message with ${SECRET}`);
    log.error({ event: 'test.err', data: { error: new Error(`boom ${SECRET}`) } }, 'err');
    await close();
    const file = readFileSync(join(dir, 'run.log.jsonl'), 'utf8');
    expect(file).not.toContain(SECRET);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(file).toContain('***');

    const raw = new RawStore(dir, 'test');
    raw.saveText('page.json', `{"echo":"${SECRET}"}`, { url: `https://h/?token=${SECRET}` });
    expect(readFileSync(join(raw.dir, 'page.json'), 'utf8')).not.toContain(SECRET);
    expect(readFileSync(join(raw.dir, 'request-index.jsonl'), 'utf8')).not.toContain(SECRET);
    expect(existsSync(join(raw.dir, 'page.json'))).toBe(true);
  });
});
