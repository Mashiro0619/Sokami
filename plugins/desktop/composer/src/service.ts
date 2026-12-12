// ComposerService: Cordis service exposing `ctx.composer` for quote chips, text insertion, and focus.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type { Source } from "@sokami/store";
import type { Drafts } from "./draft.ts";
import type {
  BeforeFirstTurnHook,
  ComposerQuote,
  ComposerService as ComposerServiceContract,
  SlashCommandItem,
  SlashCommandProvider,
} from "./types.ts";
import { type ComposerViewStore, placeKey } from "./view-store.ts";

const EMPTY_QUOTES: readonly ComposerQuote[] = [];
const GROUP_RANK: Record<SlashCommandItem["group"], number> = { builtin: 0, skill: 1, mcp: 2 };

export interface ComposerServiceDeps {
  readonly store: ComposerViewStore;
  readonly drafts: Pick<Drafts, "change" | "enter" | "save">;
  readonly currentSource: Source<CurrentState>;
  focus(): void;
}

/** `ctx.composer`. */
export class ComposerService extends Service implements ComposerServiceContract {
  private readonly deps: ComposerServiceDeps;
  private readonly slashProviders: SlashCommandProvider[] = [];
  private readonly beforeFirstTurnHooks: BeforeFirstTurnHook[] = [];

  constructor(ctx: Context, deps: ComposerServiceDeps) {
    super(ctx, "composer");
    this.deps = deps;
  }

  registerSlashProvider(provider: SlashCommandProvider): () => void {
    return this.ctx.effect(() => {
      this.slashProviders.push(provider);
      return () => {
        const idx = this.slashProviders.indexOf(provider);
        if (idx !== -1) this.slashProviders.splice(idx, 1);
      };
    });
  }

  registerBeforeFirstTurn(hook: BeforeFirstTurnHook): () => void {
    return this.ctx.effect(() => {
      this.beforeFirstTurnHooks.push(hook);
      return () => {
        const idx = this.beforeFirstTurnHooks.indexOf(hook);
        if (idx !== -1) this.beforeFirstTurnHooks.splice(idx, 1);
      };
    });
  }

  async runBeforeFirstTurn(input: Parameters<BeforeFirstTurnHook>[0]): Promise<void> {
    for (const hook of [...this.beforeFirstTurnHooks]) {
      await hook(input);
    }
  }

  /** Queries all registered slash providers in parallel, deduplicates by id, and sorts cleanly by group. */
  async querySlashCommands(input: { target: Target; query: string }): Promise<SlashCommandItem[]> {
    const settled = await Promise.allSettled([...this.slashProviders].map((provider) => provider(input)));
    const seen = new Set<string>();
    const items: SlashCommandItem[] = [];
    for (const res of settled) {
      if (res.status !== "fulfilled") continue;
      for (const item of res.value) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }
    items.sort((a, b) => GROUP_RANK[a.group] - GROUP_RANK[b.group] || a.name.localeCompare(b.name));
    return items;
  }

  private resolveTarget(target?: Target): Target | null {
    return target ?? this.deps.currentSource.getSnapshot().current;
  }

  addQuote(quote: ComposerQuote, target?: Target, onSettled?: () => void): void {
    const resolved = this.resolveTarget(target);
    if (resolved === null) return;
    this.deps.drafts.enter(resolved, null);
    const key = placeKey(resolved);
    const store = this.deps.store;
    store.actions.addQuote(key, quote);
    if (onSettled) {
      const release = this.ctx.effect(() =>
        store.subscribe(() => {
          const snapshot = store.getSnapshot();
          const active = snapshot.quotesByPlace[key]?.some((item) => item.id === quote.id);
          const acknowledged = snapshot.savedQuotesByPlace[key]?.some(
            (item) => item.id === quote.id && item.markdown === quote.markdown,
          );
          if (active && !acknowledged) return;
          release();
          onSettled();
        }),
      );
    }
    this.deps.drafts.save(resolved);
  }

  removeQuote(quoteId: string, target?: Target): void {
    const resolved = this.resolveTarget(target);
    if (resolved === null) return;
    this.deps.store.actions.removeQuote(placeKey(resolved), quoteId);
    this.deps.drafts.save(resolved);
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
