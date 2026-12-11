// Whose conversation a session is, for agent-to-agent routing (agent-route.ts).
// Its own file, with no imports beyond a type, so the module that registers it
// (user-credentials) does not have to import the router and its approval
// dependencies: that cycle left `approvalHandlers` uninitialized at load.
import type { Session } from '../../types.js';

/**
 * For installs where room members get their own session with an agent (and
 * run it under their own credentials). Without a registration every session
 * counts as the agent's common one, as upstream.
 */
export interface A2aSessionOwnership {
  /** The person a session belongs to, or null for one of the agent's common sessions. */
  ownerOf(session: Session): string | null;
  /** The receiving agent's session for this person (made if need be), or null for its common one. */
  memberSession(targetAgentGroupId: string, owner: string, source: Session): Promise<Session | null>;
}

let ownership: A2aSessionOwnership | null = null;

export function registerA2aSessionOwnership(o: A2aSessionOwnership | null): void {
  ownership = o;
}

export function a2aSessionOwnership(): A2aSessionOwnership | null {
  return ownership;
}
