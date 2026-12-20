// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { redactText } from "../src/index.js";

// Fixture values are assembled at runtime so no secret-shaped literal lives in
// the repository.
const value = (seed: string): string => [seed, "Zq7", "Xw9", "Lp3", "Rt5"].join("");

describe("redactText keeps ordinary content as it was", () => {
  it("leaves file positions, stack frames, usage counts and prose untouched", () => {
    const unchanged = [
      "src/auth/tokenStore.ts:42",
      "    at TokenStore.refresh (/app/src/auth/tokenStore.ts:42:13)",
      "    at refreshToken (node:internal/process/task_queues:90:21)",
      "Token-Verbrauch: 1.234",
      "Cookies: 3 gesetzt",
      `{"output_tokens":"128","input_tokens":12,"tokenizer":"cl100k","totalTokens":140}`,
      `{"sessionKey":"demo:sess-1","harnessSessionKey":"neon:discord:main"}`,
      "Der Token ist abgelaufen"
    ];
    for (const text of unchanged) {
      assert.equal(redactText(text), text);
    }
  });

  it("round-trips a Gmail preview list unchanged", () => {
    const previews = [
      { id: "m1", from: "shop@example.org", snippet: "Ihre Bestellung ist unterwegs, Token-Verbrauch 1.234", unread: true },
      { id: "m2", from: "team@example.org", snippet: "Zweite Mail, Termin am Montag", unread: false },
      { id: "m3", from: "bank@example.org", snippet: "Kontoauszug bereit", unread: true }
    ];
    for (const json of [JSON.stringify(previews), JSON.stringify(previews, null, 2)]) {
      assert.equal(redactText(json), json);
      assert.deepEqual(JSON.parse(redactText(json)), previews);
    }
  });

  // The seeded corpus mixes credential keys, header fragments, quotes, escapes
  // and line breaks into JSON documents. The previous redactText breaks 2 690 of
  // these 5 000 documents (measured on 2026-11-08); the bounded rules and the
  // header rule must not break more.
  it("breaks no more JSON documents than the base rules did (seeded fuzz)", () => {
    const random = seededRandom(20261108);
    let broken = 0;
    for (let index = 0; index < 5_000; index += 1) {
      const doc = fuzzObject(random, 0);
      const json = index % 2 === 0 ? JSON.stringify(doc) : JSON.stringify(doc, null, 2);
      try {
        assert.deepEqual(jsonShape(JSON.parse(redactText(json))), jsonShape(doc));
      } catch {
        broken += 1;
      }
    }
    assert.ok(broken <= 2_690, `broken JSON documents: ${broken}`);
  });
});

describe("Authorization headers of any scheme and length", () => {
  it("redacts Basic, short Bearer and custom schemes and keeps the scheme word", () => {
    const basic = Buffer.from(`operator:${value("pw")}`).toString("base64");
    assert.equal(redactText(`Authorization: Basic ${basic}`), "Authorization: Basic [REDACTED]");
    assert.equal(redactText("Authorization: Bearer abc"), "Authorization: Bearer [REDACTED]");
    assert.equal(redactText(`Proxy-Authorization: Token ${value("pt")}`), "Proxy-Authorization: Token [REDACTED]");
    assert.equal(redactText(`authorization=${value("ka")}`), "authorization=[REDACTED]");
  });

  it("redacts a 10 KB credential whole and stays inside a JSON string", () => {
    const long = value("lv").repeat(600).slice(0, 10_240);
    assert.equal(redactText(`Authorization: Bearer ${long} next`), "Authorization: Bearer [REDACTED] next");
    assert.equal(redactText(`API_TOKEN=${long} next`), "API_TOKEN=[REDACTED] next");
    assert.equal(redactText(`postgres://neon:${long}@db.local/neon`), "postgres://[REDACTED]@db.local/neon");

    const json = JSON.stringify({ header: `Authorization: Basic ${value("js")}\"tail`, n: 1 });
    assert.deepEqual(JSON.parse(redactText(json)), { header: "Authorization: Basic [REDACTED]\"tail", n: 1 });
  });
});

