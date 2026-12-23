/**
 * Workload networks made by NanoClaw before their bridges were named
 * (docker.ts createInternalNetwork): internal, NanoClaw's label and subnet,
 * but on Docker's own `br-<id>` bridge and, mostly, with Docker's choice of
 * gateway (the first address of the ip-range). The host rules
 * (deploy/workloads-host-rules.sh) match workload bridges by name (`ncw+`):
 * on such a network only their source-range rule applies (IPv4, 198.18.0.0/15),
 * so a container that can forge its source address (NET_RAW added back)
 * reaches the host, and the egress proxy's port is not reachable at all.
 *
 * Docker can't rename a bridge, so the network is made again in the expected
 * shape: every container on it (running or stopped: a stopped one keeps the
 * old network's id and would not start again) is disconnected, the network
 * removed and created again, and each container connected again with its
 * address and aliases. A running container is off the network for that
 * moment (about a second). What is off it is written down first, so a host
 * stopped half-way puts it back when it starts again (finishNetworks). Only on this host: a worker's networks were always
 * made in the expected shape (worker-main.ts refuseNetworkCreate).
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';
import { log } from '../../log.js';
import { subnetFor } from './override.js';

/** `docker …` here: stdout, rejects on failure. */
export type DockerRun = (args: string[]) => Promise<string>;

interface NetworkJson {
  Name: string;
  Internal: boolean;
  Labels?: Record<string, string> | null;
  Options?: Record<string, string> | null;
  IPAM?: { Config?: Array<{ Subnet?: string; IPRange?: string; Gateway?: string }> | null };
}

interface Attached {
  id: string;
  name: string;
  running: boolean;
  ip: string;
  aliases: string[];
}

/** One of ours, in the old shape: only the bridge name (and the gateway Docker picked) differ. */
export function isLegacyNetwork(n: NetworkJson, idx: number, slug: string): boolean {
  const want = subnetFor(idx);
  const ipam = n.IPAM?.Config ?? [];
  if (ipam.length !== 1) return false;
  const [c] = ipam;
  const dockerGateway = `${want.prefix}.128`;
  return (
    n.Labels?.['nanoclaw-workloads'] === slug &&
    n.Internal === true &&
    !n.Options?.['com.docker.network.bridge.name'] &&
    c.Subnet === want.subnet &&
    c.IPRange === want.ipRange &&
    (c.Gateway === want.gateway || c.Gateway === dockerGateway)
  );
}

export async function inspectNetwork(docker: DockerRun, name: string): Promise<NetworkJson | null> {
  const out = await docker(['network', 'inspect', name, '--format', '{{json .}}']).catch(() => null);
  if (out === null) return null;
  return JSON.parse(out) as NetworkJson;
}

