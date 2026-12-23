/**
 * A workload network made before bridges were named is made again in the
 * expected shape, keeping its containers; anything else stays refused.
 */
import { describe, expect, it } from 'vitest';

import { INSTALL_SLUG } from '../../config.js';
import { bridgeName, networkName, remakeIfLegacy, remakeLegacyNetworks } from './docker.js';
import { isLegacyNetwork, migrateLegacyNetwork, unfinishedNetworks, type DockerRun } from './network-migrate.js';

const IDX = 7;
const NAME = networkName(IDX);

const legacy = (over: Record<string, unknown> = {}) => ({
  Name: NAME,
  Internal: true,
  Labels: { 'nanoclaw-workloads': INSTALL_SLUG },
  Options: {},
  IPAM: { Config: [{ Subnet: '198.18.7.0/24', IPRange: '198.18.7.128/25', Gateway: '198.18.7.128' }] },
  ...over,
});

interface Ctr {
  name: string;
  running: boolean;
  net: { IPAMConfig?: { IPv4Address?: string } | null; IPAddress?: string; Aliases?: string[] } | null;
}

/** Docker stood in: one network, some containers, every call recorded. */
function fakeDocker(net: ReturnType<typeof legacy> | null, ctrs: Record<string, Ctr>, failCreate = false) {
  const calls: string[][] = [];
  let current = net;
  const docker: DockerRun = async (args) => {
    calls.push(args);
    const [a, b] = args;
    if (a === 'network' && b === 'inspect') {
      if (!current) throw new Error('no such network');
      return JSON.stringify(current);
    }
    if (a === 'network' && b === 'ls') return current ? current.Name : '';
    if (a === 'ps')
      return Object.keys(ctrs)
        .filter((id) => ctrs[id].net || !args.includes('--filter'))
        .join('\n');
    if (a === 'inspect') {
      const c = ctrs[args[1]];
      return JSON.stringify({
        Name: `/${c.name}`,
        State: { Running: c.running },
        NetworkSettings: { Networks: c.net ? { [NAME]: c.net } : {} },
      });
    }
    if (a === 'network' && b === 'disconnect') {
      ctrs[args[4]].net = null;
      return '';
    }
    if (a === 'network' && b === 'rm') {
      current = null;
      return '';
    }
    if (a === 'network' && b === 'create') {
      if (failCreate) throw new Error('create failed');
      current = legacy({ Options: { 'com.docker.network.bridge.name': bridgeName(IDX) } });
      return '';
    }
    if (a === 'network' && b === 'connect') {
      if (!current) throw new Error('no such network');
      const id = args.at(-1)!;
      const ip = args.includes('--ip') ? args[args.indexOf('--ip') + 1] : undefined;
      const aliases = args.flatMap((x, i) => (args[i - 1] === '--alias' ? [x] : []));
      ctrs[id].net = { IPAMConfig: ip ? { IPv4Address: ip } : null, Aliases: aliases };
      return '';
    }
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { docker, calls };
}

describe('which networks count as ours in the old shape', () => {
  it('ours: label, internal, subnet and range, no bridge name, either gateway', () => {
    expect(isLegacyNetwork(legacy(), IDX, INSTALL_SLUG)).toBe(true);
    const ipam = { Config: [{ Subnet: '198.18.7.0/24', IPRange: '198.18.7.128/25', Gateway: '198.18.7.1' }] };
    expect(isLegacyNetwork(legacy({ IPAM: ipam }), IDX, INSTALL_SLUG)).toBe(true);
  });

  it('anything else is not: another install, not internal, a bridge name, another subnet or gateway', () => {
    expect(isLegacyNetwork(legacy({ Labels: { 'nanoclaw-workloads': 'other' } }), IDX, INSTALL_SLUG)).toBe(false);
    expect(isLegacyNetwork(legacy({ Labels: null }), IDX, INSTALL_SLUG)).toBe(false);
    expect(isLegacyNetwork(legacy({ Internal: false }), IDX, INSTALL_SLUG)).toBe(false);
    expect(
      isLegacyNetwork(legacy({ Options: { 'com.docker.network.bridge.name': 'docker0' } }), IDX, INSTALL_SLUG),
    ).toBe(false);
    expect(
      isLegacyNetwork(
        legacy({ IPAM: { Config: [{ Subnet: '10.0.0.0/24', IPRange: '10.0.0.128/25', Gateway: '10.0.0.1' }] } }),
        IDX,
        INSTALL_SLUG,
      ),
    ).toBe(false);
    expect(
      isLegacyNetwork(
        legacy({ IPAM: { Config: [{ Subnet: '198.18.7.0/24', IPRange: '198.18.7.128/25', Gateway: '198.18.7.9' }] } }),
        IDX,
        INSTALL_SLUG,
      ),
    ).toBe(false);
    expect(isLegacyNetwork(legacy(), 8, INSTALL_SLUG)).toBe(false);
  });
});

describe('remaking a legacy network', () => {
  it('with no containers: removed and made again on its named bridge', async () => {
    const { docker, calls } = fakeDocker(legacy(), {});
    expect(await remakeIfLegacy(IDX, docker)).toBe(true);
    expect(calls.map((c) => c.slice(0, 2).join(' '))).toEqual([
      'network inspect',
      'ps -a',
      'network rm',
      'network create',
    ]);
    const create = calls.find((c) => c[1] === 'create')!;
    expect(create).toContain(`com.docker.network.bridge.name=${bridgeName(IDX)}`);
    expect(create).toContain('--internal');
    expect(create[create.indexOf('--gateway') + 1]).toBe('198.18.7.1');
  });

  it('with stopped and running containers: each joins again with its address and aliases', async () => {
    const ctrs: Record<string, Ctr> = {
      web: {
        name: 'nc-x-notes-web-1',
        running: false,
        net: { IPAMConfig: { IPv4Address: '198.18.7.130' }, Aliases: ['nc-x-notes-web-1', 'web'] },
      },
      db: {
        name: 'nc-x-notes-db-1',
        running: true,
        net: { IPAMConfig: { IPv4Address: '198.18.7.131' }, Aliases: ['db'] },
      },
      agent: { name: 'ncl-x-sess', running: true, net: { IPAMConfig: null, IPAddress: '198.18.7.200', Aliases: [] } },
    };
    const { docker, calls } = fakeDocker(legacy(), ctrs);
    expect(await remakeIfLegacy(IDX, docker)).toBe(true);
    const order = calls
      .map((c) => c.slice(0, 2).join(' '))
      .filter((c) => c.startsWith('network ') && c !== 'network inspect');
    expect(order).toEqual([
      'network disconnect',
      'network disconnect',
      'network disconnect',
      'network rm',
      'network create',
      'network connect',
      'network connect',
      'network connect',
    ]);
    expect(ctrs.web.net).toEqual({ IPAMConfig: { IPv4Address: '198.18.7.130' }, Aliases: ['nc-x-notes-web-1', 'web'] });
    expect(ctrs.db.net).toEqual({ IPAMConfig: { IPv4Address: '198.18.7.131' }, Aliases: ['db'] });
    // A running container without a fixed address keeps the one it had.
    expect(ctrs.agent.net?.IPAMConfig?.IPv4Address).toBe('198.18.7.200');
  });

  it('a network in the expected shape, or none, is left alone', async () => {
    const shaped = fakeDocker(legacy({ Options: { 'com.docker.network.bridge.name': bridgeName(IDX) } }), {});
    expect(await remakeIfLegacy(IDX, shaped.docker)).toBe(false);
    expect(shaped.calls).toHaveLength(1);
    expect(await remakeIfLegacy(IDX, fakeDocker(null, {}).docker)).toBe(false);
  });

  it('a foreign network is never touched', async () => {
    const foreign = fakeDocker(legacy({ Labels: { 'nanoclaw-workloads': 'someone-else' } }), {
      c: { name: 'theirs', running: true, net: { IPAMConfig: { IPv4Address: '198.18.7.140' } } },
    });
    expect(await remakeIfLegacy(IDX, foreign.docker)).toBe(false);
    expect(foreign.calls.map((c) => c[1])).toEqual(['inspect']);
  });

  it('refuses, untouched, when a container holds the new gateway address', async () => {
    const { docker, calls } = fakeDocker(legacy(), {
      c: { name: 'odd', running: true, net: { IPAMConfig: { IPv4Address: '198.18.7.1' } } },
    });
    await expect(migrateLegacyNetwork(docker, NAME, IDX, async () => undefined)).rejects.toThrow(
      /odd holds 198\.18\.7\.1/,
    );
    expect(calls.some((c) => c[1] === 'disconnect' || c[1] === 'rm')).toBe(false);
  });

  it('when a container cannot be taken off, the ones already off go back on and nothing is removed', async () => {
    const ctrs: Record<string, Ctr> = {
      a: { name: 'a', running: true, net: { IPAMConfig: { IPv4Address: '198.18.7.130' }, Aliases: ['a'] } },
      b: { name: 'b', running: true, net: { IPAMConfig: { IPv4Address: '198.18.7.131' }, Aliases: ['b'] } },
    };
    const { docker, calls } = fakeDocker(legacy(), ctrs);
    const stuck: DockerRun = (args) =>
      args[1] === 'disconnect' && args[4] === 'b' ? Promise.reject(new Error('daemon busy')) : docker(args);
    await expect(remakeIfLegacy(IDX, stuck)).rejects.toThrow('daemon busy');
    expect(ctrs.a.net?.IPAMConfig?.IPv4Address).toBe('198.18.7.130');
    expect(ctrs.b.net?.IPAMConfig?.IPv4Address).toBe('198.18.7.131');
    expect(calls.some((c) => c[1] === 'rm')).toBe(false);
    expect(calls.filter((c) => c[1] === 'connect')).toHaveLength(1);
  });

  it('a host stopped half-way puts everything back when it starts again', async () => {
    for (const at of ['disconnect', 'rm', 'create', 'connect']) {
      const ctrs: Record<string, Ctr> = {
        a: { name: 'a', running: true, net: { IPAMConfig: { IPv4Address: '198.18.7.130' }, Aliases: ['a'] } },
        b: { name: 'b', running: true, net: { IPAMConfig: { IPv4Address: '198.18.7.131' }, Aliases: ['b'] } },
      };
      const { docker } = fakeDocker(legacy(), ctrs);
      // From this step on nothing reaches Docker, not even the putting back: as good as killed.
      let dead = false;
      const dying: DockerRun = async (args) => {
        const out = dead ? '' : await docker(args);
        if (args[1] === at) dead = true;
        if (dead) throw new Error('killed');
        return out;
      };
      await expect(remakeIfLegacy(IDX, dying), at).rejects.toThrow();
      expect(unfinishedNetworks(), at).toBe(true);
      await remakeLegacyNetworks(docker);
      expect(unfinishedNetworks(), at).toBe(false);
      expect(ctrs.a.net?.IPAMConfig?.IPv4Address, at).toBe('198.18.7.130');
      expect(ctrs.b.net?.IPAMConfig?.IPv4Address, at).toBe('198.18.7.131');
      expect(await remakeIfLegacy(IDX, docker), at).toBe(false);
    }
  });

  it('when the new network cannot be made, says so and leaves the containers waiting for the next deploy', async () => {
    const ctrs: Record<string, Ctr> = {
      web: { name: 'w', running: false, net: { IPAMConfig: { IPv4Address: '198.18.7.130' }, Aliases: [] } },
    };
    const { docker } = fakeDocker(legacy(), ctrs, true);
    await expect(remakeIfLegacy(IDX, docker)).rejects.toThrow(
      /removed but not made again \(create failed\): deploy its stacks again/,
    );
  });

  it('the sweep after a start remakes each of ours and reports what it did', async () => {
    const { docker } = fakeDocker(legacy(), {});
    expect(await remakeLegacyNetworks(docker)).toEqual([NAME]);
  });
});
