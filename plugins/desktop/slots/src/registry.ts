// The slot registry without React: who declares which slot, what is registered where, and the status of `root`.

import { SokamiError } from "@sokami/contracts";
import { createStore, type Source, type Store } from "@sokami/store";
import type { RootStatus, SlotKind, UndeclaredEntry } from "./types.ts";

/** `code` values of the `SokamiError` thrown by `register` and the renderer. */
export const SlotsErrorCode = {
  alreadyDeclared: "slots.already_declared",
  singleOccupied: "slots.single_occupied",
  duplicateId: "slots.duplicate_id",
  duplicateKey: "slots.duplicate_key",
  kindMismatch: "slots.kind_mismatch",
  reservedProp: "slots.reserved_prop",
  invalidSource: "slots.invalid_source",
  notDeclared: "slots.not_declared",
  containerMissing: "slots.container_missing",
} as const;
export type SlotsErrorCode = (typeof SlotsErrorCode)[keyof typeof SlotsErrorCode];

/** A source, or a function that returns the source of a key. */
export type SourceLike = Source<unknown> | ((key: never) => Source<unknown>);

/** A registration as the registry takes it: the typed surface is `Slots.register`. */
export interface RawEntry {
  readonly name: string;
  readonly id?: string | undefined;
  readonly key?: string | undefined;
  readonly order?: number | undefined;
  readonly meta?: unknown;
  readonly children?: Readonly<Record<string, SlotKind | undefined>> | undefined;
  readonly store?: unknown;
  readonly inject?: (() => object) | undefined;
}

/** One registration in the registry. Immutable; `bound` is whatever the renderer attached to it. */
export interface RegisteredEntry {
  /** Unique per registration, so that a re-registration is a new identity. */
  readonly serial: number;
  readonly slot: string;
  /** The kind its fields imply: `key` means keyed, `id` means list, neither means single. */
  readonly shape: SlotKind;
  readonly id: string | undefined;
  readonly key: string | undefined;
  readonly order: number;
  readonly meta: unknown;
  readonly plugin: string;
  /** Opaque here: the registry does not look at components. */
  readonly component: unknown;
  readonly children: Readonly<Record<string, SlotKind>>;
  readonly store: unknown;
  /** What `inject` returned, without `sources`, copied. */
  readonly props: Readonly<Record<string, unknown>>;
  readonly sources: Readonly<Record<string, SourceLike>>;
  readonly bound: unknown;
}

/** One slot: its declarer, if it has one, and its entries in rendering order. */
export interface SlotState {
  readonly declaredBy: string | undefined;
  readonly kind: SlotKind | undefined;
  readonly entries: readonly RegisteredEntry[];
}

export type RegistrySnapshot = ReadonlyMap<string, SlotState>;

/** What `entries()` reports about one entry. */
export interface EntryInfo {
  readonly order: number;
  readonly meta: unknown;
  readonly plugin: string;
  readonly id?: string;
  readonly key?: string;
}

export interface RegistryOptions {
  /** Called once per registration after every check passed; what it returns becomes `bound`. */
  bind?(entry: Omit<RegisteredEntry, "bound">): unknown;
}

export interface Registry {
  /** Immutable snapshots; one notification per microtask. */
  readonly source: Source<RegistrySnapshot>;
  /** Throws a `SokamiError` and changes nothing, or registers and returns the function that undoes it. */
  register(plugin: string, entry: RawEntry, component: unknown): () => void;
  /** The same source for the same name. */
  entries(name: string): Source<readonly EntryInfo[]>;
  /** Verifies that every slot in `children` is currently declared by `plugin` with a matching kind; throws `slots.not_declared` otherwise. */
  assertDeclared(
    plugin: string,
    children: Readonly<Record<string, SlotKind | undefined>>,
  ): Readonly<Record<string, true>>;
  /** Entries whose slot has no declarer, by slot, then by entry. */
  undeclared(): UndeclaredEntry[];
}

const RESERVED: ReadonlySet<string> = new Set(["t", "renderSlot", "useStore", "actions"]);
const NO_ENTRIES: readonly RegisteredEntry[] = Object.freeze([]);
const NO_INFOS: readonly EntryInfo[] = Object.freeze([]);

/** The name of the hook generated from a source: `sessionList` becomes `useSessionList`. */
export function hookName(source: string): string {
  return `use${source.slice(0, 1).toUpperCase()}${source.slice(1)}`;
}

function isSource(value: unknown): boolean {
  if (typeof value === "function") return true;
  if (typeof value !== "object" || value === null) return false;
  return (
    "getSnapshot" in value &&
    typeof value.getSnapshot === "function" &&
    "subscribe" in value &&
    typeof value.subscribe === "function"
  );
}