describe("Authorization headers with odd spacing and schemes", () => {
  it("never leaves the credential behind a scheme word", () => {
    const secret = value("as");
    const wide = " ".repeat(30);
    assert.equal(redactText(`Authorization:${wide}Basic${wide}${secret}`), `Authorization:${wide}Basic${wide}[REDACTED]`);
    assert.equal(redactText(`Authorization: ${"Custom".repeat(10)} ${secret}`), "Authorization: [REDACTED]");
    assert.equal(redactText(`Authorization: weird-scheme ${secret}`), "Authorization: [REDACTED]");
    assert.equal(redactText(`Authorization: Basic`), "Authorization: [REDACTED]");
    assert.equal(redactText(`Authorization:\n${secret}`), "Authorization:\n[REDACTED]");
    assert.equal(redactText(`Authorization: weird-scheme ${secret}, next`), "Authorization: [REDACTED], next");
  });

  it("keeps only registered scheme words and never pairs a scheme across a line break", () => {
    const secret = value("rs");
    const schemes = ["Basic", "Bearer", "Digest", "Token", "Negotiate", "NTLM", "HOBA", "Mutual", "AWS4-HMAC-SHA256", "ApiKey", "DPoP", "OAuth", "bearer"];
    for (const scheme of schemes) {
      assert.equal(redactText(`Authorization: ${scheme}\t ${secret}`), `Authorization: ${scheme}\t [REDACTED]`, scheme);
    }

    // A first word that is no scheme is the credential itself.
    assert.equal(redactText(`Authorization: ${secret} naechstes`), "Authorization: [REDACTED]");
    assert.equal(redactText(`Authorization: geheimeswort naechstes`), "Authorization: [REDACTED]");
    // A scheme word at the end of a line does not reach into the next one.
    assert.equal(redactText("Authorization: Bearer\nnaechste Zeile"), "Authorization: [REDACTED]\nnaechste Zeile");
  });

  it("redacts a Bearer token on a folded header line", () => {
    const token = value("fh").repeat(3);
    const output = redactText(`Authorization: Bearer\n    ${token}`);
    assert.equal(output, "Authorization: Bearer [REDACTED]");
    assert.ok(!output.includes(token));
  });

  it("redacts quoted Authorization values in JSON, JS and Python and keeps JSON parseable", () => {
    const secret = value("qa");
    const json = JSON.stringify({ Authorization: `Basic ${secret}`, n: 1 });
    assert.deepEqual(JSON.parse(redactText(json)), { Authorization: "Basic [REDACTED]", n: 1 });
    assert.equal(redactText(`{"Authorization": "Bearer ${secret}"}`), `{"Authorization": "Bearer [REDACTED]"}`);
    assert.equal(redactText(`headers: { Authorization: 'Basic ${secret}' }`), "headers: { Authorization: 'Basic [REDACTED]' }");
    assert.equal(redactText(`{'Authorization': 'Bearer ${secret}'}`), "{'Authorization': 'Bearer [REDACTED]'}");

    const escaped = JSON.stringify(JSON.stringify({ Authorization: `Basic ${secret}` }));
    assert.deepEqual(JSON.parse(JSON.parse(redactText(escaped))), { Authorization: "Basic [REDACTED]" });

    // A quoted key with a non-string JSON value is structure, not a credential.
    for (const unchanged of [`{"Authorization":null,"n":963}`, `{"Authorization":963}`, `{"Authorization":["a"]}`, `{"Authorization":{"x":1}}`]) {
      assert.equal(redactText(unchanged), unchanged);
    }
  });
});

