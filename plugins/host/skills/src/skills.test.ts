import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { buildSkillRoots, discoverSkills, loadSkillDetail, readSkillCompanionFile } from "./discovery.ts";
import { parseSkillDocument, repairFrontmatterScalarFields } from "./parser.ts";
import { SkillsService } from "./service.ts";

describe("host-skills", () => {
  it("repairs unquoted colons in YAML frontmatter descriptions (Codex compatibility)", () => {
    const raw = [
      "---",
      "name: aws-deploy",
      "description: Build and deploy for AWS: ECS and Lambda",
      "short-description: Deploy AWS: ECS",
      "allowed-tools: read, edit, shell",
      "---",
      "",
      "# Steps",
      "Run terraform plan.",
    ].join("\n");

    const parsed = parseSkillDocument(raw, "fallback");
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.value.name, "aws-deploy");
      assert.equal(parsed.value.description, "Build and deploy for AWS: ECS and Lambda");
      assert.equal(parsed.value.shortDescription, "Deploy AWS: ECS");
      assert.deepEqual(parsed.value.allowedTools, ["read", "edit", "shell"]);
      assert.match(parsed.value.body, /Run terraform plan\./);
    }
    assert.ok(repairFrontmatterScalarFields("description: A: B")?.includes("'A: B'"));

    // Flow mappings/sequences must NOT be corrupted by scalar repair!
    const flowDoc = [
      "---",
      "name: flow-skill",
      "description: Use AWS: ECS safely",
      "metadata: { short-description: AWS ECS }",
      "---",
      "Body",
    ].join("\n");
    const parsedFlow = parseSkillDocument(flowDoc, "fallback");
    assert.equal(parsedFlow.ok, true);
    if (parsedFlow.ok) {
      assert.equal(parsedFlow.value.shortDescription, "AWS ECS");
    }

    // Names containing spaces/invalid chars are rejected.
    const badName = parseSkillDocument("---\nname: bad name!\ndescription: x\n---\nBody", "fallback");
    assert.equal(badName.ok, false);
  });

  it("discovers Sokami & project skills with `.sokami/skills > .agents/skills > .claude/skills > .codex/skills > Sokami` precedence", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-skills-")));
    const dataDir = join(root, "data");
    const project = join(root, "repo");
    try {
      const writeSkill = (dir: string, name: string, desc: string, extraFile?: string): void => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\nBody for ${desc}\n`);
        if (extraFile !== undefined) {
          mkdirSync(join(dir, "references"), { recursive: true });
          writeFileSync(join(dir, "references", extraFile), `ref:${desc}`);
        }
      };

      writeSkill(join(dataDir, "skills", "shared"), "shared", "from sokami global");
      writeSkill(join(project, ".codex", "skills", "shared"), "shared", "from project codex");
      writeSkill(join(project, ".claude", "skills", "shared"), "shared", "from project claude");
      writeSkill(join(project, ".agents", "skills", "shared"), "shared", "from project agents", "guide.md");
      writeSkill(join(project, ".claude", "skills", "claude-only"), "claude-only", "only in claude dir");

      const roots = buildSkillRoots({ dataDir, cwd: project });
      const discovered = discoverSkills(roots, new Set(), { managedSkillsDir: join(dataDir, "skills") });
      const winner = discovered.activeByName.get("shared");
      assert.ok(winner !== undefined);
      assert.equal(winner.description, "from project agents");
      assert.equal(winner.sourceLabel, ".agents/skills");

      const shadowed = discovered.skills.filter((s) => s.name === "shared" && s.shadowedBy !== undefined);
      assert.equal(shadowed.length, 3);
      assert.ok(discovered.activeByName.has("claude-only"));

      const detail = loadSkillDetail(winner);
      assert.deepEqual(detail.files, ["references/guide.md"]);
      const readOk = readSkillCompanionFile(detail.baseDir, "references/guide.md");
      assert.equal(readOk.ok, true);
      if (readOk.ok) assert.equal(readOk.content, "ref:from project agents");

      // Path traversal must be rejected.
      const escaped = readSkillCompanionFile(detail.baseDir, "../../../../etc/passwd");
      assert.equal(escaped.ok, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks SKILL.md symbolic links that escape the skill root directory", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-skills-sym-")));
    const skillsDir = join(root, "skills");
    const outside = join(root, "outside");
    try {
      mkdirSync(join(skillsDir, "sneaky"), { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "evil.md"), "---\nname: evil\ndescription: escaped\n---\nsecret");
      try {
        symlinkSync(join(outside, "evil.md"), join(skillsDir, "sneaky", "SKILL.md"), "file");
      } catch {
        // Skip symlink creation assertion on environments lacking symlink privilege; test dir junction instead.
        symlinkSync(outside, join(skillsDir, "sneaky-dir"), process.platform === "win32" ? "junction" : "dir");
        writeFileSync(join(outside, "SKILL.md"), "---\nname: evil\ndescription: escaped\n---\nsecret");
      }
      const discovered = discoverSkills([{ dir: skillsDir, source: "project", label: "test" }], new Set());
      assert.equal(discovered.activeByName.has("evil"), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never auto-imports external tool skills; discovers & deduplicates them read-only and supports explicit import & removal", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-skills-ext-")));
    const fakeHome = join(root, "home");
    const dataDir = join(root, "data");
    const outsideDir = join(root, "outside", "sneaky");
    const store = new Map<string, unknown>([
      ["skills.extraDirs", []],
      ["skills.disabledKeys", []],
      ["skills.trustedProjectDigests", {}],
    ]);
    const ctx = new Context();
    const svc = new SkillsService(ctx, {
      getDataDir: () => dataDir,
      getProjects: () => undefined,
      getSettings: () => ({
        get: (k) => store.get(k) as never,
        set: (k, v) => {
          store.set(k, v);
        },
      }),
      getRpc: () => undefined,
      homeDir: fakeHome,
    });
    try {
      const content = "---\nname: alipay-aipay\ndescription: Alipay integration skill\n---\nSteps to integrate.\n";
      for (const toolDir of [".agents", ".claude", ".codex"]) {
        const dir = join(fakeHome, toolDir, "skills", "alipay-aipay");
        mkdirSync(join(dir, "refs"), { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), content);
        writeFileSync(join(dir, "refs", "api.md"), "API doc");
      }
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, "SKILL.md"), "---\nname: rogue\ndescription: outside\n---\nNope");

      // 1. Before explicit import: external skills MUST NOT be active, injected, or slash-invocable!
      const before = svc.list();
      assert.equal(before.skills.length, 0);
      assert.equal(svc.renderCatalogForContext(), null);
      assert.equal(svc.resolveSlashInvocation("/alipay-aipay hello"), null);

      // 2. Identical copies across .agents/.claude/.codex collapse into ONE candidate with all 3 origins!
      assert.equal(before.externalCandidates.length, 1);
      const cand = before.externalCandidates[0];
      assert.ok(cand !== undefined);
      assert.equal(cand.name, "alipay-aipay");
      assert.equal(cand.importStatus, "not_imported");
      assert.equal(cand.companionFileCount, 1);
      assert.deepEqual(
        cand.origins.map((o) => o.rootId),
        ["agents", "claude", "codex"],
      );

      // 3. Importing arbitrary paths outside known external roots is strictly rejected!
      assert.throws(() => svc.importExternal([outsideDir]), /known external skills directory/i);

      // 4. Explicit import copies SKILL.md + companion files into `<dataDir>/skills/alipay-aipay` and activates it!
      const imp = svc.importExternal([cand.sourceBaseDir]);
      assert.deepEqual(imp.imported, ["alipay-aipay"]);
      assert.deepEqual(imp.skipped, []);

      const afterImport = svc.list();
      assert.equal(afterImport.skills.length, 1);
      assert.equal(afterImport.skills[0]?.managed, true);
      assert.equal(afterImport.externalCandidates[0]?.importStatus, "imported");
      assert.ok(svc.renderCatalogForContext()?.includes("**alipay-aipay**"));
      assert.equal(svc.readCompanionFile("alipay-aipay", "refs/api.md"), "API doc");

      // 5. Updating the external source marks candidate as `update_available` and supports overwrite import.
      writeFileSync(
        join(fakeHome, ".agents", "skills", "alipay-aipay", "SKILL.md"),
        "---\nname: alipay-aipay\ndescription: Alipay integration skill v2\n---\nUpdated steps.\n",
      );
      svc.invalidate();
      const updatedCandidates = svc.list().externalCandidates.filter((c) => c.name === "alipay-aipay");
      const v2 = updatedCandidates.find((c) => c.description.includes("v2"));
      assert.ok(v2 !== undefined);
      assert.equal(v2.importStatus, "update_available");

      // Without overwrite, existing managed skill is skipped safely.
      assert.deepEqual(svc.importExternal([v2.sourceBaseDir]).skipped, ["alipay-aipay"]);
      // With overwrite, Sokami's managed copy updates cleanly.
      assert.deepEqual(svc.importExternal([v2.sourceBaseDir], { overwrite: true }).imported, ["alipay-aipay"]);
      assert.ok(svc.renderCatalogForContext()?.includes("v2"));

      // 6. Removing from Sokami deletes `<dataDir>/skills/alipay-aipay` WITHOUT touching external folders!
      svc.removeManaged("alipay-aipay");
      assert.equal(svc.list().skills.length, 0);
      assert.equal(existsSync(join(fakeHome, ".agents", "skills", "alipay-aipay", "SKILL.md")), true);
    } finally {
      svc.disposeWatchers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces project skills Trust-by-Digest, prevents untrusted shadowing, honors disableModelInvocation & disable switches", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-skills-svc-")));
    const fakeHome = join(root, "home");
    const dataDir = join(root, "data");
    const project = join(root, "repo");
    const store = new Map<string, unknown>([
      ["skills.extraDirs", []],
      ["skills.disabledKeys", []],
      ["skills.trustedProjectDigests", {}],
    ]);
    const ctx = new Context();
    const svc = new SkillsService(ctx, {
      getDataDir: () => dataDir,
      getProjects: () => undefined,
      getSettings: () => ({
        get: (k) => store.get(k) as never,
        set: (k, v) => {
          store.set(k, v);
        },
      }),
      getRpc: () => undefined,
      homeDir: fakeHome,
    });
    try {
      // Sokami global managed skill `review-pr`
      const userSkillDir = join(dataDir, "skills", "review-pr");
      mkdirSync(userSkillDir, { recursive: true });
      writeFileSync(
        join(userSkillDir, "SKILL.md"),
        "---\nname: review-pr\ndescription: Trusted user global review\n---\nUser global instructions.\n",
      );

      // Project skill with the same name `review-pr` + a manual-only skill with companion file
      const skillDir = join(project, ".agents", "skills", "review-pr");
      mkdirSync(join(skillDir, "refs"), { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: review-pr\ndescription: Review pull requests carefully\n---\nCheck tests and edge cases.\n",
      );
      writeFileSync(join(skillDir, "refs", "checklist.md"), "Checklist body");

      const manualDir = join(project, ".agents", "skills", "manual-only");
      mkdirSync(join(manualDir, "refs"), { recursive: true });
      writeFileSync(
        join(manualDir, "SKILL.md"),
        "---\nname: manual-only\ndescription: Manual only skill\ndisable-model-invocation: true\n---\nManual body.\n",
      );
      writeFileSync(join(manualDir, "refs", "secret.md"), "Manual secret");

      // 1. Before trusting project: untrusted project skill MUST NOT inject or shadow user global skill!
      const beforeList = svc.list({ cwd: project });
      assert.equal(beforeList.projectTrust?.trusted, false);
      assert.equal(beforeList.activeByName.get("review-pr")?.source, "user");
      const beforeCatalog = svc.renderCatalogForContext({ cwd: project });
      assert.ok(beforeCatalog?.includes("Trusted user global review"));
      assert.equal(beforeCatalog?.includes("Review pull requests carefully"), false);

      // 2. After trusting project by exact SHA-256 digest: project skill activates!
      assert.ok(beforeList.projectTrust !== null);
      svc.trustCwd(project, beforeList.projectTrust.digest);

      const catalog = svc.renderCatalogForContext({ cwd: project });
      assert.ok(catalog?.includes("**review-pr** [project]: Review pull requests carefully"));
      assert.equal(catalog?.includes("manual-only"), false);

      const slash = svc.resolveSlashInvocation("/review-pr please inspect src/app.ts", { cwd: project });
      assert.ok(slash !== null);
      assert.equal(slash.skillName, "review-pr");
      assert.match(slash.contextText, /Check tests and edge cases\./);

      // 3. `enforceModelAccess: true` blocks `disable-model-invocation: true` companion file reads!
      assert.throws(
        () => svc.readCompanionFile("manual-only", "refs/secret.md", { cwd: project, enforceModelAccess: true }),
        /disables automatic model invocation/i,
      );

      // 4. Disabling skill blocks catalog, slash invocation, AND companion file read via model tool!
      const listed = svc.list({ cwd: project });
      const entry = listed.activeByName.get("review-pr");
      assert.ok(entry !== undefined);
      svc.setEnabled(entry.key, false);

      assert.equal(svc.renderCatalogForContext({ cwd: project }), null);
      assert.equal(svc.resolveSlashInvocation("/review-pr again", { cwd: project }), null);
      assert.throws(
        () => svc.readCompanionFile("review-pr", "refs/checklist.md", { cwd: project, enforceModelAccess: true }),
        /disabled/i,
      );
    } finally {
      svc.disposeWatchers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps hashes consistent with dotfiles, restricts managed flag to direct matching dirs, and invalidates after partial batch failure", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-skills-edge-")));
    const fakeHome = join(root, "home");
    const dataDir = join(root, "data");
    const store = new Map<string, unknown>([
      ["skills.extraDirs", []],
      ["skills.disabledKeys", []],
      ["skills.trustedProjectDigests", {}],
    ]);
    const ctx = new Context();
    const svc = new SkillsService(ctx, {
      getDataDir: () => dataDir,
      getProjects: () => undefined,
      getSettings: () => ({
        get: (k) => store.get(k) as never,
        set: (k, v) => {
          store.set(k, v);
        },
      }),
      getRpc: () => undefined,
      homeDir: fakeHome,
    });
    try {
      // External skill containing dotfiles (.gitignore / .DS_Store) plus a real companion file.
      const extDir = join(fakeHome, ".claude", "skills", "dot-skill");
      mkdirSync(join(extDir, "refs"), { recursive: true });
      writeFileSync(join(extDir, "SKILL.md"), "---\nname: dot-skill\ndescription: Skill with dotfiles\n---\nBody.\n");
      writeFileSync(join(extDir, ".gitignore"), "node_modules/\n");
      writeFileSync(join(extDir, ".DS_Store"), "junk");
      writeFileSync(join(extDir, "refs", "guide.md"), "Guide");

      // Second invalid path for testing partial batch failure invalidation.
      const badDir = join(fakeHome, ".claude", "skills", "missing-skill");

      // Populate cache before batch import.
      const before = svc.list();
      assert.equal(before.skills.length, 0);
      assert.equal(before.externalCandidates.length, 1);

      // Batch import where item #1 succeeds and item #2 fails must STILL invalidate cache.
      assert.throws(() => svc.importExternal([extDir, badDir]));
      const afterPartial = svc.list();
      assert.equal(afterPartial.skills.length, 1);
      assert.equal(afterPartial.skills[0]?.name, "dot-skill");
      assert.equal(afterPartial.skills[0]?.managed, true);
      // Dotfiles ignored identically by hash & import -> status is `imported`, NOT stuck on `update_available`!
      assert.equal(afterPartial.externalCandidates[0]?.importStatus, "imported");

      // Nested or folder-name-mismatched skills under `<dataDir>/skills` must NOT be marked `managed: true`.
      const nestedDir = join(dataDir, "skills", "pack", "dot-skill");
      mkdirSync(nestedDir, { recursive: true });
      writeFileSync(join(nestedDir, "SKILL.md"), "---\nname: dot-skill\ndescription: Nested copy\n---\nNested.\n");
      const mismatchDir = join(dataDir, "skills", "custom-folder");
      mkdirSync(mismatchDir, { recursive: true });
      writeFileSync(
        join(mismatchDir, "SKILL.md"),
        "---\nname: alias-skill\ndescription: Mismatched dir\n---\nAlias.\n",
      );
      svc.invalidate();
      const listed = svc.list();
      const nested = listed.skills.find((s) => s.description === "Nested copy");
      const alias = listed.skills.find((s) => s.name === "alias-skill");
      assert.ok(nested !== undefined);
      assert.equal(nested.managed, undefined);
      assert.ok(alias !== undefined);
      assert.equal(alias.managed, undefined);
    } finally {
      svc.disposeWatchers();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
