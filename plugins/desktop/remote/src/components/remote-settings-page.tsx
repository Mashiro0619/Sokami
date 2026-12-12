// Remote Access settings page: status & endpoints, security warning, atomic network/TLS/origin config,
// single-use pairing code with live countdown, and paired device list with immediate revocation.

import type { RemoteDeviceId } from "@sokami/contracts";
import type { Locale } from "@sokami/desktop-i18n";
import type {} from "@sokami/desktop-settings";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { RemoteAccessUrl, RemoteDevice, RemoteStatus } from "@sokami/host-remote/protocol";
import type { Source } from "@sokami/store";
import { Alert, AlertDescription, AlertTitle } from "@sokami/ui-desktop/components/alert";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@sokami/ui-desktop/components/empty";
import { Input } from "@sokami/ui-desktop/components/input";
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from "@sokami/ui-desktop/components/input-otp";
import { toast } from "@sokami/ui-desktop/components/sonner";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Switch } from "@sokami/ui-desktop/components/switch";
import { Textarea } from "@sokami/ui-desktop/components/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { ConfirmDialog } from "@sokami/ui-desktop/composed/confirm-dialog";
import { DataTable, type DataTableColumnDef, DataTableColumnHeader } from "@sokami/ui-desktop/composed/data-table";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { Copy, KeyRound, QrCode, RefreshCw, ShieldAlert, Smartphone, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { encode as encodeQr } from "uqr";
import type { RemoteMessageKey } from "../locales/zh-CN.ts";
import type { RemoteViewState } from "../store.ts";

const MAX_ALLOWED_ORIGINS = 32;
const MAX_ORIGIN_LENGTH = 512;
const MAX_TLS_PATH_LENGTH = 1024;
const HOSTNAME_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

export interface RemoteConfigDraft {
  readonly host: string;
  readonly port: number;
  readonly tlsCertPath: string;
  readonly tlsKeyPath: string;
  readonly allowedOrigins: string[];
}

export interface RemoteSettingsInjected {
  readonly sources: {
    readonly view: Source<RemoteViewState>;
    readonly connected: Source<boolean>;
    readonly locale: Source<Locale>;
    readonly host: Source<string | undefined>;
    readonly port: Source<number | undefined>;
    readonly enabled: Source<boolean | undefined>;
    readonly serveWeb: Source<boolean | undefined>;
    readonly tlsCertPath: Source<string | undefined>;
    readonly tlsKeyPath: Source<string | undefined>;
    readonly allowedOrigins: Source<string[] | undefined>;
  };
  readonly onMountChange: (mounted: boolean) => void;
  readonly onRefresh: () => Promise<void>;
  readonly onToggleEnabled: (enabled: boolean) => Promise<void>;
  readonly onToggleServeWeb: (serveWeb: boolean) => Promise<void>;
  readonly onSaveConfig: (draft: RemoteConfigDraft) => Promise<RemoteStatus>;
  readonly onGenerateCode: () => Promise<void>;
  readonly onCancelCode: () => Promise<void>;
  readonly onClearExpiredCode: (nowMs: number) => void;
  readonly onToggleIncludeRevoked: (include: boolean) => Promise<void>;
  readonly onRevokeDevice: (deviceId: RemoteDeviceId) => Promise<void>;
  readonly onRevokeAll: () => Promise<void>;
  readonly setDirtyState: (dirty: boolean, discard: () => void) => void;
}

// biome-ignore lint/complexity/noBannedTypes: `{}` represents a slot component without nested child slots.
export type RemoteSettingsPageProps = SlotComponentProps<"settings.page", {}, undefined, RemoteSettingsInjected>;

const KIND_KEY: Record<RemoteAccessUrl["kind"], RemoteMessageKey> = {
  loopback: "remote.status.kind.loopback",
  tailscale: "remote.status.kind.tailscale",
  lan: "remote.status.kind.lan",
  custom: "remote.status.kind.custom",
};

const ENDPOINT_QR_PRIORITY: Record<RemoteAccessUrl["kind"], number> = {
  tailscale: 0,
  lan: 1,
  custom: 2,
  loopback: 3,
};

/** Builds the strict `sokami://pair?origin=...&code=...` QR URI consumed by Sokami Android `PairingQrCodec`. */
export function buildPairingQrUri(origin: string, code: string): string {
  const cleanOrigin = origin.trim().replace(/\/+$/, "");
  const cleanCode = code.trim().toUpperCase();
  return `sokami://pair?origin=${encodeURIComponent(cleanOrigin)}&code=${encodeURIComponent(cleanCode)}`;
}

function pickDefaultQrEndpoint(endpoints: readonly RemoteAccessUrl[]): RemoteAccessUrl | null {
  const first = endpoints[0];
  if (first === undefined) return null;
  let best = first;
  for (const ep of endpoints) {
    if (ENDPOINT_QR_PRIORITY[ep.kind] < ENDPOINT_QR_PRIORITY[best.kind]) {
      best = ep;
    }
  }
  return best;
}

function PairingQrSvg({ value, label }: { readonly value: string; readonly label: string }) {
  const { size, path } = useMemo(() => {
    const qr = encodeQr(value, { ecc: "M", border: 2 });
    const parts: string[] = [];
    for (let y = 0; y < qr.size; y++) {
      const row = qr.data[y];
      if (!row) continue;
      for (let x = 0; x < qr.size; x++) {
        if (row[x]) {
          parts.push(`M${x},${y}h1v1h-1z`);
        }
      }
    }
    return { size: qr.size, path: parts.join("") };
  }, [value]);

  return (
    <div
      data-remote-pairing-qr
      className="inline-flex shrink-0 items-center justify-center rounded-xl border border-border bg-white p-2.5 shadow-xs"
    >
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${size} ${size}`}
        width={148}
        height={148}
        shapeRendering="crispEdges"
      >
        <rect width={size} height={size} fill="#ffffff" />
        <path d={path} fill="#09090b" />
      </svg>
    </div>
  );
}

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function formatTimestamp(ts: number, locale: Locale): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
  }
}

function parseOriginsInput(
  raw: string,
): { ok: true; origins: string[] } | { ok: false; kind: "invalid"; invalid: string } | { ok: false; kind: "too_many" } {
  const tokens = raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token === "*" || token.length > MAX_ORIGIN_LENGTH) return { ok: false, kind: "invalid", invalid: token };
    try {
      const parsed = new URL(token);
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.username !== "" ||
        parsed.password !== "" ||
        parsed.pathname !== "/" ||
        parsed.search !== "" ||
        parsed.hash !== ""
      ) {
        return { ok: false, kind: "invalid", invalid: token };
      }
      if (!seen.has(parsed.origin)) {
        seen.add(parsed.origin);
        out.push(parsed.origin);
        if (out.length > MAX_ALLOWED_ORIGINS) return { ok: false, kind: "too_many" };
      }
    } catch {
      return { ok: false, kind: "invalid", invalid: token };
    }
  }
  return { ok: true, origins: out };
}

function isValidIpv4(raw: string): boolean {
  const parts = raw.split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^(?:0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
}

function isValidHostText(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 253) return false;
  if (/[\s/\\?#@]/.test(trimmed)) return false;
  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return false;
    const inner = trimmed.slice(1, -1);
    if (!inner.includes(":")) return false;
    try {
      return new URL(`http://[${inner}]/`).hostname.startsWith("[");
    } catch {
      return false;
    }
  }
  if (trimmed.includes(":")) {
    try {
      return new URL(`http://[${trimmed}]/`).hostname.startsWith("[");
    } catch {
      return false;
    }
  }
  if (/^\d+(?:\.\d+)*$/.test(trimmed)) {
    return isValidIpv4(trimmed);
  }
  return HOSTNAME_RE.test(trimmed);
}

