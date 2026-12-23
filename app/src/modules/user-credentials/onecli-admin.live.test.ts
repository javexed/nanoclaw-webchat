/**
 * The admin wrapper against a REAL OneCLI, the one thing the fakes cannot
 * check: a release once shipped commands its own pinned gateway had removed.
 * Skipped unless pointed at a throwaway gateway with an empty vault:
 *
 *   ONECLI_LIVE_TEST_URL=http://127.0.0.1:12254 pnpm exec vitest run onecli-admin.live
 *
 * It creates and deletes agents and secrets there. Never aim it at one in use.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const URL_ = process.env.ONECLI_LIVE_TEST_URL;

describe.skipIf(!URL_)('onecli-admin against a real gateway', () => {
  let admin: import('./onecli-admin.js').OnecliAdmin;
  let agent = '';
  let grants = false;
  const secrets: string[] = [];

  beforeAll(async () => {
    process.env.ONECLI_URL = URL_;
    process.env.ONECLI_API_HOST = URL_;
    process.env.NANOCLAW_GATEWAY_PROVIDER = 'onecli';
    delete process.env.ONECLI_API_KEY;
    const mod = await import('./onecli-admin.js');
    mod.__allowOnecliForTest();
    admin = mod.realOnecliAdmin;
    if ((await admin.listAllSecrets()).length) throw new Error(`${URL_} has secrets in it: not a throwaway gateway`);
    grants = await admin.usesGrants();
  });
  afterAll(async () => {
    for (const id of secrets) await admin.deleteSecret(id).catch(() => undefined);
    if (agent) await admin.deleteAgent(agent);
  });

  it('creates an agent once, and finds it', async () => {
    agent = await admin.ensureAgent('Live test', 'live-test');
    expect(await admin.ensureAgent('Live test', 'live-test')).toBe(agent);
    expect((await admin.listAgents()).find((a) => a.identifier === 'live-test')?.id).toBe(agent);
  });

  it('creates, updates and lists each kind of secret', async () => {
    secrets.push(await admin.createAnthropicSecret('live claude', 'live-test-value'));
    secrets.push(await admin.createOpenAISecret('live openai', 'live-test-value', 'api_key'));
    const spec = { hostPattern: 'api.example.com', headerName: 'Authorization', valueFormat: 'Bearer {value}' };
    secrets.push(await admin.createGenericSecret('live tool', 'live-test-value', spec));
    await admin.updateSecretValue(secrets[0], 'live-test-value-2');
    await admin.updateGenericSecret(secrets[2], 'other', { headerName: 'X-Key', valueFormat: '{value}' });
    await admin.updateSecretPathPattern(secrets[2], '/v1/*');
    const rows = new Map((await admin.listAllSecrets()).map((s) => [s.id, s]));
    expect(secrets.map((id) => rows.get(id)?.type)).toEqual(['anthropic', 'openai', 'generic']);
    expect(rows.get(secrets[2])).toMatchObject({ headerName: 'X-Key', valueFormat: '{value}', pathPattern: '/v1/*' });
  });

  it('assigns, replaces and removes what an agent holds', async () => {
    await admin.setSecretMode(agent, 'selective');
    expect(await admin.getSecretMode(agent)).toBe('selective');
    await admin.setSecrets(agent, [secrets[0], secrets[2]]);
    expect((await admin.listAgentSecretIds(agent)).sort()).toEqual([secrets[0], secrets[2]].sort());
    await admin.setSecrets(agent, [secrets[1]]);
    expect(await admin.listAgentSecretIds(agent)).toEqual([secrets[1]]);
    if (grants) {
      await admin.setSecrets(agent, []);
      expect(await admin.listAgentSecretIds(agent)).toEqual([]);
      await expect(admin.setSecretMode(agent, 'all')).rejects.toThrow('keeps every agent private');
    } else {
      await admin.setSecretMode(agent, 'all');
      expect(await admin.getSecretMode(agent)).toBe('all');
    }
  });

  it('drops a deleted secret from the agent that held it', async () => {
    await admin.setSecrets(agent, [secrets[0], secrets[1]]);
    await admin.deleteSecret(secrets[1]);
    // An older gateway may still list the id; the vault no longer has it.
    const live = new Set((await admin.listAllSecrets()).map((s) => s.id));
    expect((await admin.listAgentSecretIds(agent)).filter((id) => live.has(id))).toEqual([secrets[0]]);
  });
});
