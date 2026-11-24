// SessionsService: ctx.sessions. The client model as a Cordis service.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { ForkCut, Item, SessionSummary } from "@sokami/host-sessions/protocol";
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import type { SessionsModel } from "./model.ts";
import type { CurrentState, ListState, ListStatus, SessionsClient, SessionView, Target } from "./types.ts";

/** `ctx.sessions`. */
export class SessionsService extends Service implements SessionsClient {
  readonly listSource: Source<readonly SessionSummary[]>;
  readonly listStateSource: Source<ListState>;
  readonly currentSource: Source<CurrentState>;
  private readonly model: SessionsModel;

  constructor(ctx: Context, model: SessionsModel) {
    super(ctx, "sessions");
    this.model = model;
    this.listSource = model.listSource;
    this.listStateSource = model.listStateSource;
    this.currentSource = model.currentSource;
  }

  get listStatus(): ListStatus {
    return this.model.listStateSource.getSnapshot().status;
  }

  get listError(): RpcError | null {
    return this.model.listStateSource.getSnapshot().error;
  }

  get current(): Target | null {
    return this.model.currentSource.getSnapshot().current;
  }

  get view(): SessionView | null {
    return this.model.currentSource.getSnapshot().view;
  }

  list(): readonly SessionSummary[] {
    return this.model.list();
  }

  listByProject(projectId: ProjectId | null): readonly SessionSummary[] {
    return this.model.listByProject(projectId);
  }

  get(id: SessionId): SessionSummary | undefined {
    return this.model.get(id);
  }

  hasUnread(id: SessionId): boolean {
    return this.model.hasUnread(id);
  }

  reload(): Promise<void> {
    return this.model.reload();
  }

  open(sessionId: SessionId): void {
    this.model.open(sessionId);
  }

  openNew(projectId: ProjectId | null): void {
    this.model.openNew(projectId);
  }

  getItem(sessionId: SessionId, id: ItemId): Item | undefined {
    return this.model.getItem(sessionId, id);
  }

  resubscribe(): void {
    this.model.resubscribe();
  }

  rename(id: SessionId, title: string): Promise<void> {
    return this.model.rename(id, title);
  }

  remove(id: SessionId): Promise<void> {
    return this.model.remove(id);
  }

  fork(id: SessionId, turnId: TurnId, cut: ForkCut): Promise<SessionId> {
    return this.model.fork(id, turnId, cut);
  }

  itemSource(sessionId: SessionId, id: ItemId): Source<Item | undefined> {
    return this.model.itemSource(sessionId, id);
  }
}
