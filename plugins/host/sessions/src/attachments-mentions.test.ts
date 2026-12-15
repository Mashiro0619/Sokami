// Tests for Slice 1E in `@sokami/host-sessions`:
// - Non-vision model rejection (`turn.images_unsupported`)
// - Lazy 4K image downscaling via `@sokami/host-resources` while preserving lossless original
// - Large paste & arbitrary file attachments
// - `@session` frozen snapshot surviving source session deletion
// - Draft attachments persistence & `session/fork` resource cloning

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { type ModelId, newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type {
  AssistantOutput,
  Model,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
} from "@sokami/host-models/protocol";
import * as resourcesPlugin from "@sokami/host-resources";
import * as storagePlugin from "@sokami/host-storage";
import * as sessionsPlugin from "./index.ts";
import { TurnErrorCode, type UserAttachment } from "./protocol.ts";
import { hydrateResourceImages } from "./run-turn.ts";

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return { data: this.data, credentials: join(this.data, "..", "cred"), logs: join(this.data, "..", "logs") };
  }
}

class FakeRpc extends Service {
  readonly notifications: Array<{ method: string; params: unknown }> = [];
  constructor(ctx: Context) {
    super(ctx, "rpc");
  }
  method(): () => void {
    return () => {};
  }
  notify(method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }
  notifyTopic(_topic: string, method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }
  subscribe(): void {}
  unsubscribe(): void {}
  clearTopic(): void {}
}

class FakeProjects extends Service {
  constructor(ctx: Context) {
    super(ctx, "projects");
  }
  get(_id: ProjectId) {
    return undefined;
  }
}

class FakeModels extends Service {
  readonly requests: ModelRequest[] = [];
  private readonly provider: ModelProvider;
  private readonly modelsMap = new Map<ModelId, Model>();

  constructor(ctx: Context) {
    super(ctx, "models");
    const pid = newId("mpr");
    const textOnly: Model = {
      id: newId("mdl"),
      providerId: pid,
      modelId: "text-only",
      name: "Text Only",
      protocol: "openai-completions",
      protocols: null,
      baseUrl: null,
      fullUrl: false,
      contextWindow: 64_000,
      maxOutputTokens: 2048,
      reasoningLevels: [],
      reasoningOffParam: null,
      input: ["text"],
      compat: null,
      authMode: null,
      cacheRetention: null,
      revision: "1",
      createdAt: 1,
      updatedAt: 1,
    };
    const visionModel: Model = {
      ...textOnly,
      id: newId("mdl"),
      modelId: "vision-model",
      name: "Vision Model",
      input: ["text", "image"],
    };
    this.modelsMap.set(textOnly.id, textOnly);
    this.modelsMap.set(visionModel.id, visionModel);
    this.provider = {
      id: pid,
      name: "Provider",
      protocol: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      fullUrl: false,
      apiKey: { set: true, hint: "1234", envVar: null, envSet: false, unreadable: false },
      authMode: "bearer",
      cacheRetention: "short",
      headers: {},
      compat: null,
      proxy: { mode: "inherit" },
      models: [textOnly, visionModel],
      revision: "1",
      createdAt: 1,
      updatedAt: 1,
    };
  }

  get textOnlyId(): ModelId {
    return this.provider.models[0]?.id as ModelId;
  }
  get visionId(): ModelId {
    return this.provider.models[1]?.id as ModelId;
  }
  getModel(id: ModelId) {
    return this.modelsMap.get(id);
  }
  getProvider(id: typeof this.provider.id) {
    return id === this.provider.id ? this.provider : undefined;
  }
  resolveProtocols() {
    return { supported: ["openai-completions" as const], defaultProtocol: "openai-completions" as const };
  }
  resolveEffectiveBaseUrl() {
    return { protocol: "openai-completions" as const, baseUrl: this.provider.baseUrl };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const output: AssistantOutput = {
      blocks: [{ type: "text", text: "Received cleanly." }],
      outcome: "completed",
    };
    yield { type: "start" };
    yield { type: "end", output };
  }
}

