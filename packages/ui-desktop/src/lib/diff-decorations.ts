import type { Decorations, DecorationsInput } from "../workers/diff-decorations-worker.ts";

export type { Decorations } from "../workers/diff-decorations-worker.ts";

import type { DiffColorTheme } from "./diff-highlighter.ts";
import type { SplitDiffRow, SupportedDiffLang, UnifiedDiffRow } from "./diff-rows.ts";
import type { VisibleDiffGroup } from "./diff-window.ts";

export function decorationInput(
  groups: readonly VisibleDiffGroup[],
  lang: SupportedDiffLang | null,
  theme: DiffColorTheme,
): DecorationsInput {
  const lines = new Set<string>();
  const unified: UnifiedDiffRow[] = [];
  const split: SplitDiffRow[] = [];
  // Avoid sending minified bundles through tokenization or creating a DOM span per character.
  function add(text: string | undefined) {
    if (lang && text && text.length <= 1200) lines.add(text);
  }
  for (const group of groups) {
    for (const line of group.expanded) add(line);
    for (const row of group.unified) add(row.content);
    for (let i = 0; i < group.pairs.length; i += 2) {
      const left = group.pairs[i],
        right = group.pairs[i + 1];
      if (left && right && left.content.length <= 4096 && right.content.length <= 4096) unified.push(left, right);
    }
    for (const row of group.split) {
      add(row.left?.content);
      add(row.right?.content);
      if (
        row.left?.kind === "del" &&
        row.right?.kind === "add" &&
        row.left.content.length <= 4096 &&
        row.right.content.length <= 4096
      )
        split.push(row);
    }
  }
  return { lang, theme, lines: [...lines], unified, split };
}

// One grammar cache per window. A request waiting behind the current block can still be withdrawn on scroll.
interface Request {
  input: DecorationsInput;
  deliver: ((value: Decorations) => void) | null;
}
const waiting = new Set<Request>();
let worker: Worker | null = null;
let active: Request | null = null;
let idle: ReturnType<typeof setTimeout> | undefined;
let deadline: ReturnType<typeof setTimeout> | undefined;

function release() {
  clearTimeout(deadline);
  worker?.terminate();
  worker = null;
}

function failed(error: unknown) {
  console.warn("Diff decorations unavailable", error);
  active = null;
  release();
  // Keep the original source readable. A later viewport change can retry with a fresh Worker.
  waiting.clear();
}

function dispatch() {
  if (active) return;
  clearTimeout(idle);
  const next = waiting.values().next().value;
  if (!next) {
    if (worker) idle = setTimeout(release, 15000);
    return;
  }
  waiting.delete(next);
  active = next;
  try {
    if (!worker) {
      const current = new Worker(new URL("../workers/diff-decorations-worker.ts", import.meta.url), {
        type: "module",
        name: "diff-decorations",
      });
      worker = current;
      current.onmessage = (event: MessageEvent<Decorations>) => {
        if (worker !== current) return;
        clearTimeout(deadline);
        const deliver = active?.deliver;
        active = null;
        deliver?.(event.data);
        dispatch();
      };
      current.onerror = (event) => {
        if (worker !== current) return;
        failed(event.message);
      };
      current.onmessageerror = () => {
        if (worker === current) failed("invalid message");
      };
    }
    deadline = setTimeout(() => failed("timeout"), 15000);
    worker.postMessage(next.input);
  } catch (error) {
    failed(error);
  }
}

export function requestDecorations(input: DecorationsInput, deliver: (value: Decorations) => void) {
  if (!input.lines.length && !input.unified.length && !input.split.length) return;
  const request: Request = { input, deliver };
  waiting.add(request);
  dispatch();
  return () => {
    request.deliver = null;
    waiting.delete(request);
  };
}
