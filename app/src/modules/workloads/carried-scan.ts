/**
 * Which services of a workload made before carried_caps existed (NULL: not
 * checked) keep the capabilities ordinary images need (carried-caps.ts). Read
 * from Docker, never assumed: a service is carried only when its container
 * exists and ran without cap_drop: ALL, i.e. with Docker's default set, which
 * its image may rely on. A stack whose containers already drop ALL, or have
 * gone, carries nothing. Checked once per row (the result is stored, an empty
 * list included); a node that can't be asked is tried at the next sweep, and
 * so is a row whose Compose project is not known yet (compose-project.ts):
 * under a guessed name its containers would seem gone.
 */
import { getDb } from '../../db/connection.js';
import { log } from '../../log.js';

import { dockerOn, projectName } from './docker.js';

export interface ScanDeps {
  /** Service name → whether its container drops ALL; null: the node could not be asked. */
  capDrops: (node: string, project: string) => Promise<Map<string, boolean> | null>;
}

const defaults: ScanDeps = {
  capDrops: async (node, project) => {
    try {
      const ids = (
        await dockerOn(node, ['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${project}`], {
          timeoutMs: 30_000,
        })
      ).stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const out = new Map<string, boolean>();
      if (!ids.length) return out;
      const { stdout } = await dockerOn(
        node,
        [
          'inspect',
          '--format',
          '{{index .Config.Labels "com.docker.compose.service"}} {{json .HostConfig.CapDrop}}',
          ...ids,
        ],
        { timeoutMs: 30_000 },
      );
      for (const line of stdout.split('\n')) {
        const at = line.indexOf(' ');
        if (at <= 0) continue;
        const drops = (JSON.parse(line.slice(at + 1)) as string[] | null) ?? [];
        const all = drops.some((c) => c.toUpperCase() === 'ALL');
        const name = line.slice(0, at);
        // Two containers of one service (scale, a leftover): carried only if neither drops ALL.
        out.set(name, (out.get(name) ?? false) || all);
      }
      return out;
    } catch {
      return null;
    }
  },
};

/** Record carried services for every unchecked row. Returns how many rows were checked. */
export async function scanCarriedCaps(deps: ScanDeps = defaults): Promise<number> {
  const rows = (await getDb().all(
    `SELECT id, agent_group_id, name, node, compose_project, stack_json FROM workloads
      WHERE carried_caps IS NULL AND compose_project IS NOT NULL AND state != 'deleted'`,
  )) as {
    id: string;
    agent_group_id: string;
    name: string;
    node: string;
    compose_project: string | null;
    stack_json: string;
  }[];
  let checked = 0;
  for (const r of rows) {
    const drops = await deps.capDrops(
      r.node,
      projectName({ agentGroupId: r.agent_group_id, name: r.name, composeProject: r.compose_project }),
    );
    if (!drops) continue;
    let services: string[] = [];
    try {
      services = Object.keys(
        (JSON.parse(r.stack_json) as { compose?: { services?: Record<string, unknown> } }).compose?.services ?? {},
      );
    } catch {
      /* unreadable: nothing carried */
    }
    const carried = services.filter((s) => drops.get(s) === false).sort();
    await getDb().run(
      'UPDATE workloads SET carried_caps = ? WHERE id = ? AND carried_caps IS NULL',
      JSON.stringify(carried),
      r.id,
    );
    checked++;
    if (carried.length) log.info('Workloads: capabilities carried over', { id: r.id, services: carried });
  }
  return checked;
}
