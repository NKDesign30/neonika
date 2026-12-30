# Third-Party Notices

Neonika is an independent rebuild of an OpenClaw-style agent runtime. Most of
it is written from scratch, but several modules were adapted from — and a few
copied from — [OpenClaw](https://github.com/openclaw/openclaw), which is MIT
licensed. Every such module is listed below with the upstream file it came from.

This list is maintained by hand. When you port anything else from an upstream
project, add it here **and** leave a header in the file itself: a notices file
does not survive someone vendoring a single directory out of this repo.

## NK Design Mission Control

The Sites view, Activity recaps, Workboard replay detail and related styles were
adapted from NK Design's first-party Neon Mission Control implementation for
Neonika. Copyright (c) NK Design; included with owner permission under this
repository's MIT license.

| Neonika file | Adapted surface |
| --- | --- |
| `ui/src/ui/views/activity.ts`, `ui/src/ui/views/activity.test.ts` | Per-conversation summaries, replay and view tests |
| `ui/src/ui/views/sites.ts` | Sites reach and analytics view |
| `ui/src/ui/views/workboard.ts` | Workboard pagination and replay detail |
| `src/gateway/neonSites.ts` | Public-safe Sites projection |
| `ui/src/ui/components/run-detail.ts` | Shared terminal-run detail overlay |
| `ui/src/ui/components/run-detail.test.ts` | Run-detail tests |
| `ui/src/styles/app.css` | Workboard detail overlay styles |
| `ui/src/styles/views.css` | Sites view styles, responsive activity recaps |

## NK Design Neon Runtime

The Memory, live-indexer, redaction, run stall watchdog, Doctor service audit,
Slack channel, Discord chat controls, recurring jobs, transcript extraction
and Mission Control operator view work below
was adapted from NK Design's first-party Neon runtime for Neonika. Copyright (c)
NK Design; included with owner permission under this repository's MIT license.

| Neonika file | Adapted surface |
| --- | --- |
| `src/indexer/transcriptExtract.ts`, `src/indexer/transcriptProposalRuntime.ts` | Bounded transcripts and gaps in indexed prompts |
| `src/automation/automationChecks.ts`, `src/automation/automationReview.ts`, `src/automation/cronReviewCli.ts` | Partial results, follow-up checks and owner review |
| `src/gateway/activityRecaps.ts`, `src/gateway/activitySnapshot.ts`, `src/tasks/taskStore.ts` | Chat summaries with linked task availability |
| `src/gateway/discordChatControls.ts`, `src/gateway/inFlightRunRegistry.ts`, `src/gateway/shadowGateway.ts` | Turn ownership and private branch control |
| `src/gateway/discordSideCommands.ts`, `src/gateway/discordSideFile.ts` | Independent side questions and bounded file excerpts |
| `src/gateway/discordSlashCommandPayload.ts`, `src/gateway/discordSlashDispatch.ts` | Private slash commands |
| `src/gateway/discordRecoveryFlow.ts`, `src/gateway/discordShadowTap.ts`, `src/gateway/runStore.ts` | Single-use continuation, cancellation and safe run output |
| `src/harness/jsonRpcClient.ts`, `test/json-rpc-client.test.ts` | Error replies to denied host tools |
| `src/harness/appServerProtocol.ts`, `src/harness/bindingStore.ts`, `src/harness/stdioTransport.ts` | App-server operations, completed turns and branch shutdown |
| `src/harness/codexRateLimits.ts`, `src/harness/codexRateLimitsFormat.ts` | Confirmed quota reset and user hints |
| `src/llm/discordPassiveTurn.ts`, `src/llm/discordSideModel.ts` | Ephemeral side questions without tools |
| `src/cli.ts`, `src/index.ts` | Command wiring and exports |
| `test/transcript-extract-messages.test.ts`, `test/transcript-snapshot.test.ts` | Transcript boundaries and prompt coverage |
| `test/codex-discord-quota.test.ts`, `test/discord-recovery-flow.test.ts`, `test/discord-shadow-tap.test.ts` | Quota recovery and owner checks |
| `test/discord-chat-controls.test.ts`, `test/discord-slash-deploy-transport.test.ts` | Steering, private forks and slash payloads |
| `test/discord-side-file.test.ts`, `test/discord-side-model.test.ts` | Side questions and file isolation |
| `test/app-server-contract.test.ts`, `test/stdio-transport.test.ts` | Native protocol and transport shutdown |
| `test/gateway-http-server.test.ts`, `test/gateway-session-activity.test.ts` | Activity API and recap projection |
| `src/indexer/memoryIndexActivity.ts` | Redacted live-indexer activity snapshots |
| `src/harness/redaction.ts` | Vendor token, PEM and linear redaction rules; bounded snapshot tail |
| `src/channels/slackInbound.ts` | Slack event parsing and default-deny admission |
| `src/channels/slackChannelDispatch.ts` | Slack run dispatch and exactly-once reply |
| `src/gateway/slackOutboundGate.ts` | Slack reply gate on the persisted canary arming |
| `src/gateway/slackReplyFormat.ts` | Markdown to Slack mrkdwn |
| `src/gateway/slackSocketMode.ts` | Socket Mode client with acknowledgement and backoff |
| `src/gateway/slackTap.ts` | Slack tap event handler and process wiring |
| `src/gateway/slackTapConfig.ts` | Slack tap configuration from the environment |
| `src/gateway/slackWebApi.ts` | Slack Web API calls for identity, socket URL and replies |
| `src/indexer/summaryQualityCli.ts` | Callable summary-quality entry point |
| `src/doctor/serviceAudit.ts` | Read-only service audit snapshot and Doctor row |
| `src/doctor/serviceAuditRuntime.ts` | Crash-loop and restart-rate verdict rules |
| `src/doctor/serviceAuditLaunchd.ts` | launchd job inspection |
| `src/doctor/serviceAuditSystemd.ts` | systemd user-unit inspection |
| `src/memory/memoryMaintenanceGate.ts` | Shared maintenance safety gate |
| `src/memory/neonMemoryDbOpen.ts` | SQLite open policy |
| `src/memory/neonMemoryEmbeddingBackfill.ts` | Gated embedding backfill |
| `src/memory/neonMemoryRecallTelemetry.ts` | Recall-gap telemetry |
| `src/automation/cronSchedule.ts` | IANA wall-clock cron slots across DST changes; latest due window with a 24 h catch-up bound |
| `src/automation/cronStore.ts` | Scheduled-turn job fields: zone, one-shot time, prompt, agent, active hours, quiet flag, owner, partial check state and owner review decisions |
| `src/automation/cronJobHealth.ts` | Scheduled-turn failure backoff, auto-disable and owner notice, bounded review history |
| `src/automation/cronDaemonService.ts` | Failure bookkeeping and owner notice per daemon tick, partial check recording |
| `src/automation/cronRunExecutor.ts` | `NO_REPLY` instruction and per-window outcomes of cron turns, recurring check context |
| `src/automation/scheduledAgentExecution.ts` | Silent `NO_REPLY` turns and unconfirmed posts that are never sent again, private check metadata |
| `src/gateway/deliveryReceiptStore.ts` | `retryUncertain` option for unconfirmed delivery attempts |
| `src/automation/scheduledTurnDescribe.ts` | German schedule sentences and the minimum gap of a cron expression |
| `src/automation/scheduledTurnMarker.ts` | Schedule proposal marker instruction and parser |
| `src/automation/scheduledTurnProposals.ts` | Inert agent schedule proposals, their limits and `cron-propose` |
| `src/gateway/scheduledTurnCards.ts` | Owner-only Discord card that activates or dismisses a proposal |
| `src/gateway/scheduledTurnCardsSmoke.ts` | Schedule card smoke through the Discord tap |
| `src/gateway/canaryReplyLoop.ts` | Schedule card as the one reply message, thread-only recovery replies |
| `src/doctor/scheduledTurnsCheck.ts` | Doctor row for active, proposed, disabled and failing scheduled turns |
| `src/automation/scheduledAgentExecution.ts` | Scheduled runs kept out of the chat context unless posted |
| `src/gateway/runStallWatchdog.ts` | Run stall watchdog with one recovery turn, active turn steering |
| `src/gateway/runStallWatchdogSmoke.ts` | Stall watchdog smoke through the Discord tap |
| `src/gateway/discordProgressCard.ts` | Elapsed minutes and stall notices on the progress card |
| `src/harness/codexAppServerHarness.ts` | Thread and turn scoping, turn-state and activity reporting, bound quota recovery and completed thread checkpoints |
| `src/harness/threadRun.ts` | Turn id on projected errors, private forks and turn steering |
| `src/harness/types.ts` | Harness turn-state and activity callbacks, continuation and steering contracts |
| `src/gateway/hostAllowlist.ts` | Gateway Host allowlist against DNS rebinding |
| `src/text/fileTail.ts` | Bounded tail read of regular files |
| `src/missionControl/operatorKeyValues.ts` | Fail-closed credential key/value scan for operator views |
| `src/missionControl/operatorText.ts` | Operator view redaction |
| `src/missionControl/operatorRoutes.ts` | Loopback-only operator view routes |
| `src/missionControl/approvalInbox.ts` | Read-only approval inbox over delivery, runner-service, node-action and plan stores |
| `src/missionControl/logTail.ts` | Runtime and node-runner log tail with stale detection |
| `src/missionControl/logSourceServices.ts` | Log source service states from the service audit |
| `src/missionControl/cronDaemonStatusPanel.ts` | Scheduled-turn fields and run state per job on `/api/neon-cron`, prompts only as redacted previews |
| `src/nodes/neonNodeDeviceOverview.ts` | Device and pairing overview with bounded poll tail |
| `src/nodes/neonNodeDeviceSessions.ts` | Device session authority reader |
| `ui/src/ui/views/approvals.ts` | Approvals view |
| `ui/src/ui/views/devices.ts` | Devices view |
| `ui/src/ui/views/logs.ts` | Log tail view |
| `ui/src/ui/views/usage.ts` | Usage view with token breakdowns |
| `ui/src/ui/views/cron.ts` | Cron view with zone, local next run, prompt preview, agent, active hours, quiet flag, failures, pause and proposals |
| `ui/src/ui/format.ts` | Locale-aware number, date and relative time formatting |
| `ui/src/i18n/lib/translate.ts` | Fallback and plural translation helpers |
| `ui/src/i18n/locales/en.ts`, `ui/src/i18n/locales/de.ts`, `ui/src/i18n/locales/sl.ts` | Operator and cron views, chat recaps |
| `ui/src/styles/views.css` | Operator view styles |
| `test/memory-index-activity.test.ts` | Memory activity coverage |
| `test/memory-maintenance-gate.test.ts` | Maintenance gate coverage |
| `test/cron-scheduled-turns.test.ts` | Scheduled-turn store, daemon and `cron-add` coverage |
| `test/cron-scheduled-turn-safety.test.ts` | One run per window, `NO_REPLY`, backoff, auto-disable and uncertain delivery coverage, check repair and job review cases |
| `test/cron-zoned-schedule.test.ts` | Zoned cron slot coverage |
| `test/neon-memory-db-open.test.ts` | SQLite policy coverage |
| `test/neon-memory-embedding-backfill.test.ts` | Backfill coverage |
| `test/redaction-linear-rules.test.ts` | Linear rule and backtracking coverage |
| `test/redaction-vendor-tokens.test.ts` | Vendor token coverage |
| `test/run-stall-watchdog.test.ts` | Stall watchdog coverage, live steering cases |
| `test/app-server-harness.test.ts` | Turn scoping, turn-state and activity cases |
| `test/discord-progress-card.test.ts` | Elapsed-minute and stall-notice cases |
| `test/service-audit.test.ts` | Service audit coverage |
| `test/fixtures/service-audit-fixtures.ts` | Neutral launchd and systemd fixtures |
| `test/mission-control-operator-views.test.ts` | Operator view, host allowlist and log tail coverage |
| `test/mission-control-operator-text.test.ts` | Operator redaction coverage |
| `test/cron-daemon-status-panel.test.ts` | Cron status fields, run state and prompt redaction coverage |
| `test/scheduled-turn-cards.test.ts` | Schedule card activation and dismissal coverage |
| `test/scheduled-turn-proposals.test.ts` | Schedule proposal limits and marker coverage |
| `test/scheduled-run-context.test.ts` | Scheduled runs in the chat context coverage |
| `ui/src/ui/views/operator-views.test.ts` | Operator view rendering coverage |
| `ui/src/ui/views/cron.test.ts` | Cron view rendering coverage |
| `test/slack-channel-dispatch.test.ts` | Slack dispatch and reply format coverage |
| `test/slack-inbound.test.ts` | Slack configuration, parsing and admission coverage |
| `test/slack-tap.test.ts` | Socket Mode, Web API, tap and outbound gate coverage |
| `test/summary-quality-cli.test.ts` | Summary CLI coverage |

## Matt Pocock Skills

The prompt and reference files under the paths below were adapted from
[mattpocock/skills](https://github.com/mattpocock/skills), reviewed against
commit `2ab958093e83e0ec752e6c1c5932da465bf23e0c`. Maintainer-specific paths,
host commands and account assumptions were removed for the portable Neonika
bundle. The exact included and intentionally excluded skills are recorded in
`skills/MATT_POCOCK_SKILLS.md`.

Copyright (c) 2026 Matt Pocock — MIT (full text below).

| Neonika path | Upstream surface |
| --- | --- |
| `skills/{codebase-design,diagnose,domain-modeling,grill-with-docs,improve-codebase-architecture,prototype,resolving-merge-conflicts,tdd,to-spec,to-tickets,triage,wayfinder}/` | `skills/engineering/` |
| `skills/{grilling,teach,writing-great-skills}/` | `skills/productivity/` |
| `skills/neon-grill-me/` | Neonika wrapper adapted from the upstream grilling workflow |

### MIT License

```
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenClaw

Copyright (c) 2026 OpenClaw Foundation — MIT (full text below).

### OpenClaw design references for conversations and recurring jobs

The following behaviors use designs from
[OpenClaw at 9ba37f9491](https://github.com/openclaw/openclaw/tree/9ba37f9491c45bbdac79f60f7a011e67ed0d1ad4).
These changes use local implementations. The references describe behavior only.

| Behavior | Upstream reference |
| --- | --- |
| Preserve the initial request in a bounded window | `src/agents/sessions/compaction/checkpoint.ts` |
| Offer one continuation at quota reset | `ui/src/pages/chat/components/chat-scheduled-retry.tsx` |
| Report partial checks and propose recurring job edits | `src/cron/run-prompt.ts`, `src/cron/service/failure-alerts.ts`, `src/cron/review/review.ts` |
| Ask a side question, steer a turn and branch a conversation | `docs/tools/btw.md`, `src/auto-reply/reply/commands-btw.ts`, `src/auto-reply/reply/commands-steer.ts`, `src/auto-reply/reply/commands-fork.ts` |
| Summarize chat activity | `src/gateway/session-activity-summaries.ts` |

### Copied, with local modifications

These carry substantial upstream code. Structure, naming, and most lines are
OpenClaw's.

| Neonika | OpenClaw |
| --- | --- |
| `src/gateway/markdownCore/chunk-text.ts` | `packages/markdown-core/src/chunk-text.ts` |
| `src/gateway/markdownCore/fences.ts` | `packages/markdown-core/src/fences.ts` |
| `src/gateway/markdownCore/ir.ts` | `packages/markdown-core/src/ir.ts` |
| `src/gateway/markdownCore/render.ts` | `packages/markdown-core/src/render.ts` |
| `src/gateway/markdownCore/tables.ts` | `packages/markdown-core/src/tables.ts` |
| `src/gateway/markdownCore/types.ts` | `packages/markdown-core/src/types.ts` |
| `src/gateway/replyChunking.ts` | `src/auto-reply/chunk.ts` |
| `src/gateway/discordChunk.ts` | `extensions/discord/src/chunk.ts` |
| `src/text/utf16Safe.ts` | `src/shared/utf16-slice.ts` |

### Adapted

Rewritten against Neonika's own model, but the algorithm, the pattern set, or
the constant originated upstream.

| Neonika | OpenClaw | What was taken |
| --- | --- | --- |
| `src/automation/conceptVocabulary.ts` | `extensions/memory-core/src/concept-vocabulary.ts` | `deriveConceptTags` keyword extraction (CJK segmentation dropped) |
| `src/skills/skillSecurityScan.ts` | `src/skills/security/scanner.ts` | `scanSource` pattern set, applied to `SKILL.md` bodies |
| `src/tasks/taskAudit.ts` | `src/tasks/task-registry.audit.ts` | `listTaskAuditFindings`, `summarizeTaskAuditFindings` |
| `src/plugin-sdk/manifest.ts` | `src/plugins/min-host-version.ts` | `MIN_HOST_VERSION_RE` semver-floor pattern |
| `src/plugin-sdk/trust.ts` | `src/plugins/dependency-denylist.ts` | `blockedInstallDependencyPackageNames` |
| `src/skills/neonSkillExtensions.ts` | `src/plugins/{dependency-denylist,min-host-version}.ts` | both of the above |
| `src/doctor/neonDoctor.ts` | `src/commands/doctor-workspace.ts`, `src/memory/root-memory-files.ts` | `detectRootMemoryFiles`, exact-case entry check |
| `src/secrets/secretRefs.ts` | `src/config/redact-snapshot.secret-ref.ts` | shape-validation approach, rebuilt for `op://` strings |
| `src/gateway/discordProgressCard.ts` | `src/channels/streaming.ts`, `src/agents/tool-display-config.ts` | progress-draft layout and tool display labels |
| `src/gateway/discordRecoveryFlow.ts` | `extensions/discord/src/approval-handler.runtime.ts` | owner-bound expiring recovery card pattern |
| `src/gateway/runStallWatchdog.ts` | `src/sessions/session-controller.watchdog-state.ts`, `src/auto-reply/reply/stalled-turn-recovery.ts` | warning after 2 min without progress, quiet tools tolerated for 15 min, single recovery run over the same session |
| `src/gateway/discordShadowTap.ts` | `src/channels/status-reactions.ts` | terminal-safe status-reaction lifecycle |
| `src/gateway/discordThreadWorkspace.ts` | `extensions/discord/src/monitor/thread-title.ts` | bounded thread-title heuristic |
| `src/gateway/discordUiColors.ts` | `extensions/discord/src/ui-colors.ts`, `extensions/discord/src/approval-handler.runtime.ts` | shared accent, severity and expiry presentation |
| `src/harness/threadRun.ts` | `src/agents/tool-display-config.ts` | bounded tool-detail extraction keys |
| `src/harness/redaction.ts` | `src/logging/redact-patterns.ts` | `VENDOR_TOKEN_REDACT_PATTERNS` vendor token shapes, narrowed |
| `src/automation/cronSchedule.ts` | `src/cron/active-hours.ts` | active hours compared on the wall clock of the job's IANA zone |
| `src/automation/heartbeatActiveHours.ts` | `src/infra/heartbeat-active-hours.ts` | active-hours window with midnight wrap and a `24:00` end |
| `src/automation/cronJobHealth.ts` | `src/cron/service/jobs-scheduling.ts`, `src/cron/service/auto-disable.ts` | error backoff and auto-disable after repeated failures |
| `src/automation/scheduledAgentExecution.ts`, `src/automation/cronRunExecutor.ts` | `src/auto-reply/tokens.ts`, `src/cron/default-proactive-job.ts` | exact whole-reply `NO_REPLY` token and the instruction for unattended turns |
| `src/automation/scheduledTurnProposals.ts`, `src/gateway/scheduledTurnCards.ts` | `src/agents/tools/cron-tool.ts`, `docs/automation/cron-jobs/how-it-works.md` | an agent proposes a job and the owner confirms its sentence before it exists |
| `src/doctor/serviceAuditLaunchd.ts` | `src/daemon/launchctl-job.ts` | reading only the root fields of `launchctl print` |
| `src/doctor/serviceAuditSystemd.ts` | `src/daemon/systemd-runtime.ts` | `systemctl show` property set for service runtime state |

### MIT License

```
MIT License

Copyright (c) 2026 OpenClaw Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Runtime dependencies

Installed from npm, not vendored. Full license texts ship inside their packages.

| Package | License |
| --- | --- |
| `baileys` | MIT |
| `discord.js` | Apache-2.0 |
| `markdown-it` | MIT |
| `qrcode-terminal` | Apache-2.0 |
| `unpdf` | MIT |
| `ws` | MIT |
| `lit` (UI) | BSD-3-Clause |
| `@phosphor-icons/web` (UI) | MIT |

## Bundled fonts

These five font files are committed to this repository, unmodified. Each is
licensed under the **SIL Open Font License, Version 1.1**
(<https://openfontlicense.org>), which requires that this notice travel with the
files. The copyright lines below are read from each font's own `name` table.

| File | Copyright |
| --- | --- |
| `ui/public/fonts/SpaceGrotesk-Variable.ttf` | Copyright 2020 The Space Grotesk Project Authors |
| `ui/src/styles/fonts/InterVariable.ttf` | Copyright 2016 The Inter Project Authors |
| `ui/src/styles/fonts/GeistMono-Variable.ttf` | Copyright 2024 The Geist Project Authors |
| `ui/src/styles/fonts/DMSerifDisplay-Regular.ttf` | Copyright 2014–2017 Adobe Systems Incorporated, with Reserved Font Name 'Source'. Copyright 2019 Google LLC. |
| `ui/src/styles/fonts/DMSerifDisplay-Italic.ttf` | Copyright 2014–2017 Adobe Systems Incorporated, with Reserved Font Name 'Source'. Copyright 2019 Google LLC. |

Two OFL conditions bind anyone redistributing this repository:

- The fonts may not be sold on their own. Bundling them inside this software is
  what the license is for.
- DM Serif Display carries the Reserved Font Name **Source**. A modified version
  of that font may not be distributed under a name containing it.

Space Grotesk is loaded from the committed variable master; the UI does not
depend on a runtime font CDN.
