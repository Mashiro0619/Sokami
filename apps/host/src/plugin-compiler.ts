// Shared by the headless platform and the Electron main process. Only the launcher differs.
import type { EventEmitter } from "node:events";
import { isAbsolute } from "node:path";
import { KeyedMutex } from "@sokami/contracts";
import type { PluginCompileReply, PluginCompileRequest } from "@sokami/host-platform/protocol";
import { z } from "zod";

const absolute = z.string().refine(isAbsolute);
const inputSchema: z.ZodType<PluginCompileRequest> = z.strictObject({
  id: z.string().min(1),
  directory: absolute,
  hostEntry: absolute.nullable(),
  desktopEntry: absolute.nullable(),
  styles: z.array(absolute),
});
const metadata = { hash: z.string().regex(/^[a-f0-9]{16}$/), warnings: z.array(z.string()) };
const replySchema: z.ZodType<PluginCompileReply> = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(false), error: z.string() }),
  z.strictObject({
    ok: z.literal(true),
    output: z.strictObject({
      host: z.strictObject({ ...metadata, code: z.string() }).exactOptional(),
      desktop: z.strictObject({ ...metadata, factoryCode: z.string(), cssCode: z.string() }).exactOptional(),
    }),
  }),
]);

interface CompilerChild {
  child: Pick<EventEmitter, "once"> & { kill(): boolean };
  send(message: PluginCompileRequest | "received"): void;
}

type Launch = (env: NodeJS.ProcessEnv) => CompilerChild;
function failure(message: string): PluginCompileReply {
  return { ok: false, error: message };
}

export function createPluginCompiler(launch: Launch, timeoutMs = 60_000) {
  const queue = new KeyedMutex();
  return async (raw: unknown, signal?: AbortSignal): Promise<PluginCompileReply> => {
    const input = inputSchema.safeParse(raw);
    if (!input.success) return failure("Invalid plugin compiler request");
    const deadline = performance.now() + timeoutMs;
    return queue.run("compile", async () => {
      if (signal?.aborted) return failure("Plugin compilation cancelled");
      if (deadline <= performance.now()) return failure("Plugin compiler queue timed out");
      // Rolldown reads the process environment lazily. Do not change the Host's environment.
      const env: NodeJS.ProcessEnv = { ...process.env, RAYON_NUM_THREADS: "1", ROLLDOWN_WORKER_THREADS: "1" };
      // Delete case-insensitively so Windows `electron_run_as_node` variants are also scrubbed (F-P3-06).
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === "ELECTRON_RUN_AS_NODE") delete env[key];
      }
      try {
        return await run(launch(env), input.data, signal, deadline);
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    });
  };
}

function run(
  { child, send }: CompilerChild,
  input: PluginCompileRequest,
  signal: AbortSignal | undefined,
  deadline: number,
) {
  return new Promise<PluginCompileReply>((resolve) => {
    let reply: PluginCompileReply | undefined;
    let settled = false;
    function finish(result: PluginCompileReply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    }
    function stop(message: string) {
      if (settled) return;
      finish(failure(message));
      child.kill();
    }
    const cancel = () => stop("Plugin compilation cancelled");
    const timer = setTimeout(() => stop("Plugin compiler timed out"), Math.max(1, deadline - performance.now()));
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("error", (error) => stop(error instanceof Error ? error.message : "Plugin compiler process failed"));
    child.once("exit", (code, reason) => {
      if (code !== 0 || !reply) finish(failure(`Plugin compiler exited without completing (${reason ?? code})`));
      else finish(reply);
    });
    function post(message: PluginCompileRequest | "received") {
      try {
        send(message);
      } catch (error) {
        stop(error instanceof Error ? error.message : String(error));
      }
    }
    child.once("message", (data) => {
      if (settled) return;
      const parsed = replySchema.safeParse(data);
      if (
        !parsed.success ||
        (parsed.data.ok &&
          (Boolean(parsed.data.output.host) !== Boolean(input.hostEntry) ||
            Boolean(parsed.data.output.desktop) !== Boolean(input.desktopEntry)))
      ) {
        stop("Invalid plugin compiler response");
        return;
      }
      reply = parsed.data;
      post("received");
    });
    if (signal?.aborted) cancel();
    else post(input);
  });
}
