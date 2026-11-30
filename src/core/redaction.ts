/**
 * Every secret value resolved during a run is registered here; every sink (logs, raw store,
 * summary, SSE) passes text through scrub() so a secret can never be written out.
 */
const secrets = new Set<string>();

const SECRET_PARAM = /^(api[_-]?key|apikey|key|token|access_token|password|pass|secret)$/i;
const SECRET_FIELD = /^(authorization|x-api-key|password|apikey|api_key|token|secret|cookie|set-cookie)$/i;

export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 4) secrets.add(value);
}

export function clearSecrets(): void {
  secrets.clear();
}

export function scrub(text: string): string {
  let out = text;
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join('***');
  return out;
}

export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (SECRET_PARAM.test(k)) u.searchParams.set(k, '***');
    return scrub(u.toString().replace(/%2A%2A%2A/g, '***'));
  } catch {
    return scrub(url);
  }
}

/** Deep copy with secret fields masked and secret values scrubbed from every string. */
export function scrubDeep<T>(value: T, depth = 0): T {
  if (depth > 8) return value;
  if (typeof value === 'string') return scrub(value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    if (value instanceof Error) {
      return { name: value.name, message: scrub(value.message), stack: value.stack ? scrub(value.stack) : undefined } as T;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_FIELD.test(k) ? '***' : scrubDeep(v, depth + 1);
    return out as T;
  }
  return value;
}
