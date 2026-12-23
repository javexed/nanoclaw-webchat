import { describe, expect, it, vi } from 'vitest';

import { recordWorkspaceDefault } from './provider-record.js';

function fakeRecord(providers: Record<string, string[]>) {
  const record = { providers };
  const update = vi.fn(async (_dir: string, change: (r: typeof record) => void) => change(record));
  return {
    record,
    update,
    load: async () => ({ readProviderCredentials: () => record, updateProviderCredentials: update }),
  };
}

describe('recordWorkspaceDefault', () => {
  it('adds the workspace default beside what setup recorded, once', async () => {
    const f = fakeRecord({ claude: ['setup'] });
    await recordWorkspaceDefault('claude', 'ws', '/x', f.load);
    await recordWorkspaceDefault('claude', 'ws', '/x', f.load);
    expect(f.record.providers.claude).toEqual(['setup', 'ws']);
    expect(f.update).toHaveBeenCalledTimes(1);
  });

  it('is a no-op without the OneCLI gateway, and never throws', async () => {
    await expect(recordWorkspaceDefault('claude', 'ws', '/x', async () => ({}))).resolves.toBeUndefined();
    await expect(
      recordWorkspaceDefault('claude', 'ws', '/x', async () => {
        throw new Error('unreadable');
      }),
    ).resolves.toBeUndefined();
  });
});
