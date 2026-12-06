import { KeyRound, Languages, Moon, ShieldCheck, Sun, Terminal } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import type { WebLocale, WebMessageKey } from "../i18n.ts";
import { isValidTokenFormat, normalizeServerUrl, pairWithHost } from "../rpc-client.ts";

const CROCKFORD_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

export interface AuthScreenProps {
  readonly initialUrl: string;
  readonly initialError: string | null;
  readonly locale: WebLocale;
  readonly theme: "dark" | "light";
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
  readonly onToggleLocale: () => void;
  readonly onToggleTheme: () => void;
  readonly onAuthenticated: (creds: {
    readonly serverOrigin: string;
    readonly token: string;
    readonly remember: boolean;
  }) => void;
}

function defaultDeviceLabel(): string {
  if (typeof navigator === "undefined") return "Web Browser";
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return "Android Browser";
  if (/iPhone|iPad/i.test(ua)) return "iOS Browser";
  if (/Edg\//i.test(ua)) return "Edge Browser";
  if (/Chrome\//i.test(ua)) return "Chrome Browser";
  if (/Firefox\//i.test(ua)) return "Firefox Browser";
  if (/Safari\//i.test(ua)) return "Safari Browser";
  return "Web Browser";
}

export function AuthScreen({
  initialUrl,
  initialError,
  locale,
  theme,
  t,
  onToggleLocale,
  onToggleTheme,
  onAuthenticated,
}: AuthScreenProps) {
  const [mode, setMode] = useState<"pair" | "token">("pair");
  const [serverUrl, setServerUrl] = useState(initialUrl);
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState(() => defaultDeviceLabel());
  const [token, setToken] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  // Keep error synchronized when parent updates `initialError` (e.g. toggling locale after revocation).
  useEffect(() => {
    setError(initialError);
  }, [initialError]);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setError(null);
    const origin = normalizeServerUrl(serverUrl);
    if (origin === null) {
      setError(t("auth.errorUrl"));
      return;
    }

    if (mode === "token") {
      const trimmedToken = token.trim();
      if (!isValidTokenFormat(trimmedToken)) {
        setError(t("auth.errorToken"));
        return;
      }
      onAuthenticated({ serverOrigin: origin, token: trimmedToken, remember });
      return;
    }

    const cleanedCode = code.replace(/[\s-]+/g, "").toUpperCase();
    // Validate Crockford Base32 client-side before spending one of the 5 per-IP pairing attempts.
    if (!CROCKFORD_CODE_RE.test(cleanedCode)) {
      setError(t("auth.errorCode"));
      return;
    }
    const trimmedDevice = deviceName.trim();
    if (trimmedDevice.length === 0 || trimmedDevice.length > 80) {
      setError(t("auth.errorDevice"));
      return;
    }

    setBusy(true);
    try {
      const res = await pairWithHost(origin, cleanedCode, trimmedDevice);
      if (!res.ok) {
        if (res.kind === "rate_limited") {
          setError(t("auth.errorRateLimited", { seconds: res.retryAfterSeconds ?? 60 }));
        } else if (res.kind === "origin") {
          setError(t("auth.errorOrigin"));
        } else if (res.kind === "invalid_device") {
          setError(t("auth.errorDevice"));
        } else if (res.kind === "invalid_code") {
          setError(t("auth.errorInvalidCode"));
        } else {
          setError(t("auth.errorNetwork", { message: res.message }));
        }
        return;
      }
      onAuthenticated({ serverOrigin: origin, token: res.data.token, remember });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex min-h-dvh flex-col bg-bg px-4 py-4">
      <div className="sw-safe-top flex w-full items-center justify-end gap-2 pb-4">
        <button
          type="button"
          onClick={onToggleLocale}
          className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-fg hover:bg-surface-2"
        >
          <Languages className="size-3.5" aria-hidden="true" />
          <span>{locale === "zh-CN" ? "EN" : "中文"}</span>
        </button>
        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? t("sidebar.themeLight") : t("sidebar.themeDark")}
          className="inline-flex items-center justify-center rounded-md border border-border bg-surface p-1.5 text-fg hover:bg-surface-2"
        >
          {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
        </button>
      </div>

      <div className="sw-safe-bottom flex flex-1 items-center justify-center">
        <div className="w-full max-w-md rounded-2xl border border-border bg-surface p-6 shadow-xl">
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-border bg-surface-2">
              <Terminal className="size-5 text-fg" aria-hidden="true" />
            </div>
            <h1 className="text-lg font-semibold text-fg">{t("app.name")}</h1>
            <p className="mt-1 text-xs text-muted">{t("app.subtitle")}</p>
          </div>

          <div role="tablist" className="mb-5 grid grid-cols-2 gap-1 rounded-lg border border-border bg-bg p-1">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "pair"}
              onClick={() => {
                setMode("pair");
                setError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                mode === "pair" ? "bg-surface-2 text-fg" : "text-muted hover:text-fg"
              }`}
            >
              <KeyRound className="size-3.5" aria-hidden="true" />
              <span>{t("auth.tabPair")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "token"}
              onClick={() => {
                setMode("token");
                setError(null);
              }}
              className={`inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                mode === "token" ? "bg-surface-2 text-fg" : "text-muted hover:text-fg"
              }`}
            >
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              <span>{t("auth.tabToken")}</span>
            </button>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
            <label className="flex flex-col gap-1.5 text-xs">
              <span className="font-medium text-fg">{t("auth.serverUrl")}</span>
              <input
                type="url"
                required
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder={t("auth.serverUrlPlaceholder")}
                className="rounded-lg border border-border bg-bg px-3 py-2 font-mono text-xs text-fg outline-none focus:border-accent"
              />
            </label>

            {mode === "pair" ? (
              <>
                <label className="flex flex-col gap-1.5 text-xs">
                  <span className="font-medium text-fg">{t("auth.pairingCode")}</span>
                  <input
                    type="text"
                    required
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(e) => setCode(e.target.value.toUpperCase())}
                    placeholder={t("auth.pairingCodePlaceholder")}
                    className="rounded-lg border border-border bg-bg px-3 py-2.5 text-center font-mono text-base tracking-[0.2em] text-fg uppercase outline-none focus:border-accent"
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-xs">
                  <span className="font-medium text-fg">{t("auth.deviceName")}</span>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    placeholder={t("auth.deviceNamePlaceholder")}
                    className="rounded-lg border border-border bg-bg px-3 py-2 text-xs text-fg outline-none focus:border-accent"
                  />
                </label>
              </>
            ) : (
              <label className="flex flex-col gap-1.5 text-xs">
                <span className="font-medium text-fg">{t("auth.token")}</span>
                <input
                  type="password"
                  required
                  autoComplete="off"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={t("auth.tokenPlaceholder")}
                  className="rounded-lg border border-border bg-bg px-3 py-2 font-mono text-xs text-fg outline-none focus:border-accent"
                />
              </label>
            )}

            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
                className="size-3.5 accent-accent"
              />
              <span>{t("auth.remember")}</span>
            </label>

            {error !== null ? (
              <div
                role="alert"
                className="break-words rounded-lg border border-danger/40 bg-danger-bg px-3 py-2 text-xs text-danger"
              >
                {error}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={busy}
              className="mt-1 rounded-lg bg-accent px-4 py-2.5 text-xs font-semibold text-accent-fg transition hover:opacity-90 disabled:opacity-50"
            >
              {busy
                ? mode === "pair"
                  ? t("auth.pairing")
                  : t("auth.connecting")
                : mode === "pair"
                  ? t("auth.pairButton")
                  : t("auth.connectButton")}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
