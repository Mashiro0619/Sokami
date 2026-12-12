// The command registry without the DOM: registration, running, custom keybinding overrides, and state sources.

import { SokamiError } from "@sokami/contracts";
import type { Source } from "@sokami/store";
import { macKeyboard, shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { isReservedKey, parseKey } from "./keys.ts";
import type { CommandDescriptor, CommandResult, CommandState, KeybindingOverrides } from "./types.ts";

/** `code` of the errors `register` / `setKeybinding` throws. */
export const CommandsErrorCode = {
  duplicateId: "commands.duplicate_id",
  invalidKey: "commands.invalid_key",
  reservedKey: "commands.reserved_key",
  notCustomizable: "commands.not_customizable",
  settingsNotReady: "commands.settings_not_ready",
} as const;

/** A command as the registry keeps it: the typed `Command` with its argument type erased. */
export interface StoredCommand {
  readonly id: string;
  readonly title: string;
  readonly run: (args: unknown) => void | Promise<void>;
  readonly enabled?: ((args: unknown) => boolean) | undefined;
  readonly watch?: readonly Source<unknown>[] | undefined;
  readonly keys?: readonly string[] | undefined;
  readonly category?: string | undefined;
  readonly keywords?: string | undefined;
  readonly requiresArgs?: boolean | undefined;
  readonly allowCustomKeybinding?: boolean | undefined;
  readonly allowInModal?: boolean | undefined;
}

export interface CoreOptions {
  /** Translates a command's title key. */
  t(key: string): string;
  locale: Source<unknown>;
  logError(message: string, fields: Record<string, unknown>): void;
}

export interface CommandsCore {
  /** Registers a command for `plugin` and returns its undo; throws a `SokamiError` and changes nothing when it cannot. */
  register(plugin: string, command: StoredCommand): () => void;
  run(id: string, args: unknown): Promise<CommandResult>;
  state(id: string, args: unknown): Source<CommandState>;
  /** The commands bound to a key (respecting overrides), in the order they were registered. */
  candidates(key: string): { id: string; enabled: boolean; allowInModal?: boolean }[];
  /** Applies an updated map of user keybinding overrides and notifies all watchers. */
  setOverrides(overrides: KeybindingOverrides): void;
  /** Validates a list of canonical non-reserved keys for `id`; throws `SokamiError` on invalid or reserved keys. */
  validateKeys(id: string, keys: readonly string[]): readonly string[];
  /** Returns true when `id` is registered and allows custom keybindings. */
  canCustomize(id: string): boolean;
  /** Lists all registered commands with effective keys and availability. */
  list(): readonly CommandDescriptor[];
  /** Returns commands whose effective keys include `key`, excluding `excludeId`. */
  conflictsFor(key: string, excludeId?: string): readonly CommandDescriptor[];
  /** Subscribes to any registry or keybinding change. */
  subscribeRegistry(listener: () => void): () => void;
}

interface Registered {
  readonly command: StoredCommand;
  readonly plugin: string;
}

const MISSING: CommandState = Object.freeze({
  registered: false,
  enabled: false,
  title: null,
  keys: Object.freeze([]),
});
const NO_KEYS: readonly string[] = Object.freeze([]);

function sameState(a: CommandState, b: CommandState): boolean {
  return (
    a.registered === b.registered &&
    a.enabled === b.enabled &&
    a.title === b.title &&
    a.keys.length === b.keys.length &&
    a.keys.every((key, index) => key === b.keys[index])
  );
}

/** Validates canonical non-reserved unique keys for a command. */
export function validateCommandKeys(id: string, keys: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    if (parseKey(key) === null || seen.has(key)) {
      throw new SokamiError(CommandsErrorCode.invalidKey, `command "${id}": invalid key "${key}"`, {
        details: { id, key },
      });
    }
    if (isReservedKey(key)) {
      throw new SokamiError(CommandsErrorCode.reservedKey, `command "${id}": reserved key "${key}"`, {
        details: { id, key },
      });
    }
    seen.add(key);
    out.push(key);
  }
  return out;
}

