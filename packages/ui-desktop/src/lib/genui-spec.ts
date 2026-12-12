// Streaming Generative UI (`spec` / `json-render`) parser powered by `@json-render/core` (Apache-2.0).
// Supports both RFC-6902 JSONL patch streams (live streaming safe) and complete flat/nested JSON Spec documents.

import { compileSpecStream, nestedToFlat, type Spec } from "@json-render/core";

export const MAX_SPEC_RAW_CHARS = 128 * 1024;
export const MAX_SPEC_ELEMENTS = 200;
export const MAX_SPEC_DEPTH = 24;
export const MAX_SPEC_PATCH_LINES = 1000;
export const MAX_SPEC_TABLE_COLUMNS = 50;
export const MAX_SPEC_TABLE_ROWS = 200;
export const MAX_SPEC_LIST_ITEMS = 200;
export const MAX_SPEC_TABS = 50;
export const MAX_SPEC_TOTAL_CELLS = 2_000;
const ALLOWED_PATCH_OPS = new Set(["add", "replace", "remove"]);
const FORBIDDEN_SPEC_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

export interface ParsedGenUiSpec {
  readonly spec: Spec | null;
  readonly isPatchStream: boolean;
  readonly patchCount: number;
  readonly error?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasForbiddenOwnKey(record: Record<string, unknown>): boolean {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_SPEC_KEYS.has(key)) return true;
  }
  return false;
}

function hasForbiddenPatchPath(path: string): boolean {
  for (const seg of path.split("/")) {
    if (FORBIDDEN_SPEC_KEYS.has(seg)) return true;
  }
  return false;
}

/**
 * Computes the DOM cell/item weight of a single element and returns `null` if any per-component array cap is exceeded.
 */
function measureElementUnits(el: Record<string, unknown>): number | null {
  const props = isPlainRecord(el.props) ? el.props : undefined;
  if (props === undefined) return 0;
  switch (el.type) {
    case "Table": {
      let units = 0;
      if (props.columns !== undefined) {
        if (!Array.isArray(props.columns) || props.columns.length > MAX_SPEC_TABLE_COLUMNS) return null;
        units += props.columns.length;
      }
      if (props.rows !== undefined) {
        if (!Array.isArray(props.rows) || props.rows.length > MAX_SPEC_TABLE_ROWS) return null;
        for (const row of props.rows) {
          const cellCount = Array.isArray(row) ? row.length : isPlainRecord(row) ? Object.keys(row).length : 1;
          if (cellCount > MAX_SPEC_TABLE_COLUMNS) return null;
          units += Math.max(1, cellCount);
          if (units > MAX_SPEC_TOTAL_CELLS) return null;
        }
      }
      return units;
    }
    case "List": {
      if (props.items !== undefined) {
        if (!Array.isArray(props.items) || props.items.length > MAX_SPEC_LIST_ITEMS) return null;
        return props.items.length;
      }
      return 0;
    }
    case "Tabs": {
      if (props.tabs !== undefined) {
        if (!Array.isArray(props.tabs) || props.tabs.length > MAX_SPEC_TABS) return null;
        return props.tabs.length * 2;
      }
      return 0;
    }
    default:
      return 0;
  }
}

function validateNestedElementTree(node: unknown, depth: number, counter: { count: number; cells: number }): boolean {
  if (depth > MAX_SPEC_DEPTH || !isPlainRecord(node) || hasForbiddenOwnKey(node)) return false;
  if (typeof node.type !== "string" || node.type.trim() === "" || FORBIDDEN_SPEC_KEYS.has(node.type)) return false;
  if (node.repeat !== undefined) return false;
  counter.count += 1;
  if (counter.count > MAX_SPEC_ELEMENTS) return false;
  if (node.props !== undefined && (!isPlainRecord(node.props) || hasForbiddenOwnKey(node.props))) return false;
  const units = measureElementUnits(node);
  if (units === null) return false;
  counter.cells += units;
  if (counter.cells > MAX_SPEC_TOTAL_CELLS) return false;
  if (node.slots !== undefined) return false;
  if (node.children !== undefined) {
    if (!Array.isArray(node.children) || node.children.length > MAX_SPEC_ELEMENTS) return false;
    for (const child of node.children) {
      if (!validateNestedElementTree(child, depth + 1, counter)) return false;
    }
  }
  return true;
}

