import assert from "node:assert/strict";
import { test } from "node:test";
import katex from "katex";
import {
  artifactIframeSandbox,
  artifactKindForLanguage,
  buildArtifactFilename,
  buildArtifactSrcDoc,
  parseArtifactErrorMessage,
  parseArtifactHeightMessage,
  resolveArtifactTitle,
  shouldAutoPreviewArtifact,
  stripUnsafeSvgMarkup,
} from "./artifact-sandbox.ts";

test("artifactKindForLanguage & shouldAutoPreviewArtifact classify HTML/SVG fences accurately", () => {
  assert.equal(artifactKindForLanguage("html"), "html");
  assert.equal(artifactKindForLanguage("HTM"), "html");
  assert.equal(artifactKindForLanguage("svg"), "svg");
  assert.equal(artifactKindForLanguage("tsx"), null);

  assert.equal(shouldAutoPreviewArtifact("svg", '<svg viewBox="0 0 10 10"></svg>'), true);
  assert.equal(shouldAutoPreviewArtifact("svg", "not an svg"), false);
  assert.equal(shouldAutoPreviewArtifact("html", '<div class="x">snippet</div>'), false);
  assert.equal(shouldAutoPreviewArtifact("html", '<div class="x">snippet</div>', "artifact"), true);
  assert.equal(shouldAutoPreviewArtifact("html", "<!doctype html><html><body>hi</body></html>"), true);
  assert.equal(shouldAutoPreviewArtifact("html", "<style>body{color:red}</style><p>hi</p>"), true);
});

test("artifactIframeSandbox NEVER grants allow-same-origin and strips scripts from SVG", () => {
  assert.equal(artifactIframeSandbox("svg"), "");
  assert.equal(artifactIframeSandbox("html"), "allow-scripts allow-forms");
  assert.equal(artifactIframeSandbox("html").includes("allow-same-origin"), false);
});

