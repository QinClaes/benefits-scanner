import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { PLATFORM_DESCRIPTORS } from '../../../platforms/index.ts';
import { tenantOrigin, validateDescriptor } from '../src/index.ts';

const platformsDir = join(import.meta.dirname, '..', '..', '..', 'platforms');
const folders = readdirSync(platformsDir).filter((name) => statSync(join(platformsDir, name)).isDirectory());

describe('bundled platform descriptors', () => {
  it('has a platform.json in every platform folder', () => {
    assert.ok(folders.length >= 5);
    for (const folder of folders) {
      assert.doesNotThrow(() => statSync(join(platformsDir, folder, 'platform.json')), folder);
    }
  });

  for (const folder of folders) {
    it(`${folder}/platform.json validates and its id matches the folder`, () => {
      const raw = JSON.parse(readFileSync(join(platformsDir, folder, 'platform.json'), 'utf8')) as unknown;
      const descriptor = validateDescriptor(raw);
      assert.equal(descriptor.id, folder);
      if (descriptor.link.kind === 'tenant-path') {
        const setting = descriptor.settings.find((s) => s.key === 'tenant');
        assert.ok(setting);
        assert.ok(
          tenantOrigin(descriptor.link.hostTemplate, 'mijnbedrijf', setting.pattern, setting.maxLength),
        );
      }
    });
  }

  it('PLATFORM_DESCRIPTORS covers every platform folder exactly once', () => {
    const ids = PLATFORM_DESCRIPTORS.map((raw) => validateDescriptor(raw).id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual([...ids].sort(), [...folders].sort());
  });

  it('uses distinct accent colours', () => {
    const colours = PLATFORM_DESCRIPTORS.map((raw) => validateDescriptor(raw).accentColor.toLowerCase());
    assert.equal(new Set(colours).size, colours.length);
  });
});
