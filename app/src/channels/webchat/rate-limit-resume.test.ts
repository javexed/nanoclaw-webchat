import { describe, expect, it, vi } from 'vitest';

vi.mock('../../session-manager.js', () => ({ writeSessionMessage: vi.fn() }));

import { log } from '../../log.js';
import { queueRateLimitResume, RESUME_DELAY_MS } from './rate-limit-resume.js';

const NOW = Date.parse('2026-10-08T20:00:00.000Z');
const RESET = Date.parse('2026-10-08T22:30:00.000Z');
const target = { agentGroupId: 'ag-1', sessionId: 'sess-1', resetsAt: RESET };

describe('resuming after a rate limit', () => {
  it('queues one message in the same session, due just after the reset', async () => {
    const write = vi.fn(async () => {});
    await queueRateLimitResume(target, NOW, write);
    expect(write).toHaveBeenCalledTimes(1);
    const [group, sess, msg] = write.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect([group, sess]).toEqual(['ag-1', 'sess-1']);
    expect(msg.processAfter).toBe(new Date(RESET + RESUME_DELAY_MS).toISOString());
    expect(msg.id).toBe(`rate-limit-resume-${RESET}`);
    expect(JSON.parse(msg.content as string).sender).toBe('system');
  });

  it('is due soon when the reset has already passed', async () => {
    const write = vi.fn(async () => {});
    await queueRateLimitResume({ ...target, resetsAt: NOW - 60_000 }, NOW, write);
    const msg = (write.mock.calls[0] as unknown as [string, string, Record<string, unknown>])[2];
    expect(msg.processAfter).toBe(new Date(NOW + RESUME_DELAY_MS).toISOString());
  });

  it('a second queue for the same reset (same id) is swallowed', async () => {
    const write = vi.fn(async () => {
      throw new Error('UNIQUE constraint failed');
    });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    await expect(queueRateLimitResume(target, NOW, write)).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    // Any other failure means nothing will resume, though the person was told so.
    await queueRateLimitResume(target, NOW, async () => Promise.reject(new Error('disk full')));
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
