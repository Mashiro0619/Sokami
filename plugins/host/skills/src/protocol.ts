// Host `skills` plugin contract: Sokami-managed & project SKILL.md discovery, read-only external discovery & import, RPCs and notifications.
// Types and constants only — zero Node-only globals so Desktop GUI can `import type` safely.

import type { ProjectId } from "@sokami/contracts";

/** Discovery tier of an active skill root (precedence low -> high: bundled < plugin < user < extra < project). */
export type SkillSourceKind = "bundled" | "plugin" | "user" | "extra" | "project";

/** Metadata of one active/project-scoped skill (`SKILL.md`). */
export interface SkillSummary {
  /** Stable identifier (`<source>:<canonicalFilePath>`) used for enable/disable toggles. */
  key: string;
  /** Unique invoking name (also used as `/<name>` and `skill({ name })`). */
  name: string;
  /** Single-line description shown to the model in the skills catalog. */
  description: string;
  /** Optional concise UI subtitle (`metadata.short-description` or `short-description`). */
  shortDescription?: string;
  source: SkillSourceKind;
  /** Human-readable root label (e.g. `Sokami`, `.agents/skills`). */
  sourceLabel: string;
  rootDir: string;
  baseDir: string;
  filePath: string;
  enabled: boolean;
  /** When true, omitted from automatic model catalog; user can still invoke via `/<name>`. */
  disableModelInvocation: boolean;
  /** When false, hidden from user `/` slash completion (default true). */
  userInvocable: boolean;
  /** Optional advisory tool allowlist from frontmatter `allowed-tools`. */
  allowedTools?: string[];
  /** Present when another higher-priority skill with the same `name` overrides this entry. */
  shadowedBy?: string;
  /** False for untrusted project-discovered skills until approved via Trust-by-Digest. */
  trusted?: boolean;
  /** True when the skill lives inside Sokami's own managed `<dataDir>/skills` directory and can be removed directly. */
  managed?: boolean;
}

/** Trust status for project-discovered skills (`.sokami/skills`, `.agents/skills`, `.claude/skills`, `.codex/skills`). */
export interface ProjectSkillsTrustInfo {
  projectId: ProjectId | null;
  trusted: boolean;
  digest: string;
  count: number;
}

/** Full skill payload including Markdown body and companion relative file paths. */
export interface SkillDetail extends SkillSummary {
  body: string;
  files: string[];
}

/** Parse or discovery diagnostic for a malformed `SKILL.md`. */
export interface SkillDiagnostic {
  filePath: string;
  rootDir: string;
  source: SkillSourceKind;
  message: string;
}

/** One scanned active root directory reported to the Settings UI. */
export interface SkillRootInfo {
  dir: string;
  source: SkillSourceKind;
  label: string;
  exists: boolean;
}

/** One external tool skill root scanned read-only for explicit user import (never auto-enabled). */
export interface ExternalSkillRootInfo {
  id: string;
  label: string;
  dir: string;
  exists: boolean;
  skillCount: number;
}

/** One physical external location where an external candidate skill was found. */
export interface ExternalSkillOrigin {
  rootId: string;
  sourceLabel: string;
  baseDir: string;
  filePath: string;
}

/** Status of an external skill candidate relative to Sokami's managed `<dataDir>/skills` directory. */
export type ExternalSkillImportStatus = "not_imported" | "imported" | "update_available";

/** One deduplicated external skill candidate shown for explicit user import into Sokami. */
export interface ExternalSkillCandidate {
  /** Stable identifier (`<name>:<hashPrefix>`). */
  id: string;
  name: string;
  description: string;
  shortDescription?: string;
  /** Primary external directory copied when importing. */
  sourceBaseDir: string;
  filePath: string;
  /** All external roots containing this identical skill (collapsed so synced duplicates render once). */
  origins: ExternalSkillOrigin[];
  companionFileCount: number;
  contentHash: string;
  importStatus: ExternalSkillImportStatus;
}

/** One hit returned from the `skills.sh` online registry via `skills/searchRegistry`. */
export interface RegistrySkillHit {
  name: string;
  /** Canonical install source string (e.g. `owner/repo@skill-name`). */
  source: string;
  match: "exact" | "partial";
  installs?: number;
  url?: string;
}

/** One skill discovered inside a remote source via `skills/resolveRemote`. */
export interface ResolvedRemoteSkill {
  name: string;
  description: string;
}

/** Settings keys owned by `@sokami/host-skills`. */
export const SkillSettingsKey = {
  extraDirs: "skills.extraDirs",
  disabledKeys: "skills.disabledKeys",
  trustedProjectDigests: "skills.trustedProjectDigests",
} as const;
export type SkillSettingsKey = (typeof SkillSettingsKey)[keyof typeof SkillSettingsKey];

/** `code` values of `SokamiError` thrown by `skills`. */
export const SkillErrorCode = {
  notFound: "skills.not_found",
  invalidPath: "skills.invalid_path",
  invalidSource: "skills.invalid_source",
  readFailed: "skills.read_failed",
  untrusted: "skills.untrusted",
} as const;
export type SkillErrorCode = (typeof SkillErrorCode)[keyof typeof SkillErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "skills.extraDirs": string[];
    "skills.disabledKeys": string[];
    "skills.trustedProjectDigests": Record<string, string>;
  }

  interface Methods {
    "skills/list": {
      params: { projectId?: ProjectId | null; cwd?: string };
      result: {
        skills: SkillSummary[];
        diagnostics: SkillDiagnostic[];
        roots: SkillRootInfo[];
        projectTrust?: ProjectSkillsTrustInfo | null;
        externalCandidates: ExternalSkillCandidate[];
        externalRoots: ExternalSkillRootInfo[];
      };
    };
    "skills/get": {
      params: { name: string; key?: string; projectId?: ProjectId | null; cwd?: string };
      result: { skill: SkillDetail };
    };
    "skills/setEnabled": {
      params: { skillKey: string; enabled: boolean };
      result: { ok: true };
    };
    "skills/setExtraDirs": {
      params: { dirs: string[] };
      result: { dirs: string[] };
    };
    "skills/refresh": {
      params: { projectId?: ProjectId | null };
      result: { count: number; externalCount: number };
    };
    "skills/trustProject": {
      params: { projectId: ProjectId; digest: string };
      result: { ok: true };
    };
    "skills/revokeProjectTrust": {
      params: { projectId: ProjectId };
      result: { ok: true };
    };
    "skills/import": {
      params: { sourceDirs: string[]; overwrite?: boolean };
      result: { imported: string[]; skipped: string[] };
    };
    "skills/importLocal": {
      params: { paths: string[]; overwrite?: boolean };
      result: { imported: string[]; skipped: string[] };
    };
    "skills/remove": {
      params: { name: string };
      result: { ok: true };
    };
    "skills/searchRegistry": {
      params: { query: string; owner?: string; limit?: number };
      result: { skills: RegistrySkillHit[] };
    };
    "skills/resolveRemote": {
      params: { source: string; ref?: string };
      result: { source: string; url: string; skills: ResolvedRemoteSkill[] };
    };
    "skills/installRemote": {
      params: { source: string; skills?: string[]; ref?: string; overwrite?: boolean };
      result: {
        imported: string[];
        skipped: string[];
        failed: Array<{ name: string; reason: string }>;
      };
    };
  }

  interface Notifications {
    "skills/updated": { revision: number };
  }
}
