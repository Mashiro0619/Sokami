// Pure unit tests for `@sokami/desktop-plugin-manager` state helpers.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginSummary } from "@sokami/host-plugin-manager/protocol";
import {
  applyInstallProgress,
  filterInstalledPlugins,
  permissionLabelKey,
  recordInstallJobProgress,
  safeModeReasonKey,
  sourceLabelKey,
  stateBadgeTone,
  stateLabelKey,
} from "./state.ts";

function samplePlugin(overrides: Partial<PluginSummary>): PluginSummary {
  return {
    id: "demo-ext",
    displayName: "Demo Extension",
    version: "1.0.0",
    permissions: [],
    source: { kind: "local", path: "D:\\demo" },
    installDir: "F:\\plugins\\installed\\demo-ext",
    realDir: "F:\\plugins\\installed\\demo-ext",
    enabled: true,
    state: "active",
    hasHost: true,
    hasDesktop: true,
    hostLoaded: true,
    desktopLoaded: true,
    desktopConfirmed: 1,
    desktopWindows: 1,
    hasNativeAddon: false,
    restartRequired: false,
    compatible: true,
    compatibilityExempt: false,
    pendingBuilds: [],
    approvedBuilds: [],
    installedAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    isBundledOfficial: false,
    ...overrides,
  };
}

test("applyInstallProgress accumulates bounded log tail per jobId and resets on a new job", () => {
  let job = applyInstallProgress(null, {
    jobId: "j1",
    pluginId: "acp",
    phase: "fetching",
    message: "fetching",
    percent: 20,
    logLine: "line 1",
    done: false,
  });
  assert.deepEqual(
    job.logs.map((l) => l.text),
    ["line 1"],
  );
  assert.equal(job.percent, 20);

  job = applyInstallProgress(job, {
    jobId: "j1",
    phase: "installing_deps",
    message: "installing",
    logLine: "line 2",
    done: false,
  });
  assert.deepEqual(
    job.logs.map((l) => l.text),
    ["line 1", "line 2"],
  );
  assert.equal(job.pluginId, "acp");
  assert.equal(job.percent, 20);

  const next = applyInstallProgress(job, {
    jobId: "j2",
    phase: "preparing",
    message: "start",
    done: false,
  });
  assert.deepEqual(next.logs, []);
  assert.equal(next.pluginId, undefined);

  // Concurrent jobs stay isolated inside `recordInstallJobProgress`.
  let jobs = recordInstallJobProgress(
    {},
    { jobId: "a", phase: "fetching", message: "A1", logLine: "log-a1", done: false },
  );
  jobs = recordInstallJobProgress(jobs, {
    jobId: "b",
    phase: "compiling",
    message: "B1",
    logLine: "log-b1",
    done: false,
  });
  jobs = recordInstallJobProgress(jobs, {
    jobId: "a",
    phase: "completed",
    message: "A2",
    logLine: "log-a2",
    done: true,
  });
  assert.deepEqual(
    jobs.a?.logs.map((l) => l.text),
    ["log-a1", "log-a2"],
  );
  assert.deepEqual(
    jobs.b?.logs.map((l) => l.text),
    ["log-b1"],
  );
});

test("filterInstalledPlugins matches multi-term queries across displayName, id, description, and source", () => {
  const list = [
    samplePlugin({
      id: "acp",
      displayName: "外部 Agent（ACP）",
      description: "Codex / Claude Agent",
      source: { kind: "bundled", bundledId: "acp" },
    }),
    samplePlugin({ id: "git-helper", displayName: "Git 助手", source: { kind: "link", path: "D:\\git" } }),
  ];
  assert.equal(filterInstalledPlugins(list, "").length, 2);
  assert.deepEqual(
    filterInstalledPlugins(list, "acp codex").map((p) => p.id),
    ["acp"],
  );
  assert.deepEqual(
    filterInstalledPlugins(list, "link git").map((p) => p.id),
    ["git-helper"],
  );
  assert.deepEqual(filterInstalledPlugins(list, "missing"), []);
});

test("badge tone and i18n key helpers map every state, source, permission, and safe-mode reason", () => {
  assert.equal(stateBadgeTone("active"), "secondary");
  assert.equal(stateBadgeTone("failed"), "destructive");
  assert.equal(stateBadgeTone("incompatible"), "destructive");
  assert.equal(stateBadgeTone("pending_builds"), "outline");
  assert.equal(stateBadgeTone("deploying"), "outline");
  assert.equal(stateLabelKey("safe_mode"), "plugin-manager.state.safe_mode");
  assert.equal(sourceLabelKey("git"), "plugin-manager.source.git");
  assert.equal(permissionLabelKey("credentials"), "plugin-manager.perm.credentials");
  assert.equal(safeModeReasonKey("crash_guard"), "plugin-manager.banner.safeMode.crash_guard");
  assert.equal(safeModeReasonKey("manual"), "plugin-manager.banner.safeMode.manual");
  assert.equal(safeModeReasonKey(undefined), "plugin-manager.banner.safeMode.cli");
});
