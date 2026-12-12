// Pure reducer helpers applying live JSON-RPC session streaming notifications onto `SessionContent`.

import type { ItemId, TurnId } from "@sokami/contracts";
import type { AssistantBlock } from "@sokami/host-models/protocol";
import type {
  AssistantMessageItem,
  Item,
  ItemDelta,
  SessionContent,
  SessionTodoItem,
  SessionTodoState,
  Turn,
} from "@sokami/host-sessions/protocol";

const MAX_BLOCK_INDEX = 256;
const MAX_STREAM_PREVIEW_CHARS = 16_384;

function trimTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  // Avoid cutting inside a UTF-16 surrogate pair (stranding a lone low surrogate U+DC00..U+DFFF).
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff && start + 1 < text.length) {
    start += 1;
  }
  return text.slice(start);
}

function isValidBlockIndex(index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < MAX_BLOCK_INDEX;
}

function patchBlocks(blocks: readonly AssistantBlock[], index: number, next: AssistantBlock): AssistantBlock[] {
  const copy = [...blocks];
  while (copy.length <= index) {
    copy.push({ type: "text", text: "" });
  }
  copy[index] = next;
  return copy;
}

function stripRetrying(item: AssistantMessageItem): AssistantMessageItem {
  if (item.retrying === undefined) return item;
  const { retrying: _drop, ...rest } = item;
  return rest;
}

export function extractTodoFromItem(item: Item, turnId: TurnId): SessionTodoState | null | undefined {
  if (item.type === "planProposal" && item.status === "approved_clear") return null;
  if (
    item.type !== "toolCall" ||
    item.toolName !== "todo_write" ||
    item.status !== "completed" ||
    item.isError === true
  ) {
    return undefined;
  }
  const source =
    item.details !== undefined && Array.isArray(item.details.todos)
      ? item.details
      : Array.isArray(item.arguments.todos)
        ? item.arguments
        : null;
  if (source === null || !Array.isArray(source.todos)) return undefined;
  const todos: SessionTodoItem[] = [];
  for (const raw of source.todos) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.content !== "string") return undefined;
    const content = obj.content.trim();
    if (content === "") return undefined;
    const status = obj.status;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return undefined;
    todos.push({ content, status });
  }
  if (todos.length === 0) return null;
  const explanation =
    typeof source.explanation === "string" && source.explanation.trim() !== "" ? source.explanation.trim() : undefined;
  return {
    todos,
    ...(explanation === undefined ? {} : { explanation }),
    updatedAt: item.completedAt ?? item.startedAt,
    turnId,
    callId: item.callId,
  };
}

function deriveTodosFromTurns(turns: SessionContent["turns"]): SessionTodoState | undefined {
  const superseded = new Set<TurnId>();
  for (const entry of turns) {
    if (entry.turn.retryOf !== undefined) superseded.add(entry.turn.retryOf);
  }
  let state: SessionTodoState | undefined;
  for (const entry of turns) {
    if (superseded.has(entry.turn.id)) continue;
    if (
      entry.turn.retryOf === undefined &&
      state !== undefined &&
      state.todos.every((item) => item.status === "completed")
    ) {
      state = undefined;
    }
    for (const item of entry.items) {
      const next = extractTodoFromItem(item, entry.turn.id);
      if (next === null) state = undefined;
      else if (next !== undefined) state = next;
    }
  }
  return state;
}

export function applyTurnStarted(content: SessionContent, seq: number, turn: Turn): SessionContent {
  if (seq <= content.seq) return content;
  const clearDone =
    turn.retryOf === undefined &&
    content.todos !== undefined &&
    content.todos.todos.every((item) => item.status === "completed");
  const base = clearDone
    ? (() => {
        const { todos: _drop, ...rest } = content;
        return rest;
      })()
    : content;
  if (base.turns.some((t) => t.turn.id === turn.id)) {
    return {
      ...base,
      seq,
      turns: base.turns.map((entry) => (entry.turn.id === turn.id ? { ...entry, turn } : entry)),
    };
  }
  return {
    ...base,
    seq,
    turns: [...base.turns, { turn, items: [] }],
  };
}

export function applyTurnCompleted(content: SessionContent, seq: number, turn: Turn): SessionContent {
  if (seq <= content.seq) return content;
  let changed = false;
  const turns = content.turns.map((entry) => {
    if (entry.turn.id !== turn.id) return entry;
    changed = true;
    return { ...entry, turn };
  });
  return changed ? { ...content, seq, turns } : { ...content, seq };
}

export function applyItemUpsert(content: SessionContent, seq: number, turnId: TurnId, item: Item): SessionContent {
  if (seq <= content.seq) return content;
  let changed = false;
  const turns = content.turns.map((entry) => {
    if (entry.turn.id !== turnId) return entry;
    changed = true;
    const idx = entry.items.findIndex((i) => i.id === item.id);
    if (idx === -1) return { ...entry, items: [...entry.items, item] };
    const next = [...entry.items];
    next[idx] = item;
    return { ...entry, items: next };
  });
  if (!changed) return { ...content, seq };
  const nextTodos = extractTodoFromItem(item, turnId);
  if (nextTodos === undefined) return { ...content, seq, turns };
  if (nextTodos === null) {
    const { todos: _drop, ...rest } = content;
    return { ...rest, seq, turns };
  }
  return { ...content, seq, turns, todos: nextTodos };
}

