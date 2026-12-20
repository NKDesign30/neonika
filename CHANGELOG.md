# Changelog

## [Unreleased]

## [0.7.0] - 2026-12-20

Breaking: the gateway answers a peer that is not a direct loopback client only
on protocol discovery and the node runner's device-session routes; every other
route needs `NEON_GATEWAY_HTTP_MUTATION_TOKEN`. Reach Mission Control from
another machine through an SSH tunnel.

- Hardened redaction: vendor tokens (GitLab, Google OAuth, Stripe, SendGrid,
  Brevo, Atlassian, ElevenLabs, npm, PyPI, Docker, Supabase, Hugging Face,
  Tavily, Perplexity, Groq, xAI, Replicate, Telegram, Slack and Discord
  webhooks), PEM and PGP private keys including keys cut off before their END
  line or carrying line numbers and indentation, Digest/AWS4/OAuth parameter
  lists, URL passwords containing `@`, `?` or `#`, folded `Bearer` headers. The
  key=value rule no longer backtracks quadratically on long key runs.
- WhatsApp login waits for the credential save Baileys emits after `open`
  before it returns and releases the session lock.
- Updated vite, undici, sharp, ws, protobufjs, music-metadata, markdown-it,
  source-map-js and vitest to clear the open security advisories.
- Mission Control logs view: a paused tail keeps its resume button after its
  source stopped being live, instead of hiding it and leaving polling off.
- Documented every `NEON_SLACK_*` key, the Slack read scope of each message
  event (private channels and group DMs were missing), the stall watchdog's
  `NEON_RUN_STALL_*` keys, and two known Slack limits: the Canary channel list
  is shared with Discord and delivery receipts do not record the platform.
  `.env.example` now names the default port 8798 instead of 8788.
- Known behaviour kept from the source runtime: an unconfirmed scheduled post
  counts toward the auto-pause streak; agent proposals are limited to 10 active
  jobs per owner, 30 minutes between runs, 30 minutes until an unshown
  proposal expires and 6 hours per card; scheduled runs that posted nothing are
  left out of the chat context.
- The Mission Control logs view reads the runtime logs under the config root
  and the node runner logs where this install's LaunchAgent writes them, so
  `mission-control-serve` from a checkout and `runtime-service-run` show the
  same sources; before, each start mode found only one of them. `--config-root`
  now also sets `NEONIKA_CONFIG_ROOT` for the process when it is unset.
