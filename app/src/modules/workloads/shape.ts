/**
 * What a stack runs, as an owner approves it. Per service: the image and the
 * digest it pointed at when the card was made, or for a build its folder, a
 * hash of the Dockerfile's text and a hash of its build args; and the
 * capabilities it adds back. A redeploy whose shape differs needs a new card;
 * code inside a build folder may change freely, the Dockerfile and args may not.
 *
 * Image services run the approved digest, not the tag: a tag that moves
 * upstream changes nothing here until the next card. A service's runtime
 * egress (x-nanoclaw-egress) is part of its line too, so a host added or
 * removed needs a new card; at runtime the proxy reads the approved list.
 *
 * A stack holding secrets (secrets.ts) is pinned whole: each service's full
 * spec (command, entrypoint, environment, healthcheck…) and every file of each
 * build folder, so the agent cannot change what runs to print them.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';

import { carriedText } from './carried-caps.js';
import { quoteForCard } from '../../card-text.js';
import { isPlainFile, readNoFollow } from '../../no-follow-fs.js';
import { EGRESS_KEY, type CheckedStack } from './policy.js';

const sha = (v: string): string => createHash('sha256').update(v).digest('hex');

export interface ServiceShape {
  /** One line, hashed into the stack's shape. */
  line: string;
  /** For the card, in words; every untrusted value quoted. */
  text: string;
  ref?: string;
  digest?: string;
  /** sha256 of the Dockerfile's text. */
  dockerfile?: string;
  /** sha256 of the build args (sorted). */
  args?: string;
  /** The hosts it may call at runtime (x-nanoclaw-egress, normalized); absent: none. */
  egress?: string[];
  /** Pinned whole (a stack holding secrets): sha256 of the service without its build. */
  spec?: string;
  /** Pinned whole, a build: the build folder's digest (contextDigest). */
  files?: string;
}

export interface StackShape {
  services: Record<string, ServiceShape>;
  lines: string[];
  /** What an owner approves. */
  hash: string;
}

export interface Approved {
  hash: string | null;
  services: Record<string, Omit<ServiceShape, 'text'>>;
}

/** Build args as a sorted list of NAME=value, whatever form Compose had them in. Pure. */
export function normalizeArgs(args: unknown): string[] {
  if (!args) return [];
  const pairs = Array.isArray(args)
    ? args.map((a) => {
        const s = String(a);
        const i = s.indexOf('=');
        return i < 0 ? `${s}=` : s;
      })
    : Object.entries(args as Record<string, unknown>).map(
        ([k, v]) => `${k}=${v === null || v === undefined ? '' : String(v)}`,
      );
  return [...pairs].sort();
}

export const hashArgs = (args: unknown): string => sha(JSON.stringify(normalizeArgs(args)));
export const hashText = (text: string): string => sha(text);

/** Where a build service's Dockerfile sits, relative to its context. */
export const dockerfileOf = (b: Record<string, unknown>): string => String(b.dockerfile ?? 'Dockerfile');

const buildOf = (svc: Record<string, unknown>): Record<string, unknown> =>
  typeof svc.build === 'string' ? { context: svc.build } : (svc.build as Record<string, unknown>);

/** JSON with keys sorted at every level, so the same spec always hashes the same. Pure. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** A service's whole spec but its build, hashed: what a stack holding secrets pins. Pure. */
export function serviceSpec(svc: Record<string, unknown>): string {
  const { build: _b, ...rest } = svc;
  return sha(stableJson(rest)).slice(0, 32);
}

const CONTEXT_MAX_FILES = 50_000;
const CONTEXT_MAX_BYTES = 512 * 1024 * 1024;

/**
 * One hash over a build folder's names, links and file contents, read without
 * following links. A folder outside `dir`, or too large to read, gives a value
 * that never matches, so each build of it needs a card. `.git` is skipped.
 */
export function contextDigest(dir: string, ctx: string): string {
  const base = path.resolve(dir);
  const root = path.resolve(dir, ctx);
  if (root !== base && !root.startsWith(base + path.sep)) return `outside (${Date.now()})`;
  const h = createHash('sha256');
  let files = 0;
  let bytes = 0;
  const walk = (abs: string, rel: string): boolean => {
    let names: string[];
    try {
      names = fs.readdirSync(abs).sort();
    } catch {
      return true;
    }
    for (const n of names) {
      if (rel === '' && n === '.git') continue;
      const a = path.join(abs, n);
      const r = rel ? `${rel}/${n}` : n;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(a);
      } catch {
        continue;
      }
      if (++files > CONTEXT_MAX_FILES) return false;
      if (st.isSymbolicLink()) {
        let to = '?';
        try {
          to = fs.readlinkSync(a);
        } catch {
          // Unreadable: hashed as '?'.
        }
        h.update(`L ${r} ${to}\n`);
      } else if (st.isDirectory()) {
        h.update(`D ${r}\n`);
        if (!walk(a, r)) return false;
      } else if (st.isFile()) {
        bytes += st.size;
        if (bytes > CONTEXT_MAX_BYTES) return false;
        h.update(`F ${r} ${st.mode & 0o111 ? 'x' : '-'} ${st.size}\n`);
        h.update(fs.readFileSync(a));
      }
    }
    return true;
  };
  // Not a folder at all: a value that never matches, like one too large.
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return `missing (${Date.now()})`;
  return walk(root, '') ? h.digest('hex').slice(0, 32) : `too large (${Date.now()})`;
}

/** The FROM lines of a Dockerfile, for the card. Pure. */
export function fromLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => /^\s*FROM\s+(.+?)\s*$/i.exec(l)?.[1])
    .filter((x): x is string => Boolean(x))
    .slice(0, 4);
}