// Code unit order, not localeCompare: the same on every machine.
function compare(a: RegisteredEntry, b: RegisteredEntry): number {
  if (a.order !== b.order) return a.order - b.order;
  const left = a.id ?? a.key ?? "";
  const right = b.id ?? b.key ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

function labelOf(entry: RegisteredEntry): string | null {
  return entry.id ?? entry.key ?? null;
}

/** Creates a registry in which `root` is already declared as a single slot. */
export function createRegistry(options: RegistryOptions = {}): Registry {
  const initial: RegistrySnapshot = new Map([["root", { declaredBy: "slots", kind: "single", entries: NO_ENTRIES }]]);
  const store: Store<RegistrySnapshot> = createStore(initial, { notify: "microtask" });
  const entrySources = new Map<string, Source<readonly EntryInfo[]>>();
  const infos = new WeakMap<RegisteredEntry, EntryInfo>();
  let serial = 0;

  function fail(code: SlotsErrorCode, message: string, details: Record<string, string>): never {
    throw new SokamiError(code, message, { details });
  }

  function put(next: Map<string, SlotState>, slot: string, state: SlotState): void {
    // A slot nobody declares and nobody registered to is not kept.
    if (state.declaredBy === undefined && state.entries.length === 0) next.delete(slot);
    else next.set(slot, state);
  }

  function infoOf(entry: RegisteredEntry): EntryInfo {
    let info = infos.get(entry);
    if (info === undefined) {
      info = {
        order: entry.order,
        meta: entry.meta,
        plugin: entry.plugin,
        ...(entry.id === undefined ? {} : { id: entry.id }),
        ...(entry.key === undefined ? {} : { key: entry.key }),
      };
      infos.set(entry, info);
    }
    return info;
  }

  return {
    source: store,

    register(plugin, raw, component) {
      const snapshot = store.getSnapshot();
      const slot = raw.name;
      const children: Record<string, SlotKind> = {};
      for (const [name, kind] of Object.entries(raw.children ?? {})) if (kind !== undefined) children[name] = kind;

      // 1. The slots this entry declares.
      for (const [name, kind] of Object.entries(children)) {
        const state = snapshot.get(name);
        if (state?.declaredBy !== undefined) {
          fail(SlotsErrorCode.alreadyDeclared, `slot "${name}" is already declared`, {
            slot: name,
            declaredBy: state.declaredBy,
            plugin,
          });
        }
        const waiting = state?.entries[0]?.shape;
        if (waiting !== undefined && waiting !== kind) {
          fail(SlotsErrorCode.kindMismatch, `slot "${name}" has ${waiting} entries and is declared as ${kind}`, {
            slot: name,
            expected: waiting,
            actual: kind,
            plugin,
          });
        }
      }

      // 2. The slot it registers to. The shape of the entries stands in for the kind while nobody declares it.
      const shape: SlotKind = raw.key !== undefined ? "keyed" : raw.id !== undefined ? "list" : "single";
      const target = snapshot.get(slot);
      const others = target?.entries ?? NO_ENTRIES;
      const established = target?.kind ?? others[0]?.shape;
      if (established !== undefined && established !== shape) {
        fail(SlotsErrorCode.kindMismatch, `slot "${slot}" is ${established} and the entry is ${shape}`, {
          slot,
          expected: established,
          actual: shape,
          plugin,
        });
      }
      const first = others[0];
      if (shape === "single" && first !== undefined) {
        fail(SlotsErrorCode.singleOccupied, `slot "${slot}" already has an entry`, {
          slot,
          occupiedBy: first.plugin,
          plugin,
        });
      }
      const sameId = shape === "list" ? others.find((other) => other.id === raw.id) : undefined;
      if (sameId !== undefined && raw.id !== undefined) {
        fail(SlotsErrorCode.duplicateId, `slot "${slot}" already has an entry with id "${raw.id}"`, {
          slot,
          id: raw.id,
          registeredBy: sameId.plugin,
          plugin,
        });
      }
      const sameKey = shape === "keyed" ? others.find((other) => other.key === raw.key) : undefined;
      if (sameKey !== undefined && raw.key !== undefined) {
        fail(SlotsErrorCode.duplicateKey, `slot "${slot}" already has an entry with key "${raw.key}"`, {
          slot,
          key: raw.key,
          registeredBy: sameKey.plugin,
          plugin,
        });
      }

      // 3. What it injects. A throwing inject() leaves through here with nothing registered.
      const injected: Record<string, unknown> = { ...raw.inject?.() };
      const { sources: rawSources, ...props } = injected;
      const sources: Record<string, SourceLike> = {};
      const hooks = new Set<string>();
      if (typeof rawSources === "object" && rawSources !== null) {
        for (const [name, value] of Object.entries(rawSources)) {
          if (!isSource(value)) {
            fail(SlotsErrorCode.invalidSource, `source "${name}" is neither a source nor a function`, {
              slot,
              source: name,
              plugin,
            });
          }
          sources[name] = value;
          hooks.add(hookName(name));
        }
      }
      for (const prop of Object.keys(props)) {
        if (RESERVED.has(prop) || hooks.has(prop)) {
          fail(SlotsErrorCode.reservedProp, `injected prop "${prop}" is reserved`, { slot, prop, plugin });
        }
      }

      serial += 1;
      const unbound: Omit<RegisteredEntry, "bound"> = {
        serial,
        slot,
        shape,
        id: raw.id,
        key: raw.key,
        order: raw.order ?? 0,
        meta: raw.meta,
        plugin,
        component,
        children,
        store: raw.store,
        props,
        sources,
      };
      const entry: RegisteredEntry = { ...unbound, bound: options.bind?.(unbound) };

      const next = new Map(snapshot);
      for (const [name, kind] of Object.entries(children)) {
        next.set(name, { declaredBy: plugin, kind, entries: next.get(name)?.entries ?? NO_ENTRIES });
      }
      const current = next.get(slot);
      next.set(slot, {
        declaredBy: current?.declaredBy,
        kind: current?.kind,
        entries: [...(current?.entries ?? NO_ENTRIES), entry].sort(compare),
      });
      store.set(next);

      let undone = false;
      return () => {
        if (undone) return;
        undone = true;
        const after = new Map(store.getSnapshot());
        const home = after.get(slot);
        if (home !== undefined) {
          put(after, slot, { ...home, entries: home.entries.filter((other) => other !== entry) });
        }
        // The entries of the slots it declared stay and wait for the next declarer.
        for (const name of Object.keys(children)) {
          const state = after.get(name);
          if (state !== undefined) put(after, name, { declaredBy: undefined, kind: undefined, entries: state.entries });
        }
        store.set(after);
      };
    },

    entries(name) {
      let source = entrySources.get(name);
      if (source === undefined) {
        const read = (): readonly RegisteredEntry[] => store.getSnapshot().get(name)?.entries ?? NO_ENTRIES;
        let from = NO_ENTRIES;
        let result = NO_INFOS;
        source = {
          getSnapshot() {
            const entries = read();
            if (entries !== from) {
              from = entries;
              result = entries.length === 0 ? NO_INFOS : entries.map(infoOf);
            }
            return result;
          },
          subscribe(listener) {
            let seen = read();
            return store.subscribe(() => {
              const now = read();
              if (now === seen) return;
              seen = now;
              listener();
            });
          },
        };
        entrySources.set(name, source);
      }
      return source;
    },

    assertDeclared(plugin, children) {
      const snapshot = store.getSnapshot();
      const allowed: Record<string, true> = {};
      for (const [slotName, kind] of Object.entries(children)) {
        if (kind === undefined) continue;
        const state = snapshot.get(slotName);
        if (state?.declaredBy !== plugin || state.kind !== kind) {
          fail(SlotsErrorCode.notDeclared, `slot "${slotName}" is not declared by plugin "${plugin}"`, {
            slot: slotName,
            plugin,
          });
        }
        allowed[slotName] = true;
      }
      return allowed;
    },

    undeclared() {
      const result: UndeclaredEntry[] = [];
      for (const [slot, state] of store.getSnapshot()) {
        if (state.declaredBy !== undefined) continue;
        for (const entry of state.entries) result.push({ slot, entry: labelOf(entry), plugin: entry.plugin });
      }
      return result.sort((a, b) =>
        a.slot !== b.slot ? (a.slot < b.slot ? -1 : 1) : (a.entry ?? "") < (b.entry ?? "") ? -1 : 1,
      );
    },
  };
}

const EMPTY: RootStatus = Object.freeze({ state: "empty" });
const PENDING: RootStatus = Object.freeze({ state: "pending" });
const MOUNTED: RootStatus = Object.freeze({ state: "mounted" });

/** The status of `root`, driven by the registry and the renderer. Notifies synchronously. */
export interface RootStatusControl {
  readonly source: Source<RootStatus>;
  /** Called after every change of the registry with whether `root` has an entry. */
  entryChanged(present: boolean): void;
  /** The entry's component committed for the first time. */
  mounted(): void;
  /** The entry, or the renderer itself, threw while rendering. */
  failed(error: unknown): void;
}

export function createRootStatus(): RootStatusControl {
  const store = createStore<RootStatus>(EMPTY);
  return {
    source: store,
    entryChanged(present) {
      if (!present) store.set(EMPTY);
      else if (store.getSnapshot().state === "empty") store.set(PENDING);
    },
    mounted() {
      if (store.getSnapshot().state === "pending") store.set(MOUNTED);
    },
    failed(error) {
      store.set({ state: "failed", error });
    },
  };
}