function isValidTlsPath(raw: string): boolean {
  return raw.length <= MAX_TLS_PATH_LENGTH && !raw.includes("\0") && !/[\r\n]/.test(raw);
}

export function RemoteSettingsPage({
  t,
  useView,
  useConnected,
  useLocale,
  useHost,
  usePort,
  useEnabled,
  useServeWeb,
  useTlsCertPath,
  useTlsKeyPath,
  useAllowedOrigins,
  onMountChange,
  onRefresh,
  onToggleEnabled,
  onToggleServeWeb,
  onSaveConfig,
  onGenerateCode,
  onCancelCode,
  onClearExpiredCode,
  onToggleIncludeRevoked,
  onRevokeDevice,
  onRevokeAll,
  setDirtyState,
}: RemoteSettingsPageProps) {
  const view = useView();
  const connected = useConnected();
  const locale = useLocale();
  const savedHost = useHost() ?? "127.0.0.1";
  const savedPort = usePort() ?? 7420;
  const savedPortText = String(savedPort);
  const savedEnabled = useEnabled() ?? false;
  const savedServeWeb = useServeWeb() ?? true;
  const savedTlsCert = useTlsCertPath() ?? "";
  const savedTlsKey = useTlsKeyPath() ?? "";
  const savedOrigins = useAllowedOrigins() ?? [];
  const savedOriginsText = useMemo(() => savedOrigins.join("\n"), [savedOrigins]);

  const [hostDraft, setHostDraft] = useState(savedHost);
  const [portDraft, setPortDraft] = useState(savedPortText);
  const [certDraft, setCertDraft] = useState(savedTlsCert);
  const [keyDraft, setKeyDraft] = useState(savedTlsKey);
  const [originsDraft, setOriginsDraft] = useState(savedOriginsText);
  const [formError, setFormError] = useState<string | null>(null);
  const [enableError, setEnableError] = useState<string | null>(null);
  const [serveWebError, setServeWebError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [togglingEnabled, setTogglingEnabled] = useState(false);
  const [togglingWeb, setTogglingWeb] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<RemoteDevice | null>(null);
  const [lastRevokeName, setLastRevokeName] = useState("");
  const [revokeAllOpen, setRevokeAllOpen] = useState(false);
  const [selectedQrUrl, setSelectedQrUrl] = useState<string | null>(null);

  const handleRequestRevoke = useCallback((device: RemoteDevice) => {
    setDialogError(null);
    setLastRevokeName(device.name);
    setRevokeTarget(device);
  }, []);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const showRefreshSpinner = useLasting(view.loading, 300);
  const showSavingSpinner = useLasting(saving, 300);
  const showPairingSpinner = useLasting(pairingBusy, 300);

  // Inform plugin controller when this page is actively mounted so background windows skip device list RPCs.
  useEffect(() => {
    onMountChange(true);
    return () => onMountChange(false);
  }, [onMountChange]);

  // Field-by-field sync against previous saved values: updates untouched inputs cleanly when async settings load
  // or another desktop window modifies settings, without clobbering active user edits!
  const prevSavedRef = useRef({
    host: savedHost,
    port: savedPortText,
    cert: savedTlsCert,
    key: savedTlsKey,
    origins: savedOriginsText,
  });

  useEffect(() => {
    const prev = prevSavedRef.current;
    if (prev.host !== savedHost) {
      setHostDraft((cur) => (cur.trim() === prev.host ? savedHost : cur));
    }
    if (prev.port !== savedPortText) {
      setPortDraft((cur) => (cur.trim() === prev.port ? savedPortText : cur));
    }
    if (prev.cert !== savedTlsCert) {
      setCertDraft((cur) => (cur.trim() === prev.cert ? savedTlsCert : cur));
    }
    if (prev.key !== savedTlsKey) {
      setKeyDraft((cur) => (cur.trim() === prev.key ? savedTlsKey : cur));
    }
    if (prev.origins !== savedOriginsText) {
      setOriginsDraft((cur) => (cur.trim() === prev.origins.trim() ? savedOriginsText : cur));
    }
    prevSavedRef.current = {
      host: savedHost,
      port: savedPortText,
      cert: savedTlsCert,
      key: savedTlsKey,
      origins: savedOriginsText,
    };
  }, [savedHost, savedPortText, savedTlsCert, savedTlsKey, savedOriginsText]);

  const dirty =
    hostDraft.trim() !== savedHost ||
    portDraft.trim() !== savedPortText ||
    certDraft.trim() !== savedTlsCert ||
    keyDraft.trim() !== savedTlsKey ||
    originsDraft.trim() !== savedOriginsText.trim();

  const discardDraft = useMemo(
    () => () => {
      setHostDraft(savedHost);
      setPortDraft(savedPortText);
      setCertDraft(savedTlsCert);
      setKeyDraft(savedTlsKey);
      setOriginsDraft(savedOriginsText);
      setFormError(null);
    },
    [savedHost, savedPortText, savedTlsCert, savedTlsKey, savedOriginsText],
  );

  // Sync page-leave guard in an effect (never mutate external callbacks during render) and clear on unmount.
  useEffect(() => {
    setDirtyState(dirty, discardDraft);
  }, [dirty, discardDraft, setDirtyState]);
  useEffect(() => () => setDirtyState(false, () => {}), [setDirtyState]);

  const activeExpiry = view.issuedCode?.expiresAt ?? view.status?.activePairingCode?.expiresAt ?? null;
  useEffect(() => {
    if (activeExpiry === null) return;
    const tick = (): boolean => {
      const now = Date.now();
      setNowMs(now);
      if (now >= activeExpiry) {
        onClearExpiredCode(now);
        return true;
      }
      return false;
    };
    if (tick()) return;
    const timer = setInterval(() => {
      if (tick()) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [activeExpiry, onClearExpiredCode]);

  const copyText = async (text: string, successKey: RemoteMessageKey): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t(successKey));
    } catch (error) {
      toast.error(t("remote.status.copyFailed", { message: error instanceof Error ? error.message : String(error) }));
    }
  };

  const handleToggleEnabled = async (next: boolean): Promise<void> => {
    setEnableError(null);
    setTogglingEnabled(true);
    try {
      await onToggleEnabled(next);
    } catch (error) {
      setEnableError(error instanceof Error ? error.message : String(error));
    } finally {
      setTogglingEnabled(false);
    }
  };

  const handleToggleServeWeb = async (next: boolean): Promise<void> => {
    setServeWebError(null);
    setTogglingWeb(true);
    try {
      await onToggleServeWeb(next);
    } catch (error) {
      setServeWebError(error instanceof Error ? error.message : String(error));
    } finally {
      setTogglingWeb(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    setFormError(null);
    const trimmedHost = hostDraft.trim();
    if (!isValidHostText(trimmedHost)) {
      setFormError(t("remote.config.hostInvalid"));
      return;
    }
    const trimmedPort = portDraft.trim();
    if (!/^\d+$/.test(trimmedPort)) {
      setFormError(t("remote.config.portInvalid"));
      return;
    }
    const portNum = Number(trimmedPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) {
      setFormError(t("remote.config.portInvalid"));
      return;
    }
    const trimmedCert = certDraft.trim();
    const trimmedKey = keyDraft.trim();
    if (!isValidTlsPath(trimmedCert) || !isValidTlsPath(trimmedKey)) {
      setFormError(t("remote.config.tlsPathInvalid"));
      return;
    }
    if (trimmedCert.length > 0 !== trimmedKey.length > 0) {
      setFormError(t("remote.config.tlsPairRequired"));
      return;
    }
    const parsedOrigins = parseOriginsInput(originsDraft);
    if (!parsedOrigins.ok) {
      if (parsedOrigins.kind === "too_many") {
        setFormError(t("remote.config.originsTooMany", { max: MAX_ALLOWED_ORIGINS }));
      } else {
        setFormError(t("remote.config.originInvalid", { origin: parsedOrigins.invalid }));
      }
      return;
    }

    setSaving(true);
    try {
      const nextStatus = await onSaveConfig({
        host: trimmedHost,
        port: portNum,
        tlsCertPath: trimmedCert,
        tlsKeyPath: trimmedKey,
        allowedOrigins: parsedOrigins.origins,
      });
      // Normalize draft inputs to match saved canonical values so `dirty` clears cleanly.
      const normPort = String(portNum);
      const normOrigins = parsedOrigins.origins.join("\n");
      setHostDraft(trimmedHost);
      setPortDraft(normPort);
      setCertDraft(trimmedCert);
      setKeyDraft(trimmedKey);
      setOriginsDraft(normOrigins);
      prevSavedRef.current = {
        host: trimmedHost,
        port: normPort,
        cert: trimmedCert,
        key: trimmedKey,
        origins: normOrigins,
      };
      if (nextStatus.lastError !== null) {
        toast.warning(t("remote.config.savedWithError", { message: nextStatus.lastError }));
      } else {
        toast.success(t("remote.config.savedToast"));
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const handleGenerate = async (): Promise<void> => {
    setPairingBusy(true);
    try {
      await onGenerateCode();
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCancelCode = async (): Promise<void> => {
    setPairingBusy(true);
    try {
      await onCancelCode();
    } finally {
      setPairingBusy(false);
    }
  };

  const status = view.status;
  const activeDevices = view.devices.filter((d) => d.revokedAt === null);
  const statusBadgeVariant = status?.listening ? "default" : status?.lastError ? "destructive" : "secondary";
  const statusBadgeLabel = status?.listening
    ? t("remote.status.listening")
    : status?.lastError
      ? t("remote.status.error")
      : t("remote.status.stopped");
  const remainingMs = activeExpiry !== null ? Math.max(0, activeExpiry - nowMs) : 0;
  const issuedStillLive = view.issuedCode !== null && remainingMs > 0;
  const hintStillLive =
    status?.activePairingCode !== null && status?.activePairingCode !== undefined && remainingMs > 0;
  const endpoints = status?.endpoints ?? [];
  const activeQrEndpoint = useMemo(() => {
    if (selectedQrUrl !== null) {
      const found = endpoints.find((ep) => ep.url === selectedQrUrl);
      if (found !== undefined) return found;
    }
    return pickDefaultQrEndpoint(endpoints);
  }, [endpoints, selectedQrUrl]);
  const primaryUrl = activeQrEndpoint?.url ?? endpoints[0]?.url ?? "";
  const qrPayload =
    issuedStillLive && view.issuedCode !== null && activeQrEndpoint !== null
      ? buildPairingQrUri(activeQrEndpoint.url, view.issuedCode.code)
      : null;

  if (!connected) {
    return (
      <div className="flex flex-col gap-4">
        <Alert>
          <AlertDescription>{t("remote.error.disconnected")}</AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 pb-8">
      {status?.nonLoopbackWithoutTls ? (
        <Alert variant="destructive">
          <ShieldAlert className="size-4" aria-hidden="true" />
          <AlertTitle>{t("remote.warning.nonLoopbackTitle")}</AlertTitle>
          <AlertDescription>{t("remote.warning.nonLoopbackBody")}</AlertDescription>
        </Alert>
      ) : null}

      <SettingGroup title={t("remote.status.group")}>
        <SettingRow
          title={
            <span className="flex flex-wrap items-center gap-2">
              <Badge variant={statusBadgeVariant} data-remote-state={status?.listening ? "listening" : "stopped"}>
                {statusBadgeLabel}
              </Badge>
              {status?.listening ? (
                <Badge variant="outline">
                  {status.tls ? t("remote.status.tlsBadge") : t("remote.status.plainBadge")}
                </Badge>
              ) : null}
            </span>
          }
          description={t("remote.status.summary", {
            connections: status?.activeConnections ?? 0,
            devices: status?.pairedDeviceCount ?? activeDevices.length,
          })}
          below={
            status?.lastError ? (
              <RowError>{status.lastError}</RowError>
            ) : view.error ? (
              <RowError>{view.error}</RowError>
            ) : status?.listening && status.serveWeb && !status.webAvailable ? (
              <p className="text-xs text-muted-foreground">{t("remote.status.webUnavailable")}</p>
            ) : undefined
          }
        >
          <Button variant="outline" size="sm" disabled={view.loading} onClick={() => void onRefresh()}>
            {showRefreshSpinner ? (
              <Spinner className="size-3.5" />
            ) : (
              <RefreshCw className="size-3.5" aria-hidden="true" />
            )}
            <span>{t("remote.status.refresh")}</span>
          </Button>
        </SettingRow>

        <SettingRow
          title={t("remote.status.endpointsTitle")}
          description={status?.listening ? undefined : t("remote.status.endpointsEmpty")}
          below={
            status?.listening && status.endpoints.length > 0 ? (
              <div className="flex flex-col gap-1.5 pt-1">
                {status.endpoints.map((ep) => (
                  <div
                    key={ep.url}
                    className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge variant="secondary" className="shrink-0 text-xs">
                        {t(KIND_KEY[ep.kind])}
                      </Badge>
                      <span className="truncate font-mono text-xs text-foreground">{ep.url}</span>
                    </div>
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("remote.status.copyUrl")}
                            onClick={() => void copyText(ep.url, "remote.status.urlCopied")}
                          />
                        }
                      >
                        <Copy className="size-3.5" aria-hidden="true" />
                      </TooltipTrigger>
                      <TooltipContent>{t("remote.status.copyUrl")}</TooltipContent>
                    </Tooltip>
                  </div>
                ))}
              </div>
            ) : undefined
          }
        />
      </SettingGroup>

      <SettingGroup title={t("remote.config.group")}>
        <SettingRow
          title={t("remote.config.enableTitle")}
          description={t("remote.config.enableDesc")}
          below={enableError !== null ? <RowError>{enableError}</RowError> : undefined}
        >
          <Switch
            aria-label={t("remote.config.enableTitle")}
            checked={savedEnabled}
            disabled={togglingEnabled}
            onCheckedChange={(checked) => void handleToggleEnabled(checked)}
          />
        </SettingRow>

        <SettingRow
          title={t("remote.config.serveWebTitle")}
          description={t("remote.config.serveWebDesc")}
          below={serveWebError !== null ? <RowError>{serveWebError}</RowError> : undefined}
        >
          <Switch
            aria-label={t("remote.config.serveWebTitle")}
            checked={savedServeWeb}
            disabled={togglingWeb}
            onCheckedChange={(checked) => void handleToggleServeWeb(checked)}
          />
        </SettingRow>

        <SettingRow
          title={t("remote.config.hostTitle")}
          description={t("remote.config.hostDesc")}
          below={
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <Button variant="outline" size="xs" onClick={() => setHostDraft("127.0.0.1")}>
                {t("remote.config.presetLocal")} (127.0.0.1)
              </Button>
              <Button variant="outline" size="xs" onClick={() => setHostDraft("0.0.0.0")}>
                {t("remote.config.presetAll")} (0.0.0.0)
              </Button>
            </div>
          }
        >
          <Input
            aria-label={t("remote.config.hostTitle")}
            className="w-full max-w-44 font-mono text-xs"
            value={hostDraft}
            placeholder={t("remote.config.hostPlaceholder")}
            onChange={(e) => setHostDraft(e.target.value)}
          />
        </SettingRow>

        <SettingRow title={t("remote.config.portTitle")} description={t("remote.config.portDesc")}>
          <Input
            aria-label={t("remote.config.portTitle")}
            className="w-28 font-mono text-xs"
            inputMode="numeric"
            value={portDraft}
            onChange={(e) => setPortDraft(e.target.value)}
          />
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("remote.config.tlsGroup")}>
        <SettingRow title={t("remote.config.tlsCertTitle")} description={t("remote.config.tlsCertDesc")}>
          <Input
            aria-label={t("remote.config.tlsCertTitle")}
            className="w-full min-w-40 max-w-64 font-mono text-xs"
            value={certDraft}
            placeholder={t("remote.config.tlsCertPlaceholder")}
            onChange={(e) => setCertDraft(e.target.value)}
          />
        </SettingRow>

        <SettingRow title={t("remote.config.tlsKeyTitle")} description={t("remote.config.tlsKeyDesc")}>
          <Input
            aria-label={t("remote.config.tlsKeyTitle")}
            className="w-full min-w-40 max-w-64 font-mono text-xs"
            value={keyDraft}
            placeholder={t("remote.config.tlsKeyPlaceholder")}
            onChange={(e) => setKeyDraft(e.target.value)}
          />
        </SettingRow>

        <SettingRow
          title={t("remote.config.originsTitle")}
          description={t("remote.config.originsDesc")}
          below={
            <div className="flex flex-col gap-2 pt-1">
              <Textarea
                aria-label={t("remote.config.originsTitle")}
                className="min-h-16 font-mono text-xs"
                value={originsDraft}
                placeholder={t("remote.config.originsPlaceholder")}
                onChange={(e) => setOriginsDraft(e.target.value)}
              />
              {formError !== null ? <RowError>{formError}</RowError> : null}
              {dirty ? (
                <div className="flex items-center justify-end gap-2">
                  <Button variant="ghost" size="sm" disabled={saving} onClick={discardDraft}>
                    {t("remote.config.discard")}
                  </Button>
                  <Button size="sm" disabled={saving} onClick={() => void handleSave()}>
                    {showSavingSpinner ? <Spinner className="size-3.5" /> : null}
                    <span>{t("remote.config.save")}</span>
                  </Button>
                </div>
              ) : null}
            </div>
          }
        />
      </SettingGroup>

      <SettingGroup title={t("remote.pair.group")}>
        <SettingRow
          title={t("remote.pair.title")}
          description={status?.listening ? t("remote.pair.desc") : t("remote.pair.disabledHint")}
          below={
            issuedStillLive && view.issuedCode !== null ? (
              <div className="mt-2 flex flex-col gap-3 rounded-2xl border border-border bg-muted/40 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span data-remote-pairing-code className="sr-only">
                      {view.issuedCode.code}
                    </span>
                    <InputOTP
                      readOnly
                      tabIndex={-1}
                      aria-hidden="true"
                      autoComplete="off"
                      pushPasswordManagerStrategy="none"
                      maxLength={8}
                      value={view.issuedCode.code.replace(/[\s-]+/g, "").toUpperCase()}
                      className="pointer-events-none cursor-default"
                      containerClassName="pointer-events-none gap-2 select-none"
                    >
                      <InputOTPGroup>
                        <InputOTPSlot index={0} className="size-9 bg-background font-mono text-base font-semibold" />
                        <InputOTPSlot index={1} className="size-9 bg-background font-mono text-base font-semibold" />
                        <InputOTPSlot index={2} className="size-9 bg-background font-mono text-base font-semibold" />
                        <InputOTPSlot index={3} className="size-9 bg-background font-mono text-base font-semibold" />
                      </InputOTPGroup>
                      <InputOTPSeparator />
                      <InputOTPGroup>
                        <InputOTPSlot index={4} className="size-9 bg-background font-mono text-base font-semibold" />
                        <InputOTPSlot index={5} className="size-9 bg-background font-mono text-base font-semibold" />
                        <InputOTPSlot index={6} className="size-9 bg-background font-mono text-base font-semibold" />
                        <InputOTPSlot index={7} className="size-9 bg-background font-mono text-base font-semibold" />
                      </InputOTPGroup>
                    </InputOTP>
                  </div>
                  <Badge variant="secondary" className="font-mono text-xs">
                    {t("remote.pair.expiresIn", { remaining: formatCountdown(remainingMs) })}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void copyText(view.issuedCode?.code ?? "", "remote.pair.codeCopied")}
                  >
                    <Copy className="size-3.5" aria-hidden="true" />
                    <span>{t("remote.pair.copyCode")}</span>
                  </Button>
                  {primaryUrl.length > 0 ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() =>
                        void copyText(`${primaryUrl}\n${view.issuedCode?.code ?? ""}`, "remote.pair.bundleCopied")
                      }
                    >
                      <Copy className="size-3.5" aria-hidden="true" />
                      <span>{t("remote.pair.copyBundle")}</span>
                    </Button>
                  ) : null}
                  <Button variant="ghost" size="sm" disabled={pairingBusy} onClick={() => void handleCancelCode()}>
                    <X className="size-3.5" aria-hidden="true" />
                    <span>{t("remote.pair.cancel")}</span>
                  </Button>
                </div>
                {qrPayload !== null && activeQrEndpoint !== null ? (
                  <div className="flex flex-col gap-3 border-t border-border/70 pt-3 sm:flex-row sm:items-center">
                    <PairingQrSvg value={qrPayload} label={t("remote.pair.qrTitle")} />
                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                        <QrCode className="size-3.5 text-muted-foreground" aria-hidden="true" />
                        <span>{t("remote.pair.qrTitle")}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">{t("remote.pair.qrDesc")}</p>
                      {endpoints.length > 1 ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {endpoints.map((ep) => {
                            const selected = ep.url === activeQrEndpoint.url;
                            return (
                              <Button
                                key={ep.url}
                                variant={selected ? "secondary" : "outline"}
                                size="xs"
                                onClick={() => setSelectedQrUrl(ep.url)}
                              >
                                <span>{t(KIND_KEY[ep.kind])}</span>
                                <span className="max-w-36 truncate font-mono text-[11px] opacity-80">{ep.url}</span>
                              </Button>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="truncate font-mono text-xs text-muted-foreground">{activeQrEndpoint.url}</span>
                      )}
                      {activeQrEndpoint.kind === "loopback" ? (
                        <p className="text-xs text-amber-600 dark:text-amber-400">{t("remote.pair.qrLoopbackHint")}</p>
                      ) : null}
                      <div>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => void copyText(qrPayload, "remote.pair.qrUriCopied")}
                        >
                          <Copy className="size-3" aria-hidden="true" />
                          <span>{t("remote.pair.qrCopyUri")}</span>
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : hintStillLive && status?.activePairingCode !== null && status?.activePairingCode !== undefined ? (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                <span>
                  {t("remote.pair.activeHintOnly", {
                    hint: status.activePairingCode.hint,
                    remaining: formatCountdown(remainingMs),
                  })}
                </span>
                <Button variant="ghost" size="xs" disabled={pairingBusy} onClick={() => void handleCancelCode()}>
                  {t("remote.pair.cancel")}
                </Button>
              </div>
            ) : undefined
          }
        >
          <Button size="sm" disabled={!status?.listening || pairingBusy} onClick={() => void handleGenerate()}>
            {showPairingSpinner ? (
              <Spinner className="size-3.5" />
            ) : (
              <KeyRound className="size-3.5" aria-hidden="true" />
            )}
            <span>{issuedStillLive || hintStillLive ? t("remote.pair.regenerate") : t("remote.pair.generate")}</span>
          </Button>
        </SettingRow>
      </SettingGroup>

      <SettingGroup title={t("remote.devices.group")}>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch
              aria-label={t("remote.devices.showRevoked")}
              checked={view.includeRevoked}
              onCheckedChange={(checked) => void onToggleIncludeRevoked(checked)}
            />
            <span>{t("remote.devices.showRevoked")}</span>
          </div>
          {activeDevices.length > 0 ? (
            <Button
              variant="destructive"
              size="xs"
              onClick={() => {
                setDialogError(null);
                setRevokeAllOpen(true);
              }}
            >
              <Trash2 className="size-3" aria-hidden="true" />
              <span>{t("remote.devices.revokeAll")}</span>
            </Button>
          ) : null}
        </div>

        {!view.devicesLoaded && view.loading ? (
          <div className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-muted-foreground">
            <Spinner className="size-3.5" />
            <span>{t("remote.devices.loading")}</span>
          </div>
        ) : view.devices.length === 0 ? (
          <div className="px-4 py-6">
            <Empty>
              <EmptyHeader>
                <Smartphone className="size-5 text-muted-foreground" aria-hidden="true" />
                <EmptyTitle>{t("remote.devices.emptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("remote.devices.emptyDesc")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <div className="px-4 pb-4">
            <PairedDevicesTable devices={view.devices} locale={locale} t={t} onRevoke={handleRequestRevoke} />
          </div>
        )}
      </SettingGroup>

      <ConfirmDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRevokeTarget(null);
            setDialogError(null);
          }
        }}
        title={t("remote.devices.revokeDialogTitle", { name: revokeTarget?.name ?? lastRevokeName })}
        description={t("remote.devices.revokeDialogDesc")}
        cancelLabel={t("remote.common.cancel")}
        confirmLabel={t("remote.devices.revoke")}
        confirmVariant="destructive"
        onConfirm={async () => {
          if (revokeTarget === null) return;
          setDialogError(null);
          try {
            await onRevokeDevice(revokeTarget.id);
          } catch (error) {
            setDialogError(error instanceof Error ? error.message : String(error));
            throw error;
          }
        }}
      >
        {dialogError !== null ? <RowError>{dialogError}</RowError> : null}
      </ConfirmDialog>

      <ConfirmDialog
        open={revokeAllOpen}
        onOpenChange={(open) => {
          setRevokeAllOpen(open);
          if (!open) setDialogError(null);
        }}
        title={t("remote.devices.revokeAllDialogTitle", { count: activeDevices.length })}
        description={t("remote.devices.revokeAllDialogDesc")}
        cancelLabel={t("remote.common.cancel")}
        confirmLabel={t("remote.devices.revokeAll")}
        confirmVariant="destructive"
        onConfirm={async () => {
          setDialogError(null);
          try {
            await onRevokeAll();
          } catch (error) {
            setDialogError(error instanceof Error ? error.message : String(error));
            throw error;
          }
        }}
      >
        {dialogError !== null ? <RowError>{dialogError}</RowError> : null}
      </ConfirmDialog>
    </div>
  );
}

function PairedDevicesTable({
  devices,
  locale,
  t,
  onRevoke,
}: {
  readonly devices: readonly RemoteDevice[];
  readonly locale: Locale;
  readonly t: RemoteSettingsPageProps["t"];
  readonly onRevoke: (device: RemoteDevice) => void;
}) {
  const columns = useMemo<readonly DataTableColumnDef<RemoteDevice, unknown>[]>(
    () => [
      {
        id: "name",
        accessorFn: (row) => row.name,
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("remote.devices.colName")} />,
        cell: ({ row }) => {
          const device = row.original;
          const isRevoked = device.revokedAt !== null;
          return (
            <span className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className={isRevoked ? "text-muted-foreground line-through" : "font-medium text-foreground"}>
                {device.name}
              </span>
              {isRevoked ? (
                <Badge variant="secondary" className="text-xs">
                  {t("remote.devices.revokedBadge")}
                </Badge>
              ) : device.activeConnections > 0 ? (
                <Badge variant="default" className="text-xs">
                  {t("remote.devices.activeBadge", { count: device.activeConnections })}
                </Badge>
              ) : null}
            </span>
          );
        },
      },
      {
        id: "lastSeenAt",
        accessorFn: (row) => row.lastSeenAt ?? undefined,
        sortUndefined: "last",
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("remote.devices.colLastSeen")} />,
        cell: ({ row }) => (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {row.original.lastSeenAt !== null
              ? formatTimestamp(row.original.lastSeenAt, locale)
              : t("remote.devices.neverSeen")}
          </span>
        ),
      },
      {
        id: "lastIp",
        accessorFn: (row) => row.lastIp ?? "",
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("remote.devices.colIp")} />,
        cell: ({ row }) => (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">{row.original.lastIp ?? "—"}</span>
        ),
      },
      {
        id: "createdAt",
        accessorFn: (row) => row.createdAt,
        header: ({ column }) => <DataTableColumnHeader column={column} title={t("remote.devices.colCreated")} />,
        cell: ({ row }) => (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {formatTimestamp(row.original.createdAt, locale)}
          </span>
        ),
      },
      {
        id: "actions",
        enableSorting: false,
        header: () => null,
        cell: ({ row }) =>
          row.original.revokedAt === null ? (
            <div className="flex justify-end">
              <Button variant="outline" size="xs" onClick={() => onRevoke(row.original)}>
                {t("remote.devices.revoke")}
              </Button>
            </div>
          ) : null,
      },
    ],
    [locale, onRevoke, t],
  );

  return (
    <DataTable
      columns={columns}
      data={devices}
      getRowId={(row) => row.id}
      initialSorting={[{ id: "lastSeenAt", desc: true }]}
      searchPlaceholder={t("remote.devices.search")}
      clearSearchLabel={t("remote.devices.searchClear")}
      filterFn={(row, query) => `${row.name} ${row.lastIp ?? ""}`.toLowerCase().includes(query)}
      emptyContent={t("remote.devices.noMatch")}
      ariaLabel={t("remote.devices.group")}
    />
  );
}
