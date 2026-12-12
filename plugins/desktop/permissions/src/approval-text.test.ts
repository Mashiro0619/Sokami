// Tests for bilingual approval `reason` and `dangerousReason` localization and Host pattern coverage.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  localizeApprovalReason,
  localizeDangerousReason,
  type PermissionsMessageKey,
  type PermissionsTranslate,
} from "./approval-text.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";

function makeT(dict: Readonly<Record<PermissionsMessageKey, string>>): PermissionsTranslate {
  return (key, params) => {
    const raw = dict[key];
    if (params === undefined) return raw;
    return raw.replace(/\{(\w+)\}/g, (_m, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
    );
  };
}

const tZh = makeT(zhCN);
const tEn = makeT(enUS);

test("every built-in command-parser danger reason is localized in zh-CN and en-US", () => {
  const parserSrc = readFileSync(new URL("../../../host/permissions/src/command-parser.ts", import.meta.url), "utf8");
  const start = parserSrc.indexOf("const RAW_OPAQUE_CRITICAL_PATTERNS");
  const end = parserSrc.indexOf("function suggestSafePrefix", start);
  assert.ok(start > 0 && end > start, "expected danger detector section in command-parser.ts");
  const section = parserSrc.slice(start, end);

  const extracted = new Set<string>();
  for (const m of section.matchAll(/reason:\s*"([^"]+)"/g)) {
    extracted.add(String(m[1]));
  }
  for (const m of section.matchAll(/\badd\("([^"]+)",\s*"(?:high|critical)"\)/g)) {
    extracted.add(String(m[1]));
  }
  assert.equal(extracted.size, 20, `unexpected danger reason count: ${[...extracted].join(", ")}`);

  for (const raw of extracted) {
    const zh = localizeDangerousReason(raw, tZh);
    const en = localizeDangerousReason(raw, tEn);
    assert.notEqual(zh, raw, `missing zh-CN localization for danger reason: ${raw}`);
    assert.ok(en.length > 0);
  }
});

test("localizeDangerousReason splits joined reasons, handles MCP patterns, and preserves unknown entries", () => {
  const multi = localizeDangerousReason("Recursive forced delete (rm -rf); Force git push", tZh);
  assert.equal(multi, "递归强制删除文件或目录（rm -rf）；强制推送 Git 分支（git push --force）");

  assert.equal(
    localizeDangerousReason('MCP server "github" marked "delete_repo" as destructive', tZh),
    "MCP 服务“github”将“delete_repo”标记为破坏性操作",
  );
  assert.equal(localizeDangerousReason('Destructive MCP tool on server "db"', tZh), "MCP 服务“db”上的破坏性工具");
  assert.equal(
    localizeDangerousReason("Recursive forced delete (rm -rf); Custom policy note", tZh),
    "递归强制删除文件或目录（rm -rf）；Custom policy note",
  );
  assert.equal(
    localizeDangerousReason("Recursive forced delete (rm -rf); Force git push", tEn),
    "Recursive forced delete (rm -rf); Force git push",
  );
});

