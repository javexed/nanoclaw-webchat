/**
 * Thin wrapper over the `onecli` CLI for UserCreds onboarding (the SDK has no secret
 * management). The CLI reads ONECLI_URL/ONECLI_API_KEY from the host env, same
 * as the SDK. Isolated behind an interface so onboarding orchestration is
 * testable with a fake and the real CLI shapes live in one place.
 *
 * JSON shapes confirmed against onecli 1.2.x:
 *   agents list   → { data: [{ id, identifier, secretMode, ... }] }
 *   secrets list  → { data: [{ id, type, hostPattern, ... }] }
 *   agents secrets --id → { data: ["<secret id>", ...] }
 *   secrets create / agents create → the created row (id) under data
 *
 * WHICH SECRETS AN AGENT HOLDS is stored two ways. OneCLI 1.43 and older keep a
 * list per agent plus a mode (`selective`, or `all`: every secret whose host
 * matches). From 1.44 an agent holds exactly the secrets granted to it, there
 * is no `all`, and the old commands answer "Gone". Both are supported: the
 * grants route is asked first, and a gateway that does not know it gets the old
 * commands. Grants go over HTTP, as in the gateway provider, so they do not
 * depend on the version of the CLI on the host.
 *
 * SECRET VALUES stay out of argv (which any local user can read in the
 * process list) wherever possible: a value goes in a 0600 temp file and
 * `--file` when the subcommand takes one (`secrets create` does from onecli
 * 2.x; probed once from its --help, see valueArgs). `secrets update` has no
 * `--file` in any release, so an update to a LOCAL gateway goes to its own
 * management API as a request body instead (patchSecretLocally). Only an older
 * CLI's create, and an update to a remote or keyed gateway, still take
 * `--value <secret>`: a residual exposure for the life of that one process.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import type { UserCredsCredType } from './db.js';
import { onecliSettings } from '../../onecli-settings.js';
import { writeFileSync, rmSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join, delimiter } from 'path';
import { randomBytes } from 'crypto';

const pexec = promisify(execFile);

/**
 * Page cap for every OneCLI list call. `onecli <resource> list` pages at 20 by
 * default, and every lookup here must see the full set: a missed row makes
 * findAgentId return null for an existing agent (ensureAgent then creates a
 * duplicate) and listAllSecrets mis-classify assignments.
 */
const LIST_MAX = '1000';
const TIMEOUT_MS = 20_000;

/**
 * Run `fn` with a path to a 0600 temp file holding `content`, then remove it.
 * A secret value passed via `--value` lands in argv (the host process list);
 * onecli's `--file` reads it off disk instead (valueArgs).
 */
async function withSecretFile<T>(content: string, fn: (path: string) => Promise<T>): Promise<T> {
  const path = join(tmpdir(), `user-creds-${randomBytes(12).toString('hex')}.json`);
  writeFileSync(path, content, { mode: 0o600 });
  try {
    return await fn(path);
  } finally {
    rmSync(path, { force: true });
  }
}

/**
 * Does `onecli secrets <sub>` take `--file`? Read from its --help, once per
 * process (a failed probe is retried next time, never cached as "no").
 */
const takesFile = new Map<'create' | 'update', Promise<boolean>>();
function secretsTakesFile(sub: 'create' | 'update'): Promise<boolean> {
  let known = takesFile.get(sub);
  if (!known) {
    known = onecli(['secrets', sub, '--help'])
      .then((help) => JSON.stringify(help).includes('"--file"'))
      .catch(() => {
        takesFile.delete(sub);
        return false;
      });
    takesFile.set(sub, known);
  }
  return known;
}
export function __resetCliProbeForTest(): void {
  takesFile.clear();
}

/**
 * Run `fn` with the args that hand onecli a secret value: `--file <0600 temp
 * file>` when the subcommand takes one, else `--value <secret>`. The CLI trims
 * what it reads from a file, so a value with surrounding whitespace keeps
 * `--value` rather than change on the way in.
 */
