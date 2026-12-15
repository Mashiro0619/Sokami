// Tests for redaction: one positive and one negative case per rule, plus the size limits.

import assert from "node:assert/strict";
import { test } from "node:test";
import { REDACTED, redact, redactText } from "./redact.ts";
import { isSokamiError, SokamiError } from "./sokami-error.ts";

const KEY = "gw-3f9a7c1e5b2d4f60";

test("fields are redacted by name, ignoring case, dashes and underscores", () => {
  const input = {
    Authorization: "v",
    "Proxy-Authorization": "v",
    cookie: "v",
    "Set-Cookie": "v",
    "x-api-key": "v",
    apiKey: "v",
    access_token: "v",
    refreshToken: "v",
    clientSecret: "v",
    secretKey: "v",
    privateKey: "v",
    accessKey: "v",
    password: "v",
    passwd: "v",
  };
  const output = redact(input) as Record<string, unknown>;
  for (const name of Object.keys(input)) {
    assert.equal(output[name], REDACTED, name);
  }
});

test("fields that only look similar are kept", () => {
  const input = {
    key: "view.theme.mode",
    keyHint: "…f60",
    sessionKey: "ses",
    monkey: "m",
    inputTokens: 12,
    maxTokens: 100,
    accept: "text/event-stream",
  };
  assert.deepEqual(redact(input), input);
});

test("null and undefined values of secret fields are kept", () => {
  assert.deepEqual(redact({ apiKey: null, token: undefined }), { apiKey: null, token: undefined });
});

test("Bearer tokens are redacted by shape; short ones are kept", () => {
  assert.equal(redact("Authorization: Bearer abcdefghijklmnopqrstuvwxyz"), `Authorization: Bearer ${REDACTED}`);
  assert.equal(redact("Bearer short"), "Bearer short");
});

test("sk- keys are redacted by shape; short ones are kept", () => {
  assert.equal(redact("invalid key sk-abcdefghijklmnopqrstuvwx given"), `invalid key ${REDACTED} given`);
  assert.equal(redact("the sk-short one"), "the sk-short one");
});

test("URL query parameters that carry keys are redacted; others are kept", () => {
  assert.equal(
    redact("https://api.example.com/v1/models?key=AIzaSyA-1234567890&alt=sse"),
    `https://api.example.com/v1/models?key=${REDACTED}&alt=sse`,
  );
  assert.equal(
    redact("https://example.com/?page=2&access_token=abc"),
    `https://example.com/?page=2&access_token=${REDACTED}`,
  );
  assert.equal(redact("https://example.com/?page=2&sort=asc"), "https://example.com/?page=2&sort=asc");
});

test("assignments of secret-looking names are redacted; short values are kept", () => {
  assert.equal(redact("token: 0123456789abcdef"), `token: ${REDACTED}`);
  assert.equal(redact("api_key=0123456789abcdef"), `api_key=${REDACTED}`);
  assert.equal(redact("password = hunter2hunter2"), `password = ${REDACTED}`);
  assert.equal(redact("token: abc"), "token: abc");
});

test("explicit secrets are replaced wherever they appear", () => {
  const output = redact({ header: `prefix ${KEY} suffix`, list: [KEY] }, { secrets: [KEY] });
  assert.deepEqual(output, { header: `prefix ${REDACTED} suffix`, list: [REDACTED] });
});

test("explicit secrets shorter than 8 characters are ignored", () => {
  assert.equal(redact("ollama runs a short word", { secrets: ["ollama", "short"] }), "ollama runs a short word");
});

