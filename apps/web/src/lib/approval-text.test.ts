// Tests for lightweight Web client bilingual approval localization parity with Host danger patterns.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createTranslator, zhCN } from "../i18n.ts";
import { localizeWebApprovalReason, localizeWebDangerousReason } from "./approval-text.ts";

const tZh = createTranslator("zh-CN");
const tEn = createTranslator("en-US");

test("every built-in command-parser danger reason is localized in Web zh-CN and en-US", () => {
  const parserSrc = readFileSync(
    new URL("../../../../plugins/host/permissions/src/command-parser.ts", import.meta.url),
    "utf8",
  );
  const start = parserSrc.indexOf("const RAW_OPAQUE_CRITICAL_PATTERNS");
  const end = parserSrc.indexOf("function suggestSafePrefix", start);
  const section = parserSrc.slice(start, end);
  const extracted = new Set<string>();
  for (const m of section.matchAll(/reason:\s*"([^"]+)"/g)) extracted.add(String(m[1]));
  for (const m of section.matchAll(/\badd\("([^"]+)",\s*"(?:high|critical)"\)/g)) extracted.add(String(m[1]));
  assert.equal(extracted.size, 20);
  for (const raw of extracted) {
    assert.notEqual(localizeWebDangerousReason(raw, tZh), raw, `missing Web zh-CN danger reason: ${raw}`);
    assert.ok(localizeWebDangerousReason(raw, tEn).length > 0);
  }
});

test("Web approval localization handles high-risk commands, MCP, swarm, and custom verbatim text", () => {
  assert.equal(
    localizeWebApprovalReason("High-risk command detected: Recursive forced delete (rm -rf)", tZh),
    zhCN["approval.reason.highRiskCommand"],
  );
  assert.equal(
    localizeWebDangerousReason("Recursive forced delete (rm -rf); Force git push", tZh),
    "递归强制删除文件或目录（rm -rf）；强制推送 Git 分支（git push --force）",
  );
  assert.equal(
    localizeWebApprovalReason(
      "Force-killing Swarm worker @worker-1 permanently discards uncommitted worktree edits and deletes its branch.",
      tZh,
    ),
    "强制终止 Swarm 成员“worker-1”会永久丢弃其 worktree 未提交修改并删除分支。",
  );
  assert.equal(
    localizeWebApprovalReason(
      "High-risk command detected: Recursive forced deletion of root/home path",
      tZh,
      "critical",
    ),
    zhCN["approval.reason.criticalDanger"],
  );
  assert.equal(
    localizeWebApprovalReason('Command targets path outside workspace ("../sensitive.txt")', tZh),
    zhCN["approval.reason.outsideWorkspace"],
  );
  assert.equal(
    localizeWebApprovalReason("Hook requested confirmation: DBA approval required", tZh),
    "Hook requested confirmation: DBA approval required",
  );
  assert.equal(
    localizeWebApprovalReason("UNC or Windows device path requires confirmation", tZh),
    zhCN["approval.reason.unsafePathArg"],
  );
  assert.equal(localizeWebApprovalReason("Custom hook notice", tZh), "Custom hook notice");
});
