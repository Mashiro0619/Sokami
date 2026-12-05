// The protocol control of the input area: shown only when the current model supports 2+ protocols
// (or when a session records a protocol that was later unchecked on the model).

import type { ModelProtocol } from "@sokami/host-models/protocol";
import { Waypoints } from "lucide-react";
import type { ControlProps } from "../entries.ts";
import { levelFor, showsProtocol } from "../picker.ts";
import { RadioOptionControl } from "./radio-option-control.tsx";

/** Hidden for single-protocol models so the input bar stays uncluttered. */
export function ProtocolControl({ target, t, useConnection, useSelection, onSelect, onFocusInput }: ControlProps) {
  const selection = useSelection(target);
  const visible = showsProtocol(selection) && selection.state !== "none" && selection.state !== "model_missing";
  const config = !visible
    ? null
    : (() => {
        const { model, protocol, supportedProtocols, reasoning } = selection;
        const unsupported = selection.state === "protocol_unsupported";
        const fullName = t(`models.protocol.${protocol}`);
        return {
          value: protocol,
          options: supportedProtocols,
          unsupported,
          ariaLabel: t("models.protocolControl.label", { protocol: fullName }),
          buttonLabel: t(`models.protocol.short.${protocol}`),
          tooltip: unsupported
            ? t("models.protocolControl.unsupported", { protocol: fullName })
            : t("models.protocolControl.label", { protocol: fullName }),
          icon: <Waypoints aria-hidden="true" className="size-3.5 text-muted-foreground" />,
          menuMinWidthClass: "min-w-44",
          optionLabel: (item: ModelProtocol) => t(`models.protocol.${item}`),
          onCommit: (next: ModelProtocol) =>
            onSelect(
              target,
              {
                modelId: model.id,
                protocol: supportedProtocols.length > 1 ? next : null,
                // Clamp unsupported reasoning to `off` so recovering protocol never deadlocks.
                reasoning: levelFor(model, reasoning),
              },
              "protocol",
            ),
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