test("an Error becomes a plain object with redacted strings", () => {
  const cause = new Error(`upstream rejected ${KEY}`);
  const error = new SokamiError("model.unauthorized", `bad key ${KEY}`, {
    details: { header: `Bearer ${"x".repeat(20)}` },
    cause,
  });
  const output = redact(error, { secrets: [KEY] }) as Record<string, unknown>;
  assert.equal(output.name, "SokamiError");
  assert.equal(output.code, "model.unauthorized");
  assert.equal(output.message, `bad key ${REDACTED}`);
  assert.deepEqual(output.details, { header: `Bearer ${REDACTED}` });
  assert.equal(typeof output.stack, "string");
  assert.equal((output.cause as Record<string, unknown>).message, `upstream rejected ${REDACTED}`);
  assert.equal(JSON.stringify(output).includes(KEY), false);
});

test("a plain Error has no code or details", () => {
  const output = redact(new TypeError("boom")) as Record<string, unknown>;
  assert.equal(output.name, "TypeError");
  assert.equal(output.message, "boom");
  assert.equal("code" in output, false);
  assert.equal("details" in output, false);
});

test("numbers, booleans and null are kept; bigint becomes a decimal string", () => {
  assert.deepEqual(redact({ count: 3, ok: true, none: null, big: 12345678901234567890n }), {
    count: 3,
    ok: true,
    none: null,
    big: "12345678901234567890",
  });
});

