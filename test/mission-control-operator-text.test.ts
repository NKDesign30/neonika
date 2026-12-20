// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { redactNeonOperatorText } from "../src/index.js";

// Fixture values are assembled at runtime so no secret-shaped literal lives in
// the repository.
const value = (seed: string): string => [seed, "Zq7", "Xw9", "Lp3", "Rt5"].join("");
const operator = (input: string): string => redactNeonOperatorText(input, 100_000);

describe("operator text: credential keys, fail-closed", () => {
  it("redacts quoted keys in JSON, YAML and Python reprs and keeps the structure", () => {
    const apiKey = value("ak");
    const secret = value("cs");
    const json = JSON.stringify({ apiKey, client_secret: secret, refresh_token: value("rt"), user: "ada" });

    assert.deepEqual(JSON.parse(operator(json)), {
      apiKey: "[REDACTED]",
      client_secret: "[REDACTED]",
      refresh_token: "[REDACTED]",
      user: "ada"
    });
    assert.equal(operator(`{'client_secret': '${secret}', 'ok': 1}`), "{'client_secret': '[REDACTED]', 'ok': 1}");
    assert.equal(operator(`"x-api-key" : "${secret}"`), `"x-api-key" : "[REDACTED]"`);
    assert.equal(operator(`"session_token":"ab\\"${secret}"`), `"session_token":"[REDACTED]"`);
    assert.equal(operator(`{"auth.token":"${secret}"}`), `{"auth.token":"[REDACTED]"}`);
    assert.equal(operator(`{"credentials": {"password": "${secret}"}, "n": 1}`), `{"credentials": {"password": "[REDACTED]"}, "n": 1}`);
  });

  it("redacts numbers, flags and bare YAML values behind any credential segment", () => {
    assert.equal(operator(`{"token_count":5,"user":"ada"}`), `{"token_count":[REDACTED],"user":"ada"}`);
    assert.equal(operator(`"password": 123456`), `"password": [REDACTED]`);
    assert.equal(operator(`"password": ${value("ya")} tail`), `"password": [REDACTED]`);
    assert.equal(operator(`'api-key': ${value("yb")}`), "'api-key': [REDACTED]");
    assert.equal(operator("Recovery sessions: 0"), "Recovery sessions: [REDACTED]");
    assert.equal(operator("Token-Verbrauch: 1.234"), "Token-Verbrauch: [REDACTED]");
  });

  it("redacts unquoted values to whitespace and header values to the line end", () => {
    const secret = value("uq");
    assert.equal(operator(`cookie=${secret}`), "cookie=[REDACTED]");
    assert.equal(operator(`x-api-key=${secret};${secret}`), "x-api-key=[REDACTED]");
    assert.equal(operator(`DB_PASSWORD=pa"${secret}`), "DB_PASSWORD=[REDACTED]");
    assert.equal(operator(`GET /cb?session=${secret}&page=2`), "GET /cb?session=[REDACTED]");
    assert.equal(operator(`Cookie: sid=${secret}; theme=dark\nnext`), "Cookie: [REDACTED]\nnext");
    assert.equal(operator(`log: Set-Cookie: sid=${secret}; Path=/`), "log: Set-Cookie: [REDACTED]");
    assert.equal(operator(`Authorization: Basic ${value("ab")}`), "Authorization: [REDACTED]");
    assert.equal(operator(`"password": "${secret}\nnext line`), `"password": "[REDACTED]\nnext line`);
  });

  it("redacts escaped JSON, lists, CLI flags, arrows and folded headers", () => {
    const secret = value("ex");
    const escaped = `body: "{\\"password\\":\\"${secret}\\",\\"user\\":\\"ada\\"}"`;
    assert.equal(operator(escaped), `body: "{\\"password\\":\\"[REDACTED]\\",\\"user\\":\\"ada\\"}"`);
    assert.equal(operator(`{"tokens": ["${secret}", "${secret}2"]}`), `{"tokens": [[REDACTED]]}`);
    assert.equal(operator(`exec tool --password ${secret} --account x`), "exec tool --password [REDACTED] --account x");
    // redactText's KEY=VALUE rule afterwards takes the `>` as a value of its own.
    const arrow = operator(`:token => '${secret}'`);
    assert.ok(!arrow.includes(secret) && arrow.endsWith("'[REDACTED]'"), arrow);
    assert.equal(operator(`token -> ${secret}`), "token -> [REDACTED]");
    assert.equal(operator(`token->${secret}`), "token->[REDACTED]");
    assert.equal(operator(`Authorization: Bearer\n  ${secret}\nnext`), "Authorization: [REDACTED]\nnext");
    // A marker is not a list.
    assert.equal(operator("session: [REDACTED]"), "session: [REDACTED]");
  });

  it("takes the credential after an auth scheme word and a list to its matching bracket", () => {
    const schemed = redactNeonOperatorText("token: Bearer abcdef123456secret next", 2000);
    assert.doesNotMatch(schemed, /abcdef123456secret/u);
    assert.match(schemed, /next$/u);
    const basic = redactNeonOperatorText("auth_token=Basic dXNlcjpwYXNzd29yZA", 2000);
    assert.doesNotMatch(basic, /dXNlcjpwYXNzd29yZA/u);
    const list = redactNeonOperatorText('{"tokens": ["a]b", "leakedsecret42"], "user": "grace"}', 2000);
    assert.doesNotMatch(list, /leakedsecret42/u);
    assert.match(list, /"user": "grace"/u);
  });

  it("redacts 10 KB values whole and recognizes 100-character key names", () => {
    const long = value("lv").repeat(600).slice(0, 10_240);
    const prefix = "a".repeat(100);
    const cases = [
      [`{"client_secret":"${long}","n":1}`, `{"client_secret":"[REDACTED]","n":1}`],
      [`x-api-key: ${long} rest`, "x-api-key: [REDACTED] rest"],
      [`Cookie: sid=${long}; theme=dark`, "Cookie: [REDACTED]"],
      [`{"${prefix}_api_key":"${long}"}`, `{"${prefix}_api_key":"[REDACTED]"}`],
      [`${prefix}AccessToken=${long}`, `${prefix}AccessToken=[REDACTED]`]
    ] as const;
    for (const [input, expected] of cases) {
      const output = operator(input);
      assert.equal(output, expected);
      assert.ok(!output.includes(long.slice(-32)), `tail of a long value survived: ${expected}`);
    }
  });

  it("keeps file positions, stack frames and non-credential keys readable", () => {
    const unchanged = [
      "src/auth/tokenStore.ts:42",
      "at TokenStore.refresh (node:internal/process/task_queues:90:21)",
      `{"tokenizer":"cl100k","model":"gpt"}`,
      "Der Token ist abgelaufen"
    ];
    for (const text of unchanged) {
      assert.equal(operator(text), text);
    }
  });

  it("also masks JIDs and e-mail addresses", () => {
    const jid = ["1555", "1234567", "@s.whatsapp.net"].join("");
    const mail = ["owner", "@", "example.org"].join("");
    assert.equal(operator(`from ${jid} via ${mail}`), "from [REDACTED_JID] via [REDACTED_EMAIL]");
  });
});

