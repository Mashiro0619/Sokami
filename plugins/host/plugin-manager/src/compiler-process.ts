// One build per process. Only the plugin manager can publish a revision or load its code.
import { isDeepStrictEqual } from "node:util";
import type { PluginCompileReply, PluginCompileRequest } from "@sokami/host-platform/protocol";
import { buildPluginSources, compilerInput } from "./compiler.ts";
import { readPluginManifest } from "./manifest.ts";

async function compile(request: PluginCompileRequest): Promise<PluginCompileReply> {
  try {
    const manifest = readPluginManifest(request.directory);
    if (!isDeepStrictEqual(compilerInput(manifest), request)) {
      throw new Error("Plugin manifest changed before compilation");
    }
    return { ok: true, output: await buildPluginSources(manifest) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// Wait for receipt before exiting. A successful send alone does not guarantee a complete build.
const port = process.parentPort;
if (port) {
  port.once("message", async ({ data }) => {
    const reply = await compile(data);
    port.once("message", () => process.exit(0));
    port.postMessage(reply);
  });
} else if (process.send) {
  process.once("disconnect", () => process.exit(1));
  process.once("message", async (request: PluginCompileRequest) => {
    const reply = await compile(request);
    process.once("message", () => process.exit(0));
    process.send?.(reply);
  });
} else {
  throw new Error("Plugin compiler needs a parent IPC channel");
}
