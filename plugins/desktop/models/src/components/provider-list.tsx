// The list of model providers on the models page, and the states of that list.

import type { ModelProviderId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { Alert, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card } from "@sokami/ui-desktop/components/card";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@sokami/ui-desktop/components/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Box, Check, ChevronRight, Download, Ellipsis, Plus, TriangleAlert, Upload, X } from "lucide-react";
import { type ChangeEvent, type KeyboardEvent, useRef, useState } from "react";
import type { PageHandlers } from "../entries.ts";
import { errorText } from "../errors.ts";
import { firstCharacter, hostOf } from "../format.ts";
import type { ModelsState } from "../model.ts";
import { focusKey, type TransferNotice } from "../view-store.ts";
import { NoticeAlert } from "./notice.tsx";
import { IconButton, RequestButton } from "./request-button.tsx";

const ROW = "[data-provider-row]";

interface ProviderRowProps {
  provider: ModelProvider;
  unsaved: boolean;
  /** Whether this row is the list's Tab stop. */
  tabStop: boolean;
  connected: boolean;
  t: Translate;
  onOpen(): void;
  onRemove(): void;
  onFocus(): void;
}

/** One provider: the row opens its page, the menu holds what else can be done with it. */
function ProviderRow({ provider, unsaved, tabStop, connected, t, onOpen, onRemove, onFocus }: ProviderRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const row = useRef<HTMLButtonElement>(null);
  // A chosen item acts once its menu has closed and given the focus back: the page it opens, or the dialog,
  // moves the focus itself, and a menu that is still closing would take it away again.
  const chosen = useRef<(() => void) | null>(null);
  const onMenuClosed = (open: boolean): void => {
    if (open) return;
    row.current?.focus();
    const action = chosen.current;
    chosen.current = null;
    action?.();
  };
  const edit = (): void => {
    chosen.current = onOpen;
  };
  const remove = (): void => {
    chosen.current = onRemove;
  };
  const count = provider.models.length;
  const { apiKey } = provider;
  const envMissing = !apiKey.unreadable && !apiKey.set && apiKey.envVar !== null && !apiKey.envSet;
  const envActive = !apiKey.unreadable && !apiKey.set && apiKey.envVar !== null && apiKey.envSet;

  return (
    <ContextMenu onOpenChangeComplete={onMenuClosed}>
      <ContextMenuTrigger
        // biome-ignore lint/a11y/useSemanticElements: an item of the list; `li` would need the card to be a `ul`.
        render={<div role="listitem" />}
        className="group/row relative flex items-center hover:bg-muted not-first:border-t"
      >
        <button
          ref={row}
          type="button"
          data-provider-row=""
          data-models-focus={focusKey({ kind: "providerRow", providerId: provider.id })}
          tabIndex={tabStop ? 0 : -1}
          className="flex min-w-0 flex-1 cursor-default items-center gap-3 px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          onClick={onOpen}
          onFocus={onFocus}
          onKeyDown={(event) => {
            if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
              event.preventDefault();
              setMenuOpen(true);
            }
          }}
        >
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-sm"
          >
            {firstCharacter(provider.name)}
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm">{provider.name}</span>
              {unsaved ? <Badge variant="secondary">{t("models.list.unsaved")}</Badge> : null}
              {apiKey.unreadable ? (
                <Badge variant="destructive" className="gap-1 font-normal">
                  <TriangleAlert aria-hidden="true" className="size-3" />
                  {t("models.list.keyUnreadable")}
                </Badge>
              ) : envMissing ? (
                <Badge variant="outline" className="gap-1 border-warning/50 font-normal text-warning">
                  <TriangleAlert aria-hidden="true" className="size-3" />
                  {t("models.list.envMissing")}
                </Badge>
              ) : envActive && apiKey.envVar !== null ? (
                <Badge variant="secondary" className="font-mono text-[11px] font-normal">
                  {apiKey.envVar}
                </Badge>
              ) : null}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {t("models.list.protocolHost", {
                protocol: t(`models.protocol.${provider.protocol}`),
                host: hostOf(provider.baseUrl),
              })}
            </span>
            <span className="text-xs text-muted-foreground">
              {count === 0 ? t("models.list.noModels") : t("models.list.modelCount", { count })}
            </span>
          </span>
          {/* The place of the "more" button, which lies over the row. */}
          <span aria-hidden="true" className="size-7 shrink-0" />
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </button>
        <span className="absolute top-1/2 right-10 flex -translate-y-1/2">
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} onOpenChangeComplete={onMenuClosed}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("models.list.more")}
                        // The list is one Tab stop: from the keyboard the menu opens with Shift+F10.
                        tabIndex={-1}
                      />
                    }
                  />
                }
              >
                <Ellipsis />
              </TooltipTrigger>
              <TooltipContent>{t("models.list.more")}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-auto min-w-40" finalFocus={row}>
              <DropdownMenuItem onClick={edit}>{t("models.list.edit")}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" disabled={!connected} onClick={remove}>
                {t("models.list.remove")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-auto min-w-40" finalFocus={row}>
        <ContextMenuItem onClick={edit}>{t("models.list.edit")}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" disabled={!connected} onClick={remove}>
          {t("models.list.remove")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export interface ProviderListProps {
  providers: readonly ModelProvider[];
  /** Whether the configuration has been read. */
  model: ModelsState;
  connected: boolean;
  /** The providers whose form has changes that are not saved. */
  unsaved: ReadonlySet<ModelProviderId>;
  transferNotice: TransferNotice | null;
  t: Translate;
  handlers: PageHandlers;
}

/** The section "model providers". The list is one Tab stop; the arrow keys move between its rows. */
export function ProviderList({ providers, model, connected, unsaved, transferNotice, t, handlers }: ProviderListProps) {
  const loadingSlow = useLasting(model.status === "loading");
  // The row the Tab key comes back to: the one that had the focus last.
  const [lastFocused, setLastFocused] = useState<ModelProviderId | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const tabStop = providers.some((provider) => provider.id === lastFocused) ? lastFocused : providers[0]?.id;
  const reason = connected ? null : t("models.common.disconnected");
  const ready = model.status === "ready";
  const listed = ready && providers.length > 0;

  const onExport = async (): Promise<void> => {
    const config = await handlers.onExportConfig();
    if (config === null) return;
    const blob = new Blob([`${JSON.stringify(config, null, 2)}\n`], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "sokami-models.json";
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const onFileSelected = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) return;
    void file.text().then((text) => handlers.onImportConfig(text));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = event.target;
    // Keys on the "more" button are its own.
    if (!(current instanceof HTMLElement) || !current.matches(ROW)) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(ROW)];
    const index = rows.indexOf(current);
    const target =
      event.key === "ArrowDown"
        ? rows[index + 1]
        : event.key === "ArrowUp"
          ? index > 0
            ? rows[index - 1]
            : undefined
          : event.key === "Home"
            ? rows[0]
            : event.key === "End"
              ? rows[rows.length - 1]
              : null;
    if (target === null) return;
    // Handled here: the key neither scrolls the page nor is dispatched as a command.
    event.preventDefault();
    target?.focus();
  };

  return (
    <section className="flex flex-col gap-2">
      <div className="flex min-h-7 items-center gap-1.5">
        <h2 className="min-w-0 flex-1 px-1 text-xs text-muted-foreground">{t("models.list.heading")}</h2>
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          tabIndex={-1}
          className="sr-only"
          aria-label={t("models.list.import")}
          onChange={onFileSelected}
        />
        {ready ? (
          <IconButton
            label={t("models.list.import")}
            hint={t("models.list.import")}
            reason={reason}
            data-models-import=""
            onClick={() => fileInput.current?.click()}
          >
            <Upload />
          </IconButton>
        ) : null}
        {listed ? (
          <>
            <IconButton
              label={t("models.list.export")}
              hint={t("models.list.export")}
              reason={reason}
              data-models-export=""
              onClick={() => void onExport()}
            >
              <Download />
            </IconButton>
            <RequestButton
              variant="outline"
              size="sm"
              reason={reason}
              data-models-focus={focusKey({ kind: "addProvider" })}
              onClick={handlers.onAddProvider}
            >
              <Plus />
              {t("models.list.add")}
            </RequestButton>
          </>
        ) : null}
      </div>
      {connected ? null : <p className="px-1 text-xs text-muted-foreground">{t("models.common.disconnected")}</p>}
      {transferNotice === null ? null : transferNotice.kind === "error" ? (
        <NoticeAlert
          variant="destructive"
          title={t(transferNotice.notice.message, transferNotice.notice.params)}
          details={transferNotice.notice.details}
          actions={
            <Button variant="outline" size="sm" onClick={handlers.onDismissTransferNotice}>
              {t("models.common.close")}
            </Button>
          }
        />
      ) : (
        <Alert role="status" className="flex items-center justify-between gap-2 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Check aria-hidden="true" className="size-4 shrink-0 text-success" />
            <AlertTitle className="font-normal">
              {t(transferNotice.notice.message, transferNotice.notice.params)}
            </AlertTitle>
          </div>
          <IconButton label={t("models.common.close")} onClick={handlers.onDismissTransferNotice}>
            <X />
          </IconButton>
        </Alert>
      )}
      {model.status === "loading" ? (
        loadingSlow ? (
          <p role="status" className="flex items-center gap-2 px-1 text-sm text-muted-foreground">
            <Spinner />
            {t("models.list.loading")}
          </p>
        ) : null
      ) : model.status === "error" ? (
        <NoticeAlert
          variant="destructive"
          title={t("models.list.loadFailed")}
          details={model.error === null ? null : errorText(model.error)}
          actions={
            <RequestButton variant="outline" size="sm" reason={reason} onClick={handlers.onRetryLoad}>
              {t("models.common.retry")}
            </RequestButton>
          }
        />
      ) : providers.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Box />
            </EmptyMedia>
            <EmptyTitle className="font-normal">{t("models.list.emptyTitle")}</EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <RequestButton
              reason={reason}
              data-models-focus={focusKey({ kind: "addProvider" })}
              onClick={handlers.onAddProvider}
            >
              <Plus />
              {t("models.list.add")}
            </RequestButton>
          </EmptyContent>
        </Empty>
      ) : (
        <Card role="list" aria-label={t("models.list.heading")} className="gap-0 py-0" onKeyDown={onKeyDown}>
          {providers.map((provider) => (
            <ProviderRow
              key={provider.id}
              provider={provider}
              unsaved={unsaved.has(provider.id)}
              tabStop={provider.id === tabStop}
              connected={connected}
              t={t}
              onOpen={() => handlers.onShowProvider(provider.id)}
              onRemove={() => handlers.onAskRemoveProvider(provider.id)}
              onFocus={() => setLastFocused(provider.id)}
            />
          ))}
        </Card>
      )}
    </section>
  );
}
