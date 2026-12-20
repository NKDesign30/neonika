import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { redactText } from "../src/index.js";

// Fixtures are assembled at runtime so no secret-shaped literal sits in the repo.
const alnum = (length: number): string => "aB3dE5gH7jK9mN1pQ2rS4tU6vW8xY0zC".repeat(8).slice(0, length);
const hex = (length: number): string => "0123456789abcdef".repeat(8).slice(0, length);
const digits = (length: number): string => "1234567890".repeat(4).slice(0, length);
// Armour lines are assembled too, so secret scanners do not read the fixtures as keys.
const armour = (edge: "BEGIN" | "END", label: string): string => `-----${edge} ${label}-----`;
const base64Lines = (lines: number): string => Array.from({ length: lines }, () => `${alnum(60)}+/=`).join("\n");

describe("redactText closes the remaining coverage gaps", () => {
  it("masks the value of a key name that looks like a vendor token", () => {
    const secret = `kv${alnum(14)}`;
    const output = redactText(`sk-${alnum(20)}_TOKEN=${secret}`);
    assert.ok(!output.includes(secret), output);
  });

  it("masks URL credentials with an @ in the password or an empty user", () => {
    assert.equal(redactText("postgres://neon:pa@ss@db.internal/neon"), "postgres://[REDACTED]@db.internal/neon");
    assert.equal(redactText("postgres://neon:p#ss?x@db.internal/neon"), "postgres://[REDACTED]@db.internal/neon");
    assert.equal(redactText(`redis://:${alnum(16)}@cache:6379`), "redis://[REDACTED]@cache:6379");
    for (const unchanged of ["https://host:8080/path", "https://user@host/a:b@c", "see https://example.com/docs?a=b@c"]) {
      assert.equal(redactText(unchanged), unchanged);
    }
  });

  it("masks a 16 and a 17 character Bearer token on a folded header line", () => {
    for (const length of [16, 17]) {
      const token = alnum(length);
      const output = redactText(`Authorization: Bearer\n    ${token}`);
      assert.ok(!output.includes(token), output);
      assert.ok(output.startsWith("Authorization: Bearer"), output);
    }
  });

  it("masks every parameter of Digest, AWS4 and OAuth credentials", () => {
    const response = hex(32);
    assert.equal(
      redactText(`Authorization: Digest username="bob", realm="r", nonce="${hex(16)}", response="${response}"`),
      "Authorization: Digest [REDACTED]"
    );
    assert.equal(
      redactText(
        `Authorization: AWS4-HMAC-SHA256 Credential=AKIA${digits(16)}/20261220/eu-central-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=${hex(64)}`
      ),
      "Authorization: AWS4-HMAC-SHA256 [REDACTED]"
    );
    assert.equal(
      redactText(`Authorization: OAuth oauth_token="${alnum(20)}", oauth_signature="${alnum(28)}"\nnext line`),
      "Authorization: OAuth [REDACTED]\nnext line"
    );
  });

  it("keeps a Digest header inside JSON parseable", () => {
    const header = `Digest username="bob", response="${hex(32)}"`;
    assert.deepEqual(JSON.parse(redactText(JSON.stringify({ Authorization: header, n: 1 }))), {
      Authorization: "Digest [REDACTED]",
      n: 1
    });
    assert.deepEqual(JSON.parse(redactText(JSON.stringify({ h: `Authorization: ${header}`, n: 2 }))), {
      h: "Authorization: Digest [REDACTED]",
      n: 2
    });
  });

  it("masks a Telegram bot token inside a Bot API URL", () => {
    const token = `${digits(10)}:AA${alnum(33)}`;
    const output = redactText(`curl https://api.telegram.org/bot${token}/sendMessage`);
    assert.ok(!output.includes(token), output);
  });

  it("masks a private key cut off before its END line", () => {
    const body = base64Lines(4);
    assert.equal(redactText(`key:\n${armour("BEGIN", "PRIVATE KEY")}\n${body}...[truncated] done`), "key:\n[REDACTED_PRIVATE_KEY] done");
    // A token right behind the cut is taken whole, never left half readable.
    const token = `ya29.${alnum(40)}`;
    const output = redactText(`${armour("BEGIN", "PRIVATE KEY")}Bearer ${token}`);
    assert.ok(!output.includes(alnum(40)), output);
  });

  it("masks a PGP private key block", () => {
    const block = `${armour("BEGIN", "PGP PRIVATE KEY BLOCK")}\n\n${base64Lines(3)}\n${armour("END", "PGP PRIVATE KEY BLOCK")}`;
    assert.equal(redactText(`before\n${block}\nafter`), "before\n[REDACTED_PRIVATE_KEY]\nafter");
  });

  it("masks a cut-off key whose lines carry line numbers, indentation, quote marks or JSON quotes", () => {
    const line = (n: number): string => `${alnum(40)}${hex(20)}${n}`;
    const shapes: ReadonlyArray<(n: number) => string> = [
      (n) => `${String(n + 10).padStart(6)}\t${line(n)}`,
      (n) => `    ${line(n)}`,
      (n) => `> ${line(n)}`,
      (n) => `  "${line(n)}",`,
      (n) => `${n + 10}: ${line(n)}`
    ];
    for (const shape of shapes) {
      const input = [`${shape(0).replace(line(0), armour("BEGIN", "PRIVATE KEY"))}`, shape(1), shape(2), shape(3), "", "done here"].join("\n");
      const output = redactText(input);
      for (const n of [1, 2, 3]) {
        assert.ok(!output.includes(line(n)), `${shape(n)} -> ${output}`);
      }
      assert.ok(output.endsWith("\ndone here"), output);
    }
  });

  it("takes a short last base64 line of a cut-off key along", () => {
    const tail = "Zm9vYmFy";
    const output = redactText(`${armour("BEGIN", "PRIVATE KEY")}\n${base64Lines(2)}\n${tail}\n\nnext`);
    assert.ok(!output.includes(tail), output);
    assert.ok(output.endsWith("\nnext"), output);
  });

  it("masks a cut-off PGP key with armour headers and stops at the prose behind it", () => {
    const body = base64Lines(3);
    const input = [
      armour("BEGIN", "PGP PRIVATE KEY BLOCK"),
      "Version: GnuPG v2.4.5",
      "Comment: https://example.com/keys, exported 2026-12-20",
      "",
      body,
      "",
      "The export above was cut off."
    ].join("\n");
    const output = redactText(input);
    assert.ok(!output.includes(alnum(60)), output);
    assert.ok(output.startsWith("[REDACTED_PRIVATE_KEY]"), output);
    assert.ok(output.endsWith("\nThe export above was cut off."), output);
  });

  it("masks Tavily keys with hyphenated bodies", () => {
    const key = `tvly-dev-${alnum(32)}`;
    assert.ok(!redactText(`TAVILY=${key}`).includes(alnum(32)));
    assert.equal(redactText(`key ${key} end`), "key [REDACTED_SECRET] end");
  });

  it("keeps a plain word after Authorization masked (fail-closed by design)", () => {
    assert.equal(redactText("Authorization: geheimeswort naechstes"), "Authorization: [REDACTED]");
  });

  it("stays linear on hostile private key and parameter list input", () => {
    const inputs = [
      `${armour("BEGIN", "PRIVATE KEY")}.`.repeat(40_000),
      `${`${armour("BEGIN", "PRIVATE KEY")}.`.repeat(40_000)}${armour("END", "PRIVATE KEY")}`,
      `${armour("BEGIN", "PRIVATE KEY")}${"-----END CERTIFICATE-----".repeat(40_000)}`,
      "Authorization: Digest a=\"".repeat(40_000),
      `Authorization: Digest ${"a=b, ".repeat(200_000)}`,
      `Authorization: Digest a="${"x".repeat(1_000_000)}`,
      "Authorization: OAuth ".repeat(60_000),
      `${armour("BEGIN", "PRIVATE KEY")}\n${"1".repeat(1_000_000)}!`,
      `${armour("BEGIN", "PRIVATE KEY")}\n${"1 ".repeat(500_000)}!`,
      `${armour("BEGIN", "PRIVATE KEY")}\n${`${"a".repeat(16)}\n`.repeat(60_000)}`,
      `redis://:${"@".repeat(1_000_000)}`,
      `x://${"a:".repeat(300_000)}@`,
      `bot${"1".repeat(1_000_000)}`
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactText(input);
      assert.ok(performance.now() - started < 2_000, `slow redaction for input starting ${input.slice(0, 24)}`);
    }
  });
});
