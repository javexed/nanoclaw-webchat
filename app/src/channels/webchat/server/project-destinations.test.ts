import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../../../types.js';

const mockGetSessions = vi.fn();
const mockWriteDestinations = vi.fn();

vi.mock('../../../db/sessions.js', () => ({
  getSessionsByAgentGroup: (...a: unknown[]) => mockGetSessions(...a),
}));
vi.mock('../../../modules/agent-to-agent/write-destinations.js', () => ({
  writeDestinations: (...a: unknown[]) => mockWriteDestinations(...a),
}));

import { projectDestinationsToActiveSessions } from './project-destinations.js';

const s = (id: string, status: string): Session => ({ id, agent_group_id: 'ag-1', status }) as Session;

afterEach(() => vi.clearAllMocks());

describe('projectDestinationsToActiveSessions', () => {
  it('projects to active sessions only', async () => {
    mockGetSessions.mockResolvedValue([s('sess-a', 'active'), s('sess-b', 'stale'), s('sess-c', 'active')]);
    await projectDestinationsToActiveSessions('ag-1');
    expect(mockWriteDestinations.mock.calls).toEqual([
      ['ag-1', 'sess-a'],
      ['ag-1', 'sess-c'],
    ]);
  });

  it('keeps going when one session fails', async () => {
    mockGetSessions.mockResolvedValue([s('sess-a', 'active'), s('sess-b', 'active')]);
    mockWriteDestinations.mockRejectedValueOnce(new Error('locked'));
    await expect(projectDestinationsToActiveSessions('ag-1')).resolves.toBeUndefined();
    expect(mockWriteDestinations).toHaveBeenCalledTimes(2);
  });

  it('does nothing when the group has no sessions', async () => {
    mockGetSessions.mockResolvedValue([]);
    await projectDestinationsToActiveSessions('ag-1');
    expect(mockWriteDestinations).not.toHaveBeenCalled();
  });
});
