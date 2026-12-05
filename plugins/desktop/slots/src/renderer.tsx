// The renderer: slot outlets, the props of each entry, the hooks over its sources, and an error boundary per entry.

import { SokamiError } from "@sokami/contracts";
import type { Locale, Translate } from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";
import {
  Component,
  type ComponentType,
  type ErrorInfo,
  Fragment,
  type ReactNode,
  StrictMode,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { ErrorPlaceholder } from "./components/error-placeholder.tsx";
import { hookName, type RegisteredEntry, type Registry, type RootStatusControl, SlotsErrorCode } from "./registry.ts";
import { createSelection } from "./selection.ts";
import type { RenderSlotOptions, SlotKind } from "./types.ts";

export interface RendererOptions {
  registry: Registry;
  rootStatus: RootStatusControl;
  i18n: { readonly t: Translate; readonly locale: Source<Locale> };
  /** Records a component that threw, with where it came from. */
  logError(message: string, fields: Record<string, unknown>): void;
}

export interface Renderer {
  /** What the registry attaches to an entry: its props that do not change while it is registered. */
  bind(entry: Omit<RegisteredEntry, "bound">): unknown;
  /** Builds a standalone `renderSlot` helper authorized for slots already declared by `plugin`. */
  createRenderSlot(
    plugin: string,
    children: Readonly<Record<string, SlotKind | undefined>>,
  ): (name: string, slotProps?: Props, slotOptions?: RenderSlotOptions & { key?: string }) => ReactNode;
  /** The element the React root renders: the `root` slot inside `StrictMode`. */
  root(): ReactNode;
}

type Props = Readonly<Record<string, unknown>>;

/** The part of an entry's props that keeps its references for the whole registration. */
interface Bound {
  readonly props: Props;
}

const NO_PROPS: Props = Object.freeze({});
const identity = <T,>(value: T): T => value;

function useSelected<T, R>(source: Source<T>, selector?: (snapshot: T) => R, equal?: (a: R, b: R) => boolean): T | R {
  // One cache per call site, for as long as the component is mounted.
  const [select] = useState(() => createSelection<T>());
  return useSyncExternalStore(source.subscribe, () =>
    selector === undefined ? select(source.getSnapshot(), identity<T>) : select(source.getSnapshot(), selector, equal),
  );
}

function label(entry: Pick<RegisteredEntry, "id" | "key">): string | null {
  return entry.id ?? entry.key ?? null;
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

interface BoundaryProps {
  entry: RegisteredEntry;
  t: Translate;
  logError: RendererOptions["logError"];
  rootStatus: RootStatusControl;
  children: ReactNode;
}

interface BoundaryState {
  failure: { error: unknown } | undefined;
  /** Counts retries: a new key remounts the component. */
  attempt: number;
}

class Boundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failure: undefined, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
    return { failure: { error } };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    const { entry, logError, rootStatus } = this.props;
    logError("slot component failed", {
      slot: entry.slot,
      entry: label(entry),
      plugin: entry.plugin,
      error,
      componentStack: info.componentStack,
    });
    // There is nothing left to show around a failed root: the renderer entry shows the failure view.
    if (entry.slot === "root") rootStatus.failed(error);
  }

  private readonly retry = (): void => {
    this.setState((state) => ({ failure: undefined, attempt: state.attempt + 1 }));
  };

  override render(): ReactNode {
    const { entry, t, children } = this.props;
    const { failure, attempt } = this.state;
    if (failure === undefined) return <Fragment key={attempt}>{children}</Fragment>;
    if (entry.slot === "root") return null;
    const name = label(entry);
    const source =
      name === null
        ? t("slots.error.source", { plugin: entry.plugin, slot: entry.slot })
        : t("slots.error.sourceWithEntry", { plugin: entry.plugin, slot: entry.slot, entry: name });
    return (
      <ErrorPlaceholder
        title={t("slots.error.title")}
        detailsLabel={t("slots.error.details")}
        copyLabel={t("slots.error.copy")}
        copiedLabel={t("slots.error.copied")}
        retryLabel={t("slots.error.retry")}
        errorText={describe(failure.error)}
        source={source}
        onRetry={this.retry}
      />
    );
  }
}

/** What the renderer's own components need; one object per `slots` activation, passed down as a prop. */
interface Runtime {
  readonly registry: Registry;
  readonly rootStatus: RootStatusControl;
  readonly locale: Source<Locale>;
  /** A new function per language, so that components wrapped in memo() render again when it changes. */
  translatorOf(locale: Locale): Translate;
  readonly logError: RendererOptions["logError"];
}

function Mounted({ rootStatus }: { rootStatus: RootStatusControl }): null {
  // A layout effect: the status changes before this frame is painted.
  useLayoutEffect(() => rootStatus.mounted(), [rootStatus]);
  return null;
}

