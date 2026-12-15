// SQLite storage for paired remote devices. Stores ONLY SHA-256 hex token hashes — never plaintext tokens.

import { newId, type RemoteDeviceId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { type RemoteDevice, RemoteLimits } from "./protocol.ts";
import { timingSafeHexEqual } from "./security.ts";

/** Default idle inactivity expiration for paired device tokens (90 days; F-P1-06). */
export const DEFAULT_TOKEN_IDLE_TTL_MS = RemoteLimits.tokenIdleTtlDays * 24 * 60 * 60 * 1000;

interface DeviceRow {
  readonly id: string;
  readonly name: string;
  readonly token_hash: string;
  readonly created_at: number;
  readonly last_seen_at: number | null;
  readonly last_ip: string | null;
  readonly revoked_at: number | null;
}

export interface RemoteDeviceStore {
  create(input: { readonly name: string; readonly tokenHash: string; readonly ip: string }): RemoteDevice;
  findActiveByTokenHash(tokenHash: string): RemoteDevice | null;
  findActiveById(id: RemoteDeviceId): RemoteDevice | null;
  getById(id: RemoteDeviceId): RemoteDevice | null;
  list(includeRevoked: boolean): RemoteDevice[];
  countActive(): number;
  touchLastSeen(id: RemoteDeviceId, ip: string): void;
  revoke(id: RemoteDeviceId): RemoteDevice | null;
  revokeAll(): RemoteDeviceId[];
}

function toDevice(row: DeviceRow): RemoteDevice {
  return {
    id: row.id as RemoteDeviceId,
    name: row.name,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    lastIp: row.last_ip,
    activeConnections: 0,
    revokedAt: row.revoked_at,
  };
}

function isRowIdleExpired(row: DeviceRow, currentMs: number, idleTtlMs: number): boolean {
  if (idleTtlMs <= 0) return false;
  const anchor = row.last_seen_at ?? row.created_at;
  return currentMs - anchor > idleTtlMs;
}

export function createRemoteDeviceStore(
  storage: StorageService,
  now: () => number = Date.now,
  tokenIdleTtlMs: number = DEFAULT_TOKEN_IDLE_TTL_MS,
): RemoteDeviceStore {
  const db = storage;

  const insertStmt = db.prepare(
    `INSERT INTO remote_device (id, name, token_hash, created_at, last_seen_at, last_ip, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  );
  const selectByHashStmt = db.prepare(
    `SELECT id, name, token_hash, created_at, last_seen_at, last_ip, revoked_at
     FROM remote_device
     WHERE token_hash = ? AND revoked_at IS NULL`,
  );
  const selectByIdStmt = db.prepare(
    `SELECT id, name, token_hash, created_at, last_seen_at, last_ip, revoked_at
     FROM remote_device
     WHERE id = ?`,
  );
  const listActiveStmt = db.prepare(
    `SELECT id, name, token_hash, created_at, last_seen_at, last_ip, revoked_at
     FROM remote_device
     WHERE revoked_at IS NULL
     ORDER BY created_at DESC`,
  );
  const listAllStmt = db.prepare(
    `SELECT id, name, token_hash, created_at, last_seen_at, last_ip, revoked_at
     FROM remote_device
     ORDER BY (revoked_at IS NOT NULL) ASC, created_at DESC`,
  );
  const countActiveStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM remote_device WHERE revoked_at IS NULL`);
  const touchStmt = db.prepare(
    `UPDATE remote_device SET last_seen_at = ?, last_ip = ? WHERE id = ? AND revoked_at IS NULL`,
  );
  const revokeStmt = db.prepare(`UPDATE remote_device SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`);
  const selectActiveIdsStmt = db.prepare(`SELECT id FROM remote_device WHERE revoked_at IS NULL`);
  const revokeAllStmt = db.prepare(`UPDATE remote_device SET revoked_at = ? WHERE revoked_at IS NULL`);

  return {
    create({ name, tokenHash, ip }) {
      const ts = now();
      const id = newId("rdv", ts);
      insertStmt.run(id, name, tokenHash, ts, ts, ip);
      return {
        id,
        name,
        createdAt: ts,
        lastSeenAt: ts,
        lastIp: ip,
        activeConnections: 0,
        revokedAt: null,
      };
    },

    findActiveByTokenHash(tokenHash) {
      const row = selectByHashStmt.get(tokenHash) as DeviceRow | undefined;
      if (row === undefined) return null;
      if (!timingSafeHexEqual(row.token_hash, tokenHash)) return null;
      if (isRowIdleExpired(row, now(), tokenIdleTtlMs)) return null;
      return toDevice(row);
    },

    findActiveById(id) {
      const row = selectByIdStmt.get(id) as DeviceRow | undefined;
      if (row === undefined || row.revoked_at !== null) return null;
      if (isRowIdleExpired(row, now(), tokenIdleTtlMs)) return null;
      return toDevice(row);
    },

    getById(id) {
      const row = selectByIdStmt.get(id) as DeviceRow | undefined;
      return row === undefined ? null : toDevice(row);
    },

    list(includeRevoked) {
      const rows = (includeRevoked ? listAllStmt.all() : listActiveStmt.all()) as unknown as DeviceRow[];
      return rows.map(toDevice);
    },

    countActive() {
      const row = countActiveStmt.get() as { cnt: number } | undefined;
      return row?.cnt ?? 0;
    },

    touchLastSeen(id, ip) {
      touchStmt.run(now(), ip, id);
    },

    revoke(id) {
      const existing = selectByIdStmt.get(id) as DeviceRow | undefined;
      if (existing === undefined) return null;
      if (existing.revoked_at === null) {
        revokeStmt.run(now(), id);
      }
      const updated = selectByIdStmt.get(id) as DeviceRow | undefined;
      return updated === undefined ? null : toDevice(updated);
    },

    revokeAll() {
      return storage.transaction(() => {
        const rows = selectActiveIdsStmt.all() as unknown as { id: string }[];
        if (rows.length === 0) return [];
        revokeAllStmt.run(now());
        return rows.map((r) => r.id as RemoteDeviceId);
      });
    },
  };
}
