import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildWebArtifactSrcDoc,
  hashWebArtifactContent,
  isValidWebSpecShape,
  shouldAutoPreviewWebArtifact,
  splitRichMarkdownSegments,
  stripUnsafeWebSvgMarkup,
} from "./rich-fences.ts";

describe("apps/web rich-fences security & segmenter", () => {
  it("injects strict zero-network CSP before user HTML and strips unsafe SVG vectors", () => {
    const htmlDoc = buildWebArtifactSrcDoc(
      "html",
      "<!doctype html><html><body><script>fetch('http://127.0.0.1:7420')</script></body></html>",
      false,
    );
    assert.match(htmlDoc, /Content-Security-Policy/);
    assert.match(htmlDoc, /connect-src 'none'/);
    assert.match(htmlDoc, /default-src 'none'/);
    assert.ok(htmlDoc.indexOf("Content-Security-Policy") < htmlDoc.indexOf("<script>"));

    const svgDoc = buildWebArtifactSrcDoc(
      "svg",
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect onclick="x()" width="10" height="10"/></svg>',
      true,
    );
    assert.match(svgDoc, /script-src 'none'/);
    assert.doesNotMatch(svgDoc, /<script>/i);
    assert.doesNotMatch(svgDoc, /onclick=/i);
    assert.doesNotMatch(stripUnsafeWebSvgMarkup('<svg><a href="javascript:alert(1)"></a></svg>'), /javascript:/i);
  });

  it("defaults plain HTML doc snippets to source mode and full docs / preview fences to preview mode", () => {
    assert.equal(shouldAutoPreviewWebArtifact("html", '<div class="btn">Hello</div>', ""), false);
    assert.equal(shouldAutoPreviewWebArtifact("html", '<div class="btn">Hello</div>', "preview"), true);
    assert.equal(shouldAutoPreviewWebArtifact("html", "<!doctype html><html><body>Hi</body></html>", ""), true);
    assert.equal(shouldAutoPreviewWebArtifact("svg", "<svg><circle r='5'/></svg>", ""), true);

    const segs = splitRichMarkdownSegments("Hello\n```html preview\n<div>ok</div>\n```\nDone");
    assert.equal(segs.length, 3);
    assert.equal(segs[1]?.kind, "rich");
    if (segs[1]?.kind === "rich") {
      assert.equal(segs[1].metastring, "preview");
      assert.equal(segs[1].fenceKind, "html");
    }

    // Static fallback HTML artifact locks down script-src 'none'
    const staticHtml = buildWebArtifactSrcDoc("html", "<script>alert(1)</script><p>hi</p>", true, {
      allowScripts: false,
    });
    assert.match(staticHtml, /script-src 'none'/);

    // CommonMark §4.5: backticks inside backtick-fence info strings are NOT code fences
    const inlineBacktick = splitRichMarkdownSegments("```html `not-a-fence`\nplain text");
    assert.equal(inlineBacktick.length, 1);
    assert.equal(inlineBacktick[0]?.kind, "markdown");
  });

  it("rejects exponential diamond DAG GenUI specs while accepting bounded trees", () => {
    const validTree = {
      root: "r",
      elements: {
        r: { type: "Card", props: { title: "Ok" }, children: ["a", "b"] },
        a: { type: "Text", props: { text: "Hello" } },
        b: { type: "Text", props: { text: "World" } },
      },
    };
    assert.equal(isValidWebSpecShape(validTree), true);

    // Build a 12-level 3-way diamond DAG (13 nodes, 3^12 = 531,441 expanded nodes): must reject immediately!
    const elements: Record<string, { type: string; children?: string[] }> = {};
    for (let i = 0; i < 12; i += 1) {
      elements[`n${i}`] = { type: "Stack", children: [`n${i + 1}`, `n${i + 1}`, `n${i + 1}`] };
    }
    elements.n12 = { type: "Text" };
    assert.equal(isValidWebSpecShape({ root: "n0", elements }), false);

    // Dangling child IDs must still count toward the expanded node budget so missing refs cannot amplify DOM!
    const danglingChildren = Array.from({ length: 150 }, (_, i) => `missing-${i}`);
    const danglingSpec = {
      root: "r",
      elements: {
        r: { type: "Stack", children: ["a", "b"] },
        a: { type: "Stack", children: danglingChildren },
        b: { type: "Stack", children: danglingChildren },
      },
    };
    assert.equal(isValidWebSpecShape(danglingSpec), false);

    // Oversized single children array must be rejected even before DFS expansion.
    const hugeChildrenSpec = {
      root: "r",
      elements: {
        r: { type: "Stack", children: Array.from({ length: 201 }, (_, i) => `m${i}`) },
      },
    };
    assert.equal(isValidWebSpecShape(hugeChildrenSpec), false);

    // DAG-reused heavy Table leaf must fail cumulative cell budget (`<= 2000` cells).
    const heavyTableDag = {
      root: "r",
      elements: {
        r: { type: "Stack", children: Array.from({ length: 20 }, () => "tbl") },
        tbl: {
          type: "Table",
          props: {
            columns: Array.from({ length: 20 }, (_, i) => `c${i}`),
            rows: Array.from({ length: 10 }, () => Array.from({ length: 20 }, () => "x")),
          },
        },
      },
    };
    assert.equal(isValidWebSpecShape(heavyTableDag), false);

    // `repeat` directives must be rejected.
    assert.equal(
      isValidWebSpecShape({
        root: "r",
        elements: { r: { type: "Stack", repeat: { statePath: "/a" }, children: [] } },
      }),
      false,
    );

    // Deterministic artifact content hash changes when input changes and stays pure across repeated calls.
    assert.equal(hashWebArtifactContent("<div>a</div>"), hashWebArtifactContent("<div>a</div>"));
    assert.notEqual(hashWebArtifactContent("<div>a</div>"), hashWebArtifactContent("<div>b</div>"));
  });
});
