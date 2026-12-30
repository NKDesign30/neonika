<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.png">
  <img alt="neonika — an agent runtime that listens before it speaks" src="assets/banner-light.png">
</picture>

Channels come in. Runs happen. Nothing goes out until you say so.

An agent runtime in TypeScript: it takes messages in from a channel, runs an
agent against them, and shows an operator what happened. Runs are persisted,
redacted, and replayable. Nothing is sent back out until you explicitly arm it.

**Status: silent by default.** A fresh install is a complete runtime — it takes
messages in, runs agents, records everything. It sends nothing until you arm
outbound, and arming shows you the targets first. Suppression sits at the seam,
not merely unconfigured.

## Install

Requires Node.js 22.19+ (or 23.11+).

```bash
npm install --global https://github.com/NKDesign30/neonika/releases/latest/download/neonika.tgz
neonika --help
neonika onboard
neonika onboarding-smoke
neonika mission-control-serve        # http://127.0.0.1:8798/mission-control
```

`neonika onboard` is an interactive first-use wizard in a terminal. For CI or
headless hosts, use `neonika onboard --yes` and add channel settings later. The
wizard creates a private local config, bootstraps SQLite memory, links an
explicit owner identity across configured channels, and keeps outbound delivery
suppressed. Tokens remain environment variables and are never written to the
config file.

Discord is configured as the primary hub. WhatsApp is configured as a linked
companion with DMs allowlisted to the owner and groups disabled by default. The
wizard reports WhatsApp login as pending until a real linked-device session has
been verified.

After onboarding, link the companion from an interactive terminal and scan the
QR in WhatsApp under **Linked devices**:

```bash
neonika whatsapp-login
neonika whatsapp-status
neonika onboarding-smoke
neonika whatsapp-shadow-tap
```

The tap accepts only the explicitly linked owner, ignores history replay,
deduplicates message ids across restarts, attaches the same local memory used by
Discord, and records a terminal shadow run. Start both channel taps from the
same workspace so they resolve to the same owner session. The WhatsApp tap does
not send a reply.

For a supervised owner-only outbound canary, stop the shadow tap and start the
separate canary entry point. It accepts only owner messages beginning with
`/neon`, rejects groups and other peers, and checks the persisted outbound arm
again before every reply:

```bash
NEON_CUTOVER_PROMOTE_ENABLED=ready \
  NEON_CUTOVER_STAGE=canary \
  NEON_CUTOVER_CANARY_APPROVED=ready \
  neonika cutover-promote
neonika arm-outbound --yes
NEON_WHATSAPP_CANARY_OUTBOUND_ENABLED=ready neonika whatsapp-canary-tap
```

`neonika disarm-outbound` stops subsequent sends without relying on a process
restart. The canary uses Neonika's private linked-device state and never imports
or shares predecessor credentials. Its receipts and run records contain hashed
targets, not the owner's phone number. The original `whatsapp-shadow-tap`
remains permanently no-send even when every outbound gate is armed.

For a supervised Gateway and Mission Control process, create one private runtime
environment file and install the generated user service. The service runs the
CLI from the installed package, writes logs and rollback evidence below the
private config root, and stores no secret values in its plist/unit or manifest:

```bash
install -m 600 /dev/null ~/.neonika/runtime.env
$EDITOR ~/.neonika/runtime.env
NEON_RUNTIME_SERVICE_MUTATIONS_ENABLED=ready neonika runtime-service install
neonika runtime-service status
```

Upgrade the npm package, then run `install` again. That updates the service to
the new installed CLI, verifies its HTTP health, and automatically restores the
previous definition if the new runtime does not become ready. This is the path
Martin can use both for a first supervised install and for later updates:

```bash
npm install --global https://github.com/NKDesign30/neonika/releases/latest/download/neonika.tgz
NEON_RUNTIME_SERVICE_MUTATIONS_ENABLED=ready neonika runtime-service install
neonika runtime-service status
```

