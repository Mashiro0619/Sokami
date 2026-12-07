// Global outbound proxy and transient error auto-retry cards on the models settings page.

import type { Translate } from "@sokami/desktop-i18n";
import type { GlobalProxyMode, RetryStrategy } from "@sokami/host-models/protocol";
import { Input } from "@sokami/ui-desktop/components/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "@sokami/ui-desktop/components/input-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@sokami/ui-desktop/components/select";
import { ToggleGroup, ToggleGroupItem } from "@sokami/ui-desktop/components/toggle-group";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useEffect, useRef, useState } from "react";
import { formatDelaySeconds, parseRetryBaseDelaySeconds, parseRetryMaxAttempts, validateProxyUrl } from "../form.ts";

const PROXY_MODES: readonly GlobalProxyMode[] = ["system", "direct", "custom"];
const RETRY_ATTEMPTS_PRESETS = [0, 1, 2, 3, 5, 10] as const;
const RETRY_STRATEGIES: readonly RetryStrategy[] = ["exponential", "fixed"];
const RETRY_BASE_DELAY_PRESETS = [1000, 2000, 3000, 5000, 10000] as const;
const CUSTOM_OPTION = "custom";

function isPresetAttempts(value: number): boolean {
  return (RETRY_ATTEMPTS_PRESETS as readonly number[]).includes(value);
}

function isPresetDelay(value: number): boolean {
  return (RETRY_BASE_DELAY_PRESETS as readonly number[]).includes(value);
}

export interface NetworkRetrySettingsProps {
  connected: boolean;
  proxyMode: GlobalProxyMode | undefined;
  proxyUrl: string | undefined;
  noProxy: string | undefined;
  retryMaxAttempts: number | undefined;
  retryStrategy: RetryStrategy | undefined;
  retryBaseDelayMs: number | undefined;
  t: Translate;
  onSetProxyMode(mode: GlobalProxyMode): Promise<void>;
  onSetProxyUrl(url: string): Promise<void>;
  onSetNoProxy(noProxy: string): Promise<void>;
  onSetRetryMaxAttempts(attempts: number): Promise<void>;
  onSetRetryStrategy(strategy: RetryStrategy): Promise<void>;
  onSetRetryBaseDelayMs(delayMs: number): Promise<void>;
}

