import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatCompactAxTree,
  isAllowedBrowserRequest,
  isBlockedMetadataHost,
  isBlockedMetadataIp,
  normalizeBrowserInput,
  sanitizeDisplayUrl,
  validateBrowserUrl,
} from "./browser-url.ts";

describe("browser-url security validation", () => {
  it("normalizes localhost, IPv4, and bare domains cleanly while preserving explicit schemes", () => {
    assert.equal(normalizeBrowserInput(""), "about:blank");
    assert.equal(normalizeBrowserInput("  about:blank "), "about:blank");
    assert.equal(normalizeBrowserInput("localhost:5173/app"), "http://localhost:5173/app");
    assert.equal(normalizeBrowserInput("127.0.0.1:3000"), "http://127.0.0.1:3000");
    assert.equal(normalizeBrowserInput("[::1]:8080/test"), "http://[::1]:8080/test");
    assert.equal(normalizeBrowserInput("api.localhost:4000"), "http://api.localhost:4000");
    assert.equal(normalizeBrowserInput("192.168.1.10:3000/admin"), "http://192.168.1.10:3000/admin");
    assert.equal(normalizeBrowserInput("example.com:8443/api"), "https://example.com:8443/api");
    assert.equal(normalizeBrowserInput("example.com/docs"), "https://example.com/docs");
    assert.equal(normalizeBrowserInput("file:///C:/Windows/win.ini"), "file:///C:/Windows/win.ini");
    assert.equal(normalizeBrowserInput("sokami://app/index.html"), "sokami://app/index.html");
  });

  it("allows http/https (including local dev servers) and about:blank", () => {
    assert.equal(validateBrowserUrl("about:blank").ok, true);
    assert.equal(validateBrowserUrl("http://localhost:5173").ok, true);
    assert.equal(validateBrowserUrl("http://127.0.0.1:8080/hello?a=1").ok, true);
    assert.equal(validateBrowserUrl("http://[::1]:3000").ok, true);
    assert.equal(validateBrowserUrl("https://example.com/path").ok, true);
  });

  it("blocks dangerous protocols, control chars, and embedded credentials", () => {
    for (const url of [
      "file:///C:/Users/test/.sokami/sokami.db",
      "sokami://app/index.html",
      "sokami://app/plugins/demo/rev-1/desktop.mjs",
      "sokami-artifact://sandbox/abc.html",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://example.com/123",
      "chrome://settings",
      "devtools://devtools/bundled/inspector.html",
      "vbscript:msgbox(1)",
      "about:srcdoc",
      "ftp://example.com/file",
    ]) {
      const res = validateBrowserUrl(url);
      assert.equal(res.ok, false, `Expected ${url} to be blocked`);
      if (!res.ok) assert.equal(res.code, "protocol");
    }

    assert.equal(validateBrowserUrl("https://example.com/\tbad").ok, false);
    const cred = validateBrowserUrl("https://user:pass@example.com/");
    assert.equal(cred.ok, false);
    if (!cred.ok) assert.equal(cred.code, "credentials");
    assert.equal(sanitizeDisplayUrl("https://alice:secret@example.com/path"), "https://example.com/path");
  });

  it("blocks cloud metadata IPv4, IPv6 transition prefixes, Azure WireServer, unbracketed IPv6, and malformed IPv6", () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.170.2/v2/credentials",
      "http://168.63.129.16/machine/?comp=goalstate",
      "http://0xa9fea9fe/latest/meta-data/",
      "http://2852039166/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://192.0.0.192/opc/v2/instance/",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:0:169.254.169.254]/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://[::ffff:100.100.100.200]/",
      "http://[64:ff9b::169.254.169.254]/",
      "http://[64:ff9b:1::169.254.169.254]/",
      "http://[2002:a9fe:a9fe::1]/",
      "http://[2001:0:4136:e378:8000:63bf:5601:5601]/",
      "http://[2001:db8::5efe:169.254.169.254]/",
      "http://[fe80::1]/",
      "http://[fec0::1]/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[fd00:ec2::253]/dns",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://metadata.google.internal./computeMetadata/v1/",
      "http://sub.metadata.google.internal/",
      "http://metadata.goog/",
      "http://sub.metadata.goog/",
      "http://instance-data.ec2.internal/",
    ]) {
      const res = validateBrowserUrl(url);
      assert.equal(res.ok, false, `Expected metadata URL ${url} to be blocked`);
      if (!res.ok) assert.equal(res.code, "metadata", `Wrong code for ${url}: ${res.code}`);
    }
    assert.equal(isBlockedMetadataIp("fe80::1"), true);
    assert.equal(isBlockedMetadataIp("fd00:ec2::254"), true);
    assert.equal(isBlockedMetadataIp("fe80::1%eth0"), true);
    assert.equal(isBlockedMetadataIp("[not-valid-ipv6]"), true);
    assert.equal(isBlockedMetadataHost("127.0.0.1"), false);
    assert.equal(isBlockedMetadataHost("192.168.1.10"), false);
    assert.equal(isBlockedMetadataHost("example.com"), false);
  });

  it("filters subresource requests strictly (disallows data: frames/scripts, metadata blobs, credentials)", () => {
    assert.equal(isAllowedBrowserRequest("ws://localhost:5173/", "webSocket"), true);
    assert.equal(isAllowedBrowserRequest("wss://example.com/socket", "webSocket"), true);
    assert.equal(isAllowedBrowserRequest("ws://169.254.169.254/", "webSocket"), false);
    assert.equal(isAllowedBrowserRequest("https://user:pass@example.com/a.js", "script"), false);
    assert.equal(isAllowedBrowserRequest("data:image/png;base64,abc", "image"), true);
    assert.equal(isAllowedBrowserRequest("data:text/html,hi", "mainFrame"), false);
    assert.equal(isAllowedBrowserRequest("data:text/html,hi", "subFrame"), false);
    assert.equal(isAllowedBrowserRequest("data:text/javascript,alert(1)", "script"), false);
    assert.equal(isAllowedBrowserRequest("data:application/x-shockwave-flash,x", "object"), false);
    assert.equal(isAllowedBrowserRequest("blob:http://localhost:5173/abc", "script"), true);
    assert.equal(isAllowedBrowserRequest("blob:http://169.254.169.254/abc", "xhr"), false);
    assert.equal(isAllowedBrowserRequest("blob:http://user:pass@example.com/abc", "xhr"), false);
    assert.equal(isAllowedBrowserRequest("blob:sokami://app/abc", "script"), false);
    assert.equal(isAllowedBrowserRequest("sokami://app/index.html", "xhr"), false);
    assert.equal(isAllowedBrowserRequest("file:///C:/Windows/win.ini", "image"), false);
  });

  it("formats compact AX trees with recursive protected value redaction", () => {
    const out = formatCompactAxTree(
      [
        { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Login" }, childIds: ["2", "3", "4"] },
        { nodeId: "2", role: { value: "generic" }, ignored: true, childIds: ["5"] },
        {
          nodeId: "3",
          role: { value: "textbox" },
          name: { value: "Password" },
          value: { value: "super-secret" },
          properties: [{ name: "protected", value: { value: true } }],
          childIds: ["6"],
        },
        {
          nodeId: "4",
          role: { value: "button" },
          name: { value: "Sign in" },
          properties: [{ name: "focused", value: { value: true } }],
        },
        {
          nodeId: "5",
          role: { value: "heading" },
          name: { value: "Welcome" },
          properties: [{ name: "level", value: { value: 1 } }],
        },
        { nodeId: "6", role: { value: "StaticText" }, name: { value: "super-secret-child" } },
      ],
      { maxNodes: 20, maxDepth: 6 },
    );
    assert.equal(out.truncated, false);
    assert.ok(out.text.includes('[RootWebArea] "Login"'));
    assert.ok(out.text.includes('[heading] "Welcome" (level=1)'));
    assert.ok(out.text.includes('[textbox] "Password" value="[redacted]"'));
    assert.ok(!out.text.includes("super-secret"));
    assert.ok(out.text.includes('[StaticText] "[redacted]"'));
    assert.ok(out.text.includes('[button] "Sign in" (focused)'));
  });
});
