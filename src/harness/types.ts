// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

/** Every channel a run can come from or go to; a new channel is added here only. */
export const NEON_CHANNELS = ["discord", "telegram", "whatsapp", "slack", "webchat", "cli", "device"] as const;
export type TNeonChannel = (typeof NEON_CHANNELS)[number];

export function isNeonChannel(value: unknown): value is TNeonChannel {
  return typeof value === "string" && (NEON_CHANNELS as readonly string[]).includes(value);
}
export type THarnessRunMode = "read-only" | "write";
export type TMemoryAttachmentState = "attached" | "skipped" | "failed";
export type TAgentRuntime = "codex" | "claude" | "hybrid" | "human-gate";

export interface ICodexSessionBinding {
  readonly channel: TNeonChannel;
  readonly accountId: string;
  readonly guildId?: string;
  readonly channelId: string;
  readonly threadId?: string;
  readonly agentId: string;
  readonly workspaceRoot: string;
  readonly mode: THarnessRunMode;
  /** Explicit, already leak-safe peer key for an identity linked across channels. */
  readonly sessionPeerKey?: string;
}

export interface IMemoryAttachment {
  readonly state: TMemoryAttachmentState;
  readonly hitCount: number;
  readonly note: string;
  readonly excerpts?: readonly IMemoryExcerpt[];
}

export interface IMemoryExcerpt {
  readonly source: string;
  readonly text: string;
}

export interface ICodexHarnessInput {
  /** Delayed continuation must fail closed instead of silently starting a new session. */
  readonly requiredThreadId?: string;
  readonly abortSignal?: AbortSignal;
  readonly onEvent?: (event: TCodexHarnessEvent) => void;
  /**
   * Turn lifecycle as the harness sees it. "preparing": nothing has reached the
   * model yet; "requested": the turn request is on its way; "started": the
   * turn exists and can be interrupted by its ids. Harnesses that never report
   * leave callers unable to tell, so they must assume the model was reached.
   */
  readonly onTurnState?: (turn: TAgentHarnessTurnState) => void;
  /**
   * Liveness without a harness event: streamed reasoning, command output,
   * plan or diff updates of this run's own turn. Fires regardless of any gate.
   */
  readonly onActivity?: () => void;
  /** Opaque caller and origin binding. Never projected to the model or the run store. */
  readonly controlScope?: string;
  readonly runId?: string;
  readonly prompt: string;
  readonly binding: ICodexSessionBinding;
  readonly memory: IMemoryAttachment;
  readonly agent?: IAgentAttachment;
}

export type TAgentHarnessTurnState =
  | { readonly state: "preparing" }
  | { readonly state: "requested" }
  | { readonly state: "started"; readonly threadId: string; readonly turnId: string };

export interface IAgentAttachment {
  readonly id: string;
  readonly displayName: string;
  readonly role: string;
  readonly runtime: TAgentRuntime;
  readonly instructions: readonly string[];
  readonly memoryQuerySeeds: readonly string[];
}

export type TCodexHarnessEvent =
  | {
      readonly kind: "assistant-delta";
      readonly text: string;
    }
  | {
      readonly kind: "tool-start";
      readonly toolName: string;
      readonly toolCallId?: string;
      readonly detail?: string;
      readonly hideFromChannelProgress?: true;
    }
  | {
      readonly kind: "tool-output";
      readonly toolName: string;
      readonly toolCallId?: string;
      readonly output: string;
      readonly detail?: string;
      readonly hideFromChannelProgress?: true;
    }
  | {
      readonly kind: "file-write";
      readonly path: string;
    }
  | {
      readonly kind: "command-exit";
      readonly command: string;
      readonly exitCode: number;
    }
  | {
      readonly kind: "token-usage";
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly totalTokens: number;
    }
  | {
      readonly kind: "final";
      readonly text: string;
    }
  | {
      readonly kind: "failed";
      readonly message: string;
      readonly code?: "usage-limit-exceeded";
      readonly retryAt?: string;
      /** Only a provider-confirmed turn with a matching, thread-scoped quota failure can resume. */
      readonly interruptedThreadId?: string;
    };

export interface ICodexHarnessResult {
  readonly sessionKey: string;
  readonly memoryState: TMemoryAttachmentState;
  readonly events: readonly TCodexHarnessEvent[];
  readonly finalText: string;
  readonly cancelled?: true;
}

export type TNeonHarnessId = "codex-app-server" | "claude-cli";

export interface INeonHarnessRuntimeMetadata {
  readonly provider: "openai" | "anthropic";
  readonly runtime: "codex" | "claude";
  readonly lane: TNeonHarnessId;
  readonly model: string;
  readonly effort: string;
}

const NEON_HARNESS_IDS: readonly TNeonHarnessId[] = ["codex-app-server", "claude-cli"];

export function isNeonHarnessId(value: unknown): value is TNeonHarnessId {
  return typeof value === "string" && (NEON_HARNESS_IDS as readonly string[]).includes(value);
}

export function isHarnessEventHiddenFromChannelProgress(event: TCodexHarnessEvent): boolean {
  switch (event.kind) {
    case "tool-start":
    case "tool-output":
      return event.hideFromChannelProgress === true;
    case "assistant-delta":
    case "file-write":
    case "command-exit":
    case "token-usage":
    case "final":
    case "failed":
      return false;
  }
}

export interface ICodexHarness {
  readonly id: TNeonHarnessId;
  readonly runtime?: INeonHarnessRuntimeMetadata;
  run(input: ICodexHarnessInput): Promise<ICodexHarnessResult>;
}
