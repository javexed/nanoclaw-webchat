/**
 * Capabilities carried over for stacks that ran before NanoClaw dropped every
 * capability (override.ts): Docker's default set was theirs then, and their
 * images (Postgres chowning its data folder, Apache and nginx binding port 80)
 * rely on part of it. Each service such a stack had (store.ts carriedCaps,
 * recorded once by the 'webchat-workload-carried-caps' migration) runs with
 * exactly the capabilities a stack may ask for (policy.ts CAP_ADD_ALLOWED),
 * without asking. They are added to the file Compose runs from only, never
 * to the stored stack or its shape: what an owner approved stays as it was,
 * so an unchanged redeploy needs no card. A service added later gets none.
 */
import { CAP_ADD_ALLOWED } from './policy.js';

/** The capabilities a carried-over service keeps: all a stack may ask for, never more. */
export const CARRIED_CAPS: readonly string[] = [...CAP_ADD_ALLOWED].sort();

/** A service's capabilities with the carried ones added (sorted, once each). */
export function withCarried(capAdd: unknown, carried: boolean): string[] | undefined {
  const own = Array.isArray(capAdd) ? capAdd.map(String) : [];
  if (!carried) return own.length ? own : undefined;
  return [...new Set([...own, ...CARRIED_CAPS])].sort();
}

type Services = Record<string, unknown>;
const runs = (svc: unknown): string => {
  const s = (svc ?? {}) as { image?: unknown; build?: unknown };
  return JSON.stringify([s.image ?? null, s.build ?? null]);
};

/**
 * The carried-over services that a stack still has, running what they ran: a
 * removed service, or one whose image or build changed, leaves the list for
 * good (a new image is approved without the carried capabilities, and asks
 * for any it needs).
 */
export const stillCarried = (carried: string[], before: Services, after: Services): string[] =>
  carried.filter((s) => Object.hasOwn(after, s) && Object.hasOwn(before, s) && runs(before[s]) === runs(after[s]));

/** For the card and the status: what a service keeps, in words. */
export const carriedText = (): string => `keeps ${CARRIED_CAPS.join(', ')} (carried over from before the update)`;