test("buildArtifactSrcDoc prepends strict offline CSP before user head contents and strips unsafe SVG", () => {
  const htmlDoc = buildArtifactSrcDoc({
    kind: "html",
    code: "<!doctype html><html><head><title>Chart</title></head><body><p>ok</p></body></html>",
    token: "tok_123",
    dark: true,
    reportHeight: true,
  });
  const cspIdx = htmlDoc.indexOf("Content-Security-Policy");
  const titleIdx = htmlDoc.indexOf("<title>Chart</title>");
  assert.ok(cspIdx > 0 && cspIdx < titleIdx, "CSP meta must precede user head tags");
  assert.ok(htmlDoc.includes("default-src 'none'"));
  assert.ok(htmlDoc.includes("connect-src 'none'"));
  assert.ok(htmlDoc.includes("sokami:artifact-height"));

  const extDoc = buildArtifactSrcDoc({
    kind: "html",
    code: "<p>hello</p>",
    token: "tok_ext",
    dark: false,
    allowExternal: true,
  });
  assert.ok(extDoc.includes("connect-src https:;"));
  assert.ok(extDoc.includes("frame-src 'none'"));

  const svgDoc = buildArtifactSrcDoc({
    kind: "svg",
    code: '<svg><script>alert(1)</script><a xlink:href="javascript:alert(2)" onclick="alert(3)"><rect/></a><foreignObject><iframe src="https://evil.test"></iframe></foreignObject></svg>',
    token: "tok_svg",
    dark: false,
    reportHeight: true,
  });
  assert.ok(svgDoc.includes("script-src 'none'"));
  assert.equal(svgDoc.includes("<script"), false);
  assert.equal(svgDoc.includes("onclick"), false);
  assert.equal(svgDoc.includes("javascript:"), false);
  assert.equal(svgDoc.includes("foreignObject"), false);
  assert.equal(stripUnsafeSvgMarkup('<svg onload="x()"><circle/></svg>').includes("onload"), false);

  // Regression: malformed HTML comments/base tags cannot misplace prepended CSP `<meta>` or trap reporter inside `<script>`.
  const trickyHtml = buildArtifactSrcDoc({
    kind: "html",
    code: '<!-- <head> --><base href="https://evil.test/"><script>var x="</body>";</script><head data-x=">"></head>',
    token: "tok_tricky",
    dark: false,
    reportHeight: true,
  });
  assert.ok(
    trickyHtml.startsWith('<!doctype html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"'),
  );
  assert.ok(trickyHtml.indexOf("Content-Security-Policy") < trickyHtml.indexOf("<!-- <head> -->"));
  assert.ok(trickyHtml.indexOf("sokami:artifact-height") > trickyHtml.indexOf("</head>"));

  // Regression: fixpoint SVG stripping defeats nested reconstitution, namespace prefixes, slash handlers, and entity schemes.
  const nested = stripUnsafeSvgMarkup(
    '<svg/onload=alert(1)><scr<script></script>ipt>x()</script><svg:script>y()</svg:script><a x:href="&#x6a;avascript:alert(2)">go</a><animate attributeName="href"/></svg>',
  );
  assert.equal(/script/i.test(nested), false);
  assert.equal(/onload/i.test(nested), false);
  assert.equal(/javascript|&#x6a;/i.test(nested), false);
  assert.equal(/<animate/i.test(nested), false);
});

test("parseArtifactHeightMessage requires opaque null origin and matching token", () => {
  assert.equal(
    parseArtifactHeightMessage("https://evil.test", { type: "sokami:artifact-height", token: "t", height: 300 }, "t"),
    null,
  );
  assert.equal(
    parseArtifactHeightMessage("null", { type: "sokami:artifact-height", token: "wrong", height: 300 }, "t"),
    null,
  );
  assert.equal(
    parseArtifactHeightMessage("null", { type: "sokami:artifact-height", token: "t", height: 50 }, "t"),
    140,
  );
  assert.equal(
    parseArtifactHeightMessage("null", { type: "sokami:artifact-height", token: "t", height: 9999 }, "t"),
    640,
  );
  assert.equal(
    parseArtifactHeightMessage("null", { type: "sokami:artifact-height", token: "t", height: 320.2 }, "t"),
    321,
  );
});

test("parseArtifactErrorMessage validates opaque origin, token, and sanitizes payload", () => {
  assert.equal(
    parseArtifactErrorMessage("https://evil.test", { type: "sokami:artifact-error", token: "t", message: "boom" }, "t"),
    null,
  );
  assert.equal(
    parseArtifactErrorMessage("null", { type: "sokami:artifact-error", token: "wrong", message: "boom" }, "t"),
    null,
  );
  assert.equal(
    parseArtifactErrorMessage("null", { type: "sokami:artifact-error", token: "t", message: "   " }, "t"),
    null,
  );
  assert.deepEqual(
    parseArtifactErrorMessage(
      "null",
      { type: "sokami:artifact-error", token: "t", message: "ReferenceError: x is not defined", line: 12, column: 4 },
      "t",
    ),
    { message: "ReferenceError: x is not defined", line: 12, column: 4 },
  );
});

test("resolveArtifactTitle & buildArtifactFilename sanitize control/path chars", () => {
  assert.equal(resolveArtifactTitle("html", "<title>  Sales &amp; KPI </title>", undefined, "HTML"), "Sales &amp; KPI");
  assert.equal(resolveArtifactTitle("svg", "<svg/>", "My Diagram", "SVG"), "My Diagram");
  assert.equal(
    buildArtifactFilename("../bad:name?.html", "html"),
    "bad-name-.html".replace("-.html", ".html") || "bad-name.html",
  );
  assert.equal(buildArtifactFilename("   ", "svg"), "diagram.svg");
  assert.equal(buildArtifactFilename("a\u0000b\u0007c", "html"), "a-b-c.html");
});

test("KaTeX offline renderer disables unsafe commands under trust: false", () => {
  const rendered = katex.renderToString("E = mc^2", { throwOnError: false, strict: "ignore", trust: false });
  assert.ok(rendered.includes("katex"));
  assert.ok(rendered.includes("mc"));
  const blocked = katex.renderToString("\\href{javascript:alert(1)}{click}", {
    throwOnError: false,
    strict: "ignore",
    trust: false,
  });
  assert.equal(blocked.includes("<a "), false);
  assert.equal(blocked.includes("href="), false);
  assert.ok(blocked.includes("katex-error") || blocked.includes("#cc0000"));
});
