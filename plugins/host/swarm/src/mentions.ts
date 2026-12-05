// Pure helpers for Swarm roster name validation, sharded naming, and `@mention` extraction.

export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const MAX_SHARD_BATCH = 16;
const RESERVED_NAMES = new Set(["all", "coordinator", "user", "system"]);

/** Strips an optional leading `@`, trims whitespace, and lowercases a member roster name. */
export function normalizeMemberName(raw: string): string {
  const trimmed = raw.trim();
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
  return withoutAt.toLowerCase();
}

/** Validates one worker roster name (`^[a-z0-9][a-z0-9_-]{0,23}$`, excluding reserved system names). */
export function validateWorkerName(
  raw: string,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string } {
  const trimmed = raw.trim();
  if (!WORKER_NAME_RE.test(trimmed)) {
    return {
      ok: false,
      reason: `Worker name "${raw}" must be 1–24 lowercase chars matching ^[a-z0-9][a-z0-9_-]{0,23}$.`,
    };
  }
  if (RESERVED_NAMES.has(trimmed) || trimmed.startsWith("coordinator-")) {
    return {
      ok: false,
      reason: `Worker name "${trimmed}" is reserved (cannot be all, user, system, coordinator, or coordinator-*).`,
    };
  }
  return { ok: true, name: trimmed };
}

/** Expands a single or sharded worker request (`n` copies or `tasks` slices) into validated names. */
export function expandWorkerNames(
  baseName: string,
  options: { readonly n?: number; readonly tasks?: readonly string[] },
):
  | { readonly ok: true; readonly specs: readonly { readonly name: string; readonly sliceTarget: string | null }[] }
  | { readonly ok: false; readonly reason: string } {
  const baseCheck = validateWorkerName(baseName);
  if (!baseCheck.ok) return baseCheck;

  if (options.n !== undefined && options.tasks !== undefined) {
    return { ok: false, reason: "Specify either `n` or `tasks`, not both." };
  }

  if (options.tasks !== undefined) {
    if (options.tasks.length === 0 || options.tasks.length > MAX_SHARD_BATCH) {
      return { ok: false, reason: `tasks must contain between 1 and ${MAX_SHARD_BATCH} entries.` };
    }
    const specs: { name: string; sliceTarget: string | null }[] = [];
    for (let i = 0; i < options.tasks.length; i += 1) {
      const candidate = `${baseCheck.name}-${i + 1}`;
      const check = validateWorkerName(candidate);
      if (!check.ok) return check;
      const target = (options.tasks[i] ?? "").trim();
      if (target === "") {
        return { ok: false, reason: `Shard task at index ${i} must be non-empty.` };
      }
      specs.push({ name: check.name, sliceTarget: target });
    }
    return { ok: true, specs };
  }

  const count = options.n ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > MAX_SHARD_BATCH) {
    return { ok: false, reason: `n must be an integer between 1 and ${MAX_SHARD_BATCH}.` };
  }
  if (count === 1) {
    return { ok: true, specs: [{ name: baseCheck.name, sliceTarget: null }] };
  }
  const specs: { name: string; sliceTarget: string | null }[] = [];
  for (let i = 1; i <= count; i += 1) {
    const candidate = `${baseCheck.name}-${i}`;
    const check = validateWorkerName(candidate);
    if (!check.ok) return check;
    specs.push({ name: check.name, sliceTarget: null });
  }
  return { ok: true, specs };
}

/**
 * Linear scanner that replaces Markdown fenced code blocks (3+ leading `` ` `` or `~`, including unclosed
 * EOF fences and 4+-backtick wrappers) and matching-length inline backtick spans with spaces so code examples
 * never trigger `@mention` wakeups.
 */
export function stripMarkdownCode(text: string): string {
  const out: string[] = [];
  const lines = text.split(/\r?\n/u);
  let fenceChar = "";
  let fenceLen = 0;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li] ?? "";
    const trimmedStart = line.replace(/^ {0,3}/u, "");
    if (fenceLen > 0) {
      const closeMatch =
        fenceChar === "`" ? /^(`{3,})[ \t]*$/u.exec(trimmedStart) : /^(~{3,})[ \t]*$/u.exec(trimmedStart);
      if (closeMatch !== null && (closeMatch[1]?.length ?? 0) >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      out.push(" ");
      continue;
    }

    const openBacktick = /^(`{3,})[^`]*$/u.exec(trimmedStart);
    if (openBacktick !== null) {
      fenceChar = "`";
      fenceLen = openBacktick[1]?.length ?? 3;
      out.push(" ");
      continue;
    }
    const openTilde = /^(~{3,}).*$/u.exec(trimmedStart);
    if (openTilde !== null) {
      fenceChar = "~";
      fenceLen = openTilde[1]?.length ?? 3;
      out.push(" ");
      continue;
    }

    // Inline matching-count backtick spans within a single line.
    let buf = "";
    let i = 0;
    while (i < line.length) {
      if (line[i] !== "`") {
        buf += line[i];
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
        buf += " ";
        i = closeIdx;
      } else {
        buf += line.slice(i, runEnd);
        i = runEnd;
      }
    }
    out.push(buf);
  }

  return out.join("\n");
}

const MENTION_RE = /(?<![a-zA-Z0-9._%+-])@([a-z0-9][a-z0-9_-]{0,23})(?![a-zA-Z0-9_/-])/gi;

/**
 * Extracts unique lowercased `@mention` targets (`all`, `coordinator`, `<worker>`) from a message body,
 * ignoring fenced code blocks, inline code spans, scoped npm packages (`@scope/pkg`), and email addresses.
 */
export function parseMentions(body: string): string[] {
  const cleaned = stripMarkdownCode(body);
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of cleaned.matchAll(MENTION_RE)) {
    const token = (match[1] ?? "").toLowerCase();
    if (token === "" || seen.has(token)) continue;
    seen.add(token);
    found.push(token);
  }
  return found;
}

/** Detects whether adding `dependsOn` edges from `taskId` would introduce a cycle in the task dependency graph. */
export function wouldCreateTaskCycle(
  taskId: string,
  dependsOn: readonly string[],
  existingEdges: ReadonlyMap<string, readonly string[]>,
): boolean {
  const visited = new Set<string>();
  const stack = [...dependsOn];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined) continue;
    if (cur === taskId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const next = existingEdges.get(cur);
    if (next !== undefined) {
      for (const dep of next) stack.push(dep);
    }
  }
  return false;
}