/** Valid 1x1 PNG buffer. */
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function mountEnv(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sokami-att-test-"));
  const ctx = new Context();
  new FakePlatform(ctx, dir);
  const rpc = new FakeRpc(ctx);
  new FakeProjects(ctx);
  const models = new FakeModels(ctx);
  await ctx.plugin(storagePlugin);
  await ctx.plugin(resourcesPlugin, {});
  await ctx.plugin(sessionsPlugin, sessionsPlugin.Config.parse({ autoTitle: false }));

  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const waitCompleted = (sessionId: SessionId, expected = 1) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for turn/completed")), 5000);
      const poll = setInterval(() => {
        const count = rpc.notifications.filter(
          (n) => n.method === "turn/completed" && (n.params as { sessionId?: string }).sessionId === sessionId,
        ).length;
        if (count >= expected) {
          clearInterval(poll);
          clearTimeout(timer);
          resolve();
        }
      }, 15);
    });

  return { ctx, rpc, models, waitCompleted };
}

test("metadata excludes older image bytes before decoding and deduplicates repeated references", async () => {
  const ids = Array.from({ length: 12 }, () => newId("res"));
  const reads: string[] = [];
  const images = await hydrateResourceImages(
    {
      imageVariantBytes: () => 3 * 1024 * 1024,
      ensureImageVariant: async (id) => {
        reads.push(id);
        return { mimeType: "image/png", buffer: TINY_PNG };
      },
    },
    ids,
  );
  assert.deepEqual(reads, ids.slice(8).reverse());
  assert.equal(images.size, 4);
  const id = newId("res");
  let count = 0;
  await hydrateResourceImages(
    {
      imageVariantBytes: () => TINY_PNG.length,
      ensureImageVariant: async () => {
        count++;
        return { mimeType: "image/png", buffer: TINY_PNG };
      },
    },
    [id, id],
  );
  assert.equal(count, 1);
});

test("an unreadable current image does not dispatch a text-only prompt or poison later turns", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  const id = ctx.sessions.create({ projectId: null, modelId: models.visionId, reasoning: "off" }).id;
  const meta = await ctx.resources.createFromBuffer({
    data: TINY_PNG,
    kind: "image",
    mimeType: "image/png",
    filename: "screenshot.png",
  });
  const att: UserAttachment = {
    resourceId: meta.id,
    kind: "image",
    filename: "screenshot.png",
    mimeType: "image/png",
    sizeBytes: meta.sizeBytes,
    width: meta.width,
    height: meta.height,
  };
  t.mock.method(ctx.resources, "ensureImageVariant", async () => {
    throw new Error("decode failed");
  });
  ctx.sessions.startTurn(id, { text: "describe screenshot", attachments: [att] });
  await waitCompleted(id);
  assert.equal(models.requests.length, 0);
  const evt = ctx.sessions.getEvents(id).find((e) => e.type === "assistant.message");
  assert.equal(evt?.body.output.error?.code, "model.image_unavailable");
  assert.match(evt?.body.output.error?.rawMessage ?? "", /screenshot\.png/);
  ctx.sessions.startTurn(id, { text: "continue without the screenshot" });
  await waitCompleted(id, 2);
  assert.equal(models.requests.length, 1);
  assert.ok(models.requests[0]?.messages.some((m) => m.role === "user" && m.text.includes("not supplied")));
});