/** Every container on the network, stopped ones too, with what it holds there. */
async function attached(docker: DockerRun, network: string): Promise<Attached[]> {
  const ids = (await docker(['ps', '-a', '-q', '--no-trunc', '--filter', `network=${network}`]))
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const out: Attached[] = [];
  for (const id of ids) {
    const full = JSON.parse(await docker(['inspect', id, '--format', '{{json .}}'])) as {
      Name: string;
      State?: { Running?: boolean };
      NetworkSettings?: {
        Networks?: Record<
          string,
          { IPAMConfig?: { IPv4Address?: string } | null; IPAddress?: string; Aliases?: string[] | null }
        >;
      };
    };
    const c = {
      name: full.Name,
      running: full.State?.Running === true,
      net: full.NetworkSettings?.Networks?.[network],
    };
    const ip = c.net?.IPAMConfig?.IPv4Address || (c.running ? c.net?.IPAddress : '') || '';
    out.push({
      id,
      name: c.name.replace(/^\//, ''),
      running: c.running,
      ip,
      aliases: c.net?.Aliases ?? [],
    });
  }
  return out;
}

async function connect(docker: DockerRun, network: string, c: Attached): Promise<void> {
  await docker([
    'network',
    'connect',
    ...(c.ip ? ['--ip', c.ip] : []),
    ...c.aliases.flatMap((a) => ['--alias', a]),
    network,
    c.id,
  ]);
}

/** What a network being remade had on it, while that is under way: `<network>.json` each. */
const journalDir = (): string => path.join(DATA_DIR, 'workloads-networks');
const journals = (): string[] => {
  try {
    return fs.readdirSync(journalDir()).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
};

/** A remake was cut off, or a container could not be put back. */
export const unfinishedNetworks = (): boolean => journals().length > 0;

/**
 * Put back what a cut-off remake left off its network: the network made again
 * if it is gone, each container that still exists and is not on it connected.
 * What cannot be done now is kept for the next sweep. Never throws.
 */
export async function finishNetworks(
  docker: DockerRun,
  create: (name: string, idx: number) => Promise<void>,
): Promise<void> {
  for (const f of journals()) {
    const file = path.join(journalDir(), f);
    try {
      const { name, idx, on } = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
        name: string;
        idx: number;
        on: Attached[];
      };
      const have = (await docker(['network', 'ls', '--format', '{{.Name}}'])).split('\n').map((s) => s.trim());
      if (!have.includes(name)) await create(name, idx);
      const exists = new Set((await docker(['ps', '-a', '-q', '--no-trunc'])).split('\n').map((s) => s.trim()));
      const there = new Set((await attached(docker, name)).map((c) => c.id));
      for (const c of on) if (exists.has(c.id) && !there.has(c.id)) await connect(docker, name, c);
      fs.rmSync(file, { force: true });
      log.info('Workload network: finished a remake that was cut off', { network: name });
    } catch (err) {
      log.warn('Workload network: containers still off it', { file: f, err: String(err).slice(0, 200) });
    }
  }
}

/**
 * Make a legacy network again in the expected shape (`create` makes it),
 * keeping every container on it. Throws with the exact fix when it can't.
 */
export async function migrateLegacyNetwork(
  docker: DockerRun,
  name: string,
  idx: number,
  create: () => Promise<void>,
): Promise<{ containers: string[] }> {
  const on = await attached(docker, name);
  const gateway = subnetFor(idx).gateway;
  const clash = on.find((c) => c.ip === gateway);
  if (clash)
    throw new Error(
      `workload network ${name} needs remaking, but ${clash.name} holds ${gateway}: remove that container, then deploy again`,
    );
  const journal = path.join(journalDir(), `${name}.json`);
  if (on.length) {
    fs.mkdirSync(journalDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(journal, JSON.stringify({ name, idx, on }), { mode: 0o600 });
  }
  let made = false;
  try {
    for (const c of on) await docker(['network', 'disconnect', '-f', name, c.id]);
    await docker(['network', 'rm', name]);
    await create().catch((err) => {
      throw new Error(
        `workload network ${name} was removed but not made again (${String((err as Error).message ?? err).slice(0, 200)}): deploy its stacks again`,
      );
    });
    made = true;
  } finally {
    // Put every container back: on the new network, or on the old one when it could not be removed.
    // Which are off it is asked, not assumed: a disconnect can fail after it was done.
    const failed: string[] = [];
    const there = new Set(on.length && !made ? (await attached(docker, name).catch(() => [])).map((c) => c.id) : []);
    for (const c of on.filter((x) => !there.has(x.id)))
      await connect(docker, name, c).catch((err) => {
        failed.push(c.name);
        log.warn('Workload network: container not reconnected', {
          network: name,
          container: c.name,
          err: String(err).slice(0, 200),
        });
      });
    if (!failed.length) fs.rmSync(journal, { force: true });
    if (made && failed.length)
      // eslint-disable-next-line no-unsafe-finally
      throw new Error(
        `workload network ${name} was remade, but ${failed.join(', ')} could not join it again: \`ncl workloads down\` then \`start\` its stack`,
      );
  }
  log.info('Workload network remade with its bridge name', { network: name, containers: on.length });
  return { containers: on.map((c) => c.name) };
}
