// Settings page for `@sokami/desktop-memory`: Global/Project transparent Markdown memories, inline editor, tombstones & opt-in distillation.

import type { MemoryTombstoneId, ModelId, ProjectId, SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SourceHook } from "@sokami/desktop-slots";
import type {
  MemoryDocument,
  MemoryScope,
  MemorySummary,
  MemoryTombstone,
  MemoryType,
} from "@sokami/host-memory/protocol";
import type { ModelProvider } from "@sokami/host-models/protocol";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@sokami/ui-desktop/components/accordion";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import { Empty, EmptyDescription, EmptyHeader } from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { Label } from "@sokami/ui-desktop/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Tabs, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { FolderOpen, Pencil, Plus, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface MemoryScopeSnapshot {
  readonly rootDir: string;
  readonly indexMarkdown: string;
  readonly items: readonly MemorySummary[];
}

export interface MemoryViewState {
  readonly loading: boolean;
  readonly projectId: ProjectId | null;
  readonly activeSessionId: SessionId | null;
  readonly distillationEnabled: boolean;
  readonly distillationModel: ModelId | null;
  readonly global: MemoryScopeSnapshot;
  readonly project: MemoryScopeSnapshot | null;
  readonly tombstones: readonly MemoryTombstone[];
}

export interface MemorySettingsProps {
  readonly t: Translate;
  readonly useState: SourceHook<MemoryViewState>;
  readonly useConnected: SourceHook<boolean>;
  readonly useProviders: SourceHook<readonly ModelProvider[]>;
  onDirtyChange?(dirty: boolean): void;
  onReload(): Promise<void>;
  onSetDistillationEnabled(enabled: boolean): Promise<void>;
  onSetDistillationModel(modelId: ModelId | null): Promise<void>;
  onRead(scope: MemoryScope, slug: string, projectId?: ProjectId | null): Promise<MemoryDocument>;
  onWrite(input: {
    scope: MemoryScope;
    projectId?: ProjectId | null;
    slug: string;
    name: string;
    description: string;
    type: MemoryType;
    body: string;
  }): Promise<void>;
  onDelete(scope: MemoryScope, slug: string, projectId?: ProjectId | null): Promise<void>;
  onClearTombstone(id: MemoryTombstoneId): Promise<void>;
  onDistillActiveSession(): Promise<{ savedCount: number; skippedTombstoneCount: number }>;
  onOpenPath(path: string): void;
  onOpenScopeDir(scope: MemoryScope, projectId?: ProjectId | null): Promise<void>;
}

const MEMORY_TYPES: readonly MemoryType[] = ["user", "feedback", "project", "reference"];
const DEFAULT_MODEL_SENTINEL = "__default__";

export function MemorySettingsPage({
  t,
  useState: useMemoryState,
  useConnected,
  useProviders,
  onDirtyChange,
  onReload,
  onSetDistillationEnabled,
  onSetDistillationModel,
  onRead,
  onWrite,
  onDelete,
  onClearTombstone,
  onDistillActiveSession,
  onOpenPath,
  onOpenScopeDir,
}: MemorySettingsProps) {
  const state = useMemoryState();
  const connected = useConnected();
  const providers = useProviders();

  const [tab, setTab] = useState<"global" | "project" | "tombstones">("global");
  const [distilling, setDistilling] = useState(false);

  // Inline create/edit form state (captures projectId at open time so background session changes never redirect writes).
  const [editing, setEditing] = useState<{
    mode: "create" | "edit";
    scope: MemoryScope;
    projectId: ProjectId | null;
  } | null>(null);
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [memType, setMemType] = useState<MemoryType>("user");
  const [body, setBody] = useState("");
  const [editorBaseline, setEditorBaseline] = useState("");
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<MemorySummary | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const loadingSlow = useLasting(state.loading);

  useEffect(() => {
    if (connected) void onReload();
  }, [connected, onReload]);

  const runAction = async (fn: () => Promise<void>): Promise<void> => {
    setActionError(null);
    try {
      await fn();
    } catch (error) {
      setActionError(
        t("memory.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    }
  };

  const isEditorDirty =
    editing !== null && JSON.stringify({ slug, name, description, memType, body }) !== editorBaseline;
  const editorFormRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    onDirtyChange?.(isEditorDirty);
  }, [isEditorDirty, onDirtyChange]);
  useEffect(
    () => () => {
      onDirtyChange?.(false);
    },
    [onDirtyChange],
  );
  useEffect(() => {
    if (editing === null) return;
    const frame = requestAnimationFrame(() => {
      editorFormRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      editorFormRef.current
        ?.querySelector<HTMLElement>(
          'input:not(:disabled):not([type="hidden"]):not([aria-hidden="true"]):not([tabindex="-1"]), textarea:not(:disabled)',
        )
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);

  const guardDiscard = (action: () => void): void => {
    if (isEditorDirty) {
      setPendingDiscard(() => action);
      return;
    }
    action();
  };

  const openCreateForm = (scope: MemoryScope): void => {
    const defaultType: MemoryType = scope === "project" ? "project" : "user";
    setEditing({ mode: "create", scope, projectId: scope === "project" ? state.projectId : null });
    setSlug("");
    setName("");
    setDescription("");
    setMemType(defaultType);
    setBody("");
    setEditorBaseline(JSON.stringify({ slug: "", name: "", description: "", memType: defaultType, body: "" }));
  };

  const openEditForm = async (scope: MemoryScope, itemSlug: string, itemProjectId: ProjectId | null): Promise<void> => {
    await runAction(async () => {
      const doc = await onRead(scope, itemSlug, itemProjectId);
      setEditing({ mode: "edit", scope, projectId: itemProjectId });
      setSlug(doc.slug);
      setName(doc.name);
      setDescription(doc.description);
      setMemType(doc.type);
      setBody(doc.body);
      setEditorBaseline(
        JSON.stringify({
          slug: doc.slug,
          name: doc.name,
          description: doc.description,
          memType: doc.type,
          body: doc.body,
        }),
      );
    });
  };

  const handleSave = async (): Promise<void> => {
    if (!connected || editing === null || slug.trim() === "" || name.trim() === "" || body.trim() === "") return;
    setActionError(null);
    setSaving(true);
    try {
      await onWrite({
        scope: editing.scope,
        projectId: editing.projectId,
        slug: slug.trim(),
        name: name.trim(),
        description: description.trim(),
        type: memType,
        body: body.trim(),
      });
      toast(t("memory.settings.saveSuccess"));
      setActionError(null);
      setEditing(null);
    } catch (error) {
      setActionError(
        t("memory.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setSaving(false);
    }
  };

  const handleDistillNow = async (): Promise<void> => {
    if (state.activeSessionId === null) {
      toast(t("memory.settings.distillNoSession"));
      return;
    }
    setActionError(null);
    setDistilling(true);
    try {
      const result = await onDistillActiveSession();
      toast(
        t("memory.settings.distillDone", {
          saved: result.savedCount,
          skipped: result.skippedTombstoneCount,
        }),
      );
    } catch (error) {
      setActionError(
        t("memory.settings.actionFailed", { message: error instanceof Error ? error.message : String(error) }),
      );
    } finally {
      setDistilling(false);
    }
  };

  const typeLabel = (value: MemoryType): string => {
    switch (value) {
      case "user":
        return t("memory.settings.typeUser");
      case "feedback":
        return t("memory.settings.typeFeedback");
      case "project":
        return t("memory.settings.typeProject");
      case "reference":
        return t("memory.settings.typeReference");
    }
  };

  const modelItems = [
    { value: DEFAULT_MODEL_SENTINEL, label: t("memory.settings.distillModelDefault") },
    ...providers.flatMap((provider) =>
      provider.models.map((model) => ({
        value: model.id as string,
        label: `${provider.name} / ${model.name}`,
      })),
    ),
  ];

  const memoryTypeItems = MEMORY_TYPES.map((mt) => ({ value: mt, label: typeLabel(mt) }));

  const activeScopeSnapshot = tab === "global" ? state.global : tab === "project" ? state.project : null;
  const activeScope: MemoryScope | null = tab === "global" ? "global" : tab === "project" ? "project" : null;

  return (
    <section aria-label={t("memory.settings.title")} className="flex flex-col gap-5">
      <p className="text-sm text-muted-foreground">{t("memory.settings.subtitle")}</p>

      {/* Optional Distillation Settings Card using official SettingGroup / SettingRow / Select */}
      <SettingGroup>
        <SettingRow title={t("memory.settings.distillTitle")} description={t("memory.settings.distillDesc")}>
          <Switch
            aria-label={t("memory.settings.distillTitle")}
            checked={state.distillationEnabled}
            disabled={!connected}
            onCheckedChange={(checked) => void runAction(() => onSetDistillationEnabled(checked))}
          />
        </SettingRow>
        <SettingRow title={t("memory.settings.distillModelLabel")}>
          <Select
            items={modelItems}
            disabled={!connected}
            value={state.distillationModel ?? DEFAULT_MODEL_SENTINEL}
            onValueChange={(value) => {
              if (value === null) return;
              void runAction(() =>
                onSetDistillationModel(value === DEFAULT_MODEL_SENTINEL ? null : (value as ModelId)),
              );
            }}
          >
            <SelectTrigger aria-label={t("memory.settings.distillModelLabel")} className="min-w-48 max-w-64">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" aria-label={t("memory.settings.distillModelLabel")}>
              {modelItems.map((entry) => (
                <SelectItem key={entry.value} value={entry.value}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!connected || distilling || state.activeSessionId === null}
            onClick={() => void handleDistillNow()}
          >
            <Sparkles className="size-3.5" />
            {distilling ? t("memory.settings.distillRunning") : t("memory.settings.distillNow")}
          </Button>
        </SettingRow>
      </SettingGroup>

      {/* Tabs & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={tab}
          onValueChange={(next) => {
            if (next === "global" || next === "project" || next === "tombstones") {
              if (next === tab) return;
              guardDiscard(() => {
                setTab(next);
                setEditing(null);
              });
            }
          }}
        >
          <TabsList aria-label={t("memory.settings.title")}>
            <TabsTrigger value="global">
              {t("memory.settings.tabGlobal", { count: state.global.items.length })}
            </TabsTrigger>
            <TabsTrigger value="project">
              {t("memory.settings.tabProject", { count: state.project?.items.length ?? 0 })}
            </TabsTrigger>
            <TabsTrigger value="tombstones">
              {t("memory.settings.tabTombstones", { count: state.tombstones.length })}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex items-center gap-2">
          {activeScope !== null && (activeScope === "global" || state.projectId !== null) ? (
            <>
              <Button
                type="button"
                size="sm"
                disabled={!connected}
                onClick={() => guardDiscard(() => openCreateForm(activeScope))}
              >
                <Plus className="size-3.5" />
                {t("memory.settings.newMemory")}
              </Button>
              {activeScopeSnapshot !== null && activeScopeSnapshot.rootDir !== "" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!connected}
                  onClick={() => void runAction(() => onOpenScopeDir(activeScope, state.projectId))}
                >
                  <FolderOpen className="size-3.5" />
                  {t("memory.settings.openDir")}
                </Button>
              ) : null}
            </>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!connected || state.loading}
            onClick={() => void onReload()}
          >
            <RefreshCw className={cn("size-3.5", loadingSlow && "animate-spin")} />
            {t("memory.settings.refresh")}
          </Button>
        </div>
      </div>

      {actionError !== null ? <RowError>{actionError}</RowError> : null}

      {/* Inline Editor */}
      {editing !== null ? (
        <SettingGroup
          title={
            editing.mode === "create"
              ? t("memory.settings.editorTitleCreate")
              : t("memory.settings.editorTitleEdit", { slug })
          }
        >
          <form
            ref={editorFormRef}
            onSubmit={(e) => e.preventDefault()}
            className="flex flex-col gap-3.5 p-4"
            onKeyDown={(e) => {
              if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key !== "Escape") return;
              if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
              e.preventDefault();
              e.stopPropagation();
              guardDiscard(() => setEditing(null));
            }}
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-form-slug" className="text-xs text-muted-foreground">
                  {t("memory.settings.fieldSlug")}
                </Label>
                <Input
                  id="memory-form-slug"
                  value={slug}
                  disabled={editing.mode === "edit"}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder={t("memory.settings.fieldSlugPlaceholder")}
                  className="font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-form-type" className="text-xs text-muted-foreground">
                  {t("memory.settings.fieldType")}
                </Label>
                <Select
                  items={memoryTypeItems}
                  value={memType}
                  onValueChange={(value) => {
                    const found = MEMORY_TYPES.find((mt) => mt === value);
                    if (found !== undefined) setMemType(found);
                  }}
                >
                  <SelectTrigger id="memory-form-type" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start" aria-label={t("memory.settings.fieldType")}>
                    {memoryTypeItems.map((entry) => (
                      <SelectItem key={entry.value} value={entry.value}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-form-name" className="text-xs text-muted-foreground">
                  {t("memory.settings.fieldName")}
                </Label>
                <Input
                  id="memory-form-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t("memory.settings.fieldNamePlaceholder")}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="memory-form-desc" className="text-xs text-muted-foreground">
                  {t("memory.settings.fieldDesc")}
                </Label>
                <Input
                  id="memory-form-desc"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t("memory.settings.fieldDescPlaceholder")}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="memory-form-body" className="text-xs text-muted-foreground">
                {t("memory.settings.fieldBody")}
              </Label>
              <Textarea
                id="memory-form-body"
                rows={8}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder={t("memory.settings.fieldBodyPlaceholder")}
                className="font-mono text-xs"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => guardDiscard(() => setEditing(null))}>
                {t("memory.settings.cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!connected || saving || slug.trim() === "" || name.trim() === "" || body.trim() === ""}
                onClick={() => void handleSave()}
              >
                {t("memory.settings.save")}
              </Button>
            </div>
          </form>
        </SettingGroup>
      ) : null}

      {/* Global / Project Memory List */}
      {activeScope !== null ? (
        activeScope === "project" && state.projectId === null ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyDescription>{t("memory.settings.noProject")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="flex flex-col gap-4">
            {activeScopeSnapshot !== null && activeScopeSnapshot.items.length > 0 ? (
              <SettingGroup>
                <div className="divide-y divide-border">
                  {activeScopeSnapshot.items.map((item) => (
                    <div
                      key={`${item.scope}:${item.slug}`}
                      className="flex items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{item.name}</span>
                          <Badge variant="secondary">{typeLabel(item.type)}</Badge>
                          <span className="font-mono text-xs text-muted-foreground">{item.slug}.md</span>
                        </div>
                        {item.description !== "" ? (
                          <Tooltip>
                            <TooltipTrigger render={<p className="mt-1 line-clamp-2 text-xs text-muted-foreground" />}>
                              {item.description}
                            </TooltipTrigger>
                            <TooltipContent className="max-w-sm">{item.description}</TooltipContent>
                          </Tooltip>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <IconActionButton
                          tooltip={t("memory.settings.locateFile")}
                          size="icon-xs"
                          onClick={() => onOpenPath(item.filePath)}
                        >
                          <FolderOpen className="size-3.5 text-muted-foreground" />
                        </IconActionButton>
                        <IconActionButton
                          tooltip={t("memory.settings.edit")}
                          size="icon-xs"
                          disabled={!connected}
                          onClick={() => guardDiscard(() => void openEditForm(item.scope, item.slug, item.projectId))}
                        >
                          <Pencil className="size-3.5 text-muted-foreground" />
                        </IconActionButton>
                        <IconActionButton
                          tooltip={t("memory.settings.delete")}
                          size="icon-xs"
                          className="text-muted-foreground hover:text-destructive"
                          disabled={!connected}
                          onClick={() => setDeleteTarget(item)}
                        >
                          <Trash2 className="size-3.5" />
                        </IconActionButton>
                      </div>
                    </div>
                  ))}
                </div>
              </SettingGroup>
            ) : (
              <Empty className="border border-dashed">
                <EmptyHeader>
                  <EmptyDescription>{t("memory.settings.emptyScope")}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}

            {/* Transparent MEMORY.md index preview using official Accordion + CodeBlock */}
            {activeScopeSnapshot !== null ? (
              <SettingGroup>
                <Accordion>
                  <AccordionItem value="memory-index">
                    <AccordionTrigger className="items-center gap-3 rounded-none px-4 py-3 hover:bg-muted/40 hover:no-underline">
                      <span className="text-sm font-medium text-foreground">{t("memory.settings.indexHeading")}</span>
                    </AccordionTrigger>
                    <AccordionContent className="border-t border-border p-4">
                      <CodeBlock size="sm">
                        <CodeBlockContent wrap className="max-h-56 text-muted-foreground">
                          {activeScopeSnapshot.indexMarkdown.trim() !== ""
                            ? activeScopeSnapshot.indexMarkdown
                            : t("memory.settings.indexEmpty")}
                        </CodeBlockContent>
                      </CodeBlock>
                    </AccordionContent>
                  </AccordionItem>
                </Accordion>
              </SettingGroup>
            ) : null}
          </div>
        )
      ) : null}

      {/* Tombstones Tab */}
      {tab === "tombstones" ? (
        state.tombstones.length === 0 ? (
          <Empty className="border border-dashed">
            <EmptyHeader>
              <EmptyDescription>{t("memory.settings.emptyTombstones")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <SettingGroup>
            <div className="divide-y divide-border">
              {state.tombstones.map((tombstone) => (
                <div key={tombstone.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">{tombstone.title}</span>
                      <Badge variant="outline">
                        {tombstone.scope === "global"
                          ? t("memory.settings.scopeGlobalBadge")
                          : t("memory.settings.scopeProjectBadge")}
                      </Badge>
                      <span className="font-mono text-xs text-muted-foreground">{tombstone.slug}.md</span>
                    </div>
                    <div className="mt-1 font-mono text-xs text-muted-foreground">
                      {t("memory.settings.tombstoneHash", { hash: tombstone.contentHash.slice(0, 12) })}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={!connected}
                    onClick={() =>
                      void runAction(async () => {
                        await onClearTombstone(tombstone.id);
                        toast(t("memory.settings.clearTombstoneSuccess"));
                      })
                    }
                  >
                    {t("memory.settings.clearTombstone")}
                  </Button>
                </div>
              ))}
            </div>
          </SettingGroup>
        )
      ) : null}
      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={t("memory.settings.deleteConfirmTitle")}
        description={t("memory.settings.deleteConfirmBody", { name: deleteTarget?.name ?? deleteTarget?.slug ?? "" })}
        cancelLabel={t("memory.settings.deleteConfirmCancel")}
        confirmLabel={t("memory.settings.deleteConfirmAction")}
        confirmVariant="destructive"
        onConfirm={() => {
          if (deleteTarget === null) return;
          const target = deleteTarget;
          return runAction(async () => {
            await onDelete(target.scope, target.slug, target.projectId);
            toast(t("memory.settings.deleteSuccess"));
          });
        }}
      />
      <ConfirmDialog
        open={pendingDiscard !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDiscard(null);
        }}
        title={t("memory.settings.discardConfirmTitle")}
        description={t("memory.settings.discardConfirmBody")}
        cancelLabel={t("memory.settings.cancel")}
        confirmLabel={t("memory.settings.discardConfirmAction")}
        confirmVariant="destructive"
        onConfirm={() => {
          const action = pendingDiscard;
          setPendingDiscard(null);
          action?.();
        }}
      />
    </section>
  );
}