The remaining lifecycle commands are explicit and default-off:

```bash
NEON_RUNTIME_SERVICE_MUTATIONS_ENABLED=ready neonika runtime-service restart
NEON_RUNTIME_SERVICE_MUTATIONS_ENABLED=ready neonika runtime-service rollback
NEON_RUNTIME_SERVICE_MUTATIONS_ENABLED=ready neonika runtime-service uninstall
npm uninstall --global neonika
```

`rollback` swaps to the last verified definition and restores the current one
automatically if that target fails health. `uninstall` removes the supervisor
definition but preserves private logs, audit evidence, and rollback state. On
macOS this uses a LaunchAgent; on Linux it uses a systemd user service. Neither
requires a root daemon or invokes a shell.

Retiring a predecessor is a separate, observed operation. Keep Neonika on the
live `primary` rung, persist a verified non-empty export/import proof, and only
then run the structured stand-down command configured in the private runtime
environment:

```bash
neonika cutover-retire-smoke --config-root ~/.neonika
NEON_RUNTIME_SERVICE_MUTATIONS_ENABLED=ready neonika runtime-service stand-down --config-root ~/.neonika
```

The Retire gate ignores manual evidence flags. `cutover-retire-smoke` writes a
private 0600 record containing only counts, timestamp, and a SHA-256 bundle
digest. Stand-down samples Neonika health three times across a bounded window;
any degraded sample or failed operation-evidence write immediately executes the
configured predecessor restore.
`neonika runtime-service predecessor-restore` remains available independently
of Retire readiness.

## Quickstart

Requires Node.js 22.19+ (or 23.11+). No database, no services, no API key.

```bash
git clone https://github.com/NKDesign30/neonika.git && cd neonika
npm ci
npm run build:package
node dist/src/cli.js status
```

That prints the product manifest. To see the operator dashboard:

```bash
npm run serve                     # http://127.0.0.1:8798/mission-control
```

To check what the runtime thinks of its own environment:

```bash
node dist/src/cli.js doctor
```

On a fresh clone Doctor reports the memory backend as unavailable and finds no
runs. That is the correct answer for an empty machine, not a broken install.

Copy `.env.example` to `.env` if you want to change anything. Every value is
optional.

## What runs where

| Layer | Role |
| --- | --- |
| Neonika | Agent runs, policy, sessions, tasks, tools, memory context |
| Neonika Gateway | Ingress: Discord, channels, devices |
| Neonika Mission Control | Operator dashboard over the live snapshots |
| Neonika Memory | Recall over a local SQLite store (FTS5 + optional vectors) |
| Neonika Doctor | Health, auth, config, security checks |

The CLI is the primary entry point — `node dist/src/cli.js` with no argument
lists every command. The `*-smoke` commands are live verification harnesses:
they start a real server, exercise a real path, and print what happened.

```bash
node dist/src/cli.js gateway-api-smoke        # HTTP gateway, start to teardown
node dist/src/cli.js mission-control-ui-smoke # dashboard renders
node dist/src/cli.js doctor-smoke             # every health check
node dist/src/cli.js service-audit            # crash loops of the installed services
node dist/src/cli.js tui                      # read-only terminal dashboard
```

### Reaching Mission Control from another host

The gateway answers only requests whose `Host` header is a loopback name
(`127.0.0.1`, `localhost` or `[::1]`, any port). Every other host gets
`421 Misdirected Request` on HTTP, and its WebSocket upgrade is dropped. This
stops a page on a foreign domain that re-resolves to `127.0.0.1` (DNS
rebinding) from reading the dashboard. A browser that opens the LAN or tailnet
name gets 421, and so does a node runner on another device whose
`NEON_NODE_GATEWAY_URL` names this host that way.

The Host check is DNS-rebinding protection, not access control: a client that
can reach the port can send `Host: 127.0.0.1` itself. Access is decided by the
connection. A direct loopback client reaches every route. Any other peer,
including a request a local reverse proxy relays with forwarding headers
(`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`, `CF-Connecting-IP`,
`True-Client-IP`), reaches only:

