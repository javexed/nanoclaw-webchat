// Restart-free destination refresh for running sessions.
//
// Projects an agent group's destination map into its ACTIVE sessions only, so
// a container that is already up can address a peer added after it spawned
// (adding an agent to a shared room must not leave the peers answering
// "Unknown destination" until their next respawn). Closed sessions are skipped:
// they pick the map up on their next spawn anyway. One session failing does
// not stop the others.
import { getSessionsByAgentGroup } from '../../../db/sessions.js';
import { log } from '../../../log.js';
import { writeDestinations } from '../../../modules/agent-to-agent/write-destinations.js';

export async function projectDestinationsToActiveSessions(agentGroupId: string): Promise<void> {
  for (const s of await getSessionsByAgentGroup(agentGroupId)) {
    if (s.status !== 'active') continue;
    try {
      await writeDestinations(agentGroupId, s.id);
    } catch (err) {
      log.warn('projectDestinationsToActiveSessions failed; agent picks it up on next spawn', {
        agentGroupId,
        sessionId: s.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
