/**
 * Worker CLI (docs/scraping.md § Manual commands). Usage: `node backend/src/cli.ts <command> [flags]`.
 * Exit codes: 0 ok/skipped, 1 failed/refused or error, 2 usage error.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { ADAPTER_IDS } from './adapters.ts';
import { type Db, dbPath, migrate, openDb, schemaVersion } from './db/index.ts';
import { pruneDb } from './db/retention.ts';
import { listRuns } from './db/runs.ts';
import { listLeases, recoverInterrupted } from './db/state.ts';
import { type Env, loadDotEnv } from './env.ts';
import { pruneRawArchives } from './http/archive.ts';
import { type AppLogger, createLogger, parseLogLevel } from './log.ts';
import { loadDescriptors } from './platforms.ts';
import { exportFeeds, publishAll } from './publish/index.ts';
import { createUploaderFromEnv, RAW_RUNS_KEEP, runPlatform } from './runner/run.ts';

export interface CliIo {
  env: Env;
  cwd: string;
  log: AppLogger;
  print: (line: string) => void;
  now?: () => Date;
}

interface Parsed {
  command: string;
  flags: Map<string, string | true>;
  positional: string[];
}

const KNOWN_FLAGS: Record<string, readonly string[]> = {
  migrate: ['recover'],
  run: ['platform', 'force', 'replay', 'no-upload', 'no-ai', 'trigger'],
  publish: ['all', 'no-upload'],
  'export-feeds': ['out'],
  prune: [],
  'serve-idle': [],
  status: ['limit'],
  'ai-benchmark': [],
  help: [],
};

export function parseArgs(argv: readonly string[]): Parsed {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (const arg of rest) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) flags.set(arg.slice(2, eq), arg.slice(eq + 1));
      else flags.set(arg.slice(2), true);
    } else positional.push(arg);
  }
  return { command, flags, positional };
}

const USAGE = `usage: node backend/src/cli.ts <command>
  migrate [--recover]   (--recover: container start only; clears leases + interrupted runs)
  run --platform=<id> [--force] [--replay=<runUuid>] [--no-upload] [--no-ai]
  publish --all [--no-upload]
  export-feeds --out=<dir>
  prune
  serve-idle
  status [--limit=<n>]
  ai-benchmark [...]`;

function dataDir(io: CliIo): string {
  return resolve(io.cwd, io.env.DATA_DIR || './.data');
}

function feedsDir(io: CliIo): string {
  return io.env.FEEDS_DIR ? resolve(io.cwd, io.env.FEEDS_DIR) : resolve(dataDir(io), 'feeds');
}

function wantsUpload(io: CliIo, flags: Parsed['flags']): boolean {
  if (flags.has('no-upload')) return false;
  return (io.env.UPLOAD ?? 'none').trim().toLowerCase() === 'r2';
}

function withDb<T>(io: CliIo, fn: (db: Db) => T): T {
  const db = openDb(dbPath(dataDir(io)));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function withDbAsync<T>(io: CliIo, fn: (db: Db) => Promise<T>): Promise<T> {
  const db = openDb(dbPath(dataDir(io)));
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

function terminationSignal(): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onSignal = () => controller.abort(new Error('terminated'));
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  return {
    signal: controller.signal,
    dispose: () => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    },
  };
}

export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const { command, flags } = parseArgs(argv);
  const now = io.now ?? (() => new Date());
  const known = KNOWN_FLAGS[command];
  if (!known) {
    io.print(USAGE);
    return 2;
  }
  if (command !== 'ai-benchmark') {
    const unknown = [...flags.keys()].filter((flag) => !known.includes(flag));
    if (unknown.length > 0) {
      io.print(`unknown flag(s) for ${command}: ${unknown.map((f) => `--${f}`).join(' ')}\n${USAGE}`);
      return 2;
    }
  }

  switch (command) {
    case 'help':
      io.print(USAGE);
      return 0;

    case 'migrate': {
      const db = openDb(dbPath(dataDir(io)), { migrate: false });
      try {
        const applied = migrate(db);
        io.log.info('migrated', { applied, version: schemaVersion(db) });
        if (flags.has('recover')) {
          const recovered = recoverInterrupted(db, now());
          if (recovered.leases > 0 || recovered.runs > 0)
            io.log.warn('recovered interrupted runs', recovered);
        }
      } finally {
        db.close();
      }
      return 0;
    }

    case 'run': {
      const platformId = flags.get('platform');
      if (typeof platformId !== 'string' || !loadDescriptors().some((d) => d.id === platformId)) {
        io.print(
          `run: --platform=<id> required (${loadDescriptors()
            .map((d) => d.id)
            .join(', ')})`,
        );
        return 2;
      }
      const replay = flags.get('replay');
      if (replay !== undefined && (typeof replay !== 'string' || !/^[a-zA-Z0-9-]{8,64}$/.test(replay))) {
        io.print('run: --replay=<runUuid> expects a run uuid');
        return 2;
      }
      const triggerFlag = flags.get('trigger');
      const trigger = replay ? 'replay' : triggerFlag === 'schedule' ? 'schedule' : 'manual';
      if (!ADAPTER_IDS.has(platformId)) {
        io.log.info('platform has no adapter; republishing index with its empty feed', {
          platform: platformId,
        });
        return publishCommand(io, flags, now);
      }
      const term = terminationSignal();
      try {
        const summary = await runPlatform({
          platformId,
          trigger,
          force: flags.has('force'),
          replayRunUuid: typeof replay === 'string' ? replay : undefined,
          upload: wantsUpload(io, flags),
          ai: !flags.has('no-ai'),
          env: io.env,
          now,
          dataDir: dataDir(io),
          outDir: feedsDir(io),
          log: io.log,
          signal: term.signal,
        });
        io.print(JSON.stringify({ summary }));
        return summary.status === 'success' || summary.status === 'skipped' ? 0 : 1;
      } finally {
        term.dispose();
      }
    }

    case 'publish': {
      if (!flags.has('all')) {
        io.print('publish: only --all is supported');
        return 2;
      }
      return publishCommand(io, flags, now);
    }

    case 'export-feeds': {
      const out = flags.get('out');
      if (typeof out !== 'string' || !out) {
        io.print('export-feeds: --out=<dir> required');
        return 2;
      }
      const result = withDb(io, (db) =>
        exportFeeds({ db, outDir: resolve(io.cwd, out), log: io.log, now, adapterIds: ADAPTER_IDS }),
      );
      io.log.info('exported feeds', { outDir: result.outDir, files: result.files.length });
      return 0;
    }

    case 'prune': {
      const result = withDb(io, (db) => pruneDb(db, now()));
      const raw: Record<string, number> = {};
      for (const descriptor of loadDescriptors()) {
        raw[descriptor.id] = (await pruneRawArchives(dataDir(io), descriptor.id, RAW_RUNS_KEEP)).length;
      }
      io.log.info('pruned', { ...result, rawRuns: raw });
      return 0;
    }

    case 'status': {
      const limit = Number(flags.get('limit') ?? 3);
      const lines = withDb(io, (db) => {
        const out: string[] = [];
        const leases = listLeases(db);
        for (const descriptor of loadDescriptors()) {
          const runs = listRuns(db, descriptor.id, Number.isInteger(limit) && limit > 0 ? limit : 3);
          const lease = leases.find((entry) => entry.key === descriptor.id);
          out.push(
            `${descriptor.id}${ADAPTER_IDS.has(descriptor.id) ? '' : ' (no adapter)'}${
              lease ? ` [lease ${lease.owner} until ${lease.expiresAt}]` : ''
            }`,
          );
          if (runs.length === 0) out.push('  no runs');
          for (const run of runs) {
            out.push(
              `  ${run.startedAt} ${run.status.padEnd(8)} offers=${run.offersTotal ?? '-'} +${run.offersAdded ?? 0}` +
                ` -${run.offersRemoved ?? 0} ~${run.offersChanged ?? 0} req=${run.requests} ${run.uuid}` +
                (run.reason ? ` reason=${run.reason}` : ''),
            );
          }
        }
        return out;
      });
      for (const line of lines) io.print(line);
      return 0;
    }

    case 'serve-idle':
      return serveIdle(io, now);

    case 'ai-benchmark': {
      const { aiBenchmarkCommand } = await import('./ai/index.ts');
      return aiBenchmarkCommand(io.env, argv.slice(1));
    }
  }
  io.print(USAGE);
  return 2;
}

async function publishCommand(io: CliIo, flags: Parsed['flags'], now: () => Date): Promise<number> {
  const uploader = createUploaderFromEnv(io.env, wantsUpload(io, flags));
  return withDbAsync(io, async (db) => {
    const result = await publishAll({
      db,
      outDir: feedsDir(io),
      uploader,
      log: io.log,
      now,
      adapterIds: ADAPTER_IDS,
      owner: `publish-${randomUUID()}`,
    });
    io.print(JSON.stringify({ result }));
    return 0;
  });
}

const HEARTBEAT_MS = 60 * 60 * 1000;

/** Keeps the container alive (Litestream replicates around it); no port, hourly heartbeat. */
function serveIdle(io: CliIo, now: () => Date): Promise<number> {
  const started = now().getTime();
  io.log.info('serve-idle started', { pid: process.pid });
  return new Promise((resolveExit) => {
    const timer = setInterval(() => {
      io.log.info('heartbeat', { uptimeS: Math.round((now().getTime() - started) / 1000) });
    }, HEARTBEAT_MS);
    const stop = (signal: string) => {
      clearInterval(timer);
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      io.log.info('serve-idle stopping', { signal });
      resolveExit(0);
    };
    const onTerm = () => stop('SIGTERM');
    const onInt = () => stop('SIGINT');
    process.once('SIGTERM', onTerm);
    process.once('SIGINT', onInt);
  });
}

if (import.meta.main) {
  loadDotEnv(resolve(process.cwd(), '.env'));
  const log = createLogger({ level: parseLogLevel(process.env.LOG_LEVEL) });
  main(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    log,
    print: (line) => process.stdout.write(`${line}\n`),
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      log.error('cli failed', { error: err instanceof Error ? err.message : String(err) });
      process.exitCode = 1;
    });
}
