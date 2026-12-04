// The public types of the desktop plugin `commands`: the command map, a command, its state and the service.

import type { MessageKey } from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";

/** Registry of every command's argument type, keyed by command id; filled in by declaration merging. */
// biome-ignore lint/suspicious/noEmptyInterface: filled in by declaration merging.
export interface CommandMap {}

/** The id of a command some plugin put into `CommandMap`. */
export type CommandId = keyof CommandMap & string;

/** The argument list of `run` and `state`: the argument may be left out when its type allows `undefined`. */
export type ArgsOf<K extends CommandId> = undefined extends CommandMap[K]
  ? [args?: CommandMap[K]]
  : [args: CommandMap[K]];

/** What a plugin registers. */
export interface Command<K extends CommandId = CommandId> {
  readonly id: K;
  /** The dictionary key of the command's full title. */
  readonly title: MessageKey;
  /** The handler. Expected failures are its own to show; throwing means something unexpected happened. */
  readonly run: (args: CommandMap[K]) => void | Promise<void>;
  /** Whether the command can run now: synchronous, cheap, without side effects. Always available when absent. */
  readonly enabled?: (args: CommandMap[K]) => boolean;
  /** The sources `enabled` reads; a notification from any of them recomputes the command's state. */
  readonly watch?: readonly Source<unknown>[];
  /** Default key bindings in canonical form; only for commands whose argument may be left out. */
  readonly keys?: undefined extends CommandMap[K] ? readonly string[] : never;
  /** Optional display category key/name for grouping in Command Palette & Shortcuts Settings. */
  readonly category?: string;
  /** Optional space-separated search keywords for Command Palette. */
  readonly keywords?: string;
  /** True when the command requires arguments and cannot be invoked zero-arg from Palette or bound to a key. */
  readonly requiresArgs?: boolean;
  /** Whether user keybinding customization is permitted (defaults to `true` when `keys` can be bound). */
  readonly allowCustomKeybinding?: boolean;
  /** Whether this command's keybinding still dispatches while a modal dialog (`[data-sokami-modal]`) is open. */
  readonly allowInModal?: boolean;
}

/** How a call to `run` ended. */
export type CommandResult = "done" | "missing" | "disabled" | "failed";

/** What the interface reads about a command. */
export interface CommandState {
  readonly registered: boolean;
  readonly enabled: boolean;
  /** The translated title; `null` while the command is not registered. */
  readonly title: string | null;
  readonly keys: readonly string[];
}

/** Public introspection record of one registered command (for Command Palette and Shortcuts Settings). */
export interface CommandDescriptor {
  readonly id: string;
  readonly plugin: string;
  readonly title: string;
  readonly category: string;
  readonly keywords: string;
  readonly defaultKeys: readonly string[];
  /** Effective active keybindings (user override if present, otherwise `defaultKeys`). */
  readonly keys: readonly string[];
  readonly customized: boolean;
  readonly requiresArgs: boolean;
  readonly allowCustomKeybinding: boolean;
  /** Current zero-arg availability (`enabled(undefined)`). */
  readonly enabled: boolean;
}

/** User keybinding overrides keyed by command id (`[]` explicitly unbinds a command). */
export type KeybindingOverrides = Readonly<Record<string, readonly string[]>>;

/** `ctx.commands`. */
export interface Commands {
  /** Registers a command of the calling plugin; undone when the caller unloads. */
  register<K extends CommandId>(command: Command<K>): () => void;
  /** Runs a command. The promise never rejects. */
  run<K extends CommandId>(id: K, ...args: ArgsOf<K>): Promise<CommandResult>;
  /** A new source of the command's state under these arguments. */
  state<K extends CommandId>(id: K, ...args: ArgsOf<K>): Source<CommandState>;
  /** Lists every currently registered command with translated titles and effective keybindings. */
  list(): readonly CommandDescriptor[];
  /** Monotonic revision source that notifies whenever commands register/unregister or keybindings change. */
  readonly registrySource: Source<number>;
  /** Current persisted user keybinding overrides. */
  readonly overridesSource: Source<KeybindingOverrides>;
  /** Sets custom keybindings for a command (pass `[]` to unbind); throws `SokamiError` on invalid/reserved keys. */
  setKeybinding(id: string, keys: readonly string[]): Promise<void>;
  /** Atomically updates custom keybindings for multiple commands in a single persisted write (e.g. conflict swaps). */
  setKeybindings(updates: Readonly<Record<string, readonly string[]>>): Promise<void>;
  /** Restores a command's default keybindings. */
  resetKeybinding(id: string): Promise<void>;
  /** Restores all commands to their default keybindings. */
  resetAllKeybindings(): Promise<void>;
  /** Returns registered commands currently bound to `key` (excluding `excludeId` if provided). */
  conflictsFor(key: string, excludeId?: string): readonly CommandDescriptor[];
  /** Converts a DOM `KeyboardEvent` into a canonical keybinding string, or `null` when unsupported. */
  keyFromEvent(event: KeyboardEvent): string | null;
  /** Returns true when a canonical keybinding string is reserved by the browser, system, or app menu. */
  isReservedKey(key: string): boolean;
}
