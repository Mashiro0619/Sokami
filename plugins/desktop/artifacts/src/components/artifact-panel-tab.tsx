// Right workbench full-height panel tab for strictly sandboxed HTML / SVG Artifacts.

import type { Translate } from "@sokami/desktop-i18n";
import type { PanelTabComponentProps } from "@sokami/desktop-panel";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { CodeBlock, CodeBlockContent } from "@sokami/ui-desktop/components/code-block";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Label } from "@sokami/ui-desktop/components/label";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@sokami/ui-desktop/components/resizable";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { ArtifactFrame } from "@sokami/ui-desktop/composed/rich-blocks";
import { useRootDark } from "@sokami/ui-desktop/hooks/use-root-dark";
import {
  type ArtifactDescriptor,
  type ArtifactKind,
  type ArtifactRuntimeError,
  buildArtifactFilename,
} from "@sokami/ui-desktop/lib/artifact-sandbox";
import {
  Check,
  CircleAlert,
  Code2,
  Columns2,
  Copy,
  Download,
  Eye,
  GlobeLock,
  MessageSquareQuote,
  Moon,
  RotateCcw,
  ShieldAlert,
  Sun,
  SunMoon,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

export interface ArtifactPanelTabDeps {
  readonly artifactsSource: Source<Readonly<Record<string, ArtifactDescriptor>>>;
  readonly t: Translate;
  readonly onCopy: (text: string) => Promise<boolean>;
  readonly onSave: (filename: string, kind: ArtifactKind, content: string) => Promise<void>;
  readonly onQuoteErrors?: (title: string, errors: readonly ArtifactRuntimeError[]) => void;
}

type ViewMode = "preview" | "source" | "split";
type CanvasTheme = "auto" | "light" | "dark";

export function ArtifactPanelTab({
  tab,
  deps,
  useSource,
}: PanelTabComponentProps & { readonly deps: ArtifactPanelTabDeps }) {
  const { t } = deps;
  const dark = useRootDark();
  const externalSwitchId = useId();
  const cached = useSource(deps.artifactsSource, (map) => map[tab.key]);

  const paramKind = tab.params.kind === "svg" ? "svg" : "html";
  const paramTitle =
    typeof tab.params.title === "string" && tab.params.title.trim() !== ""
      ? tab.params.title
      : t(paramKind === "svg" ? "artifacts.defaultTitle.svg" : "artifacts.defaultTitle.html");
  const paramCode = typeof tab.params.code === "string" ? tab.params.code : undefined;

  const rawArtifact: ArtifactDescriptor | null =
    cached ?? (paramCode !== undefined ? { kind: paramKind, title: paramTitle, code: paramCode } : null);
  // P2-6: Ensure untitled cached artifacts always receive a localized accessible title for UI & `<iframe title>`.
  const artifact: ArtifactDescriptor | null =
    rawArtifact === null
      ? null
      : rawArtifact.title.trim() !== ""
        ? rawArtifact
        : {
            ...rawArtifact,
            title: t(rawArtifact.kind === "svg" ? "artifacts.defaultTitle.svg" : "artifacts.defaultTitle.html"),
          };

  const [mode, setMode] = useState<ViewMode>("preview");
  const [canvasTheme, setCanvasTheme] = useState<CanvasTheme>("auto");
  const [allowExternal, setAllowExternal] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [runtimeErrors, setRuntimeErrors] = useState<readonly ArtifactRuntimeError[]>([]);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Reset captured runtime errors whenever the artifact source, sandbox mode, or reloadKey changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicit reset trigger on artifact content/reload changes.
  useEffect(() => {
    setRuntimeErrors([]);
  }, [artifact?.code, artifact?.kind, allowExternal, reloadKey]);

  const handleRuntimeError = useCallback((err: ArtifactRuntimeError) => {
    setRuntimeErrors((prev) => (prev.length >= 5 ? prev : [...prev, err]));
  }, []);

  if (artifact === null) {
    return (
      <div className="flex size-full items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{t("artifacts.empty.title")}</EmptyTitle>
            <EmptyDescription>{t("artifacts.empty.description")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const cycleCanvas = (): void => {
    setCanvasTheme((prev) => (prev === "auto" ? "light" : prev === "light" ? "dark" : "auto"));
  };
  const canvasLabel =
    canvasTheme === "auto"
      ? t("artifacts.canvas.auto")
      : canvasTheme === "light"
        ? t("artifacts.canvas.light")
        : t("artifacts.canvas.dark");

  const handleCopy = (): void => {
    void deps.onCopy(artifact.code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined;
        setCopied(false);
      }, 1500);
    });
  };

  const handleDownload = (): void => {
    const filename = buildArtifactFilename(artifact.title, artifact.kind);
    void deps.onSave(filename, artifact.kind, artifact.code);
  };

  const sourcePane = (
    <div className="size-full overflow-auto p-3">
      <CodeBlock size="sm" className="min-h-full">
        <CodeBlockContent wrap lineNumbers className="text-xs leading-relaxed">
          {artifact.code}
        </CodeBlockContent>
      </CodeBlock>
    </div>
  );

  const previewPane = (
    <div className="size-full overflow-hidden">
      <ArtifactFrame
        kind={artifact.kind}
        code={artifact.code}
        title={artifact.title}
        dark={dark}
        canvasTheme={canvasTheme}
        allowExternal={artifact.kind === "html" && allowExternal}
        reloadKey={reloadKey}
        onRuntimeError={handleRuntimeError}
        fill
      />
    </div>
  );

  return (
    <div className="flex size-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant={mode === "preview" ? "secondary" : "ghost"}
            aria-pressed={mode === "preview"}
            onClick={() => setMode("preview")}
            className="gap-1"
          >
            <Eye className="size-3.5" aria-hidden="true" />
            <span>{t("artifacts.mode.preview")}</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant={mode === "split" ? "secondary" : "ghost"}
            aria-pressed={mode === "split"}
            onClick={() => setMode("split")}
            className="gap-1"
          >
            <Columns2 className="size-3.5" aria-hidden="true" />
            <span>{t("artifacts.mode.split")}</span>
          </Button>
          <Button
            type="button"
            size="xs"
            variant={mode === "source" ? "secondary" : "ghost"}
            aria-pressed={mode === "source"}
            onClick={() => setMode("source")}
            className="gap-1"
          >
            <Code2 className="size-3.5" aria-hidden="true" />
            <span>{t("artifacts.mode.source")}</span>
          </Button>
          <Badge
            variant={artifact.kind === "html" && allowExternal ? "warning" : "outline"}
            className="ml-1 gap-1 text-xs font-normal"
          >
            {artifact.kind === "html" && allowExternal ? (
              <ShieldAlert className="size-3" aria-hidden="true" />
            ) : (
              <GlobeLock className="size-3" aria-hidden="true" />
            )}
            <span>
              {artifact.kind === "html" && allowExternal
                ? t("artifacts.sandbox.external")
                : t("artifacts.sandbox.offline")}
            </span>
          </Badge>
        </div>

        <div className="flex items-center gap-1.5">
          {artifact.kind === "html" ? (
            <div className="mr-1 flex items-center gap-1.5">
              <Switch
                id={externalSwitchId}
                checked={allowExternal}
                onCheckedChange={(checked) => {
                  setAllowExternal(checked);
                  setReloadKey((k) => k + 1);
                }}
              />
              <Label htmlFor={externalSwitchId} className="cursor-pointer text-xs font-normal text-muted-foreground">
                {t("artifacts.sandbox.allowExternalLabel")}
              </Label>
            </div>
          ) : null}
          <IconActionButton tooltip={canvasLabel} size="icon-xs" onClick={cycleCanvas}>
            {canvasTheme === "auto" ? (
              <SunMoon className="size-3.5" aria-hidden="true" />
            ) : canvasTheme === "light" ? (
              <Sun className="size-3.5" aria-hidden="true" />
            ) : (
              <Moon className="size-3.5" aria-hidden="true" />
            )}
          </IconActionButton>
          <IconActionButton
            tooltip={t("artifacts.action.refresh")}
            size="icon-xs"
            onClick={() => setReloadKey((k) => k + 1)}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
          </IconActionButton>
          <IconActionButton
            tooltip={copied ? t("artifacts.action.copied") : t("artifacts.action.copy")}
            size="icon-xs"
            onClick={handleCopy}
          >
            {copied ? (
              <Check className="size-3.5" aria-hidden="true" />
            ) : (
              <Copy className="size-3.5" aria-hidden="true" />
            )}
          </IconActionButton>
          <IconActionButton tooltip={t("artifacts.action.download")} size="icon-xs" onClick={handleDownload}>
            <Download className="size-3.5" aria-hidden="true" />
          </IconActionButton>
        </div>
      </div>

      {artifact.kind === "html" && allowExternal ? (
        <div className="border-b border-border px-3 py-1.5">
          <Alert variant="warning" className="py-1.5">
            <ShieldAlert aria-hidden="true" />
            <AlertDescription className="text-xs">{t("artifacts.sandbox.externalWarning")}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {runtimeErrors.length > 0 ? (
        <div className="border-b border-border px-3 py-1.5">
          <Alert variant="destructive" className="flex items-center justify-between gap-2 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <CircleAlert className="size-4 shrink-0" aria-hidden="true" />
              <AlertDescription className="truncate text-xs">
                {runtimeErrors[0]?.message}
                {runtimeErrors.length > 1
                  ? ` ${t("artifacts.error.moreCount", { count: runtimeErrors.length - 1 })}`
                  : ""}
              </AlertDescription>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {deps.onQuoteErrors !== undefined ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="gap-1"
                  onClick={() => deps.onQuoteErrors?.(artifact.title, runtimeErrors)}
                >
                  <MessageSquareQuote className="size-3" aria-hidden="true" />
                  <span>{t("artifacts.error.quote")}</span>
                </Button>
              ) : null}
              <IconActionButton
                tooltip={t("artifacts.error.dismiss")}
                size="icon-xs"
                onClick={() => setRuntimeErrors([])}
              >
                <X className="size-3" aria-hidden="true" />
              </IconActionButton>
            </div>
          </Alert>
        </div>
      ) : null}

      <div className="min-h-0 flex-1">
        {mode === "preview" ? (
          previewPane
        ) : mode === "source" ? (
          sourcePane
        ) : (
          <ResizablePanelGroup orientation="vertical">
            <ResizablePanel defaultSize="60%" minSize="20%">
              {previewPane}
            </ResizablePanel>
            <ResizableHandle withHandle />
            <ResizablePanel defaultSize="40%" minSize="20%">
              {sourcePane}
            </ResizablePanel>
          </ResizablePanelGroup>
        )}
      </div>
    </div>
  );
}
