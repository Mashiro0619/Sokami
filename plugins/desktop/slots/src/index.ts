// Desktop plugin `slots`: the slot registry and the renderer. Provides ctx.slots and creates the React root.

import { type Context, Service } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
// Type only: it brings in the declaration of ctx.i18n.
import type {} from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";
import type { ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import {
  createRegistry,
  createRootStatus,
  type RawEntry,
  type Registry,
  type RootStatusControl,
  SlotsErrorCode,
} from "./registry.ts";
import { createRenderer, type Renderer } from "./renderer.tsx";
import type {
  RenderSlot,
  RootStatus,
  SlotChildren,
  SlotComponentProps,
  SlotEntry,
  SlotEntryInfo,
  SlotKind,
  SlotName,
  Slots,
  UndeclaredEntry,
} from "./types.ts";

export type {
  ChildProps,
  EntryProps,
  InjectedProps,
  KeyedSourceHook,
  RenderSlot,
  RenderSlotOptions,
  RootStatus,
  SlotChildren,
  SlotComponentProps,
  SlotEntry,
  SlotEntryInfo,
  SlotKind,
  SlotMap,
  SlotMeta,
  SlotName,
  SlotProps,
  Slots,
  SourceHook,
  SourceHooks,
  StoreProps,
  UndeclaredEntry,
} from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    slots: Slots;
  }
}

export const name = "slots";
export const inject = ["i18n"];

export const Config = z.strictObject({
  /** The `id` of the DOM element the React root is mounted on. */
  container: z.string().min(1).default("root"),
});

// biome-ignore lint/suspicious/noExplicitAny: a view store of any state and actions, as in the `Slots` interface.
type AnyViewStore = import("@sokami/store").ViewStore<any, any>;
// biome-ignore lint/complexity/noBannedTypes: `{}` is the default of "nothing declared", as in the `Slots` interface.
type None = {};

class SlotsService extends Service implements Slots {
  private readonly registry: Registry;
  private readonly renderer: Renderer;
  private readonly root: RootStatusControl;
  private readonly warn: (message: string, fields: Record<string, unknown>) => void;
  readonly rootStatus: Source<RootStatus>;

  constructor(ctx: Context, registry: Registry, renderer: Renderer, root: RootStatusControl) {
    super(ctx, "slots");
    const logger = ctx.logger;
    this.registry = registry;
    this.renderer = renderer;
    this.root = root;
    this.warn = (message, fields) => logger.warn(message, fields);
    this.rootStatus = root.source;
  }

  register<
    N extends SlotName,
    const C extends SlotChildren = None,
    S extends AnyViewStore | undefined = undefined,
    I extends object = None,
  >(entry: SlotEntry<N, C, S, I>, component: ComponentType<NoInfer<SlotComponentProps<N, C, S, I>>>): () => void {
    const { registry, root } = this;
    // `this.ctx` is the caller's context: its fiber carries the caller's plugin name.
    const plugin = this.ctx.fiber.name;
    const sync = (): void => root.entryChanged((registry.source.getSnapshot().get("root")?.entries.length ?? 0) > 0);
    return this.ctx.effect(() => {
      const undo = registry.register(plugin, entry as RawEntry, component);
      sync();
      return () => {
        undo();
        sync();
      };
    });
  }

  createRenderer<const C extends SlotChildren>(children: C): RenderSlot<keyof C & SlotName> {
    const plugin = this.ctx.fiber.name;
    return this.renderer.createRenderSlot(
      plugin,
      children as Readonly<Record<string, SlotKind | undefined>>,
    ) as RenderSlot<keyof C & SlotName>;
  }

  entries<N extends SlotName>(slot: N): Source<readonly SlotEntryInfo<N>[]> {
    return this.registry.entries(slot) as Source<readonly SlotEntryInfo<N>[]>;
  }

  reportUndeclared(): readonly UndeclaredEntry[] {
    const waiting = this.registry.undeclared();
    for (const { slot, entry, plugin } of waiting) this.warn("slot entry has no declarer", { slot, entry, plugin });
    return waiting;
  }
}

/** Registers the dictionary, creates the registry, provides the service and creates the React root. */
export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  ctx.i18n.register("zh-CN", zhCN);
  ctx.i18n.register("en-US", enUS);
  const rootStatus = createRootStatus();
  const renderer = createRenderer({
    // The renderer is created before the registry it reads: `bind` needs it, and it only reads while rendering.
    get registry() {
      return registry;
    },
    rootStatus,
    i18n: ctx.i18n,
    logError: (message, fields) => logger.error(message, fields),
  });
  const registry = createRegistry({ bind: (entry) => renderer.bind(entry) });
  new SlotsService(ctx, registry, renderer, rootStatus);

  const container = document.getElementById(config.container);
  if (container === null) {
    throw new SokamiError(SlotsErrorCode.containerMissing, `no element with id "${config.container}"`, {
      details: { container: config.container },
    });
  }
  // Creation and unmount in one effect. Unmounting runs the cleanups of every component in the tree.
  ctx.effect(() => {
    const root = createRoot(container, {
      // The boundary of the entry already logged it.
      onCaughtError: () => {},
      // Every entry has a boundary, so what arrives here was thrown by the renderer's own components.
      onUncaughtError: (error, info) => {
        logger.error("renderer failed", { error, componentStack: info.componentStack });
        rootStatus.failed(error);
      },
    });
    root.render(renderer.root());
    return () => root.unmount();
  });
}
