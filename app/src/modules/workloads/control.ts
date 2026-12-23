/**
 * The rules around a workload's life. Callers: `ncl workloads …` (cli.ts) and
 * the reconcile loop. The agent's quota covers ALL its stacks together; a
 * stack's approved size and shape are what an owner's card agreed to, and a
 * redeploy within them needs no new card.
 */
import fs from 'fs';
import path from 'path';

import { audit } from '../../audit.js';
import { GROUPS_DIR } from '../../config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { log } from '../../log.js';
import { isPlainFile, readNoFollow, readNoFollowBytes } from '../../no-follow-fs.js';
import { availableOn, getMember, isolationRefusal } from '../machines/members.js';
import { isOldApproval, upgradeOldApproval, type Upgrade } from './approval-upgrade.js';
import { stillCarried } from './carried-caps.js';
import { backupWorkload, listBackups, restoreVolumes, type Backup } from './backup.js';
import { buildImage, ensureBuilder, removeBuilder } from './builder.js';
import { assertDiskRoom } from './disk.js';
import {
  builtImageName,
  compose,
  copyBuildContext,
  ensureNetwork,
  foreignIndexes,
  joinAgentContainers,
  LOCAL_NODE,
  networkName,
  pinRef,
  plainSegments,
  pruneOldImages,
  pulledImageName,
  pullHere,
  removeOwnImages,
  refuseReservedImageLabels,
  removeWorkloadFiles,
  resolveLocalFirst,
  sha256,
  shipImage,
  sizeWorkerSlice,
  sliceStatus,
  tagHere,
  workDir,
  writeFiles,
} from './docker.js';
import { MAX_NETWORKS, serviceAddresses, subnetFor } from './override.js';
import { placeWorkload, workerRooms, type Placement } from './placement.js';
import { checkStack, declaredEgress, type CheckedStack } from './policy.js';
import {
  checkEgressSubset,
  egressDeny,
  openAgentEgress,
  overrideEgress,
  requireWorkloadEgress,
  syncWorkloadEgress,
} from './egress.js';
import { requireWorkloads } from './preflight.js';
import { confinedBuildsOn } from './settings.js';
import { deleteAllSecrets, hasSecrets } from './secrets.js';
import { holders, noRoom, withRoomToRun } from './room.js';
import { registerDeployBusy, wakeWorkload } from './sleep.js';
import { translateCompose } from './translate.js';
import {
  approvedEgress,
  contextDigest,
  decodeApproved,
  dockerfileOf,
  encodeApproved,
  hashArgs,
  hashText,
  serviceSpec,
  stackShape,
  type Approved,
  type StackShape,
} from './shape.js';
import {
  buildsSince,
  claimNetwork,
  findWorkload,
  getWorkload,
  insertWorkload,
  listWorkloads,
  markServingWhileDeploying,
  noteBuild,
  quotaFor,
  updateWorkload,
  type Workload,
} from './store.js';

/** A Dockerfile (or its .dockerignore) larger than this is refused. */
const MAX_DOCKERFILE_BYTES = 1024 * 1024;
export const WORKLOAD_NAME_RE = /^[a-z][a-z0-9-]{0,28}[a-z0-9]$/;
/** A first deploy runs this long; Extend makes it this long from today again. */
export const DEFAULT_DAYS = 30;
const actor = (g: string): string => `agent:${g}`;

/** How image references become digests; tests swap it. */
// The copy here first: a tag pulled before needs no registry request (Docker Hub limits anonymous pulls).
let resolver: (ref: string, pull?: boolean) => Promise<string> = resolveLocalFirst;
export function __setResolverForTest(fn: ((ref: string) => Promise<string>) | null): void {
  resolver = fn ?? resolveLocalFirst;
}

/** `--pull` on up and redeploy: fresh images and build bases from their registries. */
export interface PullOpts {
  pull?: boolean;
}

export async function groupDir(agentGroupId: string): Promise<string> {
  const g = await getAgentGroup(agentGroupId);
  if (!g) throw new Error('unknown agent');
  const dir = path.join(GROUPS_DIR, g.folder);
  if (!fs.existsSync(dir)) throw new Error('this agent has no workspace folder yet');
  return dir;
}

