// Per-window document owner. Keep CodeMirror's immutable tree across view destruction and save round trips.

import { Text } from "@codemirror/state";
import type { ProjectId, SessionId, WorktreeId } from "@sokami/contracts";
import type { DocumentCloseReply, DocumentCloseRequest } from "@sokami/desktop-native/bridge";
import type {
  DocumentFormat,
  DocumentVersion,
  WorkspaceReadFileResult,
  WorkspaceWriteFileResult,
} from "@sokami/host-workspace/protocol";

export interface FileIdentity {
  readonly projectId: ProjectId | null;
  readonly sessionId?: SessionId;
  readonly worktreeId?: WorktreeId;
  readonly relPath: string;
}
export interface DocumentWrite extends FileIdentity {
  readonly expectedPath: string;
  readonly content: string;
  readonly format: DocumentFormat;
  readonly version: DocumentVersion;
}
export type SaveConflict = Extract<WorkspaceWriteFileResult, { ok: false }>;
type TextFile = Extract<WorkspaceReadFileResult, { kind: "text" }>;

export class WorkingCopy {
  readonly id = Symbol();
  readonly target: FileIdentity;
  readonly key: string;
  readonly path: string;
  format: DocumentFormat;
  version: DocumentVersion;
  saved: Text;
  doc: Text;
  revision = 0;
  mtimeMs: number | undefined;
  private needsConfirmation = false;
  restore(content: string, mtimeMs?: number) {
    this.mtimeMs = mtimeMs;
    this.doc = Text.of(content.split("\n"));
    this.needsConfirmation = true;
    this.revision++;
    this.publish();
  }
  merge(content: string) {
    if (!this.conflict || this.saving) return;
    // Even a merge back to the original base must survive closing: the file on disk is different.
    this.needsConfirmation = true;
    this.edit(Text.of(content.split("\n")));
  }
  saving: Promise<boolean> | null = null;
  conflict: SaveConflict | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly changed: (copy: WorkingCopy) => void;
  private generation = 0;

  constructor(key: string, target: FileIdentity, file: TextFile, changed: (copy: WorkingCopy) => void) {
    this.key = key;
    this.target = target;
    this.path = file.path;
    this.mtimeMs = file.mtimeMs;
    this.saved = Text.of(file.text.split("\n"));
    this.doc = this.saved;
    this.format = { bom: file.bom, lineEnding: file.lineEnding };
    this.version = { kind: "file", hash: file.hash };
    this.changed = changed;
  }
  get dirty(): boolean {
    // Undo while a save is pending can make the old base dirty again once the save completes.
    return this.needsConfirmation || this.saving !== null || !this.doc.eq(this.saved);
  }
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };
  snapshot = () => this.generation;

  private publish(render = true) {
    this.changed(this);
    if (!render) return;
    this.generation++;
    for (const notify of this.listeners) notify();
  }
  edit(doc: Text) {
    if (doc.eq(this.doc)) return;
    const wasDirty = this.dirty;
    this.doc = doc;
    this.revision++;
    this.publish(wasDirty !== this.dirty);
  }
  discard() {
    if (this.saving !== null) return false;
    this.doc = this.saved;
    this.needsConfirmation = false;
    this.revision++;
    this.conflict = null;
    this.publish();
    return true;
  }
  prepareRecreation() {
    this.conflict = {
      ok: false,
      conflict: true,
      diskVersion: { kind: "missing" },
      path: this.path,
      relPath: this.target.relPath,
      diskContent: "",
      diskMtimeMs: 0,
      format: this.format,
    };
    this.publish();
  }
  dismissConflict() {
    this.conflict = null;
    this.publish();
  }
  save(
    write: (request: DocumentWrite) => Promise<WorkspaceWriteFileResult>,
    confirmed?: SaveConflict,
  ): Promise<boolean> {
    if (this.saving !== null) return this.saving;
    if (!this.dirty && !confirmed) return Promise.resolve(true);
    const submitted = this.doc;
    const revision = this.revision;
    const format = confirmed?.format ?? this.format;
    const request = {
      ...this.target,
      expectedPath: this.path,
      content: submitted.toString(),
      version: confirmed?.diskVersion ?? this.version,
      format,
    };
    this.saving = Promise.resolve()
      .then(() => write(request))
      .then((result) => {
        if (!result.ok) {
          this.conflict = result;
          return false;
        }
        this.conflict = null;
        this.version = { kind: "file", hash: result.hash };
        this.mtimeMs = result.mtimeMs;
        this.format = format;
        this.saved = submitted;
        this.needsConfirmation = false;
        return this.revision === revision;
      })
      .finally(() => {
        this.saving = null;
        this.publish();
      });
    this.publish();
    return this.saving;
  }
  exportText() {
    const content = this.doc.toString();
    return (
      (this.format.bom ? "\ufeff" : "") +
      (this.format.lineEnding === "crlf" ? content.replaceAll("\n", "\r\n") : content)
    );
  }
}

export class WorkingCopies {
  private inspected: { ticket: string; versions: Map<symbol, number> } | null = null;
  private readonly unsaved = new Map<string, WorkingCopy>();
  private readonly changed: (copy: WorkingCopy) => void;
  constructor(changed: (copy: WorkingCopy) => void) {
    this.changed = changed;
  }
  open(key: string, target: FileIdentity, file: TextFile) {
    return (
      this.unsaved.get(key) ??
      new WorkingCopy(key, target, file, (copy) => {
        if (copy.dirty) this.unsaved.set(key, copy);
        else if (this.unsaved.get(key) === copy) this.unsaved.delete(key);
        this.changed(copy);
      })
    );
  }
  get(key: string) {
    return this.unsaved.get(key);
  }
  get dirty() {
    return this.unsaved.size > 0;
  }
  async close(
    request: DocumentCloseRequest,
    write: (request: DocumentWrite) => Promise<WorkspaceWriteFileResult>,
  ): Promise<DocumentCloseReply> {
    const { id, ticket, action, scope } = request;
    const copies = this.pending(scope);
    if (action === "inspect") {
      this.inspected = { ticket, versions: new Map(copies.map((copy) => [copy.id, copy.revision])) };
      return { id, ok: true, paths: copies.map((copy) => copy.path) };
    }
    const inspected = this.inspected;
    this.inspected = null;
    if (inspected?.ticket !== ticket || copies.some((copy) => inspected.versions.get(copy.id) !== copy.revision))
      return { id, ok: false, paths: [] };
    if (action === "discard") {
      if (copies.some((copy) => copy.saving !== null)) return { id, ok: false, paths: [] };
      for (const copy of copies) copy.discard();
    } else {
      const saves = await Promise.allSettled(copies.map((copy) => copy.save(write)));
      const error = saves.find((save) => save.status === "rejected");
      if (error) throw error.reason;
    }
    const paths = this.pending(scope).map((copy) => copy.path);
    return { id, ok: paths.length === 0, paths };
  }
  pending(scope?: { projectId?: string; sessionId?: string }) {
    return Array.from(this.unsaved.values()).filter(
      ({ target }) =>
        (scope?.projectId === undefined || target.projectId === scope.projectId) &&
        (scope?.sessionId === undefined || target.sessionId === scope.sessionId),
    );
  }
}
