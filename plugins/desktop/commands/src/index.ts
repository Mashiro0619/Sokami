// Desktop plugin `commands`: the command registry, running commands, their state, and keys dispatched as commands.

import { type Context, Service } from "@deepseek-ai/cordis";
// Type only: it brings in the declaration of ctx.i18n.
import type { MessageKey } from "@sokami/desktop-i18n";
import type { Source } from "@sokami/store";
import { z } from "zod";
import { type CommandsCore, createCore, type StoredCommand } from "./core.ts";
import { decideDispatch } from "./dispatch.ts";
import { keyFromEvent } from "./keys.ts";
import type { ArgsOf, Command, CommandId, CommandResult, CommandState, Commands } from "./types.ts";

export type { ArgsOf, Command, CommandId, CommandMap, CommandResult, CommandState, Commands } from "./types.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    commands: Commands;
  }
}

export const name = "commands";
export const inject = ["i18n"];

export const Config = z.strictObject({});

class CommandsService extends Service implements Commands {
  private readonly core: CommandsCore;

  constructor(ctx: Context, core: CommandsCore) {
    super(ctx, "commands");
    this.core = core;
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
    };
    return this.ctx.effect(() => core.register(plugin, stored));
  }

  run<K extends CommandId>(id: K, ...args: ArgsOf<K>): Promise<CommandResult> {
    return this.core.run(id, args[0]);
  }

  state<K extends CommandId>(id: K, ...args: ArgsOf<K>): Source<CommandState> {
    return this.core.state(id, args[0]);
  }
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest('[role="textbox"]') !== null;
}

/** Creates the registry, provides the service and listens for keys on the window. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const i18n = ctx.i18n;
  const core = createCore({
    // Titles are checked against the dictionaries where the command is registered.
    t: (key) => i18n.t(key as MessageKey),
    locale: i18n.locale,
    logError: (message, fields) => logger.error(message, fields),
  });
  new CommandsService(ctx, core);

  const onKeyDown = (event: KeyboardEvent): void => {
    const decision = decideDispatch({
      defaultPrevented: event.defaultPrevented,
      // 229 is what a key press handled by an input method reports.
      composing: event.isComposing || event.keyCode === 229,
      modalOpen: document.querySelector("[data-sokami-modal]") !== null,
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
