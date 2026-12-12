// Streaming Generative UI renderer bound directly to Sokami's Base UI `@sokami/ui-desktop` primitives
// via `@json-render/react` (Apache-2.0) — zero Radix dependencies, instant theme & token alignment.

import { type ComponentRegistry, type ComponentRenderProps, JSONUIProvider, Renderer } from "@json-render/react";
import { Alert, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@sokami/ui-desktop/components/card";
import { CodeBlockCopyButton } from "@sokami/ui-desktop/components/code-block";
import { Progress } from "@sokami/ui-desktop/components/progress";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@sokami/ui-desktop/components/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@sokami/ui-desktop/components/tabs";
import type { RichBlockLabels } from "@sokami/ui-desktop/composed/rich-blocks";
import {
  MAX_SPEC_LIST_ITEMS,
  MAX_SPEC_TABLE_COLUMNS,
  MAX_SPEC_TABLE_ROWS,
  MAX_SPEC_TABS,
  parseGenUiSpec,
} from "@sokami/ui-desktop/lib/genui-spec";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Code2, Eye, Sparkles } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useMemo, useState } from "react";

function asStr(val: unknown, fallback = ""): string {
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return fallback;
}

function asNum(val: unknown, fallback = 0): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function asStrArray(val: unknown, maxLen: number): string[] {
  return Array.isArray(val) ? val.slice(0, maxLen).map((v) => asStr(v)) : [];
}

function gapClass(gap: unknown): string {
  if (gap === "sm" || gap === "xs") return "gap-2";
  if (gap === "lg") return "gap-5";
  return "gap-3";
}

function StackComp({ element, children }: ComponentRenderProps<Record<string, unknown>>) {
  const dir =
    element.props.direction === "horizontal" || element.props.direction === "row" ? "flex-row flex-wrap" : "flex-col";
  return <div className={cn("flex min-w-0", dir, gapClass(element.props.gap))}>{children}</div>;
}

function GridComp({ element, children }: ComponentRenderProps<Record<string, unknown>>) {
  const cols = Math.max(1, Math.min(4, Math.round(asNum(element.props.columns, 2))));
  const gridCols =
    cols === 1
      ? "grid-cols-1"
      : cols === 2
        ? "grid-cols-1 sm:grid-cols-2"
        : cols === 3
          ? "grid-cols-1 sm:grid-cols-3"
          : "grid-cols-2 sm:grid-cols-4";
  return <div className={cn("grid min-w-0", gridCols, gapClass(element.props.gap))}>{children}</div>;
}

function CardComp({ element, children }: ComponentRenderProps<Record<string, unknown>>) {
  const title = asStr(element.props.title);
  const description = asStr(element.props.description);
  return (
    <Card className="min-w-0">
      {title !== "" || description !== "" ? (
        <CardHeader className="pb-2">
          {title !== "" ? <CardTitle className="text-sm">{title}</CardTitle> : null}
          {description !== "" ? <CardDescription className="text-xs">{description}</CardDescription> : null}
        </CardHeader>
      ) : null}
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  );
}

function HeadingComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const text = asStr(element.props.text ?? element.props.title);
  const level = asNum(element.props.level, 3);
  if (level <= 1) return <h2 className="text-lg font-semibold tracking-tight">{text}</h2>;
  if (level === 2) return <h3 className="text-base font-semibold tracking-tight">{text}</h3>;
  return <h4 className="text-sm font-semibold">{text}</h4>;
}

function TextComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const text = asStr(element.props.text ?? element.props.content);
  const muted = element.props.variant === "muted" || element.props.muted === true;
  return <p className={cn("text-sm leading-relaxed", muted && "text-xs text-muted-foreground")}>{text}</p>;
}

function MetricComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const label = asStr(element.props.label);
  const value = asStr(element.props.value);
  const delta = asStr(element.props.delta ?? element.props.detail);
  const trend = asStr(element.props.trend);
  return (
    <div className="rounded-lg border border-border/70 bg-muted/25 px-3 py-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-xl font-semibold tracking-tight tabular-nums">{value}</span>
        {delta !== "" ? (
          <span
            className={cn(
              "text-xs font-medium",
              trend === "up"
                ? "text-emerald-600 dark:text-emerald-400"
                : trend === "down"
                  ? "text-destructive"
                  : "text-muted-foreground",
            )}
          >
            {delta}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function BadgeComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const label = asStr(element.props.text ?? element.props.label);
  const v = asStr(element.props.variant);
  const variant = v === "destructive" || v === "outline" || v === "secondary" ? v : "default";
  return <Badge variant={variant}>{label}</Badge>;
}

function AlertComp({ element, children }: ComponentRenderProps<Record<string, unknown>>) {
  const title = asStr(element.props.title);
  const message = asStr(element.props.message ?? element.props.description);
  const variant = element.props.variant === "destructive" ? "destructive" : "default";
  return (
    <Alert variant={variant}>
      {title !== "" ? <AlertTitle>{title}</AlertTitle> : null}
      {message !== "" ? <AlertDescription>{message}</AlertDescription> : null}
      {children}
    </Alert>
  );
}

function ProgressComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const label = asStr(element.props.label);
  const max = Math.max(1, asNum(element.props.max, 100));
  const value = Math.max(0, Math.min(max, asNum(element.props.value, 0)));
  const pct = Math.round((value / max) * 100);
  return (
    <div className="space-y-1.5">
      {label !== "" ? (
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground">{label}</span>
          <span className="font-mono tabular-nums">{pct}%</span>
        </div>
      ) : null}
      <Progress value={pct} />
    </div>
  );
}

function TableComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const columns = asStrArray(element.props.columns, MAX_SPEC_TABLE_COLUMNS);
  const rows = Array.isArray(element.props.rows) ? element.props.rows.slice(0, MAX_SPEC_TABLE_ROWS) : [];
  return (
    <div className="overflow-x-auto rounded-lg border border-border/70">
      <Table>
        {columns.length > 0 ? (
          <TableHeader>
            <TableRow>
              {columns.map((col, idx) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: table header order is static from spec.
                <TableHead key={idx} className="h-8 text-xs">
                  {col}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
        ) : null}
        <TableBody>
          {rows.map((row, rIdx) => {
            const cells = Array.isArray(row)
              ? row.slice(0, MAX_SPEC_TABLE_COLUMNS)
              : typeof row === "object" && row !== null
                ? Object.keys(row)
                    .slice(0, MAX_SPEC_TABLE_COLUMNS)
                    .map((k) => (row as Record<string, unknown>)[k])
                : [row];
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: static spec row order.
              <TableRow key={rIdx}>
                {cells.map((cell, cIdx) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: static spec cell order.
                  <TableCell key={cIdx} className="py-1.5 text-xs">
                    {asStr(cell)}
                  </TableCell>
                ))}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}

function TabsComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const rawTabs = Array.isArray(element.props.tabs) ? element.props.tabs.slice(0, MAX_SPEC_TABS) : [];
  const tabs = rawTabs
    .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null)
    .map((t, idx) => ({
      value: asStr(t.value ?? t.id, `tab-${idx}`),
      label: asStr(t.label ?? t.title, `Tab ${idx + 1}`),
      content: asStr(t.content ?? t.text),
    }));
  if (tabs.length === 0) return null;
  return (
    <Tabs defaultValue={tabs[0]?.value ?? "tab-0"} className="w-full">
      <TabsList>
        {tabs.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map((tab) => (
        <TabsContent key={tab.value} value={tab.value} className="pt-2 text-xs text-muted-foreground">
          {tab.content}
        </TabsContent>
      ))}
    </Tabs>
  );
}

function ListComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const items = asStrArray(element.props.items, MAX_SPEC_LIST_ITEMS);
  return (
    <ul className="list-disc space-y-1 pl-4 text-xs">
      {items.map((item, idx) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static list order.
        <li key={idx}>{item}</li>
      ))}
    </ul>
  );
}

function CodeComp({ element }: ComponentRenderProps<Record<string, unknown>>) {
  const code = asStr(element.props.code ?? element.props.text);
  return (
    <pre className="overflow-x-auto rounded-md bg-muted/70 px-3 py-2 font-mono text-xs leading-relaxed">
      <code>{code}</code>
    </pre>
  );
}

function ButtonComp({ element, emit }: ComponentRenderProps<Record<string, unknown>>) {
  const label = asStr(element.props.label ?? element.props.text, "Action");
  const v = asStr(element.props.variant);
  const variant = v === "secondary" || v === "outline" || v === "ghost" || v === "destructive" ? v : "default";
  return (
    <Button type="button" size="sm" variant={variant} onClick={() => emit("press")}>
      {label}
    </Button>
  );
}

function SeparatorComp() {
  return <Separator />;
}

function UnknownElementFallback({ element, children }: ComponentRenderProps<Record<string, unknown>>) {
  return (
    <div
      data-slot="genui-unknown-element"
      className="rounded-md border border-dashed border-border/80 bg-muted/20 px-2.5 py-1.5 text-xs text-muted-foreground"
    >
      <div className="font-mono text-[11px]">{element.type}</div>
      {children}
    </div>
  );
}

interface GenUiErrorBoundaryProps {
  readonly resetKey: string;
  readonly renderFallback: (message: string) => ReactNode;
  readonly children: ReactNode;
}

interface GenUiErrorBoundaryState {
  readonly errorMessage: string | null;
}

class GenUiErrorBoundary extends Component<GenUiErrorBoundaryProps, GenUiErrorBoundaryState> {
  override state: GenUiErrorBoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): GenUiErrorBoundaryState {
    return { errorMessage: error instanceof Error ? error.message : String(error) };
  }

  override componentDidUpdate(prevProps: GenUiErrorBoundaryProps): void {
    if (this.state.errorMessage !== null && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ errorMessage: null });
    }
  }

  override componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Error is rendered cleanly inline via state fallback without crashing the host conversation tree.
  }

  override render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return this.props.renderFallback(this.state.errorMessage);
    }
    return this.props.children;
  }
}

