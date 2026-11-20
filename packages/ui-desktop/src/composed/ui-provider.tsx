// UiProvider: the interface context at the top of every React root (icon stroke, tooltip delay, Details labels).

import { TooltipProvider } from "@sokami/ui-desktop/components/tooltip";
import { LucideProvider } from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";

/** The four fixed words `Details` shows; the mounting side takes them from its own dictionary. */
export interface UiLabels {
  details: string;
  copy: string;
  copied: string;
  copyFailed: string;
}

export interface UiProviderProps {
  labels: UiLabels;
  children: ReactNode;
}

const ICON_STROKE_WIDTH = 1.5;
const TOOLTIP_DELAY_MS = 500;

const UiLabelsContext = createContext<UiLabels | null>(null);

/** Wraps a React root. Only the renderer entry and the `shell` root component mount it. */
export function UiProvider({ labels, children }: UiProviderProps) {
  return (
    <UiLabelsContext value={labels}>
      <LucideProvider strokeWidth={ICON_STROKE_WIDTH}>
        <TooltipProvider delay={TOOLTIP_DELAY_MS}>{children}</TooltipProvider>
      </LucideProvider>
    </UiLabelsContext>
  );
}

/** Returns the labels of the surrounding `UiProvider`; `component` names the caller in the error. */
export function useUiLabels(component: string): UiLabels {
  const labels = useContext(UiLabelsContext);
  if (labels === null) {
    throw new Error(`${component} must be rendered inside UiProvider`);
  }
  return labels;
}
