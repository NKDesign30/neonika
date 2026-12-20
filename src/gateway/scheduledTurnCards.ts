// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { createHash } from "node:crypto";

import type { INeonAgentProfile } from "../agents/registry.js";
import { computeNeonNextRunAtMs } from "../automation/cronSchedule.js";
import {
  appendNeonCronStoreEvent,
  projectNeonCronStoreJobs,
  readNeonCronStoreEvents,
  resolveNeonCronMutation,
  resolveNeonCronStoreGate,
  type INeonCronStoreJob
} from "../automation/cronStore.js";
import { isNeonCronStoreJobActive, readNeonCronJobRunState, type INeonCronJobRunState } from "../automation/cronStoreSnapshot.js";
import type { INeonScheduledTurnMarker } from "../automation/scheduledTurnMarker.js";
import { formatNeonScheduledTurnWhen } from "../automation/scheduledTurnDescribe.js";
import {
  assertNeonScheduledTurnProposalLimits,
  NeonScheduledTurnProposalInputError,
  neonScheduledTurnMaxActivePerOwner,
  neonScheduledTurnMinGapMinutes,
  neonScheduledTurnProposalPromptMaxLength,
  openNeonScheduledTurnProposalStore,
  revalidateNeonScheduledTurnProposal,
  type INeonScheduledTurnProposal,
  type INeonScheduledTurnProposalClaim
} from "../automation/scheduledTurnProposals.js";
import { redactText } from "../harness/redaction.js";
import type { INeonDeliveryQueueTarget } from "./deliveryQueue.js";
import { createNeonDeliveryPayloadHash, executeNeonExactlyOnceDelivery } from "./deliveryReceiptStore.js";
import type {
  INeonDiscordComponentActionContext,
  INeonDiscordComponentActionOutcome,
  INeonDiscordComponentActionRegistry
} from "./discordComponentActionRegistry.js";
import type { TNeonDiscordActionRow } from "./discordComponentPayload.js";
import { evaluateNeonCanaryLivePreconditions, resolveNeonCanaryChannelAllowlist } from "./outboundSender.js";
import type { INeonGatewayShadowRun } from "./types.js";

// Discord half of agent-proposed scheduled turns. A reply that carries a
// proposal marker becomes ONE message: the reply text plus the card. Only the
// owner linked during onboarding gets a card, the job always posts to the
// channel of the run that carried the marker, and nothing the model wrote can
// change either. Only the owner's click adds the cron-store job; the cron
// daemon runs it like every other job.

export type TNeonScheduledTurnCardRejectReason =
  | "unknown-proposal"
  | "outside-run"
  | "expired"
  | "claimed-by-other-run"
  | "not-a-guild-channel"
  | "not-owner"
  | "channel-not-allowed"
  | "store-disabled"
  | "outbound-not-armed"
  | "no-upcoming-run"
  | "invalid-schedule"
  | "prompt-not-shown"
  | "invalid-proposal"
  | "owner-at-limit";

export type TNeonScheduledTurnCardPresentResult =
  | { readonly state: "presented"; readonly messageId: string }
  | {
      readonly state: "not-applicable";
      readonly reason: TNeonScheduledTurnCardRejectReason;
      /** One German sentence the reply carries instead of the card. */
      readonly note: string;
    };

export interface INeonScheduledTurnCardPresentInput {
  readonly run: INeonGatewayShadowRun;
  readonly target: INeonDeliveryQueueTarget;
  /** Formatted, marker-free reply text; becomes the card message body. */
  readonly text: string;
  readonly marker: INeonScheduledTurnMarker;
}

export interface INeonScheduledTurnCardTransport {
  postComponents(
    target: INeonDeliveryQueueTarget,
    content: string,
    rows: readonly TNeonDiscordActionRow[]
  ): Promise<{ readonly messageId: string }>;
}

/** The onboarding owner: the identity a job belongs to and the Discord account that may confirm it. */
export interface INeonScheduledTurnCardOwner {
  readonly ownerId: string;
  readonly discordUserId: string;
}

