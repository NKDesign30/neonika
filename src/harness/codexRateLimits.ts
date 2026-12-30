// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import { codexAppServerMethods, type ICodexAppServerClient, type IJsonObject, type TJsonValue } from "./appServerProtocol.js";
import type { TCodexHarnessEvent } from "./types.js";

export interface ICodexUsageLimitFailure {
  readonly retryAt?: Date;
  readonly interruptedThreadId?: string;
}

function isObject(value: TJsonValue | undefined): value is IJsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isCodexUsageLimitRpcErrorData(data: TJsonValue | undefined): boolean {
  if (!isObject(data)) return false;
  const error = data["error"];
  return data["codexErrorInfo"] === "usageLimitExceeded" ||
    (isObject(error) && error["codexErrorInfo"] === "usageLimitExceeded");
}

function creditBlocked(reason: TJsonValue | undefined): reason is "workspace_member_credits_depleted" | "workspace_owner_credits_depleted" {
  return reason === "workspace_member_credits_depleted" || reason === "workspace_owner_credits_depleted";
}

// Account notifications are sparse. Retain only the Codex windows observed
// during this turn. A null window says nothing about a previous observation.
export function mergeCodexLimitUpdate(
  previous: IJsonObject | undefined,
  params: TJsonValue | undefined
): IJsonObject | undefined {
  const update = isObject(params) ? params["rateLimits"] : undefined;
  if (!isObject(update) || (update["limitId"] != null && update["limitId"] !== "codex")) return previous;
  const previousReason = previous?.["rateLimitReachedType"];
  return {
    limitId: "codex",
    primary: update["primary"] ?? previous?.["primary"] ?? null,
    secondary: update["secondary"] ?? previous?.["secondary"] ?? null,
    rateLimitReachedType: creditBlocked(previousReason)
      ? previousReason
      : update["rateLimitReachedType"] ?? previousReason ?? null
  };
}

// A typed provider error is necessary. A reset on its own, a percentage on
// another bucket or an upsell message cannot authorize a continuation.
export async function readCodexUsageLimitRetryAt(
  client: ICodexAppServerClient,
  turnLimits?: IJsonObject
): Promise<Date | undefined> {
  let response: TJsonValue | undefined;
  try {
    response = await client.request(codexAppServerMethods.accountRateLimitsRead,
      { excludeResetCreditDetails: true }, { timeoutMs: 5_000 });
  } catch {
    // A successful account read always wins, even if it supplies no reset.
    if (!turnLimits) return undefined;
    response = { rateLimits: turnLimits };
  }
  if (!isObject(response) || response["ordinaryUsageAllowed"] === true) return undefined;
  const byId = response["rateLimitsByLimitId"];
  const bucket = isObject(byId) ? byId["codex"] : response["rateLimits"];
  if (!isObject(bucket) || (bucket["limitId"] != null && bucket["limitId"] !== "codex")) return undefined;
  const reached = bucket["rateLimitReachedType"];
  if (creditBlocked(reached)) return undefined;

  let latest = 0;
  for (const window of [bucket["primary"], bucket["secondary"]]) {
    if (!isObject(window) || window["usedPercent"] !== 100) continue;
    const seconds = window["resetsAt"];
    if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0 ||
        seconds > 8_640_000_000_000) return undefined;
    latest = Math.max(latest, seconds * 1000);
  }
  return latest > Date.now() ? new Date(latest) : undefined;
}

export function readNeonCodexUsageLimitFailure(
  events: readonly TCodexHarnessEvent[]
): ICodexUsageLimitFailure | undefined {
  const failed = [...events].reverse().find((event) => event.kind === "failed");
  if (failed?.kind !== "failed" || failed.code !== "usage-limit-exceeded") return undefined;
  const retryAt = failed.retryAt ? new Date(failed.retryAt) : undefined;
  return retryAt && Number.isFinite(retryAt.getTime()) && retryAt.toISOString() === failed.retryAt
    ? { retryAt, ...(failed.interruptedThreadId ? { interruptedThreadId: failed.interruptedThreadId } : {}) }
    : {};
}
