// The props of the models page and of the three entries of the input area, derived from the slot map and what
// each registration injects.

import type { ModelId, ModelProviderId } from "@sokami/contracts";
// Type only: brings in `composer.notice` and `composer.controls`. The input area in turn reads this plugin's
// types; neither imports the other's code.
import type {} from "@sokami/desktop-composer";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { Target } from "@sokami/desktop-sessions";
import type {} from "@sokami/desktop-settings";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type {
  ExportedModelsConfig,
  GlobalProxyMode,
  ModelProtocol,
  ModelProvider,
  RetryStrategy,
} from "@sokami/host-models/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import type { ProviderForm } from "./form.ts";
import type { ModelsState } from "./model.ts";
import type { ModelForm } from "./model-form.ts";
import type { SwitchFailure } from "./picker.ts";
import type { ModelSelection, ResolvedSelection } from "./selection.ts";
import type { FormTarget, ModelsViewStore } from "./view-store.ts";

/**
 * What the page's controls do. None of them rejects: what went wrong is in the view store. The page reads that
 * store and changes it through these, because an operation is more than one change of it; the store's own
 * actions are only used for what belongs to the page itself: a focus move it carried out, and its unmount.
 */
export interface PageHandlers {
  /** Runs the command `models.addProvider`. */
  onAddProvider(): void;
  /** Reads the configuration again after a failed read. */
  onRetryLoad(): void;
  onShowList(): void;
  onShowProvider(providerId: ModelProviderId): void;
  onEditForm(target: FormTarget, form: ProviderForm): void;
  /** A field lost the focus: the fields that showed an error are checked again. */
  onRevalidate(target: FormTarget): void;
  onSave(target: FormTarget): void;
  onOverwrite(providerId: ModelProviderId): void;
  /** Drops the changes of a form. */
  onCancel(target: FormTarget): void;
  onCheck(target: FormTarget): void;
  onCancelCheck(target: FormTarget): void;
  onCheckModel(modelId: ModelId, protocol?: ModelProtocol): void;
  onCancelModelCheck(modelId: ModelId): void;
  onRevealApiKey(providerId: ModelProviderId): Promise<string | null>;

  onOpenRemote(providerId: ModelProviderId): void;
  onRetryRemote(): void;
  onChangeRemote(input: { query?: string; selected?: readonly string[]; autoMatchProtocol?: boolean }): void;
  onSubmitRemote(): void;
  onStopRemote(): void;

  onExportConfig(): Promise<ExportedModelsConfig | null>;
  onImportConfig(text: string): Promise<void>;
  onDismissTransferNotice(): void;

  onOpenAddModel(providerId: ModelProviderId): void;
  onOpenEditModel(modelId: ModelId): void;
  onEditModelForm(form: ModelForm): void;
  onSubmitModel(): void;
  onOverwriteModel(): void;
  onDiscardModel(): void;

  onAskRemoveModel(modelId: ModelId): void;
  onAskRemoveProvider(providerId: ModelProviderId): void;
  onConfirmRemove(): void;

  onCloseDialog(): void;
}

export interface PageInjected extends PageHandlers {
  sources: {
    providers: Source<readonly ModelProvider[]>;
    /** Whether the configuration has been read. */
    model: Source<ModelsState>;
    connection: Source<ConnectionState>;
    proxyMode: Source<GlobalProxyMode | undefined>;
    proxyUrl: Source<string | undefined>;
    noProxy: Source<string | undefined>;
    retryMaxAttempts: Source<number | undefined>;
    retryStrategy: Source<RetryStrategy | undefined>;
    retryBaseDelayMs: Source<number | undefined>;
  };
  onSetProxyMode(mode: GlobalProxyMode): Promise<void>;
  onSetProxyUrl(url: string): Promise<void>;
  onSetNoProxy(noProxy: string): Promise<void>;
  onSetRetryMaxAttempts(attempts: number): Promise<void>;
  onSetRetryStrategy(strategy: RetryStrategy): Promise<void>;
  onSetRetryBaseDelayMs(delayMs: number): Promise<void>;
}

export type ModelsPageProps = SlotComponentProps<
  "settings.page",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  ModelsViewStore,
  PageInjected
>;

/** What the onboarding notice is given. */
export interface OnboardingInjected {
  sources: {
    /** Whether the configuration has been read. */
    model: Source<ModelsState>;
    providers: Source<readonly ModelProvider[]>;
    connection: Source<ConnectionState>;
  };
  /** Runs the command `models.addProvider`. */
  onAddProvider(): void;
  /** Runs the command `models.openSettings`: for the one provider there is, or for the list. */
  onAddModel(providerId: ModelProviderId | null): void;
  /** Reads the configuration again after a failed read. */
  onRetryLoad(): void;
}

/** What the model picker and the reasoning control are given. */
export interface ControlInjected {
  sources: {
    providers: Source<readonly ModelProvider[]>;
    connection: Source<ConnectionState>;
    sessions: Source<readonly SessionSummary[]>;
    /** `ctx.models.selectionSource`. */
    selection: (target: Target) => Source<ResolvedSelection>;
  };
  /** `ctx.models.select()`. Never rejects: `null` when the choice took effect, else how it failed. */
  onSelect(
    target: Target,
    selection: ModelSelection,
    control: "model" | "protocol" | "reasoning",
  ): Promise<SwitchFailure | null>;
  /** Runs the command `models.openSettings`. */
  onManage(): void;
  /** Runs the command `composer.focus`. */
  onFocusInput(): void;
}

// biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
type NoChildren = {};

export type OnboardingProps = SlotComponentProps<"composer.notice", NoChildren, undefined, OnboardingInjected>;

export type ControlProps = SlotComponentProps<"composer.controls", NoChildren, undefined, ControlInjected>;
