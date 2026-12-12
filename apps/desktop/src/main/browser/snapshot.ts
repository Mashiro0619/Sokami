// Unified CDP 1.3 Accessibility Tree + durable `backendDOMNodeId` + `loaderId` ref engine.
// Supports Shadow DOM (native via AXTree), recursive OOPIF & same-process iframe inlining,
// zero-DOM-mutation cursor-interactive discovery, `aria-modal` scoping with paint-order tie-break,
// duplicate-control disambiguation hints, BFCache ref restoration, and bounded delta snapshots.

import { createHash } from "node:crypto";
import { sanitizeDisplayUrl } from "../browser-url.ts";
import { BrowserManagerError, type FrameSessionEntry, type TabCdpSession } from "./cdp-session.ts";

export interface DurableRefEntry {
  readonly ref: string;
  readonly sessionId?: string;
  readonly frameId: string;
  readonly loaderId: string;
  readonly backendDOMNodeId: number;
  readonly role: string;
  readonly name: string;
  readonly tag?: string;
  readonly value?: string;
  readonly href?: string;
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly expanded?: boolean;
  readonly allowRoleFallback: boolean;
  readonly hint?: string;
}

export interface SnapshotElementView {
  readonly ref: string;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly value?: string;
  readonly href?: string;
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly expanded?: boolean;
  readonly hint?: string;
  readonly frameId?: string;
}

export interface SnapshotDiffHunk {
  readonly startLine: number;
  readonly deleteCount: number;
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

export interface SnapshotDeltaPayload {
  readonly kind: "unchanged" | "delta" | "full";
  readonly revision: number;
  readonly baseRevision?: number;
  readonly addedRefs?: readonly string[];
  readonly removedRefs?: readonly string[];
  readonly changedRefs?: readonly string[];
  readonly treeChange?: {
    readonly startLine: number;
    readonly deleteCount: number;
    readonly lines: readonly string[];
  };
  readonly hunks?: readonly SnapshotDiffHunk[];
}

export interface RawCdpAxNode {
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly backendDOMNodeId?: number;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly value?: { readonly value?: unknown };
  readonly properties?: readonly {
    readonly name: string;
    readonly value?: { readonly value?: unknown };
  }[];
  readonly childIds?: readonly string[];
}

export interface SnapshotBaseline {
  readonly revision: number;
  readonly url: string;
  readonly optionsKey: string;
  readonly tree: string;
  readonly refs: ReadonlyMap<string, string>;
  readonly textHash?: string;
}

const INTERACTIVE_AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "slider",
  "spinbutton",
  "treeitem",
  "gridcell",
]);

const SKIP_WRAPPER_ROLES = new Set([
  "none",
  "generic",
  "GenericContainer",
  "InlineTextBox",
  "LayoutTable",
  "paragraph",
]);

const MAX_IFRAME_SNAPSHOT_DEPTH = 4;
const MAX_BFCACHE_ARCHIVE = 6;
const MAX_DELTA_BYTES = 512 * 1024;
const MAX_DELTA_LINES = 20_000;
const DELTA_DEADLINE_MS = 50;
const DELTA_SIZE_RATIO_LIMIT = 0.7;

