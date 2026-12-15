import { OTPInput, type SlotProps } from "input-otp";
import { KeyRound, Languages, Minus, Moon, ShieldCheck, Sun } from "lucide-react";
import { type ClipboardEvent, type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { WebLocale, WebMessageKey } from "../i18n.ts";
import { isValidTokenFormat, normalizeServerUrl, pairWithHost } from "../rpc-client.ts";
import { SokamiLogo } from "./sokami-logo.tsx";

const CROCKFORD_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

function OtpSlot({ char, hasFakeCaret, isActive }: SlotProps) {
  return (
    <div
      data-slot="input-otp-slot"
      data-active={isActive}
      className={`relative flex h-10 min-w-0 max-w-9.5 flex-1 items-center justify-center border-y border-r border-border bg-bg font-mono text-sm font-medium text-fg uppercase transition-[border-color,box-shadow] duration-150 first:rounded-l-xl first:border-l last:rounded-r-xl ${
        isActive
          ? "z-10 border-accent ring-2 ring-accent/25 not-first:before:pointer-events-none not-first:before:absolute not-first:before:-inset-y-px not-first:before:-left-px not-first:before:w-px not-first:before:bg-accent"
          : ""
      }`}
    >
      {char ?? ""}
      {hasFakeCaret ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="h-4 w-px animate-pulse bg-fg" />
        </div>
      ) : null}
    </div>
  );
}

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
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(initialError);

  // Keep error synchronized when parent updates `initialError` (e.g. toggling locale after revocation).
  useEffect(() => {
    setError(initialError);
  }, [initialError]);

  const handleOtpPaste = (event: ClipboardEvent<HTMLDivElement>): void => {
    const pasted = event.clipboardData.getData("text");
    const cleaned = pasted.replace(/[^0-9a-zA-Z]+/g, "").toUpperCase();
    if (cleaned.length >= 8) {
      event.preventDefault();
      event.stopPropagation();
      setCode(cleaned.slice(0, 8));
    }
  };

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busyRef.current) return;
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

    busyRef.current = true;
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
          setCode("");
          setError(t("auth.errorInvalidCode"));
        } else {
          setError(t("auth.errorNetwork", { message: res.message }));
        }
        return;
      }
      onAuthenticated({ serverOrigin: origin, token: res.data.token, remember });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const pairTabRef = useRef<HTMLButtonElement | null>(null);
  const tokenTabRef = useRef<HTMLButtonElement | null>(null);
  const selectTab = (next: "pair" | "token", moveFocus = false): void => {
    setMode(next);
    setError(null);
    if (moveFocus) {
      (next === "pair" ? pairTabRef : tokenTabRef).current?.focus();
    }
  };
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      selectTab(mode === "pair" ? "token" : "pair", true);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectTab("pair", true);
    } else if (event.key === "End") {
      event.preventDefault();
      selectTab("token", true);
    }
  };

  return (
    <div className="relative flex min-h-dvh flex-col bg-bg px-3 py-4 sm:px-4">
      <div className="sw-safe-top flex w-full items-center justify-end gap-2 pb-4">
        <button
          type="button"
          onClick={onToggleLocale}
          className="inline-flex h-8 items-center gap-1.5 rounded-full bg-surface px-3 text-xs text-fg shadow-xs ring-1 ring-border transition hover:bg-surface-2"
        >
          <Languages className="size-3.5 text-muted" aria-hidden="true" />
          <span>{locale === "zh-CN" ? "EN" : "中文"}</span>
        </button>
        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? t("sidebar.themeLight") : t("sidebar.themeDark")}
          className="inline-flex size-8 items-center justify-center rounded-full bg-surface text-fg shadow-xs ring-1 ring-border transition hover:bg-surface-2"
        >
          {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
        </button>
      </div>

      <div className="sw-safe-bottom flex flex-1 items-center justify-center">
        <div className="w-full max-w-md rounded-3xl bg-surface p-5 shadow-2xl ring-1 ring-border sm:p-7">
          <div className="mb-6 flex flex-col items-center text-center">
            <SokamiLogo className="mb-3 h-7 w-auto text-fg" />
            <h1 className="text-lg font-normal tracking-[-0.01em] text-fg">{t("app.name")}</h1>
            <p className="mt-1 text-xs text-muted">{t("app.subtitle")}</p>
          </div>

          <div role="tablist" className="mb-5 grid grid-cols-2 gap-1 rounded-2xl bg-[var(--sw-seg-track)] p-1">
            <button
              ref={pairTabRef}
              type="button"
              role="tab"
              aria-selected={mode === "pair"}
              tabIndex={mode === "pair" ? 0 : -1}
              onKeyDown={handleTabKeyDown}
              onClick={() => selectTab("pair")}
              className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-xs transition ${
                mode === "pair" ? "bg-[var(--sw-seg-active)] text-fg shadow-xs" : "text-muted hover:text-fg"
              }`}
            >
              <KeyRound className="size-3.5" aria-hidden="true" />
              <span>{t("auth.tabPair")}</span>
            </button>
            <button
              ref={tokenTabRef}
              type="button"
              role="tab"
              aria-selected={mode === "token"}
              tabIndex={mode === "token" ? 0 : -1}
              onKeyDown={handleTabKeyDown}
              onClick={() => selectTab("token")}
              className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-1.5 text-xs transition ${
                mode === "token" ? "bg-[var(--sw-seg-active)] text-fg shadow-xs" : "text-muted hover:text-fg"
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
                className="h-9 rounded-2xl border border-border bg-bg px-3.5 font-mono text-xs text-fg outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20"
              />
            </label>

            {mode === "pair" ? (
              <>
                <div className="flex flex-col gap-2 text-xs">
                  <label htmlFor="sokami-pair-otp" className="font-medium text-fg">
                    {t("auth.pairingCode")}
                  </label>
                  <div className="flex justify-center py-0.5" onPasteCapture={handleOtpPaste}>
                    <OTPInput
                      id="sokami-pair-otp"
                      maxLength={8}
                      pattern="^[0-9a-zA-Z\s\-]+$"
                      autoComplete="one-time-code"
                      inputMode="text"
                      aria-label={t("auth.pairingCode")}
                      value={code}
                      pasteTransformer={(pasted) =>
                        pasted
                          .replace(/[^0-9a-zA-Z]+/g, "")
                          .toUpperCase()
                          .slice(0, 8)
                      }
                      onChange={(next) =>
                        setCode(
                          next
                            .replace(/[^0-9a-zA-Z]/g, "")
                            .toUpperCase()
                            .slice(0, 8),
                        )
                      }
                      containerClassName="flex w-full max-w-[330px] items-center justify-center gap-1.5 sm:gap-2"
                      render={({ slots }) => (
                        <>
                          <div className="flex min-w-0 max-w-[152px] flex-1 items-center rounded-2xl">
                            {slots.slice(0, 4).map((slot, idx) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: fixed 4-slot OTP prefix group.
                              <OtpSlot key={idx} {...slot} />
                            ))}
                          </div>
                          <Minus className="size-3 shrink-0 text-muted sm:size-3.5" aria-hidden="true" />
                          <div className="flex min-w-0 max-w-[152px] flex-1 items-center rounded-2xl">
                            {slots.slice(4, 8).map((slot, idx) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: fixed 4-slot OTP suffix group.
                              <OtpSlot key={idx + 4} {...slot} />
                            ))}
                          </div>
                        </>
                      )}
                    />
                  </div>
                </div>
                <label className="flex flex-col gap-1.5 text-xs">
                  <span className="font-medium text-fg">{t("auth.deviceName")}</span>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={deviceName}
                    onChange={(e) => setDeviceName(e.target.value)}
                    placeholder={t("auth.deviceNamePlaceholder")}
                    className="h-9 rounded-2xl border border-border bg-bg px-3.5 text-xs text-fg outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20"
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
                  className="h-9 rounded-2xl border border-border bg-bg px-3.5 font-mono text-xs text-fg outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20"
                />
              </label>
            )}

            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
                className="size-3.5 rounded accent-accent"
              />
              <span>{t("auth.remember")}</span>
            </label>

            {error !== null ? (
              <div
                role="alert"
                className="rounded-2xl border border-danger/40 bg-danger-bg px-3.5 py-2.5 text-xs break-words text-danger"
              >
                {error}
              </div>
            ) : null}

            <button
              type="submit"
              disabled={busy}
              className="mt-1 h-10 rounded-full bg-accent px-4 text-xs font-medium text-accent-fg shadow-xs transition hover:opacity-90 disabled:opacity-50"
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
