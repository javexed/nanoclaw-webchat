/**
 * An agent's `ncl` gives up after 30 s, and a build can take minutes: an
 * agent's redeploy answers at once and the result arrives as a message.
 */
import { describe, expect, it, vi } from 'vitest';

import type { Workload } from './store.js';

const control = vi.hoisted(() => ({ prepare: vi.fn(), redeploy: vi.fn() }));
vi.mock('./control.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./control.js')>()),
  prepareRedeploy: control.prepare,
  redeployWorkload: control.redeploy,
}));
const told = vi.hoisted(() => ({ texts: [] as string[] }));
vi.mock('../approvals/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../approvals/index.js')>()),
  notifyAgent: async (_s: unknown, text: string) => {
    told.texts.push(text);
  },
}));
vi.mock('../../db/sessions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db/sessions.js')>()),
  getSession: async (id: string) => ({ id, agent_group_id: 'ag-1' }),
}));

await import('./cli.js');
const { lookup } = await import('../../cli/registry.js');

const agent = { caller: 'agent', agentGroupId: 'ag-1', sessionId: 's1', messagingGroupId: 'm1' } as never;
const w = { id: 'w1', name: 'redact-dev', node: 'local', state: 'running', addresses: {} } as unknown as Workload;
const args = { name: 'redact-dev', file: 'redact-tool/compose.yml' };

describe('an agent redeploy', () => {
  it('answers at once, refuses a second while building, and reports the result', async () => {
    let finish!: (v: Workload) => void;
    control.prepare.mockResolvedValue(() => new Promise<Workload>((r) => (finish = r)));
    const cmd = lookup('workloads-redeploy')!;
    expect(await cmd.handler(args, agent)).toMatch(/in the background/);
    await expect(cmd.handler(args, agent)).rejects.toThrow(/already deploying/);
    finish(w);
    await vi.waitFor(() => expect(told.texts.at(-1)).toMatch(/^redact-dev deployed:/));
    expect(control.redeploy).not.toHaveBeenCalled();
  });

  it('reports a failed build', async () => {
    control.prepare.mockResolvedValue(async () => {
      throw new Error('npm ci failed');
    });
    await lookup('workloads-redeploy')!.handler(args, agent);
    await vi.waitFor(() => expect(told.texts.at(-1)).toBe('redact-dev deploy failed: npm ci failed'));
  });

  it('refuses at once when redeploy would refuse', async () => {
    control.prepare.mockRejectedValue(new Error('the images or Dockerfiles changed since the approval'));
    await expect(lookup('workloads-redeploy')!.handler(args, agent)).rejects.toThrow(/changed since the approval/);
  });
});