function collectElementChildKeys(element: Record<string, unknown>): string[] | null {
  const out: string[] = [];
  if (element.children !== undefined) {
    if (!Array.isArray(element.children) || element.children.length > MAX_SPEC_ELEMENTS) return null;
    for (const cid of element.children) {
      if (typeof cid !== "string" || cid.trim() === "" || FORBIDDEN_SPEC_KEYS.has(cid)) return null;
      out.push(cid);
    }
  }
  if (element.slots !== undefined) {
    if (!isPlainRecord(element.slots) || hasForbiddenOwnKey(element.slots)) return null;
    for (const slotVal of Object.values(element.slots)) {
      if (typeof slotVal === "string") {
        if (slotVal.trim() === "" || FORBIDDEN_SPEC_KEYS.has(slotVal)) return null;
        out.push(slotVal);
      } else if (Array.isArray(slotVal)) {
        for (const cid of slotVal) {
          if (typeof cid !== "string" || cid.trim() === "" || FORBIDDEN_SPEC_KEYS.has(cid)) return null;
          out.push(cid);
        }
      } else {
        return null;
      }
    }
  }
  if (out.length > MAX_SPEC_ELEMENTS) return null;
  return out;
}

function isValidSpec(candidate: unknown): candidate is Spec {
  if (!isPlainRecord(candidate) || hasForbiddenOwnKey(candidate)) return false;
  const root = candidate.root;
  if (typeof root !== "string" || root.trim() === "" || FORBIDDEN_SPEC_KEYS.has(root)) return false;
  const elements = candidate.elements;
  if (!isPlainRecord(elements) || hasForbiddenOwnKey(elements)) return false;
  if (candidate.state !== undefined && (!isPlainRecord(candidate.state) || hasForbiddenOwnKey(candidate.state))) {
    return false;
  }
  const keys = Object.keys(elements);
  if (keys.length === 0 || keys.length > MAX_SPEC_ELEMENTS) return false;
  if (!Object.hasOwn(elements, root)) return false;

  const edges = new Map<string, readonly string[]>();
  const unitCosts = new Map<string, number>();
  for (const key of keys) {
    const el = elements[key];
    if (!isPlainRecord(el) || hasForbiddenOwnKey(el)) return false;
    if (typeof el.type !== "string" || el.type.trim() === "" || FORBIDDEN_SPEC_KEYS.has(el.type)) return false;
    // Block `@json-render/react` RepeatChildren amplification (e.g. 3 nested `repeat` loops -> 100^3 subtrees).
    if (el.repeat !== undefined) return false;
    if (el.props !== undefined && (!isPlainRecord(el.props) || hasForbiddenOwnKey(el.props))) return false;
    const units = measureElementUnits(el);
    if (units === null) return false;
    const childKeys = collectElementChildKeys(el);
    if (childKeys === null) return false;
    edges.set(key, childKeys);
    unitCosts.set(key, units);
  }

  // Enforce cycle-freedom, max depth, total expanded render-node budget (`<= MAX_SPEC_ELEMENTS`), AND cumulative
  // table/list/tabs DOM cell budget (`<= MAX_SPEC_TOTAL_CELLS`) from `root` without memoization so both diamond
  // DAGs and DAG-reused heavy tables/lists are rejected cleanly.
  const visiting = new Set<string>();
  const expanded = { count: 0, cells: 0 };
  const checkExpanded = (id: string, depth: number): boolean => {
    if (depth > MAX_SPEC_DEPTH) return false;
    if (visiting.has(id)) return false;
    expanded.count += 1;
    if (expanded.count > MAX_SPEC_ELEMENTS) return false;
    expanded.cells += unitCosts.get(id) ?? 0;
    if (expanded.cells > MAX_SPEC_TOTAL_CELLS) return false;
    if (!Object.hasOwn(elements, id)) return true;
    visiting.add(id);
    for (const childId of edges.get(id) ?? []) {
      if (!checkExpanded(childId, depth + 1)) return false;
    }
    visiting.delete(id);
    return true;
  };
  if (!checkExpanded(root, 0)) return false;

  // Also ensure unreachable components contain no cycles or excessive depth.
  const verified = new Set<string>();
  const checkComponent = (id: string, depth: number): boolean => {
    if (depth > MAX_SPEC_DEPTH) return false;
    if (visiting.has(id)) return false;
    if (verified.has(id)) return true;
    if (!Object.hasOwn(elements, id)) return true;
    visiting.add(id);
    for (const childId of edges.get(id) ?? []) {
      if (!checkComponent(childId, depth + 1)) return false;
    }
    visiting.delete(id);
    verified.add(id);
    return true;
  };
  for (const key of keys) {
    if (!verified.has(key) && !checkComponent(key, 0)) return false;
  }
  return true;
}

