import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranslator } from "../i18n.ts";
import { formatModelErrorKey } from "./model-error.ts";

test("F-P1-89: formatModelErrorKey maps known model codes to localized zh-CN and en-US copy", () => {
  const tZh = createTranslator("zh-CN");
  const tEn = createTranslator("en-US");

  const knownCodes = [
    "model.unauthorized",
    "model.forbidden",
    "model.rate_limited",
    "model.quota_exceeded",
    "model.context_overflow",
    "model.network",
    "model.timeout",
    "model.server_error",
    "model.invalid_request",
    "model.not_found",
  ];
  for (const code of knownCodes) {
    const key = formatModelErrorKey(code);
    assert.notEqual(key, "chat.modelError.generic", `expected dedicated key for ${code}`);
    assert.ok(tZh(key).length > 0);
    assert.ok(tEn(key).length > 0);
  }
  assert.equal(formatModelErrorKey("model.unknown_xyz"), "chat.modelError.generic");
});
