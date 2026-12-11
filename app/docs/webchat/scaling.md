# Machines and workers

NanoClaw can run agent workloads (see [workloads.md](workloads.md)) on other
machines as well as on its own host ("central"). A machine joins over a TLS
listener of its own, and a machine with the worker role keeps one lasting,
mutually authenticated link to central. Central sends it the Compose files and
images of the stacks placed on it; the worker runs only a fixed set of jobs.

This page covers what keeps a workload on a worker from reaching the worker
itself, and how stacks get placed on workers.

## Turning it on

```bash
# .env on central
NANOCLAW_MACHINE_PORT=7443          # the machine listener (off when unset)
NANOCLAW_MACHINE_BIND=0.0.0.0       # default 127.0.0.1
NANOCLAW_MACHINE_ADDRESS=10.0.0.4   # what machines use to reach it
```

Admin → Scaling → Machines then offers **Add machine** (a one-line install
command, valid an hour, once) and **Join over SSH**.

## Joining

The install command downloads the installer into a fresh private folder
(`mktemp -d`), checks it against the sha256 of the installer central serves,
and runs it with sudo; the folder is removed afterwards. The join token is
written to a file in that folder and sent to central on curl's stdin, so it
never appears in a process list. Join over SSH sends the token as the first
line of the session's stdin. The installer runs one at a time (a lock in
`/run`), writes every file whole with its mode set first, and installs nothing
it did not get from central: a worker needs Docker with the Compose plugin
already installed, and says so when it is missing.

## The worker's code

The worker service runs as root, so its code changes only when the worker's
own admin says so. The first install pins the code it got (one sha256 over
`mux.js`, `worker-main.js` and `workloads-host-rules.sh`, kept in
`/etc/nanoclaw-machine/worker.pin`). After that, the worker command refuses
code that differs from the pin, changes nothing, and prints both hashes and
the command that accepts the new one:

```bash
sudo sh -c '… | sh -s -- --accept <new hash>'
```

Run it after a NanoClaw update that changed the worker. A pin is used rather
than a signature by central's key: a central that is no longer itself holds
that key too, so a signature would not stop it; the pin puts every change in
front of the worker's admin. The worker never updates itself over its link.

## Certificates

NanoClaw's machine CA signs only end certificates (`pathlen:0`). The
listener's certificate is for server authentication only, a machine's for
client authentication only, and neither can sign another certificate.
Central accepts as a machine only a client certificate it issued.

## What a worker checks itself

Central checks every stack before it is sent, but a worker does not rely on
that. It refuses, whatever central sends:

- Compose files that are not a checked stack plus NanoClaw's override: no
  privileged mode, no host paths or bind mounts (only the stack's named
  volumes and tmpfs), no host network or PID namespace, no devices, no
  capability beyond the short list central allows, no reserved
  (`nanoclaw.*`, `com.docker.*`) labels, no builds, and only images central
  sent for that stack; the override must drop every capability, set
  `no-new-privileges`, use the workloads slice and give each service an
  address on its internal network (never the gateway). Central sends both
  files as JSON, so the worker parses them with Node's built-ins;
- `compose up` without `--pull never`;
- `network create` in any shape but an internal workload network;
- an image archive that would load under any name but the one central named,
  and names that are not NanoClaw's (`nc-…:pulled`, `nc-…:built`, the
  helper), so a load can never re-tag another program's image;
- a stream to any address but a workload service's own.

Health reports are clamped to what the machine said when it joined: a report
can never make a worker look bigger than it was. A link may send a burst of 4
reports and one more every 15 seconds; the rest are dropped (and logged), so a
worker cannot flood central's database. A backup a worker streams to
central is capped at 20 GB per volume and stops when central's disk has less
than 5 GB free; a cut or aborted archive is removed.

## Host rules on a worker