- `/api/neon-gateway/protocol`, the protocol description, which holds no
  operator data;
- `/api/neon-nodes/transport/poll` and `/api/neon-nodes/transport/results`,
  which a node runner calls with its device session id and secret;
- any route, when it sends `NEON_GATEWAY_HTTP_MUTATION_TOKEN` as
  `Authorization: Bearer …` or `x-neon-gateway-token`.

Everything else, Mission Control itself included, answers such a peer with
`403 loopback-only` for reads and `401` for writes. The WebSocket keeps its own
rule: a remote connect needs the same token. A local reverse proxy that sends
none of the forwarding headers looks like a local client, so do not put the
gateway behind one.

Open Mission Control from another machine through an SSH tunnel, which needs
no setting because the browser still sends a loopback name:

```bash
ssh -L 8797:127.0.0.1:8798 your-host   # then open http://127.0.0.1:8797/mission-control
```

For a node runner on another device whose `NEON_NODE_GATEWAY_URL` names this
host by its LAN or tailnet name, allow that name with
`NEON_GATEWAY_ALLOWED_HOST`. A value with a port (`host:8443`) allows only that
port; without one, any port:

```bash
NEONIKA_HOST=0.0.0.0 NEON_GATEWAY_ALLOWED_HOST=gateway.example.net neonika mission-control-serve
```

A value that is not a host name (a scheme, a path, a list, a bare IPv6
address) allows nothing: the server prints a warning at start and
`neonika doctor` shows it on the gateway row.

### Discord conversations and chat recaps

The operator slash-command set includes three private controls. Registration is
a separate Discord operation. Use a native interaction in an admitted channel.
These controls require a ready reply canary and an allowed channel.
Steering and branching also require `NEON_LIVE_RUN_LIFECYCLE_ENABLED=ready`.

| Command | Effect |
| --- | --- |
| `/btw frage:What changed? datei:src/cli.ts:20` | Ask a separate question with an optional file excerpt from line 20. The reply is private and the main turn keeps running. |
| `/steer text:Start with the tests` | Send a correction to your active Codex turn. A stale turn or another sender's turn is refused. |
| `/fork name:draft` | Branch from your latest completed Codex turn in this chat. A newly recorded completion is required. |
| `/fork name:draft text:Try a shorter version` | Continue that branch privately with read-only permissions. Ordinary messages stay in the original conversation. |

`/btw` uses the native ChatGPT login and a separate model request. The main
conversation and the normal run log do not receive the question or the answer.
File access additionally requires the linked Discord owner
or a user ID in the comma-separated `NEON_DISCORD_BTW_FILE_USERS` list.
Only grant this to people who can read the project's source. Allowed UTF-8
files include source and documentation under `src/`, `ui/src/`, `test/` and
`docs/`, plus selected root files such as `README.md`. The reader rejects links
and files over 1 MiB and sends at most 8,000 characters of redacted file text.
An excerpt is shared with the model provider.

A confirmed Codex quota reset less than 24 hours away may offer one timed
continuation in the same thread. Only the original sender can schedule or
cancel it. A new task, changed binding or restart invalidates the permission.
An unconfirmed turn or reset gets no timer. The runtime never buys credits.

Mission Control → Activity shows the latest request, last successful answer,
current failure and explicitly linked open tasks per chat in the selected run
window. Select a row to replay its latest run. Recaps use stored text and make
no model call. Transcript summary and decision proposals reserve a place in
the 80-message window for the first qualifying user turn.

### Partial checks and schedule review

Recurring agent runs can report a failed check after the usable part of their
answer. A private final line such as
`NEON_CHECKS={"checks":[{"id":"calendar","requestRepair":"Read failed"}]}`
keeps the check open. The next regular run investigates that source using
existing read permissions. Only an explicit later
`NEON_CHECKS={"checks":[{"id":"calendar","verified":true}]}` clears it.
The scheduler retains up to 32 check IDs. It never schedules a second delivery
or a repair script. The agent reports what it actually verified.

