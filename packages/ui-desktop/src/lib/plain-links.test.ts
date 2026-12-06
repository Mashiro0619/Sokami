import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatSafeDisplayUrl,
  type HastNode,
  isSafeExternalWebUrl,
  MAX_WEB_URL_LENGTH,
  normalizeCitationUrl,
  plainLinks,
} from "./plain-links.ts";

describe("plain-links URL helpers", () => {
  it("isSafeExternalWebUrl rejects credentials, non-http schemes, and URLs over 2048 chars", () => {
    assert.equal(isSafeExternalWebUrl("https://example.com/docs"), true);
    assert.equal(isSafeExternalWebUrl("http://localhost:3000/path?a=1"), true);
    assert.equal(isSafeExternalWebUrl("https://user:pass@example.com/"), false);
    assert.equal(isSafeExternalWebUrl("https://token@example.com/"), false);
    assert.equal(isSafeExternalWebUrl("javascript:alert(1)"), false);
    assert.equal(isSafeExternalWebUrl("file:///C:/Windows/System32"), false);
    assert.equal(isSafeExternalWebUrl(""), false);

    const exact = `https://example.com/${"a".repeat(MAX_WEB_URL_LENGTH - "https://example.com/".length)}`;
    assert.equal(exact.length, MAX_WEB_URL_LENGTH);
    assert.equal(isSafeExternalWebUrl(exact), true);
    assert.equal(isSafeExternalWebUrl(`${exact}a`), false);
  });

  it("normalizeCitationUrl strips hash & www, rejects credentials, and keeps query trailing slashes", () => {
    assert.equal(normalizeCitationUrl("https://www.Example.com/docs///#intro"), "https://example.com/docs");
    assert.equal(normalizeCitationUrl("https://example.com/"), "https://example.com");
    assert.equal(
      normalizeCitationUrl("https://example.com/search/?next=/foo/bar/"),
      "https://example.com/search?next=/foo/bar/",
    );
    assert.equal(normalizeCitationUrl("https://user:secret@example.com/docs"), null);
    assert.equal(normalizeCitationUrl("ftp://example.com/file"), null);
    assert.equal(normalizeCitationUrl("not a url"), null);
  });

  it("formatSafeDisplayUrl strips credentials and hash and redacts sensitive query keys", () => {
    assert.equal(
      formatSafeDisplayUrl("https://alice:pw@api.example.com/v1?api_key=abc&token=xyz&page=2#sec"),
      "https://api.example.com/v1?api_key=REDACTED&token=REDACTED&page=2",
    );
    assert.equal(
      formatSafeDisplayUrl("https://example.com/hook?X-Amz-Signature=deadbeef&ref=docs"),
      "https://example.com/hook?X-Amz-Signature=REDACTED&ref=docs",
    );
    assert.equal(formatSafeDisplayUrl("not-a-url"), "not-a-url");
  });

  it("plainLinks omits title on streamdown placeholder links while keeping it on other non-web links", () => {
    const tree: HastNode = {
      type: "root",
      children: [
        { type: "element", tagName: "a", properties: { href: "streamdown:incomplete-link" }, children: [] },
        { type: "element", tagName: "a", properties: { href: "mailto:a@example.com" }, children: [] },
        { type: "element", tagName: "a", properties: { href: "https://example.com" }, children: [] },
      ],
    };
    plainLinks()(tree);
    assert.equal(tree.children?.[0]?.tagName, "span");
    assert.deepEqual(tree.children?.[0]?.properties, {});
    assert.equal(tree.children?.[1]?.tagName, "span");
    assert.deepEqual(tree.children?.[1]?.properties, { title: "mailto:a@example.com" });
    assert.equal(tree.children?.[2]?.tagName, "a");
  });
});
