// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { redactText } from "../src/index.js";

// Fixtures are assembled at runtime so no secret-shaped literal sits in the repo
// for scanners to trip over; the shapes match the real vendor formats.
const alnum = (length: number): string => "aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zC".repeat(8).slice(0, length);
const hex = (length: number): string => "0123456789abcdef".repeat(8).slice(0, length);

const vendorTokens: ReadonlyArray<{ readonly name: string; readonly secret: string }> = [
  { name: "GitLab personal access token", secret: `glpat-${alnum(20)}` },
  { name: "GitLab deploy token", secret: `gldt-${alnum(24)}` },
  { name: "GitLab runner token", secret: `glrt-${alnum(24)}` },
  { name: "GitLab runner registration token", secret: `GR1348941${alnum(20)}` },
  { name: "Google OAuth access token", secret: `ya29.${alnum(40)}` },
  { name: "Google OAuth refresh token", secret: `1//0${alnum(40)}` },
  { name: "Google OAuth client secret", secret: `GOCSPX-${alnum(28)}` },
  { name: "Stripe live secret key", secret: `sk_live_${alnum(24)}` },
  { name: "Stripe restricted key", secret: `rk_live_${alnum(24)}` },
  { name: "SendGrid key", secret: `SG.${alnum(22)}.${alnum(43)}` },
  { name: "Brevo API key", secret: `xkeysib-${hex(64)}-${alnum(16)}` },
  { name: "Brevo SMTP key", secret: `xsmtpsib-${hex(64)}-${alnum(16)}` },
  { name: "Atlassian API token", secret: `ATATT3xFfGF0${alnum(40)}=${alnum(8)}` },
  { name: "ElevenLabs API key", secret: `sk_${hex(48)}` },
  { name: "npm token", secret: `npm_${alnum(36)}` },
  { name: "PyPI token", secret: `pypi-${alnum(40)}` },
  { name: "Docker Hub token", secret: `dckr_pat_${alnum(27)}` },
  { name: "Supabase token", secret: `sbp_${hex(40)}` },
  { name: "Hugging Face token", secret: `hf_${alnum(34)}` },
  { name: "Tavily key", secret: `tvly-${alnum(32)}` },
  { name: "Perplexity key", secret: `pplx-${alnum(40)}` },
  { name: "Groq key", secret: `gsk_${alnum(40)}` },
  { name: "xAI key", secret: `xai-${alnum(40)}` },
  { name: "Replicate token", secret: `r8_${alnum(37)}` },
  { name: "Telegram bot token", secret: `1234567890:AA${alnum(33)}` },
  { name: "Slack app-level token", secret: `xapp-1-A${alnum(10)}-${hex(13)}-${hex(64)}` },
  { name: "Slack rotating token", secret: `xoxe-1-${alnum(40)}` }
];

describe("vendor token redaction", () => {
  for (const { name, secret } of vendorTokens) {
    it(`redacts a ${name}`, () => {
      const output = redactText(`config value ${secret} in use`);
      assert.ok(!output.includes(secret), `${name} leaked: ${output}`);
      assert.match(output, /\[REDACTED/u);
      assert.match(output, /^config value .* in use$/u);
    });
  }

  it("redacts Slack and Discord webhook URLs", () => {
    const slack = `https://hooks.slack.com/services/T${alnum(8).toUpperCase()}/B${alnum(8).toUpperCase()}/${alnum(24)}`;
    const discord = `https://discord.com/api/webhooks/900000000000000002/${alnum(68)}`;
    const output = redactText(`slack ${slack} discord ${discord}`);
    assert.ok(!output.includes(slack) && !output.includes(discord), output);
    assert.equal((output.match(/\[REDACTED_WEBHOOK\]/gu) ?? []).length, 2);
  });

  it("redacts a whole PEM private key block", () => {
    const body = [alnum(64), alnum(64), alnum(20)].join("\n");
    const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----`;
    const output = redactText(`key:\n${pem}\ndone`);
    assert.ok(!output.includes(body.split("\n")[0] ?? "x"), output);
    assert.equal(output, "key:\n[REDACTED_PRIVATE_KEY]\ndone");
  });

  it("keeps ids, session keys, times and contact data that look token-like", () => {
    const unchanged = [
      "neon:codex:agent:discord:default:900000000000000001:900000000000000002:main:0a1b2c3d4e5f:write",
      "Run sched-weekly-2026-11-09T07:30@Europe/Berlin finished at 07:31:12",
      "user 900000000000000003 wrote at 12:30 about the venue",
      "Mail owner@example.com, Tel +1 555 0100 123, sales@example.com",
      "file skills_list.md and task_summary_2026 stay readable",
      "commit 1a2b3c4 on main, request node-action-0f1e2d3c4b5a6978"
    ];
    for (const text of unchanged) {
      assert.equal(redactText(text), text);
    }
  });
});

describe("vendor token redaction stays linear on hostile input", () => {
  it("handles long token-like runs and unterminated PEM headers quickly", () => {
    const inputs = [
      `ATATT${"a".repeat(60_000)}`,
      `ATATT${"a=".repeat(30_000)}`,
      "-----BEGIN RSA PRIVATE KEY-----\n".repeat(3_000),
      `${"ya29.".repeat(10_000)}`
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactText(input);
      assert.ok(performance.now() - started < 2_000, `slow redaction for input starting ${input.slice(0, 12)}`);
    }
  });
});
