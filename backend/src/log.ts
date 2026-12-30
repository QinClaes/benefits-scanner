/**
 * Structured JSON logs (one object per line on stdout). Values of keys that look sensitive are redacted
 * recursively, so secrets/cookies/tokens never end up in logs even when passed by mistake.
 */
import type { Logger } from './contract.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const SENSITIVE_KEY = /pass|secret|token|cookie|key|authorization/i;
/** Diagnostic keys that match SENSITIVE_KEY but never carry secrets. */
const SAFE_KEYS = new Set(['sourceKey', 'brandKey', 'sourceKeys']);

export const REDACTED = '[redacted]';

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth]';
  if (Array.isArray(value)) return value.map((entry) => redact(entry, depth + 1));
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) && !SAFE_KEYS.has(key) ? REDACTED : redact(entry, depth + 1);
    }
    return out;
  }
  if (typeof value === 'bigint') return Number(value);
  return value;
}

export interface AppLogger extends Logger {
  child(fields: Record<string, unknown>): AppLogger;
}

export interface LoggerOptions {
  level?: LogLevel;
  fields?: Record<string, unknown>;
  write?: (line: string) => void;
  now?: () => Date;
}

export function createLogger(options: LoggerOptions = {}): AppLogger {
  const min = LEVELS[options.level ?? 'info'];
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const base = options.fields ?? {};
  const emit = (level: LogLevel, msg: string, data?: Record<string, unknown>) => {
    if (LEVELS[level] < min) return;
    const record = redact({ ...base, ...data }) as Record<string, unknown>;
    try {
      write(JSON.stringify({ ts: now().toISOString(), level, msg, ...record }));
    } catch {
      write(JSON.stringify({ ts: now().toISOString(), level, msg, logError: 'unserialisable data' }));
    }
  };
  return {
    debug: (msg, data) => emit('debug', msg, data),
    info: (msg, data) => emit('info', msg, data),
    warn: (msg, data) => emit('warn', msg, data),
    error: (msg, data) => emit('error', msg, data),
    child: (fields) => createLogger({ ...options, fields: { ...base, ...fields } }),
  };
}

export function parseLogLevel(value: string | undefined): LogLevel {
  return value === 'debug' || value === 'warn' || value === 'error' ? value : 'info';
}

/** A logger that drops everything (tests). */
export const silentLogger: AppLogger = createLogger({ write: () => {} });
