---
name: workloads
description: >-
  Workloads: run the apps you build (a Compose stack — web app, API, database)
  on NanoClaw itself with `ncl workloads`, and reach them from your own
  container. Use this skill whenever you plan, design, build, deploy, run, host
  or test an app or service (before choosing its stack), think you need a
  server or VM for one, or bring an existing project's docker-compose.yml over. Covers the rules a stack must follow,
  converting a Compose project, builds, approvals, addresses, logs/exec, disk
  quota, backups and restore, and publishing an app to people.
---

# Workloads

A workload is a Docker Compose stack that NanoClaw runs **for you**, on its own
host: you write `compose.yml` in your workspace, NanoClaw checks it and runs
it. You do not get a Docker socket or a VM — `ncl workloads` is the interface.

Workloads are off unless an owner turned them on for this host. If a command
says "workloads are off on this host", tell the person: an owner turns them on
in **Admin → Publishing** (the Workloads switch), which also says what is
missing on the host and the command that fixes it. Do not try to work around
it.

## Deploy

1. Write the Compose file under `/workspace/agent/`.
2. `ncl workloads check --name myapp --file myapp/compose.yml` — lists what the
   rules refuse, the memory/CPU it will take, and what was `translated`. Fix
   every refusal and repeat.
3. `ncl workloads up --name myapp --file myapp/compose.yml --reason "<what it is for, one line>"`
   — waits for an owner's approval card, which shows each image with the exact
   version (digest) it will run. You are told the result.
4. After a change: `ncl workloads redeploy --name myapp --file myapp/compose.yml`
   — no approval while the images, capabilities and size are the approved
   ones. A new image or tag, an added capability or more memory/CPU needs `up`
   (a new card). The build runs in the background: the command returns
   at once and the result arrives as a message. Wait for it; do not run it
   again.

A redeploy keeps the app up: people keep using the previous version while
the new one builds, and are switched over in the few seconds the containers
are replaced. A build that fails changes nothing: the previous version keeps
running, and `list` shows it `running` with an error starting "not deployed".
So redeploy whenever a change is ready to try, tell the person once the
result says it is live, and keep coding meanwhile.

Images and build base images already on this host are used as they are (no
registry request); add `--pull` to `up` or `redeploy` only when the person
wants newer base images. "Docker Hub's pull limit is used up" means wait up
to an hour and try again.

An image runs at the version approved on the card, even if its tag moves
later: to take a newer version, run `up` again. Only public images can be
pulled (no registry logins).

The name is 2–30 lowercase letters, digits and hyphens.

## Builds

`build:` works only where an owner turned on confined builds (**Admin →
Publishing**, the Confined builds switch); otherwise the check says so. Then
either tell the person that, or use a published image (configuration in
`environment`, data in a volume). Do not pack app code into environment
values or commands to get around a missing build: ask for builds instead.
Where builds are on:
- the build folder must be inside your workspace;
- app code in it may change freely; a changed Dockerfile or changed build
  args need `up` (a new card), and the Dockerfile is checked again right
  before each build;
- builds run with your own network access (plus any registries allowed for
  your builds) through `HTTP(S)_PROXY`, and get no credentials. Package
  sources a build downloads from are switches an admin of this agent turns on
  in **Agent → Apps → Build sources** (an owner approves each): **Docker Hub**
  (base images such as `FROM node:22`), **npm**, **OS packages** (`apk add`,
  `apt-get install`), **PyPI** and **GitHub images** (`ghcr.io`). Name the
  one the build needs.
  If a build is refused reaching a registry, tell the person that;
- tools that ignore the proxy (e.g. `pecl`, some installers) have no way out:
  fetch with `curl` first, then install from the file;
- builds never go through the credential gateway and never get your Secrets:
  a gateway answer such as `credential_not_found` says nothing about a build;
- private images (`FROM` or `image:` from a registry that needs a login) cannot
  be used: tell the person. Never work around one by vendoring its files,
  merging its Dockerfile into yours or rebuilding it;
