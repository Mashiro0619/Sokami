// SessionsService: ctx.sessions. The client model as a Cordis service.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { ForkCut, Item, SessionSummary } from "@sokami/host-sessions/protocol";
import type { RpcError } from "@sokami/rpc";
import type { Source } from "@sokami/store";
import type { ForkDecision } from "./fork-workspaces.ts";
import type { SessionsModel } from "./model.ts";
import type {
  CurrentState,
  HistoryAction,
  ListState,
  ListStatus,
  PaneId,
  PanesState,
  SessionMetaPatch,
  SessionsClient,
  SessionView,
  Target,
  WorkbenchViewMode,
} from "./types.ts";

/** `ctx.sessions`. */
export class SessionsService extends Service implements SessionsClient {
  readonly listSource: Source<readonly SessionSummary[]>;
  readonly listStateSource: Source<ListState>;
  readonly currentSource: Source<CurrentState>;
  readonly panesSource: Source<PanesState>;
  readonly viewModeSource: Source<WorkbenchViewMode>;
  private readonly model: SessionsModel;

  private readonly chooseForkWorkspace: (source: SessionId) => Promise<ForkDecision>;
  constructor(ctx: Context, model: SessionsModel, chooseForkWorkspace: (source: SessionId) => Promise<ForkDecision>) {
    super(ctx, "sessions");
    this.chooseForkWorkspace = chooseForkWorkspace;
    this.model = model;
    this.listSource = model.listSource;
    this.listStateSource = model.listStateSource;
    this.currentSource = model.currentSource;
    this.panesSource = model.panesSource;
    this.viewModeSource = model.viewModeSource;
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

  markRead(sessionId: SessionId): void {
    this.model.markRead(sessionId);
  }

  markAllRead(): void {
    this.model.markAllRead();
  }

  openInSplit(sessionId: SessionId): void {
    this.model.openInSplit(sessionId);
  }

  closeSplit(): void {
    this.model.closeSplit();
  }

  focusPane(pane: PaneId): void {
    this.model.focusPane(pane);
  }

  setViewMode(mode: WorkbenchViewMode): void {
    this.model.setViewMode(mode);
  }

  setAsideSession(sessionId: SessionId | null): void {
    this.model.setAsideSession(sessionId);
  }

  registerSubagentViewer(openSubagent: (sessionId: SessionId, rootSessionId: SessionId) => void): () => void {
    return this.ctx.effect(() => this.model.registerSubagentViewer(openSubagent));
  }

  isSessionVisible(sessionId: SessionId): boolean {
    return this.model.isSessionVisible(sessionId);
  }

  getItem(sessionId: SessionId, id: ItemId): Item | undefined {
    return this.model.getItem(sessionId, id);
  }

  resubscribe(sessionId?: SessionId): void {
    this.model.resubscribe(sessionId);
  }

  readOlder(sessionId: SessionId): void {
    this.model.readOlder(sessionId);
  }

  readWindow(sessionId: SessionId, target: HistoryAction): void {
    this.model.readWindow(sessionId, target);
  }

  readItem(sessionId: SessionId, turnId: TurnId, itemId: ItemId): Promise<void> {
    return this.model.readItem(sessionId, turnId, itemId);
  }

  followOwnTurn(sessionId: SessionId, turnId: TurnId): void {
    this.model.followOwnTurn(sessionId, turnId);
  }

  get replyTiming(): SessionsClient["replyTiming"] {
    return this.model.replyTiming;
  }

  rename(id: SessionId, title: string): Promise<void> {
    return this.model.rename(id, title);
  }

  remove(id: SessionId): Promise<boolean> {
    return this.model.remove(id);
  }

  updateMeta(id: SessionId, patch: SessionMetaPatch): Promise<void> {
    return this.model.updateMeta(id, patch);
  }

  exportMarkdown(
    id: SessionId,
    includeToolOutputs?: boolean,
  ): Promise<{ markdown: string; suggestedFilename: string }> {
    return this.model.exportMarkdown(id, includeToolOutputs);
  }

  async fork(id: SessionId, turnId: TurnId, cut: ForkCut): Promise<SessionId | null> {
    const workspace = await this.chooseForkWorkspace(id);
    return workspace === null ? null : this.model.fork(id, turnId, cut, workspace);
  }

  itemSource(sessionId: SessionId, id: ItemId): Source<Item | undefined> {
    return this.model.itemSource(sessionId, id);
  }
}
