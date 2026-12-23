/**
 * Approvals recorded by NanoClaw before images were pinned to digests: one
 * line per service ("api: build ctx, Dockerfile <12 hex>", "db: image ref")
 * and a 12-hex hash of them. Today's deploys need each Dockerfile's full hash,
 * its build args and each image's digest, so such a stack would need an
 * owner's card for its next start or redeploy. Rewritten once here, without
 * a card, only when what is on record today is exactly what was approved: the
 * old lines, worked out again from the stored stack and today's Dockerfiles,
 * must hash to the approved hash. The approval then pins what that approved:
 * the Dockerfiles as they are, the stack's stored build args, and each image
 * by the digest its tag has here (the copy that ran), or else in its registry.
 * Anything that does not match is left for a card.
 */
import { createHash } from 'crypto';
import path from 'path';

import { isPlainFile, readNoFollow } from '../../no-follow-fs.js';
import type { CheckedStack } from './policy.js';
import { dockerfileOf, encodeApproved, stackShape } from './shape.js';

const sha12 = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 12);

/** Is this an approval in the old form (each service a line of text)? Pure. */
export function isOldApproval(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const o = JSON.parse(raw) as { hash?: unknown; services?: Record<string, unknown> };
    const v = Object.values(o.services ?? {});
    return typeof o.hash === 'string' && v.length > 0 && v.every((x) => typeof x === 'string');
  } catch {
    return false;
  }
}

/** The old form's lines for a stack, as NanoClaw wrote them then. */
export function oldLines(dir: string, stack: CheckedStack): string[] {
  const lines: string[] = [];
  for (const name of Object.keys(stack.compose.services).sort()) {
    const svc = stack.compose.services[name] as Record<string, unknown>;
    if (svc.build === undefined) {
      lines.push(`${name}: image ${String(svc.image)}`);
      continue;
    }
    const b = typeof svc.build === 'string' ? { context: svc.build } : (svc.build as Record<string, unknown>);
    const ctx = String(b.context ?? '.');
    const df = path.join(ctx, dockerfileOf(b));
    const text = isPlainFile(dir, df) ? readNoFollow(dir, df) : null;
    lines.push(
      `${name}: build ${ctx}${b.target ? ` (target ${String(b.target)})` : ''}, Dockerfile ${text === null ? 'missing' : sha12(text)}`,
    );
  }
  return lines;
}

export type Upgrade = { ok: true; approvedShape: string } | { ok: false; why: string };

/** The approval in today's form, or why it can't be rewritten without a card. */
export async function upgradeOldApproval(
  raw: string,
  dir: string,
  stack: CheckedStack,
  resolve: (ref: string) => Promise<string>,
  opts: { pinAll?: boolean } = {},
): Promise<Upgrade> {
  const old = JSON.parse(raw) as { hash: string; services: Record<string, string> };
  const lines = oldLines(dir, stack);
  if (sha12(lines.join('\n')) !== old.hash)
    return { ok: false, why: 'its services or Dockerfiles changed since the approval' };
  try {
    const shape = await stackShape(dir, stack, resolve, null, opts);
    return { ok: true, approvedShape: encodeApproved(shape) };
  } catch (err) {
    return { ok: false, why: String((err as Error).message ?? err).slice(0, 300) };
  }
}
