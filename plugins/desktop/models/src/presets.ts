// First-party official provider presets offered when creating a new model provider.

import type { ModelProtocol } from "@sokami/host-models/protocol";

export type ProviderPresetId = "openai" | "anthropic" | "gemini" | "deepseek" | "ollama" | "custom";

export interface ProviderPreset {
  readonly id: ProviderPresetId;
  /** Non-null fills the provider name; `null` leaves the protocol default name. */
  readonly name: string | null;
  readonly protocol: ModelProtocol;
  readonly baseUrl: string;
}

/** Curated official presets + custom compatible provider. */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { id: "openai", name: "OpenAI", protocol: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  { id: "anthropic", name: "Anthropic", protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  {
    id: "gemini",
    name: "Google Gemini",
    protocol: "google-generative-ai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  },
  { id: "deepseek", name: "DeepSeek", protocol: "openai-completions", baseUrl: "https://api.deepseek.com/v1" },
  { id: "ollama", name: "Ollama", protocol: "openai-completions", baseUrl: "http://localhost:11434/v1" },
  { id: "custom", name: null, protocol: "openai-completions", baseUrl: "" },
] as const;

/** Detects which preset matches a form's current protocol and base URL, or `"custom"`. */
export function matchPreset(protocol: ModelProtocol, baseUrl: string): ProviderPresetId {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  for (const preset of PROVIDER_PRESETS) {
    if (preset.id === "custom") continue;
    if (preset.protocol === protocol && preset.baseUrl === trimmed) return preset.id;
  }
  return "custom";
}