test("localizeApprovalReason prioritizes specific high-risk, hook, MCP, and tool notices over generic patterns", () => {
  assert.equal(
    localizeApprovalReason("High-risk command detected: Recursive forced delete (rm -rf)", tZh),
    zhCN["permissions.approval.reason.highRiskCommand"],
  );
  assert.equal(
    localizeApprovalReason("High-risk command detected: Recursive forced deletion of root/home path", tZh),
    zhCN["permissions.approval.reason.highRiskCommand"],
  );
  assert.equal(
    localizeApprovalReason("High-risk command detected: Recursive forced deletion of root/home path", tZh, "critical"),
    zhCN["permissions.approval.reason.criticalDanger"],
  );
  assert.equal(
    localizeApprovalReason("Critical destructive command requires explicit confirmation even in Full Access mode", tZh),
    zhCN["permissions.approval.reason.criticalDanger"],
  );
  assert.equal(
    localizeApprovalReason("Protected working directory (.git)", tZh),
    zhCN["permissions.approval.reason.protectedPath"],
  );
  assert.equal(
    localizeApprovalReason("Shell command targets a working directory outside the workspace", tZh),
    zhCN["permissions.approval.reason.outsideWorkspace"],
  );
  assert.equal(
    localizeApprovalReason(
      "Command contains complex/opaque shell syntax (powershell_dynamic_token) and requires confirmation",
      tZh,
    ),
    zhCN["permissions.approval.reason.opaqueCommand"],
  );
  assert.equal(
    localizeApprovalReason("Shell command may modify state and requires confirmation", tZh),
    zhCN["permissions.approval.reason.shellCommand"],
  );
  assert.equal(
    localizeApprovalReason("Lifecycle hook requested manual confirmation", tZh),
    zhCN["permissions.approval.reason.hookConfirm"],
  );
  assert.equal(
    localizeApprovalReason("Hook requested confirmation for write", tZh),
    zhCN["permissions.approval.reason.hookConfirm"],
  );
  assert.equal(
    localizeApprovalReason('Destructive MCP tool "drop_table" requires explicit confirmation', tZh),
    zhCN["permissions.approval.reason.mcpDestructive"],
  );
  assert.equal(
    localizeApprovalReason(
      'MCP tool "query" on server "pg" claims readOnlyHint (untrusted) and requires confirmation in Plan mode',
      tZh,
    ),
    "MCP 服务“pg”声明为只读（不可信提示），Plan 模式下仍需确认。",
  );
  assert.equal(
    localizeApprovalReason('MCP tool "issue_create" on server "linear" requires confirmation in "ask" mode', tZh),
    "调用 MCP 服务“linear”的工具需要你的确认。",
  );
  assert.equal(
    localizeApprovalReason('Fetching external URL (example.com) requires confirmation in "workspace_auto" mode', tZh),
    "访问外部域名 example.com 需要你的确认。",
  );
  assert.equal(
    localizeApprovalReason(
      "Executing arbitrary JavaScript in the built-in browser page requires manual approval.",
      tZh,
    ),
    zhCN["permissions.approval.reason.browserEval"],
  );
  assert.equal(
    localizeApprovalReason(
      'Interacting (click) with persistent non-local page "https://example.com" requires confirmation.',
      tZh,
    ),
    "在持久化外部页面（https://example.com）执行 click 操作需要确认。",
  );
  assert.equal(
    localizeApprovalReason("Saving a global cross-project memory requires user confirmation.", tZh),
    zhCN["permissions.approval.reason.memorySaveGlobal"],
  );
  assert.equal(
    localizeApprovalReason("Deleting a persistent memory requires user confirmation.", tZh),
    zhCN["permissions.approval.reason.memoryDelete"],
  );
  assert.equal(
    localizeApprovalReason(
      "Force-killing Swarm worker @builder permanently discards uncommitted worktree edits and deletes its branch.",
      tZh,
    ),
    "强制终止 Swarm 成员“builder”会永久丢弃其 worktree 未提交修改并删除分支。",
  );
  assert.equal(
    localizeApprovalReason("Custom policy: review this command with release owner", tZh),
    "Custom policy: review this command with release owner",
  );
  // Regression guards: custom hook reasons containing generic keywords & `../sensitive.txt` paths are never shadowed.
  assert.equal(
    localizeApprovalReason('Command targets path outside workspace ("../sensitive.txt")', tZh),
    zhCN["permissions.approval.reason.outsideWorkspace"],
  );
  assert.equal(
    localizeApprovalReason("Updating static assets in production requires lead approval", tZh),
    "Updating static assets in production requires lead approval",
  );
  assert.equal(
    localizeApprovalReason("Modifying sensitive billing table requires DBA sign-off", tZh),
    "Modifying sensitive billing table requires DBA sign-off",
  );
  assert.equal(
    localizeApprovalReason("Ask guardian owner before running migration", tZh),
    "Ask guardian owner before running migration",
  );
  assert.equal(
    localizeApprovalReason("Hook requested confirmation: DBA approval required", tZh),
    "Hook requested confirmation: DBA approval required",
  );
  assert.equal(
    localizeApprovalReason("UNC or Windows device path requires confirmation", tZh),
    zhCN["permissions.approval.reason.unsafePathArg"],
  );
  assert.equal(
    localizeApprovalReason('PowerShell provider or URI path ("Env:\\") requires confirmation', tZh),
    zhCN["permissions.approval.reason.unsafePathArg"],
  );
  assert.equal(
    localizeApprovalReason('Browser interaction "line1\nline2" requires confirmation (needs review)', tZh),
    zhCN["permissions.approval.reason.browserInteraction"],
  );
  // Consolidated `plugin_manage` forceAskReason strings localize cleanly in zh-CN.
  assert.equal(
    localizeApprovalReason(
      'External plugins run in-process with full trust (no sandbox isolation) and require manual confirmation. Hot-reloading "demo" executes newly edited TypeScript code inside Host/Desktop.',
      tZh,
    ),
    zhCN["permissions.approval.reason.pluginFullTrust"],
  );
  assert.equal(
    localizeApprovalReason(
      'Uninstalling "demo" with deleteData=true permanently drops all ext_demo__* tables, settings, and credentials.',
      tZh,
    ),
    zhCN["permissions.approval.reason.pluginUninstallDeleteData"],
  );
  assert.equal(
    localizeApprovalReason(
      "Approving npm build scripts (esbuild, sharp) executes arbitrary install/postinstall scripts during dependency installation.",
      tZh,
    ),
    "批准 npm 构建脚本将在本机执行这些包的 install/postinstall 任意代码：esbuild, sharp",
  );
});
