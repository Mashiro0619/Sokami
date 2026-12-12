// Official Sokami Plugin SDK root entry: manifest contracts + Host/Desktop type exports and helpers.

export type SokamiPluginPermission =
  | "filesystem"
  | "shell"
  | "network"
  | "credentials"
  | "sessions"
  | "tools"
  | "storage"
  | "ui";

export interface SokamiManifest {
  readonly manifestVersion: 1;
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly icon?: string;
  readonly permissions?: readonly SokamiPluginPermission[];
  readonly platforms?: readonly string[];
  readonly host?: string;
  readonly desktop?:
    | string
    | {
        readonly entry: string;
        readonly styles?: readonly string[];
        readonly assets?: string;
      };
}

export * from "./desktop.ts";
export * from "./host.ts";