export interface ICreateNeonScheduledTurnCardRuntimeOptions {
  readonly projectRoot: string;
  readonly registry: INeonDiscordComponentActionRegistry;
  readonly transport: INeonScheduledTurnCardTransport;
  /** Gateway environment: cron store gate, outbound arming and the canary channels a job may post to. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The tap's channel allowlist; a job channel must be in it too. */
  readonly allowedChannelIds: readonly string[];
  readonly owner: INeonScheduledTurnCardOwner;
  /** Roster an activated job's agent must name; defaults to the built-in roster. */
  readonly agentProfiles?: readonly INeonAgentProfile[];
  /** False when this process runs no armed cron daemon; the activation reply then says the job waits. */
  readonly schedulerArmed?: boolean;
  /** Bookkeeping that failed after the job already exists, or a job the store refused. */
  readonly onError?: (error: Error) => void;
  readonly now?: () => Date;
  readonly cardTtlMs?: number;
}

export interface INeonScheduledTurnCardRuntime {
  present(input: INeonScheduledTurnCardPresentInput): Promise<TNeonScheduledTurnCardPresentResult>;
  handleAction(context: INeonDiscordComponentActionContext): Promise<INeonDiscordComponentActionOutcome>;
}

const actionTypes = {
  activate: "scheduled-turn:activate",
  discard: "scheduled-turn:discard"
} as const;
const defaultCardTtlMs = 6 * 3_600_000;
const maxCardContentChars = 1_900;

const notes: Readonly<Record<TNeonScheduledTurnCardRejectReason, string>> = {
  "unknown-proposal": "Der Terminvorschlag ist nicht mehr da. Bitte noch einmal anfragen.",
  "outside-run": "Der Terminvorschlag gehört nicht zu dieser Anfrage. Bitte noch einmal anfragen.",
  expired: "Der Terminvorschlag ist abgelaufen. Bitte noch einmal anfragen.",
  "claimed-by-other-run": "Der Terminvorschlag gehört zu einer anderen Anfrage. Bitte noch einmal anfragen.",
  "not-a-guild-channel": "Geplante Läufe gehen nur in Server-Kanälen, nicht in Direktnachrichten.",
  "not-owner": "Nur der Besitzer kann geplante Läufe anlegen.",
  "channel-not-allowed": "In diesem Kanal kann ich keine geplanten Läufe anlegen.",
  "store-disabled": "Geplante Läufe sind hier ausgeschaltet.",
  "outbound-not-armed": "Senden ist hier nicht freigeschaltet.",
  "no-upcoming-run": "Der Zeitpunkt ist schon vorbei.",
  "invalid-schedule": `Dieser Zeitplan läuft zu oft. Zwischen zwei Läufen müssen mindestens ${neonScheduledTurnMinGapMinutes} Minuten liegen.`,
  "prompt-not-shown": "Der Auftrag passt nicht vollständig auf die Karte. Bitte kürzer noch einmal anfragen.",
  "invalid-proposal": "Der Terminvorschlag ist ungültig. Bitte noch einmal anfragen.",
  "owner-at-limit": `Du hast schon ${neonScheduledTurnMaxActivePerOwner} aktive geplante Läufe. Deaktiviere oder lösche erst einen.`
};

export function isNeonScheduledTurnCardActionType(actionType: string): boolean {
  return actionType === actionTypes.activate || actionType === actionTypes.discard;
}

/**
 * Jobs one owner holds across every channel and agent that will still run:
 * paused jobs and one-shots whose window ran or passed do not count.
 */
export function countNeonScheduledTurnActiveJobs(
  jobs: readonly INeonCronStoreJob[],
  ownerId: string,
  runState: INeonCronJobRunState,
  nowMs: number
): number {
  return jobs.filter((job) => job.ownerId === ownerId && isNeonCronStoreJobActive(job, runState, nowMs)).length;
}

