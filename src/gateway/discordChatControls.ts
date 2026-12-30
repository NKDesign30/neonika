// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { createHash } from "node:crypto";

import { readCodexThreadBinding, writeCodexThreadBinding } from "../harness/bindingStore.js";
import {
  createCodexAppServerHarness, hashNeonSessionStableBaseInstructions, type TCodexAppServerHarnessClientProvider
} from "../harness/codexAppServerHarness.js";
import { CodexJsonRpcClient } from "../harness/jsonRpcClient.js";
import { createCodexStdioTransport } from "../harness/stdioTransport.js";
import { redactText } from "../harness/redaction.js";
import { deriveCodexSessionKey } from "../harness/sessionKey.js";
import { codexChatForkSettings, forkCodexThread } from "../harness/threadRun.js";
import { truncateUtf16Safe } from "../text/utf16Safe.js";
import {
  createNeonDiscordIngressDecision, mapDiscordSlashInteractionToMessageEnvelope,
  type INeonDiscordSlashInteractionEnvelope
} from "./discordIngress.js";
import { claimNeonInboundReplay, type INeonDiscordInboundReplayGuard } from "./discordInboundReplayGuard.js";
import type { INeonDiscordShadowTapOptions } from "./discordShadowTap.js";
import { createSessionBindingFromGatewayMessage, deriveDiscordControlScope, renderGatewayPrompt } from "./shadowGateway.js";
import type { INeonGatewayInboundMessage } from "./types.js";

// Native implementation inspired by src/auto-reply/reply/commands-{steer,fork}.ts.
// Reserved commands must never fall back to a normal model turn.
function isDiscordChatControl(name: string): boolean {
  return /^(?:steer|fork)$/iu.test(name.trim());
}

export function isPrivateDiscordCommand(name: string): boolean {
  return isDiscordChatControl(name) || name.trim().toLowerCase() === "btw";
}

/** No shared tool handler or injected credential environment on the private branch. */
export const acquireDiscordChatForkClient: TCodexAppServerHarnessClientProvider = () => {
  const args = Object.entries(codexChatForkSettings.config).flatMap(([key, value]) => ["-c", key + "=" + JSON.stringify(value)]);
  const transport = createCodexStdioTransport({
    transport: "stdio", command: "codex", headers: {}, clearEnv: ["SSH_AUTH_SOCK"],
    args: ["app-server", ...args, "--listen", "stdio://"]
  }, { gracefulCloseMs: 3_000 });
  const client = new CodexJsonRpcClient(transport, {
    defaultRequestTimeoutMs: 15_000,
    // A fork may retain dynamic tool names from the original history. It
    // never receives a tool implementation or approval from this client.
    serverRequestHandler: () => { throw new Error("Chat branches cannot use tools or request approval"); }
  });
  return { client, release: () => client.close() };
};

type TPreparedControl = () => Promise<string>;
const unavailable = "Diese Steuerung ist hier nicht aktiviert.";
const unconfirmed = "Hinweis nicht bestätigt. Es wurde kein neuer Auftrag gestartet.";
const forkUnavailable = "Der Zweig ist nicht verfügbar. Der ursprüngliche Chat bleibt unverändert.";

