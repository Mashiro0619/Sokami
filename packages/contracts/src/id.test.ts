// Tests for ID generation and validation.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isId, newId } from "./id.ts";

const T0 = 1_763_000_000_000;

test("newId returns the prefix, an underscore and 26 lowercase ULID characters", () => {
  const id = newId("ses", T0 + 10_000);
  assert.match(id, /^ses_[0-7][0-9a-hjkmnp-tv-z]{25}$/);
  assert.equal(id.length, 30);
  assert.ok(isId("ses", id));
});

test("the first ten characters encode the millisecond timestamp", () => {
  const id = newId("ses", T0 + 20_000);
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  let time = 0;
  for (const char of id.slice(4, 14)) {
    time = time * 32 + alphabet.indexOf(char);
  }
  assert.equal(time, T0 + 20_000);
});

test("isId accepts the documented example", () => {
  assert.ok(isId("ses", "ses_01jd3k8z5vq4w7r9t2y6n8b0ca"));
});

test("isId rejects another prefix, uppercase, foreign letters, a first character above 7 and wrong lengths", () => {
  const valid = "ses_01jd3k8z5vq4w7r9t2y6n8b0ca";
  assert.equal(isId("trn", valid), false);
  assert.equal(isId("ses", "ses_01JD3K8Z5VQ4W7R9T2Y6N8B0CA"), false);
  for (const letter of ["i", "l", "o", "u"]) {
    assert.equal(isId("ses", `ses_01jd3k8z5vq4w7r9t2y6n8b0c${letter}`), false);
  }
  assert.equal(isId("ses", "ses_81jd3k8z5vq4w7r9t2y6n8b0ca"), false);
  assert.equal(isId("ses", valid.slice(0, -1)), false);
  assert.equal(isId("ses", `${valid}0`), false);
  assert.equal(isId("ses", 42), false);
  assert.equal(isId("ses", undefined), false);
});

test("2000 IDs within one millisecond are strictly increasing and unique", () => {
  const ids = Array.from({ length: 2000 }, () => newId("itm", T0 + 30_000));
  for (let i = 1; i < ids.length; i++) {
    assert.ok(String(ids[i - 1]) < String(ids[i]));
  }
  assert.equal(new Set(ids).size, ids.length);
});

test("IDs keep increasing when the clock goes backwards", () => {
  const first = newId("itm", T0 + 40_000);
  const second = newId("itm", T0 + 40_001);
  const afterRollback = newId("itm", T0);
  assert.ok(first < second);
  assert.ok(second < afterRollback);
});

test("newId rejects timestamps outside 48 bits", () => {
  assert.throws(() => newId("ses", -1), RangeError);
  assert.throws(() => newId("ses", 2 ** 48), RangeError);
  assert.throws(() => newId("ses", 1.5), RangeError);
});

test("all Stage 1 object prefixes generate valid branded IDs", () => {
  for (const prefix of ["res", "apr", "prl", "que", "job", "clr"] as const) {
    const id = newId(prefix, T0 + 50_000);
    assert.ok(isId(prefix, id), `expected valid ${prefix} id: ${id}`);
    assert.equal(isId("ses", id), false);
  }
});