- `service-audit`, Doctor and the logs view count the node runner LaunchAgent
  as Neonika's only when its plist starts this install's `cli.js`, instead of
  auditing any runner under the shared label (such as another checkout's). The
  label constant is no longer exported.
- The Discord progress card shows the elapsed minutes before the first step
  too, so a run that thinks for minutes no longer sits at "Wird vorbereitet …"
  without a clock.
- A scheduled run whose target is a Slack channel is now recorded as a Slack
  run instead of a CLI run.
- Schedule cards now activate exactly the proposal they showed: the buttons
  carry a pin of the shown schedule, prompt and target, and a revision
  appended to `schedule-proposals.jsonl` after the card is refused. Stored
  proposals are re-checked with the `cron-propose` rules before a card shows
  them, with the prompt and label redacted and the sentence recomputed.
- Discord `/cron add` now refuses to add a job while no owner identity is
  linked and reads its time in `NEON_CRON_TIME_ZONE`, exactly as `cron-add`
  does, instead of creating an ownerless UTC job.
- The pause notice of a cron job without its own channel (every `cron-add`
  job) now goes to the tap's single Canary channel; with none, Doctor names the
  job as paused without a notice, instead of the owner learning nothing from a
  suppressed record.
- `cron-add`, `cron-edit` and `cron-propose` refuse `--active-hours` on an
  `at:` one-shot, as they already did for intervals, instead of storing hours
  the daemon ignored while the owner's card promised them.
- Cron: the daemon finds a job's latest missed window directly instead of
  walking every slot of the last 24 h (a zoned every-minute job took seconds per
  tick, per `/api/neon-cron` poll and per Doctor run) and skips disabled jobs.
  One-shots that ran or passed and paused jobs no longer count as active
  against the owner's limit of 10 or in Doctor. A `cron-job-health.json` that
  cannot be read keeps every job paused and warns in Doctor instead of silently
  resuming paused jobs; an unreadable cron store or proposal file no longer
  fails `/api/neon-cron` and the Mission Control index, and `/api/neon-cron`
  reports the cursor path relative to the project root.
- Breaking: the gateway answers a peer that is not a direct loopback client
  only for protocol discovery, the node runner's device-session routes
  (`transport/poll`, `transport/results`) and requests that carry
  `NEON_GATEWAY_HTTP_MUTATION_TOKEN`; every other route, Mission Control
  included, answers `403 loopback-only` (writes `401`). Before, any LAN client
  could read runs, chat, device sessions, pairing token state and delivery
  previews with a forged `Host: 127.0.0.1`, and a local reverse proxy's
  requests passed the write check as loopback. Open Mission Control from
  another machine through an SSH tunnel. A malformed
  `NEON_GATEWAY_ALLOWED_HOST` is named at server start and on Doctor's gateway
  row instead of failing silently with 421; ids and timestamps in the
  approvals and devices views now pass the operator redaction too.
- Let a Discord agent propose a schedule with `cron-propose`: the owner linked
  during onboarding gets one card with Aktivieren and Verwerfen, only their
  click adds the cron job, Doctor shows a `scheduled-turns` row (active,
  proposed, disabled, failing) and `/api/neon-cron` lists the proposals still
  waiting for the owner. Scheduled runs that posted nothing no longer count as
  chat context.
- Mission Control: the cron view shows each job's time zone, next run in the
  job's own wall clock, prompt preview, agent, active hours, quiet flag,
  failure count, backoff and pause; `/api/neon-cron` carries these fields,
  with prompts only as redacted previews. A proposals card lists schedules
  waiting for the owner and says so when the cron API carries none.
- Made the cron daemon run a missed job once, for its latest window, and skip
  windows older than 24 h, instead of replaying every window after downtime; a
  `NO_REPLY` answer now ends the turn silently, failed turns back off (1, 5, 15,
  60 min) and the fifth in a row pauses the job with one Canary-gated notice to
  its owner, and an unconfirmed post is never sent again.
- Added `service-audit` and a Doctor smoke row that read launchd and the
  systemd user manager for neonika's own services and flag crash loops by
  restart rate; the HTTP Doctor stays deterministic and leaves it out.
- Gave stalled Discord Codex runs one recovery turn instead of hanging until
  the turn timeout; the progress card shows elapsed minutes and stall notices.
- Mission Control: approvals, devices, logs and usage views over live APIs; the
  gateway now answers non-loopback Host headers with 421 unless
  `NEON_GATEWAY_ALLOWED_HOST` names the host (node runners that reach it by
  LAN name must set it).
- Gave cron jobs an IANA time zone (default `NEON_CRON_TIME_ZONE`, else UTC),
  one-shot `at:` dates, their own prompt and agent, wall-clock active hours, a
  quiet flag, and the onboarding owner; `cron-add` takes them as flags. Zoned
  jobs keep their local time across DST changes; jobs stored before keep their
  UTC schedule.
- Made Slack a live channel: `slack-tap` connects over Socket Mode with
  default-deny team, channel and sender allowlists, records terminal shadow
  runs, and replies through the Web API only when the tap's reply switch is on
  and the persisted canary arming allows the channel.

## [0.6.1] - 2026-08-12

- Aligned the default Retire evidence root with the runtime-service setup root
  and measured the observed stand-down window with a monotonic clock.

## [0.6.0] - 2026-08-11

- Replaced the manual Retire evidence flag with a private, atomic
  export/import proof bound to a SHA-256 digest, and added a bounded
  multi-sample stand-down observation window with automatic predecessor
  recovery.
- Added a separate owner-only WhatsApp `/neon` canary tap with an independent
  enable flag, persisted outbound-arm checks, exactly-once receipts, replay-loop
  protection, bounded reconnects, and permanently no-send shadow ingress.
- Added a portable launchd/systemd user service for Gateway and Mission Control
  with private external environment files, leak-safe status, health-verified
  install/restart/update/rollback/uninstall, and Retire-gated predecessor
  stand-down with automatic recovery.
- Added default-off Cron and Heartbeat agent execution with roster-selected
  harnesses, agent-scoped memory, persisted running-to-terminal evidence,
  bounded transient retries, and Canary-gated Discord delivery.
- Added default-off productive live-index memory writeback with exact primary
  target validation, verified private pre-write backups, atomic batches,
  leak-safe observability, and a separately gated bounded rollback command.
- Made failed-run supersession auditable while keeping archived run contents
  out of public snapshots.
- Required five genuine acknowledged Canary deliveries before Primary can
  pass, instead of accepting unrelated completed runs.

## [0.5.0] - 2026-08-11

- Added a portable Ultraresearch skill with explicit source accounting,
  untrusted-source handling and public-repository leak safeguards.
- Fixed Mission Control so HTTP, server-rendered HTML and WebSocket snapshots
  reload the authoritative persisted outbound arm and fail closed after disarming.
- Updated Discord runtime and Mission Control build dependencies to clear the
  current npm security audits.

## [0.4.0] - 2026-07-29

- Bundled the portable Matt Pocock engineering skill collection, including Wayfinder and Teach, with local-skill overrides, security scanning, attribution, and fresh-install coverage.

## [0.3.1] - 2026-07-29

- Made release packaging resilient to npm lifecycle output under Node 22 while preserving the exact-artifact install smoke.

## [0.3.0] - 2026-07-29

- Added guarded memory maintenance, database recovery, embedding backfill, recall telemetry, and stronger relation and importance handling.
- Added index activity and summary-quality surfaces across the CLI, HTTP API, tests, and Mission Control.
- Reorganized Mission Control into four operator zones with reusable run details, compact activity streams, and bundled local typography.
- Hardened the publication audit for WhatsApp device identifiers and ignored runtime state without weakening tracked-file checks.
- Preserved the existing cutover stage and outbound-arming safety contract.

## [0.2.2] - 2026-07-19

- Enabled GitHub release immutability so published tags and assets are protected from later replacement.

## [0.2.1] - 2026-07-18

- Kept verified release tooling outside the source checkout so the immutable release manifest remains clean.
- Updated pinned GitHub Actions runtimes to the current Node 24 based releases.

## [0.2.0] - 2026-07-18

- Added a private first-use wizard that creates one owner identity and local SQLite memory without persisting secrets.
- Added Discord hub and owner-only WhatsApp companion onboarding with explicit cross-channel session identity.
- Added WhatsApp linked-device QR login, private auth verification, persistent replay protection, status reporting, and shadow ingress with replies suppressed.
- Added a reusable GitHub release spine with deterministic package metadata, SHA-256 checksums, and exact-artifact installation smoke tests.

## [0.1.0] - 2026-07-18

- Established the audited shadow-runtime baseline and npm-installable packaging flow.
