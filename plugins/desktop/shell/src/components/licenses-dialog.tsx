// Searchable third-party open-source licenses dialog, lazily loading `./licenses.json` generated at build time.

import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@sokami/ui-desktop/components/dialog";
import { Empty, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@sokami/ui-desktop/components/input-group";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { ChevronRight, ExternalLink, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { AboutPageProps } from "../entries.ts";

interface LicenseEntry {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly author?: string;
  readonly description?: string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly licenseText?: string;
  readonly searchKey: string;
}

interface LicenseManifest {
  readonly count: number;
  readonly packages: readonly LicenseEntry[];
}

const PAGE_SIZE = 80;
const MAX_EXTERNAL_URL_LEN = 2048;

/** Matches main-process IPC policy (`http:`/`https:`, no embedded userinfo, `<= 2048` chars, canonical `.href`). */
function toSafeHttpUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    if (parsed.username !== "" || parsed.password !== "") return undefined;
    if (parsed.href.length > MAX_EXTERNAL_URL_LEN) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function optionalString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

function normalizeEntry(item: unknown): LicenseEntry | null {
  if (typeof item !== "object" || item === null) return null;
  const rec = item as Record<string, unknown>;
  if (typeof rec.name !== "string" || typeof rec.version !== "string" || typeof rec.license !== "string") return null;
  const author = optionalString(rec.author);
  const description = optionalString(rec.description);
  const homepage = optionalString(rec.homepage);
  const repository = optionalString(rec.repository);
  const licenseText = typeof rec.licenseText === "string" && rec.licenseText.length > 0 ? rec.licenseText : undefined;
  return {
    name: rec.name,
    version: rec.version,
    license: rec.license,
    ...(author !== undefined ? { author } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(homepage !== undefined ? { homepage } : {}),
    ...(repository !== undefined ? { repository } : {}),
    ...(licenseText !== undefined ? { licenseText } : {}),
    searchKey: `${rec.name}\0${rec.license}\0${author ?? ""}`.toLowerCase(),
  };
}

export interface LicensesDialogProps {
  readonly open: boolean;
  readonly t: AboutPageProps["t"];
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenExternal: (url: string) => Promise<void>;
  readonly onOpenChromiumLicenses: () => Promise<void>;
}

/** Lazy-loaded, searchable dialog displaying bundled third-party package licenses. */
export function LicensesDialog({ open, t, onOpenChange, onOpenExternal, onOpenChromiumLicenses }: LicensesDialogProps) {
  const [manifest, setManifest] = useState<LicenseManifest | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [chromiumError, setChromiumError] = useState(false);
  const [linkError, setLinkError] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `retryNonce` intentionally triggers manual reload on retry.
  useEffect(() => {
    if (!open || manifest !== null) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadFailed(false);
    void fetch("./licenses.json", { cache: "no-store", signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as unknown;
        if (typeof data !== "object" || data === null || !Array.isArray((data as { packages?: unknown }).packages)) {
          throw new Error("invalid licenses manifest");
        }
        const rawPackages = (data as { packages: unknown[] }).packages;
        const packages: LicenseEntry[] = [];
        for (const item of rawPackages) {
          const normalized = normalizeEntry(item);
          if (normalized !== null) packages.push(normalized);
        }
        if (!controller.signal.aborted) {
          setManifest({ count: packages.length, packages });
          setLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLoadFailed(true);
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [open, manifest, retryNonce]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setLimit(PAGE_SIZE);
      setChromiumError(false);
      setLinkError(false);
    }
  }, [open]);

  const filtered = useMemo(() => {
    if (manifest === null) return [];
    const needle = query.trim().toLowerCase();
    if (needle === "") return manifest.packages;
    return manifest.packages.filter((pkg) => pkg.searchKey.includes(needle));
  }, [manifest, query]);

  const visible = filtered.length <= limit ? filtered : filtered.slice(0, limit);

  const handleOpenChromium = (): void => {
    setChromiumError(false);
    void onOpenChromiumLicenses().catch(() => setChromiumError(true));
  };

  const handleOpenLink = (href: string): void => {
    setLinkError(false);
    void onOpenExternal(href).catch(() => setLinkError(true));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex h-[min(82dvh,640px)] max-h-[calc(100dvh-48px)] flex-col gap-3 overflow-hidden sm:max-w-lg"
        showCloseButton
        closeLabel={t("shell.about.close")}
      >
        <DialogHeader className="shrink-0 pr-10">
          <DialogTitle>{t("shell.about.thirdPartyLicenses")}</DialogTitle>
          <DialogDescription>
            {manifest !== null
              ? t("shell.about.licensesSummary", { total: manifest.count, matched: filtered.length })
              : t("shell.about.thirdPartyLicensesDescription")}
          </DialogDescription>
        </DialogHeader>

        <InputGroup className="shrink-0">
          <InputGroupAddon align="inline-start">
            <Search className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            disabled={loading || loadFailed}
            onChange={(event) => {
              setQuery(event.target.value);
              setLimit(PAGE_SIZE);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape" && query !== "") {
                event.stopPropagation();
                event.preventDefault();
                setQuery("");
                setLimit(PAGE_SIZE);
              }
            }}
            placeholder={t("shell.about.licensesSearchPlaceholder")}
            aria-label={t("shell.about.licensesSearchPlaceholder")}
          />
          {query !== "" ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                aria-label={t("shell.about.licensesClearSearch")}
                onClick={() => {
                  setQuery("");
                  setLimit(PAGE_SIZE);
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>

        {loading ? (
          <div
            role="status"
            aria-live="polite"
            className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
          >
            <Spinner />
            <span>{t("shell.about.licensesLoading")}</span>
          </div>
        ) : loadFailed ? (
          <div className="flex min-h-0 flex-1 flex-col items-start justify-center gap-3 py-6">
            <RowError>{t("shell.about.licensesLoadFailed")}</RowError>
            <Button variant="outline" size="sm" onClick={() => setRetryNonce((n) => n + 1)}>
              {t("shell.about.licensesRetry")}
            </Button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <Empty className="py-10">
              <EmptyHeader>
                <EmptyTitle>{t("shell.about.licensesEmpty")}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <ScrollArea className="min-h-0 flex-1 rounded-lg border border-border">
            <div className="flex flex-col divide-y divide-border p-1">
              {visible.map((pkg) => {
                const key = `${pkg.name}@${pkg.version}`;
                const link = toSafeHttpUrl(pkg.homepage) ?? toSafeHttpUrl(pkg.repository);
                return (
                  <Collapsible key={key} className="group/lic">
                    <CollapsibleTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-auto w-full justify-between gap-2 rounded-md px-2.5 py-2 text-left font-normal"
                        />
                      }
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ChevronRight
                          className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-open/lic:rotate-90"
                          aria-hidden="true"
                        />
                        <span className="truncate font-mono text-xs font-medium text-foreground">{pkg.name}</span>
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">{pkg.version}</span>
                      </span>
                      <Badge variant="secondary" className="max-w-36 shrink-0 truncate font-mono text-xs">
                        {pkg.license}
                      </Badge>
                    </CollapsibleTrigger>
                    <CollapsibleContent className="px-3 pb-3">
                      <div className="flex flex-col gap-2 pt-1 text-xs text-muted-foreground">
                        {pkg.description !== undefined ? <p className="leading-relaxed">{pkg.description}</p> : null}
                        <p className="font-mono break-all text-foreground/80">
                          {t("shell.about.licensesFullSpdx", { license: pkg.license })}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          {pkg.author !== undefined ? <span>{pkg.author}</span> : null}
                          {link !== undefined ? (
                            <Button
                              variant="link"
                              size="sm"
                              aria-label={t("shell.about.licensesHomepageAria", { name: pkg.name })}
                              className="h-auto gap-1 p-0 text-xs"
                              onClick={() => handleOpenLink(link)}
                            >
                              <ExternalLink className="size-3" aria-hidden="true" />
                              {t("shell.about.licensesHomepage")}
                            </Button>
                          ) : null}
                        </div>
                        {pkg.licenseText !== undefined ? (
                          <div className="max-h-52 overflow-auto overscroll-contain rounded-md border border-border bg-muted/40 p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground select-text">
                            {pkg.licenseText}
                          </div>
                        ) : (
                          <p className="italic">{t("shell.about.licensesNoText")}</p>
                        )}
                      </div>
                    </CollapsibleContent>
                  </Collapsible>
                );
              })}
              {filtered.length > limit ? (
                <div className="flex items-center justify-center gap-2 py-2.5">
                  <Button variant="outline" size="sm" onClick={() => setLimit((prev) => prev + PAGE_SIZE)}>
                    {t("shell.about.licensesShowMore", { shown: visible.length, total: filtered.length })}
                  </Button>
                </div>
              ) : null}
            </div>
          </ScrollArea>
        )}

        {chromiumError ? <RowError>{t("shell.about.chromiumLicensesFailed")}</RowError> : null}
        {linkError ? <RowError>{t("shell.about.openLinkFailed")}</RowError> : null}

        <DialogFooter className="shrink-0 flex-row items-center justify-between sm:justify-between">
          <Button variant="outline" size="sm" onClick={handleOpenChromium}>
            <ExternalLink className="size-3.5" aria-hidden="true" />
            {t("shell.about.chromiumLicenses")}
          </Button>
          <Button variant="default" size="sm" onClick={() => onOpenChange(false)}>
            {t("shell.about.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
