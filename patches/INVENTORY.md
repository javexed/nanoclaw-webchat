# Patch inventory — what each residue patch is, and where it should end up.
#
# patches/ holds webchat's edits to files NANOCLAW owns (files we own live in
# app/). Three sub-folders by DESTINY, so the ledger doubles as a work queue:
#
#   upstreamable/ — generic fixes and improvements with no webchat concept in
#                   them. Each is a candidate upstream PR; landing one DELETES
#                   its patch. This is where the residue shrinks fastest.
#   product/      — webchat features that still need a core touchpoint. These
#                   shrink when a seam registry absorbs them, not by upstreaming.
#   local/        — install-local reality: fork-specific skill payloads, the
#                   OpenCode-removal reference sweep, ignore entries. Neither
#                   upstreamable nor a product feature; expected to persist.
#
# Regenerate a patch after editing a composed tree:
#   scripts/regen-patches.sh <composed-tree> <file> ...

## UPSTREAMABLE — candidate upstream PRs (54)

.claude/skills/add-onecli/scripts/setup.ts
    keep OneCLI's management API and Postgres off the docker bridge on Linux.
    OneCLI's compose file binds every port to ONECLI_BIND_HOST, which setup
    sets to the bridge so containers reach the gateway; that also exposed the
    API (no auth in a local install) and Postgres (compose default password)
    to every container on the host. Fresh installs now bind the API to
    loopback, add a loopback gateway port beside the bridge one, publish no
    Postgres port, and write ONECLI_URL / api-host / APP_URL on loopback;
    `--private-ports` migrates an existing install; updates run it
    (deploy/onecli-private-ports.sh). Before that recreate it records the
    running OneCLI version in ~/.onecli/.env when none is recorded: the
    compose file falls back to `latest`, and an install that never saved its
    pin would otherwise be upgraded (irreversible database migrations) by a
    port change. DELETE when upstream ships an
    equivalent, or OneCLI's compose file binds the API and database privately
    itself.
setup/verify.ts
    exports CHANNEL_ENV_KEYS so a test can neutralise exactly the credential
    env vars that mark a channel configured: an ambient GITHUB_TOKEN (every
    Actions runner sets one) otherwise invents a github channel and fails
    setup/verify-slack.test.ts. Submitted upstream; DELETE both this and the
    test patch when it merges.
setup/verify-slack.test.ts
    the other half: stubs those keys empty in beforeEach and calls
    vi.unstubAllEnvs() in afterEach, so the suite stops inheriting ambient env.
container/Dockerfile
    rtk (bash-output compression) baked in, arch-aware. Also carries product
    lines: openssh-client and the deploy-keys `Include` for agent git access, and
    the `nanoclaw:image-layers` marker region skill-conformance.test.ts checks.
    The marker region alone is an upstream candidate.
container/agent-runner/package.json
    pin @anthropic-ai/claude-agent-sdk exactly instead of ^. The bun tree has
    no minimumReleaseAge policy, so a caret held only by bun.lock lets one
    non-frozen install float the SDK; upstream's CLAUDE.md already says to bump
    it deliberately. No lockfile change.
src/channels/chat-sdk-bridge.ts
    the Discord Gateway's loopback webhook server ends idle keep-alive sockets
    itself (1 s), so an idle client socket never outlives its test and
    trips Node's bundled-undici parser-timer crash on slower suites
src/delivery.ts
    a busy SQLite lock on a session mailbox read skips that session for one poll (warned once a minute) instead of logging an error; see app/src/mailbox-busy.ts
container/agent-runner/src/formatter.test.ts
    tests for redaction
container/agent-runner/src/formatter.ts
    redact credential-shaped substrings before text reaches users
container/agent-runner/src/integration.test.ts
    origin-guard + lenient-output integration coverage
container/agent-runner/src/scheduling/task-script.test.ts
    concurrency regression coverage for the taskId path-collision fix
