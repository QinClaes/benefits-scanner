/**
 * Extension build: esbuild bundles + static files + generated manifests → dist/chrome, dist/firefox.
 *
 *   node scripts/build.ts                      production origin, readable output
 *   RELEASE=1 node scripts/build.ts            minified; asserts the pinned feed origin
 *   node scripts/build.ts --watch              rebuild on change
 *   node scripts/build.ts --feed-origin=http://localhost:8787   dev build against scripts/feeds-serve.ts
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import * as esbuild from 'esbuild';
import {
  assertFeedOrigin,
  BROWSERS,
  type Browser,
  buildManifest,
  ICON_SIZES,
  PINNED_FEED_ORIGIN,
  readChromeKey,
  readVersion,
} from './manifest.ts';

const ROOT = join(import.meta.dirname, '..');
const EXT = join(ROOT, 'extension');
const SRC = join(EXT, 'src');
const DIST = join(ROOT, 'dist');

export const UI_LANGUAGES = ['nl', 'fr', 'en', 'de'] as const;

const TARGETS: Record<Browser, string[]> = { chrome: ['chrome120'], firefox: ['firefox140'] };

/** Script entries: source (relative to extension/src) → output (relative to dist/<browser>). */
export const SCRIPT_ENTRIES: ReadonlyArray<{ in: string; out: string }> = [
  { in: 'background/index.ts', out: 'background' },
  { in: 'content/toast.ts', out: 'content/toast' },
  { in: 'popup/popup.ts', out: 'popup/popup' },
  { in: 'options/options.ts', out: 'options/options' },
];
export const STYLE_ENTRIES: ReadonlyArray<{ in: string; out: string }> = [
  { in: 'popup/popup.css', out: 'popup/popup' },
  { in: 'options/options.css', out: 'options/options' },
];
export const HTML_FILES = ['popup/popup.html', 'options/options.html'];

export interface BuildOptions {
  release: boolean;
  feedOrigin: string;
  version: string;
  outDir?: string;
}

export function parseArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): BuildOptions & { watch: boolean } {
  const release = env.RELEASE === '1' || env.RELEASE === 'true';
  let feedOrigin = PINNED_FEED_ORIGIN;
  let watchMode = false;
  for (const arg of argv) {
    if (arg === '--watch') watchMode = true;
    else if (arg.startsWith('--feed-origin='))
      feedOrigin = arg.slice('--feed-origin='.length).replace(/\/+$/, '');
    else throw new Error(`Unknown argument ${arg}`);
  }
  assertFeedOrigin(feedOrigin);
  if (
    feedOrigin !== PINNED_FEED_ORIGIN &&
    !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(feedOrigin)
  ) {
    throw new Error(
      `--feed-origin may only point at http://localhost:* or http://127.0.0.1:* (got ${feedOrigin})`,
    );
  }
  if (release && feedOrigin !== PINNED_FEED_ORIGIN) {
    throw new Error(`Release builds must use the pinned feed origin ${PINNED_FEED_ORIGIN}`);
  }
  if (release && watchMode) throw new Error('--watch is not allowed for release builds');
  return { release, feedOrigin, version: readVersion(ROOT), watch: watchMode };
}

/** Files the UI agent / assets must provide; reported together so nothing is hidden. */
export function requiredSources(): string[] {
  return [
    ...SCRIPT_ENTRIES.map((e) => join(SRC, e.in)),
    ...STYLE_ENTRIES.map((e) => join(SRC, e.in)),
    ...HTML_FILES.map((f) => join(SRC, f)),
    ...ICON_SIZES.map((size) => join(EXT, 'assets', 'icons', `icon-${size}.png`)),
    ...UI_LANGUAGES.map((lang) => join(EXT, '_locales', lang, 'messages.json')),
    join(EXT, 'chrome-key.pub.txt'),
  ];
}

function assertSources(): void {
  const missing = requiredSources().filter((file) => !existsSync(file));
  if (missing.length) {
    throw new Error(
      `Extension build is missing ${missing.length} source file(s):\n${missing.map((f) => `  - ${relative(ROOT, f)}`).join('\n')}`,
    );
  }
}

function esbuildOptions(browser: Browser, options: BuildOptions, outdir: string): esbuild.BuildOptions {
  return {
    absWorkingDir: ROOT,
    entryPoints: [...SCRIPT_ENTRIES, ...STYLE_ENTRIES].map((e) => ({ in: join(SRC, e.in), out: e.out })),
    outdir,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: TARGETS[browser],
    minify: options.release,
    sourcemap: false,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'warning',
    define: {
      __FEED_ORIGIN__: JSON.stringify(options.feedOrigin),
      __EXT_VERSION__: JSON.stringify(options.version),
      __BROWSER__: JSON.stringify(browser),
    },
    // Extension code must never pull in Node builtins (also enforced by scripts/check-boundaries.ts).
    external: [],
    plugins: [
      {
        name: 'no-node-builtins',
        setup(build) {
          build.onResolve({ filter: /^node:/ }, (args) => ({
            errors: [{ text: `Node builtin "${args.path}" imported by extension code (${args.importer})` }],
          }));
        },
      },
    ],
  };
}