export function createNeonScheduledTurnCardRuntime(
  options: ICreateNeonScheduledTurnCardRuntimeOptions
): INeonScheduledTurnCardRuntime {
  const now = options.now ?? (() => new Date());
  const cardTtlMs = options.cardTtlMs ?? defaultCardTtlMs;
  const proposals = openNeonScheduledTurnProposalStore(options.projectRoot);
  const isJobChannelAllowed = (channelId: string): boolean =>
    resolveNeonCanaryChannelAllowlist(options.env).channels.has(channelId) &&
    options.allowedChannelIds.includes(channelId);
  const reject = (reason: TNeonScheduledTurnCardRejectReason): TNeonScheduledTurnCardPresentResult =>
    ({ state: "not-applicable", reason, note: notes[reason] });
  const readJobs = async (): Promise<readonly INeonCronStoreJob[]> =>
    projectNeonCronStoreJobs(await readNeonCronStoreEvents(options.projectRoot));
  const ownerAtLimit = async (jobs: readonly INeonCronStoreJob[], nowMs: number): Promise<boolean> =>
    countNeonScheduledTurnActiveJobs(jobs, options.owner.ownerId, await readNeonCronJobRunState(options.projectRoot), nowMs) >=
    neonScheduledTurnMaxActivePerOwner;

  const deliverCard = async (
    input: INeonScheduledTurnCardPresentInput,
    proposal: INeonScheduledTurnProposal,
    rows: readonly TNeonDiscordActionRow[],
    customIds: readonly string[]
  ): Promise<string> => {
    const content = composeCardContent(input.text, renderProposalBlock(proposal));
    const delivery = await executeNeonExactlyOnceDelivery({
      projectRoot: options.projectRoot,
      intentId: `scheduled-turn-card:${proposal.id}`,
      runId: input.run.runId,
      kind: "text",
      target: input.target,
      payloadHash: createNeonDeliveryPayloadHash([content, ...customIds]),
      send: async (target) => {
        const sent = await options.transport.postComponents(target, content, rows);
        return {
          outboundSent: true,
          target,
          bodyPreview: redactText(content).slice(0, 280),
          cutoverStage: "canary",
          messageId: sent.messageId,
          sentAt: now().toISOString()
        };
      }
    });
    if ((delivery.state !== "delivered" && delivery.state !== "already-delivered") || !delivery.messageId) {
      throw new Error("Scheduled turn card delivery was not confirmed");
    }
    return delivery.messageId;
  };

  const claimProposal = async (
    proposal: INeonScheduledTurnProposal,
    run: INeonGatewayShadowRun,
    nowMs: number
  ): Promise<INeonScheduledTurnProposal | TNeonScheduledTurnCardRejectReason> => {
    const reason = checkUnclaimedProposal(proposal, run, nowMs);
    if (reason) {
      return reason;
    }
    if (run.request.userId !== options.owner.discordUserId) {
      return "not-owner";
    }
    if (!isJobChannelAllowed(run.request.channelId)) {
      return "channel-not-allowed";
    }
    if (!resolveNeonCronStoreGate(options.env).enabled) {
      return "store-disabled";
    }
    if (await ownerAtLimit(await readJobs(), nowMs)) {
      return "owner-at-limit";
    }
    return proposals.save(proposal, {
      runId: run.runId,
      ownerUserId: run.request.userId,
      accountId: run.request.accountId,
      guildId: run.request.guildId ?? "",
      channelId: run.request.channelId,
      agentId: run.request.agentId,
      claimedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + cardTtlMs).toISOString(),
      state: "presented"
    }) ?? "claimed-by-other-run";
  };

  const present = async (input: INeonScheduledTurnCardPresentInput): Promise<TNeonScheduledTurnCardPresentResult> => {
    // The card is an outbound post: without armed outbound nothing is claimed or sent.
    if (!evaluateNeonCanaryLivePreconditions(options.env).ready) {
      return reject("outbound-not-armed");
    }
    const { run } = input;
    const proposalId = input.marker.proposalId;
    let proposal = proposals.get(proposalId);
    if (!proposal) {
      return reject("unknown-proposal");
    }
    if (proposal.claim && proposal.claim.runId !== run.runId) {
      return reject("claimed-by-other-run");
    }
    if (proposal.claim?.cardMessageId) {
      // A replayed delivery of the same run never posts a second card.
      return { state: "presented", messageId: proposal.claim.cardMessageId };
    }
    if (!proposal.claim) {
      const claimed = await claimProposal(proposal, run, now().getTime());
      if (typeof claimed === "string") {
        return reject(claimed);
      }
      proposal = claimed;
    }
    const claim = requireClaim(proposal);
    // The card shows the re-checked proposal; its buttons carry a pin of
    // exactly that content, so a revision appended later cannot be activated.
    const shown = revalidateNeonScheduledTurnProposal(proposal, now().getTime());
    if (!shown) {
      return reject("invalid-proposal");
    }
    let activateCustomId = claim.activateCustomId;
    let discardCustomId = claim.discardCustomId;
    if (!activateCustomId || !discardCustomId) {
      const register = (actionType: string): string => options.registry.register({
        ownerUserId: claim.ownerUserId,
        ...(input.target.guildId ? { guildId: input.target.guildId } : {}),
        channelId: input.target.threadId ?? input.target.channelId,
        sessionKey: run.harnessSessionKey,
        actionType,
        interactionKind: "button",
        // One click on either button closes the card.
        consumptionKey: `scheduled-turn:${proposalId}`,
        resourceRef: `${proposalId}:${pinNeonScheduledTurnCard(shown, claim)}`,
        expiresAt: claim.expiresAt,
        handler: handleAction
      }).customId;
      activateCustomId = register(actionTypes.activate);
      discardCustomId = register(actionTypes.discard);
      const saved = proposals.save(proposal, { ...claim, activateCustomId, discardCustomId });
      if (!saved) {
        throw new Error("Scheduled turn proposal changed while its card was prepared");
      }
      proposal = saved;
    }
    const rows: readonly TNeonDiscordActionRow[] = [{
      buttons: [
        { label: "Aktivieren", style: "success", customId: activateCustomId },
        { label: "Verwerfen", style: "secondary", customId: discardCustomId }
      ]
    }];
    const messageId = await deliverCard(input, shown, rows, [activateCustomId, discardCustomId]);
    proposals.mutateClaim(proposalId, (current) => current.claim && !current.claim.cardMessageId
      ? { ...current.claim, cardMessageId: messageId }
      : undefined);
    return { state: "presented", messageId };
  };

  const activate = async (
    proposal: INeonScheduledTurnProposal,
    claim: INeonScheduledTurnProposalClaim
  ): Promise<string> => {
    const nowMs = now().getTime();
    if (!isJobChannelAllowed(claim.channelId)) {
      return `Nicht aktiviert. ${notes["channel-not-allowed"]}`;
    }
    if (!fitsProposalLimits(proposal)) {
      return `Nicht aktiviert. ${notes["invalid-schedule"]}`;
    }
    const firstRunMs = computeNeonNextRunAtMs(proposal.schedule, nowMs, {
      timeZone: proposal.timeZone,
      ...(proposal.activeHours ? { activeHours: proposal.activeHours } : {})
    });
    if (firstRunMs === undefined) {
      return `Nicht aktiviert. ${notes["no-upcoming-run"]}`;
    }
    const gate = resolveNeonCronStoreGate(options.env);
    if (!gate.enabled) {
      return `Nicht aktiviert. ${notes["store-disabled"]}`;
    }
    const jobs = await readJobs();
    if (await ownerAtLimit(jobs, nowMs)) {
      return `Nicht aktiviert. ${notes["owner-at-limit"]}`;
    }
    // Owner, channel and agent come from the claim (the run), schedule and prompt from the proposal.
    const resolved = resolveNeonCronMutation(jobs, {
      id: proposal.id,
      mutation: "add",
      atMs: nowMs,
      schedule: proposal.schedule,
      label: proposal.label,
      timeZone: proposal.timeZone,
      prompt: proposal.prompt,
      agentId: claim.agentId,
      ...(proposal.activeHours ? { activeHours: `${proposal.activeHours.start}-${proposal.activeHours.end}` } : {}),
      ...(proposal.quiet ? { quiet: true } : {}),
      ownerId: options.owner.ownerId,
      deliveryTarget: { channel: "discord", accountId: claim.accountId, to: claim.channelId, chatType: "channel" }
    }, options.agentProfiles ? { agentProfiles: options.agentProfiles } : {});
    if (!resolved.ok) {
      options.onError?.(new Error(`Scheduled turn job refused: ${redactText(resolved.reason)}`));
      return "Nicht aktiviert: Der Lauf ließ sich so nicht anlegen. Bitte noch einmal anfragen.";
    }
    const appended = await appendNeonCronStoreEvent(options.projectRoot, gate, resolved.event);
    if (appended.state !== "appended") {
      return `Nicht aktiviert. ${notes["store-disabled"]}`;
    }
    // The job is the truth from here on; the proposal row is bookkeeping, and
    // its buttons are already used up in the registry.
    try {
      proposals.mutateClaim(proposal.id, (current) => current.claim?.state === "presented"
        ? { ...current.claim, state: "activated", jobId: proposal.id }
        : undefined);
    } catch (error) {
      options.onError?.(error instanceof Error ? error : new Error("Scheduled turn proposal bookkeeping failed"));
    }
    return [
      `Aktiviert: ${proposal.sentence}: ${proposal.label}. Erster Lauf ${formatNeonScheduledTurnWhen(firstRunMs, proposal.timeZone)}.`,
      ...(options.schedulerArmed === false
        ? ["Geplante Läufe sind in diesem Prozess noch nicht eingeschaltet; der Job wartet, bis sie es sind."]
        : [])
    ].join(" ");
  };

  const handleAction = async (context: INeonDiscordComponentActionContext): Promise<INeonDiscordComponentActionOutcome> => {
    const [proposalId = "", pin] = (context.resourceRef ?? "").split(":");
    const proposal = proposals.get(proposalId);
    const claim = proposal?.claim;
    if (!proposal || !claim) {
      throw new Error("Scheduled turn proposal is unavailable");
    }
    if (context.interaction.userId !== claim.ownerUserId) {
      return { message: "Diese Karte gehört einem anderen Nutzer." };
    }
    if (claim.state !== "presented") {
      return { message: "Diese Karte ist bereits erledigt." };
    }
    if (Date.parse(claim.expiresAt) <= now().getTime()) {
      return { message: "Diese Karte ist abgelaufen. Es wurde nichts angelegt." };
    }
    if (context.actionType === actionTypes.discard) {
      proposals.mutateClaim(proposal.id, (current) => current.claim?.state === "presented"
        ? { ...current.claim, state: "discarded" }
        : undefined);
      return { message: "Verworfen. Es wurde nichts angelegt." };
    }
    if (context.actionType !== actionTypes.activate) {
      throw new Error("Unknown scheduled turn card action");
    }
    // Activate what the card showed or nothing: the proposal file is append-only
    // and the newest revision of an id wins, so it is checked against the pin.
    const nowMs = now().getTime();
    const shown = revalidateNeonScheduledTurnProposal(proposal, nowMs);
    if (!shown) {
      const noUpcomingRun = computeNeonNextRunAtMs(proposal.schedule, nowMs, {
        timeZone: proposal.timeZone,
        ...(proposal.activeHours ? { activeHours: proposal.activeHours } : {})
      }) === undefined;
      return { message: `Nicht aktiviert. ${notes[noUpcomingRun ? "no-upcoming-run" : "invalid-proposal"]}` };
    }
    if (pin === undefined || pinNeonScheduledTurnCard(shown, claim) !== pin) {
      return { message: "Nicht aktiviert: Der Terminvorschlag wurde nach dem Anzeigen geändert. Bitte noch einmal anfragen." };
    }
    return { message: await activate(shown, claim) };
  };

  return { present, handleAction };
}

