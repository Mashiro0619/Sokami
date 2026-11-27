// Streaming HTML -> clean Markdown / plain text converter backed by `htmlparser2`.

import { Parser } from "htmlparser2";

const IGNORED_TAGS = new Set(["script", "style", "noscript", "iframe", "svg", "template", "object", "embed"]);
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "footer",
  "nav",
  "aside",
  "table",
  "tr",
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "hr",
]);

function normalizeWhitespace(input: string): string {
  return input
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Converts HTML into clean readable Markdown (stripping executable/noise elements). */
export function htmlToMarkdown(html: string): { title: string | null; markdown: string } {
  const chunks: string[] = [];
  let ignoredDepth = 0;
  let preDepth = 0;
  let inTitle = false;
  let titleText = "";
  let inCode = false;
  const linkStack: Array<{ href: string; startIdx: number }> = [];

  const push = (text: string): void => {
    if (text !== "") chunks.push(text);
  };

  const parser = new Parser(
    {
      onopentag(rawName, attribs) {
        const tag = rawName.toLowerCase();
        if (IGNORED_TAGS.has(tag)) {
          ignoredDepth += 1;
          return;
        }
        if (ignoredDepth > 0) return;
        if (tag === "title") {
          inTitle = true;
          return;
        }
        if (tag === "pre") {
          preDepth += 1;
          push("\n\n```\n");
          return;
        }
        if (tag === "code" && preDepth === 0) {
          inCode = true;
          push("`");
          return;
        }
        if (tag === "br") {
          push("\n");
          return;
        }
        if (tag === "hr") {
          push("\n\n---\n\n");
          return;
        }
        if (/^h[1-6]$/.test(tag)) {
          const level = Number(tag.slice(1));
          push(`\n\n${"#".repeat(level)} `);
          return;
        }
        if (tag === "li") {
          push("\n- ");
          return;
        }
        if (tag === "blockquote") {
          push("\n\n> ");
          return;
        }
        if (tag === "strong" || tag === "b") {
          push("**");
          return;
        }
        if (tag === "em" || tag === "i") {
          push("*");
          return;
        }
        if (tag === "a") {
          const href = (attribs.href ?? "").trim();
          const compactScheme = [...href]
            .filter((ch) => ch.charCodeAt(0) > 0x20)
            .join("")
            .toLowerCase();
          const unsafeScheme =
            compactScheme.startsWith("javascript:") ||
            compactScheme.startsWith("vbscript:") ||
            compactScheme.startsWith("data:");
          if (href !== "" && !unsafeScheme) {
            const safeHref = href.replaceAll("(", "%28").replaceAll(")", "%29");
            push("[");
            linkStack.push({ href: safeHref, startIdx: chunks.length });
          } else {
            linkStack.push({ href: "", startIdx: -1 });
          }
          return;
        }
        if (tag === "td" || tag === "th") {
          push(" | ");
          return;
        }
        if (BLOCK_TAGS.has(tag)) {
          push("\n\n");
        }
      },
      ontext(text) {
        if (ignoredDepth > 0) return;
        if (inTitle) {
          titleText += text;
          return;
        }
        if (preDepth > 0) {
          push(text);
          return;
        }
        const collapsed = text.replace(/\s+/g, " ");
        if (collapsed === " " && (chunks.length === 0 || (chunks[chunks.length - 1] ?? "").endsWith("\n"))) {
          return;
        }
        push(collapsed);
      },
      onclosetag(rawName) {
        const tag = rawName.toLowerCase();
        if (IGNORED_TAGS.has(tag)) {
          ignoredDepth = Math.max(0, ignoredDepth - 1);
          return;
        }
        if (ignoredDepth > 0) return;
        if (tag === "title") {
          inTitle = false;
          return;
        }
        if (tag === "pre") {
          preDepth = Math.max(0, preDepth - 1);
          push("\n```\n\n");
          return;
        }
        if (tag === "code" && preDepth === 0 && inCode) {
          inCode = false;
          push("`");
          return;
        }
        if (tag === "strong" || tag === "b") {
          push("**");
          return;
        }
        if (tag === "em" || tag === "i") {
          push("*");
          return;
        }
        if (tag === "a") {
          const top = linkStack.pop();
          if (top !== undefined && top.href !== "") {
            push(`](${top.href})`);
          }
          return;
        }
        if (/^h[1-6]$/.test(tag) || BLOCK_TAGS.has(tag) || tag === "blockquote") {
          push("\n\n");
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  const cleanedTitle = titleText.replace(/\s+/g, " ").trim();
  return {
    title: cleanedTitle === "" ? null : cleanedTitle,
    markdown: normalizeWhitespace(chunks.join("")),
  };
}

/** Converts HTML into stripped plain text (without Markdown formatting syntax). */
export function htmlToText(html: string): { title: string | null; text: string } {
  const chunks: string[] = [];
  let ignoredDepth = 0;
  let inTitle = false;
  let titleText = "";

  const parser = new Parser(
    {
      onopentag(rawName) {
        const tag = rawName.toLowerCase();
        if (IGNORED_TAGS.has(tag)) {
          ignoredDepth += 1;
          return;
        }
        if (ignoredDepth > 0) return;
        if (tag === "title") {
          inTitle = true;
          return;
        }
        if (tag === "br" || tag === "li" || /^h[1-6]$/.test(tag) || BLOCK_TAGS.has(tag)) {
          chunks.push("\n");
        }
      },
      ontext(text) {
        if (ignoredDepth > 0) return;
        if (inTitle) {
          titleText += text;
          return;
        }
        chunks.push(text.replace(/\s+/g, " "));
      },
      onclosetag(rawName) {
        const tag = rawName.toLowerCase();
        if (IGNORED_TAGS.has(tag)) {
          ignoredDepth = Math.max(0, ignoredDepth - 1);
          return;
        }
        if (tag === "title") {
          inTitle = false;
          return;
        }
        if (/^h[1-6]$/.test(tag) || BLOCK_TAGS.has(tag)) {
          chunks.push("\n");
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();

  const cleanedTitle = titleText.replace(/\s+/g, " ").trim();
  return {
    title: cleanedTitle === "" ? null : cleanedTitle,
    text: normalizeWhitespace(chunks.join("")),
  };
}
