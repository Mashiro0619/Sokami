// PanelService: Cordis service exposing `ctx.panel` with automatic per-caller cleanup on plugin unload.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { Source } from "@sokami/store";
import type { PanelModel } from "./store.ts";
import type {
  OpenPanelTabOptions,
  PanelBeforeCloseGuard,
  PanelKindDefinition,
  PanelScope,
  PanelScopeId,
  PanelService as PanelServiceContract,
  PanelTab,
  PanelTabPatch,
  StoredPanelKindDefinition,
} from "./types.ts";

/** `ctx.panel`. */
export class PanelService extends Service implements PanelServiceContract {
  readonly scopeSource: Source<PanelScope>;
  readonly tabsSource: Source<readonly PanelTab[]>;
  readonly activeTabSource: Source<PanelTab | null>;
  readonly kindsSource: Source<readonly StoredPanelKindDefinition[]>;
  private readonly model: PanelModel;
  private readonly openIde: (path: string, line?: number, col?: number) => void;

  constructor(ctx: Context, model: PanelModel, openIde: (path: string, line?: number, col?: number) => void) {
    super(ctx, "panel");
    this.model = model;
    this.openIde = openIde;
    this.scopeSource = model.scopeSource;
    this.tabsSource = model.tabsSource;
    this.activeTabSource = model.activeTabSource;
    this.kindsSource = model.kindsSource;
  }

  registerKind<TDeps = undefined>(definition: PanelKindDefinition<TDeps>): () => void {
    // Bind disposal to the caller's context so unloading a plugin automatically removes its tab kind.
    return this.ctx.effect(() => this.model.registerKind(definition as unknown as StoredPanelKindDefinition));
  }

  registerBeforeClose(kind: string, guard: PanelBeforeCloseGuard): () => void {
    return this.ctx.effect(() => this.model.registerBeforeClose(kind, guard));
  }

  open(options: OpenPanelTabOptions): void {
    this.model.open(options);
  }

  close(kind: string, key: string, scopeId?: PanelScopeId): Promise<boolean> {
    return this.model.close(kind, key, scopeId);
  }

  activate(kind: string, key: string, scopeId?: PanelScopeId): void {
    this.model.activate(kind, key, scopeId);
  }

  updateTab(kind: string, key: string, patch: PanelTabPatch, scopeId?: PanelScopeId): void {
    this.model.updateTab(kind, key, patch, scopeId);
  }

  openInPreferredIde(path: string, line?: number, col?: number): void {
    this.openIde(path, line, col);
  }
}
