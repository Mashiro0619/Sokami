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
  "ul",
  "ol",
  "dl",
  "dt",
  "dd",
  "hr",
]);

function isUnsafeUrlScheme(rawUrl: string): boolean {
  const compactScheme = [...rawUrl.trim()]
    .filter((ch) => ch.charCodeAt(0) > 0x20)
    .join("")
    .toLowerCase();
  return (
    compactScheme.startsWith("javascript:") ||
    compactScheme.startsWith("vbscript:") ||
    compactScheme.startsWith("data:")
  );
}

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
  const tableStack: Array<{ rowCount: number; currentCells: number; isHeaderRow: boolean; separatorEmitted: boolean }> =
    [];
  const cellStartStack: number[] = [];

  const closeTopLink = (minIdx = 0): void => {
    const top = linkStack.pop();
    if (top === undefined || top.href === "") return;
    if (top.startIdx < minIdx) {
      // Unclosed cross-cell link: do not splice across the surrounding table cell boundary.
      return;
    }
    const safeStart = Math.max(0, Math.min(top.startIdx, chunks.length));
    const inner = chunks
      .splice(safeStart)
      .join("")
      .replace(/\n+\s*#{1,6}\s+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (inner === "") {
      if (chunks.length > minIdx && chunks.at(-1) === "[") chunks.pop();
    } else {
      push(`${inner}](${top.href})`);
    }
  };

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
          if (href !== "" && !isUnsafeUrlScheme(href)) {
            const safeHref = href.replaceAll("(", "%28").replaceAll(")", "%29");
            push("[");
            linkStack.push({ href: safeHref, startIdx: chunks.length });
          } else {
            linkStack.push({ href: "", startIdx: -1 });
          }
          return;
        }
        if (tag === "img") {
          const alt = (attribs.alt ?? "").replace(/\s+/g, " ").trim().replaceAll("[", "\\[").replaceAll("]", "\\]");
          const src = (attribs.src ?? "").trim();
          if (alt !== "" && src !== "" && !isUnsafeUrlScheme(src)) {
            const safeSrc = src.replaceAll("(", "%28").replaceAll(")", "%29");
            push(`![${alt}](${safeSrc})`);
          } else if (alt !== "") {
            push(alt);
          }
          return;
        }
        if (tag === "table") {
          tableStack.push({ rowCount: 0, currentCells: 0, isHeaderRow: false, separatorEmitted: false });
          push("\n\n");
          return;
        }
        if (tag === "tr") {
          const tbl = tableStack.at(-1);
          if (tbl !== undefined) {
            tbl.currentCells = 0;
            tbl.isHeaderRow = false;
          }
          push("\n|");
          return;
        }
        if (tag === "td" || tag === "th") {
          const tbl = tableStack.at(-1);
          if (tbl !== undefined) {
            tbl.currentCells += 1;
            if (tag === "th") tbl.isHeaderRow = true;
          }
          cellStartStack.push(chunks.length);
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
          closeTopLink(cellStartStack.at(-1) ?? 0);
          return;
        }
        if ((tag === "td" || tag === "th") && cellStartStack.length > 0) {
          const startIdx = cellStartStack.pop() ?? chunks.length;
          while (linkStack.length > 0) {
            const top = linkStack.at(-1);
            if (top === undefined || top.startIdx < startIdx) break;
            closeTopLink(startIdx);
          }
          const safeStart = Math.max(0, Math.min(startIdx, chunks.length));
          const cellText = chunks.splice(safeStart).join("").replace(/\s+/g, " ").trim().replaceAll("|", "\\|");
          push(` ${cellText} |`);
          return;
        }
        if (tag === "tr") {
          const tbl = tableStack.at(-1);
          if (tbl !== undefined) {
            tbl.rowCount += 1;
            if (!tbl.separatorEmitted && tbl.currentCells > 0 && (tbl.isHeaderRow || tbl.rowCount === 1)) {
              tbl.separatorEmitted = true;
              push(`\n|${" --- |".repeat(tbl.currentCells)}`);
            }
          }
          return;
        }
        if (tag === "table") {
          tableStack.pop();
          push("\n\n");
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
        if (tag === "br" || tag === "li" || tag === "tr" || /^h[1-6]$/.test(tag) || BLOCK_TAGS.has(tag)) {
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