export function applySessionRewound(
  content: SessionContent,
  seq: number,
  removedTurnIds: readonly TurnId[],
  todos?: SessionTodoState | null,
): SessionContent {
  if (seq <= content.seq) return content;
  const drop = new Set(removedTurnIds);
  const keptTurns = content.turns.filter((entry) => !drop.has(entry.turn.id));
  const resolvedTodos = todos !== undefined ? (todos ?? undefined) : deriveTodosFromTurns(keptTurns);
  const { todos: _prev, ...rest } = content;
  return {
    ...rest,
    seq,
    turns: keptTurns,
    ...(resolvedTodos === undefined ? {} : { todos: resolvedTodos }),
  };
}

export function reduceSingleItem(item: Item, delta: ItemDelta): Item {
  if (item.type === "assistantMessage") {
    if (delta.type === "retrying") {
      return {
        ...item,
        retrying: {
          attempt: delta.attempt,
          maxAttempts: delta.maxAttempts,
          delayMs: delta.delayMs,
          retryAt: delta.retryAt,
          errorCode: delta.errorCode,
        },
      };
    }
    if (delta.type === "text.delta") {
      if (!isValidBlockIndex(delta.index)) return item;
      const base = stripRetrying(item);
      const cur = base.blocks[delta.index];
      const prevText = cur?.type === "text" ? cur.text : "";
      return { ...base, blocks: patchBlocks(base.blocks, delta.index, { type: "text", text: prevText + delta.text }) };
    }
    if (delta.type === "thinking.delta") {
      if (!isValidBlockIndex(delta.index)) return item;
      const base = stripRetrying(item);
      const cur = base.blocks[delta.index];
      const prevText = cur?.type === "thinking" ? cur.text : "";
      return {
        ...base,
        blocks: patchBlocks(base.blocks, delta.index, { type: "thinking", text: prevText + delta.text }),
      };
    }
    if (delta.type === "toolcall.start") {
      if (!isValidBlockIndex(delta.index)) return item;
      const base = stripRetrying(item);
      return {
        ...base,
        blocks: patchBlocks(base.blocks, delta.index, {
          type: "toolCall",
          id: delta.id,
          name: delta.name,
          arguments: {},
        }),
      };
    }
    if (delta.type === "toolcall.delta") {
      // Clear retrying badge if active; otherwise return identical reference to avoid render churn.
      return stripRetrying(item);
    }
    if (delta.type === "block.end") {
      if (!isValidBlockIndex(delta.index)) return item;
      const base = stripRetrying(item);
      return { ...base, blocks: patchBlocks(base.blocks, delta.index, delta.block) };
    }
    return item;
  }

  if (item.type === "toolCall") {
    if (delta.type === "tool.delta") {
      if (delta.text.length === 0) return item;
      const merged = trimTailSafe((item.outputPreview ?? "") + delta.text, MAX_STREAM_PREVIEW_CHARS);
      return { ...item, outputPreview: merged };
    }
    if (delta.type === "tool.phase") {
      if (delta.phase === null) {
        if (item.phase === undefined) return item;
        const { phase: _drop, ...rest } = item;
        return rest;
      }
      if (item.phase === delta.phase) return item;
      return { ...item, phase: delta.phase };
    }
    return item;
  }

  if (item.type === "executorMessage") {
    if (delta.type === "executor.text") {
      if (delta.text.length === 0) return item;
      return { ...item, text: item.text + delta.text };
    }
    if (delta.type === "executor.thinking") {
      if (delta.text.length === 0) return item;
      return { ...item, thinking: (item.thinking ?? "") + delta.text };
    }
    return item;
  }

  if (item.type === "executorActivity" && delta.type === "executor.activity") {
    return {
      ...item,
      ...(delta.title !== undefined ? { title: delta.title } : {}),
      ...(delta.detail !== undefined ? { detail: delta.detail } : {}),
      ...(delta.status !== undefined ? { status: delta.status } : {}),
      ...(delta.diffs !== undefined ? { diffs: delta.diffs } : {}),
      ...(delta.output !== undefined
        ? { output: trimTailSafe(delta.output, MAX_STREAM_PREVIEW_CHARS) }
        : delta.appendOutput !== undefined
          ? { output: trimTailSafe((item.output ?? "") + delta.appendOutput, MAX_STREAM_PREVIEW_CHARS) }
          : {}),
    };
  }

  return item;
}

export function applyItemDelta(
  content: SessionContent,
  turnId: TurnId,
  itemId: ItemId,
  delta: ItemDelta,
): SessionContent {
  const turnIdx = content.turns.findIndex((entry) => entry.turn.id === turnId);
  if (turnIdx === -1) return content;
  const entry = content.turns[turnIdx];
  if (entry === undefined) return content;
  const itemIdx = entry.items.findIndex((i) => i.id === itemId);
  if (itemIdx === -1) return content;
  const existing = entry.items[itemIdx];
  if (existing === undefined) return content;
  const updated = reduceSingleItem(existing, delta);
  if (updated === existing) return content;

  const nextItems = [...entry.items];
  nextItems[itemIdx] = updated;
  const nextTurns = [...content.turns];
  nextTurns[turnIdx] = { ...entry, items: nextItems };
  return { ...content, turns: nextTurns };
}
