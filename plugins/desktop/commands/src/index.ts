// Desktop plugin `commands`: the command registry, running commands, custom keybinding overrides, and key dispatch.

import { type Context, Service } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
// Type only: brings in ctx.i18n and optional ctx.settings view setting augmentation.
import type { MessageKey } from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-settings";
import { createStore, type Source } from "@sokami/store";
import { z } from "zod";
import { type CommandsCore, CommandsErrorCode, createCore, type StoredCommand } from "./core.ts";
import { decideDispatch } from "./dispatch.ts";
import { isReservedKey, keyFromEvent } from "./keys.ts";
import type {
  ArgsOf,
  Command,
  CommandDescriptor,
  CommandId,
  CommandResult,
  CommandState,
  Commands,
  KeybindingOverrides,
} from "./types.ts";

export { isReservedKey, keyFromEvent, parseKey } from "./keys.ts";
export type {
  ArgsOf,
  Command,
  CommandDescriptor,
  CommandId,
  CommandMap,
  CommandResult,
  CommandState,
  Commands,
  KeybindingOverrides,
} from "./types.ts";

export const KEYBINDINGS_SETTING_KEY = "view.commands.keybindings" as const;

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.commands.keybindings": Record<string, string[]>;
  }
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    commands: Commands;
  }
}

export const name = "commands";
export const inject = ["i18n"];

export const Config = z.strictObject({});

const keybindingsSchema = z.record(z.string(), z.array(z.string()));

class CommandsService extends Service implements Commands {
  readonly registrySource: Source<number>;
  private readonly overridesSource: Source<KeybindingOverrides>;
  private readonly core: CommandsCore;
  private readonly persistOverrides: (next: Record<string, string[]>) => Promise<void>;

  constructor(
    ctx: Context,
    core: CommandsCore,
    registrySource: Source<number>,
    overridesSource: Source<KeybindingOverrides>,
    persistOverrides: (next: Record<string, string[]>) => Promise<void>,
  ) {
    super(ctx, "commands");
    this.core = core;
    this.registrySource = registrySource;
    this.overridesSource = overridesSource;
    this.persistOverrides = persistOverrides;
  }

  register<K extends CommandId>(command: Command<K>): () => void {
    const core = this.core;
    // `this.ctx` is the caller's context: its fiber carries the caller's plugin name.
    const plugin = this.ctx.fiber.name;
    // The registry keeps commands of every argument type in one map; callers are checked against `CommandMap`.
    const stored: StoredCommand = {
      id: command.id,
      title: command.title,
      run: command.run as StoredCommand["run"],
      enabled: command.enabled as StoredCommand["enabled"],
      watch: command.watch,
      keys: command.keys,
      category: command.category,
      keywords: command.keywords,
      requiresArgs: command.requiresArgs,
      allowCustomKeybinding: command.allowCustomKeybinding,
      allowInModal: command.allowInModal,
    };
    return this.ctx.effect(() => core.register(plugin, stored));
  }

  run<K extends CommandId>(id: K, ...args: ArgsOf<K>): Promise<CommandResult> {
    return this.core.run(id, args[0]);
  }

  state<K extends CommandId>(id: K, ...args: ArgsOf<K>): Source<CommandState> {
    return this.core.state(id, args[0]);
  }

  list(): readonly CommandDescriptor[] {
    return this.core.list();
  }

  async setKeybinding(id: string, keys: readonly string[]): Promise<void> {
    await this.setKeybindings({ [id]: keys });
  }

  async setKeybindings(updates: Readonly<Record<string, readonly string[]>>): Promise<void> {
    const entries = Object.entries(updates);
    if (entries.length === 0) return;
    const validatedEntries: [string, readonly string[]][] = [];
    for (const [id, keys] of entries) {
      if (!this.core.canCustomize(id)) {
        throw new SokamiError(CommandsErrorCode.notCustomizable, `command "${id}" does not allow custom keybindings`, {
          details: { id },
        });
      }
      validatedEntries.push([id, this.core.validateKeys(id, keys)]);
    }
    const current = this.overridesSource.getSnapshot();
    const next: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(current)) {
      next[k] = [...v];
    }
    for (const [id, validated] of validatedEntries) {
      next[id] = [...validated];
    }
    await this.persistOverrides(next);
  }

  async resetKeybinding(id: string): Promise<void> {
    const current = this.overridesSource.getSnapshot();
    if (!Object.hasOwn(current, id)) return;
    const next: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(current)) {
      if (k !== id) next[k] = [...v];
    }
    await this.persistOverrides(next);
  }

  async resetAllKeybindings(): Promise<void> {
    await this.persistOverrides({});
  }

  conflictsFor(key: string, excludeId?: string): readonly CommandDescriptor[] {
    return this.core.conflictsFor(key, excludeId);
  }

  keyFromEvent(event: KeyboardEvent): string | null {
    return keyFromEvent(event);
  }

  isReservedKey(key: string): boolean {
    return isReservedKey(key);
  }
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest('[role="textbox"]') !== null;
}

