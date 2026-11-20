// The command registry without the DOM: registration, running, and the state sources the interface reads.

import { SokamiError } from "@sokami/contracts";
import type { Source } from "@sokami/store";
import { isReservedKey, parseKey } from "./keys.ts";
import type { CommandResult, CommandState } from "./types.ts";

/** `code` of the errors `register` throws. */
export const CommandsErrorCode = {
  duplicateId: "commands.duplicate_id",
  invalidKey: "commands.invalid_key",
  reservedKey: "commands.reserved_key",
} as const;

/** A command as the registry keeps it: the typed `Command` with its argument type erased. */
export interface StoredCommand {
  readonly id: string;
  readonly title: string;
  readonly run: (args: unknown) => void | Promise<void>;
  readonly enabled?: ((args: unknown) => boolean) | undefined;
  readonly watch?: readonly Source<unknown>[] | undefined;
  readonly keys?: readonly string[] | undefined;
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
  /** The commands bound to a key, in the order they were registered, with whether each can run without arguments. */
  candidates(key: string): { id: string; enabled: boolean }[];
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

/** Creates an empty registry. */
export function createCore(options: CoreOptions): CommandsCore {
  // A Map keeps insertion order: the order of registration.
  const commands = new Map<string, Registered>();
  /** Called with the id of a command that was registered or undone. */
  const watchers = new Set<(id: string) => void>();

  const changed = (id: string): void => {
    for (const watcher of [...watchers]) watcher(id);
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
    return {
      registered: true,
      enabled: check(command, args) === true,
      title: options.t(command.title),
      keys: command.keys ?? NO_KEYS,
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
      const seen = new Set<string>();
      for (const key of command.keys ?? []) {
        if (parseKey(key) === null || seen.has(key)) {
          throw new SokamiError(CommandsErrorCode.invalidKey, `command "${command.id}": invalid key "${key}"`, {
            details: { id: command.id, key },
          });
        }
        if (isReservedKey(key)) {
          throw new SokamiError(CommandsErrorCode.reservedKey, `command "${command.id}": reserved key "${key}"`, {
            details: { id: command.id, key },
          });
        }
        seen.add(key);
      }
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
          if (changedId !== id) return;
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
      const found: { id: string; enabled: boolean }[] = [];
      for (const { command } of commands.values()) {
        if (command.keys?.includes(key) === true) {
          found.push({ id: command.id, enabled: check(command, undefined) === true });
        }
      }
      return found;
    },
  };
}