After five completed regular runs, two partial failures or three identical
non-silent replies can trigger a prompt suggestion. `cron-store-list` shows pending
reviews. Preview the current and proposed prompts and use the exact offer ID
to accept or decline. The prompt stays unchanged until acceptance.
Use the first command to preview and choose one of the two decisions.

```sh
neonika cron-review "$JOB_ID"
neonika cron-review "$JOB_ID" --accept "$OFFER_ID"
neonika cron-review "$JOB_ID" --decline "$OFFER_ID"
```

The active onboarding identity (`NEON_OWNER_ID`) must own the job. Decisions
use the existing `NEON_CRON_STORE_ENABLED=ready` write gate.

### Failed-run supersession

Historical failed runs stay active cutover evidence until an operator explicitly
supersedes them. The workflow is dry-run first and never requires editing
`runs.jsonl`:

```bash
node dist/src/cli.js gateway-run-store-rescue
NEON_RUN_STORE_RESCUE_ENABLED=ready node dist/src/cli.js gateway-run-store-rescue
node dist/src/cli.js gateway-run-store-supersessions
node dist/src/cli.js doctor
node dist/src/cli.js cutover-gate
```

Apply preserves every failed run in a private `0600` archive, atomically replaces
the active store with non-failed runs, and records counts plus SHA-256 evidence.
Doctor fails closed if a record is incomplete, malformed, missing its archive or
has a digest mismatch. Stop Gateway listeners before Apply, keep the archive
private, and do not hand-edit either JSON or JSONL state.

### Productive memory writeback and rollback

Onboarding configures the same private Neonika SQLite database as both recall
primary and live-index target, plus a private backup directory. Productive
promotion still remains off until the daemon and both write gates are armed:

```bash
NEON_LIVE_INDEX_DAEMON_ENABLED=ready \
NEON_MEMORY_WRITE_ENABLED=ready \
NEON_LIVE_INDEX_WRITEBACK_ENABLED=ready \
node dist/src/cli.js live-index-production-check
```

The check prints no local paths. It requires both configured database paths to
resolve to the same owner-only primary database. Each non-empty promotion batch
first creates and verifies a private SQLite snapshot, then commits the complete
batch in one transaction. Public CLI and HTTP projections plus private daemon
metrics expose only states and counts, never database paths or memory content.

Restore is deliberately separate from writeback. Stop the live-index daemon and
other writers, choose a snapshot id from private operator storage, arm rollback
for that single invocation, and disarm it afterward:

```bash
NEON_MEMORY_ROLLBACK_ENABLED=ready \
node dist/src/cli.js memory-writeback-rollback <snapshot-id>
```

Restore verifies the source, preserves the current database in a safety
snapshot, replaces atomically, and verifies the result. A failed verification
gets at most one recovery attempt from that safety snapshot.

## Bundled skills

Fresh installations include Neonika's reviewed adaptation of Matt Pocock's
engineering skill workflow: Wayfinder, Teach, TDD, domain modeling, architecture
improvement, prototyping, triage and the related handoff skills. They also
include Neonika's portable Ultraresearch workflow for explicit, evidence-heavy
100+ source investigations.

```bash
neonika skills          # inventory, ownership and security posture
neonika skill-commands  # available /skill:<name> commands
```

Workspace, Codex and agent skill roots keep precedence. A local skill with the
same normalized name overrides the bundled fallback without modifying the
installed package. See [the bundled collection manifest](skills/MATT_POCOCK_SKILLS.md)
and [third-party notices](THIRD_PARTY_NOTICES.md).

## The silence contract

This is the invariant most of the architecture follows, and the reason you can
run it without worrying:

- **Outbound is disarmed.** Delivery records carry `state: "suppressed"` until
  you arm sending. There is a sender seam, and the no-op implementation is the
  default one.
