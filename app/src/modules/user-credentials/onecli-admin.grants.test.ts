/**
 * The two ways OneCLI records which secrets an agent holds. Response shapes are
 * the ones 1.42.0 and 1.45.0 gave (onecli-admin.live.test.ts asks a real one).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cli = vi.hoisted(() => ({ calls: [] as string[][] }));
vi.mock('child_process', () => ({
  execFile: (_c: string, args: string[], _o: unknown, cb: (e: null, r: { stdout: string; stderr: string }) => void) => {
    cli.calls.push(args);
    cb(null, { stdout: JSON.stringify({ data: args[1] === 'secrets' ? ['old-1'] : {} }), stderr: '' });
  },
}));

const { realOnecliAdmin, __allowOnecliForTest, __resetGrantsProbeForTest, NO_ALL_MODE } =
  await import('./onecli-admin.js');
__allowOnecliForTest();

let held: string[] | null = [];
let requests: string[] = [];
let refuse: number | null = null;
beforeEach(() => {
  vi.stubEnv('ONECLI_URL', 'http://127.0.0.1:1');
  vi.stubEnv('NANOCLAW_GATEWAY_PROVIDER', 'onecli');
  __resetGrantsProbeForTest();
  cli.calls = [];
  requests = [];
  refuse = null;
  vi.stubGlobal('fetch', async (url: string, init: { method: string }) => {
    const path = new URL(url).pathname;
    requests.push(`${init.method} ${path.replace('/v1/agents/', '')}`);
    const reply = (status: number, body?: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), { status });
    if (held === null)
      return reply(404, { error: { type: 'invalid_request_error', message: `Unrecognized request URL (${path})` } });
    if (refuse) return reply(refuse, { error: { message: 'no' } });
    if (!path.includes('/a1/')) return reply(404, { error: { type: 'not_found_error', message: 'Agent not found.' } });
    if (init.method === 'GET')
      return reply(200, { mode: 'grants', connections: [], secrets: held.map((secretId) => ({ secretId })) });
    return reply(init.method === 'PUT' ? 200 : 204, init.method === 'PUT' ? {} : undefined);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('a gateway with grants (1.44 and newer)', () => {
  beforeEach(() => void (held = ['keep', 'drop']));

  it('reads grants and never runs a removed command', async () => {
    expect(await realOnecliAdmin.usesGrants()).toBe(true);
    expect(await realOnecliAdmin.listAgentSecretIds('a1')).toEqual(['keep', 'drop']);
    await realOnecliAdmin.setSecretMode('a1', 'selective');
    expect(cli.calls).toEqual([]);
  });

  it('writes only the difference, additions first', async () => {
    await realOnecliAdmin.setSecrets('a1', ['keep', 'new', 'new']);
    expect(requests).toEqual(['GET a1/grants', 'PUT a1/grants/secrets/new', 'DELETE a1/grants/secrets/drop']);
  });

  it('can leave an agent with nothing', async () => {
    await realOnecliAdmin.setSecrets('a1', []);
    expect(requests.filter((r) => r.startsWith('DELETE'))).toHaveLength(2);
  });

  it('refuses `all` mode', async () => {
    await expect(realOnecliAdmin.setSecretMode('a1', 'all')).rejects.toThrow(NO_ALL_MODE);
  });

  it('reports a failure rather than falling back to the old commands', async () => {
    await expect(realOnecliAdmin.listAgentSecretIds('gone')).rejects.toThrow('404');
    refuse = 500;
    await expect(realOnecliAdmin.setSecrets('a1', ['x'])).rejects.toThrow('500');
    await expect(realOnecliAdmin.usesGrants()).rejects.toThrow('500');
    expect(cli.calls).toEqual([]);
  });
});

describe('a gateway without grants (1.43 and older)', () => {
  beforeEach(() => void (held = null));

  it('uses the per-agent list and mode', async () => {
    expect(await realOnecliAdmin.usesGrants()).toBe(false);
    expect(await realOnecliAdmin.listAgentSecretIds('a1')).toEqual(['old-1']);
    await realOnecliAdmin.setSecrets('a1', ['x', 'y']);
    await realOnecliAdmin.setSecretMode('a1', 'all');
    expect(cli.calls).toEqual([
      ['agents', 'secrets', '--id', 'a1'],
      ['agents', 'set-secrets', '--id', 'a1', '--secret-ids', 'x,y'],
      ['agents', 'set-secret-mode', '--id', 'a1', '--mode', 'all'],
    ]);
  });
});

it('asks nothing of OneCLI when another gateway is selected', async () => {
  vi.stubEnv('NANOCLAW_GATEWAY_PROVIDER', 'iron-proxy');
  expect(await realOnecliAdmin.usesGrants()).toBe(false);
  expect(requests).toEqual([]);
});