describe("operator text stays linear", () => {
  // 4 MiB chains: a scan that walks the rest of the text once per key would
  // need minutes here.
  it("handles marker chains and hostile key/value runs within budget", () => {
    const fill = (unit: string, bytes = 4 * 1024 * 1024): string => unit.repeat(Math.ceil(bytes / unit.length));
    const inputs = [
      fill("api-key=[REDACTED"),
      fill("session=[REDACTED"),
      fill(`"token":"[REDACTED`),
      fill("api-key=[REDACTED]"),
      fill("token", 1024 * 1024),
      fill(`"apiKey":"x",`, 1024 * 1024),
      fill("x-api-key=a;", 1024 * 1024),
      fill(`"password": `, 1024 * 1024),
      fill("cookie: a ", 1024 * 1024),
      fill("token='", 1024 * 1024),
      fill(`{"apiKey":`, 1024 * 1024),
      fill("a.token=", 1024 * 1024),
      fill("session=", 1024 * 1024),
      `"${"a".repeat(500_000)}token":"v"`,
      `"auth.${"x.".repeat(500_000)}token":"v"`,
      `${"x-".repeat(500_000)}session=b`,
      `password${" ".repeat(500_000)}:`,
      `"session":"${"a".repeat(1_000_000)}`,
      `${"a.".repeat(500_000)}@`,
      `${"1".repeat(1_000_000)}@g.us`
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactNeonOperatorText(input, 2_000);
      assert.ok(performance.now() - started < 2_000, `slow operator redaction for input starting ${input.slice(0, 12)}`);
    }
  });
});
