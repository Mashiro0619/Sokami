// Scaffolds a ready-to-run zero-build TS/TSX external plugin (`host`, `desktop`, or `both`)
// powered by official `@sokami/plugin-sdk` contracts and multi-template starters (`basic` | `tool` | `panel`).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { PLUGIN_ID_RE, RESERVED_PLUGIN_IDS } from "./manifest.ts";
import { PluginErrorCode, type PluginScaffoldTarget } from "./protocol.ts";
import { syncPluginTypes } from "./types-export.ts";

export type PluginScaffoldTemplate = "basic" | "tool" | "panel";

export interface ScaffoldInput {
  readonly pluginsDir: string;
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly target: PluginScaffoldTarget;
  readonly template?: PluginScaffoldTemplate;
  /** Optional explicit destination directory; defaults to `<pluginsDir>/workspace/<id>`. */
  readonly directory?: string;
}

export interface ScaffoldOutput {
  readonly id: string;
  readonly dir: string;
  readonly files: readonly string[];
}

function buildHostTemplate(id: string, template: PluginScaffoldTemplate): string {
  const rpcMethod = `ext/${id}/ping`;
  const toolSnippet =
    template === "tool"
      ? `
  ctx.tools?.register({
    name: ${JSON.stringify(`ext_${id.replaceAll("-", "_")}_echo`)},
    description: ${JSON.stringify(`Example read-only tool provided by external plugin "${id}".`)},
    category: "read",
    concurrency: "shared",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "Text to echo back." } },
      required: ["text"],
      additionalProperties: false,
    },
    execute: async (args: Record<string, unknown>) => ({
      content: [{ type: "text", text: String(args.text ?? "") }],
      isError: false,
      outcome: "completed",
    }),
  });
`
      : "";

  return `import { defineHostPlugin, type SokamiHostContext } from "@sokami/plugin-sdk/host";
import { z } from "zod";

export const name = "ext.${id}";
export const inject = ${template === "tool" ? '["rpc", "tools", "logger"]' : '["rpc", "logger"]'} as const;

export function apply(ctx: SokamiHostContext): void {
  ctx.rpc.method(${JSON.stringify(rpcMethod)}, {
    params: z.strictObject({}),
    handler: () => ({
      ok: true,
      plugin: ${JSON.stringify(id)},
      timestamp: Date.now(),
    }),
  });${toolSnippet}
  ctx.logger.info("external plugin started", { id: ${JSON.stringify(id)} });
}

export default defineHostPlugin({ name, inject, apply });
`;
}

function buildDesktopTemplate(
  id: string,
  displayName: string,
  hasHost: boolean,
  template: PluginScaffoldTemplate,
): string {
  const prefix = `ext.${id}`;
  const rpcMethod = `ext/${id}/ping`;
  const slotBlock =
    template === "panel"
      ? `  ctx.slots.register(
    {
      name: "settings.page",
      key: "${prefix}",
      order: 60,
      meta: { title: "${prefix}.title", icon: "LayoutPanelTop" },
    },
    Page as never,
  );`
      : `  ctx.slots.register(
    {
      name: "settings.page",
      key: "${prefix}",
      order: 60,
      meta: { title: "${prefix}.title", icon: "Puzzle" },
    },
    Page as never,
  );`;

  return `import { defineDesktopPlugin, type SokamiDesktopContext } from "@sokami/plugin-sdk/desktop";
import { Button } from "@sokami/ui-desktop/components/button";
import { SettingGroup, SettingRow } from "@sokami/ui-desktop/composed/setting-row";
import { useState } from "react";

export const name = "${prefix}";
export const inject = ["i18n", "slots", "host"] as const;

export function apply(ctx: SokamiDesktopContext): void {
  ctx.i18n.register("zh-CN", {
    "${prefix}.title": ${JSON.stringify(displayName)},
    "${prefix}.group": "状态",
    "${prefix}.ping": "测试连通性",
    "${prefix}.pingHint": "调用此插件的 Host RPC 方法并显示返回结果。",
  });
  ctx.i18n.register("en-US", {
    "${prefix}.title": ${JSON.stringify(displayName)},
    "${prefix}.group": "Status",
    "${prefix}.ping": "Test connection",
    "${prefix}.pingHint": "Call this plugin's Host RPC method and display the response.",
  });

  function Page() {
    const [status, setStatus] = useState<string>("");
    return (
      <div className="ext-${id}-root flex flex-col gap-4">
        <SettingGroup title={ctx.i18n.t("${prefix}.group")}>
          <SettingRow title={ctx.i18n.t("${prefix}.ping")} description={ctx.i18n.t("${prefix}.pingHint")}>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                ${hasHost ? `void ctx.host.request(${JSON.stringify(rpcMethod)}, {}).then((res) => setStatus(JSON.stringify(res)), (err: unknown) => setStatus(String(err)));` : `setStatus("desktop-ready");`}
              }}
            >
              {ctx.i18n.t("${prefix}.ping")}
            </Button>
          </SettingRow>
          {status !== "" ? <p className="px-1 text-xs text-muted-foreground">{status}</p> : null}
        </SettingGroup>
      </div>
    );
  }

${slotBlock}
}

export default defineDesktopPlugin({ name, inject, apply });
`;
}

