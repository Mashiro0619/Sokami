import { initial } from "./migrations/0001-initial.ts";
import { sessionProtocol } from "./migrations/0002-session-protocol.ts";
import { queuedMessages } from "./migrations/0003-queued-messages.ts";
import { draftAttachments } from "./migrations/0004-draft-attachments.ts";
import { stage3SessionMeta } from "./migrations/0005-stage3-session-meta.ts";
import { queuePaused } from "./migrations/0006-queue-paused.ts";
import { sessionExecutor } from "./migrations/0007-session-executor.ts";
import { worktreeOwnership } from "./migrations/0008-worktree-ownership.ts";
import { draftRevision } from "./migrations/0009-draft-revision.ts";
import { draftQuotes } from "./migrations/0010-draft-quotes.ts";
import { recoveryIndex } from "./migrations/0011-recovery-index.ts";
import { historyPages } from "./migrations/0012-history-pages.ts";
import { queueBlocked } from "./migrations/0013-queue-blocked.ts";
import { sendReceipts } from "./migrations/0014-send-receipts.ts";
import { historyTimeline } from "./migrations/0015-history-timeline.ts";
import { eventOutline } from "./migrations/0016-event-outline.ts";
import { executionStop } from "./migrations/0017-execution-stop.ts";
import { scheduleTimeout } from "./migrations/0018-schedule-timeout.ts";
import { queueActor } from "./migrations/0019-queue-actor.ts";

export const SESSION_MIGRATIONS = [
  initial,
  sessionProtocol,
  queuedMessages,
  draftAttachments,
  stage3SessionMeta,
  queuePaused,
  sessionExecutor,
  worktreeOwnership,
  draftRevision,
  draftQuotes,
  recoveryIndex,
  historyPages,
  queueBlocked,
  sendReceipts,
  historyTimeline,
  eventOutline,
  executionStop,
  scheduleTimeout,
  queueActor,
] as const;
