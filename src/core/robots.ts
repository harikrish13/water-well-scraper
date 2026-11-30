import type { HttpClient } from './http-client.js';

export interface RobotsRules {
  allowed(path: string): boolean;
  crawlDelay?: number;
}

interface Group {
  agents: string[];
  rules: { allow: boolean; pattern: string }[];
  crawlDelay?: number;
}

function toRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp('^' + body + (anchored ? '$' : ''));
}

/** Parse robots.txt; the group for our UA token wins over "*" (RFC 9309, longest-match rule). */
export function parseRobots(text: string, uaToken = 'water-well-scraper'): RobotsRules {
  const groups: Group[] = [];
  let current: Group | undefined;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    if (!line) continue;
    const i = line.indexOf(':');
    if (i < 0) continue;
    const field = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    if (field === 'user-agent') {
      if (!current || !lastWasAgent) groups.push((current = { agents: [], rules: [] }));
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === 'allow' || field === 'disallow') {
      if (value) current.rules.push({ allow: field === 'allow', pattern: value });
    } else if (field === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n)) current.crawlDelay = n;
    }
  }
  const ua = uaToken.toLowerCase();
  const group = groups.find((g) => g.agents.some((a) => a !== '*' && ua.includes(a))) ?? groups.find((g) => g.agents.includes('*'));
  const rules = (group?.rules ?? []).map((r) => ({ ...r, re: toRegex(r.pattern) }));
  return {
    crawlDelay: group?.crawlDelay,
    allowed(path: string) {
      let best: { allow: boolean; len: number } | undefined;
      for (const r of rules) {
        if (r.re.test(path) && (!best || r.pattern.length > best.len || (r.pattern.length === best.len && r.allow))) {
          best = { allow: r.allow, len: r.pattern.length };
        }
      }
      return best ? best.allow : true;
    },
  };
}

export async function fetchRobots(http: HttpClient, origin: string): Promise<RobotsRules> {
  try {
    const res = await http.request(`${origin}/robots.txt`, { okStatuses: [401, 403, 404, 410], ttlHours: 24, timeoutMs: 20_000, maxAttempts: 2 });
    if (res.status >= 400 || !/text\/plain/i.test(res.headers['content-type'] ?? 'text/plain')) return parseRobots('');
    return parseRobots(res.text());
  } catch {
    return parseRobots('');
  }
}