/** Creates starter files for a local TS/TSX external plugin and refreshes `.sokami-types/`. */
export function scaffoldPlugin(input: ScaffoldInput): ScaffoldOutput {
  if (!PLUGIN_ID_RE.test(input.id)) {
    throw new SokamiError(PluginErrorCode.invalidManifest, `invalid plugin id "${input.id}"`);
  }
  if (RESERVED_PLUGIN_IDS.has(input.id)) {
    throw new SokamiError(PluginErrorCode.reservedId, `plugin id "${input.id}" is reserved by Sokami`);
  }
  const destDir =
    input.directory !== undefined ? resolve(input.directory) : resolve(input.pluginsDir, "workspace", input.id);
  if (existsSync(destDir)) {
    throw new SokamiError(PluginErrorCode.alreadyExists, `target directory already exists: ${destDir}`);
  }

  const types = syncPluginTypes(input.pluginsDir);
  const relTsconfig = relative(destDir, join(types.dir, "tsconfig.base.json")).replaceAll("\\", "/");
  const extendsPath =
    isAbsolute(relTsconfig) || /^[a-zA-Z]:\//.test(relTsconfig) || relTsconfig.startsWith(".")
      ? relTsconfig
      : `./${relTsconfig}`;
  const hasHost = input.target === "host" || input.target === "both";
  const hasDesktop = input.target === "desktop" || input.target === "both";
  const template = input.template ?? "basic";

  const permissions: string[] = [];
  if (hasDesktop) permissions.push("ui");
  if (template === "tool" && hasHost) permissions.push("tools");

  const pkg = {
    name: `sokami-plugin-${input.id}`,
    version: "0.1.0",
    private: true,
    type: "module",
    ...(input.description !== undefined && input.description !== "" ? { description: input.description } : {}),
    engines: { sokami: ">=0.1.0" },
    sokami: {
      manifestVersion: 1,
      id: input.id,
      displayName: input.displayName,
      ...(input.description !== undefined && input.description !== "" ? { description: input.description } : {}),
      permissions,
      ...(hasHost ? { host: "./src/host.ts" } : {}),
      ...(hasDesktop ? { desktop: { entry: "./src/desktop.tsx", styles: ["./src/desktop.css"] } } : {}),
    },
  };

  mkdirSync(join(destDir, "src"), { recursive: true });
  const files: string[] = [];

  writeFileSync(join(destDir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  files.push("package.json");

  const tsconfig = {
    extends: extendsPath,
    include: ["src/**/*.ts", "src/**/*.tsx"],
  };
  writeFileSync(join(destDir, "tsconfig.json"), `${JSON.stringify(tsconfig, null, 2)}\n`, "utf8");
  files.push("tsconfig.json");

  if (hasHost) {
    writeFileSync(join(destDir, "src", "host.ts"), buildHostTemplate(input.id, template), "utf8");
    files.push("src/host.ts");
  }

  if (hasDesktop) {
    writeFileSync(
      join(destDir, "src", "desktop.tsx"),
      buildDesktopTemplate(input.id, input.displayName, hasHost, template),
      "utf8",
    );
    files.push("src/desktop.tsx");

    const cssSource = `/* Scoped styles for ${input.displayName} (${input.id}) */\n.ext-${input.id}-root {\n  width: 100%;\n}\n`;
    writeFileSync(join(destDir, "src", "desktop.css"), cssSource, "utf8");
    files.push("src/desktop.css");
  }

  return { id: input.id, dir: destDir, files };
}
