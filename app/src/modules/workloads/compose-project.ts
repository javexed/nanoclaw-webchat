/**
 * Workloads made before compose_project existed (migration
 * webchat-workload-compose-project) have it NULL. Some installs named their
 * Compose projects from the last 8 letters and digits of the agent group id
 * (legacyComposeProject), others from a hash of the whole id
 * (store.ts defaultComposeProject). Which one a stack's containers and volumes
 * carry is read from Docker, never assumed: a row takes the legacy name only
 * when something exists under it and nothing under the default name;
 * otherwise it takes the default. A node that can't be asked is tried again
 * at the next sweep, and its rows keep the default meanwhile (projectName).
 */
import { INSTALL_SLUG } from '../../config.js';
import { getDb } from '../../db/connection.js';
import { log } from '../../log.js';

import { dockerOn } from './docker.js';
import { defaultComposeProject } from './store.js';

export function legacyComposeProject(installSlug: string, agentGroupId: string, name: string): string {
  const group = agentGroupId
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-8);
  return `nc-${installSlug}-${group}-${name}`;
}

export interface AdoptDeps {
  /** Whether any container or volume carries this Compose project; null: the node could not be asked. */
  found: (node: string, project: string) => Promise<boolean | null>;
}

const label = (project: string) => `label=com.docker.compose.project=${project}`;

const defaults: AdoptDeps = {
  found: async (node, project) => {
    try {
      const c = await dockerOn(node, ['ps', '-a', '-q', '--filter', label(project)], { timeoutMs: 30_000 });
      if (c.stdout.trim()) return true;
      const v = await dockerOn(node, ['volume', 'ls', '-q', '--filter', label(project)], { timeoutMs: 30_000 });
      return v.stdout.trim() !== '';
    } catch {
      return null;
    }
  },
};

/** Give every row without a Compose project the name its stack actually has. Returns how many were set. */
export async function adoptComposeProjects(deps: AdoptDeps = defaults): Promise<number> {
  const rows = (await getDb().all(
    `SELECT id, agent_group_id, name, node FROM workloads WHERE compose_project IS NULL AND state != 'deleted'`,
  )) as { id: string; agent_group_id: string; name: string; node: string }[];
  let set = 0;
  for (const r of rows) {
    const legacy = legacyComposeProject(INSTALL_SLUG, r.agent_group_id, r.name);
    const def = defaultComposeProject(r.agent_group_id, r.name);
    let name = def;
    if (legacy !== def) {
      const atLegacy = await deps.found(r.node, legacy);
      if (atLegacy === null) continue;
      if (atLegacy) {
        const atDefault = await deps.found(r.node, def);
        if (atDefault === null) continue;
        if (!atDefault) name = legacy;
      }
    }
    await getDb().run('UPDATE workloads SET compose_project = ? WHERE id = ? AND compose_project IS NULL', name, r.id);
    set++;
    if (name === legacy) log.info('Workloads: kept the legacy Compose project', { id: r.id, project: name });
  }
  return set;
}