/** Creates an empty registry. */
export function createCore(options: CoreOptions): CommandsCore {
  // A Map keeps insertion order: the order of registration.
  const commands = new Map<string, Registered>();
  /** Called with the id of a command that changed (`"*"` notifies all). */
  const watchers = new Set<(id: string) => void>();
  const registryListeners = new Set<() => void>();
  let overrides: KeybindingOverrides = {};

  const changed = (id: string): void => {
    for (const watcher of [...watchers]) watcher(id);
    for (const listener of [...registryListeners]) listener();
  };

  /** Effective keys for `command`, applying valid user overrides when present. */
  const effectiveKeys = (command: StoredCommand): readonly string[] => {
    if (Object.hasOwn(overrides, command.id)) {
      return overrides[command.id] ?? NO_KEYS;
    }
    return command.keys ?? NO_KEYS;
  };

  /** `enabled(args)`; a condition that throws counts as not enabled and is logged. */
  const check = (command: StoredCommand, args: unknown): boolean | "threw" => {
    if (command.enabled === undefined) return true;
    try {
      return command.enabled(args);
    } catch (error) {
      options.logError("command failed", { command: command.id, phase: "enabled", error });
      return "threw";
    }
  };

  const compute = (id: string, args: unknown): CommandState => {
    const registered = commands.get(id);
    if (registered === undefined) return MISSING;
    const { command } = registered;
    const keys = effectiveKeys(command);
    return {
      registered: true,
      enabled: check(command, args) === true,
      title: options.t(command.title),
      keys: macKeyboard ? keys.map((key) => shortcutLabel(key)) : keys,
    };
  };

  /** Silent zero-arg availability probe for `list()`: required-arg commands safely return `false` without logging errors. */
  const checkZeroArgSilent = (command: StoredCommand): { enabled: boolean; requiresArgs: boolean } => {
    if (command.requiresArgs === true) return { enabled: false, requiresArgs: true };
    if (command.enabled === undefined) return { enabled: true, requiresArgs: false };
    try {
      return { enabled: command.enabled(undefined), requiresArgs: false };
    } catch {
      return { enabled: false, requiresArgs: true };
    }
  };

  const toDescriptor = ({ command, plugin }: Registered): CommandDescriptor => {
    const defaultKeys = command.keys ?? NO_KEYS;
    const keys = effectiveKeys(command);
    const probe = checkZeroArgSilent(command);
    const requiresArgs = command.requiresArgs === true || probe.requiresArgs;
    return {
      id: command.id,
      plugin,
      title: options.t(command.title),
      category: command.category ?? plugin,
      keywords: command.keywords ?? "",
      defaultKeys,
      keys,
      customized: Object.hasOwn(overrides, command.id),
      requiresArgs,
      allowCustomKeybinding: requiresArgs ? false : (command.allowCustomKeybinding ?? true),
      enabled: probe.enabled,
    };
  };

  return {
    register(plugin, command) {
      const existing = commands.get(command.id);
      if (existing !== undefined) {
        throw new SokamiError(CommandsErrorCode.duplicateId, `command "${command.id}" is already registered`, {
          details: { id: command.id, registeredBy: existing.plugin, plugin },
        });
      }
      validateCommandKeys(command.id, command.keys ?? []);
      const registered: Registered = { command, plugin };
      commands.set(command.id, registered);
      changed(command.id);
      return () => {
        if (commands.get(command.id) !== registered) return;
        commands.delete(command.id);
        changed(command.id);
      };
    },

    run(id, args) {
      const registered = commands.get(id);
      if (registered === undefined) return Promise.resolve("missing");
      const { command } = registered;
      const enabled = check(command, args);
      if (enabled === "threw") return Promise.resolve("failed");
      if (!enabled) return Promise.resolve("disabled");
      const failed = (error: unknown): CommandResult => {
        options.logError("command failed", { command: id, phase: "run", error });
        return "failed";
      };
      let result: void | Promise<void>;
      try {
        // Called before `run` returns: the handler runs in the call stack of the click or key press.
        result = command.run(args);
      } catch (error) {
        return Promise.resolve(failed(error));
      }
      return Promise.resolve(result).then((): CommandResult => "done", failed);
    },

    state(id, args) {
      let last = MISSING;
      const listeners = new Set<() => void>();
      /** Undoes the subscriptions to the registry and the locale; set while there are listeners. */
      let disconnect: (() => void) | undefined;
      /** Undoes the subscriptions to the current registration's `watch`. */
      let unwatch: (() => void)[] = [];

      const refresh = (): CommandState => {
        const next = compute(id, args);
        if (!sameState(last, next)) last = next;
        return last;
      };
      const update = (): void => {
        const before = last;
        if (refresh() === before) return;
        for (const listener of [...listeners]) listener();
      };
      const rewatch = (): void => {
        for (const off of unwatch) off();
        unwatch = (commands.get(id)?.command.watch ?? []).map((source) => source.subscribe(update));
      };
      const connect = (): (() => void) => {
        const onRegistry = (changedId: string): void => {
          if (changedId !== "*" && changedId !== id) return;
          rewatch();
          update();
        };
        watchers.add(onRegistry);
        const offLocale = options.locale.subscribe(update);
        rewatch();
        refresh();
        return () => {
          watchers.delete(onRegistry);
          offLocale();
          for (const off of unwatch) off();
          unwatch = [];
        };
      };

      return {
        // With listeners the snapshot is kept up to date by the subscriptions; without, it is computed on demand.
        getSnapshot: () => (disconnect === undefined ? refresh() : last),
        subscribe(listener) {
          // A wrapper per call: the same function subscribed twice is two subscriptions.
          const entry = (): void => listener();
          listeners.add(entry);
          disconnect ??= connect();
          return () => {
            if (!listeners.delete(entry) || listeners.size > 0) return;
            disconnect?.();
            disconnect = undefined;
          };
        },
      };
    },

    candidates(key) {
      const found: { id: string; enabled: boolean; allowInModal?: boolean }[] = [];
      for (const { command } of commands.values()) {
        if (effectiveKeys(command).includes(key)) {
          found.push({
            id: command.id,
            enabled: check(command, undefined) === true,
            ...(command.allowInModal === true ? { allowInModal: true } : {}),
          });
        }
      }
      return found;
    },

    setOverrides(nextOverrides) {
      const sanitized: Record<string, readonly string[]> = {};
      for (const [id, keys] of Object.entries(nextOverrides)) {
        const valid: string[] = [];
        const seen = new Set<string>();
        for (const key of keys) {
          if (parseKey(key) !== null && !isReservedKey(key) && !seen.has(key)) {
            seen.add(key);
            valid.push(key);
          }
        }
        sanitized[id] = Object.freeze(valid);
      }
      overrides = Object.freeze(sanitized);
      changed("*");
    },

    validateKeys: validateCommandKeys,

    canCustomize(id) {
      const registered = commands.get(id);
      if (registered === undefined) return false;
      return toDescriptor(registered).allowCustomKeybinding;
    },

    list() {
      return [...commands.values()].map(toDescriptor);
    },

    conflictsFor(key, excludeId) {
      const conflicts: CommandDescriptor[] = [];
      for (const registered of commands.values()) {
        if (registered.command.id === excludeId) continue;
        if (effectiveKeys(registered.command).includes(key)) {
          conflicts.push(toDescriptor(registered));
        }
      }
      return conflicts;
    },

    subscribeRegistry(listener) {
      registryListeners.add(listener);
      return () => {
        registryListeners.delete(listener);
      };
    },
  };
}
