import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseDotenv } from 'dotenv';
import { userConfigDir } from './config.js';
import { registerSecret } from './redaction.js';

export type CredentialOrigin = 'env' | 'project-env' | 'user-env' | 'keyring' | 'prompt';

export const KEYRING_SERVICE = 'water-well-scraper';

export interface CredentialRequirement {
  key: string;
  required: boolean;
  description: string;
  howToObtain: string;
}

/** Minimal keyring surface so tests can inject a fake. */
export interface KeyringBackend {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
}

let keyringLoadError: string | undefined;

/** OS credential store via @napi-rs/keyring (Windows Credential Manager / macOS Keychain / libsecret). */
export async function loadOsKeyring(): Promise<KeyringBackend | undefined> {
  try {
    const { Entry } = await import('@napi-rs/keyring');
    return {
      get(key) {
        try {
          return new Entry(KEYRING_SERVICE, key).getPassword() ?? undefined;
        } catch {
          return undefined;
        }
      },
      set(key, value) {
        new Entry(KEYRING_SERVICE, key).setPassword(value);
      },
      delete(key) {
        try {
          return new Entry(KEYRING_SERVICE, key).deletePassword();
        } catch {
          return false;
        }
      },
    };
  } catch (e) {
    keyringLoadError = (e as Error).message;
    return undefined;
  }
}

export function keyringError(): string | undefined {
  return keyringLoadError;
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    return parseDotenv(readFileSync(path));
  } catch {
    return {};
  }
}

export interface ResolvedCredential {
  key: string;
  origin: CredentialOrigin | null;
  value?: string;
}

/**
 * Lookup order (specs/07): process env → project .env → user .env → OS credential store.
 * Values are never logged; every value found is registered for redaction.
 */
export class CredentialResolver {
  private projectEnv: Record<string, string>;
  private userEnv: Record<string, string>;
  private cache = new Map<string, ResolvedCredential>();

  constructor(
    private opts: { envFile?: string; cwd?: string; keyring?: KeyringBackend | null; env?: NodeJS.ProcessEnv } = {},
  ) {
    const cwd = opts.cwd ?? process.cwd();
    this.projectEnv = readEnvFile(opts.envFile ? resolve(cwd, opts.envFile) : join(cwd, '.env'));
    this.userEnv = readEnvFile(join(userConfigDir(), '.env'));
  }

  resolve(key: string): ResolvedCredential {
    const hit = this.cache.get(key);
    if (hit) return hit;
    const env = this.opts.env ?? process.env;
    let result: ResolvedCredential = { key, origin: null };
    if (env[key]) result = { key, origin: 'env', value: env[key] };
    else if (this.projectEnv[key]) result = { key, origin: 'project-env', value: this.projectEnv[key] };
    else if (this.userEnv[key]) result = { key, origin: 'user-env', value: this.userEnv[key] };
    else if (this.opts.keyring) {
      const v = this.opts.keyring.get(key);
      if (v) result = { key, origin: 'keyring', value: v };
    }
    registerSecret(result.value);
    this.cache.set(key, result);
    return result;
  }

  get(key: string): string | undefined {
    return this.resolve(key).value;
  }

  /** Inject a value obtained from an interactive prompt. */
  setPrompted(key: string, value: string): void {
    registerSecret(value);
    this.cache.set(key, { key, origin: 'prompt', value });
  }

  /** Origin only — safe to display. */
  describe(key: string): { key: string; configured: boolean; origin: CredentialOrigin | null } {
    const r = this.resolve(key);
    return { key, configured: !!r.value, origin: r.origin };
  }
}