/**
 * The shape of a checked stack. `resolve` gives an image reference's digest
 * (docker.ts resolveDigest); a service whose reference is unchanged since
 * `approved` keeps its approved digest without asking the registry.
 * `pinAll` (a stack holding secrets) adds each service's spec and each build
 * folder's digest.
 */
export async function stackShape(
  dir: string,
  stack: CheckedStack,
  resolve: (ref: string) => Promise<string>,
  approved: Approved | null = null,
  opts: { pinAll?: boolean } = {},
): Promise<StackShape> {
  const services: Record<string, ServiceShape> = {};
  const lines: string[] = [];
  for (const name of Object.keys(stack.compose.services).sort()) {
    const svc = stack.compose.services[name];
    const caps = Array.isArray(svc.cap_add) && svc.cap_add.length ? (svc.cap_add as string[]) : [];
    const capLine = caps.length ? `, cap_add ${caps.join(',')}` : '';
    const capText = caps.length ? `; adds ${caps.join(', ')}` : '';
    const egress = Array.isArray(svc[EGRESS_KEY]) ? (svc[EGRESS_KEY] as unknown[]).map(String) : [];
    // Only when declared: a stack without egress keeps the shape it was approved with.
    const egressLine = egress.length ? `, egress ${egress.join(',')}` : '';
    const egressText = egress.length ? `; may call ${egress.map((e) => quoteForCard(e)).join(', ')}` : '';
    const egressField = egress.length ? { egress } : {};
    const spec = opts.pinAll ? serviceSpec(svc) : undefined;
    const specLine = spec ? `, spec ${spec}` : '';
    if (svc.build === undefined) {
      const ref = String(svc.image);
      const before = approved?.services[name];
      const digest = before?.ref === ref && before.digest ? before.digest : await resolve(ref);
      const line = `${name}: image ${ref} ${digest}${capLine}${egressLine}${specLine}`;
      lines.push(line);
      services[name] = {
        line,
        text: `${quoteForCard(ref)} (${digest.slice(0, 19)}…)${capText}${egressText}`,
        ref,
        digest,
        ...egressField,
        ...(spec ? { spec } : {}),
      };
      continue;
    }
    const b = buildOf(svc);
    const ctx = String(b.context ?? '.');
    const dfRel = path.join(ctx, dockerfileOf(b));
    const text = isPlainFile(dir, dfRel) ? readNoFollow(dir, dfRel) : null;
    if (text === null)
      throw new Error(`${name}: no Dockerfile at ${dfRel} (it must be a plain file in your workspace)`);
    const dockerfile = hashText(text);
    const args = hashArgs(b.args);
    const argNames = normalizeArgs(b.args).map((a) => a.slice(0, a.indexOf('=')));
    const target = b.target ? ` target ${String(b.target)}` : '';
    const files = opts.pinAll ? contextDigest(dir, ctx) : undefined;
    const line = `${name}: build ${ctx}${target}, Dockerfile ${dockerfile}, args ${args}${capLine}${egressLine}${specLine}${files ? `, files ${files}` : ''}`;
    lines.push(line);
    const froms = fromLines(text);
    services[name] = {
      line,
      text:
        `built from ${quoteForCard(ctx)}${b.target ? ` (stage ${quoteForCard(String(b.target))})` : ''}` +
        `, Dockerfile ${dockerfile.slice(0, 12)}` +
        (froms.length ? ` FROM ${froms.map((f) => quoteForCard(f)).join(', ')}` : '') +
        (argNames.length
          ? `; build args ${argNames.map((a) => quoteForCard(a)).join(', ')} (${args.slice(0, 12)})`
          : '') +
        capText +
        egressText,
      dockerfile,
      args,
      ...egressField,
      ...(spec ? { spec } : {}),
      ...(files ? { files } : {}),
    };
  }
  return { services, lines, hash: sha(lines.join('\n')).slice(0, 32) };
}

/** What is stored as approved: the hash, and per service what the next deploy is held to. */
export function encodeApproved(s: StackShape): string {
  return JSON.stringify({
    hash: s.hash,
    services: Object.fromEntries(
      Object.entries(s.services).map(([n, v]) => {
        const { text: _t, ...rest } = v;
        return [n, rest];
      }),
    ),
  });
}

export function decodeApproved(v: string | null): Approved | null {
  if (!v) return null;
  try {
    const o = JSON.parse(v) as Partial<Approved>;
    return { hash: o.hash ?? null, services: o.services ?? {} };
  } catch {
    return null;
  }
}

/** What an owner approved each service to call at runtime (services with none left out). */
export function approvedEgress(approved: Approved | null): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [name, svc] of Object.entries(approved?.services ?? {}))
    if (Array.isArray(svc.egress) && svc.egress.length) out[name] = svc.egress.map(String);
  return out;
}

/** The card's list of services: each in words, marked new or changed against what was approved. */
export function describeShape(shape: StackShape, approved: Approved | null, carried: string[] = []): string[] {
  const before = approved?.services ?? {};
  const known = approved !== null && Object.keys(before).length > 0;
  const out = Object.entries(shape.services).map(([name, s]) => {
    const mark = !known ? '' : before[name] === undefined ? ' (new)' : before[name].line !== s.line ? ' (changed)' : '';
    return `• ${name}: ${s.text}${carried.includes(name) ? `; ${carriedText()}` : ''}${mark}`;
  });
  for (const name of Object.keys(before)) if (known && !shape.services[name]) out.push(`• ${name}: removed`);
  return out;
}
