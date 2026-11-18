import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { listLocalTemplates } from './template-library.js';

let base: string;

function plugin(ref: string, manifest: unknown): void {
  const dir = path.join(base, ref);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-list-'));
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('listLocalTemplates', () => {
  it('returns [] for a missing library', () => {
    expect(listLocalTemplates(path.join(base, 'nope'))).toEqual([]);
  });

  it('lists nested templates with manifest name, description and version, sorted by ref', () => {
    plugin('sales/sdr', { name: 'SDR', description: 'Qualifies leads', version: '1.2.0' });
    plugin('ops', { name: '  ' });
    expect(listLocalTemplates(base)).toEqual([
      { ref: 'ops', name: 'ops' },
      { ref: 'sales/sdr', name: 'SDR', description: 'Qualifies leads', version: '1.2.0' },
    ]);
  });

  it('still lists a template whose manifest is unreadable, under its folder name', () => {
    plugin('broken', '{not json');
    expect(listLocalTemplates(base)).toEqual([{ ref: 'broken', name: 'broken' }]);
  });

  it('skips dot folders', () => {
    plugin('.staging/tmp', { name: 'Hidden' });
    plugin('real', { name: 'Real' });
    expect(listLocalTemplates(base).map((t) => t.ref)).toEqual(['real']);
  });

  it('refuses the pre-plugin layout', () => {
    fs.mkdirSync(path.join(base, 'old/context'), { recursive: true });
    fs.writeFileSync(path.join(base, 'old/context/instructions.md'), '# old');
    expect(() => listLocalTemplates(base)).toThrow(/predate the plugin format/);
  });
});