container/agent-runner/src/scheduling/task-script.ts
    fixed taskId script-path collision (2 concurrent callers sharing an id
    could clobber each other's script content or unlink each other's temp
    file); path now carries a random UUID
container/agent-runner/src/mcp-tools/index.ts
    per-module tool isolation
container/agent-runner/src/mcp-tools/server.ts
    shape guard for malformed tool definitions
container/agent-runner/src/providers/mock.ts
    richer mock descriptor for provider tests; declares supportsMcpTools
scripts/add-resend-steps.test.ts
    give the throwaway root a .git, so the gitless-deploy fallback in
    skill-apply.ts does not replace the stubbed git (rides with that patch)
scripts/skill-apply.test.ts
    tests for the gitless fallback and the payload-failed guard; scratch dirs
    removed in afterAll
scripts/skill-apply.ts
    gitless (tarball) deploy fallback for from-branch copies, and a failed copy
    disables the append/json-merge wiring that depends on it. (Secret masking
    in logged commands is upstream's: ExecContext.redact.)
src/guard/guard.ts
    guard decisions emitted to the audit log (pairs with the overlay's
    src/audit.ts — an upstream PR carries both)
vitest.config.ts
    setupFiles: audit-log redirection for tests (pairs with vitest.setup.ts)
setup/auto.ts
    headless setup (NANOCLAW_HEADLESS=1: cloud-init/CI) instead of aborting on
    stdin EOF; app/deploy/webchat-deploy.sh sets it
setup/providers/install.ts
    resolve the remote that actually carries the provider branch being copied,
    not whichever remote carries `channels`; falls back to the channels resolver
setup/lib/skill-driver.test.ts
    scratch dirs removed in afterAll
setup/channels/run-channel-skill.test.ts
    scratch dirs removed in afterAll
setup/channels/whatsapp.test.ts
    engage-config scratch dir removed in afterAll
setup/service.test.ts
    tests for the PATH fix
setup/service.ts
    /snap/bin on the service PATH so snap CLIs (tailscale) resolve. The
    linger check (read back from `loginctl show-user`) and the stale-docker-group
    handling this once carried are upstream now (#3798).
src/drivers/docker-driver.ts
    when the socket exists but is forbidden, the boot banner names the docker
    group and the fix (`loginctl terminate-user`), not "ensure Docker is
    installed and running" — which sends the operator to check the one thing
    that already works in their shell. Conservative match; anything
    unrecognised keeps the generic advice. (The rm --force race half is
    upstream.)
src/drivers/docker-driver.test.ts
    coverage for the above: permission-denied on an existing socket names the
    group and not the daemon.
.claude/skills/add-opencode/payload/container/agent-runner/src/providers/opencode-config.ts
    default OPENCODE_SMALL_MODEL to the main model. With none configured
    OpenCode asks its catalogue for a small cloud model that a local endpoint
    never serves, so every auxiliary call (titles, summaries) fails. Webchat
    sets the env var itself; this covers a hand-applied skill. Upstream's
    payload, hence a patch on the skill directory.
container/agent-runner/src/mailbox/registry.test.ts
    make the unreadable-context test uid-independent: root (CI containers)
    bypasses mode 0o000, so it spies Bun.file for that one path and json()
    rejects with EACCES regardless of uid.
src/cli/resources/destinations.ts
    destination-change refresh: force active sessions to see the new map (silent-bug path)
src/cli/resources/groups.test.ts
    add-mcp-server transports (--url / --type / --headers / --command), and an
    agent's --model update restarting its session
src/cli/resources/groups.ts
    FK-aware group deletion for module-installed tables; an agent's approved
    `config update --model` restarts its session, so no second restart card
    Product touchpoint: a template restamp that writes the persona records it
    as the approved baseline (instruction guard).
src/container-runner.test.ts
    test for the memory-cap default
src/container-runner.ts
    root-host chown, user-skills mount, memory cap default, bun cache, per-group egress;
    killContainer issues one stop per runtime (a repeat call only adds its exit
    callback) and isContainerStopping() lets the reconcile leave a stop in
    flight, or a teardown awaiting retry, alone. Coverage in
    app/src/container-runner.stop-once.test.ts.
    Product touchpoint: the instruction guard's spawn check
    (guardStandingInstructions) runs after initGroupFilesystem, before
    buildMounts composes the project document; it needs the session to card
    the right approvers and tell the agent its edit is held. buildMounts also
    mounts the guard's approved snapshot read-only at /app/.instruction-baseline
    for the runner's per-turn check.
    It also mounts the user-scope skills directory read-only over the
    read-write Claude home (userSkillsReadOnlyMount): only the host writes skills.
src/db/agent-groups.ts
    lifecycle status setter with validation
src/db/db-v2.test.ts
    test-row shape for the extended container config
src/db/sessions.ts
    getExpiredPendingApprovals, the TTL sweep's feed (app expiry.ts), plus a
    note against reintroducing a delete-before-replay claim
src/group-init.ts
    rtk bash-output compression hook; upstream memory-reconcile coexistence; settings.json read and replaced by descriptor (a planted symlink or FIFO is refused)
src/host-sweep.test.ts
    tests for the sweep fixes
src/host-sweep-grace.test.ts
    adds isContainerStopping to the container-runner mock: the reconcile now
    asks it before enforcing the SLA (see src/reconcile-session.ts).
src/host-sweep.ts
    bloated-continuation self-heal + sweep hygiene
src/modules/agent-to-agent/agent-route.test.ts
    reproduction test for the a2a self-loop; per-person session routing coverage
src/modules/agent-to-agent/agent-route.ts
    a2a self-loop guard (an error reply routed back to its own session floods the room);
    where sessions belong to people (an a2a session ownership is registered), the
    target session is chosen by owned-route.ts so a message stays with its person
src/modules/agent-to-agent/message-gate.test.ts
    self-loop guard coverage
src/modules/approvals/response-handler.test.ts
    tests for the double-fire guard
src/modules/approvals/response-handler.ts
    double-fire guard on the approve path (slow handler tempts a second click); session-less rows (workload approval cards) routed to sessionless.ts
    checkApprovalClick: a refusal carries a reason the channel can show; an owner may decide a card named for someone else (audited as approval.owner_override)
src/modules/self-mod/apply.ts
    respawn ALL of a group's sessions after install/mcp change, not just one
src/reconcile-session.ts
    UTC-safe claim-timestamp parsing (zone-less SQLite stamps read as local
    made the claim-stuck check kill fresh claims on a non-UTC host), plus the
    bloated-continuation self-heal: after two ceiling kills with no output,
    clear the stored continuation so the next turn starts fresh. Only a kill
    with processing claims open (a stuck turn) counts, once per container
    incarnation (every kill when the incarnation is unknown); an idle container
    reaped at the ceiling never does. The reconcile skips a container already
    being stopped. Coverage in
    app/src/reconcile-session.ceiling.test.ts.
    ONE PRODUCT HUNK rides here too, because a file has one patch: for a task
    session the reconcile first runs the task-health policy
    (app/src/modules/task-health), BEFORE it counts due messages and wakes a
    container — a run that died is still pending, and the wake would otherwise
    re-run it. Not upstreamable; it moves to a seam registry (a pre-wake
    reconcile hook) if one ever exists, and must be dropped from any upstream PR
    made from this patch.
    a busy mailbox lock skips the session for one sweep instead of logging an error (mailbox-busy.ts)
src/router.ts
    agent lifecycle gate (active/paused/archived) + prime negative-lookahead;
    the seam's turn-gate call also passes `wake` (see src/seam/session-hooks.ts)
src/session-manager.attachments.test.ts
    coverage: hostPath attachments (large uploads staged by the adapter) reach
    the container inbox instead of being skipped silently
src/session-manager.ts
    chown session dirs AFTER DB creation (root-host EACCES)
src/templates/create-agent.test.ts
    test timeout for slow CI runners

## PRODUCT — shrink via seam registries (59)

container/cli-tools.json
    Claude Code 2.1.354 (Opus 5.6 and Sonnet 5.6), with the SDK pin (container/agent-runner/package.json);
    upstream is on 2.1.352. DELETE when upstream bumps past it.
src/seam/session-hooks.ts
    two additions to the seam's session hooks: turn gates are told whether the
    delivery wakes the agent (`wake`; false = context only), so a gate may let
    context through; and an optional session catch-up hook, run before a wake
    turn the router writes itself, so a module can first add context rows the
    session missed. Belongs in the seam; carried here until it moves.
src/seam/routing-hooks.ts
    vetoTurn passes `wake` to the gates, and reKeyedTurn runs the catch-up
    hooks for a wake turn that is not re-keyed. Same seam move as above.
src/providers/provider-container-registry.ts
    lacksMcpTools capability. NEGATIVE polarity on purpose: this registry is
    sparse (a provider with no host-side container needs never registers, and
    `claude` is exactly that), so absence must keep today's behaviour.
src/project-doc-compose.ts
    do not compose MCP tool documentation into the project doc of a group whose
    provider has no MCP client. Covers both the built-in module fragments and
    user-added external MCP servers; `cli` and `scheduling` survive the cut
    because they teach `ncl`, which rides the session DB rather than MCP.
    Also an optional ProjectDocObserver: told what each source contributed or
    why it was left out, and handed the final document instead of it being
    written (a dry run). `ncl groups context` reads the composition through it
    rather than re-deriving the rules. Insertions only; no observer, no change.
src/project-doc-compose.test.ts
    coverage for the above, including the polarity (an unregistered or
    undeclared provider is unaffected)
container/agent-runner/src/destinations.ts
    do not describe the MCP messaging tools to a provider that has none (pi, and
    any harness with its own fixed toolset); a model promised `send_message` it
    cannot call loops trying to keep the promise. Gated on
    AgentProvider.supportsMcpTools, so upstreaming this wants the types.ts hunk
    of the same name alongside it.
container/agent-runner/src/destinations.test.ts
    coverage for the above, both chat and task mode
setup/index.ts
    provider-install step registration
src/backfill-container-configs.ts
    backfill for the extended config columns
src/container-runner.egress-adoption.test.ts
    upstream's adoption fixtures taught that lockdown detaches the gateway
    (companion to egress-lockdown.ts)
src/egress-lockdown.test.ts
    upstream's attach tests inverted: the gateway is kept off the locked network, re-detached on heal
src/egress-lockdown.ts
    per-group lockdown (`force`) alongside the install-wide flag; the selected gateway kept OFF the network and its endpoint pointed at central's egress filter on the bridge
src/modules/approvals/primitive.test.ts
    tests: an unnamed fan-out leaves approver_user_id null; a policy-named approver is recorded
src/modules/approvals/primitive.ts
    approver fan-out: every eligible admin gets the card, first response wins — approver_user_id records only a policy-named approver, so a fan-out is never an exclusive assignment; exports APPROVAL_OPTIONS for the session-less sibling
src/types.ts
    agent-group lifecycle status type

src/mailbox/model.ts
    add the 'interrupt' inbound kind — the webchat stop button writes a control
    row of that kind (trigger=false, never wakes a container) and the runner's
    poll loop consumes it to abort a live turn.
container/agent-runner/src/mailbox/model.generated.ts
    the same change, byte-identical: `pnpm mailbox-model:check` cmp's the two
    copies, so this patch must always mirror src/mailbox/model.ts exactly.
container/agent-runner/src/providers/claude-config.ts
    per-server MCP tool allowlist (`enabledTools`) → SDK `allowedTools`
src/db/migrations/portability.test.ts
    grandfathers the webchat module's pre-async-driver migrations
src/modules/cross-session-context/backfill.ts
    skip per-member (`::`-keyed) sessions — they get context from their own
    transcript sync
src/provider-contracts/realize.ts
    skill symlinks point at whichever mount holds the skill (shipped or
    imported); dangling links for deleted skills are removed
src/provider-surfaces.test.ts
    expects the imported-user-skills mount
container/agent-runner/src/cross-session-echo.test.ts
    a mirrored context row (trigger 0, not an echo) is never a command.
.claude/skills/add-opencode/SKILL.md
    the agent-runner provider barrel imports OpenCode guarded: a group's own
    image built on an older base lacks @opencode-ai/sdk, and the plain import
    made every such agent die at start.
.claude/skills/add-opencode/payload/container/agent-runner/src/providers/opencode.ts
    the event pump hands each event to opencode-feed.ts, which forwards tool
    calls and reasoning to the thinking bubble (the provider-message seam); and
    supportsMcpTools, so the prompt describes send_message and destinations.
.claude/skills/add-onecli/payload/src/gateway-providers/onecli.ts
    map a derived agent identity (per-member credentials) to its agent group
    before the ownership check and the core approval request
.claude/skills/add-onecli/payload/container/skills/onecli-gateway/SKILL.md
    secret intake points at the webchat Agents → Secrets UI, not the OneCLI dashboard;
    an access_restricted manage_url (an internal address) is never relayed
.claude/skills/add-onecli/payload/container/skills/onecli-gateway/instructions.md
    never show a credential_not_found secret_url or an access_restricted
    manage_url (both internal addresses); a room admin grants access in
    Agents → Secrets
container/CLAUDE.md
    search conversations/ before saying there is no record of an earlier exchange
container/agent-runner/src/config.ts
    lenientOutput + learning config surface read by the runner
container/agent-runner/src/index.ts
    module imports (status feed, learning, send-file hint, task-run marks, instruction guard); the prompt addendum
    is built after the provider so it can consult supportsMcpTools; records the
    built addendum and memory section in session state (context-snapshot.ts)
container/agent-runner/src/mcp-tools/cli.instructions.md
    agent-facing CLI instructions; --model needs no `groups restart`
container/agent-runner/src/mcp-tools/core.instructions.md
    agent-facing core instructions
container/agent-runner/src/poll-loop.test.ts
    coverage for the poll-loop product behaviour
container/agent-runner/src/poll-loop.ts
    interrupt handling, lenient output, origin guard, terminal-error surfacing, empty-turn net;
    a lenient (small local) model keeps the result door for the misfire guard, everyone
    else takes the provider's mid-turn delivery (deliversMidTurn)
container/agent-runner/src/poll-loop.midturn.test.ts
    deliversMidTurn
container/agent-runner/src/providers/claude.ts
    thinking/reasoning stream taps (and a request for thinking summaries, which
    newer models omit by default), text-delta and message-complete taps for the
    live reply preview, restricted-review support, supportsMcpTools
container/agent-runner/src/providers/claude.fast-mode.test.ts
    its exact-settings assertions include the thinking-summaries request
container/agent-runner/src/providers/types.ts
    provider capability flags (supportsRestrictedReview, supportsMcpTools —
    positive polarity on purpose: every provider that passes NanoClaw's MCP
    servers declares it), lenientPrompt
docs/SECURITY.md
    egress section points at the per-group filter (docs/webchat/security.md)
eslint.config.js
    lint rules for the webchat PWA frontend
scripts/skill-conformance.test.ts
    seeds container/Dockerfile with the nanoclaw:image-layers region, so a skill
    that adds an image layer with `nc:append at:` applies in the fixture root
    instead of bouncing to an agent
src/channels/adapter.ts
    senderAgentGroupId for a2a loop-back attribution
src/channels/channel-registry.ts
    thread the producing session/agent through the adapter, after upstream's
    deliveryId (the seam's deliver() overload declares both)
src/config.ts
    egress network named per install (installs sharing a daemon must not share a lockdown network); NANOCLAW_EGRESS_EXTRA_DEFAULTS for the allowlist
src/container-config.ts
    egress/learning/lenient config plumbing + MCP tool allowlist and private-LAN http
src/container-config.test.ts
    regression test: egress reaches container.json
src/db/container-configs.ts
    egress + learning columns
src/drivers/index.ts
    a session-container gateway consults the network-policy seam before its
    early return: an agent a module filters is refused rather than started on
    the sidecar's unfiltered network (moving the seam call above upstream's
    return would retire this)
src/cli/registry.ts
    `precheck` on a command and the PrecheckResult it may return: an approval
    verb checks its arguments before any card is made, adds plain-language
    text above the command line, and pins values (hashes, digests) into the
    approved arguments. Used by `ncl workloads up|delete|restore`. A seam
    registry for card text would retire the three cli patches.
    Also registerApprovalWords: an installed surface's words for the agent
    around an approval-gated command (who can approve it and where, while it
    waits; a readable, redacted outcome once it ran). With none installed, or
    one that throws, dispatch keeps its own text. Webchat's lives in
    app/src/modules/approvals/words.ts.
src/cli/crud.ts
    passes a custom operation's `precheck` through registerResource
src/cli/dispatch.ts
    runs the precheck in the hold branch: a refusal answers the agent before a
    card; pinned values join the args (shown in the fenced command line, carried
    by the approved replay); the precheck's title/summary/detail go above the
    unchanged command line through a spread-last override of title/question,
    with its own card-length check
    asks the approval words (registry.ts) for the held reply and for the
    approved outcome before its own text; insertions only, the original lines
    still run when no words are installed
    one 'cli.command' audit line per state-changing ncl command (host or
    agent caller, command, ok/failed, id args only; reads are skipped)
src/cli/dispatch.test.ts
    tests for the precheck: refusal before a card, words above the full
    command line, pinned args overriding the agent's own; the cli.command
    audit line (ids only, reads skipped)
src/modules/agent-to-agent/db/agent-destinations.ts
    audit 'destination.add' / 'destination.remove' for every destination edge
    (who can address whom). Actor 'system'; the caller's own audit line
    (room.wire, cli.command) names the person or agent. Insertions only: the
    bulk delete counts the rows first rather than reading the delete's result.
    A seam hook on destination changes would retire it.
src/modules/index.ts
    module barrel registrations, including approvals' expiry and words
src/modules/typing/index.test.ts
    tests for the typing attribution
src/modules/typing/index.ts
    agentName on the typing indicator (multi-agent rooms). It rides its own
    slot AFTER upstream's status/statusKind, which the delivery adapter binds
    positionally.
container/skills/self-customize/SKILL.md
    standing instructions are approval-gated in this fork (instruction guard);
    the skill no longer tells agents the edit applies without approval

## LOCAL — install-local, expected to persist (5)

.claude/skills/add-karpathy-llm-wiki/llm-wiki.md
    OpenCode-removal reference sweep
.claude/skills/add-mnemon/SKILL.md
    OpenCode-removal reference sweep
.claude/skills/customize/SKILL.md
    OpenCode-removal reference sweep
.claude/skills/update-skills/SKILL.md
    OpenCode-removal reference sweep
.gitignore
    ignore entries for composed-install artifacts, PLUS an upstreamable hunk:
    `data/` anchored to `/data/`. Unanchored, it matches any directory named
    data at any depth — including templates/data/, one of four first-party
    template categories, which is therefore invisible to git in every install
    that keeps its template library in-tree. Filed here, not in upstreamable/,
    only because a file gets ONE patch and the rest of this one is local.