test("the input is not mutated", () => {
  const input = {
    headers: { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz" },
    list: ["sk-abcdefghijklmnopqrstuvwx"],
  };
  const snapshot = structuredClone(input);
  redact(input);
  assert.deepEqual(input, snapshot);
});

test("nesting deeper than 8 levels is replaced", () => {
  let deep: unknown = "leaf";
  for (let i = 0; i < 12; i++) {
    deep = { child: deep };
  }
  const json = JSON.stringify(redact(deep));
  assert.equal(json.includes("[Truncated]"), true);
  assert.equal(json.includes("leaf"), false);

  let shallow: unknown = "leaf";
  for (let i = 0; i < 8; i++) {
    shallow = { child: shallow };
  }
  assert.equal(JSON.stringify(redact(shallow)).includes("leaf"), true);
});

test("strings longer than 16384 characters are cut and end with an ellipsis", () => {
  const output = redact("x".repeat(20_000)) as string;
  assert.equal(output.length, 16_385);
  assert.equal(output.endsWith("…"), true);
  assert.equal(redact("x".repeat(16_384)), "x".repeat(16_384));
});

test("the cut never splits a surrogate pair", () => {
  const output = redact(`${"x".repeat(16_383)}😀tail`) as string;
  assert.equal(output, `${"x".repeat(16_383)}…`);
});

test("a secret that straddles the length limit is redacted, not cut into a readable prefix", () => {
  const key = `sk-${"a1B2c3D4e5".repeat(4)}`;
  // Fifteen characters of the key fall before the limit: too few for the shape rule on their own.
  const byShape = redact(`${"x".repeat(16_384 - 16)} ${key} tail`);
  assert.equal(String(byShape).includes("sk-a1B2"), false);
  const secret = "plain-secret-value-0123456789";
  const byValue = redact(`${"x".repeat(16_384 - 12)}${secret} tail`, { secrets: [secret] });
  assert.equal(String(byValue).includes("plain-secret"), false);
  assert.equal(String(byValue).length <= 16_385, true);
});

test("URL userinfo and Gemini API keys are redacted by shape without touching normal URLs", () => {
  assert.equal(
    redact("connect via http://alice:hunter2@proxy.internal:8080/path"),
    `connect via http://${REDACTED}@proxy.internal:8080/path`,
  );
  assert.equal(redact("socks5h://user:p%40ss@127.0.0.1:1080 failed"), `socks5h://${REDACTED}@127.0.0.1:1080 failed`);
  assert.equal(
    redact("https://api.example.com:8443/packages/@scope/pkg"),
    "https://api.example.com:8443/packages/@scope/pkg",
  );
  const geminiKey = "AIzaSyA1234567890abcdefghijklmnopqrstuv";
  assert.equal(redact(`bad key ${geminiKey} rejected`), `bad key ${REDACTED} rejected`);
  assert.equal(redact("short AIzaShort kept"), "short AIzaShort kept");
});

test("isSokamiError recognizes SokamiError instances and cross-realm branded objects", () => {
  const real = new SokamiError("model.unauthorized", "bad key");
  assert.equal(isSokamiError(real), true);
  assert.equal(isSokamiError(new Error("plain")), false);
  assert.equal(isSokamiError(null), false);

  const foreign = Object.assign(new Error("cross realm"), {
    [Symbol.for("sokami.error")]: true,
    code: "storage.busy",
    details: { table: "x" },
  });
  assert.equal(isSokamiError(foreign), true);
  const redacted = redact(foreign) as Record<string, unknown>;
  assert.equal(redacted.code, "storage.busy");
  assert.deepEqual(redacted.details, { table: "x" });
});

test("redactText covers cloud/VCS/payment/DB/IM secret shapes without truncating long text by default", () => {
  const samples = [
    "ghp_1234567890abcdef1234567890abcdef1234",
    "github_pat_11ABCDEF0123456789_abcdefghijklmnopqrstuvwxyz0123456789",
    "AKIAIOSFODNN7EXAMPLE",
    "xoxb-123456789012-123456789012-AbCdEfGhIjKlMnOpQrStUvWx",
    "sk_live_51AbCdEfGhIjKlMnOpQrStUvWxYz",
    "rk_live_51AbCdEfGhIjKlMnOpQrStUvWxYz",
    "glpat-AbCdEfGhIjKlMnOpQrSt12",
    "npm_AbCdEfGhIjKlMnOpQrStUvWxYz1234567890",
    "hf_AbCdEfGhIjKlMnOpQrStUvWxYz1234567890",
    "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
    "postgresql://admin:SuperSecretPass!2026@db.internal:5432/prod",
    "mongodb+srv://appuser:MyPass123!@cluster0.example.net/db",
    "redis://:RedisSecret99@127.0.0.1:6379/0",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----",
  ];
  const longProse = `${"Durable architecture note. ".repeat(800)}\n${samples.join("\n")}\nAWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\nTail marker.`;
  assert.ok(longProse.length > 20_000);

  const out = redactText(longProse);
  assert.ok(out.length > 18_000, "redactText should not truncate long Markdown by default");
  assert.ok(out.endsWith("Tail marker."));
  assert.equal(out.includes("ghp_"), false);
  assert.equal(out.includes("github_pat_"), false);
  assert.equal(out.includes("AKIAIOSFODNN7EXAMPLE"), false);
  assert.equal(out.includes("xoxb-"), false);
  assert.equal(out.includes("sk_live_"), false);
  assert.equal(out.includes("rk_live_"), false);
  assert.equal(out.includes("glpat-"), false);
  assert.equal(out.includes("npm_"), false);
  assert.equal(out.includes("hf_"), false);
  assert.equal(out.includes("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"), false);
  assert.equal(out.includes("SuperSecretPass!2026"), false);
  assert.equal(out.includes("MyPass123!"), false);
  assert.equal(out.includes("RedisSecret99"), false);
  assert.equal(out.includes("MIIEpAIBAAKCAQEA1234567890"), false);
  assert.equal(out.includes("wJalrXUtnFEMI"), false);
  assert.ok(out.includes(`postgresql://${REDACTED}@db.internal:5432/prod`));
  assert.ok(out.includes(`mongodb+srv://${REDACTED}@cluster0.example.net/db`));
  assert.ok(out.includes(`redis://${REDACTED}@127.0.0.1:6379/0`));

  // Benign strings and finite maxLength still behave properly.
  assert.equal(
    redactText("Keep https://api.example.com:8443/packages/@scope/pkg untouched"),
    "Keep https://api.example.com:8443/packages/@scope/pkg untouched",
  );
  const capped = redactText("abcdef😀ghij", { maxLength: 7 });
  assert.equal(capped, "abcdef…");
});