describe("JWTs of any length", () => {
  it("redacts long tokens, JWEs and tokens after a hyphen whole", () => {
    const header = `eyJ${"a".repeat(40_000)}`;
    assert.equal(redactText(`id_token ${header}.${"b".repeat(40_000)}.${"c".repeat(40_000)} end`), "id_token [REDACTED_SECRET] end");
    assert.equal(redactText(`jwe eyJ${"h".repeat(20)}.${"k".repeat(20)}.${"i".repeat(20)}.${"c".repeat(20)}.${"t".repeat(20)}`), "jwe [REDACTED_SECRET]");
    assert.equal(redactText(`Token eyJ${"h".repeat(12)}.${"p".repeat(12)}.${"s".repeat(12)}.`), "Token [REDACTED_SECRET].");
    assert.equal(redactText(`x-eyJ${"h".repeat(12)}.${"p".repeat(12)}.${"s".repeat(12)}`), "x-[REDACTED_SECRET]");
    // A token inside a run whose first anchor is too short still counts.
    assert.equal(
      redactText(`eyJ${"a".repeat(12)}.x.eyJ${"b".repeat(12)}.${"c".repeat(12)}.${"d".repeat(12)}`),
      `eyJ${"a".repeat(12)}.x.[REDACTED_SECRET]`
    );
  });

  it("redacts Discord bot tokens and URL credentials whatever the segment or scheme length", () => {
    const id = `MT${"A".repeat(60)}`;
    assert.equal(redactText(`bot ${id}.${"t".repeat(20)}.${"h".repeat(200)} end`), "bot [REDACTED_SECRET] end");
    assert.equal(
      redactText(`${"x".repeat(60)}postgres://neon:${value("up")}@db.local/neon`),
      `${"x".repeat(60)}postgres://[REDACTED]@db.local/neon`
    );
  });

  it("redacts a JWE with an empty key segment (alg dir)", () => {
    const jwe = `eyJ${"h".repeat(30)}..${"i".repeat(16)}.${value("ct").repeat(4)}.${"t".repeat(22)}`;
    assert.equal(redactText(`cookie value ${jwe}`), "cookie value [REDACTED_SECRET]");
    assert.equal(redactText(`session ${jwe}.`), "session [REDACTED_SECRET].");
    // Two segments after the empty one are required.
    const short = `eyJ${"h".repeat(30)}..${"i".repeat(16)}`;
    assert.equal(redactText(short), short);
  });

  it("leaves short or two-segment eyJ text alone", () => {
    const unchanged = ["eyJhbGc", `eyJ${"a".repeat(12)}.${"b".repeat(12)}`, `eyJ${"a".repeat(5)}.${"b".repeat(12)}.${"c".repeat(12)}`, "eyJ-eyJ-eyJ"];
    for (const text of unchanged) {
      assert.equal(redactText(text), text);
    }
  });
});

describe("KEY=VALUE keeps its reach", () => {
  it("matches keys of any length and padding, as the unbounded rule did", () => {
    const secret = value("kv");
    const prefix = "A".repeat(300);
    assert.equal(redactText(`${prefix}_PASSWORD=${secret}`), `${prefix}_PASSWORD=[REDACTED]`);
    assert.equal(redactText(`MY_TOKEN${"B".repeat(300)}: ${secret}`), `MY_TOKEN${"B".repeat(300)}: [REDACTED]`);
    assert.equal(redactText(`PASSWORD${" ".repeat(40)}=${" ".repeat(40)}${secret}`), `PASSWORD${" ".repeat(40)}=${" ".repeat(40)}[REDACTED]`);
    assert.equal(redactText(`url:https://h?api_key=${secret}`), "url:https://h?api_key=[REDACTED]");
  });
});

