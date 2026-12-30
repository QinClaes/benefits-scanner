/** Minimal `.env` loader (KEY=VALUE lines). Existing process env always wins; values are never logged. */
import { existsSync, readFileSync } from 'node:fs';

export type Env = Readonly<Record<string, string | undefined>>;

export function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    } else {
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[key] = value;
  }
  return out;
}

/** Loads `path` into `target` without overriding keys that are already set. Returns loaded key count. */
export function loadDotEnv(path: string, target: Record<string, string | undefined> = process.env): number {
  if (!existsSync(path)) return 0;
  const parsed = parseDotEnv(readFileSync(path, 'utf8'));
  let count = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (target[key] === undefined) {
      target[key] = value;
      count += 1;
    }
  }
  return count;
}