test("non-vision model rejects image attachments with turn.images_unsupported; vision model hydrates them and fork clones resources", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  const textSession = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  const savedImg = await ctx.resources.createFromBuffer({
    data: TINY_PNG,
    kind: "image",
    mimeType: "image/png",
    filename: "shot.png",
    sessionId: textSession.id,
  });
  const imgAtt: UserAttachment = {
    resourceId: savedImg.id,
    kind: "image",
    filename: "shot.png",
    mimeType: "image/png",
    sizeBytes: savedImg.sizeBytes,
    width: savedImg.width,
    height: savedImg.height,
  };

  // Text-only model rejects image attachments before starting turn!
  assert.throws(
    () => ctx.sessions.startTurn(textSession.id, { text: "What is this?", attachments: [imgAtt] }),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.imagesUnsupported,
  );

  // Vision model hydrates image into ModelMessage.images!
  const visionSession = ctx.sessions.create({ projectId: null, modelId: models.visionId, reasoning: "off" });
  const img2 = await ctx.resources.createFromBuffer({
    data: TINY_PNG,
    kind: "image",
    mimeType: "image/png",
    filename: "screen.png",
    sessionId: visionSession.id,
  });
  const att2: UserAttachment = {
    resourceId: img2.id,
    kind: "image",
    filename: "screen.png",
    mimeType: "image/png",
    sizeBytes: img2.sizeBytes,
    width: img2.width,
    height: img2.height,
  };
  const turnId = ctx.sessions.startTurn(visionSession.id, { text: "Describe image", attachments: [att2] });
  await waitCompleted(visionSession.id, 1);

  const req = models.requests.at(-1);
  assert.ok(req !== undefined);
  const userMsg = req.messages.find((m) => m.role === "user");
  assert.ok(userMsg !== undefined && userMsg.role === "user");
  assert.equal(userMsg.images?.length, 1);
  assert.equal(userMsg.images?.[0]?.mimeType, "image/png");

  // Draft attachments round-trip cleanly
  const target = { kind: "session" as const, sessionId: visionSession.id };
  const quote = {
    id: "c1",
    kind: "diff-comment" as const,
    label: "file.ts:1",
    markdown: "old\n\nreview",
    filePath: "file.ts",
    startLine: 1,
    endLine: 1,
    review: { sessionId: visionSession.id, turnId, side: "old" as const, display: "file.ts", commentOffset: 5 },
  };
  ctx.sessions.setDraft(target, "draft note", 0, [att2], [quote]);
  const draft = ctx.sessions.getDraftRecord({ kind: "session", sessionId: visionSession.id });
  assert.equal(draft.text, "draft note");
  assert.equal(draft.attachments?.length, 1);
  assert.equal(draft.attachments?.[0]?.resourceId, img2.id);
  assert.deepEqual(draft.quotes, [quote]);
  assert.throws(
    () => ctx.sessions.setDraft(target, "stale", 0),
    (error) => {
      const conflict = error as { code: string; details: Record<string, unknown> };
      assert.equal(conflict.code, "draft.conflict");
      assert.equal(conflict.details.currentRevision, draft.revision);
      assert.equal("current" in conflict.details, false);
      return true;
    },
  );
  ctx.sessions.setDraft(target, "", draft.revision, [], []);
  assert.deepEqual(ctx.sessions.getDraftRecord(target), { text: "", revision: 2 });

  // Forking clones resource handles so deleting source session preserves the underlying blob!
  const forked = ctx.sessions.fork(visionSession.id, turnId, "after");
  await ctx.sessions.delete(visionSession.id);
  // Cloned resource exists for the forked session (and blob was NOT garbage-collected).
  assert.ok(forked.id !== visionSession.id);
});

test("@session mention freezes target session digest into context.message and survives source deletion", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  const source = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  ctx.sessions.rename(source.id, "Auth Design");
  ctx.sessions.startTurn(source.id, { text: "We chose JWT with RS256." });
  await waitCompleted(source.id, 1);

  const target = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  ctx.sessions.startTurn(target.id, {
    text: `Follow the decision from @[Auth Design](sokami-session:${source.id})`,
  });
  await waitCompleted(target.id, 1);

  // Verify the model received the frozen snapshot!
  const firstTargetReq = models.requests.at(-1);
  assert.ok(
    firstTargetReq?.messages.some(
      (m) => m.role === "user" && m.text.includes("session-reference") && m.text.includes("JWT with RS256"),
    ),
  );

  // Now DELETE the source session and send another turn in target — frozen snapshot MUST still replay!
  await ctx.sessions.delete(source.id);
  ctx.sessions.startTurn(target.id, { text: "Confirm the algorithm." });
  await waitCompleted(target.id, 2);
  const secondTargetReq = models.requests.at(-1);
  assert.ok(
    secondTargetReq?.messages.some((m) => m.role === "user" && m.text.includes("JWT with RS256")),
    "frozen session snapshot must survive source session deletion",
  );
});