/**
 * Pin of what a card showed and where its job would post: the re-checked
 * proposal content plus the claim fields that never change after the claim.
 */
function pinNeonScheduledTurnCard(proposal: INeonScheduledTurnProposal, claim: INeonScheduledTurnProposalClaim): string {
  return createHash("sha256")
    .update(JSON.stringify([
      proposal.id,
      proposal.schedule,
      proposal.timeZone,
      proposal.activeHours ?? null,
      proposal.quiet,
      proposal.label,
      proposal.prompt,
      claim.runId,
      claim.ownerUserId,
      claim.accountId,
      claim.guildId,
      claim.channelId,
      claim.agentId
    ]))
    .digest("hex")
    .slice(0, 32);
}

function checkUnclaimedProposal(
  proposal: INeonScheduledTurnProposal,
  run: INeonGatewayShadowRun,
  nowMs: number
): TNeonScheduledTurnCardRejectReason | undefined {
  if (Date.parse(proposal.expiresAt) <= nowMs) {
    return "expired";
  }
  // The proposal must come from this very turn: created while it ran.
  const createdMs = Date.parse(proposal.createdAt);
  if (!(createdMs >= Date.parse(run.startedAt) && createdMs <= Date.parse(run.completedAt))) {
    return "outside-run";
  }
  if (!run.request.guildId) {
    return "not-a-guild-channel";
  }
  if (computeNeonNextRunAtMs(proposal.schedule, nowMs, {
    timeZone: proposal.timeZone,
    ...(proposal.activeHours ? { activeHours: proposal.activeHours } : {})
  }) === undefined) {
    return "no-upcoming-run";
  }
  if (!fitsProposalLimits(proposal)) {
    return "invalid-schedule";
  }
  // The card must show the whole prompt; a stored one that does not fit is refused, not shortened.
  return proposal.prompt.length > 0 && proposal.prompt.length <= neonScheduledTurnProposalPromptMaxLength &&
    renderProposalBlock(proposal).length <= maxCardContentChars
    ? undefined
    : "prompt-not-shown";
}

