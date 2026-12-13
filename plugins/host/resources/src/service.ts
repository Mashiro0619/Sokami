// ResourceService: `ctx.resources`, the Host plugin service for content-addressed files, images and tool outputs.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ResourceId, SessionId } from "@sokami/contracts";
import type { ImageVariantLimits, ImageVariantResult, ResourceMeta } from "./protocol.ts";
import type { CreateBufferInput, CreateFileInput, ResourceInput, ResourceStore } from "./store.ts";

/** `ctx.resources`: content-addressed blob storage and image variant caching shared across Host plugins. */
export class ResourceService extends Service {
  private readonly store: ResourceStore;
  private pendingInputs: (() => ReadonlySet<ResourceId>) | undefined;

  /** The owner supplies the exact committed draft/queue snapshot, including rows created before startup. */
  registerPendingInputs(read: () => ReadonlySet<ResourceId>): () => void {
    this.pendingInputs = read;
    return () => {
      if (this.pendingInputs === read) this.pendingInputs = undefined;
    };
  }

  assertAvailable(inputs: readonly ResourceInput[]): void {
    this.store.assertAvailable(inputs);
  }

  constructor(ctx: Context, store: ResourceStore) {
    super(ctx, "resources");
    this.store = store;
  }

  createFromBuffer(input: CreateBufferInput): Promise<ResourceMeta> {
    return this.store.createFromBuffer(input);
  }

  createFromFile(input: CreateFileInput): Promise<ResourceMeta> {
    return this.store.createFromFile(input);
  }

  get(id: ResourceId): ResourceMeta | undefined {
    return this.store.get(id);
  }

  getBlobPath(id: ResourceId): string | undefined {
    return this.store.getBlobPath(id);
  }

  isOwnedBySession(id: ResourceId, sessionId: SessionId): boolean {
    return this.store.isOwnedBySession(id, sessionId);
  }

  isBlobOwnedBySession(filePath: string, sessionId: SessionId): boolean {
    return this.store.isBlobOwnedBySession(filePath, sessionId);
  }

  readBuffer(id: ResourceId): Promise<Buffer> {
    return this.store.readBuffer(id);
  }

  readTextSlice(
    id: ResourceId,
    options?: { offsetBytes?: number; maxBytes?: number },
  ): Promise<{ text: string; totalBytes: number; truncated: boolean }> {
    return this.store.readTextSlice(id, options);
  }

  ensureImageVariant(id: ResourceId, limits: ImageVariantLimits): Promise<ImageVariantResult> {
    return this.store.ensureImageVariant(id, limits);
  }

  imageVariantBytes(id: ResourceId, limits: ImageVariantLimits): number | undefined {
    return this.store.imageVariantBytes(id, limits);
  }

  cloneForSession(ids: readonly ResourceId[], targetSessionId: SessionId): Map<ResourceId, ResourceMeta> {
    return this.store.cloneForSession(ids, targetSessionId);
  }

  attachToSession(inputs: readonly ResourceInput[], sessionId: SessionId): void {
    this.store.attachToSession(inputs, sessionId);
  }

  delete(id: ResourceId): Promise<boolean> {
    if (this.pendingInputs?.().has(id)) return Promise.resolve(false);
    return this.store.delete(id);
  }

  deleteForSession(sessionId: SessionId): Promise<number> {
    return this.store.deleteForSession(sessionId, this.pendingInputs?.());
  }

  gcOrphans(olderThanMs?: number): Promise<{ removedResources: number; removedFiles: number }> {
    return this.store.gcOrphans(olderThanMs, this.pendingInputs?.());
  }
}