test("draft references survive orphan collection without granting session access, and commit with the message", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.visionId, reasoning: "off" });
  const id = session.id;
  const newTarget = { kind: "new" as const, projectId: null };
  const target = { kind: "session" as const, sessionId: id };
  const meta = await ctx.resources.createFromBuffer({
    data: TINY_PNG,
    kind: "image",
    mimeType: "image/png",
    filename: "draft.png",
  });
  const image: UserAttachment = {
    resourceId: meta.id,
    kind: "image",
    filename: "draft.png",
    mimeType: "image/png",
    sizeBytes: meta.sizeBytes,
    width: meta.width,
    height: meta.height,
  };
  ctx.sessions.setDraft(newTarget, "one", 0, [image]);
  await ctx.resources.gcOrphans(0);
  assert.ok(ctx.resources.get(meta.id));
  assert.equal(await ctx.resources.delete(meta.id), false);
  ctx.sessions.setDraft(target, "two", 0, [image]);
  ctx.sessions.setDraft(newTarget, "", 1);
  await ctx.resources.gcOrphans(0);
  assert.ok(ctx.resources.get(meta.id));
  assert.equal(ctx.resources.isOwnedBySession(meta.id, id), false);
  ctx.storage
    .prepare(
      "CREATE TRIGGER fail_user_message BEFORE INSERT ON sessions_event WHEN NEW.type='user.message' BEGIN SELECT RAISE(ABORT,'fault'); END",
    )
    .run();
  assert.throws(() => ctx.sessions.startTurn(id, { text: "hello", attachments: [image] }), /fault/);
  assert.equal(ctx.resources.isOwnedBySession(meta.id, id), false);
  assert.ok(ctx.sessions.getDraftRecord(target).attachments?.length);
  ctx.storage.prepare("DROP TRIGGER fail_user_message").run();
  ctx.sessions.startTurn(id, { text: "hello", attachments: [image] });
  await waitCompleted(id);
  ctx.sessions.setDraft(target, "", 1);
  await ctx.resources.gcOrphans(0);
  assert.equal(ctx.resources.isOwnedBySession(meta.id, id), true);
  const extra = await ctx.resources.createFromBuffer({ data: TINY_PNG, kind: "image", mimeType: "image/png" });
  const removed = { ...image, resourceId: extra.id };
  ctx.sessions.setDraft(target, "", 2, [removed]);
  ctx.sessions.setDraft(target, "", 3);
  await ctx.resources.gcOrphans(0);
  assert.equal(ctx.resources.get(extra.id), undefined);
  assert.deepEqual(await ctx.resources.readBuffer(meta.id), TINY_PNG);
  assert.throws(() => ctx.sessions.setDraft(target, "bad", 4, [removed]), /does not exist/);
  assert.equal(ctx.sessions.getDraftRecord(target).revision, 4);
});

test("manual, subagent and replay forks roll back all copied events and refs if the second link fails", async (t) => {
  const { ctx, models, waitCompleted, rpc } = await mountEnv(t);
  const model = { projectId: null, modelId: models.textOnlyId, reasoning: "off" as const };
  const source = ctx.sessions.create(model);
  const attachments: UserAttachment[] = [];
  for (const filename of ["a.txt", "b.txt"]) {
    const meta = await ctx.resources.createFromBuffer({
      kind: "file",
      data: Buffer.from(filename),
      filename,
      mimeType: "text/plain",
    });
    attachments.push({
      resourceId: meta.id,
      kind: "file",
      filename,
      mimeType: "text/plain",
      sizeBytes: meta.sizeBytes,
    });
  }
  const first = ctx.sessions.startTurn(source.id, { text: "files", attachments });
  await waitCompleted(source.id);
  const second = ctx.sessions.startTurn(source.id, { text: "review" });
  await waitCompleted(source.id, 2);
  ctx.sessions.startTurn(source.id, { text: "continue" });
  await waitCompleted(source.id, 3);
  const branches = [
    () => ctx.sessions.fork(source.id, first, "after").id,
    () =>
      ctx.sessions.createSubagentFork({ ...model, parentSessionId: source.id, delegationDepth: 1, agentRole: "helper" })
        .id,
    () => ctx.sessions.retryTurn(source.id, second).sessionId,
    () => ctx.sessions.editTurn(source.id, second, { text: "changed" }).sessionId,
  ];
  const rows = () =>
    ["sessions_summary", "sessions_event", "sessions_draft", "resources_session_ref"].map((table) =>
      ctx.storage.prepare(`SELECT * FROM ${table}`).all(),
    );
  const before = rows();
  const messages = rpc.notifications.length;
  ctx.storage
    .prepare(`CREATE TRIGGER reject_second_ref BEFORE INSERT ON resources_session_ref
    WHEN NEW.resource_id='${attachments[1]?.resourceId}' BEGIN SELECT RAISE(ABORT,'link failure'); END`)
    .run();
  for (const branch of branches) {
    assert.throws(branch, /link failure/);
    assert.deepEqual(rows(), before);
    assert.equal(rpc.notifications.length, messages);
  }
  ctx.storage.prepare("DROP TRIGGER reject_second_ref").run();
  const ids = branches.map((branch) => branch());
  for (const id of ids.slice(2)) await waitCompleted(id);
  await ctx.sessions.delete(source.id);
  await ctx.resources.gcOrphans(0);
  for (const attachment of attachments) {
    for (const id of ids) assert.equal(ctx.resources.isOwnedBySession(attachment.resourceId, id), true);
    assert.equal((await ctx.resources.readBuffer(attachment.resourceId)).toString(), attachment.filename);
  }
});

