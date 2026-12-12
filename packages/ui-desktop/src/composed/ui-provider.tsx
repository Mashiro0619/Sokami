// UiProvider: the interface context at the top of every React root (icon stroke, tooltip delay, Details labels, artifact stager).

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

/** Optional platform stager serving HTML/SVG artifact documents over an isolated scheme with HTTP CSP headers. */
export type ArtifactStageFn = (request: {
  readonly html: string;
  readonly kind: "html" | "svg";
  readonly allowExternal?: boolean;
}) => Promise<string | null>;

/** Optional platform releaser freeing a staged `sokami-artifact://` entry once its iframe unmounts or reloads. */
export type ArtifactReleaseFn = (url: string) => Promise<boolean>;

export interface UiProviderProps {
  labels: UiLabels;
  stageArtifact?: ArtifactStageFn;
  releaseArtifact?: ArtifactReleaseFn;
  children: ReactNode;
}

const ICON_STROKE_WIDTH = 1.75;
const TOOLTIP_DELAY_MS = 500;

const UiLabelsContext = createContext<UiLabels | null>(null);
const ArtifactStageContext = createContext<ArtifactStageFn | null>(null);
const ArtifactReleaseContext = createContext<ArtifactReleaseFn | null>(null);

/** Wraps a React root. Only the renderer entry and the `shell` root component mount it. */
export function UiProvider({ labels, stageArtifact, releaseArtifact, children }: UiProviderProps) {
  return (
    <UiLabelsContext value={labels}>
      <ArtifactStageContext value={stageArtifact ?? null}>
        <ArtifactReleaseContext value={releaseArtifact ?? null}>
          <LucideProvider strokeWidth={ICON_STROKE_WIDTH}>
            <TooltipProvider delay={TOOLTIP_DELAY_MS}>{children}</TooltipProvider>
          </LucideProvider>
        </ArtifactReleaseContext>
      </ArtifactStageContext>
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

/** Returns the optional host `sokami-artifact://` stager, or `null` outside Electron desktop roots. */
export function useArtifactStage(): ArtifactStageFn | null {
  return useContext(ArtifactStageContext);
}

/** Returns the optional host `sokami-artifact://` releaser, or `null` outside Electron desktop roots. */
export function useArtifactRelease(): ArtifactReleaseFn | null {
  return useContext(ArtifactReleaseContext);
}
