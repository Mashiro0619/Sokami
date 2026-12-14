// Gentle Web Audio API chime synthesizer (zero audio file assets required).

export type ChimeKind = "approval" | "completed" | "failed";

const IDLE_SUSPEND_MS = 5_000;

let sharedAudioCtx: AudioContext | null = null;
let idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleSuspendTimer(): void {
  if (idleSuspendTimer !== null) {
    clearTimeout(idleSuspendTimer);
    idleSuspendTimer = null;
  }
}

function scheduleIdleSuspend(ctx: AudioContext): void {
  clearIdleSuspendTimer();
  idleSuspendTimer = setTimeout(() => {
    idleSuspendTimer = null;
    if (sharedAudioCtx === ctx && ctx.state === "running") {
      void ctx.suspend().catch(() => {});
    }
  }, IDLE_SUSPEND_MS);
}

async function getRunningAudioContext(): Promise<AudioContext | null> {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext;
  if (Ctor === undefined) return null;
  clearIdleSuspendTimer();
  if (sharedAudioCtx === null || sharedAudioCtx.state === "closed") {
    sharedAudioCtx = new Ctor();
  }
  if (sharedAudioCtx.state === "suspended") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const resumed = await Promise.race([
        sharedAudioCtx.resume().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 300);
        }),
      ]);
      if (!resumed) return null;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return sharedAudioCtx !== null && sharedAudioCtx.state === "running" ? sharedAudioCtx : null;
}

/** Releases the shared `AudioContext` when the notifications plugin unloads. */
export function disposeAudioContext(): void {
  clearIdleSuspendTimer();
  const ctx = sharedAudioCtx;
  sharedAudioCtx = null;
  if (ctx !== null && ctx.state !== "closed") {
    void ctx.close().catch(() => {});
  }
}

function scheduleTone(
  ctx: AudioContext,
  freq: number,
  startOffsetSec: number,
  durationSec: number,
  gainPeak: number,
): void {
  const now = ctx.currentTime + startOffsetSec;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(freq, now);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.onended = () => {
    try {
      osc.disconnect();
      gain.disconnect();
    } catch {
      // Already disconnected.
    }
  };
  osc.start(now);
  osc.stop(now + durationSec + 0.02);
}

/** Plays a subtle non-intrusive synthesized chime; resolves `true` only when Web Audio actually starts. */
export async function playNotificationChime(kind: ChimeKind): Promise<boolean> {
  try {
    const ctx = await getRunningAudioContext();
    if (ctx === null) return false;
    if (kind === "approval") {
      scheduleTone(ctx, 587.33, 0, 0.18, 0.09); // D5
      scheduleTone(ctx, 880.0, 0.12, 0.24, 0.09); // A5
    } else if (kind === "completed") {
      scheduleTone(ctx, 523.25, 0, 0.16, 0.07); // C5
      scheduleTone(ctx, 783.99, 0.1, 0.22, 0.07); // G5
    } else {
      scheduleTone(ctx, 392.0, 0, 0.18, 0.08); // G4
      scheduleTone(ctx, 311.13, 0.14, 0.25, 0.08); // Eb4
    }
    scheduleIdleSuspend(ctx);
    return true;
  } catch {
    return false;
  }
}
