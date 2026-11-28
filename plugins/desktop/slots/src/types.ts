// The public types of the desktop plugin `slots`: the slot registry, registration entries and component props.

import type { Translate } from "@sokami/desktop-i18n";
import type { Source, ViewStore } from "@sokami/store";
import type { ComponentType, ReactNode } from "react";

/** Registry of slots, filled in by their declarers through declaration merging. */
export interface SlotMap {
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "no props from the parent", as the slot contract writes it.
  root: { kind: "single"; props: {} };
}

/** How many entries a slot takes and how its declarer renders them. */
export type SlotKind = "single" | "list" | "keyed";
export type SlotName = keyof SlotMap;
/** What the declarer passes to an entry on each render. */
export type SlotProps<N extends SlotName> = SlotMap[N]["props"];
/** The plain data every entry of the slot carries for its declarer; `undefined` when the slot has none. */
export type SlotMeta<N extends SlotName> = SlotMap[N] extends { meta: infer M } ? M : undefined;
/** The slots a component declares, with their kinds. */
export type SlotChildren = { readonly [N in SlotName]?: SlotMap[N]["kind"] };

type KindFields<K> = K extends "list"
  ? { readonly id: string; readonly order?: number; readonly key?: never }
  : K extends "keyed"
    ? { readonly key: string; readonly order?: number; readonly id?: never }
    : { readonly id?: never; readonly order?: never; readonly key?: never };

type MetaField<N extends SlotName> = SlotMap[N] extends { meta: infer M }
  ? { readonly meta: M }
  : { readonly meta?: never };

// biome-ignore lint/suspicious/noExplicitAny: a view store of any state and actions; `unknown` is not assignable here.
type AnyViewStore = ViewStore<any, any>;

/** What `register` takes: where the component goes, which slots it renders, and what it is given. */
export type SlotEntry<
  N extends SlotName = SlotName,
  C extends SlotChildren = SlotChildren,
  S extends AnyViewStore | undefined = AnyViewStore | undefined,
  I extends object = object,
> = {
  readonly name: N;
  readonly children?: C;
  readonly store?: S;
  readonly inject?: () => I;
} & KindFields<SlotMap[N]["kind"]> &
  MetaField<N>;

/** A hook over one source: the snapshot, or a selection of it. */
export interface SourceHook<T> {
  (): T;
  <R>(selector: (snapshot: T) => R, equal?: (a: R, b: R) => boolean): R;
}

/** A hook over a source chosen by key. */
export interface KeyedSourceHook<K, T> {
  (key: K): T;
  <R>(key: K, selector: (snapshot: T) => R, equal?: (a: R, b: R) => boolean): R;
}

type HookOf<V> =
  V extends Source<infer T>
    ? SourceHook<T>
    : V extends (key: infer K) => Source<infer T>
      ? KeyedSourceHook<K, T>
      : never;

/** The hooks generated from `sources`: `projects` becomes `useProjects`. */
export type SourceHooks<M> = {
  readonly [K in keyof M & string as `use${Capitalize<K>}`]: HookOf<M[K]>;
};

// biome-ignore lint/complexity/noBannedTypes: `{}` adds no props to the intersection.
type None = {};

/** What `inject` adds to the props: its own values, and the hooks of its `sources`. */
export type InjectedProps<I> = Omit<I, "sources"> & (I extends { readonly sources: infer M } ? SourceHooks<M> : None);

/** What a `store` adds to the props. */
export type StoreProps<S> = S extends AnyViewStore
  ? { readonly useStore: SourceHook<ReturnType<S["getSnapshot"]>>; readonly actions: S["actions"] }
  : None;

export interface RenderSlotOptions {
  /** Rendered when the slot has no entry to render. */
  readonly fallback?: ReactNode;
}

type RenderSlotArgs<N extends SlotName> = SlotMap[N]["kind"] extends "keyed"
  ? [props: SlotProps<N>, options: RenderSlotOptions & { readonly key: string }]
  : None extends SlotProps<N>
    ? [props?: SlotProps<N>, options?: RenderSlotOptions]
    : [props: SlotProps<N>, options?: RenderSlotOptions];

/** Renders one of the slots the component declared. */
export type RenderSlot<C extends SlotName> = <N extends C>(name: N, ...args: RenderSlotArgs<N>) => ReactNode;

/** What `children` adds to the props. */
export type ChildProps<C> = [keyof C & SlotName] extends [never]
  ? None
  : { readonly renderSlot: RenderSlot<keyof C & SlotName> };

/** The props of a component registered with these four parts. */
export type SlotComponentProps<N extends SlotName, C = None, S = undefined, I = None> = SlotProps<N> &
  InjectedProps<I> &
  StoreProps<S> &
  ChildProps<C> & { readonly t: Translate };

/** The props of the component an entry is registered with, derived from the entry. */
export type EntryProps<E> = E extends { readonly name: infer N extends SlotName }
  ? SlotComponentProps<
      N,
      E extends { readonly children: infer C } ? C : None,
      E extends { readonly store: infer S } ? S : undefined,
      E extends { readonly inject: () => infer I } ? I : None
    >
  : never;

/** What a declarer reads about one entry of its slot. */
export type SlotEntryInfo<N extends SlotName = SlotName> = {
  /** Always 0 for a single slot. */
  readonly order: number;
  readonly meta: SlotMeta<N>;
  /** The plugin that registered it. */
  readonly plugin: string;
} & (SlotMap[N]["kind"] extends "list"
  ? { readonly id: string }
  : SlotMap[N]["kind"] extends "keyed"
    ? { readonly key: string }
    : None);

/** An entry whose slot nobody declares. */
export interface UndeclaredEntry {
  readonly slot: string;
  /** The entry's id or key; `null` for a single slot. */
  readonly entry: string | null;
  readonly plugin: string;
}

/** What the `root` slot is doing. */
export type RootStatus =
  | { readonly state: "empty" }
  | { readonly state: "pending" }
  | { readonly state: "mounted" }
  | { readonly state: "failed"; readonly error: unknown };

/** `ctx.slots`. Used in `apply` and the functions it closes over; components never see it. */
export interface Slots {
  /** Registers a component to a slot and declares the slots it renders. Undone when the caller unloads. */
  register<
    N extends SlotName,
    const C extends SlotChildren = None,
    S extends AnyViewStore | undefined = undefined,
    I extends object = None,
  >(entry: SlotEntry<N, C, S, I>, component: ComponentType<NoInfer<SlotComponentProps<N, C, S, I>>>): () => void;
  /**
   * Returns a typed `renderSlot` bound to slots already declared by the calling plugin (e.g. so the plugin
   * can render its own child slots inside a `ctx.panel` tab without re-declaring them). Throws
   * `slots.not_declared` if any requested slot is not declared by this plugin with a matching kind.
   */
  createRenderer<const C extends SlotChildren>(children: C): RenderSlot<keyof C & SlotName>;
  /** The entries of a slot, waiting ones included, in rendering order. */
  entries<N extends SlotName>(name: N): Source<readonly SlotEntryInfo<N>[]>;
  /** Logs and returns the entries whose slot nobody declares. */
  reportUndeclared(): readonly UndeclaredEntry[];
  readonly rootStatus: Source<RootStatus>;
}
