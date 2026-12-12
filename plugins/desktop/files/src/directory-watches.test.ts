import assert from "node:assert/strict";
import test from "node:test";
import { newId } from "@sokami/contracts";
import { createDirectoryWatches } from "./directory-watches.ts";

test("editor and root outrank overflow; only current Host confirmations count", async () => {
  const project = newId("prj");
  const requests: string[][] = [];
  const confirmations: ReturnType<typeof Promise.withResolvers<string[]>>[] = [];
  const registry = createDirectoryWatches(
    async (_p, _s, paths) => {
      requests.push(paths);
      const reply = Promise.withResolvers<string[]>();
      confirmations.push(reply);
      return reply.promise;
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