const relOf = (file: string): string => file.replace(/^\/workspace\/agent\//, '').replace(/^\.\//, '');

/** The Compose file named by the agent, read from its own folder without following links. */
function readCompose(dir: string, file: string): string {
  const rel = relOf(file);
  if (path.isAbsolute(rel) || rel.split(/[/\\]/).includes('..'))
    throw new Error('the Compose file must be in your workspace');
  if (!isPlainFile(dir, rel)) throw new Error(`no file ${file} in your workspace`);
  const text = readNoFollow(dir, rel);
  if (text === null) throw new Error(`cannot read ${file}`);
  if (text.length > 256_000) throw new Error('the Compose file is too large');
  return text;
}

const hasBuild = (stack: CheckedStack): boolean =>
  Object.values(stack.compose.services).some((svc) => svc.build !== undefined);

/**
 * Whether a stack already on a worker may be checked or redeployed there.
 * It keeps the memory it already has, so only growth needs room: a worker
 * that other software has since crowded (its share shrinks as that software
 * grows) must not refuse a same-size redeploy of what it already runs.
 */
export function roomShortfall(
  name: string,
  worker: string,
  freeMemMb: number,
  wantMb: number,
  approvedMb: number,
): string | null {
  if (wantMb <= approvedMb || freeMemMb >= wantMb) return null;
  return `${name}'s worker ${worker} has ${Math.max(0, freeMemMb)} MB free for it, and this asks for ${wantMb} MB`;
}

export interface Checked {
  text: string;
  stack: CheckedStack;
  existing: Workload | null;
  shape: StackShape;
  composeHash: string;
  /** Where it runs: a new stack is placed now (placement.ts); an existing one stays put. */
  placement: Placement;
  /** What was translated to fit (translate.ts), for the agent and the card. */
  translated: string[];
}

/**
 * Check a stack against the policy, what is left of the agent's quota
 * (excluding the stack being replaced) and its node's ceiling, and work out
 * its shape: image services resolve to digests here, unless their reference is
 * unchanged since `approved` (then the approved digest stands).
 */
export async function checkWorkload(
  agentGroupId: string,
  name: string,
  file: string,
  approved: Approved | null = null,
  opts: PullOpts = {},
): Promise<Checked> {
  if (!WORKLOAD_NAME_RE.test(name))
    throw new Error('name must be 2–30 lowercase letters, digits and hyphens, starting with a letter');
  requireWorkloads();
  const dir = await groupDir(agentGroupId);
  const text = readCompose(dir, file);
  const existing = await findWorkload(agentGroupId, name);
  const quota = await quotaFor(agentGroupId);
  assertDiskRoom(agentGroupId, quota.diskGb);
  // What holds a share now (room.ts): running, deploying or asleep stacks; a stopped one holds nothing.
  const holding = await holders({ agentGroupId, name });
  const others = holding.filter((w) => w.agentGroupId === agentGroupId);
  const usedMem = others.reduce((a, w) => a + w.approvedMemoryMb, 0);
  const usedCpu = others.reduce((a, w) => a + w.approvedCpus, 0);
  // A project's own Compose file: the safe parts translated first (translate.ts); paths are workspace-relative after.
  const t = translateCompose(text, dir, path.dirname(path.join(dir, relOf(file))));
  if (t.errors.length) throw new Error(`the stack was refused:\n- ${t.errors.join('\n- ')}`);
  const r = checkStack(
    t.text,
    dir,
    { memoryMb: quota.memoryMb - usedMem, cpus: quota.cpus - usedCpu },
    { composeDir: dir, allowBuild: confinedBuildsOn(), egressDeny: egressDeny() },
  );
  if (!r.ok) throw new Error(`the stack was refused:\n- ${r.errors.join('\n- ')}`);
  // Runtime egress (egress.ts): switched on here, within the agent's own reach, and on central only.
  const egress = Object.keys(declaredEgress(r.stack)).length > 0;
  if (egress) {
    requireWorkloadEgress();
    await checkEgressSubset(agentGroupId, r.stack);
    if (existing && existing.node !== LOCAL_NODE)
      throw new Error(
        `${name} runs on a worker, and x-nanoclaw-egress runs on central only: remove it, or ask an owner to move the stack`,
      );
  }
  // A workload stays where it was placed; a new one is placed now (placement.ts).
  const placement: Placement = existing
    ? { node: existing.node, reason: existing.placementReason ?? '' }
    : await placeWorkload(agentGroupId, { ...r.stack.total, egress });
  if (placement.node === LOCAL_NODE) {
    const slice = await sliceStatus();
    if (!slice.ok) throw new Error(slice.reason);
    // The node's ceiling across every agent; checked again, under a lock, when it starts (room.ts).
    const here = holding.filter((w) => w.node === LOCAL_NODE);
    const free = slice.memoryMaxMb - here.reduce((a, w) => a + w.approvedMemoryMb, 0);
    if (r.stack.total.memoryMb > free) throw new Error(noRoom(name, free, r.stack.total.memoryMb, 'host'));
  } else if (existing) {
    const m = await getMember(existing.node);
    const refused = m ? isolationRefusal(m) : null;
    if (refused) throw new Error(`${name} runs on a worker, and ${refused}; ask an owner`);
    const room = (await workerRooms(undefined, existing.id, { draining: true })).find(
      (x) => x.machine.id === existing.node,
    );
    if (!room)
      throw new Error(`${name} runs on a worker that is not connected now (${existing.node}); try again later`);
    const full = roomShortfall(
      name,
      room.machine.name,
      room.freeMemMb,
      r.stack.total.memoryMb,
      existing.approvedMemoryMb,
    );
    if (full) throw new Error(full);
  }
  // A stack holding secrets is pinned whole (shape.ts): its services' specs and build files.
  const shape = await stackShape(dir, r.stack, (ref) => resolver(ref, opts.pull), approved, {
    pinAll: !!existing && hasSecrets(existing.id),
  });
  // The pin covers what runs: the translated file, so an included file or .env changed later needs a new card.
  return {
    text,
    stack: r.stack,
    existing,
    shape,
    composeHash: sha256(t.text).slice(0, 32),
    placement,
    translated: t.notes,
  };
}

/** What an approval card pins for `up`: this exact Compose file and shape (digests, Dockerfiles, args). */
export const approvalPin = (c: Pick<Checked, 'composeHash' | 'shape'>): string => `${c.composeHash}:${c.shape.hash}`;

/** Builds an agent may start without a card in an hour (redeploy, start): each one costs CPU and disk. */
export const UNAPPROVED_BUILDS_PER_HOUR = 20;
const HOUR = 3_600_000;

/** Count an unapproved build; throws past the hourly limit. Kept in the database, so a restart does not reset it. */
export async function noteUnapprovedBuild(agentGroupId: string, now = Date.now()): Promise<void> {
  if ((await buildsSince(agentGroupId, now - HOUR)) >= UNAPPROVED_BUILDS_PER_HOUR)
    throw new Error(
      `${UNAPPROVED_BUILDS_PER_HOUR} builds in the last hour: wait, or batch your changes into one redeploy`,
    );
  await noteBuild(agentGroupId, now, now - HOUR);
}

/**
 * Would `redeploy` take this as it is? Same shape as approved (images by
 * digest, Dockerfiles, build args, capabilities), no more memory/CPU than
 * approved, and builds left this hour. Then `up` needs no card.
 */
export async function withinApproval(
  agentGroupId: string,
  c: Pick<Checked, 'stack' | 'existing' | 'shape'>,
  now = Date.now(),
): Promise<boolean> {
  const w = c.existing;
  if (!w || c.shape.hash !== decodeApproved(w.approvedShape)?.hash) return false;
  if (c.stack.total.memoryMb > w.approvedMemoryMb || c.stack.total.cpus > w.approvedCpus) return false;
  if (!hasBuild(c.stack)) return true;
  return (await buildsSince(agentGroupId, now - HOUR)) < UNAPPROVED_BUILDS_PER_HOUR;
}

/** The image each service runs: a pulled one by its approved digest, a built one under NanoClaw's name. */
export function serviceImages(w: Workload): Record<string, string> {
  const approved = decodeApproved(w.approvedShape);
  const out: Record<string, string> = {};
  for (const [name, svc] of Object.entries(w.stack.compose.services)) {
    if (svc.build !== undefined) out[name] = builtImageName(w, name);
    else {
      const a = approved?.services[name];
      if (a?.digest && a.ref === svc.image) out[name] = pinRef(String(svc.image), a.digest);
    }
  }
  return out;
}

/**
 * Build one service from a fresh copy of its context. The Dockerfile is
 * hashed again INSIDE the copy, and the build args from the stored stack,
 * right before the build: both must be what the owner approved, whatever
 * happened to the agent's folder since the card.
 */
async function buildService(
  w: Workload,
  dir: string,
  name: string,
  approved: Approved,
  builder: Awaited<ReturnType<typeof ensureBuilder>>,
  pull = false,
): Promise<void> {
  const svc = w.stack.compose.services[name];
  const b = typeof svc.build === 'string' ? { context: svc.build } : (svc.build as Record<string, unknown>);
  const want = approved.services[name];
  if (!want?.dockerfile || !want.args) throw new Error(`${name}: its build was never approved`);
  const context = await copyBuildContext(dir, String(b.context ?? '.'), path.join(workDir(w.id), 'build', name));
  const dfRel = plainSegments(dockerfileOf(b), 'build.dockerfile').join('/');
  // Read once, with no link at any step (the copy keeps the context's links): this text is what is
  // hashed, pinned and built; buildx never reads a path in the context for it (builder.ts).
  const plain = (rel: string): string | null => {
    try {
      return readNoFollowBytes(context, rel, MAX_DOCKERFILE_BYTES)?.toString('utf-8') ?? null;
    } catch {
      throw new Error(
        `${name}: ${rel} must be a plain file (up to 1 MB) in the build context, not a link or through one`,
      );
    }
  };
  const dockerfileText = plain(dfRel);
  if (dockerfileText === null) throw new Error(`${name}: the Dockerfile must be a plain file`);
  if (hashText(dockerfileText) !== want.dockerfile)
    throw new Error(`${name}: the Dockerfile changed since the approval: run \`ncl workloads up\` for a new card`);
  const dockerignoreText = plain(`${dfRel}.dockerignore`);
  if (hashArgs(b.args) !== want.args)
    throw new Error(`${name}: the build args changed since the approval: run \`ncl workloads up\` for a new card`);
  // A stack holding secrets: every file built from must be the approved ones, checked in the copy.
  if (want.files && contextDigest(context, '.') !== want.files)
    throw new Error(`${name}: its build files changed since the approval: run \`ncl workloads up\` for a new card`);
  await buildImage(
    builder,
    {
      context,
      dockerfile: dfRel,
      dockerfileText,
      dockerignoreText,
      target: b.target ? String(b.target) : undefined,
      args: b.args,
    },
    builtImageName(w, name),
    path.join(workDir(w.id), 'image', name),
    { pull },
  );
}

/**
 * The images a stack on a worker runs, sent from here: each pulled image by
 * its approved digest, then tagged under NanoClaw's name (pulledImageName;
 * `docker save` keeps tags, not digests), and each built one under its own.
 * The worker never pulls from a registry or builds (worker-main.ts).
 */
async function shipImages(
  w: Workload,
  images: Record<string, string>,
  builds: string[],
  pull = false,
): Promise<Record<string, string>> {
  const sent: Record<string, string> = {};
  for (const [name, ref] of Object.entries(images)) {
    if (builds.includes(name)) sent[name] = ref;
    else {
      await pullHere(ref, pull);
      sent[name] = pulledImageName(w, name);
      await tagHere(ref, sent[name]);
    }
  }
  // Checked here, before anything is sent: the labels are what the image carries.
  await refuseReservedImageLabels(Object.values(sent));
  for (const image of new Set(Object.values(sent))) await shipImage(w.node, image);
  return sent;
}

/** Deploys this process is running. A stack left 'deploying' outside it was cut off by a restart (reconcile.ts). */
const inFlight = new Set<string>();
export const deployInFlight = (workloadId: string): boolean => inFlight.has(workloadId);
// A stack being deployed is never put to sleep (sleep.ts).
registerDeployBusy(deployInFlight);

/**
 * Deploys of one stack never overlap. They share one scratch folder per build
 * (builder.ts empties it first), so a second deploy started mid-build pulls
 * the folder out from under the first one's Docker helpers, Docker recreates
 * it owned by root, and every later deploy fails on it. Keyed by name, not
 * id: a first `up` has no id yet.
 */
const deploying = new Set<string>();
export async function oneDeployAtATime<T>(agentGroupId: string, name: string, run: () => Promise<T>): Promise<T> {
  const key = `${agentGroupId}\0${name}`;
  if (deploying.has(key))
    throw new Error(`"${name}" is already deploying: wait for it to finish (\`ncl workloads status\`), then try again`);
  deploying.add(key);
  try {
    return await run();
  } finally {
    deploying.delete(key);
  }
}

/**
 * `move` (move.ts): the stack comes up on a node it did not run on, so
 * nothing is serving meanwhile, and a failure is recorded as one (the move
 * puts it back). `restore`: the containers are created, the backup's volumes
 * put in, and only then started. `start` false leaves it stopped.
 */
export interface DeployOpts extends PullOpts {
  move?: boolean;
  restore?: string;
  start?: boolean;
}

async function deploy(w: Workload, agentGroupId: string, opts: DeployOpts = {}): Promise<Workload> {
  // One that will run needs room now (room.ts); refused before anything changes.
  if (opts.start !== false) return withRoomToRun(w, () => deployHeld(w, agentGroupId, opts));
  return deployHeld(w, agentGroupId, opts);
}

async function deployHeld(w: Workload, agentGroupId: string, opts: DeployOpts): Promise<Workload> {
  inFlight.add(w.id);
  try {
    return await deployOnce(w, agentGroupId, opts);
  } finally {
    inFlight.delete(w.id);
    markServingWhileDeploying(w.id, false);
    // A failed deploy, or one that dropped its egress, gives the listener up when nothing else of the agent needs it.
    await releaseEgress(agentGroupId);
  }
}

async function deployOnce(w: Workload, agentGroupId: string, opts: DeployOpts = {}): Promise<Workload> {
  const start = opts.start !== false;
  requireWorkloads();
  const approved = decodeApproved(w.approvedShape);
  if (!approved) throw new Error(`${w.name} has no approval on record: run \`ncl workloads up\``);
  const remote = w.node !== LOCAL_NODE;
  if (remote) {
    const m = await getMember(w.node);
    if (!m) throw new Error(`${w.name}'s worker is gone (${w.node}); ask an owner`);
    // Never start anything on a worker a workload could break out of to the machine itself.
    const refused = isolationRefusal(m);
    if (refused) throw new Error(`${w.name} runs on a worker, and ${refused}; ask an owner`);
    await sizeWorkerSlice(w.node, availableOn(m));
  }
  if (hasSecrets(w.id)) secretsRefusal(w, approved);
  // Checked again from the approved record: the switch may be off since the card, and a worker has no proxy.
  const egressPort = Object.keys(approvedEgress(approved)).length ? requireWorkloadEgress() : null;
  if (egressPort !== null && remote)
    throw new Error(`${w.name} calls out (x-nanoclaw-egress), which runs on central only; ask an owner`);
  const net = await claimNetwork(agentGroupId, networkName, MAX_NETWORKS, await foreignIndexes(w.node));
  const network = await ensureNetwork(net.idx, w.node);
  // Listening before the containers start, so their first call finds the proxy.
  if (egressPort !== null) await openAgentEgress(net.idx, egressPort);
  const taken = (await listWorkloads({ agentGroupId }))
    .filter((o) => o.id !== w.id)
    .flatMap((o) => Object.values(o.addresses));
  const addresses = serviceAddresses(
    subnetFor(net.idx).prefix,
    Object.keys(w.stack.compose.services),
    w.addresses,
    taken,
  );
  // A running stack keeps serving while the new version builds: its containers
  // answer until `compose up` swaps them, and a build that fails leaves them be.
  const wasRunning = w.state === 'running' && !opts.move;
  let swapping = false;
  markServingWhileDeploying(w.id, wasRunning);
  w = await updateWorkload(w.id, { addresses, state: 'deploying', lastError: null, asleepAt: null });
  try {
    const builds = Object.keys(w.stack.compose.services).filter((n) => w.stack.compose.services[n].build !== undefined);
    if (builds.length) {
      if (!confinedBuildsOn())
        throw new Error(
          'builds are off on this host (an owner can turn on confined builds in Admin → Publishing); use a published image',
        );
      const dir = await groupDir(agentGroupId);
      const builder = await ensureBuilder(agentGroupId);
      for (const name of builds) await buildService(w, dir, name, approved, builder, opts.pull);
    }
    const images = serviceImages(w);
    if (remote) writeFiles(w, network, await shipImages(w, images, builds, opts.pull));
    else {
      writeFiles(w, network, images, overrideEgress(w, net.idx));
      // Only what is not here yet (by its approved digest): Docker Hub limits anonymous pulls.
      const pulled = Object.keys(w.stack.compose.services).filter((n) => !builds.includes(n));
      for (const n of pulled) if (images[n]) await pullHere(images[n], opts.pull);
      // An image may not carry NanoClaw's labels (they mark agent containers), whatever its Dockerfile says.
      await refuseReservedImageLabels(Object.values(images));
    }
    swapping = true;
    const up = (mode: string) => ['up', mode, '--remove-orphans', '--no-build', '--pull', 'never'];
    if (opts.restore) {
      await compose(w, up('--no-start'), 600_000);
      await restoreVolumes(w, opts.restore);
      if (start) await compose(w, ['start'], 300_000);
    } else await compose(w, up(start ? '-d' : '--no-start'), 600_000);
    await pruneOldImages(w);
  } catch (err) {
    audit({ type: 'workload.deploy', actor: actor(agentGroupId), effect: 'failed', detail: { workload: w.id } });
    const why = String((err as Error).message ?? err);
    // Nothing was swapped: the previous version is still up and stays served.
    if (wasRunning && !swapping)
      return updateWorkload(w.id, {
        state: 'running',
        lastError: `not deployed, the previous version is still running: ${why}`.slice(-2000),
      });
    // Some containers may have started: a failed stack holds no room (room.ts), so none may run.
    if (swapping)
      await compose(w, ['stop'], 300_000).catch((e) =>
        log.warn('Could not stop a stack that failed to deploy', { workloadId: w.id, err: String(e).slice(0, 200) }),
      );
    return updateWorkload(w.id, { state: 'failed', lastError: why.slice(-2000) });
  }
  // On a worker the agent reaches its stack through its proxy over the link (index.ts).
  if (!remote) await joinAgentContainers(agentGroupId, network).catch(() => 0);
  audit({
    type: 'workload.deploy',
    actor: actor(agentGroupId),
    effect: 'allow',
    detail: {
      workload: w.id,
      memoryMb: w.memoryMb,
      shape: approved.hash,
      node: w.node,
      ...(opts.restore ? { restored: opts.restore } : {}),
    },
  });
  return updateWorkload(w.id, { state: start ? 'running' : 'stopped' });
}

/** For moves (move.ts): bring a stack up on the node already recorded for it, from a backup when given. */
export const deployOnNode = (w: Workload, opts: Omit<DeployOpts, 'move'> = {}): Promise<Workload> =>
  oneDeployAtATime(w.agentGroupId, w.name, () => deploy(w, w.agentGroupId, { ...opts, move: true }));

/**
 * Would a deploy of the stack on record build what was approved? Each build's
 * Dockerfile and args, and with secrets its files, as the agent's folder has
 * them now. A move checks this first, so it never rebuilds something new.
 */
export async function buildsStillApproved(w: Workload): Promise<boolean> {
  const approved = decodeApproved(w.approvedShape);
  if (!approved) return false;
  const dir = await groupDir(w.agentGroupId);
  for (const [name, svc] of Object.entries(w.stack.compose.services)) {
    if (svc.build === undefined) continue;
    const b = typeof svc.build === 'string' ? { context: svc.build } : (svc.build as Record<string, unknown>);
    const want = approved.services[name];
    const ctx = String(b.context ?? '.');
    const df = path.join(ctx, dockerfileOf(b));
    const text = isPlainFile(dir, df) ? readNoFollow(dir, df) : null;
    if (!want?.dockerfile || text === null || hashText(text) !== want.dockerfile) return false;
    if (hashArgs(b.args) !== want.args) return false;
    if (want.files && contextDigest(dir, ctx) !== want.files) return false;
  }
  return true;
}

/**
 * A stack holding secrets runs only what an owner approved with them: each
 * service's spec and each build's files pinned (shape.ts), and on central
 * only (a worker gets no secrets). Throws why not. A secret set after the
 * approval leaves the pins missing, so the next deploy needs a new card.
 */
export function secretsRefusal(w: Workload, approved: Approved): void {
  if (w.node !== LOCAL_NODE)
    throw new Error(`${w.name} has secrets, which run on central only, and it runs on a worker; ask an owner`);
  for (const [name, svc] of Object.entries(w.stack.compose.services)) {
    const want = approved.services[name];
    if (!want?.spec || want.spec !== serviceSpec(svc) || (svc.build !== undefined && !want.files))
      throw new Error(
        `${w.name} has secrets, and ${name} is not what was approved with them: run \`ncl workloads up\` for a new card`,
      );
  }
}

/**
 * First deploy, or a different shape or a bigger size: held for an owner's
 * card by the CLI, whose precheck pinned `approved`. Records the approval.
 * From the host (an operator) there is no card and no pin.
 */
export async function upWorkload(
  agentGroupId: string,
  name: string,
  file: string,
  createdBy: string | null,
  approved?: string,
  opts: PullOpts = {},
): Promise<Workload> {
  return oneDeployAtATime(agentGroupId, name, () => upWorkloadNow(agentGroupId, name, file, createdBy, approved, opts));
}

async function upWorkloadNow(
  agentGroupId: string,
  name: string,
  file: string,
  createdBy: string | null,
  approved?: string,
  opts: PullOpts = {},
): Promise<Workload> {
  // An image already here keeps its digest (no registry request); one not here, or with --pull, the registry's.
  const checked = await checkWorkload(agentGroupId, name, file, null, opts);
  const { text, stack, existing, shape, placement } = checked;
  // From a card: the stack must still be the one the owner saw (file, digests, Dockerfiles, args).
  if (approved !== undefined && approved !== approvalPin(checked))
    throw new Error(
      `${file}, its images or its Dockerfiles changed after the approval: run \`ncl workloads up\` again for a new card`,
    );
  // Room for the size approved now, reserved before the row changes (room.ts); deploy() finds it held.
  const sized = {
    agentGroupId,
    name,
    node: placement.node,
    approvedMemoryMb: stack.total.memoryMb,
    approvedCpus: stack.total.cpus,
  };
  return withRoomToRun(sized, async () => {
    const w = existing
      ? await updateWorkload(existing.id, {
          composeText: text,
          stack,
          carriedCaps: stillCarried(existing.carriedCaps, existing.stack.compose.services, stack.compose.services),
          approvedMemoryMb: stack.total.memoryMb,
          approvedCpus: stack.total.cpus,
          approvedShape: encodeApproved(shape),
        })
      : await insertWorkload({
          agentGroupId,
          name,
          composeText: text,
          stack,
          addresses: {},
          expiresAt: Date.now() + DEFAULT_DAYS * 86_400_000,
          createdBy,
          approvedShape: encodeApproved(shape),
        }).then((n) => updateWorkload(n.id, { node: placement.node, placementReason: placement.reason }));
    if (!existing) log.info('Workload placed', { workloadId: w.id, node: placement.node, reason: placement.reason });
    return deploy(w, agentGroupId, opts);
  });
}

/** A change within the approved size and shape: no card. */
export async function redeployWorkload(
  agentGroupId: string,
  name: string,
  file: string,
  opts: PullOpts = {},
): Promise<Workload> {
  return oneDeployAtATime(agentGroupId, name, async () => (await redeployChecks(agentGroupId, name, file, opts))());
}

/**
 * Redeploy's checks, run now; the returned step builds and deploys, one
 * deploy of the stack at a time. Lets an agent's `ncl` (which gives up after
 * 30 s) be refused at once while the minutes-long build runs in the
 * background (cli.ts deployInBackground).
 */
export async function prepareRedeploy(
  agentGroupId: string,
  name: string,
  file: string,
  opts: PullOpts = {},
): Promise<() => Promise<Workload>> {
  if (deploying.has(`${agentGroupId}\0${name}`))
    throw new Error(`"${name}" is already deploying: wait for it to finish (\`ncl workloads status\`), then try again`);
  const step = await redeployChecks(agentGroupId, name, file, opts);
  return () => oneDeployAtATime(agentGroupId, name, step);
}

async function redeployChecks(
  agentGroupId: string,
  name: string,
  file: string,
  opts: PullOpts = {},
): Promise<() => Promise<Workload>> {
  const existing = await findWorkload(agentGroupId, name);
  if (!existing)
    throw new Error(`no workload "${name}" yet: the first deploy is \`ncl workloads up\` (needs an approval)`);
  const approved = decodeApproved(existing.approvedShape);
  // Image services keep their approved digests (a changed one needs `up`); --pull refreshes build bases.
  const { text, stack, shape } = await checkWorkload(agentGroupId, name, file, approved, opts);
  if (!approved || shape.hash !== approved.hash)
    throw new Error(
      `the images, Dockerfiles, build args or capabilities${hasSecrets(existing.id) ? ' (or, as it holds secrets, its services or build files)' : ''} changed since the approval: use \`ncl workloads up\` (needs an approval)`,
    );
  if (stack.total.memoryMb > existing.approvedMemoryMb || stack.total.cpus > existing.approvedCpus)
    throw new Error(
      `this asks for ${stack.total.memoryMb} MB / ${stack.total.cpus} CPUs, more than the approved ${existing.approvedMemoryMb} MB / ${existing.approvedCpus}: use \`ncl workloads up\` (needs an approval)`,
    );
  return async () => {
    if (hasBuild(stack)) await noteUnapprovedBuild(agentGroupId);
    const carriedCaps = stillCarried(existing.carriedCaps, existing.stack.compose.services, stack.compose.services);
    return deploy(await updateWorkload(existing.id, { composeText: text, stack, carriedCaps }), agentGroupId, opts);
  };
}

/**
 * Deploy the stack as it is on record again: what an admin's Redeploy in
 * Agent → Apps runs. Builds are rebuilt from the agent's current folder,
 * held to the approved Dockerfiles and args like any start, so no card.
 */
export async function redeployApproved(agentGroupId: string, name: string): Promise<Workload> {
  return oneDeployAtATime(agentGroupId, name, () => redeployApprovedNow(agentGroupId, name));
}

async function redeployApprovedNow(agentGroupId: string, name: string): Promise<Workload> {
  const w = await own(agentGroupId, name);
  requireWorkloads();
  assertDiskRoom(agentGroupId, (await quotaFor(agentGroupId)).diskGb);
  if (hasBuild(w.stack)) await noteUnapprovedBuild(agentGroupId);
  return deploy(w, agentGroupId);
}

/**
 * Rewrite approvals in the old form (approval-upgrade.ts) where what is on
 * record is exactly what was approved; once after a start (reconcile.ts).
 * The rest keep theirs and need an owner's card for their next deploy.
 */
export async function upgradeOldApprovals(): Promise<{ upgraded: string[]; left: Record<string, string> }> {
  const upgraded: string[] = [];
  const left: Record<string, string> = {};
  for (const w of await listWorkloads()) {
    if (w.state === 'deleted' || !isOldApproval(w.approvedShape)) continue;
    const r = await groupDir(w.agentGroupId)
      .then((dir) =>
        upgradeOldApproval(w.approvedShape!, dir, w.stack, (ref) => resolver(ref), { pinAll: hasSecrets(w.id) }),
      )
      .catch((err: unknown): Upgrade => ({ ok: false, why: String((err as Error).message ?? err) }));
    if (r.ok) {
      // A registry was asked meanwhile: an approval given since then stands.
      if ((await getWorkload(w.id))?.approvedShape !== w.approvedShape) continue;
      await updateWorkload(w.id, { approvedShape: r.approvedShape });
      audit({ type: 'workload.approval_upgraded', actor: 'system', effect: 'allow', detail: { workload: w.id } });
      upgraded.push(w.name);
    } else {
      left[w.name] = r.why;
      log.warn('Workload approval kept in its old form: its next deploy needs an owner card', {
        workload: w.id,
        name: w.name,
        why: r.why,
      });
    }
  }
  if (upgraded.length) log.info('Workload approvals rewritten with digests', { workloads: upgraded });
  return { upgraded, left };
}

/**
 * Keep a workload for DEFAULT_DAYS from now. It never shortens one, and it
 * never stacks up past that: extending is keeping what was approved, not
 * approving more. A workload without an expiry stays without one.
 */
export async function extendWorkload(
  agentGroupId: string,
  name: string,
  by: string,
  now = Date.now(),
): Promise<Workload> {
  const w = await own(agentGroupId, name);
  if (w.expiresAt === null) return w;
  const expiresAt = Math.max(w.expiresAt, now + DEFAULT_DAYS * 86_400_000);
  if (expiresAt === w.expiresAt) return w;
  audit({
    type: 'workload.extend',
    actor: by,
    effect: 'allow',
    detail: { workload: w.id, from: w.expiresAt, to: expiresAt },
  });
  return updateWorkload(w.id, { expiresAt });
}

async function own(agentGroupId: string, name: string): Promise<Workload> {
  const w = await findWorkload(agentGroupId, name);
  if (!w) throw new Error(`you have no workload named "${name}"`);
  return w;
}

export async function psWorkload(agentGroupId: string, name: string): Promise<unknown> {
  const w = await own(agentGroupId, name);
  const out = await compose(w, ['ps', '--all', '--format', 'json'], 60_000);
  return parsePs(out).map((r) => ({
    service: r.Service,
    state: r.State,
    status: r.Status,
    address: w.addresses[String(r.Service)] ?? null,
  }));
}

/** `compose ps --format json` rows (one JSON object per line, or one array). Pure. */
export function parsePs(out: string): Array<Record<string, unknown>> {
  const t = out.trim();
  if (t.startsWith('[')) {
    try {
      return JSON.parse(t) as Array<Record<string, unknown>>;
    } catch {
      return [];
    }
  }
  return t
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

export async function logsWorkload(agentGroupId: string, name: string, service?: string, tail = 200): Promise<string> {
  const w = await own(agentGroupId, name);
  if (service && !w.stack.compose.services[service]) throw new Error(`no service "${service}" in ${name}`);
  return compose(
    w,
    ['logs', '--no-color', '--tail', String(Math.min(Math.max(tail, 1), 2000)), ...(service ? [service] : [])],
    60_000,
  );
}

export async function execWorkload(
  agentGroupId: string,
  name: string,
  service: string,
  command: string[],
): Promise<string> {
  const w = await own(agentGroupId, name);
  if (!w.stack.compose.services[service]) throw new Error(`no service "${service}" in ${name}`);
  if (!command.length) throw new Error('nothing to run');
  if (w.state === 'stopped' && w.asleepAt !== null) await wakeWorkload(w.id);
  return compose(w, ['exec', '-T', service, ...command], 120_000);
}

export async function stopWorkload(agentGroupId: string, name: string, reason = 'requested'): Promise<Workload> {
  const w = await own(agentGroupId, name);
  await compose(w, ['stop'], 300_000);
  audit({
    type: reason === 'requested' ? 'workload.stop' : 'workload.autostop',
    actor: actor(agentGroupId),
    effect: 'allow',
    reason,
    detail: { workload: w.id },
  });
  const stopped = await updateWorkload(w.id, {
    state: 'stopped',
    asleepAt: null,
    ...(reason === 'requested' ? {} : { lastError: `stopped: ${reason}` }),
  });
  await releaseEgress(agentGroupId);
  return stopped;
}

/** A stack stopped or went: its network's egress listener closes unless another running stack still needs it. */
const releaseEgress = (agentGroupId: string): Promise<void> =>
  syncWorkloadEgress(agentGroupId).catch((err) =>
    log.warn('Workload egress sync failed', { agentGroupId, err: String(err).slice(0, 200) }),
  );

export async function startWorkload(agentGroupId: string, name: string): Promise<Workload> {
  return oneDeployAtATime(agentGroupId, name, () => startWorkloadNow(agentGroupId, name));
}

async function startWorkloadNow(agentGroupId: string, name: string): Promise<Workload> {
  const w = await own(agentGroupId, name);
  if (w.state !== 'stopped' && w.state !== 'failed') return w;
  // Asleep: its containers are there, so a start is enough (no rebuild).
  if (w.state === 'stopped' && w.asleepAt !== null) {
    await wakeWorkload(w.id);
    const after = await own(agentGroupId, name);
    // Not woken (no room, or it failed): say why; it stays asleep, so a later visit tries again.
    if (after.state !== 'running')
      throw new Error((after.lastError ?? `${name} did not start`).replace(/^did not wake: /, ''));
    return after;
  }
  requireWorkloads();
  assertDiskRoom(agentGroupId, (await quotaFor(agentGroupId)).diskGb);
  if (hasBuild(w.stack)) await noteUnapprovedBuild(agentGroupId);
  // deploy() holds every build to the approved Dockerfile and args, and every image to its approved digest.
  return deploy(w, agentGroupId);
}

/** Remove the containers, keep the data. */
export async function downWorkload(agentGroupId: string, name: string): Promise<Workload> {
  const w = await own(agentGroupId, name);
  await compose(w, ['down', '--remove-orphans'], 300_000);
  audit({ type: 'workload.down', actor: actor(agentGroupId), effect: 'allow', detail: { workload: w.id } });
  const down = await updateWorkload(w.id, { state: 'stopped', asleepAt: null });
  await releaseEgress(agentGroupId);
  return down;
}

/** Remove containers AND volumes. Held for an owner's card by the CLI. */
export async function deleteWorkload(agentGroupId: string, name: string): Promise<Workload> {
  const w = await own(agentGroupId, name);
  // On a worker every image the stack runs is its own (nc-…:pulled/:built); here pulled ones are shared, so
  // only its own names go (removeOwnImages).
  const rmi = w.node === LOCAL_NODE ? 'local' : 'all';
  if (fs.existsSync(path.join(workDir(w.id), 'stack.yml')))
    await compose(w, ['down', '--volumes', '--remove-orphans', '--rmi', rmi], 300_000).catch((err) => {
      throw new Error(`could not remove ${name}: ${String((err as Error).message).slice(-500)}`);
    });
  await removeOwnImages(w);
  await removeWorkloadFiles(w);
  deleteAllSecrets(w.id);
  audit({ type: 'workload.delete', actor: actor(agentGroupId), effect: 'allow', detail: { workload: w.id } });
  const gone = await updateWorkload(w.id, { state: 'deleted' });
  await releaseEgress(agentGroupId);
  if (!(await listWorkloads({ agentGroupId })).length) await removeBuilder(agentGroupId);
  return gone;
}

export async function backupsOf(agentGroupId: string, name: string): Promise<Backup[]> {
  return listBackups((await own(agentGroupId, name)).id);
}

export async function backupNow(agentGroupId: string, name: string): Promise<Backup> {
  const w = await own(agentGroupId, name);
  const b = await backupWorkload(w);
  if (!b) throw new Error(`${name} has no volumes to back up`);
  audit({
    type: 'workload.backup',
    actor: actor(agentGroupId),
    effect: 'allow',
    detail: { workload: w.id, stamp: b.stamp },
  });
  return b;
}

/** Put a backup's volumes back. Held for an owner's card by the CLI: it replaces live data. */
export async function restoreWorkload(agentGroupId: string, name: string, stamp: string): Promise<Workload> {
  const w = await own(agentGroupId, name);
  if (!listBackups(w.id).some((b) => b.stamp === stamp))
    throw new Error(`no backup ${stamp} of ${name}: see \`ncl workloads backups\``);
  const wasRunning = w.state === 'running';
  if (wasRunning) await compose(w, ['stop'], 300_000);
  try {
    await restoreVolumes(w, stamp);
  } finally {
    if (wasRunning) await compose(w, ['start'], 300_000).catch(() => undefined);
  }
  audit({ type: 'workload.restore', actor: actor(agentGroupId), effect: 'allow', detail: { workload: w.id, stamp } });
  return w;
}