- **Runs are terminal-only.** The store holds completed and failed runs. There
  is no live in-flight run to interrupt, by design.
- **Everything crossing a boundary is redacted.** Tokens, keys, paths and
  transcripts pass through `redactText` before they reach a log, a snapshot, an
  HTTP response, or the dashboard. The test suite asserts the absence of the
  literal secret, not the presence of a mask.

Breaking the silence is one deliberate act, not a climb:

```bash
node dist/src/cli.js arm-outbound        # shows the targets, changes nothing
node dist/src/cli.js arm-outbound --yes  # arms sending
node dist/src/cli.js disarm-outbound     # back to silence
```

`doctor` answers "will this send" at any point, and names what is missing when
the answer is no. Arming needs a token, a channel allowlist and an approval
flag alongside it — arming alone never sends.

Migrating off an existing runtime is a different case, and there is machinery
for it: a staged ladder (`shadow -> mirror -> canary -> primary -> retire`)
where each rung needs recorded comparison evidence before the next unlocks. A
fresh install does not walk it — the mirror rung compares an old runtime
against a new one. See `src/core/cutoverGate.ts` if you are coming from
something else.

## External dependencies

The agent harness shells out to coding CLIs. Neither ships with this repo, and
neither is needed to build, test, or explore:

- `codex` — the Codex app-server harness (`appserver-smoke`, `thread-smoke`)
- `claude` — the Claude CLI harness (`harness-smoke`)

Reading a Discord channel needs a bot token and an explicit allowlist. It is
opt-in, reads secrets only from the environment, and still sends nothing:

```bash
NEON_DISCORD_BOT_TOKEN=...
NEON_DISCORD_BOT_USER_ID=...
NEON_DISCORD_ALLOWED_GUILDS=...
NEON_DISCORD_ALLOWED_CHANNELS=...
node dist/src/cli.js discord-shadow-tap
```

Slack connects the same way over Socket Mode, so it needs no public URL. Create
a Slack app with Socket Mode on, subscribe it to `app_mention` and the
`message.*` events you want, and give it an app-level token with
`connections:write`. The bot token needs `chat:write` plus the read scope of
each event: `app_mentions:read` for `app_mention`, and `channels:history`,
`groups:history`, `im:history` or `mpim:history` for `message.channels`,
`message.groups` (private channels), `message.im` and `message.mpim`. Every
allowlist is required and takes ids only; a sender who is not listed never
starts a run:

```bash
NEON_SLACK_BOT_TOKEN=xoxb-...
NEON_SLACK_APP_TOKEN=xapp-...
NEON_SLACK_ALLOWED_TEAMS=...
NEON_SLACK_ALLOWED_CHANNELS=...
NEON_SLACK_ALLOWED_USERS=...
node dist/src/cli.js slack-tap
```

The tap records a terminal run for every admitted message and answers in the
message's thread only when `NEON_SLACK_TAP_REPLY=1` is set and outbound is armed
for that channel (`arm-outbound`, with the channel in
`NEON_CUTOVER_CANARY_CHANNELS`). It reads the arming on every reply, so
`disarm-outbound` silences a running tap. `NEON_SLACK_TAP_HARNESS=codex` swaps
the dry harness for Codex; `NEON_SLACK_REPLY_PLACEMENT=channel` answers in the
channel instead of a thread. The other keys are optional:

| Key | Default | Effect |
| --- | --- | --- |
| `NEON_SLACK_AGENT_ID` | `chaty` | Agent profile that answers |
| `NEON_SLACK_ACCOUNT_ID` | `default` | Account label on runs and replay keys |
| `NEON_SLACK_MENTION_POLICY` | `workspace` | `workspace` and `always` start a run in a channel only when the bot is mentioned (a DM counts as a mention); `never` takes every message in an allowed channel |
| `NEON_SLACK_TAP_RUN_MODE` | `read-only` | `write` lets the agent change files in the project |
| `NEON_SLACK_TAP_REPLY` | off | `1`, `true`, `yes` or `ready` turns replies on |

