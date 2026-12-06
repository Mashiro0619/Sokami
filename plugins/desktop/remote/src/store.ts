// Reactive view state for the Remote Access settings page.

import type { RemoteDevice, RemotePairingCodeResult, RemoteStatus } from "@sokami/host-remote/protocol";
import { createStore, type Source } from "@sokami/store";

export interface RemoteViewState {
  readonly status: RemoteStatus | null;
  readonly devices: readonly RemoteDevice[];
  readonly devicesLoaded: boolean;
  readonly includeRevoked: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** Plaintext code retained in memory only while the exact issued code stays active. */
  readonly issuedCode: RemotePairingCodeResult | null;
}

export interface RemoteViewStore {
  readonly source: Source<RemoteViewState>;
  get(): RemoteViewState;
  setLoading(loading: boolean): void;
  setError(error: string | null): void;
  setSnapshot(status: RemoteStatus, devices: readonly RemoteDevice[]): void;
  setStatus(status: RemoteStatus): void;
  setDevices(devices: readonly RemoteDevice[]): void;
  setIncludeRevoked(includeRevoked: boolean): void;
  setIssuedCode(code: RemotePairingCodeResult | null): void;
  clearExpiredCode(nowMs: number): void;
  reset(): void;
}

const INITIAL: RemoteViewState = {
  status: null,
  devices: [],
  devicesLoaded: false,
  includeRevoked: false,
  loading: false,
  error: null,
  issuedCode: null,
};

function matchesActiveCode(issued: RemotePairingCodeResult | null, status: RemoteStatus): boolean {
  if (issued === null || status.activePairingCode === null) return false;
  if (issued.expiresAt !== status.activePairingCode.expiresAt) return false;
  const cleaned = issued.code.replace(/[\s-]+/g, "").toUpperCase();
  const expectedHint = `${cleaned.slice(0, 1)}•••-••••`;
  return status.activePairingCode.hint === expectedHint;
}

export function createRemoteViewStore(): RemoteViewStore {
  const store = createStore<RemoteViewState>(INITIAL);
  return {
    source: store,
    get: () => store.getSnapshot(),
    setLoading: (loading) => store.update((prev) => ({ ...prev, loading })),
    setError: (error) => store.update((prev) => ({ ...prev, loading: false, error })),
    setSnapshot: (status, devices) =>
      store.update((prev) => ({
        ...prev,
        status,
        devices,
        devicesLoaded: true,
        loading: false,
        error: null,
        issuedCode: matchesActiveCode(prev.issuedCode, status) ? prev.issuedCode : null,
      })),
    setStatus: (status) =>
      store.update((prev) => ({
        ...prev,
        status,
        // Preserve any prior device-load error until `setSnapshot`/`setDevices` succeeds.
        issuedCode: matchesActiveCode(prev.issuedCode, status) ? prev.issuedCode : null,
      })),
    setDevices: (devices) => store.update((prev) => ({ ...prev, devices, devicesLoaded: true, error: null })),
    setIncludeRevoked: (includeRevoked) => store.update((prev) => ({ ...prev, includeRevoked })),
    setIssuedCode: (issuedCode) =>
      store.update((prev) => {
        if (issuedCode === null) return { ...prev, issuedCode: null };
        const status = prev.status;
        if (status !== null && status.activePairingCode !== null) {
          // Reject stale responses if a different same-or-newer code was already reported via `remote/updated`.
          if (!matchesActiveCode(issuedCode, status) && status.activePairingCode.expiresAt >= issuedCode.expiresAt) {
            return prev;
          }
        }
        return { ...prev, issuedCode };
      }),
    clearExpiredCode: (nowMs) =>
      store.update((prev) => {
        if (prev.issuedCode === null || prev.issuedCode.expiresAt > nowMs) return prev;
        return { ...prev, issuedCode: null };
      }),
    reset: () => store.set(INITIAL),
  };
}