function fitsProposalLimits(proposal: INeonScheduledTurnProposal): boolean {
  try {
    assertNeonScheduledTurnProposalLimits(proposal.schedule);
    return true;
  } catch (error) {
    if (error instanceof NeonScheduledTurnProposalInputError) {
      return false;
    }
    throw error;
  }
}

function requireClaim(proposal: INeonScheduledTurnProposal): INeonScheduledTurnProposalClaim {
  if (!proposal.claim) {
    throw new Error("Scheduled turn proposal has no claim");
  }
  return proposal.claim;
}

function renderProposalBlock(proposal: INeonScheduledTurnProposal): string {
  return [
    "**Geplanter Lauf, noch nicht aktiv**",
    `${proposal.sentence}: ${neutralize(proposal.label)}`,
    // The owner confirms what will run, word for word: the whole prompt in a
    // code block, where Discord renders no markdown, spoilers or mentions.
    "Auftrag:",
    "```",
    proposal.prompt.replaceAll("`", "ˋ"),
    "```",
    ...(proposal.activeHours ? [`Nur zwischen ${proposal.activeHours.start} und ${proposal.activeHours.end}.`] : []),
    ...(proposal.quiet ? ["Ohne Ping."] : [])
  ].join("\n");
}

/** Card text never pings: an `@` from a label stays inert. */
function neutralize(text: string): string {
  return text.replaceAll("@", "@\u200B");
}

function composeCardContent(reply: string, block: string): string {
  const room = maxCardContentChars - block.length - 2;
  const head = reply.trim();
  if (head.length === 0) {
    return block;
  }
  const clipped = head.length <= room ? head : `${head.slice(0, Math.max(0, room - 1)).trimEnd()}…`;
  return `${clipped}\n\n${block}`;
}