function copyDir(from: string, to: string, filter: (file: string) => boolean): void {
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const target = join(to, name);
    if (statSync(source).isDirectory()) copyDir(source, target, filter);
    else if (filter(source)) {
      mkdirSync(dirname(target), { recursive: true });
      cpSync(source, target);
    }
  }
}

export function writeStatic(browser: Browser, options: BuildOptions, outdir: string): void {
  for (const file of HTML_FILES) {
    mkdirSync(dirname(join(outdir, file)), { recursive: true });
    cpSync(join(SRC, file), join(outdir, file));
  }
  for (const size of ICON_SIZES) {
    const name = `icon-${size}.png`;
    mkdirSync(join(outdir, 'icons'), { recursive: true });
    cpSync(join(EXT, 'assets', 'icons', name), join(outdir, 'icons', name));
  }
  copyDir(join(EXT, '_locales'), join(outdir, '_locales'), (file) => file.endsWith('messages.json'));
  const manifest = buildManifest(browser, {
    version: options.version,
    feedOrigin: options.feedOrigin,
    chromeKey: readChromeKey(ROOT),
  });
  writeFileSync(join(outdir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

export async function buildOnce(options: BuildOptions): Promise<void> {
  assertSources();
  const base = options.outDir ?? DIST;
  for (const browser of BROWSERS) {
    const outdir = join(base, browser);
    rmSync(outdir, { recursive: true, force: true });
    await esbuild.build(esbuildOptions(browser, options, outdir));
    writeStatic(browser, options, outdir);
    if (options.release) assertPinned(outdir);
  }
}

/** Release guard: the built output may only talk to the pinned origin. */
export function assertPinned(outdir: string): void {
  const manifest = JSON.parse(readFileSync(join(outdir, 'manifest.json'), 'utf8')) as {
    host_permissions?: string[];
    content_security_policy?: { extension_pages?: string };
  };
  const background = readFileSync(join(outdir, 'background.js'), 'utf8');
  const problems: string[] = [];
  if (JSON.stringify(manifest.host_permissions) !== JSON.stringify([`${PINNED_FEED_ORIGIN}/*`])) {
    problems.push('manifest host_permissions');
  }
  if (!manifest.content_security_policy?.extension_pages?.includes(`connect-src ${PINNED_FEED_ORIGIN};`)) {
    problems.push('manifest CSP connect-src');
  }
  if (!background.includes(PINNED_FEED_ORIGIN)) problems.push('background.js lacks the pinned origin');
  if (/https?:\/\/(?:localhost|127\.0\.0\.1)/.test(background))
    problems.push('background.js references localhost');
  if (problems.length) throw new Error(`Release origin check failed for ${outdir}: ${problems.join(', ')}`);
}

async function watchBuild(options: BuildOptions): Promise<void> {
  assertSources();
  const contexts: esbuild.BuildContext[] = [];
  for (const browser of BROWSERS) {
    const outdir = join(DIST, browser);
    rmSync(outdir, { recursive: true, force: true });
    const ctx = await esbuild.context({
      ...esbuildOptions(browser, options, outdir),
      plugins: [
        ...(esbuildOptions(browser, options, outdir).plugins ?? []),
        {
          name: 'static-files',
          setup(build) {
            build.onEnd((result) => {
              if (result.errors.length) return;
              try {
                writeStatic(browser, options, outdir);
                console.log(`[${new Date().toLocaleTimeString()}] built dist/${browser}`);
              } catch (error) {
                console.error(error instanceof Error ? error.message : error);
              }
            });
          },
        },
      ],
    });
    await ctx.watch();
    contexts.push(ctx);
  }
  // esbuild only sees bundled inputs; re-copy HTML, icons, locales when they change.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const recopy = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      for (const browser of BROWSERS) {
        try {
          writeStatic(browser, options, join(DIST, browser));
        } catch (error) {
          console.error(error instanceof Error ? error.message : error);
        }
      }
    }, 100);
  };
  for (const dir of [join(SRC, 'popup'), join(SRC, 'options'), join(EXT, 'assets'), join(EXT, '_locales')]) {
    if (existsSync(dir)) watch(dir, { recursive: true }, recopy);
  }
  console.log(
    `Watching (feed origin ${options.feedOrigin}). Load dist/chrome or dist/firefox. Ctrl+C to stop.`,
  );
  process.on('SIGINT', () => {
    void Promise.all(contexts.map((c) => c.dispose())).then(() => process.exit(0));
  });
}

if (import.meta.main) {
  try {
    const options = parseArgs(process.argv.slice(2), process.env);
    if (options.watch) await watchBuild(options);
    else {
      await buildOnce(options);
      console.log(
        `Built dist/chrome and dist/firefox v${options.version} (${options.release ? 'release' : 'dev'}, feeds ${options.feedOrigin}).`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