function cleanText(raw: unknown, maxLen = 140): string {
  if (typeof raw !== "string") return "";
  const normalized = raw
    .replace(/\u00a0/gu, " ")
    .replace(/[\ufeff\u200b-\u200d\u2060]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
}

/** Pure helper: resolves collisions among duplicate `(role, name)` controls using bounded icon/img/key/row hints. */
export function computeDisambiguationSuffixes(
  items: readonly {
    readonly ref: string;
    readonly role: string;
    readonly name: string;
    readonly icon?: string;
    readonly img?: string;
    readonly key?: string;
    readonly row?: string;
  }[],
): Map<string, string> {
  const result = new Map<string, string>();
  const groups = new Map<string, Array<(typeof items)[number]>>();
  for (const item of items) {
    const k = `${item.role}\0${item.name.toLowerCase()}`;
    const list = groups.get(k);
    if (list !== undefined) list.push(item);
    else groups.set(k, [item]);
  }

  for (const group of groups.values()) {
    if (group.length <= 1 && (group[0]?.name ?? "") !== "") continue;
    const initial = group.map((item) => {
      const parts: string[] = [];
      if (item.icon) parts.push(`icon:${item.icon.slice(0, 28)}`);
      if (item.img) parts.push(`img:${item.img.slice(0, 28)}`);
      if (item.key) parts.push(`key:${item.key.slice(0, 32)}`);
      return { item, base: parts.join(" "), row: item.row ?? "" };
    });

    // If `base` still collides within the group, extract a 45-char sliding window around the first differing row char.
    const byBase = new Map<string, typeof initial>();
    for (const entry of initial) {
      const list = byBase.get(entry.base);
      if (list !== undefined) list.push(entry);
      else byBase.set(entry.base, [entry]);
    }
    for (const collided of byBase.values()) {
      if (collided.length === 1) {
        const only = collided[0];
        if (only !== undefined && only.base !== "") result.set(only.item.ref, only.base);
        continue;
      }
      const rows = collided.map((c) => c.row);
      let diffPos = 0;
      const minLen = Math.min(...rows.map((r) => r.length));
      while (diffPos < minLen && rows.every((r) => r[diffPos] === rows[0]?.[diffPos])) {
        diffPos += 1;
      }
      collided.forEach((entry, idx) => {
        const parts: string[] = [];
        if (entry.base !== "") parts.push(entry.base);
        if (entry.row !== "") {
          const start = Math.max(0, diffPos - 12);
          const snippet = entry.row.slice(start, start + 45).trim();
          if (snippet !== "") parts.push(`in:${snippet}`);
        }
        if (parts.length === 0) parts.push(`#${idx + 1}`);
        result.set(entry.item.ref, parts.join(" "));
      });
    }
  }
  return result;
}

/** Pure helper: computes a bounded delta snapshot (`unchanged` | `delta` | `full`) respecting the 70% size cap. */
export function computeSnapshotDelta(
  prev: SnapshotBaseline | null,
  next: {
    readonly revision: number;
    readonly url: string;
    readonly optionsKey: string;
    readonly tree: string;
    readonly refs: ReadonlyMap<string, string>;
    readonly textHash?: string;
    readonly forceFull?: boolean;
  },
): SnapshotDeltaPayload {
  if (next.forceFull === true || prev === null || prev.url !== next.url || prev.optionsKey !== next.optionsKey) {
    return { kind: "full", revision: next.revision };
  }
  const textUnchanged = prev.textHash === undefined || next.textHash === undefined || prev.textHash === next.textHash;
  if (prev.tree === next.tree && prev.refs.size === next.refs.size) {
    let refsEqual = true;
    for (const [k, v] of next.refs) {
      if (prev.refs.get(k) !== v) {
        refsEqual = false;
        break;
      }
    }
    if (refsEqual) {
      if (textUnchanged) {
        return { kind: "unchanged", revision: next.revision, baseRevision: prev.revision };
      }
      // Visible text changed while AX tree & refs stayed identical (e.g. includeAxTree: false or text-only mutation).
      return { kind: "full", revision: next.revision };
    }
  }
  if (next.tree === "" && prev.tree === "") {
    return { kind: "full", revision: next.revision };
  }
  if (Buffer.byteLength(next.tree, "utf8") > MAX_DELTA_BYTES) {
    return { kind: "full", revision: next.revision };
  }

  const prevLines = prev.tree.split("\n");
  const nextLines = next.tree.split("\n");
  if (prevLines.length > MAX_DELTA_LINES || nextLines.length > MAX_DELTA_LINES) {
    return { kind: "full", revision: next.revision };
  }

  const deadline = Date.now() + DELTA_DEADLINE_MS;
  let prefix = 0;
  const maxPrefix = Math.min(prevLines.length, nextLines.length);
  while (prefix < maxPrefix && prevLines[prefix] === nextLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = Math.min(prevLines.length - prefix, nextLines.length - prefix);
  while (suffix < maxSuffix && prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]) {
    suffix += 1;
  }

  const deleteCount = prevLines.length - prefix - suffix;
  const insertedLines = nextLines.slice(prefix, nextLines.length - suffix);

  const addedRefs: string[] = [];
  const removedRefs: string[] = [];
  const changedRefs: string[] = [];
  for (const [ref, sig] of next.refs) {
    const oldSig = prev.refs.get(ref);
    if (oldSig === undefined) addedRefs.push(ref);
    else if (oldSig !== sig) changedRefs.push(ref);
  }
  for (const ref of prev.refs.keys()) {
    if (!next.refs.has(ref)) removedRefs.push(ref);
  }

  const hunks: SnapshotDiffHunk[] = [];
  if (Date.now() <= deadline && deleteCount <= 400 && insertedLines.length <= 400) {
    const removedSlice = prevLines.slice(prefix, prefix + deleteCount);
    hunks.push({
      startLine: prefix,
      deleteCount,
      removed: removedSlice,
      added: insertedLines,
    });
  }

  const candidate: SnapshotDeltaPayload = {
    kind: "delta",
    revision: next.revision,
    baseRevision: prev.revision,
    ...(addedRefs.length > 0 ? { addedRefs } : {}),
    ...(removedRefs.length > 0 ? { removedRefs } : {}),
    ...(changedRefs.length > 0 ? { changedRefs } : {}),
    treeChange: {
      startLine: prefix,
      deleteCount,
      lines: insertedLines,
    },
    ...(hunks.length > 0 ? { hunks } : {}),
  };

  const serializedDeltaSize = JSON.stringify(candidate).length;
  if (next.tree.length > 0 && serializedDeltaSize >= next.tree.length * DELTA_SIZE_RATIO_LIMIT) {
    return { kind: "full", revision: next.revision };
  }
  return candidate;
}

interface FrameRefBucket {
  readonly loaderId: string;
  readonly byBackendId: Map<number, string>;
}

/** Per-tab durable ref registry keyed by `(sessionId, frameId)` with BFCache LRU archive. */
export class TabRefStore {
  private counter = 0;
  private revision = 0;
  private readonly frameBuckets = new Map<string, FrameRefBucket>();
  private readonly refsById = new Map<string, DurableRefEntry>();
  private readonly bfCacheArchive = new Map<
    string,
    { readonly frameBuckets: Map<string, FrameRefBucket>; readonly refsById: Map<string, DurableRefEntry> }
  >();
  private lastBaseline: SnapshotBaseline | null = null;
  private lastMainFrameKey: string | null = null;

  private frameKey(sessionId: string | undefined, frameId: string): string {
    return `${sessionId ?? "top"}:${frameId}`;
  }

  nextRevision(): number {
    this.revision += 1;
    return this.revision;
  }

  get baseline(): SnapshotBaseline | null {
    return this.lastBaseline;
  }

  setBaseline(baseline: SnapshotBaseline): void {
    this.lastBaseline = baseline;
  }

  /** Archives current refs before navigation so BFCache restores keep exact `backendDOMNodeId` identity. */
  archiveForMainFrame(frameId: string, loaderId: string): void {
    if (frameId === "" || loaderId === "" || this.refsById.size === 0) return;
    const key = `${frameId}:${loaderId}`;
    this.bfCacheArchive.delete(key);
    this.bfCacheArchive.set(key, {
      frameBuckets: new Map(
        [...this.frameBuckets.entries()].map(([k, v]) => [
          k,
          { loaderId: v.loaderId, byBackendId: new Map(v.byBackendId) },
        ]),
      ),
      refsById: new Map(this.refsById),
    });
    while (this.bfCacheArchive.size > MAX_BFCACHE_ARCHIVE) {
      const oldest = this.bfCacheArchive.keys().next().value;
      if (oldest === undefined) break;
      this.bfCacheArchive.delete(oldest);
    }
  }

  /** Restores BFCache ref mappings with `allowRoleFallback = false` (exact `backendDOMNodeId` only). */
  restoreFromBfCache(frameId: string, loaderId: string): boolean {
    const key = `${frameId}:${loaderId}`;
    const archived = this.bfCacheArchive.get(key);
    if (archived === undefined) return false;
    this.frameBuckets.clear();
    for (const [k, v] of archived.frameBuckets) {
      this.frameBuckets.set(k, { loaderId: v.loaderId, byBackendId: new Map(v.byBackendId) });
    }
    this.refsById.clear();
    for (const [ref, entry] of archived.refsById) {
      this.refsById.set(ref, { ...entry, allowRoleFallback: false });
    }
    this.lastMainFrameKey = key;
    return true;
  }

  /** Allocates or reuses a durable `@eN` ref for `(sessionId, frameId, loaderId, backendDOMNodeId)`. */
  allocateRef(params: {
    readonly sessionId?: string;
    readonly frameId: string;
    readonly loaderId: string;
    readonly backendDOMNodeId: number;
    readonly role: string;
    readonly name: string;
    readonly tag?: string;
    readonly value?: string;
    readonly href?: string;
    readonly disabled?: boolean;
    readonly checked?: boolean;
    readonly expanded?: boolean;
    readonly hint?: string;
  }): DurableRefEntry {
    const fk = this.frameKey(params.sessionId, params.frameId);
    const documentIsKnown = params.loaderId !== "";
    let bucket = this.frameBuckets.get(fk);
    if (!documentIsKnown || bucket === undefined || bucket.loaderId !== params.loaderId) {
      // Document loader changed: retire stale refs from that frame bucket.
      if (bucket !== undefined) {
        for (const oldRef of bucket.byBackendId.values()) {
          this.refsById.delete(oldRef);
        }
      }
      bucket = { loaderId: params.loaderId, byBackendId: new Map() };
      this.frameBuckets.set(fk, bucket);
    }

    let ref = documentIsKnown ? bucket.byBackendId.get(params.backendDOMNodeId) : undefined;
    if (ref === undefined) {
      this.counter += 1;
      ref = `@e${this.counter}`;
      if (documentIsKnown) {
        bucket.byBackendId.set(params.backendDOMNodeId, ref);
      }
    }

    const entry: DurableRefEntry = {
      ref,
      ...(params.sessionId !== undefined ? { sessionId: params.sessionId } : {}),
      frameId: params.frameId,
      loaderId: params.loaderId,
      backendDOMNodeId: params.backendDOMNodeId,
      role: params.role,
      name: params.name,
      ...(params.tag !== undefined ? { tag: params.tag } : {}),
      ...(params.value !== undefined ? { value: params.value } : {}),
      ...(params.href !== undefined ? { href: params.href } : {}),
      ...(params.disabled !== undefined ? { disabled: params.disabled } : {}),
      ...(params.checked !== undefined ? { checked: params.checked } : {}),
      ...(params.expanded !== undefined ? { expanded: params.expanded } : {}),
      ...(params.hint !== undefined ? { hint: params.hint } : {}),
      allowRoleFallback: documentIsKnown,
    };
    this.refsById.set(ref, entry);
    return entry;
  }

  noteMainFrame(frameId: string, loaderId: string): void {
    const key = `${frameId}:${loaderId}`;
    if (this.lastMainFrameKey !== null && this.lastMainFrameKey !== key) {
      const [oldFrame, oldLoader] = this.lastMainFrameKey.split(":");
      if (oldFrame && oldLoader) this.archiveForMainFrame(oldFrame, oldLoader);
    }
    this.lastMainFrameKey = key;
  }

  lookup(rawRef: string): DurableRefEntry | undefined {
    const trimmed = rawRef.trim();
    const normalized = trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
    return this.refsById.get(normalized);
  }

  listAll(): DurableRefEntry[] {
    return [...this.refsById.values()];
  }

  clear(): void {
    this.frameBuckets.clear();
    this.refsById.clear();
    this.lastBaseline = null;
  }
}

export interface PureAxOutlineInput {
  readonly nodes: readonly RawCdpAxNode[];
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly scopeBackendIds?: ReadonlySet<number>;
  readonly modalRootNodeId?: string;
}

export interface PureAxOutlineEntry {
  readonly nodeId: string;
  readonly backendDOMNodeId?: number;
  readonly role: string;
  readonly name: string;
  readonly value: string;
  readonly flags: readonly string[];
  readonly interactive: boolean;
  readonly depth: number;
  readonly isIframe: boolean;
  readonly isProtected: boolean;
}

/** Pure algorithm: converts raw CDP AX nodes into a normalized, password-redacted, StaticText-merged flat outline. */
export function buildUnifiedAxOutline(input: PureAxOutlineInput): {
  readonly entries: readonly PureAxOutlineEntry[];
  readonly truncated: boolean;
} {
  const maxNodes = Math.max(10, Math.min(400, input.maxNodes ?? 160));
  const maxDepth = Math.max(2, Math.min(14, input.maxDepth ?? 10));
  if (input.nodes.length === 0) return { entries: [], truncated: false };

  const byId = new Map<string, RawCdpAxNode>();
  const referenced = new Set<string>();
  for (const n of input.nodes) {
    byId.set(n.nodeId, n);
    if (n.childIds !== undefined) {
      for (const cid of n.childIds) referenced.add(cid);
    }
  }
  const startNodes =
    input.modalRootNodeId !== undefined && byId.has(input.modalRootNodeId)
      ? [byId.get(input.modalRootNodeId) as RawCdpAxNode]
      : input.nodes.filter((n) => !referenced.has(n.nodeId));
  const roots = startNodes.length > 0 ? startNodes : [input.nodes[0] as RawCdpAxNode];

  const entries: PureAxOutlineEntry[] = [];
  const visited = new Set<string>();
  let truncated = false;

  const visit = (
    node: RawCdpAxNode,
    depth: number,
    inheritedProtected: boolean,
    parentName: string,
    inScope: boolean,
  ): void => {
    if (visited.has(node.nodeId)) return;
    visited.add(node.nodeId);
    if (entries.length >= maxNodes) {
      truncated = true;
      return;
    }

    const rawRole = typeof node.role?.value === "string" ? node.role.value : "";
    const role = rawRole === "IframePresentational" ? "Iframe" : rawRole;
    if (role === "InlineTextBox") return;

    const props = node.properties ?? [];
    const nodeProtected = inheritedProtected || props.some((p) => p.name === "protected" && p.value?.value === true);
    const matchesScope =
      input.scopeBackendIds === undefined ||
      inScope ||
      (node.backendDOMNodeId !== undefined && input.scopeBackendIds.has(node.backendDOMNodeId));

    const rawName = cleanText(node.name?.value);
    const rawVal = cleanText(node.value?.value, 80);
    const name = inheritedProtected && rawName !== "" ? "[redacted]" : rawName;
    const value = nodeProtected && rawVal !== "" ? "[redacted]" : rawVal;

    const flags: string[] = [];
    for (const prop of props) {
      if (prop.name === "focused" && prop.value?.value === true) flags.push("focused");
      else if (prop.name === "disabled" && prop.value?.value === true) flags.push("disabled");
      else if (prop.name === "expanded" && typeof prop.value?.value === "boolean") {
        flags.push(prop.value.value ? "expanded" : "collapsed");
      } else if (prop.name === "checked" && (prop.value?.value === "true" || prop.value?.value === true)) {
        flags.push("checked");
      } else if (prop.name === "selected" && prop.value?.value === true) {
        flags.push("selected");
      } else if (prop.name === "modal" && prop.value?.value === true) {
        flags.push("modal");
      } else if (prop.name === "level" && typeof prop.value?.value === "number") {
        flags.push(`level=${prop.value.value}`);
      }
    }

    const ignored = node.ignored === true && role !== "RootWebArea";
    const lowerRole = role.toLowerCase();
    const interactive = !ignored && INTERACTIVE_AX_ROLES.has(lowerRole) && node.backendDOMNodeId !== undefined;
    const isIframe = !ignored && lowerRole === "iframe";
    const redundantStaticText = role === "StaticText" && name !== "" && name === parentName;

    const meaningful =
      matchesScope &&
      !ignored &&
      !redundantStaticText &&
      role !== "" &&
      (!SKIP_WRAPPER_ROLES.has(role) || name !== "" || value !== "" || flags.length > 0 || interactive || isIframe);

    let nextDepth = depth;
    if (meaningful) {
      // Merge adjacent sibling StaticText entries at the same depth.
      const prev = entries[entries.length - 1];
      if (
        role === "StaticText" &&
        prev !== undefined &&
        prev.role === "StaticText" &&
        prev.depth === depth &&
        name !== "" &&
        !nodeProtected &&
        !prev.isProtected
      ) {
        entries[entries.length - 1] = {
          ...prev,
          name: `${prev.name} ${name}`.slice(0, 220),
        };
      } else {
        entries.push({
          nodeId: node.nodeId,
          ...(node.backendDOMNodeId !== undefined ? { backendDOMNodeId: node.backendDOMNodeId } : {}),
          role,
          name,
          value,
          flags,
          interactive,
          depth: Math.min(depth, maxDepth),
          isIframe,
          isProtected: nodeProtected,
        });
      }
      nextDepth = depth + 1;
    }

    if (nextDepth > maxDepth || node.childIds === undefined) return;
    for (const cid of node.childIds) {
      if (entries.length >= maxNodes) {
        truncated = true;
        return;
      }
      const child = byId.get(cid);
      if (child !== undefined) {
        visit(child, nextDepth, nodeProtected, name || parentName, matchesScope);
      }
    }
  };

  for (const root of roots) {
    visit(root, 0, false, "", input.scopeBackendIds === undefined);
    if (truncated) break;
  }

  return { entries, truncated };
}

/** Collects backendNodeIds inside elements matching `selector` (piercing shadow roots & contentDocument). */
async function collectSelectorScopeBackendIds(
  cdp: TabCdpSession,
  selector: string,
  sessionId: string | undefined,
  signal?: AbortSignal,
): Promise<Set<number> | null> {
  const objectGroup = `sokami-scope-${Date.now()}`;
  const selJson = JSON.stringify(selector);
  try {
    const evalRes = await cdp.send<{
      readonly result?: { readonly objectId?: string };
      readonly exceptionDetails?: unknown;
    }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const all = Array.from(document.querySelectorAll(${selJson}));
          return all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
        })()`,
        returnByValue: false,
        objectGroup,
      },
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 4_000,
      },
    );
    if (evalRes.exceptionDetails !== undefined) {
      throw new BrowserManagerError("platform.browser_failed", `Invalid CSS selector: ${selector}`);
    }
    const arrObjId = evalRes.result?.objectId;
    if (arrObjId === undefined) return null;

    const props = await cdp.send<{
      readonly result?: readonly { readonly name: string; readonly value?: { readonly objectId?: string } }[];
    }>(
      "Runtime.getProperties",
      { objectId: arrObjId, ownProperties: true },
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 4_000,
      },
    );

    const ids = new Set<number>();
    const collectDom = (node: Record<string, unknown> | undefined): void => {
      if (node === undefined) return;
      if (typeof node.backendNodeId === "number") ids.add(node.backendNodeId);
      if (Array.isArray(node.children)) {
        for (const c of node.children) collectDom(c as Record<string, unknown>);
      }
      if (Array.isArray(node.shadowRoots)) {
        for (const s of node.shadowRoots) collectDom(s as Record<string, unknown>);
      }
      if (typeof node.contentDocument === "object" && node.contentDocument !== null) {
        collectDom(node.contentDocument as Record<string, unknown>);
      }
    };

    for (const prop of props.result ?? []) {
      if (!/^\d+$/u.test(prop.name) || prop.value?.objectId === undefined) continue;
      const desc = await cdp
        .send<{ readonly node?: Record<string, unknown> }>(
          "DOM.describeNode",
          { objectId: prop.value.objectId, depth: -1, pierce: true },
          {
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 4_000,
          },
        )
        .catch(() => null);
      collectDom(desc?.node);
    }
    return ids.size > 0 ? ids : null;
  } finally {
    void cdp
      .send(
        "Runtime.releaseObjectGroup",
        { objectGroup },
        {
          ...(sessionId !== undefined ? { sessionId } : {}),
          timeoutMs: 2_000,
        },
      )
      .catch(() => {});
  }
}

/** Detects the topmost visible `aria-modal="true"` dialog node using visibility validation + paint-order tie-breaking. */
async function detectTopVisibleModal(
  cdp: TabCdpSession,
  nodes: readonly RawCdpAxNode[],
  sessionId: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const modalCandidates = nodes.filter((n) => {
    if (n.ignored === true || n.backendDOMNodeId === undefined) return false;
    const role = typeof n.role?.value === "string" ? n.role.value.toLowerCase() : "";
    if (role !== "dialog" && role !== "alertdialog") return false;
    return (n.properties ?? []).some((p) => p.name === "modal" && p.value?.value === true);
  });
  if (modalCandidates.length === 0) return undefined;

  const visible: RawCdpAxNode[] = [];
  for (const cand of modalCandidates) {
    if (cand.backendDOMNodeId === undefined) continue;
    const resolved = await cdp
      .send<{ readonly object?: { readonly objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId: cand.backendDOMNodeId },
        {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 2_500,
        },
      )
      .catch(() => null);
    const objId = resolved?.object?.objectId;
    if (objId === undefined) continue;
    try {
      const check = await cdp
        .send<{ readonly result?: { readonly value?: boolean } }>(
          "Runtime.callFunctionOn",
          {
            objectId: objId,
            returnByValue: true,
            functionDeclaration: `function() {
              if (!this || !this.isConnected) return false;
              if (this.tagName === 'DIALOG' && !this.open) return false;
              const style = window.getComputedStyle(this);
              if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
              if (typeof this.checkVisibility === 'function' && !this.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
              const r = this.getBoundingClientRect();
              return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
            }`,
          },
          {
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 2_500,
          },
        )
        .catch(() => null);
      if (check?.result?.value === true) visible.push(cand);
    } finally {
      void cdp
        .send(
          "Runtime.releaseObject",
          { objectId: objId },
          {
            ...(sessionId !== undefined ? { sessionId } : {}),
            timeoutMs: 1_500,
          },
        )
        .catch(() => {});
    }
  }

  if (visible.length === 0) return undefined;
  if (visible.length === 1) return visible[0]?.nodeId;

  // Tie-break multiple visible modals via `DOMSnapshot.captureSnapshot` paintOrders; fallback to last in AX order.
  try {
    const paintSnap = await cdp.send<{
      readonly documents?: readonly {
        readonly nodes?: { readonly backendNodeId?: readonly number[] };
        readonly layout?: { readonly nodeIndex?: readonly number[]; readonly paintOrders?: readonly number[] };
      }[];
    }>(
      "DOMSnapshot.captureSnapshot",
      { computedStyles: [], includePaintOrder: true },
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 3_000,
      },
    );
    const doc = paintSnap.documents?.[0];
    const backendIds = doc?.nodes?.backendNodeId ?? [];
    const nodeIndices = doc?.layout?.nodeIndex ?? [];
    const paintOrders = doc?.layout?.paintOrders ?? [];
    const paintByBackend = new Map<number, number>();
    for (let i = 0; i < nodeIndices.length; i += 1) {
      const ni = nodeIndices[i];
      const po = paintOrders[i];
      if (ni !== undefined && po !== undefined) {
        const bid = backendIds[ni];
        if (bid !== undefined) paintByBackend.set(bid, Math.max(paintByBackend.get(bid) ?? -1, po));
      }
    }
    let best = visible[visible.length - 1] as RawCdpAxNode;
    let bestOrder = paintByBackend.get(best.backendDOMNodeId ?? -1) ?? -1;
    for (const v of visible) {
      const po = paintByBackend.get(v.backendDOMNodeId ?? -1) ?? -1;
      if (po > bestOrder) {
        bestOrder = po;
        best = v;
      }
    }
    return best.nodeId;
  } catch {
    return visible[visible.length - 1]?.nodeId;
  }
}

interface CursorCandidate {
  readonly backendDOMNodeId: number;
  readonly tag: string;
  readonly role: string;
  readonly name: string;
  readonly checked?: boolean;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** Zero-DOM-mutation scan for cursor-interactive custom controls (clickable divs, shadow elements, hidden radio/checkbox labels). */
async function scanCursorInteractive(
  cdp: TabCdpSession,
  coveredBackendIds: ReadonlySet<number>,
  sessionId: string | undefined,
  maxItems: number,
  signal?: AbortSignal,
  rootBackendNodeId?: number,
): Promise<CursorCandidate[]> {
  const objectGroup = `sokami-cursor-${Date.now()}`;
  const limit = Math.max(10, Math.min(80, maxItems));
  const scanBody = `
          const NATIVE_SKIP = new Set(['a','button','input','select','textarea','details','summary']);
          const INTERACTIVE_ROLES = new Set(['button','link','textbox','searchbox','checkbox','radio','switch','combobox','listbox','option','menuitem','tab','slider']);
          const infos = [];
          const els = [];
          const seen = new Set();
          function walk(root) {
            if (!root || infos.length >= ${limit}) return;
            const list = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (const el of list) {
              if (infos.length >= ${limit}) break;
              if (el.shadowRoot) walk(el.shadowRoot);
              if (seen.has(el)) continue;
              const tag = el.tagName ? el.tagName.toLowerCase() : '';
              if (NATIVE_SKIP.has(tag)) continue;
              if (el.hidden || el.getAttribute('aria-hidden') === 'true') continue;
              const explicitRole = (el.getAttribute('role') || '').toLowerCase();
              if (INTERACTIVE_ROLES.has(explicitRole)) continue;
              const style = window.getComputedStyle(el);
              if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
              const rect = el.getBoundingClientRect();
              if (rect.width < 2 || rect.height < 2) continue;
              const hasPointer = style.cursor === 'pointer';
              const parent = el.assignedSlot || el.parentElement || (el.parentNode && el.parentNode.host) || null;
              const inheritedPointer = hasPointer && parent && window.getComputedStyle(parent).cursor === 'pointer';
              const hasClick = el.hasAttribute('onclick') || typeof el.onclick === 'function';
              const tabIdx = el.getAttribute('tabindex');
              const isTabbable = tabIdx !== null && tabIdx !== '-1';
              const ce = el.getAttribute('contenteditable');
              const isCe = ce === '' || ce === 'true';
              if (!((hasPointer && !inheritedPointer) || hasClick || isTabbable || isCe)) continue;
              // Detect hidden radio/checkbox promoted via custom label wrapper
              let promotedRole = isCe ? 'textbox' : 'button';
              let checked;
              const hiddenInput = el.querySelector('input[type="checkbox"], input[type="radio"]');
              if (hiddenInput) {
                const hs = window.getComputedStyle(hiddenInput);
                if (hiddenInput.hidden || hs.display === 'none' || hs.visibility === 'hidden') {
                  promotedRole = hiddenInput.type === 'radio' ? 'radio' : 'checkbox';
                  checked = Boolean(hiddenInput.checked);
                }
              }
              const name = (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.textContent || '')
                .replace(/\\s+/g, ' ').trim().slice(0, 100);
              if (!name && !isCe && !hiddenInput) continue;
              seen.add(el);
              els.push(el);
              infos.push({
                tag,
                role: promotedRole,
                name,
                checked,
                rect: { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
              });
            }
          }
  `;
  let scopedRootObjId: string | undefined;
  try {
    let evalRes: { readonly result?: { readonly objectId?: string } };
    if (rootBackendNodeId !== undefined) {
      const resolvedRoot = await cdp
        .send<{ readonly object?: { readonly objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: rootBackendNodeId, objectGroup },
          {
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 2_500,
          },
        )
        .catch(() => null);
      scopedRootObjId = resolvedRoot?.object?.objectId;
      if (scopedRootObjId === undefined) return [];
      evalRes = await cdp.send<{ readonly result?: { readonly objectId?: string } }>(
        "Runtime.callFunctionOn",
        {
          objectId: scopedRootObjId,
          functionDeclaration: `function() { ${scanBody} if (this) walk(this); return { infos, els }; }`,
          returnByValue: false,
          objectGroup,
        },
        {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 4_000,
        },
      );
    } else {
      evalRes = await cdp.send<{ readonly result?: { readonly objectId?: string } }>(
        "Runtime.evaluate",
        {
          expression: `(() => { ${scanBody} if (document.body) walk(document.body); return { infos, els }; })()`,
          returnByValue: false,
          objectGroup,
        },
        {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 4_000,
        },
      );
    }
    const rootId = evalRes.result?.objectId;
    if (rootId === undefined) return [];

    const topProps = await cdp.send<{
      readonly result?: readonly { readonly name: string; readonly value?: { readonly objectId?: string } }[];
    }>(
      "Runtime.getProperties",
      { objectId: rootId, ownProperties: true },
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 3_000,
      },
    );
    const infosObjId = topProps.result?.find((p) => p.name === "infos")?.value?.objectId;
    const elsObjId = topProps.result?.find((p) => p.name === "els")?.value?.objectId;
    if (infosObjId === undefined || elsObjId === undefined) return [];

    const infosVal = await cdp.send<{
      readonly result?: {
        readonly value?: readonly Omit<CursorCandidate, "backendDOMNodeId">[];
      };
    }>(
      "Runtime.callFunctionOn",
      { objectId: infosObjId, functionDeclaration: "function() { return this; }", returnByValue: true },
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 3_000,
      },
    );
    const infos = infosVal.result?.value ?? [];
    if (infos.length === 0) return [];

    const elsProps = await cdp.send<{
      readonly result?: readonly { readonly name: string; readonly value?: { readonly objectId?: string } }[];
    }>(
      "Runtime.getProperties",
      { objectId: elsObjId, ownProperties: true },
      {
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 3_000,
      },
    );

    const out: CursorCandidate[] = [];
    for (const prop of elsProps.result ?? []) {
      if (!/^\d+$/u.test(prop.name) || prop.value?.objectId === undefined) continue;
      const idx = Number.parseInt(prop.name, 10);
      const info = infos[idx];
      if (info === undefined) continue;
      const desc = await cdp
        .send<{ readonly node?: { readonly backendNodeId?: number } }>(
          "DOM.describeNode",
          { objectId: prop.value.objectId, depth: 0 },
          {
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 2_000,
          },
        )
        .catch(() => null);
      const bid = desc?.node?.backendNodeId;
      if (bid === undefined || coveredBackendIds.has(bid)) continue;
      out.push({ ...info, backendDOMNodeId: bid });
    }
    return out;
  } catch {
    return [];
  } finally {
    void cdp
      .send(
        "Runtime.releaseObjectGroup",
        { objectGroup },
        {
          ...(sessionId !== undefined ? { sessionId } : {}),
          timeoutMs: 2_000,
        },
      )
      .catch(() => {});
  }
}

/** Extracts bounded `icon`/`img`/`key`/`row` disambiguation metadata ONLY for duplicate or unnamed interactive nodes. */
async function enrichDisambiguationHints(
  cdp: TabCdpSession,
  entries: DurableRefEntry[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const counts = new Map<string, number>();
  for (const e of entries) {
    const k = `${e.role}\0${e.name.toLowerCase()}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const needy = entries.filter((e) => e.name === "" || (counts.get(`${e.role}\0${e.name.toLowerCase()}`) ?? 0) > 1);
  if (needy.length === 0) return new Map();

  const rawItems: Array<{
    readonly ref: string;
    readonly role: string;
    readonly name: string;
    readonly icon?: string;
    readonly img?: string;
    readonly key?: string;
    readonly row?: string;
  }> = [];

  for (const entry of needy.slice(0, 40)) {
    const resolved = await cdp
      .send<{ readonly object?: { readonly objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId: entry.backendDOMNodeId },
        {
          ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: 1_500,
        },
      )
      .catch(() => null);
    const objectId = resolved?.object?.objectId;
    if (objectId === undefined) {
      rawItems.push({ ref: entry.ref, role: entry.role, name: entry.name });
      continue;
    }
    try {
      const hintRes = await cdp
        .send<{
          readonly result?: {
            readonly value?: {
              readonly icon?: string;
              readonly img?: string;
              readonly key?: string;
              readonly row?: string;
            };
          };
        }>(
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration: `function() {
              const el = this;
              if (!el || el.nodeType !== 1) return {};
              let icon = '';
              const svgUse = el.querySelector('svg use');
              if (svgUse) icon = (svgUse.getAttribute('href') || svgUse.getAttribute('xlink:href') || '').replace(/^#/, '');
              if (!icon) {
                const svg = el.querySelector('svg[data-icon], svg[id]');
                if (svg) icon = svg.getAttribute('data-icon') || svg.getAttribute('id') || '';
              }
              if (!icon) {
                const cls = String(el.className || '') + ' ' + Array.from(el.querySelectorAll('svg,i,span')).slice(0,4).map(n => String(n.className || '')).join(' ');
                const m = /\\b(?:lucide|fa|bi|mdi|ri|ti|icon)-([a-z0-9-]+)/i.exec(cls);
                if (m) icon = m[1];
              }
              let img = '';
              const imgEl = el.tagName === 'IMG' ? el : el.querySelector('img[src]');
              if (imgEl) {
                const src = String(imgEl.getAttribute('src') || '');
                if (src && !src.startsWith('data:')) {
                  const stem = src.split(/[?#]/)[0].split('/').pop() || '';
                  img = stem.replace(/\\.[a-z0-9]+$/i, '');
                }
              }
              let key = el.getAttribute('data-testid') || el.getAttribute('name') || el.getAttribute('id') || '';
              if (key && !/^(?!.*\\d{3})[a-z][\\w-]*$/i.test(key)) key = '';
              let row = '';
              const container = el.closest('tr, li, article, [role="row"], [role="listitem"]');
              if (container) {
                const selfText = (el.innerText || el.textContent || '').trim();
                row = (container.innerText || container.textContent || '').replace(selfText, '').replace(/\\s+/g, ' ').trim().slice(0, 512);
              }
              return { icon, img, key, row };
            }`,
          },
          {
            ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
            ...(signal !== undefined ? { signal } : {}),
            timeoutMs: 1_500,
          },
        )
        .catch(() => null);
      const val = hintRes?.result?.value;
      rawItems.push({
        ref: entry.ref,
        role: entry.role,
        name: entry.name,
        ...(val?.icon ? { icon: val.icon } : {}),
        ...(val?.img ? { img: val.img } : {}),
        ...(val?.key ? { key: val.key } : {}),
        ...(val?.row ? { row: val.row } : {}),
      });
    } finally {
      void cdp
        .send(
          "Runtime.releaseObject",
          { objectId },
          {
            ...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
            timeoutMs: 1_000,
          },
        )
        .catch(() => {});
    }
  }
  return computeDisambiguationSuffixes(rawItems);
}

/** Captures a full or delta unified CDP 1.3 snapshot across Shadow DOM, OOPIFs, modals, and cursor-interactive controls. */
export async function captureUnifiedSnapshot(params: {
  readonly tabId: string;
  readonly cdp: TabCdpSession;
  readonly refStore: TabRefStore;
  readonly includeAxTree: boolean;
  readonly includeText: boolean;
  readonly includeCursorInteractive: boolean;
  readonly includeIframes: boolean;
  readonly modalScope: boolean;
  readonly full: boolean;
  readonly selector?: string;
  readonly maxNodes: number;
  readonly maxTextChars: number;
  readonly signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const { cdp, refStore, signal } = params;
  await cdp.ensureAttached();

  if (cdp.currentDialog !== null) {
    throw new BrowserManagerError(
      "platform.browser_failed",
      `Page is blocked by an active JavaScript ${cdp.currentDialog.type} dialog ("${cdp.currentDialog.message}"). Call browser_act(kind: "dialog") first.`,
    );
  }

  const { topFrameId, topLoaderId, frames } = await cdp.collectFrameSessions(signal);
  refStore.noteMainFrame(topFrameId, topLoaderId);

  const pageMeta = await cdp
    .send<{
      readonly result?: {
        readonly value?: {
          readonly url: string;
          readonly title: string;
          readonly viewport: {
            readonly width: number;
            readonly height: number;
            readonly scrollX: number;
            readonly scrollY: number;
          };
          readonly text: string;
          readonly textTruncated: boolean;
        };
      };
    }>(
      "Runtime.evaluate",
      {
        returnByValue: true,
        expression: `(() => {
          const SENSITIVE_AC = new Set(['current-password','new-password','one-time-code','cc-number','cc-csc','cc-exp','cc-exp-month','cc-exp-year']);
          function isSensitiveEl(el) {
            if (!el || el.nodeType !== 1) return false;
            const tag = el.tagName.toLowerCase();
            if (tag === 'input' && (el.type || '').toLowerCase() === 'password') return true;
            const ac = String(el.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\\s+/);
            for (const tok of ac) { if (SENSITIVE_AC.has(tok)) return true; }
            try {
              const st = window.getComputedStyle(el);
              const sec = st.getPropertyValue('-webkit-text-security') || st.webkitTextSecurity || 'none';
              if (sec && sec !== 'none') return true;
            } catch {}
            return false;
          }
          let text = '';
          let textTruncated = false;
          if (${JSON.stringify(params.includeText)}) {
            const root = ${params.selector ? `document.querySelector(${JSON.stringify(params.selector)})` : "document.body"};
            if (root) {
              const chunks = [];
              let total = 0;
              const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
                acceptNode(node) {
                  const p = node.parentElement;
                  if (!p) return NodeFilter.FILTER_REJECT;
                  const t = p.tagName.toLowerCase();
                  if (t === 'script' || t === 'style' || t === 'noscript' || t === 'template') return NodeFilter.FILTER_REJECT;
                  let cur = p;
                  while (cur && cur !== root.parentElement) {
                    if (isSensitiveEl(cur) || cur.hasAttribute('hidden')) return NodeFilter.FILTER_REJECT;
                    const cs = window.getComputedStyle(cur);
                    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return NodeFilter.FILTER_REJECT;
                    cur = cur.parentElement;
                  }
                  return NodeFilter.FILTER_ACCEPT;
                }
              });
              let n;
              while ((n = walker.nextNode())) {
                const piece = String(n.nodeValue || '').replace(/[ \\t]+/g, ' ').trim();
                if (!piece) continue;
                chunks.push(piece);
                total += piece.length + 1;
                if (total > ${params.maxTextChars} + 256) { textTruncated = true; break; }
              }
              const joined = chunks.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
              if (joined.length > ${params.maxTextChars}) { text = joined.slice(0, ${params.maxTextChars}); textTruncated = true; }
              else text = joined;
            }
          }
          return {
            url: location.href,
            title: document.title || '',
            viewport: {
              width: window.innerWidth,
              height: window.innerHeight,
              scrollX: Math.round(window.scrollX),
              scrollY: Math.round(window.scrollY)
            },
            text,
            textTruncated
          };
        })()`,
      },
      { ...(signal !== undefined ? { signal } : {}), timeoutMs: 6_000 },
    )
    .then((r) => r.result?.value);

  const scopeBackendIds =
    params.selector !== undefined && params.selector !== ""
      ? await collectSelectorScopeBackendIds(cdp, params.selector, undefined, signal)
      : undefined;
  const selectorFound = params.selector === undefined || params.selector === "" || scopeBackendIds !== null;

  const elements: SnapshotElementView[] = [];
  const allocatedEntries: DurableRefEntry[] = [];
  const treeLines: string[] = [];
  const coveredBackendIds = new Set<number>();
  const visitedFrames = new Set<string>();
  let totalAxNodes = 0;
  let axTruncated = false;
  let modalScoped = false;
  let modalRootBackendId: number | undefined;

  const walkFrame = async (frame: FrameSessionEntry, indentBase: number, depth: number): Promise<void> => {
    if (depth > MAX_IFRAME_SNAPSHOT_DEPTH || visitedFrames.has(frame.frameId)) return;
    visitedFrames.add(frame.frameId);

    const axParams =
      frame.isDedicatedOopif || frame.frameId === topFrameId ? { depth: 10 } : { frameId: frame.frameId, depth: 10 };
    const axRes = await cdp
      .send<{ readonly nodes?: readonly RawCdpAxNode[] }>("Accessibility.getFullAXTree", axParams, {
        ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: 6_000,
      })
      .catch(() => null);
    if (axRes?.nodes === undefined || axRes.nodes.length === 0) return;

    // Mid-capture race check: confirm the frame's `loaderId` did not change during AX capture.
    if (frame.loaderId !== "") {
      const liveLoader = await cdp.getFrameLoaderId(frame.frameId, frame.sessionId, signal).catch(() => null);
      if (liveLoader !== null && liveLoader !== "" && liveLoader !== frame.loaderId) {
        throw new BrowserManagerError(
          "platform.browser_failed",
          "Page navigated while capturing snapshot; retry browser_snapshot.",
        );
      }
    }

    let modalRootNodeId: string | undefined;
    if (depth === 0 && params.modalScope && params.selector === undefined) {
      modalRootNodeId = await detectTopVisibleModal(cdp, axRes.nodes, frame.sessionId, signal);
      if (modalRootNodeId !== undefined) {
        modalScoped = true;
        modalRootBackendId = axRes.nodes.find((n) => n.nodeId === modalRootNodeId)?.backendDOMNodeId;
      }
    }

    const outline = buildUnifiedAxOutline({
      nodes: axRes.nodes,
      maxNodes: Math.max(20, params.maxNodes - totalAxNodes),
      maxDepth: 10,
      ...(depth === 0 && scopeBackendIds !== undefined && scopeBackendIds !== null ? { scopeBackendIds } : {}),
      ...(modalRootNodeId !== undefined ? { modalRootNodeId } : {}),
    });
    if (outline.truncated) axTruncated = true;

    for (const item of outline.entries) {
      if (totalAxNodes >= params.maxNodes) {
        axTruncated = true;
        break;
      }
      totalAxNodes += 1;

      let refPrefix = "";
      if (item.interactive && item.backendDOMNodeId !== undefined) {
        coveredBackendIds.add(item.backendDOMNodeId);
        const allocated = refStore.allocateRef({
          ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
          frameId: frame.frameId,
          loaderId: frame.loaderId,
          backendDOMNodeId: item.backendDOMNodeId,
          role: item.role,
          name: item.name,
          ...(item.value !== "" ? { value: item.value } : {}),
          ...(item.flags.includes("disabled") ? { disabled: true } : {}),
          ...(item.flags.includes("checked") ? { checked: true } : {}),
          ...(item.flags.includes("expanded") ? { expanded: true } : {}),
        });
        allocatedEntries.push(allocated);
        elements.push({
          ref: allocated.ref,
          tag: item.role.toLowerCase(),
          role: item.role,
          name: item.name,
          rect: { x: 0, y: 0, width: 0, height: 0 },
          ...(item.value !== "" ? { value: item.value } : {}),
          ...(item.flags.includes("disabled") ? { disabled: true } : {}),
          ...(item.flags.includes("checked") ? { checked: true } : {}),
          ...(item.flags.includes("expanded") ? { expanded: true } : {}),
          ...(depth > 0 ? { frameId: frame.frameId } : {}),
        });
        refPrefix = `${allocated.ref} `;
      }

      const indent = "  ".repeat(Math.min(12, indentBase + item.depth));
      const parts = [`${refPrefix}[${item.role}]`];
      if (item.name !== "") parts.push(JSON.stringify(item.name));
      if (item.value !== "" && item.value !== item.name) parts.push(`value=${JSON.stringify(item.value)}`);
      if (item.flags.length > 0) parts.push(`(${item.flags.join(", ")})`);
      treeLines.push(`${indent}${parts.join(" ")}`);

      // Inline child iframe content (both same-process and OOPIF) directly under its parent Iframe node.
      if (
        item.isIframe &&
        params.includeIframes &&
        item.backendDOMNodeId !== undefined &&
        depth < MAX_IFRAME_SNAPSHOT_DEPTH
      ) {
        const desc = await cdp
          .send<{
            readonly node?: { readonly frameId?: string; readonly contentDocument?: { readonly frameId?: string } };
          }>(
            "DOM.describeNode",
            { backendNodeId: item.backendDOMNodeId, depth: 1 },
            {
              ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
              ...(signal !== undefined ? { signal } : {}),
              timeoutMs: 2_500,
            },
          )
          .catch(() => null);
        const childFrameId = desc?.node?.contentDocument?.frameId ?? desc?.node?.frameId;
        if (childFrameId !== undefined) {
          const childFrame = frames.get(childFrameId);
          if (childFrame !== undefined) {
            await walkFrame(childFrame, indentBase + item.depth + 1, depth + 1);
          }
        }
      }
    }
  };

  const topFrame = frames.get(topFrameId) ?? {
    frameId: topFrameId || "main",
    loaderId: topLoaderId,
    url: pageMeta?.url ?? "about:blank",
    name: "",
    isDedicatedOopif: false,
  };
  await walkFrame(topFrame, 0, 0);

  // Zero-DOM-mutation cursor-interactive pass on top document (scoped strictly inside modal when modalScoped).
  if (params.includeCursorInteractive && selectorFound) {
    const cursorCandidates = await scanCursorInteractive(
      cdp,
      coveredBackendIds,
      undefined,
      60,
      signal,
      modalScoped ? modalRootBackendId : undefined,
    );
    for (const c of cursorCandidates) {
      if (scopeBackendIds !== undefined && scopeBackendIds !== null && !scopeBackendIds.has(c.backendDOMNodeId)) {
        continue;
      }
      const allocated = refStore.allocateRef({
        frameId: topFrame.frameId,
        loaderId: topFrame.loaderId,
        backendDOMNodeId: c.backendDOMNodeId,
        role: c.role,
        name: c.name,
        tag: c.tag,
        ...(c.checked !== undefined ? { checked: c.checked } : {}),
      });
      allocatedEntries.push(allocated);
      elements.push({
        ref: allocated.ref,
        tag: c.tag,
        role: c.role,
        name: c.name,
        rect: c.rect,
        ...(c.checked !== undefined ? { checked: c.checked } : {}),
      });
      treeLines.push(`  ${allocated.ref} [${c.role}] ${JSON.stringify(c.name)} (cursor-interactive)`);
    }
  }

  // Enrich duplicate/unnamed controls with concise disambiguation hints.
  const hints = await enrichDisambiguationHints(cdp, allocatedEntries, signal);
  const enrichedElements = elements.map((el) => {
    const hint = hints.get(el.ref);
    return hint !== undefined ? { ...el, hint } : el;
  });
  if (hints.size > 0) {
    for (let i = 0; i < treeLines.length; i += 1) {
      const line = treeLines[i];
      if (line === undefined) continue;
      const m = /^\s*(@e\d+)\s/u.exec(line);
      if (m?.[1] !== undefined) {
        const hint = hints.get(m[1]);
        if (hint !== undefined) treeLines[i] = `${line} {${hint}}`;
      }
    }
  }

  const finalTree = params.includeAxTree ? treeLines.join("\n") : "";
  const url = sanitizeDisplayUrl(pageMeta?.url ?? topFrame.url ?? "about:blank", 2048);
  const textHash = createHash("sha256")
    .update(pageMeta?.text ?? "")
    .digest("hex");
  const optionsKey = JSON.stringify({
    ax: params.includeAxTree,
    txt: params.includeText,
    sel: params.selector ?? "",
    modal: params.modalScope,
    cur: params.includeCursorInteractive,
    ifr: params.includeIframes,
  });
  const refSigs = new Map<string, string>();
  for (const el of enrichedElements) {
    refSigs.set(
      el.ref,
      `${el.role}|${el.name}|${el.value ?? ""}|${el.checked ?? ""}|${el.disabled ?? ""}|${el.hint ?? ""}`,
    );
  }
  const revision = refStore.nextRevision();
  const delta = computeSnapshotDelta(refStore.baseline, {
    revision,
    url,
    optionsKey,
    tree: finalTree,
    refs: refSigs,
    textHash,
    forceFull: params.full,
  });
  refStore.setBaseline({ revision, url, optionsKey, tree: finalTree, refs: refSigs, textHash });

  return {
    tabId: params.tabId,
    url,
    title: pageMeta?.title ?? "",
    viewport: pageMeta?.viewport ?? { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    selectorFound,
    modalScoped,
    revision,
    delta,
    elements: delta.kind === "unchanged" ? [] : enrichedElements,
    text: delta.kind === "unchanged" ? "" : (pageMeta?.text ?? ""),
    textTruncated: delta.kind === "unchanged" ? false : (pageMeta?.textTruncated ?? false),
    ...(params.includeAxTree
      ? {
          axTree: delta.kind === "full" ? finalTree : undefined,
          axNodeCount: totalAxNodes,
          axTruncated,
        }
      : {}),
  };
}