async function valueArgs<T>(sub: 'create' | 'update', value: string, fn: (args: string[]) => Promise<T>): Promise<T> {
  if (value && value === value.trim() && (await secretsTakesFile(sub)))
    return withSecretFile(value, (path) => fn(['--file', path]));
  return fn(['--value', value]);
}

/**
 * The local gateway's management API, when an update can go there instead of
 * argv: a loopback ONECLI_URL and no ONECLI_API_KEY (a local gateway's API
 * takes no key; it is kept off the docker bridge for exactly that reason).
 * Anything else — a remote or keyed gateway — keeps the CLI.
 */
function localSecretsApi(): string | null {
  if (process.env.ONECLI_API_KEY) return null;
  try {
    const u = new URL(process.env.ONECLI_URL ?? '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * Update a secret through the local gateway's API: the value travels in the
 * request body, never in a process's arguments. The body is the CLI's own
 * update input (`{ value, pathPattern, injectionConfig }`). False on anything
 * short of success, and the caller falls back to the CLI, whose error then
 * explains a real failure (an unknown id, say).
 */
async function patchSecretLocally(secretId: string, input: Record<string, unknown>): Promise<boolean> {
  const base = localSecretsApi();
  if (!base) return false;
  if (process.env.VITEST && !allowedInTests)
    throw new Error('onecli-admin: no real vault calls under the test runner (PATCH /api/secrets)');
  try {
    const res = await fetch(`${base}/api/secrets/${encodeURIComponent(secretId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => ({}))) as { success?: unknown };
    return body.success !== false;
  } catch {
    return false;
  }
}

/**
 * Under the test runner the real CLI is refused: it talks to whatever vault
 * this machine is configured for, and a test that reached it (a spawn hook
 * enrolling a fake member) left identities in a developer's live vault. A test
 * that stubs child_process says so with __allowOnecliForTest().
 */
let allowedInTests = false;
export function __allowOnecliForTest(): void {
  allowedInTests = true;
}

async function onecli(args: string[]): Promise<unknown> {
  if (process.env.VITEST && !allowedInTests)
    throw new Error(
      `onecli-admin: no real vault calls under the test runner (onecli ${args[0] ?? ''} ${args[1] ?? ''})`,
    );
  // A bare systemd service env carries neither of the two things onecli needs:
  //   • HOME — onecli reads its auth token from $HOME/.config; unset → every call
  //     comes back "Unauthorized" (exit 2).
  //   • ~/.local/bin on PATH — the onecli CLI installs there (setup/onecli.ts),
  //     but systemd's default PATH omits it, so the binary isn't found (ENOENT).
  // Resolve HOME from the OS passwd entry and prepend ~/.local/bin, same as the
  // setup step's childEnv().
  const home = process.env.HOME || homedir();
  const localBin = join(home, '.local', 'bin');
  const env = {
    ...process.env,
    HOME: home,
    PATH: process.env.PATH ? `${localBin}${delimiter}${process.env.PATH}` : localBin,
  };
  try {
    const { stdout } = await pexec('onecli', args, { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, env });
    return stdout.trim() ? (JSON.parse(stdout) as unknown) : {};
  } catch (err) {
    // execFile rejections carry the full argv (incl. any `--value <secret>`) on
    // `.message`/`.cmd`; NEVER surface those — they'd leak a member's plaintext key
    // into the host log. But onecli's own `stderr` is its error REASON (gateway
    // unreachable, secret already exists, bad type, …), not the value it received —
    // surface a short slice of it so a failure is diagnosable instead of a bare
    // exit code. Belt-and-braces: redact any value we passed via `--value`, in case
    // onecli ever echoes it back.
    const e = err as { code?: unknown; stderr?: unknown } | null;
    const code = e?.code;
    const vi = args.indexOf('--value');
    const secretValue = vi >= 0 ? args[vi + 1] : undefined;
    let reason = (typeof e?.stderr === 'string' ? e.stderr : String(e?.stderr ?? '')).trim();
    if (secretValue && reason) reason = reason.split(secretValue).join('***');
    reason = reason.replace(/\s+/g, ' ').slice(0, 200);
    const base = `onecli ${args[0] ?? '?'} ${args[1] ?? ''}`.trim() + ` failed (exit ${code ?? '?'})`;
    throw new Error(reason ? `${base}: ${reason}` : base);
  }
}

/** One call to the gateway's agents API, addressed and authorised as the gateway provider does it. */
async function agentsApi(path: string, method: 'GET' | 'PUT' | 'DELETE' = 'GET'): Promise<Response> {
  if (process.env.VITEST && !allowedInTests)
    throw new Error(`onecli-admin: no real vault calls under the test runner (${method} /v1/agents)`);
  const { url, apiKey } = onecliSettings();
  const base = (url || 'https://api.onecli.sh').replace(/\/+$/, '');
  const projectId = process.env.ONECLI_PROJECT_ID;
  return fetch(`${base}/v1/agents/${path}`, {
    method,
    headers: {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(projectId ? { 'X-Project-Id': projectId } : {}),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** A gateway without grants does not know the route; any other 404 ("Agent not found.") is a real answer. */
async function isUnknownRoute(res: Response): Promise<boolean> {
  if (res.status !== 404) return false;
  const { error } = ((await res
    .clone()
    .json()
    .catch(() => null)) ?? {}) as { error?: { type?: unknown; message?: unknown } };
  return (
    error?.type === 'invalid_request_error' ||
    (typeof error?.message === 'string' && error.message.startsWith('Unrecognized request URL'))
  );
}

/** The secret ids granted to an agent, or null on a gateway without grants (1.43 and older). */
async function grantedSecretIds(agentId: string): Promise<string[] | null> {
  const res = await agentsApi(`${encodeURIComponent(agentId)}/grants`);
  if (await isUnknownRoute(res)) return null;
  if (!res.ok) throw new Error(`onecli: reading an agent's grants returned ${res.status}`);
  const { secrets } = (await res.json()) as { secrets?: unknown };
  if (!Array.isArray(secrets)) throw new Error("onecli: an agent's grants came back without a secrets list");
  return secrets.map((g) => (g as { secretId?: unknown }).secretId).filter((x): x is string => typeof x === 'string');
}

const NO_AGENT = '00000000-0000-0000-0000-000000000000';
const GRANTS_CHECK_MS = 60_000;
let grantsKnown: { value: boolean; until: number } | null = null;
export function __resetGrantsProbeForTest(): void {
  grantsKnown = null;
}

function dataArray(r: unknown): Record<string, unknown>[] {
  const d = (r as { data?: unknown })?.data;
  if (Array.isArray(d)) return d as Record<string, unknown>[];
  if (d && typeof d === 'object') return [d as Record<string, unknown>];
  return [];
}
function createdId(r: unknown): string | null {
  const d = (r as { data?: unknown; id?: unknown })?.data;
  if (Array.isArray(d)) return (d[0] as { id?: string })?.id ?? null;
  if (d && typeof d === 'object') return (d as { id?: string }).id ?? null;
  return (r as { id?: string })?.id ?? null;
}

export interface SecretRow {
  id: string;
  type?: string;
  hostPattern?: string;
  /** Null/absent: the secret is injected on every path of its host. */
  pathPattern?: string | null;
  name?: string;
  /** How a generic secret goes on the wire (its injectionConfig); absent for other types. */
  headerName?: string;
  valueFormat?: string;
}

/** Vault-name prefix of every tool secret (see modules/tool-secrets). */
export const TOOL_SECRET_NAME_PREFIX = 'ToolSecret ';

/**
 * A tool secret, as opposed to a model credential. The type alone can't tell
 * them apart: a Grok member's credential is a `generic` secret, the same type
 * as every tool secret. The vault name can.
 */
export function isToolSecret(s: SecretRow | undefined): boolean {
  return s?.type === 'generic' && (s.name ?? '').startsWith(TOOL_SECRET_NAME_PREFIX);
}

/**
 * Injection spec for a `generic` (tool) secret — how the gateway puts the value
 * on the wire. Either a header (`headerName` + `valueFormat`, e.g. `Authorization`
 * / `Basic {value}`) or a query param (`paramName`), scoped to `hostPattern`.
 */
export interface GenericSecretSpec {
  hostPattern: string;
  pathPattern?: string;
  headerName?: string;
  valueFormat?: string;
  paramName?: string;
  paramFormat?: string;
}

export interface AgentRow {
  id: string;
  identifier?: string;
  secretMode?: string;
}

export interface OnecliAdmin {
  /**
   * Does this gateway give an agent only what is granted to it (OneCLI 1.44 and
   * newer)? Then every agent is private, `all` mode does not exist, and nothing
   * reaches a new agent until it is assigned.
   */
  usesGrants(): Promise<boolean>;
  /** OneCLI internal agent id (uuid) for a given identifier, or null. */
  findAgentId(identifier: string): Promise<string | null>;
  /** Every agent (uuid + identifier + secretMode) — used to find agents pinned
   *  to a secret about to be deleted so they can be re-pointed. */
  listAgents(): Promise<AgentRow[]>;
  /** Idempotently ensure an agent exists for the identifier; returns its uuid. */
  ensureAgent(name: string, identifier: string): Promise<string>;
  /**
   * Create an `anthropic`-type vault secret. Holds either an API key
   * (`sk-ant-api…`) or a subscription/OAuth token (`sk-ant-oat…`); OneCLI
   * auto-detects the auth mode from the value (x-api-key vs Authorization:
   * Bearer) and serves it as the api.anthropic.com provider credential.
   */
  createAnthropicSecret(name: string, value: string): Promise<string>;
  /**
   * Create the member's OpenAI/Codex vault secret. `oauth_token` stores the whole
   * ChatGPT/Codex `auth.json` via `--file` (host pattern `chatgpt.com`); `api_key`
   * stores the key via `--value` (host pattern `api.openai.com`). Mirrors how the
   * Codex provider's operator credential is registered (setup/providers/codex.ts).
   */
  createOpenAISecret(name: string, value: string, credType: UserCredsCredType): Promise<string>;
  /**
   * Create a `generic` vault secret — an arbitrary API token (Azure DevOps PAT,
   * GitHub token, third-party API key) injected into matching outbound requests
   * at the gateway. Generic secrets are deliberately NOT provider-typed, so the
   * workspace-default reconciliation never deletes them and UserCreds enrollment
   * carries them onto per-member agents (see `groupToolSecretIds`).
   */
  createGenericSecret(name: string, value: string, spec: GenericSecretSpec): Promise<string>;
  /** Update a secret's value. `asFile=true` writes the value (e.g. a refreshed
   *  Codex auth.json) via `--file` instead of `--value`. */
  updateSecretValue(secretId: string, value: string, asFile?: boolean): Promise<void>;
  /** Update a generic secret in place: its value and how it goes on the wire (same id, same assignments). */
  updateGenericSecret(
    secretId: string,
    value: string,
    spec: Pick<GenericSecretSpec, 'headerName' | 'valueFormat'>,
  ): Promise<void>;
  deleteSecret(secretId: string): Promise<void>;
  /** Narrow (or change) the request paths a secret is injected on. */
  updateSecretPathPattern(secretId: string, pathPattern: string): Promise<void>;
  deleteAgent(agentId: string): Promise<void>;
  /** No effect for `selective` on a gateway with grants, where it is the only mode; `all` throws there. */
  setSecretMode(agentId: string, mode: 'selective' | 'all'): Promise<void>;
  /**
   * An agent's current secret mode. Load-bearing for credential scoping: in
   * `all` mode the gateway injects EVERY vault secret whose host pattern
   * matches, so assignment does not scope anything — only `selective` does.
   */
  getSecretMode(agentId: string): Promise<'all' | 'selective' | null>;
  /** Secret IDs assigned (or, from OneCLI 1.44, granted) to an agent. */
  listAgentSecretIds(agentId: string): Promise<string[]>;
  /** All vault secrets (id + type) — used to classify an agent's assigned ids. */
  listAllSecrets(): Promise<SecretRow[]>;
  /** Make these the only secrets the agent holds. */
  setSecrets(agentId: string, secretIds: string[]): Promise<void>;
}

// The FULL fleet (see LIST_MAX): a short page also makes the workspace-default
// reconcile silently skip agents.
const AGENTS_LIST = ['agents', 'list', '--max', LIST_MAX];

/** Thrown for `all` mode on a gateway without it; safe to show. */
export const NO_ALL_MODE = 'This OneCLI version keeps every agent private';

export const realOnecliAdmin: OnecliAdmin = {
  async usesGrants() {
    // Re-asked every minute, not once: the gateway can be upgraded (or rolled
    // back) under a running host. No agent has this id, so only the route's
    // existence is learned.
    if (grantsKnown && grantsKnown.until > Date.now()) return grantsKnown.value;
    if (onecliSettings().gateway !== 'onecli') return false;
    const res = await agentsApi(`${NO_AGENT}/grants`);
    const value = !(await isUnknownRoute(res));
    if (value && !res.ok && res.status !== 404) throw new Error(`onecli: the grants check returned ${res.status}`);
    grantsKnown = { value, until: Date.now() + GRANTS_CHECK_MS };
    return value;
  },
  async findAgentId(identifier) {
    const rows = dataArray(await onecli(AGENTS_LIST));
    return (rows.find((a) => a.identifier === identifier)?.id as string | undefined) ?? null;
  },
  async listAgents() {
    return dataArray(await onecli(AGENTS_LIST)).map((a) => ({
      id: a.id as string,
      identifier: a.identifier as string | undefined,
      secretMode: a.secretMode as string | undefined,
    }));
  },
  async ensureAgent(name, identifier) {
    const existing = await this.findAgentId(identifier);
    if (existing) return existing;
    await onecli(['agents', 'create', '--name', name, '--identifier', identifier]);
    const id = await this.findAgentId(identifier);
    if (!id) throw new Error(`onecli: agent ${identifier} not found after create`);
    return id;
  },
  async createAnthropicSecret(name, value) {
    const r = await valueArgs('create', value, (v) =>
      onecli(['secrets', 'create', '--name', name, '--type', 'anthropic', ...v, '--host-pattern', 'api.anthropic.com']),
    );
    const id = createdId(r);
    if (!id) throw new Error('onecli: secrets create returned no id');
    return id;
  },
  async createOpenAISecret(name, value, credType) {
    // OAuth (ChatGPT/Codex subscription): the whole auth.json, stored via --file,
    // host chatgpt.com. API key: --value, host api.openai.com. The gateway serves
    // the value as the sentinel auth.json stub and swaps it on the wire.
    const r =
      credType === 'oauth_token'
        ? await withSecretFile(value, (path) =>
            onecli([
              'secrets',
              'create',
              '--name',
              name,
              '--type',
              'openai',
              '--file',
              path,
              '--host-pattern',
              'chatgpt.com',
            ]),
          )
        : await valueArgs('create', value, (v) =>
            onecli(['secrets', 'create', '--name', name, '--type', 'openai', ...v, '--host-pattern', 'api.openai.com']),
          );
    const id = createdId(r);
    if (!id) throw new Error('onecli: secrets create returned no id');
    return id;
  },
  // `asFile` (a Codex auth.json) asks for the file path too; valueArgs gives it
  // whenever the CLI takes one, so the flag no longer changes anything.
  async updateSecretValue(secretId, value, _asFile = false) {
    if (await patchSecretLocally(secretId, { value })) return;
    await valueArgs('update', value, (v) => onecli(['secrets', 'update', '--id', secretId, ...v]));
  },
  async updateGenericSecret(secretId, value, spec) {
    const extra: string[] = [];
    if (spec.headerName) extra.push('--header-name', spec.headerName);
    if (spec.valueFormat) extra.push('--value-format', spec.valueFormat);
    const injectionConfig = {
      ...(spec.headerName ? { headerName: spec.headerName } : {}),
      ...(spec.valueFormat ? { valueFormat: spec.valueFormat } : {}),
    };
    if (await patchSecretLocally(secretId, { value, ...(extra.length ? { injectionConfig } : {}) })) return;
    await valueArgs('update', value, (v) => onecli(['secrets', 'update', '--id', secretId, ...v, ...extra]));
  },
  async deleteSecret(secretId) {
    await onecli(['secrets', 'delete', '--id', secretId]);
  },
  async updateSecretPathPattern(secretId, pathPattern) {
    await onecli(['secrets', 'update', '--id', secretId, '--path-pattern', pathPattern]);
  },
  async deleteAgent(agentId) {
    await onecli(['agents', 'delete', '--id', agentId]);
  },
  async getSecretMode(agentId) {
    const rows = dataArray(await onecli(['agents', 'list', '--max', LIST_MAX]));
    const mode = rows.find((a) => a.id === agentId)?.secretMode as string | undefined;
    return mode === 'all' || mode === 'selective' ? mode : null;
  },
  async setSecretMode(agentId, mode) {
    if (await this.usesGrants()) {
      if (mode === 'all') throw new Error(NO_ALL_MODE);
      return;
    }
    await onecli(['agents', 'set-secret-mode', '--id', agentId, '--mode', mode]);
  },
  async listAgentSecretIds(agentId) {
    const granted = await grantedSecretIds(agentId);
    if (granted) return granted;
    const d = (await onecli(['agents', 'secrets', '--id', agentId])) as { data?: unknown };
    return Array.isArray(d.data) ? d.data.filter((x): x is string => typeof x === 'string') : [];
  },
  async createGenericSecret(name, value, spec) {
    const extra = ['--host-pattern', spec.hostPattern];
    if (spec.pathPattern) extra.push('--path-pattern', spec.pathPattern);
    if (spec.headerName) extra.push('--header-name', spec.headerName);
    if (spec.valueFormat) extra.push('--value-format', spec.valueFormat);
    if (spec.paramName) extra.push('--param-name', spec.paramName);
    if (spec.paramFormat) extra.push('--param-format', spec.paramFormat);
    const id = createdId(
      await valueArgs('create', value, (v) =>
        onecli(['secrets', 'create', '--name', name, '--type', 'generic', ...v, ...extra]),
      ),
    );
    if (!id) throw new Error('onecli: secrets create returned no id');
    return id;
  },
  async listAllSecrets() {
    return dataArray(await onecli(['secrets', 'list', '--max', LIST_MAX])).map((s) => {
      const inj = (s.injectionConfig ?? null) as { headerName?: unknown; valueFormat?: unknown } | null;
      return {
        id: s.id as string,
        type: s.type as string | undefined,
        hostPattern: s.hostPattern as string | undefined,
        pathPattern: (s.pathPattern as string | null | undefined) ?? null,
        name: s.name as string | undefined,
        ...(typeof inj?.headerName === 'string' ? { headerName: inj.headerName } : {}),
        ...(typeof inj?.valueFormat === 'string' ? { valueFormat: inj.valueFormat } : {}),
      };
    });
  },
  async setSecrets(agentId, secretIds) {
    const granted = await grantedSecretIds(agentId);
    if (granted) {
      // Only the difference, and what is new first: the agent is never without
      // a credential it holds before and after.
      const change = async (method: 'PUT' | 'DELETE', id: string): Promise<void> => {
        const res = await agentsApi(`${encodeURIComponent(agentId)}/grants/secrets/${encodeURIComponent(id)}`, method);
        // Already gone (its secret was deleted meanwhile) is what a removal wants.
        if (!res.ok && !(method === 'DELETE' && res.status === 404))
          throw new Error(`onecli: ${method === 'PUT' ? 'granting' : 'removing'} a secret returned ${res.status}`);
      };
      for (const id of new Set(secretIds)) if (!granted.includes(id)) await change('PUT', id);
      for (const id of granted) if (!secretIds.includes(id)) await change('DELETE', id);
      return;
    }
    await onecli(['agents', 'set-secrets', '--id', agentId, '--secret-ids', secretIds.join(',')]);
  },
};
