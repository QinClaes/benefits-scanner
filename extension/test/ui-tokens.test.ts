import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { TOAST_TOKENS_DARK, TOAST_TOKENS_LIGHT } from '../src/ui/toast-styles.ts';

const tokensCss = readFileSync(new URL('../src/ui/tokens.css', import.meta.url), 'utf8');

function vars(block: string): Record<string, string> {
  return Object.fromEntries(
    [...block.matchAll(/(--bs-[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2]?.trim()]),
  );
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((v) =>
    v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
  ) as number[];
  return 0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number);
}

function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

const darkStart = tokensCss.indexOf('@media (prefers-color-scheme: dark)');
const light = vars(tokensCss.slice(0, darkStart));
const dark = vars(tokensCss.slice(darkStart));

describe('design tokens', () => {
  test('toast copy matches tokens.css', () => {
    const pick = (all: Record<string, string>, subset: Record<string, string>) =>
      Object.fromEntries(Object.keys(subset).map((k) => [k, all[k]]));
    assert.deepEqual(vars(TOAST_TOKENS_LIGHT), pick(light, vars(TOAST_TOKENS_LIGHT)));
    assert.deepEqual(vars(TOAST_TOKENS_DARK), pick(dark, vars(TOAST_TOKENS_DARK)));
  });

  for (const [name, theme] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    test(`${name} text pairs meet WCAG AA (4.5:1)`, () => {
      const backgrounds = ['--bs-bg', '--bs-surface', '--bs-raised'];
      const texts = [
        '--bs-ink',
        '--bs-muted',
        '--bs-primary',
        '--bs-positive',
        '--bs-caution',
        '--bs-negative',
      ];
      for (const bg of backgrounds) {
        for (const fg of texts) {
          const ratio = contrast(theme[fg] as string, theme[bg] as string);
          assert.ok(ratio >= 4.5, `${name} ${fg} on ${bg}: ${ratio.toFixed(2)}`);
        }
      }
      assert.ok(contrast(theme['--bs-on-primary'] as string, theme['--bs-primary'] as string) >= 4.5);
      assert.ok(contrast(theme['--bs-ink'] as string, theme['--bs-primary-soft'] as string) >= 4.5);
    });
  }
});
