// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// The three Slack Web API calls the tap needs.
//
// Plain fetch against https://slack.com/api: who the bot is (auth.test), a
// Socket Mode URL (apps.connections.open) and one message (chat.postMessage).
// Slack answers 200 with `{ ok: false, error }` for most failures, so `ok` is
// the truth, not the HTTP status. Tokens never appear in an error.

import type { INeonSlackReplyTransport } from "../channels/slackChannelDispatch.js";

const slackApiBaseUrl = "https://slack.com/api";
const slackRateLimitMaxWaitMs = 30_000;

export interface INeonSlackWebApiOptions {
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface INeonSlackIdentity {
  readonly teamId: string;
  readonly botUserId: string;
}

/** The workspace and bot user a bot token belongs to. */
export async function fetchNeonSlackIdentity(
  botToken: string,
  options: INeonSlackWebApiOptions = {}
): Promise<INeonSlackIdentity> {
  const body = await callSlackApi("auth.test", botToken, {}, options);
  const teamId = body["team_id"];
  const botUserId = body["user_id"];
  if (typeof teamId !== "string" || typeof botUserId !== "string") {
    throw new Error("Slack auth.test returned no team or user id");
  }
  return { teamId, botUserId };
}

/** A fresh Socket Mode WebSocket URL. Each URL is single-use. */
export async function openNeonSlackSocketUrl(
  appToken: string,
  options: INeonSlackWebApiOptions = {}
): Promise<string> {
  const body = await callSlackApi("apps.connections.open", appToken, {}, options);
  const url = body["url"];
  if (typeof url !== "string" || !url.startsWith("wss://")) {
    throw new Error("Slack apps.connections.open returned no wss URL");
  }
  return url;
}

export function createNeonSlackReplyTransport(
  botToken: string,
  options: INeonSlackWebApiOptions = {}
): INeonSlackReplyTransport {
  return {
    postMessage: async (message) => {
      const body = await callSlackApi(
        "chat.postMessage",
        botToken,
        {
          channel: message.channelId,
          text: message.text,
          mrkdwn: true,
          unfurl_links: false,
          unfurl_media: false,
          ...(message.threadTs ? { thread_ts: message.threadTs } : {})
        },
        options
      );
      const ts = body["ts"];
      if (typeof ts !== "string") {
        throw new Error("Slack chat.postMessage returned no message ts");
      }
      return { messageId: ts };
    }
  };
}

async function callSlackApi(
  method: string,
  token: string,
  payload: Readonly<Record<string, unknown>>,
  options: INeonSlackWebApiOptions
): Promise<Readonly<Record<string, unknown>>> {
  const request = async (): Promise<Response> =>
    await (options.fetch ?? fetch)(`${options.baseUrl ?? slackApiBaseUrl}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8"
      },
      body: JSON.stringify(payload)
    });

  let response = await request();
  if (response.status === 429) {
    // One bounded retry: Slack names the wait, and a second 429 is a real problem.
    const retryAfterSeconds = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
    const retryAfterMs = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds * 1_000 : 1_000;
    await (options.sleep ?? sleep)(Math.min(Math.max(retryAfterMs, 0), slackRateLimitMaxWaitMs));
    response = await request();
  }
  if (!response.ok) {
    throw new Error(`Slack ${method} failed: HTTP ${response.status}`);
  }

  const body: unknown = await response.json();
  if (!isRecord(body)) {
    throw new Error(`Slack ${method} returned no JSON object`);
  }
  if (body["ok"] !== true) {
    const error = typeof body["error"] === "string" ? body["error"] : "unknown_error";
    throw new Error(`Slack ${method} failed: ${error}`);
  }
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}
