// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import type { IJsonObject, TJsonValue } from "../harness/appServerProtocol.js";
import type { CodexJsonRpcClient } from "../harness/jsonRpcClient.js";

const passiveItems = new Set(["agentMessage", "reasoning", "userMessage"]);

export async function runPassiveTurn(
  client: CodexJsonRpcClient,
  threadId: string,
  stop: AbortController,
  signal: AbortSignal,
  prompt: string
): Promise<string | undefined> {
  signal.throwIfAborted();
  let text: string | undefined;
  let settle: (result: string | undefined) => void = () => undefined;
  const terminal = new Promise<string | undefined>((resolve) => { settle = resolve; });
  const onAbort = () => settle(undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  const unsubscribe = client.subscribe((event) => {
    const params = record(event.params);
    if (params?.["threadId"] !== threadId) return;
    if (event.method === "item/started" || event.method === "item/completed") {
      const item = record(params["item"]);
      const type = item?.["type"];
      if (typeof type !== "string" || !passiveItems.has(type)) {
        stop.abort();
        return;
      }
      if (event.method === "item/completed" && type === "agentMessage" && typeof item?.["text"] === "string") {
        text = item["text"];
      }
    }
    if (event.method === "turn/completed") {
      settle(record(params["turn"])?.["status"] === "completed" ? text : undefined);
    }
  });
  try {
    await client.request("turn/start", {
      threadId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
      effort: "low"
    }, { signal });
    return await terminal;
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", onAbort);
  }
}

export function record(value: TJsonValue | undefined): IJsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