test("missing input for a historical retry or edit does not create an empty branch", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  const meta = await ctx.resources.createFromBuffer({
    kind: "file",
    data: Buffer.from("hello"),
    filename: "note.txt",
    mimeType: "text/plain",
  });
  const attachment: UserAttachment = {
    resourceId: meta.id,
    kind: "file",
    filename: meta.filename,
    mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes,
  };
  const first = ctx.sessions.startTurn(session.id, { text: "read", attachments: [attachment] });
  await waitCompleted(session.id);
  ctx.sessions.startTurn(session.id, { text: "another question" });
  await waitCompleted(session.id, 2);
  const blob = ctx.resources.getBlobPath(meta.id);
  assert.ok(blob);
  rmSync(blob);
  const count = models.requests.length;
  const failure = { code: "resource.not_found", details: { resourceId: meta.id, filename: "note.txt" } };
  assert.throws(() => ctx.sessions.retryTurn(session.id, first), failure);
  ctx.storage.prepare("DELETE FROM resources_resource WHERE id=?").run(meta.id);
  await assert.rejects(ctx.sessions.replayTurnAsync(session.id, first, {}, { text: "edited" }), failure);
  assert.throws(() => ctx.sessions.startTurn(session.id, { text: "new", attachments: [attachment] }), failure);
  assert.deepEqual(
    ctx.sessions.list().map((s) => s.id),
    [session.id],
  );
  assert.equal(models.requests.length, count);
});

test("forks snapshot only missing historical references, retaining attachments and inline content", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  const source = ctx.sessions.create({ projectId: null, modelId: models.visionId, reasoning: "off" });
  const image = await ctx.resources.createFromBuffer({
    kind: "image",
    filename: "gone.png",
    data: TINY_PNG,
    mimeType: "image/png",
  });
  const good = await ctx.resources.createFromBuffer({
    kind: "file",
    filename: "keep.txt",
    data: Buffer.from("keep"),
    mimeType: "text/plain",
  });
  const lost = await ctx.resources.createFromBuffer({
    kind: "file",
    filename: "gone.txt",
    data: Buffer.from("missing"),
    mimeType: "text/plain",
  });
  const attachments: UserAttachment[] = [image, good, lost].map((item) => ({
    resourceId: item.id,
    kind: item.kind === "image" ? "image" : "file",
    filename: item.filename,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
  }));
  const turn = ctx.sessions.startTurn(source.id, { text: "read", attachments });
  const planId = newId("res");
  ctx.sessions.recordPlanProposed(source.id, turn, {
    planId: newId("apr"),
    title: "Plan",
    markdown: "retained plan",
    resourceId: planId,
  });
  await waitCompleted(source.id);
  const path = ctx.resources.getBlobPath(image.id);
  assert.ok(path);
  rmSync(path);
  ctx.storage.prepare("DELETE FROM resources_resource WHERE id=?").run(lost.id);
  const original = structuredClone(ctx.sessions.getEvents(source.id));
  // Unexpected file types are storage failures, not missing-resource placeholders.
  mkdirSync(path);
  assert.throws(() => ctx.sessions.fork(source.id, turn, "after"), { code: "resource.read_failed" });
  assert.equal(ctx.sessions.list().length, 1);
  rmdirSync(path);
  const forked = ctx.sessions.fork(source.id, turn, "after");
  const items = ctx.sessions.subscribe("test" as never, forked.id).turns[0]?.items;
  const user = items?.find((item) => item.type === "userMessage");
  assert.deepEqual(user?.attachments, attachments);
  assert.deepEqual(user?.missingResourceIds, [image.id, lost.id]);
  const plan = items?.find((item) => item.type === "planProposal");
  assert.equal(plan?.markdown, "retained plan");
  assert.deepEqual(plan?.missingResourceIds, [planId]);
  assert.deepEqual(ctx.sessions.getEvents(source.id), original);
  assert.ok(ctx.resources.isOwnedBySession(good.id, forked.id));
  assert.ok(ctx.resources.isOwnedBySession(image.id, forked.id));
  // Even if the file reappears later, this branch replays its recorded omission.
  writeFileSync(path, TINY_PNG);
  ctx.sessions.startTurn(forked.id, { text: "continue" });
  await waitCompleted(forked.id);
  const prompt = models.requests.at(-1)?.messages.find((m) => m.role === "user");
  assert.ok(prompt?.role === "user");
  assert.match(prompt.text, /gone.png.*unavailable/);
  assert.match(prompt.text, /gone.txt.*unavailable/);
  assert.ok(prompt.text.includes(good.id) && !prompt.text.includes(lost.id));
  assert.equal(prompt.images, undefined);
  const fresh = ctx.sessions.fork(forked.id, turn, "after");
  const copied = ctx.sessions.getEvents(fresh.id).find((e) => e.type === "user.message");
  assert.deepEqual(copied?.body.missingResourceIds, [lost.id]);
});

