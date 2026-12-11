import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gates: Array<(...a: any[]) => any> = [];
const writes: any[] = [];
const models = [
  {
    id: 'm-glm',
    name: 'GLM 5.3 Flash (DGX Sparks)',
    kind: 'openai-compatible',
    endpoint: 'http://192.0.2.44:8000/v1',
    model_id: 'glm',
  },
  {
    id: 'm-ds',
    name: 'DeepSeek V4 Flash (DGX Sparks)',
    kind: 'openai-compatible',
    endpoint: 'http://192.0.2.44:8000/v1',
    model_id: 'ds',
  },
  {
    id: 'm-other',
    name: 'Elsewhere',
    kind: 'openai-compatible',
    endpoint: 'http://198.51.100.7:8000/v1',
    model_id: 'x',
  },
];
let agentModel: any = models[1];

vi.mock('../../seam/index.js', () => ({ registerTurnGate: (fn: any) => gates.push(fn) }));
vi.mock('../../session-manager.js', () => ({
  resolveSession: async () => ({ session: { id: 'sess-1' } }),
  writeOutboundDirect: async (_ag: string, _s: string, msg: any) => writes.push(msg),
}));
vi.mock('./db.js', () => ({
  getEffectiveModelForAgent: async () => agentModel,
  listWebchatModels: async () => models,
}));

const status = { serving: 'glm', state: 'ready', models: ['glm', 'ds'] } as any;
let switched: string[] = [];

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-'));
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, 'tok\n');
  process.env.NANOCLAW_MODEL_CONTROL_URL = 'http://192.0.2.44:8001';
  process.env.NANOCLAW_MODEL_CONTROL_TOKEN_FILE = tokenFile;
  status.serving = 'glm';
  status.state = 'ready';
  switched = [];
  writes.length = 0;
  agentModel = models[1];
  vi.stubGlobal('fetch', async (url: string, init?: any) => {
    expect(init?.headers?.authorization).toBe('Bearer tok');
    if (url.endsWith('/status')) return new Response(JSON.stringify(status));
    if (url.endsWith('/switch')) {
      const m = JSON.parse(init.body).model;
      switched.push(m);
      status.serving = m;
      status.state = 'loading';
      return new Response(JSON.stringify(status), { status: 202 });
    }
    return new Response('{}', { status: 404 });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  (await import('./model-control.js')).forgetControlStatus();
});

describe('model control', () => {
  it('says which controlled model is loaded, loading or off, and leaves others alone', async () => {
    const mc = await import('./model-control.js');
    expect(await mc.servingState(models[0])).toBe('ready');
    expect(await mc.servingState(models[1])).toBe('off');
    expect(await mc.servingState(models[2])).toBeNull();
    status.serving = 'ds';
    status.state = 'loading';
    mc.forgetControlStatus();
    expect(await mc.servingState(models[1])).toBe('loading');
  });

  it('loads a model through the control service', async () => {
    const mc = await import('./model-control.js');
    expect(await mc.loadOnServer(models[1])).toEqual({ ok: true, serving: 'loading' });
    expect(switched).toEqual(['ds']);
    expect(await mc.loadOnServer(models[2])).toEqual({ error: 'This model cannot be loaded from here' });
  });

  it('vetoes a waking turn for an agent on a model that is not loaded, with one notice', async () => {
    await import('./model-control.js');
    const gate = gates[0];
    const mg = { id: 'mg-1', channel_type: 'webchat', platform_id: 'lumen' };
    expect(await gate(mg, 'ag-1', 'u', true)).toEqual({ reason: 'model-not-loaded' });
    expect(await gate(mg, 'ag-1', 'u', true)).toEqual({ reason: 'model-not-loaded' });
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0].content).text).toBe(
      "DeepSeek V4 Flash (DGX Sparks) isn't loaded right now (GLM 5.3 Flash (DGX Sparks) is). An owner or admin can load it in Settings → Models.",
    );
  });

  it('lets context through, and lets a loaded model run', async () => {
    const mc = await import('./model-control.js');
    const gate = gates[0];
    const mg = { id: 'mg-2', channel_type: 'webchat', platform_id: 'r' };
    expect(await gate(mg, 'ag-1', 'u', false)).toBeNull();
    agentModel = models[0];
    mc.forgetControlStatus();
    expect(await gate(mg, 'ag-1', 'u', true)).toBeNull();
    expect(writes).toHaveLength(0);
  });

  it('fails open when the control service does not answer', async () => {
    const mc = await import('./model-control.js');
    vi.stubGlobal('fetch', async () => {
      throw new Error('down');
    });
    mc.forgetControlStatus();
    expect(await gates[0]({ id: 'mg-3', channel_type: 'webchat', platform_id: 'r' }, 'ag-1', 'u', true)).toBeNull();
  });
});