function isNestedElement(candidate: unknown): candidate is Record<string, unknown> {
  return validateNestedElementTree(candidate, 0, { count: 0, cells: 0 });
}

/**
 * Parses a ```` ```spec ```` block into a renderable `@json-render/core` `Spec`.
 * Safely tolerates partial/incomplete trailing lines during token streaming.
 */
export function parseGenUiSpec(raw: string, isIncomplete = false): ParsedGenUiSpec {
  if (raw.length > MAX_SPEC_RAW_CHARS) {
    return {
      spec: null,
      isPatchStream: false,
      patchCount: 0,
      ...(isIncomplete ? {} : { error: `Spec input exceeds maximum ${MAX_SPEC_RAW_CHARS} characters.` }),
    };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { spec: null, isPatchStream: false, patchCount: 0 };
  }

  // 1. Try RFC-6902 JSONL patch stream (`{"op":"add","path":"/root","value":"..."}` per line).
  const lines = trimmed.split(/\r?\n/);
  const firstNonEmpty = lines.find((l) => l.trim() !== "")?.trim() ?? "";
  let looksLikePatch = false;
  if (firstNonEmpty.startsWith("{")) {
    try {
      const firstObj = JSON.parse(firstNonEmpty) as Record<string, unknown>;
      looksLikePatch = typeof firstObj.op === "string" && typeof firstObj.path === "string";
    } catch {
      looksLikePatch = firstNonEmpty.includes('"op"') && firstNonEmpty.includes('"path"');
    }
  }

  if (looksLikePatch) {
    if (lines.length > MAX_SPEC_PATCH_LINES) {
      return {
        spec: null,
        isPatchStream: true,
        patchCount: 0,
        ...(isIncomplete ? {} : { error: `Spec patch stream exceeds maximum ${MAX_SPEC_PATCH_LINES} lines.` }),
      };
    }
    const completeLines: string[] = [];
    let patchCount = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim() ?? "";
      if (line === "") continue;
      // Ignore trailing truncated line while streaming.
      if (isIncomplete && i === lines.length - 1 && !line.endsWith("}")) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        if (typeof obj.op === "string" && typeof obj.path === "string") {
          // Reject RFC-6902 `copy`/`move` ops which allow exponential pre-validation expansion in ~30 lines.
          if (!ALLOWED_PATCH_OPS.has(obj.op) || hasForbiddenPatchPath(obj.path)) {
            return {
              spec: null,
              isPatchStream: true,
              patchCount,
              ...(isIncomplete ? {} : { error: `Disallowed JSON patch operation or path on line ${i + 1}` }),
            };
          }
          completeLines.push(line);
          patchCount += 1;
        }
      } catch {
        if (!isIncomplete) {
          return {
            spec: null,
            isPatchStream: true,
            patchCount,
            error: `Invalid JSON patch on line ${i + 1}`,
          };
        }
      }
    }
    if (completeLines.length === 0) {
      return { spec: null, isPatchStream: true, patchCount: 0 };
    }
    try {
      const compiled = compileSpecStream(completeLines.join("\n"));
      if (isValidSpec(compiled)) {
        return { spec: compiled, isPatchStream: true, patchCount };
      }
      return {
        spec: null,
        isPatchStream: true,
        patchCount,
        ...(isIncomplete ? {} : { error: "Spec patch stream did not produce a valid root element." }),
      };
    } catch (error) {
      return {
        spec: null,
        isPatchStream: true,
        patchCount,
        ...(isIncomplete ? {} : { error: error instanceof Error ? error.message : String(error) }),
      };
    }
  }

  // 2. Try complete JSON object (either flat `{ root, elements, state? }` or nested `{ type, props, children }`).
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isValidSpec(parsed)) {
      return { spec: parsed, isPatchStream: false, patchCount: 1 };
    }
    if (isNestedElement(parsed)) {
      const flat = nestedToFlat(parsed);
      if (isValidSpec(flat)) {
        return { spec: flat, isPatchStream: false, patchCount: 1 };
      }
    }
    return {
      spec: null,
      isPatchStream: false,
      patchCount: 0,
      ...(isIncomplete ? {} : { error: "Spec JSON must contain `{ root, elements }` or nested `{ type, props }`." }),
    };
  } catch (error) {
    return {
      spec: null,
      isPatchStream: false,
      patchCount: 0,
      ...(isIncomplete ? {} : { error: error instanceof Error ? error.message : String(error) }),
    };
  }
}