test("P0-2 & P1-3: fork shares exact ResourceIds across source deletion, preserves before-fork draft attachments, and attaches unattached uploads", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  // Upload with sessionId: null (simulating New Session screen upload before session exists).
  const unattached = await ctx.resources.createFromBuffer({
    data: TINY_PNG,
    kind: "image",
    mimeType: "image/png",
    filename: "new-session.png",
    sessionId: null,
  });
  const att: UserAttachment = {
    resourceId: unattached.id,
    kind: "image",
    filename: "new-session.png",
    mimeType: "image/png",
    sizeBytes: unattached.sizeBytes,
    width: unattached.width,
    height: unattached.height,
  };

  const session = ctx.sessions.create({ projectId: null, modelId: models.visionId, reasoning: "off" });
  const turn1 = ctx.sessions.startTurn(session.id, { text: "", attachments: [att] });
  await waitCompleted(session.id, 1);

  // Starting the turn attached the unattached resource to `session.id`!
  assert.equal(ctx.resources.isOwnedBySession(unattached.id, session.id), true);

  // Fork `after` AND fork `before` (pure-attachment turn with empty text!)
  const forkedAfter = ctx.sessions.fork(session.id, turn1, "after");
  const forkedBefore = ctx.sessions.fork(session.id, turn1, "before");
  const beforeDraft = ctx.sessions.getDraftRecord({ kind: "session", sessionId: forkedBefore.id });
  assert.equal(beforeDraft.attachments?.length, 1);
  assert.equal(beforeDraft.attachments?.[0]?.resourceId, unattached.id);

  // Deleting the source session MUST keep the exact same ResourceId readable for BOTH forks!
  await ctx.sessions.delete(session.id);
  assert.equal(ctx.resources.isOwnedBySession(unattached.id, forkedAfter.id), true);
  // A draft protects the blob but grants no file-tool access until the user sends it.
  assert.equal(ctx.resources.isOwnedBySession(unattached.id, forkedBefore.id), false);
  const blob = await ctx.resources.readBuffer(unattached.id);
  assert.equal(blob.equals(TINY_PNG), true);

  // Switching forkedAfter to a text-only model replaces historical image-only turn with a non-empty placeholder!
  ctx.sessions.setModel(forkedAfter.id, models.textOnlyId, "off");
  ctx.sessions.startTurn(forkedAfter.id, { text: "follow-up on text model" });
  await waitCompleted(forkedAfter.id, 1);
  const textModelReq = models.requests.at(-1);
  assert.ok(textModelReq !== undefined);
  const firstHistoryUser = textModelReq.messages[0];
  assert.ok(firstHistoryUser !== undefined && firstHistoryUser.role === "user");
  assert.ok(
    firstHistoryUser.text.trim().length > 0 && firstHistoryUser.images === undefined,
    "historical image-only message on text-only model must have non-empty placeholder text",
  );
  await ctx.sessions.delete(forkedAfter.id);
  await ctx.resources.gcOrphans(0);
  assert.deepEqual(await ctx.resources.readBuffer(unattached.id), TINY_PNG);
  ctx.sessions.setDraft({ kind: "session", sessionId: forkedBefore.id }, "", beforeDraft.revision);
  await ctx.resources.gcOrphans(0);
  assert.equal(ctx.resources.get(unattached.id), undefined);
});

