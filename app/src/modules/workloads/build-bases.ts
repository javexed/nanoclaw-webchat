/**
 * Build base images without a registry request when the builder already has
 * them. BuildKit asks the registry for every `FROM name:tag` (even without
 * --pull), but a `FROM name:tag@sha256:…` whose image is in its own cache
 * builds with no request at all. So each builder remembers the digest each
 * base tag resolved to in its last build (from the build's own output), and
 * the next build's copied Dockerfile names that digest. `--pull` (up and
 * redeploy) builds from the tags again and records what they resolve to now.
 * Docker Hub limits anonymous pulls per hour for the whole host.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../config.js';
import { normalizeRef } from './docker.js';

const basesFile = (builder: string): string => path.join(DATA_DIR, 'workload-builders', `${builder}.json`);

/** What a builder's base tags resolved to: normalized tag → digest. */
export function readBases(builder: string): Record<string, string> {
  try {
    const o = JSON.parse(fs.readFileSync(basesFile(builder), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(o).filter(
        (e): e is [string, string] => typeof e[1] === 'string' && /^sha256:[a-f0-9]{64}$/.test(e[1]),
      ),
    );
  } catch {
    return {};
  }
}

export function writeBases(builder: string, bases: Record<string, string>): void {
  fs.mkdirSync(path.dirname(basesFile(builder)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(basesFile(builder), JSON.stringify(bases, null, 1), { mode: 0o600 });
}

/** The builder's cache went: what it remembered goes with it. */
export const forgetBases = (builder: string): void => fs.rmSync(basesFile(builder), { force: true });

const FROM_RE = /^(\s*FROM\s+)((?:--\S+\s+)*)(\S+)(.*)$/i;

/**
 * A Dockerfile with each `FROM tag` the builder knows pinned to its digest.
 * Left as written: stage names, references built from ARGs, `scratch`, and
 * references already pinned. Pure.
 */
export function pinFroms(text: string, bases: Record<string, string>): string {
  const stages = new Set<string>();
  return text
    .split('\n')
    .map((line) => {
      const m = FROM_RE.exec(line);
      if (!m) return line;
      const [, lead, flags, ref, rest] = m;
      const as = /\s+AS\s+(\S+)/i.exec(rest);
      const known = stages.has(ref.toLowerCase());
      if (as) stages.add(as[1].toLowerCase());
      if (known || ref.includes('$') || ref.includes('@') || ref.toLowerCase() === 'scratch') return line;
      const digest = bases[normalizeRef(ref)];
      return digest ? `${lead}${flags}${ref}@${digest}${rest}` : line;
    })
    .join('\n');
}

/** The base tags a build resolved, from its plain progress output (`FROM docker.io/…:tag@sha256:…`). Pure. */
export function resolvedBases(output: string): Record<string, string> {
  const out: Record<string, string> = {};
  // Only BuildKit's own step headers ("#5 [build 1/6] FROM <tag>@<digest>"): a RUN step's output is in the
  // same text ("#7 0.21 …"), and must not choose a digest for an approved tag.
  for (const line of output.split('\n')) {
    const m = /^#\d+ \[(?:[A-Za-z0-9_.-]+ )?\d+\/\d+\] FROM (\S+?:[^\s@/]+)@(sha256:[a-f0-9]{64}) *$/.exec(line);
    if (m) out[normalizeRef(m[1]!)] = m[2]!;
  }
  return out;
}

/**
 * The bases a builder's cache says it pulled (`buildx du --verbose`:
 * "pulled from <tag>@<digest>"), for tags no build here recorded yet (a
 * builder from before this). A tag pulled at two digests is left out. Pure.
 */
export function cachedBases(duVerbose: string): Record<string, string> {
  const seen = new Map<string, Set<string>>();
  // Whole "Description:" lines only: a step's description quotes its command ("mount / from exec … echo …").
  for (const line of duVerbose.split('\n')) {
    const m = /^\s*Description:\s+pulled from (\S+?:[^\s@/]+)@(sha256:[a-f0-9]{64})\s*$/.exec(line);
    if (!m) continue;
    const k = normalizeRef(m[1]!);
    seen.set(k, (seen.get(k) ?? new Set()).add(m[2]!));
  }
  return Object.fromEntries([...seen].filter(([, d]) => d.size === 1).map(([k, d]) => [k, [...d][0]]));
}