Workload networks are Docker `--internal` networks, and Docker does not filter
traffic addressed to the host itself: from a workload container, every service
listening on the worker (SSH, a database, other software's published ports)
answers at the network's gateway address (`198.18.x.1`). Central's host has
the same problem and the same fix, the workload host rules
(`deploy/workloads-host-rules.sh`, [workloads.md §2](workloads.md#2-host-rules)).

The worker installer puts those rules on the worker too:

- central serves the same `workloads-host-rules.sh` it uses itself, and the
  installer checks it (and the worker service's own files) against the sha256
  central computed before using it;
- it installs `iptables` when missing and runs the script with
  `--install-unit`: the rules drop new connections arriving on any workload
  bridge (`ncw…`) or from `198.18.0.0/15`, IPv4 and IPv6, and
  `nanoclaw-workloads-firewall.service` puts them back at every boot, before
  Docker starts.

If the rules did not install, the installer says so and the worker takes no
workloads (below). To put them back by hand, on the worker:

```bash
sudo bash /usr/local/lib/nanoclaw-machine/worker/workloads-host-rules.sh --install-unit
```

A machine that joined before this needs the worker command from Admin →
Machines run once more; that also installs the rules.

## The isolation check

The worker checks that the rules work by trying, the way central's preflight
does: a throwaway container (the helper image central sends) on a probe
network shaped like a workload network (`nc-worker-probe`, bridge `ncwprobe`,
`198.19.255.0/24`, internal) asks a listener on the gateway address. An answer
means a workload could reach the machine.

- It runs when the worker service starts, every 30 minutes, and when central
  asks (when the worker links, and every 10 minutes while its result is
  missing or old).
- Each health report carries the result: `ok`, `open` or `unknown`, with its
  age.
- **Fail closed on the worker.** Until a check passes, the worker refuses
  `compose up`, `start` and `restart`. When a check gets through, it stops
  every running container of NanoClaw's Compose projects at once; central
  records those stacks as stopped and tells their agents.
- **Fail closed on central.** A worker is used for a stack only while its
  latest result is `ok` and less than 45 minutes old. Otherwise placement keeps
  a new stack on central and says why on the approval card ("worker *name*
  hasn't passed the isolation check"); a stack already on that worker is not
  started or redeployed until it passes.

The worker's link relay (how central's proxy and app gateway reach a stack on
a worker) carries a connection only to the address of a workload service that
runs there now, never to the gateway `.1`.

## Placement is opt-in

Workers are not used by themselves. A worker gets new stacks only when:

1. an owner turned **Run workloads here** on for it (Admin → Machines, per
   machine; off for every machine that joins), or
2. an owner pinned an agent's workloads to it:
   `ncl workloads pin --group <agent group> --node <machine id>`.

A pin counts even with the switch off, and reaches a draining machine; it
never counts while the isolation check has not passed (the stack is refused,
with the reason, rather than placed elsewhere). `--node local` pins an agent
to central; `--node none` removes the pin. Among switched-on workers, a stack
goes where the agent's other stacks run when they fit, else to the one with
the most free memory. The card's placement line says which rule decided:
"pinned to *name* by an owner" or "*name* (runs workloads, turned on by an
owner): …". Turning the switch off affects only new stacks; existing ones stay
where they are.

## Automatic moves

A stack stays on its node unless one of these moves it. The unit that moves is
one agent's stacks on one node (they share a workload network), and the agent
is told where they went; service addresses stay the same.

- **A worker stops answering** (always on). Its stacks without data start
  elsewhere at once. For a stack with data, after 15 minutes an owner gets a
  card offering a restore on another node from its last backup (changes since
  that backup are lost). When the worker links again, the copies of stacks
  that left it meanwhile are removed there.
- **Rebalancing and consolidation** (hourly, only with
  `NANOCLAW_WORKLOAD_AUTOMOVE=1`): a worker above 85% memory for 15 minutes
  gives up an agent's stacks to one with room; central's stacks move to a
  worker as soon as one has room; and the least-loaded worker is emptied onto
  the others when everything on it fits there, then logged as idle.

Targets are the workers placement would use (switched on, linked, isolated,
3 GB of disk free), and a move deploys like any start: images go from central,
and builds are held to the approved Dockerfiles. A stack with data is stopped,
backed up to central and restored on the new node before it starts; it moves
only after 15 minutes without traffic, at most once a day. Never moved: pinned
agents, stacks whose build changed since the approval, and stacks that run on
central only (runtime egress, workload secrets). A move that fails puts the
stack back where it was, with the reason in its error.

## Status

Admin → Machines shows one line per worker:

| Line | Meaning |
| --- | --- |
| Isolated | The latest check passed, recently. |
| Not isolated — host rules missing | The check got through; workloads there are stopped. The ⓘ shows the command to run on the worker. |
| Not checked yet | No result: the worker service is older, not linked, or could not run the check. |
| Not checked recently | The last pass is older than 45 minutes. |

From the host: `ncl workloads workers` lists each worker with its switch,
link, isolation result and stacks; `ncl workloads worker-set --id <m-…>
--workloads on|off` is the switch.

## Published apps of stacks on workers

Caddy reaches an app on a worker through a relay: a unix socket in the
gateway's run folder (0700, NanoClaw's own user, mounted into the Caddy
container), whose connections NanoClaw carries over the worker's link. No TCP
port is opened, so another local process cannot skip the gateway's sign-in
check. Every request passes that check first.
