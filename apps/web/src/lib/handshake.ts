import { businessCode } from "@sokami/rpc";

export type AuthFailureReason = "revoked" | "unauthorized" | "origin" | "version_mismatch" | "forbidden";

/** Classifies permanent `initialize` handshake failures that must stop reconnecting immediately (F-P1-08). */
export function classifyTerminalHandshakeError(error: unknown): AuthFailureReason | null {
  const code = businessCode(error);
  if (code === "protocol.version_mismatch") return "version_mismatch";
  if (code === "protocol.forbidden") return "forbidden";
  return null;
}