function EntryHost({
  runtime,
  entry,
  slotProps,
}: {
  runtime: Runtime;
  entry: RegisteredEntry;
  slotProps: Props;
}): ReactNode {
  const locale = useSyncExternalStore(runtime.locale.subscribe, runtime.locale.getSnapshot);
  const t = runtime.translatorOf(locale);
  const Registered = entry.component as ComponentType<Props>;
  const bound = entry.bound as Bound;
  return (
    <Boundary entry={entry} t={t} logError={runtime.logError} rootStatus={runtime.rootStatus}>
      <Registered {...slotProps} {...bound.props} t={t} />
      {entry.slot === "root" ? <Mounted rootStatus={runtime.rootStatus} /> : null}
    </Boundary>
  );
}

interface OutletProps {
  runtime: Runtime;
  name: string;
  slotProps: Props;
  fallback: ReactNode;
  /** The key to render, for a keyed slot. */
  selected: string | undefined;
}

function Outlet({ runtime, name, slotProps, fallback, selected }: OutletProps): ReactNode {
  const { source } = runtime.registry;
  // Only this slot's part of the registry: a registration elsewhere does not render this outlet again.
  const state = useSyncExternalStore(source.subscribe, () => source.getSnapshot().get(name));
  // Between the undoing of a registration and the unmount of its component, its slots render nothing.
  if (state?.declaredBy === undefined) return null;
  const entries = state.kind === "keyed" ? state.entries.filter((entry) => entry.key === selected) : state.entries;
  if (entries.length === 0) return fallback;
  // The serial is part of the key: a new registration under the same id is a new component.
  return entries.map((entry) => (
    <EntryHost key={`${label(entry) ?? ""}:${entry.serial}`} runtime={runtime} entry={entry} slotProps={slotProps} />
  ));
}

function Root({ runtime }: { runtime: Runtime }): ReactNode {
  return (
    <StrictMode>
      <Outlet runtime={runtime} name="root" slotProps={NO_PROPS} fallback={null} selected={undefined} />
    </StrictMode>
  );
}

type Selector = (snapshot: unknown) => unknown;
type Equal = (a: unknown, b: unknown) => boolean;

/** Creates the React half of `slots`. Nothing is rendered until `root` is. */
export function createRenderer(options: RendererOptions): Renderer {
  const { i18n } = options;
  const translators = new Map<Locale, Translate>();
  const runtime: Runtime = {
    // Read on use: the registry is created after the renderer, because it calls `bind`.
    get registry() {
      return options.registry;
    },
    rootStatus: options.rootStatus,
    locale: i18n.locale,
    translatorOf(locale) {
      let t = translators.get(locale);
      if (t === undefined) {
        t = (key, params) => i18n.t(key, params);
        translators.set(locale, t);
      }
      return t;
    },
    logError: options.logError,
  };

  return {
    bind(entry) {
      const props: Record<string, unknown> = { ...entry.props };
      for (const [name, source] of Object.entries(entry.sources)) {
        props[hookName(name)] =
          typeof source === "function"
            ? (key: never, selector?: Selector, equal?: Equal) => useSelected(source(key), selector, equal)
            : (selector?: Selector, equal?: Equal) => useSelected(source, selector, equal);
      }
      if (entry.store !== undefined) {
        const store = entry.store as Source<unknown> & { readonly actions: unknown };
        props.useStore = (selector?: Selector, equal?: Equal) => useSelected(store, selector, equal);
        props.actions = store.actions;
      }
      if (Object.keys(entry.children).length > 0) {
        props.renderSlot = (name: string, slotProps?: Props, slotOptions?: RenderSlotOptions & { key?: string }) => {
          if (!Object.hasOwn(entry.children, name)) {
            throw new SokamiError(SlotsErrorCode.notDeclared, `slot "${name}" is not declared by this component`, {
              details: { slot: name, plugin: entry.plugin },
            });
          }
          return (
            <Outlet
              runtime={runtime}
              name={name}
              slotProps={slotProps ?? NO_PROPS}
              fallback={slotOptions?.fallback ?? null}
              selected={slotOptions?.key}
            />
          );
        };
      }
      const bound: Bound = { props };
      return bound;
    },

    createRenderSlot(plugin, children) {
      const allowed = options.registry.assertDeclared(plugin, children);
      return (name, slotProps, slotOptions) => {
        if (!Object.hasOwn(allowed, name)) {
          throw new SokamiError(SlotsErrorCode.notDeclared, `slot "${name}" is not declared by this renderer`, {
            details: { slot: name, plugin },
          });
        }
        return (
          <Outlet
            runtime={runtime}
            name={name}
            slotProps={slotProps ?? NO_PROPS}
            fallback={slotOptions?.fallback ?? null}
            selected={slotOptions?.key}
          />
        );
      };
    },

    root: () => <Root runtime={runtime} />,
  };
}