export const SOKAMI_GENUI_REGISTRY: ComponentRegistry = {
  Stack: StackComp,
  Grid: GridComp,
  Card: CardComp,
  Heading: HeadingComp,
  Text: TextComp,
  Metric: MetricComp,
  Badge: BadgeComp,
  Alert: AlertComp,
  Progress: ProgressComp,
  Table: TableComp,
  Tabs: TabsComp,
  List: ListComp,
  Code: CodeComp,
  Button: ButtonComp,
  Separator: SeparatorComp,
};

export interface GenUiBlockProps {
  readonly code: string;
  readonly isIncomplete: boolean;
  readonly quiet: boolean;
  readonly title?: string;
  readonly labels: RichBlockLabels;
  readonly onCopy: (text: string) => Promise<boolean>;
  readonly renderSource: () => ReactNode;
}

/** Renders streaming ```` ```spec ```` Generative UI blocks using Sokami's Base UI catalog. */
export function GenUiBlock({ code, isIncomplete, quiet, title, labels, onCopy, renderSource }: GenUiBlockProps) {
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const parsed = useMemo(() => parseGenUiSpec(code, isIncomplete), [code, isIncomplete]);
  const displayTitle = title ?? labels.genUiTitle ?? "Interactive UI";

  if (mode === "source") {
    return (
      <div className="not-typeset my-3 space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Sparkles className="size-3.5" aria-hidden="true" />
            {displayTitle}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs"
            onClick={() => setMode("preview")}
          >
            <Eye className="size-3" />
            {labels.preview}
          </Button>
        </div>
        {renderSource()}
      </div>
    );
  }

  return (
    <div
      data-slot="genui-block"
      className={cn(
        "not-typeset my-3 overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-xs",
        quiet && "text-xs",
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/35 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground/85">
          <Sparkles className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span className="truncate">{displayTitle}</span>
          {isIncomplete ? (
            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
              {labels.rendering}
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => setMode("source")}
          >
            <Code2 className="size-3" />
            {labels.source}
          </Button>
          <CodeBlockCopyButton
            value={code}
            size="icon-xs"
            copyLabel={labels.copyCode}
            copiedLabel={labels.copied}
            disabledLabel={labels.copyCodeStreaming}
            disabled={isIncomplete}
            focusableWhenDisabled={isIncomplete}
            onCopyText={onCopy}
          />
        </div>
      </div>

      <div className="p-3.5">
        {parsed.spec !== null ? (
          <GenUiErrorBoundary
            resetKey={`${code}\0${isIncomplete ? "1" : "0"}`}
            renderFallback={(message) => (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">{labels.renderError(message)}</AlertDescription>
              </Alert>
            )}
          >
            <JSONUIProvider
              registry={SOKAMI_GENUI_REGISTRY}
              {...(parsed.spec.state !== undefined ? { initialState: parsed.spec.state } : {})}
            >
              <Renderer
                spec={parsed.spec}
                registry={SOKAMI_GENUI_REGISTRY}
                loading={isIncomplete}
                fallback={UnknownElementFallback}
              />
            </JSONUIProvider>
          </GenUiErrorBoundary>
        ) : parsed.error !== undefined ? (
          <Alert variant="destructive">
            <AlertDescription className="text-xs">{labels.renderError(parsed.error)}</AlertDescription>
          </Alert>
        ) : (
          <div className="text-xs text-muted-foreground">{labels.rendering}</div>
        )}
      </div>
    </div>
  );
}
