// Behavioral tests for `@sokami/desktop-remote` pairing code matching, stale rejection, and locale parity.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RemoteStatus } from "@sokami/host-remote/protocol";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createRemoteViewStore } from "./store.ts";

function makeStatus(activePairingCode: RemoteStatus["activePairingCode"]): RemoteStatus {
  return {
    running: true,
    enabled: true,
    bind: "lan",
    port: 17321,
    tls: false,
    urls: ["http://127.0.0.1:17321"],
    activePairingCode,
  } as unknown as RemoteStatus;
}

describe("@sokami/desktop-remote", () => {
  it("retains matching issued pairing code, rejects stale code responses, and clears expired codes", () => {
    const store = createRemoteViewStore();
    const status1 = makeStatus({ hint: "A•••-••••", expiresAt: 5000 });
    store.setStatus(status1);
    store.setIssuedCode({ code: "ABCD-EFGH", expiresAt: 5000, createdAt: 1000 } as never);
    assert.equal(store.get().issuedCode?.code, "ABCD-EFGH");

    // Stale response for an older mismatched code must NOT overwrite active pairing code.
    store.setStatus(makeStatus({ hint: "Z•••-••••", expiresAt: 9000 }));
    assert.equal(store.get().issuedCode, null);
    store.setIssuedCode({ code: "ABCD-EFGH", expiresAt: 5000, createdAt: 1000 } as never);
    assert.equal(store.get().issuedCode, null);

    // Matching code is accepted and cleared once expired.
    store.setIssuedCode({ code: "ZZZZ-1234", expiresAt: 9000, createdAt: 6000 } as never);
    assert.equal(store.get().issuedCode?.code, "ZZZZ-1234");
    store.clearExpiredCode(8999);
    assert.equal(store.get().issuedCode?.code, "ZZZZ-1234");
    store.clearExpiredCode(9000);
    assert.equal(store.get().issuedCode, null);
  });

  it("maintains strict zh-CN / en-US key parity", () => {
    assert.deepEqual(Object.keys(zhCN).sort(), Object.keys(enUS).sort());
  });
});
