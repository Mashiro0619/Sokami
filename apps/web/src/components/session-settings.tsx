import type { ModelProtocol } from "@sokami/host-models/protocol";
import type { PermissionCapabilities, PermissionMode } from "@sokami/host-permissions/protocol";
import type { Project } from "@sokami/host-projects/protocol";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@sokami/ui-desktop/components/dialog";
import { Settings2, Shield, X } from "lucide-react";
import { useRef, useState } from "react";
import type { createTranslator, WebMessageKey } from "../i18n.ts";
import { type SessionModel, type SessionModelChoice, switchModel } from "../lib/session-model.ts";

export const PERM_KEYS: Record<PermissionMode, WebMessageKey> = {
  plan: "chat.mode.plan",
  ask: "chat.mode.ask",
  workspace_auto: "chat.mode.workspace_auto",
  auto_review: "chat.mode.auto_review",
  full_access: "chat.mode.full_access",
};

const REASONING_KEYS: Readonly<Record<string, WebMessageKey>> = {
  off: "chat.reasoning.off",
  minimal: "chat.reasoning.minimal",
  low: "chat.reasoning.low",
  medium: "chat.reasoning.medium",
  high: "chat.reasoning.high",
  xhigh: "chat.reasoning.xhigh",
  max: "chat.reasoning.max",
};

const PROTOCOL_NAMES: Record<ModelProtocol, string> = {
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
};

interface SessionSettingsProps {
  t: ReturnType<typeof createTranslator>;
  disabled: boolean;
  models: readonly SessionModel[];
  selection: SessionModelChoice | null;
  permission: PermissionMode | null;
  capabilities: PermissionCapabilities | null | undefined;
  project?: { id: string; projects: readonly Project[]; onChange: (id: string) => void };
  onModel: (choice: SessionModelChoice) => Promise<void>;
  onPermission: (mode: PermissionMode) => Promise<void>;
  retryPermission: () => void;
}

export function SessionSettings({
  t,
  disabled,
  models,
  selection,
  permission,
  capabilities,
  project,
  onModel,
  onPermission,
  retryPermission,
}: SessionSettingsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const active = models.find((m) => m.model.id === selection?.modelId);
  const name = active?.model.name || active?.model.modelId || selection?.modelId || t("newSession.model");
  const modeLabel =
    permission === null
      ? t(capabilities === null ? "chat.permissionRetry" : "chat.modeLoading")
      : t(PERM_KEYS[permission]);
  const blocked = busy || disabled;
  async function change(apply: () => Promise<void>) {
    if (blocked) return;
    setBusy(true);
    setError(null);
    try {
      await apply();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      onOpenChange={(open) => {
        if (open) setError(null);
      }}
    >
      <DialogTrigger
        className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-xl border border-border bg-bg px-3 text-sm text-fg transition-colors hover:bg-surface-2 sm:w-auto sm:max-w-[50%]"
        aria-label={t("chat.settingsLabel", { name, mode: modeLabel })}
      >
        <Settings2 aria-hidden="true" className="size-4 shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate text-left">{name}</span>
        <span
          className={`flex max-w-[65%] shrink-0 items-center gap-1 border-l border-border pl-2 text-xs ${permission === "full_access" ? "text-danger" : "text-muted"}`}
        >
          <Shield aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{modeLabel}</span>
        </span>
      </DialogTrigger>
      <DialogContent
        initialFocus={titleRef}
        className="top-1/2 w-[calc(100%-1.5rem)] max-w-md gap-4 rounded-2xl border border-border bg-surface p-4 text-fg sm:p-5"
      >
        <div className="flex items-center justify-between gap-2">
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-hidden">
            {t("chat.settings")}
          </DialogTitle>
          <DialogClose
            aria-label={t("error.dismiss")}
            className="grid size-10 place-items-center rounded-xl text-muted hover:bg-surface-2"
          >
            <X className="size-4" aria-hidden="true" />
          </DialogClose>
        </div>
        {project && project.projects.length > 0 && (
          <label className="sw-session-field">
            {t("newSession.project")}
            <select disabled={blocked} value={project.id} onChange={(e) => project.onChange(e.target.value)}>
              <option value="">{t("sidebar.noProject")}</option>
              {project.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {models.length > 0 ? (
          <label className="sw-session-field">
            {t("newSession.model")}
            <select
              disabled={blocked}
              value={selection?.modelId ?? ""}
              onChange={(e) => {
                const model = models.find((m) => m.model.id === e.target.value);
                if (model)
                  void change(() =>
                    onModel(switchModel(model, selection?.protocol ?? null, selection?.reasoning ?? "off")),
                  );
              }}
            >
              {!active && (
                <option disabled value={selection?.modelId ?? ""}>
                  {name}
                </option>
              )}
              {models.map(({ model, providerName }) => (
                <option key={model.id} value={model.id}>
                  {model.name || model.modelId} ({providerName})
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p className="text-sm text-muted">{t("newSession.noModels")}</p>
        )}
        {active && selection && (
          <>
            <label className="sw-session-field">
              {t("newSession.protocol")}
              <select
                disabled={blocked || active.protocols.length < 2}
                value={selection.protocol ?? ""}
                onChange={(e) => {
                  const protocol = active.protocols.find((p) => p === e.target.value) ?? null;
                  void change(() => onModel({ ...selection, protocol }));
                }}
              >
                <option value="">
                  {t("newSession.defaultProtocol", { name: PROTOCOL_NAMES[active.defaultProtocol] })}
                </option>
                {active.protocols.map((protocol) => (
                  <option key={protocol} value={protocol}>
                    {PROTOCOL_NAMES[protocol]}
                  </option>
                ))}
              </select>
            </label>
            {active.model.reasoningLevels.length > 0 && (
              <label className="sw-session-field">
                {t("newSession.reasoning")}
                <select
                  disabled={blocked}
                  value={selection.reasoning}
                  onChange={(e) => {
                    const reasoning = active.model.reasoningLevels.find((l) => l === e.target.value) ?? "off";
                    void change(() => onModel({ ...selection, reasoning }));
                  }}
                >
                  <option value="off">{t("chat.reasoning.off")}</option>
                  {active.model.reasoningLevels.map((l) => (
                    <option key={l} value={l}>
                      {REASONING_KEYS[l] !== undefined ? t(REASONING_KEYS[l]) : l}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
        <label className="sw-session-field">
          {t("chat.permissionMode")}
          <select
            disabled={blocked || !capabilities}
            value={permission ?? ""}
            onChange={(e) => {
              const next = capabilities?.allowedModes.find((value) => value === e.target.value);
              if (next && next !== permission) void change(() => onPermission(next));
            }}
          >
            {permission === null && (
              <option value="" disabled>
                {modeLabel}
              </option>
            )}
            {permission && !capabilities?.allowedModes.includes(permission) && (
              <option value={permission} disabled>
                {modeLabel}
              </option>
            )}
            {capabilities?.allowedModes.map((m) => (
              <option key={m} value={m}>
                {t(PERM_KEYS[m])}
              </option>
            ))}
          </select>
        </label>
        {capabilities?.ceiling && (
          <p className="text-sm text-muted">
            {t("chat.permissionCeiling", { mode: t(PERM_KEYS[capabilities.ceiling]) })}
          </p>
        )}
        {capabilities === null && (
          <button
            type="button"
            disabled={blocked}
            onClick={retryPermission}
            className="min-h-11 rounded-xl border border-border text-sm text-danger"
          >
            {t("chat.permissionRetry")}
          </button>
        )}
        {error && (
          <p role="alert" className="break-words text-sm text-danger">
            {error}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
