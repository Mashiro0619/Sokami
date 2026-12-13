import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import { createDirectoryReads, createDirectoryWatches } from "./directory-watches.ts";

test("directory versions reconcile in both arrival orders without replaying acknowledgements or stale pages", () => {
  const reads = createDirectoryReads();
  const slow = reads.start("src");
  assert.equal(reads.pending("src"), true);
  assert.equal(reads.needsRefresh("src", "offline"), false);
  assert.equal(slow("old"), "retry");
  assert.equal(reads.start("src")("latest"), "ready");
  assert.equal(reads.pending("src"), false);
  assert.equal(reads.needsRefresh("src", "latest"), false);
  assert.equal(reads.needsRefresh("src", "newer"), true);
  const page = reads.start("src");
  reads.forget("src");
  assert.equal(page("latest"), "stale");
  const old = reads.start("");
  reads.clear();
  const current = reads.start("");
  assert.equal(old("old"), "stale");
  assert.equal(current("new"), "ready");
  assert.equal(reads.needsRefresh("", null), true);
  const interrupted = reads.start("src");
  assert.equal(reads.needsRefresh("src", "restored"), false);
  assert.equal(interrupted(null), "retry");
  assert.equal(reads.start("src")(null), "error");
});

test("editor and root outrank overflow; only current Host confirmations count", async () => {
  const project = newId("prj");
  const requests: string[][] = [];
  const confirmations: ReturnType<typeof Promise.withResolvers<string[]>>[] = [];
  const registry = createDirectoryWatches(
    async (_p, _s, paths) => {
      requests.push(paths);
      const reply = Promise.withResolvers<string[]>();
      confirmations.push(reply);
      return { watched: await reply.promise, versions: {} };
    },
    () => {},
  );
  const missed: number[] = [];
  const paths = ["", ...Array.from({ length: 72 }, (_, i) => String(i))];
  const done = registry.subscribe(project, undefined, { paths, editor: false, report: (n) => missed.push(n) });
  const release = registry.subscribe(project, undefined, { paths: ["active"], editor: true, report: () => {} });
  await Promise.resolve();
  assert.deepEqual(requests[0]?.slice(0, 2), ["", "active"]);
  assert.equal(requests[0]?.length, 64);
  assert.deepEqual(missed, []);
  release();
  await Promise.resolve();
  confirmations[1]?.resolve(requests[1] ?? []);
  confirmations[0]?.resolve([]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(missed, [9]);
  registry.failed(project, undefined, "");
  assert.deepEqual(missed, [9, 10]);
  done();
  await Promise.resolve();
  assert.deepEqual(requests.at(-1), []);
  confirmations[2]?.resolve([]);
});

test("a watch revoked while awaiting its reply cannot become live again until the next request", async () => {
  const project = newId("prj");
  const response = Promise.withResolvers<string[]>();
  const registry = createDirectoryWatches(
    async () => ({ watched: await response.promise, versions: { src: "old" } }),
    (e) => assert.fail(String(e)),
  );
  const missed: number[] = [];
  const done = registry.subscribe(project, undefined, {
    paths: ["", "src"],
    editor: false,
    report: (n, versions) => {
      missed.push(n);
      assert.equal(Object.hasOwn(versions, "src"), false);
    },
  });
  await Promise.resolve();
  registry.failed(project, undefined, "src");
  response.resolve(["", "src"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(missed, [1]);
  done();
});

test("a reconnected tree ignores a late acknowledgement from its previous connection", async () => {
  const project = newId("prj");
  const first = Promise.withResolvers<string>();
  let calls = 0;
  const registry = createDirectoryWatches(
    async (_p, _s, paths) => ({
      watched: paths,
      versions: { "": ++calls === 1 ? await first.promise : "after" },
    }),
    (e) => assert.fail(String(e)),
  );
  const observed: (string | null | undefined)[] = [];
  const subscribe = () =>
    registry.subscribe(project, undefined, {
      paths: [""],
      editor: false,
      report: (_, versions) => observed.push(versions[""]),
    });
  const release = subscribe();
  await Promise.resolve();
  registry.disconnect();
  release();
  const done = subscribe();
  first.resolve("before");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(observed, ["after"]);
  done();
});
