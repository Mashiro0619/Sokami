// ComposerService: Cordis service exposing `ctx.composer` for quote chips, text insertion, and focus.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type { Source } from "@sokami/store";
import type { Drafts } from "./draft.ts";
import type { ComposerQuote, ComposerService as ComposerServiceContract } from "./types.ts";
import { type ComposerViewStore, placeKey } from "./view-store.ts";

const EMPTY_QUOTES: readonly ComposerQuote[] = [];

export interface ComposerServiceDeps {
  readonly store: ComposerViewStore;
  readonly drafts: Pick<Drafts, "change">;
  readonly currentSource: Source<CurrentState>;
  focus(): void;
}

/** `ctx.composer`. */
export class ComposerService extends Service implements ComposerServiceContract {
  private readonly deps: ComposerServiceDeps;

  constructor(ctx: Context, deps: ComposerServiceDeps) {
    super(ctx, "composer");
    this.deps = deps;
  }

  private resolveTarget(target?: Target): Target | null {
    return target ?? this.deps.currentSource.getSnapshot().current;
  }

  addQuote(quote: ComposerQuote, target?: Target): void {
    const resolved = this.resolveTarget(target);
    if (resolved === null) return;
    this.deps.store.actions.ensure(resolved);
    this.deps.store.actions.addQuote(placeKey(resolved), quote);
  }

  removeQuote(quoteId: string, target?: Target): void {
    const resolved = this.resolveTarget(target);
    if (resolved === null) return;
    this.deps.store.actions.removeQuote(placeKey(resolved), quoteId);
  }

  clearQuotes(target?: Target): void {
    const resolved = this.resolveTarget(target);
    if (resolved === null) return;
    this.deps.store.actions.clearQuotes(placeKey(resolved));
  }

  listQuotes(target?: Target): readonly ComposerQuote[] {
    const resolved = this.resolveTarget(target);
    if (resolved === null) return EMPTY_QUOTES;
    return this.deps.store.getSnapshot().quotesByPlace[placeKey(resolved)] ?? EMPTY_QUOTES;
  }

  quotesSource(target?: Target): Source<readonly ComposerQuote[]> {
    const read = (): readonly ComposerQuote[] => this.listQuotes(target);
    return {
      getSnapshot: read,
      subscribe: (listener) => {
        let prev = read();
        const notify = (): void => {
          const next = read();
          if (next === prev) return;
          prev = next;
          listener();
        };
        const offStore = this.deps.store.subscribe(notify);
        const offCurrent = target === undefined ? this.deps.currentSource.subscribe(notify) : undefined;
        return () => {
          offStore();
          offCurrent?.();
        };
      },
    };
  }

  insertText(text: string, target?: Target): void {
    const resolved = this.resolveTarget(target);
    if (resolved === null || text === "") return;
    const key = placeKey(resolved);
    this.deps.store.actions.ensure(resolved);
    const existing = this.deps.store.getSnapshot().places[key]?.text ?? "";
    const joined = existing === "" ? text : `${existing}${existing.endsWith("\n") ? "" : "\n"}${text}`;
    this.deps.drafts.change(resolved, joined, false);
  }

  focus(): void {
    this.deps.focus();
  }
}
