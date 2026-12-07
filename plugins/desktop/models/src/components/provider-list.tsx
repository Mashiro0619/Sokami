// The list of model providers on the models page, and the states of that list.

import type { ModelProviderId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { Alert, AlertAction, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Avatar, AvatarFallback } from "@sokami/ui-desktop/components/avatar";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card } from "@sokami/ui-desktop/components/card";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@sokami/ui-desktop/components/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@sokami/ui-desktop/components/dropdown-menu";
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Item } from "@sokami/ui-desktop/components/item";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import {
  type ActionMenuEntry,
  ContextMenuEntries,
  DropdownMenuEntries,
} from "@sokami/ui-desktop/composed/menu-entries";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Box, Check, ChevronRight, Download, Ellipsis, Plus, TriangleAlert, Upload, X } from "lucide-react";
import { type ChangeEvent, type KeyboardEvent, useRef, useState } from "react";
import type { PageHandlers } from "../entries.ts";
import { errorText } from "../errors.ts";
import { firstCharacter, hostOf } from "../format.ts";
import type { ModelsState } from "../model.ts";
import { focusKey, type TransferNotice } from "../view-store.ts";
import { NoticeAlert } from "./notice.tsx";
import { RequestButton } from "./request-button.tsx";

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

  const menuEntries: readonly ActionMenuEntry[] = [
    { id: "edit", label: t("models.list.edit"), disabled: false, onSelect: edit },
    {
      id: "remove",
      label: t("models.list.remove"),
      disabled: !connected,
      destructive: true,
      separatorBefore: true,
      onSelect: remove,
    },
  ];

  return (
    <ContextMenu onOpenChangeComplete={onMenuClosed}>
      <ContextMenuTrigger
        // biome-ignore lint/a11y/useSemanticElements: an item of the list; `li` would need the card to be a `ul`.
        render={<div role="listitem" />}
        className="group/row relative flex items-center transition-colors hover:bg-secondary/65 not-first:before:absolute not-first:before:inset-x-4 not-first:before:top-0 not-first:before:h-px not-first:before:bg-border/60 dark:hover:bg-secondary/40"
      >
        <Item
          variant="default"
          render={
            <button
              ref={row}
              type="button"
              data-provider-row=""
              data-models-focus={focusKey({ kind: "providerRow", providerId: provider.id })}
              tabIndex={tabStop ? 0 : -1}
              onClick={onOpen}
              onFocus={onFocus}
              onKeyDown={(event) => {
                if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
                  event.preventDefault();
                  setMenuOpen(true);
                }
              }}
            />
          }
          className="min-w-0 flex-1 flex-nowrap cursor-default gap-3 rounded-none border-0 px-4 py-3 text-left focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:ring-inset"
        >
          <Avatar aria-hidden="true">
            <AvatarFallback>{firstCharacter(provider.name)}</AvatarFallback>
          </Avatar>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm">{provider.name}</span>
              {unsaved ? <Badge variant="secondary">{t("models.list.unsaved")}</Badge> : null}
              {apiKey.unreadable ? (
                <Badge variant="destructive">
                  <TriangleAlert aria-hidden="true" />
                  {t("models.list.keyUnreadable")}
                </Badge>
              ) : envMissing ? (
                <Badge variant="warning">
                  <TriangleAlert aria-hidden="true" />
                  {t("models.list.envMissing")}
                </Badge>
              ) : envActive && apiKey.envVar !== null ? (
                <Badge variant="secondary" className="font-mono">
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
        </Item>
        <span className="pointer-events-none absolute top-1/2 right-10 flex -translate-y-1/2 opacity-0 transition-opacity duration-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-has-aria-expanded/row:pointer-events-auto group-has-aria-expanded/row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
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
              <DropdownMenuEntries entries={menuEntries} />
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-auto min-w-40" finalFocus={row}>
        <ContextMenuEntries entries={menuEntries} />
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
          <IconActionButton
            label={t("models.list.import")}
            tooltip={reason ?? t("models.list.import")}
            disabled={reason !== null}
            focusableWhenDisabled
            data-models-import=""
            onClick={() => fileInput.current?.click()}
          >
            <Upload />
          </IconActionButton>
        ) : null}
        {listed ? (
          <>
            <IconActionButton
              label={t("models.list.export")}
              tooltip={reason ?? t("models.list.export")}
              disabled={reason !== null}
              focusableWhenDisabled
              data-models-export=""
              onClick={() => void onExport()}
            >
              <Download />
            </IconActionButton>
            <RequestButton
              variant="secondary"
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
        <Alert role="status">
          <Check aria-hidden="true" className="text-success" />
          <AlertTitle>{t(transferNotice.notice.message, transferNotice.notice.params)}</AlertTitle>
          <AlertAction>
            <IconActionButton tooltip={t("models.common.close")} onClick={handlers.onDismissTransferNotice}>
              <X />
            </IconActionButton>
          </AlertAction>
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
        <Empty className="rounded-2xl bg-secondary/35 py-12 ring-1 ring-foreground/6 dark:bg-card/85 dark:ring-foreground/8">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Box />
            </EmptyMedia>
            <EmptyTitle>{t("models.list.emptyTitle")}</EmptyTitle>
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
        <Card
          role="list"
          aria-label={t("models.list.heading")}
          className="gap-0 overflow-hidden rounded-2xl border-0 bg-secondary/35 py-0 shadow-none ring-1 ring-foreground/6 dark:bg-card/85 dark:ring-foreground/8"
          onKeyDown={onKeyDown}
        >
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