`NEON_CUTOVER_CANARY_CHANNELS` is shared with Discord: a Slack channel id in it
also counts as a Canary channel for Discord, so with one Discord channel plus a
Slack one the heartbeat no longer finds a single Discord channel to post to.
Delivery receipts do not record the platform, so the Discord cockpit totals
include Slack replies.

A Codex run in `discord-shadow-tap` or `slack-tap` that goes quiet is watched:
after 2 minutes without activity the Discord progress card warns, after 6 (15
while a tool runs) the turn is interrupted and the same session gets exactly
one recovery turn. `NEON_RUN_STALL_WATCHDOG=off` turns this off;
`NEON_RUN_STALL_WARN_MS`, `NEON_RUN_STALL_ABORT_MS` and
`NEON_RUN_STALL_TOOL_ABORT_MS` change the limits, and the tool limit is never
below the turn limit. With `NEON_LIVE_RUN_LIFECYCLE_ENABLED=ready` the watchdog
also reads activity from the in-flight run registry.

The agent registry ships built-in profiles and layers an optional operator
roster over them. Drop a `config/agents.json` next to the project root — an
array of profiles, or an object with an `agents` array:

```json
{
  "agents": [
    {
      "id": "archivist",
      "aliases": ["arch"],
      "displayName": "Archivist",
      "role": "Archive and retrieval specialist.",
      "runtime": "claude",
      "instructions": ["Answer archive questions."],
      "memoryQuerySeeds": ["document archive"],
      "capabilities": ["archive"]
    }
  ]
}
```

An entry whose `id` matches a built-in replaces it; every other entry is added.
No file means the built-ins alone. A roster is never fatal: unusable entries are
skipped and named (`agents-smoke`, and `doctor` reports the check as `warn`),
because a registry that refuses to load would leave the runtime with no
identities at all. `runtime` must be one of `codex`, `claude`, `hybrid`,
`human-gate`. The file is local operator input and is gitignored — `instructions`
is prompt surface, so it is deliberately a local path with no remote loader.

The Claude harness pins each tier to a model id (`sonnet` -> `claude-sonnet-4-6`,
`haiku` -> `claude-haiku-4-5`). Those pins age as new models ship, so each is
overridable without forking:

```bash
NEON_CLAUDE_MODEL_SONNET=claude-sonnet-5
NEON_CLAUDE_MODEL_HAIKU=claude-haiku-5
```

An unset or malformed value keeps the shipped default — the value is spliced
into argv, so anything that could read as a further CLI flag is refused rather
than passed through. The Codex harness needs no equivalent: it runs whatever the
local `codex` CLI is configured with and pins nothing.

### Scheduled agent execution

Cron and heartbeat daemons remain no-execution/no-send by default. Arming a
daemon and its timer only creates deduplicated terminal shadow evidence. Real
agent turns require a third, independent gate:

```bash
NEON_CRON_DAEMON_ENABLED=ready
NEON_CRON_TIMER_ENABLED=ready
NEON_SCHEDULED_AGENT_EXECUTION_ENABLED=ready
node dist/src/cli.js cron-daemon-run
```

The armed path selects the harness from the agent roster, attaches agent-scoped
memory, persists running then terminal state under one deterministic run id,
and retries only classified transient failures (two attempts by default, hard
cap three via `NEON_SCHEDULED_AGENT_MAX_ATTEMPTS`). Cron delivery uses the
job's explicit target; heartbeat delivery is eligible only when exactly one
Canary Discord channel is configured. Every send still passes through the
existing Canary stage, approval, outbound-enable, allowlist, and transport
policy. Without all of them, delivery is recorded as suppressed.
Live scheduled Discord delivery is available inside `discord-shadow-tap`, where
the real Discord transport is already owned; standalone daemon commands never
construct a channel transport and therefore remain suppressed.

