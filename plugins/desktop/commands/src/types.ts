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

/** `ctx.commands`. */
export interface Commands {
  /** Registers a command of the calling plugin; undone when the caller unloads. */
  register<K extends CommandId>(command: Command<K>): () => void;
  /** Runs a command. The promise never rejects. */
  run<K extends CommandId>(id: K, ...args: ArgsOf<K>): Promise<CommandResult>;
  /** A new source of the command's state under these arguments. */
  state<K extends CommandId>(id: K, ...args: ArgsOf<K>): Source<CommandState>;
}