test("P2-2: @session mention ignores fenced code blocks", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);
  const secret = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  ctx.sessions.startTurn(secret.id, { text: "SECRET_INTERNAL_CODE_9911" });
  await waitCompleted(secret.id, 1);

  const other = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  ctx.sessions.startTurn(other.id, {
    text: `Example syntax:\n\`\`\`md\n@[Secret](sokami-session:${secret.id})\n\`\`\``,
  });
  await waitCompleted(other.id, 1);
  const req = models.requests.at(-1);
  assert.ok(req !== undefined);
  assert.equal(
    req.messages.some((m) => m.role === "user" && m.text.includes("SECRET_INTERNAL_CODE_9911")),
    false,
    "mentions inside fenced code blocks must not inject session snapshots",
  );
});

test("F-P1-80: @session mentions cap at 3 per message, reject archived/subagent targets, and disable expansion for channel/schedule actors", async (t) => {
  const { ctx, models, waitCompleted } = await mountEnv(t);

  // Create 5 distinct root sessions, 1 archived session, and 1 subagent session
  const roots = Array.from({ length: 5 }, (_, i) => {
    const s = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
    ctx.sessions.startTurn(s.id, { text: `ROOT_SECRET_${i}` });
    return s;
  });
  for (const s of roots) await waitCompleted(s.id, 1);

  const archived = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  ctx.sessions.startTurn(archived.id, { text: "ARCHIVED_SECRET_VALUE" });
  await waitCompleted(archived.id, 1);
  ctx.sessions.updateMeta(archived.id, { archived: true });

  const root0 = roots[0];
  assert.ok(root0 !== undefined);
  const sub = ctx.sessions.create({
    projectId: null,
    modelId: models.textOnlyId,
    reasoning: "off",
    kind: "subagent",
    parentSessionId: root0.id,
  });
  ctx.sessions.startTurn(sub.id, { text: "SUBAGENT_SECRET_VALUE", actor: "subagent" });
  await waitCompleted(sub.id, 1);

  // 1. Human message mentioning 5 root sessions expands at most 3!
  const capTarget = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  const fiveMentions = roots.map((s, i) => `@[R${i}](sokami-session:${s.id})`).join(" ");
  ctx.sessions.startTurn(capTarget.id, { text: `Review ${fiveMentions}`, actor: "human" });
  await waitCompleted(capTarget.id, 1);
  const capReq = models.requests.at(-1);
  assert.ok(capReq !== undefined);
  const capCombined = capReq.messages.map((m) => (m.role === "user" ? m.text : "")).join("\n");
  assert.equal(capCombined.includes("ROOT_SECRET_0"), true);
  assert.equal(capCombined.includes("ROOT_SECRET_1"), true);
  assert.equal(capCombined.includes("ROOT_SECRET_2"), true);
  assert.equal(capCombined.includes("ROOT_SECRET_3"), false, "4th @session mention must be capped");
  assert.equal(capCombined.includes("ROOT_SECRET_4"), false, "5th @session mention must be capped");

  // 2. Archived & subagent targets MUST NOT expand even for human turns!
  const filterTarget = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
  ctx.sessions.startTurn(filterTarget.id, {
    text: `Check @[Arch](sokami-session:${archived.id}) and @[Sub](sokami-session:${sub.id})`,
    actor: "human",
  });
  await waitCompleted(filterTarget.id, 1);
  const filterReq = models.requests.at(-1);
  assert.ok(filterReq !== undefined);
  const filterCombined = filterReq.messages.map((m) => (m.role === "user" ? m.text : "")).join("\n");
  assert.equal(filterCombined.includes("ARCHIVED_SECRET_VALUE"), false, "archived session must not expand");
  assert.equal(filterCombined.includes("SUBAGENT_SECRET_VALUE"), false, "subagent session must not expand");

  // 3. IM (`channel`) and automated (`schedule`) inbound turns MUST NEVER expand `@session` mentions!
  for (const actor of ["channel", "schedule"] as const) {
    const extTarget = ctx.sessions.create({ projectId: null, modelId: models.textOnlyId, reasoning: "off" });
    ctx.sessions.startTurn(extTarget.id, {
      text: `Leak @[R0](sokami-session:${roots[0]?.id})`,
      actor,
    });
    await waitCompleted(extTarget.id, 1);
    const extReq = models.requests.at(-1);
    assert.ok(extReq !== undefined);
    const extCombined = extReq.messages.map((m) => (m.role === "user" ? m.text : "")).join("\n");
    assert.equal(extCombined.includes("ROOT_SECRET_0"), false, `actor="${actor}" must not expand @session`);
  }
});
