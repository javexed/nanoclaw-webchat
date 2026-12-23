/**
 * Per-room access control.
 *
 * Webchat rooms are messaging_groups rows wired to one or more agent groups
 * via messaging_group_agents. A user has access to a room only if they have
 * access to EVERY agent wired to it. A room carries every wired agent's
 * replies (and, with turn traces on, their stored tool inputs and outputs),
 * and a message sent into it reaches every wired agent — so reaching one
 * agent must not open a room shared with an agent the user may not use.
 * Agent-group access is delegated to the cross-channel permissions module so
 * the policy stays consistent with command-gate, approvals, etc.
 */
import { canAccessAgentGroup } from '../../modules/permissions/access.js';
import { getAgentsForWebchatRoom } from './db.js';
import type { WebchatRoom } from './db.js';
import { hasAdminPrivilege, isGlobalAdmin, isOwner } from './roles.js';
import { filterAsync } from './async-array.js';
import { getMessagingGroup, getMessagingGroupByPlatform } from '../../db/messaging-groups.js';

export async function canAccessRoom(userId: string, roomId: string): Promise<boolean> {
  const agents = await getAgentsForWebchatRoom(roomId);
  // A room whose last agent was deleted: only owners see it (to add an agent or delete it).
  if (agents.length === 0) return isOwner(userId);
  for (const a of agents) {
    if (!(await canAccessAgentGroup(userId, a.id)).allowed) return false;
  }
  return true;
}

export async function filterRoomsForUser<T extends WebchatRoom>(userId: string, rooms: T[]): Promise<T[]> {
  // filterAsync, not filter: canAccessRoom is async now, and a native filter
  // would test the PROMISE — keeping every room for every user.
  return filterAsync(rooms, (r) => canAccessRoom(userId, r.id));
}

/**
 * Authorize the global-archive / unarchive operation on a room. Wider than
 * just access (any member can SEE a room) but narrower than full owner-only
 * — scoped admins of any agent wired to the room can archive too. Owner +
 * global admin always pass.
 */
export async function canArchiveRoom(userId: string, roomId: string): Promise<boolean> {
  if ((await isOwner(userId)) || (await isGlobalAdmin(userId))) return true;
  const agents = await getAgentsForWebchatRoom(roomId);
  for (const a of await agents) {
    if (await hasAdminPrivilege(userId, a.id)) return true;
  }
  return false;
}

/**
 * A webchat room's own id (its platform id, e.g. "support-desk") for a
 * reference that may be that id or the room's internal messaging-group id —
 * agents see the latter as their destination's target. Null when no webchat
 * room matches.
 */
export async function webchatRoomId(ref: string): Promise<string | null> {
  const r = String(ref ?? '').trim();
  if (!r) return null;
  if (await getMessagingGroupByPlatform('webchat', r)) return r;
  const mg = await getMessagingGroup(r);
  return mg && mg.channel_type === 'webchat' ? mg.platform_id : null;
}

/** canAccessRoom for a reference that may be a room id or its messaging-group id. */
export async function canAccessRoomRef(userId: string, ref: string): Promise<boolean> {
  const id = await webchatRoomId(ref);
  return id ? canAccessRoom(userId, id) : false;
}
