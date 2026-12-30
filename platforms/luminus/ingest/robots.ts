/**
 * Minimal robots.txt evaluation (RFC 9309 subset). Pure, no I/O.
 *
 * Groups are selected by the most specific user-agent token contained in our product token, else `*`.
 * Rules support `*` and a trailing `$`; the longest matching rule wins and `Allow` wins ties.
 */

interface Rule {
  allow: boolean;
  pattern: string;
}

interface Group {
  agents: string[];
  rules: Rule[];
}

const MAX_CHARS = 512 * 1024;

function groups(body: string): Group[] {
  const out: Group[] = [];
  let current: Group | null = null;
  let collectingAgents = false;
  for (const raw of body.slice(0, MAX_CHARS).split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!current || !collectingAgents) {
        current = { agents: [], rules: [] };
        out.push(current);
      }
      current.agents.push(value.toLowerCase());
      collectingAgents = true;
    } else if (field === 'allow' || field === 'disallow') {
      collectingAgents = false;
      if (!current || !value) continue;
      current.rules.push({ allow: field === 'allow', pattern: value });
    }
  }
  return out;
}

function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}

/** True when `path` (path + query) may be fetched by `agent` under these robots rules. */
export function robotsAllows(body: string, agent: string, path: string): boolean {
  const token = agent.toLowerCase();
  const all = groups(body);
  let best: Group[] = [];
  let bestLength = -1;
  for (const group of all) {
    for (const name of group.agents) {
      const length = name === '*' ? 0 : token.includes(name) ? name.length : -1;
      if (length > bestLength) {
        best = [group];
        bestLength = length;
      } else if (length === bestLength && length >= 0 && !best.includes(group)) best.push(group);
    }
  }
  let verdict: Rule | null = null;
  for (const rule of best.flatMap((group) => group.rules)) {
    if (!matches(rule.pattern, path)) continue;
    if (
      !verdict ||
      rule.pattern.length > verdict.pattern.length ||
      (rule.pattern.length === verdict.pattern.length && rule.allow)
    ) {
      verdict = rule;
    }
  }
  return verdict ? verdict.allow : true;
}
