import type { ReactNode } from "react";

const MENTION_TOKEN_RE = /(?<![a-zA-Z0-9._%+-])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?![a-zA-Z0-9_/-])/gu;
function renderPlainSegment(
  segment: string,
  baseOffset: number,
  activeMentions: ReadonlySet<string>,
  nodes: ReactNode[],
  markClass?: string,
): void {
  let cursor = 0;
  for (const match of segment.matchAll(MENTION_TOKEN_RE)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const token = (match[1] ?? "").toLowerCase();
    if (start > cursor) {
      nodes.push(<span key={`t:${baseOffset + cursor}`}>{segment.slice(cursor, start)}</span>);
    }
    const isMention = activeMentions.has(token);
    const isGlobal = isMention && (token === "all" || token === "coordinator");
    if (isMention) {
      nodes.push(
        <span
          key={`m:${baseOffset + start}:${token}`}
          className={
            markClass ??
            (isGlobal
              ? "inline-flex items-center rounded bg-primary/15 px-1 font-mono text-xs font-medium text-primary"
              : "inline-flex items-center rounded bg-muted px-1 font-mono text-xs font-medium text-foreground")
          }
        >
          {raw}
        </span>,
      );
    } else {
      nodes.push(<span key={`p:${baseOffset + start}`}>{raw}</span>);
    }
    cursor = start + raw.length;
  }
  if (cursor < segment.length) {
    nodes.push(<span key={`t:${baseOffset + cursor}`}>{segment.slice(cursor)}</span>);
  }
}

/** Highlights genuine `@mentions` while keeping fenced code blocks, inline backtick spans, emails, and `@scope/pkg` intact. */
export function renderBodyWithMentions(
  body: string,
  messageMentions: readonly string[],
  markClass?: string,
  inlineCodeClass = "rounded bg-muted px-0.5 font-mono text-xs",
): ReactNode {
  const mentionSet = new Set(messageMentions.map((m) => m.toLowerCase()));
  const nodes: ReactNode[] = [];
  const lines = body.split(/\r?\n/u);
  let fenceChar = "";
  let fenceLen = 0;
  let offset = 0;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li] ?? "";
    const lineStart = offset;
    offset += line.length + 1;
    const suffix = li < lines.length - 1 ? "\n" : "";
    const trimmed = line.replace(/^ {0,3}/u, "");

    if (fenceLen > 0) {
      const closeMatch = fenceChar === "`" ? /^(`{3,})[ \t]*$/u.exec(trimmed) : /^(~{3,})[ \t]*$/u.exec(trimmed);
      if (closeMatch !== null && (closeMatch[1]?.length ?? 0) >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      nodes.push(
        <span key={`f:${lineStart}`} className="font-mono text-xs">
          {line}
          {suffix}
        </span>,
      );
      continue;
    }

    const openBacktick = /^(`{3,})[^`]*$/u.exec(trimmed);
    const openTilde = openBacktick === null ? /^(~{3,}).*$/u.exec(trimmed) : null;
    if (openBacktick !== null || openTilde !== null) {
      fenceChar = openBacktick !== null ? "`" : "~";
      fenceLen = (openBacktick?.[1] ?? openTilde?.[1] ?? "```").length;
      nodes.push(
        <span key={`fo:${lineStart}`} className="font-mono text-xs">
          {line}
          {suffix}
        </span>,
      );
      continue;
    }

    // Inline matching-count backtick spans preserved verbatim without mention highlighting.
    let i = 0;
    let plainStart = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        i += 1;
        continue;
      }
      let runEnd = i;
      while (runEnd < line.length && line[runEnd] === "`") runEnd += 1;
      const tickCount = runEnd - i;
      let closeIdx = -1;
      let j = runEnd;
      while (j < line.length) {
        if (line[j] !== "`") {
          j += 1;
          continue;
        }
        let cEnd = j;
        while (cEnd < line.length && line[cEnd] === "`") cEnd += 1;
        if (cEnd - j === tickCount) {
          closeIdx = cEnd;
          break;
        }
        j = cEnd;
      }
      if (closeIdx !== -1) {
        if (i > plainStart) {
          renderPlainSegment(line.slice(plainStart, i), lineStart + plainStart, mentionSet, nodes, markClass);
        }
        nodes.push(
          <code key={`c:${lineStart + i}`} className={inlineCodeClass}>
            {line.slice(i, closeIdx)}
          </code>,
        );
        i = closeIdx;
        plainStart = closeIdx;
      } else {
        i = runEnd;
      }
    }
    if (plainStart < line.length) {
      renderPlainSegment(line.slice(plainStart), lineStart + plainStart, mentionSet, nodes, markClass);
    }
    if (suffix !== "") {
      nodes.push(<span key={`nl:${lineStart + line.length}`}>{"\n"}</span>);
    }
  }
  return nodes;
}