/** Global proxy & transient retry preferences rendered below the model provider list. */
export function NetworkRetrySettings({
  connected,
  proxyMode,
  proxyUrl,
  noProxy,
  retryMaxAttempts,
  retryStrategy,
  retryBaseDelayMs,
  t,
  onSetProxyMode,
  onSetProxyUrl,
  onSetNoProxy,
  onSetRetryMaxAttempts,
  onSetRetryStrategy,
  onSetRetryBaseDelayMs,
}: NetworkRetrySettingsProps) {
  const activeProxyMode = proxyMode ?? "system";
  const activeAttempts = retryMaxAttempts ?? 3;
  const activeStrategy = retryStrategy ?? "exponential";
  const activeDelay = retryBaseDelayMs ?? 2000;

  const [draftProxyUrl, setDraftProxyUrl] = useState(proxyUrl ?? "");
  const [draftNoProxy, setDraftNoProxy] = useState(noProxy ?? "");
  const [customAttemptsOpen, setCustomAttemptsOpen] = useState(() => !isPresetAttempts(activeAttempts));
  const [customDelayOpen, setCustomDelayOpen] = useState(() => !isPresetDelay(activeDelay));
  const [draftAttempts, setDraftAttempts] = useState(String(activeAttempts));
  const [draftDelay, setDraftDelay] = useState(formatDelaySeconds(activeDelay));
  const [proxyUrlError, setProxyUrlError] = useState<string | null>(null);
  const [attemptsError, setAttemptsError] = useState<string | null>(null);
  const [delayError, setDelayError] = useState<string | null>(null);
  const [proxySaveError, setProxySaveError] = useState<string | null>(null);
  const [retrySaveError, setRetrySaveError] = useState<string | null>(null);

  const attemptsInputRef = useRef<HTMLInputElement>(null);
  const delayInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (proxyUrl !== undefined) setDraftProxyUrl(proxyUrl);
  }, [proxyUrl]);

  useEffect(() => {
    if (noProxy !== undefined) setDraftNoProxy(noProxy);
  }, [noProxy]);

  useEffect(() => {
    if (retryMaxAttempts !== undefined) {
      setDraftAttempts(String(retryMaxAttempts));
      setAttemptsError(null);
      if (!isPresetAttempts(retryMaxAttempts)) setCustomAttemptsOpen(true);
    }
  }, [retryMaxAttempts]);

  useEffect(() => {
    if (retryBaseDelayMs !== undefined) {
      setDraftDelay(formatDelaySeconds(retryBaseDelayMs));
      setDelayError(null);
      if (!isPresetDelay(retryBaseDelayMs)) setCustomDelayOpen(true);
    }
  }, [retryBaseDelayMs]);

  const runProxy = (task: Promise<void>): void => {
    task.then(
      () => setProxySaveError(null),
      () => setProxySaveError(t("models.global.saveFailed")),
    );
  };

  const runRetry = (task: Promise<void>): void => {
    task.then(
      () => setRetrySaveError(null),
      () => setRetrySaveError(t("models.global.saveFailed")),
    );
  };

  const commitProxyUrl = (): void => {
    const trimmed = draftProxyUrl.trim();
    if (trimmed === (proxyUrl ?? "")) {
      setProxyUrlError(null);
      return;
    }
    if (trimmed !== "") {
      const err = validateProxyUrl(trimmed);
      if (err !== undefined) {
        setProxyUrlError(t(err));
        return;
      }
    }
    setProxyUrlError(null);
    runProxy(onSetProxyUrl(trimmed));
  };

  const commitNoProxy = (): void => {
    const trimmed = draftNoProxy.trim();
    if (trimmed === (noProxy ?? "")) return;
    runProxy(onSetNoProxy(trimmed));
  };

  const commitAttempts = (): void => {
    const parsed = parseRetryMaxAttempts(draftAttempts);
    if (!parsed.ok) {
      setAttemptsError(t(parsed.error));
      return;
    }
    setAttemptsError(null);
    setDraftAttempts(String(parsed.value));
    if (parsed.value !== activeAttempts) runRetry(onSetRetryMaxAttempts(parsed.value));
  };

  const commitDelay = (): void => {
    const parsed = parseRetryBaseDelaySeconds(draftDelay);
    if (!parsed.ok) {
      setDelayError(t(parsed.error));
      return;
    }
    setDelayError(null);
    setDraftDelay(formatDelaySeconds(parsed.value));
    if (parsed.value !== activeDelay) runRetry(onSetRetryBaseDelayMs(parsed.value));
  };

  const attemptsSelectValue =
    customAttemptsOpen || !isPresetAttempts(activeAttempts) ? CUSTOM_OPTION : String(activeAttempts);
  const delaySelectValue = customDelayOpen || !isPresetDelay(activeDelay) ? CUSTOM_OPTION : String(activeDelay);

  const attemptItems = [
    ...RETRY_ATTEMPTS_PRESETS.map((count) => ({
      value: String(count),
      label: count === 0 ? t("models.global.retryOff") : t("models.global.retryTimes", { count }),
    })),
    { value: CUSTOM_OPTION, label: t("models.global.retryCustom") },
  ];

  const delayItems = [
    ...RETRY_BASE_DELAY_PRESETS.map((ms) => ({
      value: String(ms),
      label: t("models.global.retrySeconds", { seconds: ms / 1000 }),
    })),
    { value: CUSTOM_OPTION, label: t("models.global.retryCustom") },
  ];

  return (
    <div className="flex flex-col gap-6">
      <SettingGroup title={t("models.global.proxyTitle")}>
        <SettingRow
          title={t("models.global.proxyMode")}
          below={proxySaveError === null ? undefined : <RowError>{proxySaveError}</RowError>}
        >
          <ToggleGroup
            variant="outline"
            spacing={0}
            aria-label={t("models.global.proxyMode")}
            disabled={!connected}
            value={[activeProxyMode]}
            onValueChange={(value) => {
              const next = PROXY_MODES.find((item) => item === value[0]);
              if (next !== undefined && next !== activeProxyMode) runProxy(onSetProxyMode(next));
            }}
          >
            {PROXY_MODES.map((mode) => (
              <ToggleGroupItem key={mode} value={mode}>
                {t(`models.global.proxyMode.${mode}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>

        {activeProxyMode === "custom" ? (
          <SettingRow
            title={t("models.global.proxyUrl")}
            below={proxyUrlError === null ? undefined : <RowError>{proxyUrlError}</RowError>}
          >
            <Input
              className="w-full max-w-full font-mono text-code sm:w-64"
              aria-label={t("models.global.proxyUrl")}
              value={draftProxyUrl}
              placeholder={t("models.global.proxyUrlPlaceholder")}
              disabled={!connected}
              spellCheck={false}
              aria-invalid={proxyUrlError !== null}
              onChange={(event) => {
                setDraftProxyUrl(event.target.value);
                if (proxyUrlError !== null) setProxyUrlError(null);
              }}
              onBlur={commitProxyUrl}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") commitProxyUrl();
              }}
            />
          </SettingRow>
        ) : null}

        {activeProxyMode !== "direct" ? (
          <SettingRow title={t("models.global.noProxy")}>
            <Input
              className="w-full max-w-full font-mono text-code sm:w-64"
              aria-label={t("models.global.noProxy")}
              value={draftNoProxy}
              placeholder={t("models.global.noProxyPlaceholder")}
              disabled={!connected}
              spellCheck={false}
              onChange={(event) => setDraftNoProxy(event.target.value)}
              onBlur={commitNoProxy}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") commitNoProxy();
              }}
            />
          </SettingRow>
        ) : null}
      </SettingGroup>

      <SettingGroup title={t("models.global.retryTitle")}>
        <SettingRow
          title={t("models.global.retryMaxAttempts")}
          below={
            attemptsError !== null ? (
              <RowError>{attemptsError}</RowError>
            ) : retrySaveError !== null ? (
              <RowError>{retrySaveError}</RowError>
            ) : undefined
          }
        >
          <div className="flex items-center gap-2">
            <Select
              items={attemptItems}
              value={attemptsSelectValue}
              disabled={!connected}
              onValueChange={(value) => {
                if (value === CUSTOM_OPTION) {
                  setCustomAttemptsOpen(true);
                  setDraftAttempts(String(activeAttempts));
                  setAttemptsError(null);
                  requestAnimationFrame(() => {
                    attemptsInputRef.current?.focus();
                    attemptsInputRef.current?.select();
                  });
                  return;
                }
                const next = Number(value);
                if (Number.isInteger(next) && next >= 0 && next <= 100) {
                  setCustomAttemptsOpen(false);
                  setAttemptsError(null);
                  setDraftAttempts(String(next));
                  if (next !== activeAttempts) runRetry(onSetRetryMaxAttempts(next));
                }
              }}
            >
              <SelectTrigger aria-label={t("models.global.retryMaxAttempts")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false}>
                {attemptItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {attemptsSelectValue === CUSTOM_OPTION ? (
              <InputGroup className="w-24">
                <InputGroupInput
                  ref={attemptsInputRef}
                  inputMode="numeric"
                  className="font-mono text-code tabular-nums"
                  aria-label={t("models.global.retryMaxAttempts")}
                  aria-invalid={attemptsError !== null}
                  disabled={!connected}
                  value={draftAttempts}
                  onChange={(event) => {
                    setDraftAttempts(event.target.value);
                    if (attemptsError !== null) setAttemptsError(null);
                  }}
                  onBlur={commitAttempts}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === "Enter") {
                      commitAttempts();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      setDraftAttempts(String(activeAttempts));
                      setAttemptsError(null);
                      if (isPresetAttempts(activeAttempts)) setCustomAttemptsOpen(false);
                      event.currentTarget.blur();
                    }
                  }}
                />
                <InputGroupAddon
                  align="inline-end"
                  onMouseDown={(event) => {
                    const input = attemptsInputRef.current;
                    if (input === null || input.disabled) return;
                    event.preventDefault();
                    input.focus();
                    const end = input.value.length;
                    input.setSelectionRange(end, end);
                  }}
                >
                  <InputGroupText>{t("models.global.retryAttemptsUnit")}</InputGroupText>
                </InputGroupAddon>
              </InputGroup>
            ) : null}
          </div>
        </SettingRow>

        {activeAttempts > 0 ? (
          <>
            <SettingRow title={t("models.global.retryStrategy")}>
              <ToggleGroup
                variant="outline"
                spacing={0}
                aria-label={t("models.global.retryStrategy")}
                disabled={!connected}
                value={[activeStrategy]}
                onValueChange={(value) => {
                  const next = RETRY_STRATEGIES.find((item) => item === value[0]);
                  if (next !== undefined && next !== activeStrategy) runRetry(onSetRetryStrategy(next));
                }}
              >
                {RETRY_STRATEGIES.map((strategy) => (
                  <ToggleGroupItem key={strategy} value={strategy}>
                    {t(`models.global.retryStrategy.${strategy}`)}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </SettingRow>

            <SettingRow
              title={t("models.global.retryBaseDelay")}
              below={delayError === null ? undefined : <RowError>{delayError}</RowError>}
            >
              <div className="flex items-center gap-2">
                <Select
                  items={delayItems}
                  value={delaySelectValue}
                  disabled={!connected}
                  onValueChange={(value) => {
                    if (value === CUSTOM_OPTION) {
                      setCustomDelayOpen(true);
                      setDraftDelay(formatDelaySeconds(activeDelay));
                      setDelayError(null);
                      requestAnimationFrame(() => {
                        delayInputRef.current?.focus();
                        delayInputRef.current?.select();
                      });
                      return;
                    }
                    const next = Number(value);
                    if (Number.isInteger(next) && next >= 100 && next <= 300_000) {
                      setCustomDelayOpen(false);
                      setDelayError(null);
                      setDraftDelay(formatDelaySeconds(next));
                      if (next !== activeDelay) runRetry(onSetRetryBaseDelayMs(next));
                    }
                  }}
                >
                  <SelectTrigger aria-label={t("models.global.retryBaseDelay")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="end" alignItemWithTrigger={false}>
                    {delayItems.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                {delaySelectValue === CUSTOM_OPTION ? (
                  <InputGroup className="w-24">
                    <InputGroupInput
                      ref={delayInputRef}
                      inputMode="decimal"
                      className="font-mono text-code tabular-nums"
                      aria-label={t("models.global.retryBaseDelay")}
                      aria-invalid={delayError !== null}
                      disabled={!connected}
                      value={draftDelay}
                      onChange={(event) => {
                        setDraftDelay(event.target.value);
                        if (delayError !== null) setDelayError(null);
                      }}
                      onBlur={commitDelay}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.key === "Enter") {
                          commitDelay();
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setDraftDelay(formatDelaySeconds(activeDelay));
                          setDelayError(null);
                          if (isPresetDelay(activeDelay)) setCustomDelayOpen(false);
                          event.currentTarget.blur();
                        }
                      }}
                    />
                    <InputGroupAddon
                      align="inline-end"
                      onMouseDown={(event) => {
                        const input = delayInputRef.current;
                        if (input === null || input.disabled) return;
                        event.preventDefault();
                        input.focus();
                        const end = input.value.length;
                        input.setSelectionRange(end, end);
                      }}
                    >
                      <InputGroupText>{t("models.global.retrySecondsUnit")}</InputGroupText>
                    </InputGroupAddon>
                  </InputGroup>
                ) : null}
              </div>
            </SettingRow>
          </>
        ) : null}
      </SettingGroup>
    </div>
  );
}