export function prepareDiscordChatControl<TMessage, TInteraction>(
  interaction: INeonDiscordSlashInteractionEnvelope,
  options: INeonDiscordShadowTapOptions<TMessage, TInteraction>,
  replayGuard: INeonDiscordInboundReplayGuard
): TPreparedControl | undefined {
  if (!isDiscordChatControl(interaction.commandName)) return undefined;
  const reject = (reason: string): TPreparedControl => async () => reason;
  const denied = "Diese Interaktion ist nicht autorisiert.";
  const runs = options.runControl?.inFlightRuns;
  if (!runs?.gate.enabled || !options.chatControls?.channelIds.has(interaction.channelId) ||
      !options.adapter.editInteractionReply || !options.adapter.deferInteractionReply) {
    return reject(unavailable);
  }
  const issuedAtMs = Date.parse(interaction.createdAt);
  if (!Number.isFinite(issuedAtMs) || !interaction.interactionId.trim() || !interaction.author.id.trim() || interaction.author.bot ||
      (options.accountId && options.accountId !== interaction.accountId)) return reject(denied);

  // An option value may contain mentions. Route only the command, never the supplied text.
  const envelope = mapDiscordSlashInteractionToMessageEnvelope({ ...interaction, options: [] });
  const decision = envelope && createNeonDiscordIngressDecision(envelope, { ...options.policy, mentionPolicy: "never" });
  if (decision?.state !== "accepted") return reject(denied);
  const message = decision.message;
  const sessionKey = deriveCodexSessionKey(createSessionBindingFromGatewayMessage(message));
  const scope = deriveDiscordControlScope(message);
  const args = interaction.options ?? [];
  const fork = interaction.commandName.trim().toLowerCase() === "fork";
  const values = new Map(args.map((arg) => [arg.name, arg.value]));
  const text = values.get("text");
  if (interaction.subcommandName || values.size !== args.length ||
      args.some((arg) => arg.name !== "text" && !(fork && arg.name === "name")) ||
      (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > 2000))) {
    return reject("Prüfe die Optionen. Der Text darf höchstens 2.000 Zeichen lang sein.");
  }

  const key = `chat-control:${interaction.accountId}:${interaction.interactionId}`;
  const once = (action: TPreparedControl): TPreparedControl => async () => {
    try {
      if (await claimNeonInboundReplay(replayGuard, key) === "duplicate") return "Bereits verarbeitet.";
      return await action();
    } catch {
      // A retry or a new turn could execute an unconfirmed instruction twice.
      return fork ? forkUnavailable : unconfirmed;
    }
  };

  if (!fork) {
    if (!text) return reject("Bitte gib mit /steer einen Hinweis an.");
    const steer = runs.captureSteer?.(sessionKey, scope, issuedAtMs);
    if (!steer) return reject("Hier läuft kein steuerbarer Auftrag von dir.");
    return once(async () => await steer(redactText(renderGatewayPrompt({ ...message, content: text.trim() })))
      ? "Hinweis für den laufenden Auftrag übernommen." : unconfirmed);
  }

  const name = values.get("name");
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/iu.test(name) || redactText(name) !== name) {
    return reject("Wähle einen Namen mit bis zu 32 Buchstaben, Ziffern, Bindestrichen oder Unterstrichen.");
  }
  const acquire = options.chatControls.acquireForkClient;
  const queue = options.sessionQueue;
  if (!acquire || !queue || (options.resolveHarness?.(message) ?? options.harness).id !== "codex-app-server") {
    return reject(unavailable);
  }
  const id = createHash("sha256").update(scope).update(name.toLowerCase()).digest("hex");
  const forkKey = `${sessionKey}:fork:${id}`;
  return once(async () => {
    if (queue.getPendingCountForSession(forkKey)) return "Dieser Zweig ist gerade beschäftigt.";
    return queue.run(forkKey, () => handleFork({
      projectRoot: options.projectRoot, acquireClient: acquire, message, sessionKey,
      forkKey, scope, issuedAtMs, name, text: text?.trim()
    }));
  });
}

async function handleFork(input: {
  readonly projectRoot: string;
  readonly acquireClient: TCodexAppServerHarnessClientProvider;
  readonly message: INeonGatewayInboundMessage;
  readonly sessionKey: string;
  readonly forkKey: string;
  readonly scope: string;
  readonly issuedAtMs: number;
  readonly name: string;
  readonly text: string | undefined;
}): Promise<string> {
  const { projectRoot, acquireClient, message, sessionKey, forkKey, scope, name, text } = input;
  const branch = await readCodexThreadBinding(projectRoot, forkKey);
  if (!text) {
    if (branch) return `Der Zweig \`${name}\` existiert bereits. Mit /fork name:${name} text:… schreibst du dort weiter.`;
    const source = await readCodexThreadBinding(projectRoot, sessionKey);
    if (source?.sessionKey !== sessionKey || source.cwd !== message.workspaceRoot || source.forkedFromId ||
        source.lastCompletedTurn?.scope !== scope || !source.threadId.trim() ||
        !(Date.parse(source.updatedAt) <= input.issuedAtMs)) {
      return "Hier gibt es noch keinen abgeschlossenen Codex-Auftrag von dir zum Abzweigen.";
    }
    const lease = await acquireClient();
    try {
      await lease.client.initialize();
      const threadId = await forkCodexThread(lease.client, source, source.lastCompletedTurn.id);
      await writeCodexThreadBinding(projectRoot, {
        sessionKey: forkKey, threadId, forkedFromId: source.threadId, cwd: source.cwd,
        approvalPolicy: "never", sandbox: "read-only", memoryState: "skipped",
        baseInstructionsHash: hashNeonSessionStableBaseInstructions(codexChatForkSettings.baseInstructions),
        ...(source.model ? { model: source.model } : {})
      });
    } finally {
      await lease.release();
    }
    return `Zweig \`${name}\` erstellt. Mit /fork name:${name} text:… schreibst du dort privat weiter. Normale Nachrichten bleiben im Original.`;
  }
  if (branch?.sessionKey !== forkKey || !branch.forkedFromId || branch.forkedFromId === branch.threadId) {
    return "Erstelle diesen Zweig zuerst mit /fork und dem Namen ohne Text.";
  }
  const result = await createCodexAppServerHarness({
    projectRoot, acquireClient, chatFork: branch, turnCompletionTimeoutMs: 120_000
  }).run({
    binding: { ...createSessionBindingFromGatewayMessage(message), mode: "read-only" },
    prompt: redactText(renderGatewayPrompt({ ...message, content: text, mode: "read-only" })),
    memory: { state: "skipped", hitCount: 0, note: "Independent private branch" }
  });
  if (result.cancelled || result.events.some((event) => event.kind === "failed") ||
      !result.events.some((event) => event.kind === "assistant-delta")) return forkUnavailable;
  return `**${name}**\n${truncateUtf16Safe(redactText(result.finalText), 1850)}`;
}