Operator jobs come from `cron-add` (store writes need
`NEON_CRON_STORE_ENABLED=ready`). Each job belongs to the owner identity linked
by `neonika onboard`, and says when and what it runs:

```bash
node dist/src/cli.js cron-add brief "30 7 * * 1-5" Morning brief \
  --tz Europe/Berlin --prompt "List the three oldest open tasks." \
  --agent rex --active-hours 07:00-19:00 --quiet
node dist/src/cli.js cron-add review at:2027-03-28T09:00 Quarter review
```

A cron expression runs on the wall clock of its zone, also across a DST change;
`at:` runs once and is then done. `--active-hours` applies to cron expressions
only; `cron-add` refuses it with `at:` or `every-`. Without `--tz` the zone is
`NEON_CRON_TIME_ZONE`, else UTC. Jobs stored before zones existed keep their
UTC schedule. `cron-next-run "<expr>" --tz <zone>` previews the next runs.

A due window runs at most once. After downtime a job runs once, for its latest
missed window; a window older than 24 hours is skipped, and so is a one-shot
whose time passed more than 24 hours ago. A turn that answers exactly
`NO_REPLY` ends silently: the run is recorded, nothing is posted. A failed turn
backs the job off for 1, 5, 15, then 60 minutes; the fifth failure in a row
pauses it and leaves one notice for its owner in the job's channel, through
the same Canary-gated delivery as every scheduled post. A job from `cron-add`
has no channel of its own; inside `discord-shadow-tap` its notice goes to the
single Canary channel, and where there is none, Doctor's `scheduled-turns` row
names the job as paused without a notice. `cron-enable <id>` (or
any other change to the job) resumes it with a fresh count. A post whose
delivery was not confirmed counts as a failure and is never sent again; check
the channel. The counts live in `state/automation/cron-job-health.json`.

An agent in a Discord lane that may write can propose a job instead of adding
one. It runs `cron-propose`, which takes the schedule, prompt, name, zone,
active hours and quiet flag but no owner or channel, records an inert proposal
under `state/cron/schedule-proposals.jsonl` and prints a marker line for the
answer:

```bash
node dist/src/cli.js cron-propose --cron "30 7 * * 1-5" --text "Open offers" \
  --prompt "List the offers that are still open." --tz Europe/Berlin
```

The tap turns the marker into one message: the answer plus a card with the
schedule as a sentence, the whole prompt, and Aktivieren and Verwerfen. Only the
Discord account linked to the onboarding owner gets a card and can press it.
Aktivieren adds the cron job, owned by that owner and posting to the channel the
request came from; from then on it runs like every other job. Verwerfen adds
nothing. Proposed runs lie at least 30 minutes apart, an owner holds at most
ten active jobs, and the card needs armed outbound, `NEON_CRON_STORE_ENABLED`
and a channel on the Canary allowlist. Doctor's `scheduled-turns` row counts
active, proposed, disabled and failing jobs; the Mission Control cron view lists
the proposals still waiting for the owner. `scheduled-turn-cards-smoke` runs
the whole path through the tap with a fake clock.

## Development

```bash
npm run check     # tsc --noEmit
npm test          # build, then node --test over dist/test
npm run doctor    # check + test — the gate
npm run ui:test   # the Lit dashboard's own suite
bash scripts/oss-audit.sh   # pre-publication leak audit
```

Tests run from compiled output, so a single file means building first:

```bash
npm run build && node --test dist/test/replay-snapshot.test.js
```

Two things about this codebase surprise people:

- `exactOptionalPropertyTypes` is on. You cannot assign `undefined` to an
  optional property; omit it with a conditional spread instead.
- `noUncheckedIndexedAccess` is on. `array[0]` is `T | undefined`.

Both are deliberate. Match the surrounding style.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues go to
[SECURITY.md](SECURITY.md) — please read the deployment warnings there before
running this anywhere that matters.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
