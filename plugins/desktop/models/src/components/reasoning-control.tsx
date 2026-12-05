// The reasoning control of the input area: a button that names the level of the place, and a menu of the levels
// the model supports.

import type { ReasoningLevel } from "@sokami/host-models/protocol";
import { Brain } from "lucide-react";
import type { ControlProps } from "../entries.ts";
import { levelOptions, showsReasoning } from "../picker.ts";
import { RadioOptionControl } from "./radio-option-control.tsx";

/** A level the model no longer supports is shown as recorded, with a warning, until another one is chosen. */
export function ReasoningControl({ target, t, useConnection, useSelection, onSelect, onFocusInput }: ControlProps) {
  const selection = useSelection(target);
  const visible = showsReasoning(selection) && selection.state !== "none" && selection.state !== "model_missing";
  const config = !visible
    ? null
    : (() => {
        const { model, reasoning, supportedProtocols } = selection;
        const unsupported = selection.state === "reasoning_unsupported";
        const levelName = t(`models.reasoning.${reasoning}`);
        return {
          value: reasoning,
          options: levelOptions(model),
          unsupported,
          ariaLabel: t("models.level.label", { level: levelName }),
          buttonLabel: t("models.level.button", { level: levelName }),
          tooltip: unsupported
            ? t("models.level.unsupported", { level: levelName })
            : t("models.level.label", { level: levelName }),
          icon: <Brain aria-hidden="true" className="size-3.5 text-muted-foreground" />,
          menuMinWidthClass: "min-w-36",
          optionLabel: (level: ReasoningLevel) => t(`models.reasoning.${level}`),
          onCommit: (level: ReasoningLevel) => {
            const defaultProtocol =
              model.protocol !== null && supportedProtocols.includes(model.protocol)
                ? model.protocol
                : (supportedProtocols[0] ?? null);
            // Never echo an unsupported protocol back to `session/setModel`; recover to the model's valid default.
            const nextProtocol =
              supportedProtocols.length <= 1
                ? null
                : selection.state === "protocol_unsupported"
                  ? defaultProtocol
                  : selection.protocol;
            return onSelect(target, { modelId: model.id, protocol: nextProtocol, reasoning: level }, "reasoning");
          },
        };
      })();

  return (
    <RadioOptionControl
      target={target}
      t={t}
      useConnection={useConnection}
      onFocusInput={onFocusInput}
      config={config}
    />
  );
}
