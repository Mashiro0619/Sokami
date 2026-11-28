// Deterministic geometric identity orb for subagents across conversation timeline rows and status bars.
// Uses only `@sokami/ui-desktop` semantic `--agent-1`..`--agent-6` color tokens (zero hardcoded colors).

import { cn } from "../lib/utils.ts";

const AGENT_TONE_CLASSES = [
  "text-agent-1",
  "text-agent-2",
  "text-agent-3",
  "text-agent-4",
  "text-agent-5",
  "text-agent-6",
] as const;

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Stable palette index (`0..5`) derived from a subagent's session ID or role. */
export function subagentToneIndex(seed: string): number {
  return hashSeed(seed || "worker") % AGENT_TONE_CLASSES.length;
}

export interface SubagentOrbProps {
  /** Deterministic seed (prefer `agentSessionId`, fall back to `role`). */
  seed: string;
  className?: string;
}

/** Compact geometric avatar glyph identifying an individual subagent across collaboration events. */
export function SubagentOrb({ seed, className }: SubagentOrbProps) {
  const hash = hashSeed(seed || "worker");
  const toneClass = AGENT_TONE_CLASSES[hash % AGENT_TONE_CLASSES.length] ?? AGENT_TONE_CLASSES[0];
  const variant = (hash >>> 3) % 4;

  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      data-slot="subagent-orb"
      className={cn("size-4 shrink-0", toneClass, className)}
    >
      {variant === 0 ? (
        <>
          <circle cx="8" cy="8" r="6.5" fill="currentColor" fillOpacity="0.2" />
          <polygon
            points="8,3 12.3,5.5 12.3,10.5 8,13 3.7,10.5 3.7,5.5"
            stroke="currentColor"
            strokeWidth="1.4"
            fill="currentColor"
            fillOpacity="0.35"
          />
          <circle cx="8" cy="8" r="1.8" fill="currentColor" />
        </>
      ) : variant === 1 ? (
        <>
          <circle cx="8" cy="8" r="6.5" fill="currentColor" fillOpacity="0.2" />
          <circle cx="8" cy="8" r="4.6" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="8" cy="8" r="2.2" fill="currentColor" />
        </>
      ) : variant === 2 ? (
        <>
          <path
            d="M8 2.2C9.5 4.2 11.8 6.5 13.8 8C11.8 9.5 9.5 11.8 8 13.8C6.5 11.8 4.2 9.5 2.2 8C4.2 6.5 6.5 4.2 8 2.2Z"
            fill="currentColor"
            fillOpacity="0.35"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="2" fill="currentColor" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="6.5" fill="currentColor" fillOpacity="0.2" />
          <path
            d="M8 3.2A4.8 4.8 0 0 1 12.8 8M8 12.8A4.8 4.8 0 0 1 3.2 8"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <circle cx="8" cy="8" r="2.3" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
