/**
 * Workload secrets: named values an owner sets for a stack (an app's own API
 * keys, for an app that will run somewhere else one day and so holds its keys
 * itself rather than going through the credential gateway).
 *
 * Kept OUT of the agent's reach:
 *   - stored as one 0600 JSON file per workload under DATA_DIR (like
 *     modules/agent-env), never in the agent's workspace;
 *   - handed to the containers as environment variables in the generated
 *     override.yml, which lives in NanoClaw's own workload folder (central:
 *     DATA_DIR/workloads/<id>; a worker: its 0700 root-only work folder), never
 *     in the workspace's compose file;
 *   - never in backups (those are volumes), logs, traces or the audit (names only);
 *   - while a workload has secrets, the agent may not `exec` into it, and `logs`
 *     output has the values masked.
 * The agent sees the NAMES, so it can wire the app to read them.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';

/** Environment variable names: what a container can read. */
const NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const MAX_VALUE = 8192;
const MAX_SECRETS = 32;
/** Names a container's own plumbing uses: setting them would break or redirect it. */
const RESERVED =
  /^(PATH|HOME|HOSTNAME|HTTPS?_PROXY|NO_PROXY|NODE_USE_ENV_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH)$/;

export interface WorkloadSecret {
  value: string;
  /** Services that get it; absent = every service. */
  services?: string[];
}

const dir = (): string => path.join(DATA_DIR, 'workload-secrets');
const fileOf = (workloadId: string): string => {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(workloadId)) throw new Error('bad workload id');
  return path.join(dir(), `${workloadId}.json`);
};

export function validSecretName(name: unknown): name is string {
  return typeof name === 'string' && NAME.test(name) && !RESERVED.test(name);
}

export function secretValueError(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return 'value must be a non-empty string';
  if (value.length > MAX_VALUE) return `value must be at most ${MAX_VALUE} characters`;
  if (/[\0\r\n]/.test(value)) return 'value must be a single line';
  return null;
}

export function readSecrets(workloadId: string): Record<string, WorkloadSecret> {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileOf(workloadId), 'utf8')) as Record<string, unknown>;
    const out: Record<string, WorkloadSecret> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const s = v as Partial<WorkloadSecret>;
      // Re-checked on read: the file is operator-editable.
      if (!validSecretName(k) || secretValueError(s?.value)) continue;
      out[k] = {
        value: s.value as string,
        ...(Array.isArray(s.services) && s.services.length ? { services: s.services.map(String) } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** Names (and which services get each) — what the agent and any listing may see. Never the values. */
export function secretNames(workloadId: string): Array<{ name: string; services: string[] | 'all' }> {
  return Object.entries(readSecrets(workloadId))
    .map(([name, s]) => ({ name, services: s.services ?? ('all' as const) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const hasSecrets = (workloadId: string): boolean => Object.keys(readSecrets(workloadId)).length > 0;

function write(workloadId: string, all: Record<string, WorkloadSecret>): void {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const p = fileOf(workloadId);
  if (!Object.keys(all).length) {
    fs.rmSync(p, { force: true });
    return;
  }
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(tmp, p);
  fs.chmodSync(p, 0o600);
}

export function setSecret(workloadId: string, name: string, value: string, services?: string[]): void {
  if (!validSecretName(name)) throw new Error('name must be UPPER_SNAKE_CASE and not a reserved variable');
  const bad = secretValueError(value);
  if (bad) throw new Error(bad);
  const all = readSecrets(workloadId);
  if (!(name in all) && Object.keys(all).length >= MAX_SECRETS) throw new Error(`at most ${MAX_SECRETS} secrets`);
  all[name] = { value, ...(services?.length ? { services: [...new Set(services)].sort() } : {}) };
  write(workloadId, all);
}

export function deleteSecret(workloadId: string, name: string): boolean {
  const all = readSecrets(workloadId);
  if (!(name in all)) return false;
  delete all[name];
  write(workloadId, all);
  return true;
}

/** Gone with the workload. */
export function deleteAllSecrets(workloadId: string): void {
  fs.rmSync(fileOf(workloadId), { force: true });
}

/** The variables one service gets. */
export function secretEnvFor(workloadId: string, service: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, s] of Object.entries(readSecrets(workloadId)))
    if (!s.services || s.services.includes(service)) out[name] = s.value;
  return out;
}

/** Text with every secret value of this workload masked (logs output). Longer values first, so a value inside another is not half-masked. Pure on the given values. */
export function maskSecrets(text: string, values: string[]): string {
  let out = text;
  for (const v of encodings(values).sort((a, b) => b.length - a.length)) out = out.split(v).join('***');
  return out;
}

/**
 * Each value as printed plainly and in the encodings a program most often
 * prints it in (base64, base64url, hex, URL-encoded). This narrows, but cannot
 * close, what a program that wants to show its key can do: the real guard is
 * that a stack holding secrets runs only what an owner approved (control.ts).
 */
function encodings(values: string[]): string[] {
  const out = new Set<string>();
  for (const v of values) {
    if (v.length < 4) continue;
    const b = Buffer.from(v, 'utf8');
    for (const e of [
      v,
      b.toString('base64'),
      b.toString('base64').replace(/=+$/, ''),
      b.toString('base64url'),
      b.toString('hex'),
      b.toString('hex').toUpperCase(),
      encodeURIComponent(v),
    ])
      if (e.length >= 4) out.add(e);
  }
  return [...out];
}

export const secretValues = (workloadId: string): string[] =>
  Object.values(readSecrets(workloadId)).map((s) => s.value);