/** Creates the registry, provides the service, restores persisted custom keybindings when settings mounts, and listens for keys. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const i18n = ctx.i18n;
  const core = createCore({
    // Titles are checked against the dictionaries where the command is registered.
    t: (key) => i18n.t(key as MessageKey),
    locale: i18n.locale,
    logError: (message, fields) => logger.error(message, fields),
  });

  const registryRev = createStore<number>(0);
  const overridesStore = createStore<KeybindingOverrides>({});

  ctx.effect(() =>
    core.subscribeRegistry(() => {
      registryRev.update((rev) => rev + 1);
    }),
  );
  ctx.effect(() =>
    i18n.locale.subscribe(() => {
      registryRev.update((rev) => rev + 1);
    }),
  );

  let saveToSettings: ((next: Record<string, string[]>) => Promise<void>) | undefined;
  let settingsStatus: (() => "loading" | "ready" | "failed") | undefined;
  const applyOverrides = (next: KeybindingOverrides): void => {
    overridesStore.set(next);
    core.setOverrides(next);
  };

  const persistOverrides = async (next: Record<string, string[]>): Promise<void> => {
    if (settingsStatus !== undefined && settingsStatus() !== "ready") {
      throw new SokamiError(
        CommandsErrorCode.settingsNotReady,
        "settings are not ready; keybindings cannot be saved yet",
      );
    }
    const prev = overridesStore.getSnapshot();
    applyOverrides(next);
    if (saveToSettings !== undefined) {
      try {
        await saveToSettings(next);
      } catch (error) {
        applyOverrides(prev);
        throw error;
      }
    }
  };

  // Optional settings integration (mounts after `commands` without circular dependency).
  ctx.plugin({
    name: "commands",
    inject: ["settings"],
    apply(inner: Context) {
      const settings = inner.settings;
      settings.define(KEYBINDINGS_SETTING_KEY, { schema: keybindingsSchema, default: {} });
      const src = settings.source(KEYBINDINGS_SETTING_KEY);
      const sync = (): void => {
        const val = src.getSnapshot();
        if (val !== undefined) applyOverrides(val);
      };
      sync();
      saveToSettings = (next) => settings.set(KEYBINDINGS_SETTING_KEY, next);
      settingsStatus = () => settings.status.getSnapshot();
      inner.effect(() => src.subscribe(sync));
      inner.effect(() => () => {
        saveToSettings = undefined;
        settingsStatus = undefined;
      });
    },
  });

  new CommandsService(ctx, core, registryRev, overridesStore, persistOverrides);

  const onKeyDown = (event: KeyboardEvent): void => {
    const decision = decideDispatch({
      defaultPrevented: event.defaultPrevented,
      // 229 is what a key press handled by an input method reports.
      composing: event.isComposing || event.keyCode === 229,
      modalOpen: document.querySelector("[data-sokami-modal]:not([hidden])") !== null,
      blockingModalOpen: document.querySelector("[data-sokami-modal-blocking]:not([hidden])") !== null,
      key: keyFromEvent(event),
      editable: isEditable(event.target),
      repeat: event.repeat,
      candidates: (key) => core.candidates(key),
    });
    if (decision.action === "pass") return;
    event.preventDefault();
    if (decision.action !== "run") return;
    if (decision.enabled.length > 1) {
      logger.warn("multiple commands enabled for one key", {
        key: decision.key,
        commands: decision.enabled,
        ran: decision.command,
      });
    }
    void core.run(decision.command, undefined);
  };
  ctx.effect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
}