describe("bounded rules stay linear on hostile input", () => {
  it("handles runs that made the unbounded rules backtrack within budget", () => {
    const inputs = [
      "MA-".repeat(350_000),
      `MT${"a".repeat(25)}.`.repeat(40_000),
      `${"a+".repeat(500_000)}://u:p@h`,
      `${"1+".repeat(500_000)}://u:p@h`,
      "a://".repeat(250_000),
      `x://a:${"b".repeat(1_000_000)}`,
      "eyJ-".repeat(262_144),
      `eyJ${"a".repeat(20)}.${"b".repeat(1_000_000)}`,
      `eyJ${"a".repeat(10)}.`.repeat(80_000),
      `${"eyJ".repeat(300_000)}.x`,
      `eyJ${"a".repeat(12)}.x.`.repeat(60_000),
      "API_KEY".repeat(30_000),
      "TOKEN".repeat(200_000),
      `${"TOKEN".repeat(200_000)}=v`,
      "A".repeat(1_000_000),
      `${"TOKEN ".repeat(150_000)}`,
      `${"TOKEN=".repeat(150_000)}`,
      `TOKEN${" ".repeat(300_000)}:${" ".repeat(300_000)}`,
      `${"K".repeat(300_000)}_TOKEN=v`,
      `PASSWORD${" ".repeat(100_000)}:`,
      `x://${"u".repeat(150_000)}:${"p".repeat(150_000)}`,
      `${"a+".repeat(150_000)}://u:p@h`,
      `password=${"v".repeat(300_000)}`,
      `Authorization: Bearer ${"t".repeat(300_000)}`,
      "Authorization: ".repeat(60_000),
      `Authorization:${" ".repeat(100_000)}x`,
      `Authorization: ${"a".repeat(1_000_000)}`,
      `Authorization: Basic${" ".repeat(1_000_000)}`,
      `Authorization:${" ".repeat(1_000)},`.repeat(500),
      "Authorization:,".repeat(70_000)
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactText(input);
      assert.ok(performance.now() - started < 2_000, `slow redaction for input starting ${input.slice(0, 12)}`);
    }
  });
});

// Deterministic generator for the JSON round-trip fuzz.
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const fuzzKeys = [
  "token", "apiKey", "api_key", "x-api-key", "password", "client_secret", "refresh_token", "Cookie", "cookie",
  "Set-Cookie", "session", "sessionKey", "output_tokens", "tokenizer", "note", "snippet", "Authorization", "auth.token",
  "DB_PASSWORD"
];
const fuzzFragments = [
  `Cookie: sid=${value("f1")}; theme=dark`, `cookie=${value("f2")}`, `token=${value("f3")}`, `api-key: '${value("f4")}'`,
  `password="${value("f5")}"`, `DB_PASSWORD=pa"${value("f6")}`, "x-api-key=a;b", `Bearer ${value("f7").repeat(3)}`,
  `https://user:${value("f8")}@host.example/p`, "src/auth/tokenStore.ts:42", "Token-Verbrauch: 1.234", "Cookies: 3 gesetzt",
  "\\", "\"", "'", "`", "\n", "\t", "ä ö ü", "op://vault/item/field", `Authorization: Basic ${value("f9")}`,
  `session=${value("fa")}`, `{"apiKey":"${value("fb")}"}`, `token='${value("fc")}`, "Set-Cookie: a=b", ":", "=", ",", ";",
  "&", " ", "x", "12", "true", "TOKEN: ", "secret=\\\"q\\\"", "{", "}", "]"
];

function fuzzValue(random: () => number, depth: number): unknown {
  const roll = random();
  if (roll < 0.08) return Math.round(random() * 1000);
  if (roll < 0.12) return random() < 0.5;
  if (roll < 0.14) return null;
  if (depth < 2 && roll < 0.24) return fuzzObject(random, depth + 1);
  if (depth < 2 && roll < 0.3) return Array.from({ length: 1 + Math.floor(random() * 3) }, () => fuzzValue(random, depth + 1));
  return Array.from({ length: 1 + Math.floor(random() * 6) }, () => fuzzFragments[Math.floor(random() * fuzzFragments.length)]).join("");
}

function fuzzObject(random: () => number, depth: number): Record<string, unknown> {
  const object: Record<string, unknown> = {};
  const count = 1 + Math.floor(random() * 5);
  for (let index = 0; index < count; index += 1) {
    const key = fuzzKeys[Math.floor(random() * fuzzKeys.length)] ?? "note";
    object[random() < 0.7 ? key : `${key}${index}`] = fuzzValue(random, depth);
  }
  return object;
}

// Keys and value kinds, not values: redaction may change strings, never structure.
function jsonShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonShape);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonShape(entry)]));
  }
  return value === null ? "null" : typeof value;
}