- up to about 70 image layers (each `RUN`, `COPY`, `ADD` adds one, on top of
  the base image's); past that a step fails with an `overlay` mount `invalid
  argument`: join `RUN` steps with `&&`;
- at most 20 builds an hour without a card; a build may run up to 120 minutes.
  Saving very large layers is slow here, so keep big downloads and caches out
  of the image.

## Bringing in an existing project

To deploy a project that already has a `docker-compose.yml` (one people
also run locally), keep its files as they are, so local builds stay the
same:

1. `check` the project's own file, unchanged. Most of it is translated
   (see What a stack may contain); read what is still refused.
2. Put the changes in a copy beside it, `compose.workload.yml`, never in
   the original. Non-secret values may go in a `.env` beside it. Change only
   what `check` refuses, and tell the person each change and why.
3. Host-path mounts are the usual refusal. For each one:
   - the Dockerfile already copies that folder in → drop the mount;
   - data the app writes (uploads, backups, a database) → a named volume;
   - files the image doesn't carry (excluded by `.dockerignore`) → add the
     few the app needs with a `COPY` (and a `.dockerignore` exception), or
     a named volume; a small config file (≤64 KB) → `configs`.
4. Set `deploy.resources.limits` if the project sets none: the default
   (512 MB, 0.5 CPU) is too small for most web apps with a database.
5. Apps that check the host name (Drupal `trusted_host_patterns`, Django
   `ALLOWED_HOSTS`, Rails `hosts`, Vite `allowedHosts`) refuse other names:
   allow the service name, `198.18.*` addresses, and the app's published
   host name (from `ncl workloads routes`). "The provided host name is not
   valid" or a 400 on every page means this.
6. Secret values in the project's files (keys, connection strings,
   passwords) do not belong in a workload: use test values, never copy real
   ones into the copy or `.env`, and tell the person that a key that sat in
   a file in plain text should be rotated.
7. `check` again, show the person its output, then `up`.

A workload is a sandbox for the people who use you, not the project's
dev, test or production environment. Leave those where they are (their
servers, sign-in and deployments); never stop or change them unless the
person asks.

### Moving an existing deployment's data

When the person wants a running copy's data in the workload too:
- databases: dump and restore into the workload (`ncl workloads exec`
  into its database; `pg_dump | pg_restore`, `mysqldump | mysql`), then
  the app's own update step (`drush updb`, migrations);
- uploaded files: copy into the named volume that holds them;
- compare a few counts (rows, files) between the two copies, and tell the
  person;
- never run a step that resets settings from files (`drush cim`, fixtures,
  seeds) on migrated data: settings that live only in the database are lost.

## What a stack may contain

Allowed: `image`, `build` (see above), `command`, `entrypoint`, `environment`,
`depends_on`, `healthcheck`, `expose`, **named** volumes, `tmpfs`,
memory/CPU limits, labels, and `cap_add` from a short list (`CHOWN`,
`DAC_OVERRIDE`, `FOWNER`, `FSETID`, `SETUID`, `SETGID`, `NET_BIND_SERVICE`,
`KILL`) — every other capability is dropped. Databases that start as root and
switch user usually need `cap_add: [CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER]`.

A project's own `docker-compose.yml` usually works as it is: NanoClaw
translates what is safe and `check` lists every translation (the approval
card shows them too):

- `${VAR}` forms are filled from the `.env` next to the Compose file (never
  from anywhere else); unset ones are left empty and listed.
- `include`, `extends`, `env_file` and `configs` read files from your
  workspace only (configs that come from an environment variable are
  refused). `secrets` are refused: their values would be stored with the
  stack, so a workload gets test values, never real ones. For real keys,
  see Workload secrets below.
- `ports` become `expose` (nothing is published on the host); `networks`,
  `links` and `container_name` are dropped, and those names still reach the
  service; services with `profiles` are left out, as Compose does.
- Volume `name:` and `external` are dropped: the stack gets its own volume,
  which starts empty.

Still refused: host-path or socket volumes (`./data:/data`,
`/var/run/docker.sock`), `privileged`, other capabilities, `cap_drop`,
`devices`, `network_mode`, `pid`/`ipc`, `security_opt`, `gpus`, `dns`,
`extra_hosts`, `pull_policy`, `logging`, `build.additional_contexts`, YAML
anchors merged with `<<`, and YAML tags (`!something`). Images and labels may
not carry `nanoclaw*` or `com.docker.*` labels.

Limits: a service without one gets 512 MB and 0.5 CPU. All your stacks
together share your quota: `ncl workloads quota`. Small services rarely need
the default — set `deploy.resources.limits` (e.g. `cpus: "0.25"`,
`memory: 256M`) so more fits. A running, starting or asleep stack holds its
approved size; a stopped or failed one holds nothing, so starting it needs
room then (else: `not enough workload memory to start …`).

## Reaching your services

Each service gets a fixed address on your private network, shown by
`ncl workloads list` / `ps` (e.g. `web` → `198.18.0.12`). From your container:
`curl http://198.18.0.12:8080/`. Addresses stay the same across redeploys.
Go through the proxy your container is given (`HTTP_PROXY`/`http_proxy`;
curl uses it): a stack on another machine is reached only that way, so raw
sockets (`/dev/tcp`, `nc`, a database client) time out there.
Services reach each other by service name, as in any Compose project.
Stacks cannot reach the host, and have **no internet access by default** —
pulls and builds happen at deploy time, so put dependencies in the image.

## Calling out at runtime (`x-nanoclaw-egress`)

When a service must call something while it runs (an outside API, a model
server on the LAN), declare those hosts on that service:

```yaml
services:
  api:
    image: ghcr.io/example/cards-api:1.4
    x-nanoclaw-egress:
      - api.example.com          # ports 443 and 80
      - "*.example.org"          # its subdomains, port 443 only
      - "192.168.0.20:11434"     # a LAN address: literal, with its port
```

- It needs an owner's card: the card lists what each service may call, and
  adding or removing a host later needs a new card (`up`, not `redeploy`).
- Every entry must be something **you** may reach yourself (your Network
  allowlist, or your own model's address). Ask an admin to add a host to your
  Network list first; if it is later removed from you, your stacks lose it too
  (open connections included).
- Declare well-known hosts you trust: approving a name trusts whoever
  controls its DNS, which can point it at any public address.
- It works over HTTP(S) through the proxy NanoClaw sets on that service
  (`HTTP_PROXY`/`HTTPS_PROXY`, `NO_PROXY` for your own stack,
  `NODE_USE_ENV_PROXY=1` for Node). A client that ignores those variables, or
  anything that is not HTTP (a database, SMTP), gets nowhere.
- No bare `*`, no wildcard over numbers (`*.0.5`), no IPv6, at most 10
  entries, never this host or `localhost`. An Ollama server takes inference
  only, over plain `http://`.
- Such a stack runs on central only. If a deploy says runtime egress is off,
  tell the person an owner turns it on.
- `ncl workloads status --name <name>` shows what each service may call and
  what it was refused lately.

NanoClaw may move your stacks between machines (a busy or lost worker);
you get a `[System]` note saying where. Addresses stay the same.

**Never** give a person a `198.18.…` address or a port as a link; those work
only from your own container. To let people open an app, publish it (below).

## Workload secrets

For an app that holds its own keys (an API key, a database password):

- An owner sets them on the host; the stack's containers get them as
  environment variables. They are never in your workspace.
- `ncl workloads secrets --name myapp` lists their **names** (never
  values). Configure the app to read those variables.
- Never put a real key in a Compose file, `.env` or the workspace. Ask an
  owner to add it as a workload secret, naming the variable and the service.
- While a workload has secrets, everything that runs is pinned: each
  service's command, environment and the rest, and every file it is built
  from. Any change, and a secret added after the last approval, needs `up`
  (an owner's card). `exec` into it is for owners only, and `logs` show
  the values masked.
- Such a stack runs on central only.

## Publishing an app to people

A published app gets its own address (e.g. `https://notes.<tailnet>.ts.net/`,
or on the `port` route NanoClaw's own name with a port of its own, e.g.
`https://<node>.<tailnet>.ts.net:9001/`) on a publishing route an owner turned on for this host, and only the people
its "who can open" rule allows get in; NanoClaw signs them in.

**An app meant for people: deploy and publish in one step.** Prefer this over
`up` followed by `expose` — the owner sees one card, not two:

- `ncl workloads up --name myapp --file myapp/compose.yml --publish tailnet --reason "<what people use it for>"`
  — the card shows what runs and where people open it. `--publish` is the
  route (`tailnet`, `cloudflare`, `port` or `apps`). Options as for `expose`: `--who`,
  `--emails`, `--app`; `--service`/`--port` only when NanoClaw cannot tell
  (it serves the one service that declares an `expose:` port, on that port —
  so declare one, e.g. `expose: ["8080"]`).
- When it is approved you are told one line, e.g. `myapp is running · open it
  at https://myapp.<tailnet>.ts.net (the agent’s members)`: pass that link on as it is.
- If it says the route is not on, tell the person: an owner turns it on in
  Admin → Publishing. You can still deploy now without `--publish` and publish
  later with `expose`.

To publish a workload that already runs:

- `ncl workloads expose --name myapp --service web --port 8080 --reason "<what people use it for>"`
  — asks an owner (approval card). Options: `--app <name>` (the first part of
  its address; default the workload's name), `--route tailnet|cloudflare|port|apps`
  (leave it out unless the person asked for one; if NanoClaw can't choose, it
  says so. An app that is published already stays where it is), `--who agent-members|only-me|signed-in`
  (default `agent-members`: everyone who may use you; `only-me` is the person
  who approves the card). On `cloudflare` and `apps`
  also `--who specific --emails a@example.com,b@example.com` (named people,
  who must also be NanoClaw users signed in with that address).
- `ncl workloads routes` — your apps, their address, who can open them, and
  whether they are live. `ncl workloads list` shows the same per workload
  under `open`.
- `ncl workloads unexpose --app myapp` — stops publishing at once.

If `expose` says no publishing route is on, tell the person: an owner turns
one on in Admin → Publishing. Hand people the `url` from `routes`, never
anything else. An app takes up to a couple of minutes to come up after the
card (its state is `starting`); `url` stays empty until it is
live. A state starting `not reachable:` says what is wrong — pass it on.

**The `apps` route.** When an owner turned it on, an app opens at
`https://<nanoclaw>/apps/<name>/` and this is the default: `--publish yes`, or
`expose` without `--route`. Such an app:

- is served at that path: use relative links, or read the prefix from
  `X-Forwarded-Prefix` (`/apps/<name>`);
- always runs sandboxed, with NanoClaw's API out of reach. There is no way to
  turn that off, so build the app to work inside it;
- **loses browser storage on every reload** (`localStorage`, `sessionStorage`;
  no IndexedDB, no service worker). Keep anything worth keeping on the app's
  server. Its cookies last until NanoClaw restarts;
- can't serve an HTML page or a style sheet over 1 MB (the person sees an
  error). Split it, or put large data in its own request;
- shows a "Leaving to <host>" page with a link when it redirects to another site.

Your app learns who is calling from request headers: `X-NanoClaw-User` (their
sign-in name), `X-NanoClaw-Name`, and `X-NanoClaw-Identity` (a signed token
for the app's own hostname, valid two minutes; the public key is at
`/.nanoclaw/jwks.json` on the app's address). On the `apps` route the key is at
`/apps/<name>/.nanoclaw/jwks.json` and the hostname is `<name>.apps.internal`.
An app that can't reach its own address needs the key as a file in the project.
It never receives the visitor's own credentials or cookies from elsewhere.
Serve plain HTTP on the port you publish; the address is HTTPS for people.

**When it matters who is calling, check the token.** That is any app with admin
pages, personal data, or anything one person may do and another may not. On
every request, on the server: verify the `X-NanoClaw-Identity` signature with
the key, that `aud` is the app's own hostname and that it has not expired, and
take the person from it. Refuse the request when any of that fails, or when the
key can't be read. `X-NanoClaw-User` and `X-NanoClaw-Name` alone are for
display, such as a greeting.

An app with its own sign-in (Entra/MSAL, OAuth) doesn't need it here: people
are already signed in to NanoClaw. If the project also runs elsewhere with
a real sign-in, add a switch only the workload sets (an environment value,
off by default) that skips it. When the switch is on, the app checks the token
as above; keep the real sign-in for the other environments.

## Operating it

- `ncl workloads ps --name myapp` — services, state, address.
- `ncl workloads logs --name myapp [--service api] [--tail 500]`
- `ncl workloads exec --name myapp --service db --command '["psql","-U","app","-c","select 1"]'`
- `ncl workloads stop|start|down --name myapp` — `down` removes containers,
  keeps data. `start` runs the approved images and Dockerfiles.
- `ncl workloads delete --name myapp` — removes data too (approval).

A workload expires after 30 days and is stopped. A published app that people
opened in the last week is renewed automatically before then (you are not
told). Otherwise, a few days before, you get a `[System]` notice: tell the
people in the room. An admin of this agent
extends it in **Agent → Apps** (Extend, 30 days from that day), or you ask
with `ncl workloads extend --name myapp` (approval). After it stopped, extend
it and `start` it again. `ncl workloads list` shows `expires`.

## Sleeping when idle

A stack with no requests for 8 hours sleeps: its containers stop, its data,
addresses and size stay. The next request wakes it in a few seconds: people
opening its page see "Starting…" briefly; your own requests, `exec`, `start`
and `redeploy` wake it too. `ncl workloads list` shows it as `asleep`.

- Only web requests count as use and wake it (people through the gateway,
  your own `curl` through the proxy). A direct connection from your
  container (`psql`, `redis-cli`, `/dev/tcp`) neither counts nor wakes it: if
  you use a stack only that way, or a request fails while it starts, run
  `ncl workloads start --name myapp` first.
- If a wake fails, people opening it are told it could not start and you
  get a `[System]` notice; another try happens a few minutes later.
- A stack that works in the background (a job worker, a scheduled sync) must
  not sleep: `ncl workloads sleep --name myapp --after 0`.
- Another idle time: `--after <hours>`; back to the default: `--after default`.

## Disk, backups, restore

Disk use (volumes, container files, your images, your build cache and your
backups) counts against your quota. At 90% you get a `[System]` warning;
over 100% your stacks are stopped and cannot start until you free space.

Volumes are backed up nightly; the newest 3 are kept.
`ncl workloads backups --name myapp` lists them, `ncl workloads backup
--name myapp` takes one now (the stack pauses for a few seconds), and
`ncl workloads restore --name myapp --backup <stamp>` puts one back
(approval; current data is replaced).

## When something fails

Read the error before changing anything; each says what to fix. Don't
guess, and don't change the project's approach to get around one.

- `check` or `up` says "refused": read each line — it names the key to change.
- State `failed`: `ncl workloads list` shows the error; `logs` shows why.
- `running` with an error starting "not deployed, the previous version is
  still running": the redeploy's build failed and the app was left as it was.
  Fix the error and redeploy; nothing needs restarting.
- A build error starting **"Blocked during the build:"** names each host
  NanoClaw refused and why: not on your allowed hosts (ask an owner), or
  not reachable. Fix that first; the rest of the error follows from it.
- `Dockerfile:<line>` with a step's own output: that step failed; fix it.
- "timed out after 120 min": the build was too slow (usually very large
  layers); it names the steps that took the time. Make the image smaller.
- `overlay` mount `invalid argument`: too many layers (Builds).
- A build that ran twice: each `up`/`redeploy` is one build. Wait for its
  result message; never retry while one runs.
- "changed after the approval": the file, an image's version or a Dockerfile
  changed between the card and the owner's answer — run `up` again.
- Your curl gets 403 for another address: you can only reach your own services.
