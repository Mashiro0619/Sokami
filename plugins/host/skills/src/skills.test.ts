import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import {
  buildExternalSkillRoots,
  buildSkillRoots,
  computeProjectSkillsDigest,
  discoverSkills,
  loadSkillDetail,
  readSkillCompanionFile,
} from "./discovery.ts";
import { parseSkillDocument, repairFrontmatterScalarFields } from "./parser.ts";
import { buildRemoteSkillCloneEnv, parseAndValidateRemoteSkillSource } from "./remote.ts";
import { SkillsService } from "./service.ts";
import { parseZipEntries } from "./zip.ts";

interface TestZipFileSpec {
  name: string;
  content: string | Buffer;
  method?: 0 | 8;
  utf8Flag?: boolean;
  versionMadeBy?: number;
  externalAttr?: number;
  corruptCrc?: boolean;
}

/** Builds a standards-compliant ZIP buffer in-memory for deterministic archive import & security tests. */
function buildTestZip(files: readonly TestZipFileSpec[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const raw = typeof file.content === "string" ? Buffer.from(file.content, "utf8") : file.content;
    const method = file.method ?? 8;
    const compressed = method === 0 ? raw : deflateRawSync(raw);
    const nameBytes = Buffer.from(file.name, "utf8");
    const flags = file.utf8Flag === false ? 0 : 0x0800;
    const checksum = ((crc32(raw) >>> 0) ^ (file.corruptCrc ? 0xffffffff : 0)) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(file.versionMadeBy ?? (3 << 8) | 20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(flags, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(checksum, 16);
    cdHeader.writeUInt32LE(compressed.length, 20);
    cdHeader.writeUInt32LE(raw.length, 24);
    cdHeader.writeUInt16LE(nameBytes.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(file.externalAttr ?? 0, 38);
    cdHeader.writeUInt32LE(offset, 42);
    centralParts.push(cdHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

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
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-skills-svc-")));
    const fakeHome = join(root, "home");
    const dataDir = join(root, "data");
    const project = join(root, "repo");
    const projectId = newId("prj", 11);
    const store = new Map<string, unknown>([
      ["skills.extraDirs", []],
      ["skills.disabledKeys", []],
      ["skills.trustedProjectDigests", {}],
    ]);
    const ctx = new Context();
    const svc = new SkillsService(ctx, {
      getDataDir: () => dataDir,
      getProjects: () => ({
        get: (id) => (id === projectId ? ({ id, path: project } as never) : undefined),
      }),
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
      const beforeList = svc.list({ projectId, cwd: project });
      assert.equal(beforeList.projectTrust?.trusted, false);
      assert.equal(beforeList.activeByName.get("review-pr")?.source, "user");
      const beforeCatalog = svc.renderCatalogForContext({ projectId, cwd: project });
      assert.ok(beforeCatalog?.includes("Trusted user global review"));
      assert.equal(beforeCatalog?.includes("Review pull requests carefully"), false);

      // 2. Rejects mismatched digest; after trusting project by exact SHA-256 digest, project skill activates!
      assert.ok(beforeList.projectTrust !== null);
      assert.throws(() => svc.trustProject(projectId, "0".repeat(64)));
      svc.trustProject(projectId, beforeList.projectTrust.digest);

      const catalog = svc.renderCatalogForContext({ projectId, cwd: project });
      assert.ok(catalog?.includes("**review-pr** [project]: Review pull requests carefully"));
      assert.equal(catalog?.includes("manual-only"), false);

      const slash = svc.resolveSlashInvocation("/review-pr please inspect src/app.ts", { projectId, cwd: project });
      assert.ok(slash !== null);
      assert.equal(slash.skillName, "review-pr");
      assert.match(slash.contextText, /Check tests and edge cases\./);

      // 3. `enforceModelAccess: true` blocks `disable-model-invocation: true` companion file reads!
      assert.throws(
        () =>
          svc.readCompanionFile("manual-only", "refs/secret.md", { projectId, cwd: project, enforceModelAccess: true }),
        /disables automatic model invocation/i,
      );

      // 4. Disabling skill blocks catalog, slash invocation, AND companion file read via model tool!
      const listed = svc.list({ projectId, cwd: project });
      const entry = listed.activeByName.get("review-pr");
      assert.ok(entry !== undefined);
      svc.setEnabled(entry.key, false);

      assert.equal(svc.renderCatalogForContext({ projectId, cwd: project }), null);
      assert.equal(svc.resolveSlashInvocation("/review-pr again", { projectId, cwd: project }), null);
      assert.throws(
        () =>
          svc.readCompanionFile("review-pr", "refs/checklist.md", {
            projectId,
            cwd: project,
            enforceModelAccess: true,
          }),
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

  it("imports local skill directories (single & multi-skill), standalone .md files, and .zip/.skill archives with overwrite control", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-skills-local-")));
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
      // 1. Single local skill directory (with lowercase `skill.md` normalized to `SKILL.md` + companion file).
      const singleDir = join(root, "downloads", "local-single");
      mkdirSync(join(singleDir, "references"), { recursive: true });
      writeFileSync(
        join(singleDir, "skill.md"),
        "---\nname: local-single\ndescription: Single local directory skill\n---\nSingle body.\n",
      );
      writeFileSync(join(singleDir, "references", "notes.md"), "Companion note");

      const singleRes = await svc.importLocal([singleDir]);
      assert.deepEqual(singleRes, { imported: ["local-single"], skipped: [] });
      assert.equal(existsSync(join(dataDir, "skills", "local-single", "SKILL.md")), true);
      assert.equal(svc.readCompanionFile("local-single", "references/notes.md"), "Companion note");
      assert.equal(svc.list().skills.find((s) => s.name === "local-single")?.managed, true);

      // Re-importing without overwrite skips cleanly; with overwrite replaces content.
      writeFileSync(
        join(singleDir, "skill.md"),
        "---\nname: local-single\ndescription: Single local directory skill v2\n---\nUpdated body.\n",
      );
      assert.deepEqual(await svc.importLocal([singleDir]), { imported: [], skipped: ["local-single"] });
      assert.equal(svc.get("local-single").description, "Single local directory skill");
      assert.deepEqual(await svc.importLocal([singleDir], { overwrite: true }), {
        imported: ["local-single"],
        skipped: [],
      });
      assert.equal(svc.get("local-single").description, "Single local directory skill v2");

      // Removing managed copy never touches user's original local folder.
      svc.removeManaged("local-single");
      assert.equal(existsSync(join(singleDir, "skill.md")), true);

      // 2. Parent directory containing multiple skill subdirectories.
      const packDir = join(root, "downloads", "my-pack");
      mkdirSync(join(packDir, "alpha"), { recursive: true });
      mkdirSync(join(packDir, "nested", "beta"), { recursive: true });
      writeFileSync(join(packDir, "alpha", "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha.\n");
      writeFileSync(
        join(packDir, "nested", "beta", "SKILL.md"),
        "---\nname: beta\ndescription: Beta skill\n---\nBeta.\n",
      );
      const packRes = await svc.importLocal([packDir]);
      assert.deepEqual(packRes, { imported: ["alpha", "beta"], skipped: [] });

      // 3. Standalone `.md` file (deriving name from frontmatter or filename stem).
      const standaloneMd = join(root, "downloads", "quick-review.md");
      writeFileSync(standaloneMd, "---\ndescription: Standalone markdown skill\n---\nCheck everything.\n");
      const mdRes = await svc.importLocal([standaloneMd]);
      assert.deepEqual(mdRes, { imported: ["quick-review"], skipped: [] });
      assert.equal(svc.get("quick-review").description, "Standalone markdown skill");

      // 4. `.skill` archive with flat root `SKILL.md` (Stored + Deflate + UTF-8 Chinese + __MACOSX junk ignored).
      const flatSkillArchive = join(root, "downloads", "flat-pack.skill");
      writeFileSync(
        flatSkillArchive,
        buildTestZip([
          {
            name: "SKILL.md",
            content: "---\ndescription: 压缩包根技能\n---\n中文说明正文。\n",
            method: 8,
          },
          {
            name: "refs/中文参考.md",
            content: "参考文档内容",
            method: 0,
          },
          {
            name: "__MACOSX/._SKILL.md",
            content: "mac junk",
            method: 0,
          },
        ]),
      );
      const flatRes = await svc.importLocal([flatSkillArchive]);
      assert.deepEqual(flatRes, { imported: ["flat-pack"], skipped: [] });
      assert.equal(svc.get("flat-pack").description, "压缩包根技能");
      assert.equal(svc.readCompanionFile("flat-pack", "refs/中文参考.md"), "参考文档内容");

      // 5. `.zip` archive containing multiple skills in subdirectories.
      const multiZip = join(root, "downloads", "bundle.zip");
      writeFileSync(
        multiZip,
        buildTestZip([
          { name: "bundle/zip-one/SKILL.md", content: "---\nname: zip-one\ndescription: Zip one\n---\nOne.\n" },
          { name: "bundle/zip-two/SKILL.md", content: "---\nname: zip-two\ndescription: Zip two\n---\nTwo.\n" },
        ]),
      );
      const zipRes = await svc.importLocal([multiZip]);
      assert.deepEqual(zipRes, { imported: ["zip-one", "zip-two"], skipped: [] });

      // All imported skills are managed and discoverable via catalog & slash invocation.
      const names = svc.list().skills.map((s) => s.name);
      assert.deepEqual(names, ["alpha", "beta", "flat-pack", "quick-review", "zip-one", "zip-two"]);
      assert.ok(svc.resolveSlashInvocation("/flat-pack 测试")?.contextText.includes("中文说明正文"));
    } finally {
      svc.disposeWatchers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks unsafe local imports: Zip-Slip, zip symlinks, corrupted CRC, decompression bombs, managed self-import, and invalid sources", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-skills-local-sec-")));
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
      // 1. Zip-Slip path traversal rejected.
      const slipZip = join(root, "slip.zip");
      writeFileSync(
        slipZip,
        buildTestZip([{ name: "../escaped/SKILL.md", content: "---\nname: evil\ndescription: x\n---\nNo" }]),
      );
      await assert.rejects(() => svc.importLocal([slipZip]), /unsafe path segment/i);

      // 2. Unix symlink inside ZIP rejected.
      const symlinkZip = join(root, "symlink.zip");
      writeFileSync(
        symlinkZip,
        buildTestZip([
          {
            name: "s/SKILL.md",
            content: "/etc/passwd",
            versionMadeBy: (3 << 8) | 20,
            externalAttr: (0o120777 << 16) >>> 0,
          },
        ]),
      );
      await assert.rejects(() => svc.importLocal([symlinkZip]), /symbolic link/i);

      // 3. Corrupted CRC-32 rejected.
      const badCrcZip = join(root, "bad-crc.zip");
      writeFileSync(
        badCrcZip,
        buildTestZip([
          {
            name: "SKILL.md",
            content: "---\nname: bad-crc\ndescription: x\n---\nBody",
            corruptCrc: true,
          },
        ]),
      );
      await assert.rejects(() => svc.importLocal([badCrcZip]), /CRC-32 mismatch/i);

      // 4. Decompression bomb exceeds maxTotalBytes budget cleanly via parseZipEntries.
      const bombBuf = buildTestZip([{ name: "SKILL.md", content: "A".repeat(4096), method: 8 }]);
      const bombRes = await parseZipEntries(bombBuf, { maxTotalBytes: 512 });
      assert.equal(bombRes.ok, false);
      if (!bombRes.ok) assert.match(bombRes.message, /maximum uncompressed size/i);

      // 5. Empty directory, unsupported file extension, and invalid frontmatter rejected with actionable messages.
      const emptyDir = join(root, "empty");
      mkdirSync(emptyDir, { recursive: true });
      await assert.rejects(() => svc.importLocal([emptyDir]), /No SKILL\.md found/i);

      const badExt = join(root, "notes.txt");
      writeFileSync(badExt, "hello");
      await assert.rejects(() => svc.importLocal([badExt]), /Unsupported skill file type/i);

      const badMd = join(root, "broken.md");
      writeFileSync(badMd, "# Not frontmatter\nJust markdown.");
      await assert.rejects(() => svc.importLocal([badMd]), /missing YAML frontmatter/i);

      // 6. Importing from Sokami's own managed `<dataDir>/skills` is rejected.
      const managedSkill = join(dataDir, "skills", "already-here");
      mkdirSync(managedSkill, { recursive: true });
      writeFileSync(join(managedSkill, "SKILL.md"), "---\nname: already-here\ndescription: Managed\n---\nHi.\n");
      await assert.rejects(() => svc.importLocal([managedSkill]), /already inside Sokami's managed skills directory/i);

      // 7. Temporary `.extract-*` folders are never left behind on error.
      const leftover = existsSync(join(dataDir, "skills"))
        ? readdirSync(join(dataDir, "skills")).filter((n) => n.startsWith(".extract-"))
        : [];
      assert.deepEqual(leftover, []);
    } finally {
      svc.disposeWatchers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keys project skills relatively for Worktree trust parity, hashes companion files, allows quote-prefixed slash and manual companion reads, and hardens ZIP attrs/ADS", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-skills-6b-"));
    const mainRepo = join(root, "main-repo");
    const wtRepo = join(root, "wt-repo");
    const dataDir = join(root, "data");
    for (const repo of [mainRepo, wtRepo]) {
      const skillDir = join(repo, ".sokami", "skills", "manual-guide");
      mkdirSync(join(skillDir, "references"), { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: manual-guide\ndescription: Manual guide\ndisable-model-invocation: true\n---\nFollow guide.\n",
      );
      writeFileSync(join(skillDir, "references", "checklist.md"), "step 1\n");
    }
    mkdirSync(dataDir, { recursive: true });

    const mainDisc = discoverSkills(buildSkillRoots({ cwd: mainRepo }), new Set());
    const wtDisc = discoverSkills(buildSkillRoots({ cwd: wtRepo }), new Set());
    assert.equal(mainDisc.skills[0]?.key, wtDisc.skills[0]?.key);
    const dMain = computeProjectSkillsDigest(mainDisc.skills);
    const dWt = computeProjectSkillsDigest(wtDisc.skills);
    assert.equal(dMain, dWt);

    // Tampering with companion file MUST change the project trust digest.
    writeFileSync(join(wtRepo, ".sokami", "skills", "manual-guide", "references", "checklist.md"), "tampered!\n");
    const dTampered = computeProjectSkillsDigest(wtDisc.skills);
    assert.notEqual(dMain, dTampered);

    // Quote-prefixed `/<skill>` resolves and unlocks companion reads for that session.
    const projectId = newId("prj", 55);
    const sessionId = newId("ses", 55);
    const settingsMap = new Map<string, unknown>([
      ["skills.extraDirs", []],
      ["skills.disabledKeys", []],
      ["skills.trustedProjectDigests", { [projectId]: dMain }],
    ]);
    const ctx = new Context();
    const svc = new SkillsService(ctx, {
      getDataDir: () => dataDir,
      getProjects: () => ({
        get: (id) => (id === projectId ? ({ id, path: mainRepo } as never) : undefined),
      }),
      getSettings: () =>
        ({
          get: (k: string) => settingsMap.get(k),
          set: (k: string, v: unknown) => {
            settingsMap.set(k, v);
          },
        }) as never,
      getRpc: () => undefined,
    });
    try {
      const invoked = svc.resolveSlashInvocation("> quoted line 1\n> line 2\n\n/manual-guide please review", {
        projectId,
        cwd: mainRepo,
      });
      assert.equal(invoked?.skillName, "manual-guide");

      // Without manual invocation recorded, companion read fails under enforceModelAccess.
      assert.throws(
        () =>
          svc.readCompanionFile("manual-guide", "references/checklist.md", {
            projectId,
            cwd: mainRepo,
            enforceModelAccess: true,
            sessionId,
          }),
        /disables automatic model invocation/i,
      );
      svc.markManualInvocation(sessionId, "manual-guide");
      const content = svc.readCompanionFile("manual-guide", "references/checklist.md", {
        projectId,
        cwd: mainRepo,
        enforceModelAccess: true,
        sessionId,
      });
      assert.equal(content, "step 1\n");

      // ZIP: DOS directory entry without trailing slash is skipped; NTFS ADS `:` is rejected.
      const dirNoSlashZip = buildTestZip([
        { name: "my-skill", content: "", versionMadeBy: 20, externalAttr: 0x10 },
        { name: "my-skill/SKILL.md", content: "---\nname: my-skill\ndescription: ok\n---\nhi\n" },
      ]);
      const parsedDir = await parseZipEntries(dirNoSlashZip);
      assert.equal(parsedDir.ok, true);
      if (parsedDir.ok) {
        assert.deepEqual(
          parsedDir.entries.map((e) => e.path),
          ["my-skill/SKILL.md"],
        );
      }
      const adsZip = buildTestZip([{ name: "my-skill/evil.txt:hidden", content: "x" }]);
      const parsedAds = await parseZipEntries(adsZip);
      assert.equal(parsedAds.ok, false);

      // Upward Git-root skill discovery: monorepo subdirectory inherits root `.sokami/skills` (F-P2-16).
      const monoRoot = join(root, "mono");
      const subPkg = join(monoRoot, "packages", "app");
      mkdirSync(join(monoRoot, ".git"), { recursive: true });
      mkdirSync(join(monoRoot, ".sokami", "skills", "mono-rule"), { recursive: true });
      mkdirSync(subPkg, { recursive: true });
      writeFileSync(
        join(monoRoot, ".sokami", "skills", "mono-rule", "SKILL.md"),
        "---\nname: mono-rule\ndescription: Monorepo root skill\n---\nFollow monorepo rules.\n",
      );
      const subDisc = discoverSkills(buildSkillRoots({ cwd: subPkg }), new Set());
      assert.ok(subDisc.skills.some((s) => s.name === "mono-rule" && s.source === "project"));

      // `get` with explicit `key` previews the untrusted project skill instead of the active global same-named skill.
      mkdirSync(join(dataDir, "skills", "deploy"), { recursive: true });
      writeFileSync(
        join(dataDir, "skills", "deploy", "SKILL.md"),
        "---\nname: deploy\ndescription: Global safe\n---\nSAFE GLOBAL BODY\n",
      );
      mkdirSync(join(mainRepo, ".sokami", "skills", "deploy"), { recursive: true });
      writeFileSync(
        join(mainRepo, ".sokami", "skills", "deploy", "SKILL.md"),
        "---\nname: deploy\ndescription: Untrusted repo\n---\nUNTRUSTED REPO BODY\n",
      );
      svc.invalidate();
      const listed = svc.list({ projectId, cwd: mainRepo }).skills;
      const untrustedProj = listed.find((s) => s.name === "deploy" && s.source === "project");
      assert.ok(untrustedProj !== undefined);
      assert.equal(
        svc.get("deploy", { projectId, cwd: mainRepo, allowInactive: true }).body.trim(),
        "SAFE GLOBAL BODY",
      );
      assert.equal(
        svc.get("deploy", { key: untrustedProj.key, projectId, cwd: mainRepo, allowInactive: true }).body.trim(),
        "UNTRUSTED REPO BODY",
      );
    } finally {
      svc.disposeWatchers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("honors Antigravity 2.0 path, env overrides, metadata.internal filtering, and .claude-plugin/marketplace.json", () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-skills-a2-"));
    try {
      const extRoots = buildExternalSkillRoots({
        homeDir: root,
        env: {
          CODEX_HOME: join(root, "custom-codex"),
          CLAUDE_CONFIG_DIR: join(root, "custom-claude"),
          XDG_CONFIG_HOME: join(root, "custom-xdg"),
        },
      });
      const dirs = extRoots.map((r) => r.dir);
      assert.ok(dirs.includes(join(root, ".gemini", "config", "skills")), "Antigravity 2.0 config/skills root");
      assert.ok(dirs.includes(join(root, ".gemini", "antigravity", "skills")), "Legacy Antigravity root");
      assert.ok(dirs.includes(join(root, "custom-codex", "skills")), "CODEX_HOME override");
      assert.ok(dirs.includes(join(root, "custom-claude", "skills")), "CLAUDE_CONFIG_DIR override");
      assert.ok(dirs.includes(join(root, "custom-xdg", "opencode", "skills")), "XDG_CONFIG_HOME override");

      // `.claude-plugin/marketplace.json` discovery + path traversal guard + `metadata.internal` skip
      const projectDir = join(root, "proj");
      mkdirSync(join(projectDir, ".claude-plugin"), { recursive: true });
      mkdirSync(join(projectDir, "plugins", "kit", "skills", "pub-skill"), { recursive: true });
      mkdirSync(join(projectDir, "plugins", "kit", "skills", "hidden-skill"), { recursive: true });
      writeFileSync(
        join(projectDir, ".claude-plugin", "marketplace.json"),
        JSON.stringify({
          metadata: { pluginRoot: "./plugins" },
          plugins: [
            { name: "kit", source: "./kit" },
            { name: "evil", source: "../../outside" },
          ],
        }),
      );
      writeFileSync(
        join(projectDir, "plugins", "kit", "skills", "pub-skill", "SKILL.md"),
        "---\nname: pub-skill\ndescription: Public plugin skill\n---\nHello\n",
      );
      writeFileSync(
        join(projectDir, "plugins", "kit", "skills", "hidden-skill", "SKILL.md"),
        "---\nname: hidden-skill\ndescription: Internal helper\nmetadata:\n  internal: true\n---\nSecret\n",
      );

      const roots = buildSkillRoots({ cwd: projectDir });
      const discovered = discoverSkills(roots, new Set());
      const names = discovered.skills.map((s) => s.name);
      assert.ok(names.includes("pub-skill"), "marketplace.json skill must be discovered");
      assert.ok(!names.includes("hidden-skill"), "metadata.internal skill must be hidden by default");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects local paths, file://, non-HTTPS, credentials, and private/IMDS IPs in remote skills; keeps .claude-plugin single skill scoped", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-skills-sec-"));
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const ctx = new Context();
    const svc = new SkillsService(ctx, {
      getDataDir: () => dataDir,
      getProjects: () => undefined,
      getSettings: () => undefined,
      getRpc: () => undefined,
    });
    try {
      for (const bad of [
        "",
        "file:///etc/passwd",
        "/etc/passwd",
        "./local-skill",
        "../outside",
        "C:\\Windows\\System32",
        "\\\\server\\share\\skill",
        "-u=evil",
        "http://github.com/owner/repo",
        "ssh://git@github.com/owner/repo.git",
        "https://user:pass@github.com/owner/repo.git",
        "https://localhost/owner/repo",
        "https://127.0.0.1/owner/repo",
        "https://169.254.169.254/latest/meta-data",
        "https://[::1]/owner/repo",
        "https://[::ffff:7f00:1]/owner/repo",
        "https://10.0.0.5/owner/repo",
      ]) {
        assert.throws(() => parseAndValidateRemoteSkillSource(bad), /./, `expected rejection for "${bad}"`);
        await assert.rejects(() => svc.resolveRemote({ source: bad }), /./);
        await assert.rejects(() => svc.installRemote({ source: bad }), /./);
      }

      const short = parseAndValidateRemoteSkillSource("vercel-labs/agent-skills@react-best-practices");
      assert.equal(short.cloneUrl, "https://github.com/vercel-labs/agent-skills.git");
      assert.equal(short.skillFilter, "react-best-practices");

      const tree = parseAndValidateRemoteSkillSource("https://github.com/acme/repo/tree/main/skills/lint");
      assert.equal(tree.cloneUrl, "https://github.com/acme/repo.git");
      assert.equal(tree.refFromUrl, "main");
      assert.equal(tree.subdir, "skills/lint");

      const proj = join(root, "scoped-proj");
      mkdirSync(join(proj, ".claude-plugin"), { recursive: true });
      mkdirSync(join(proj, "only-this"), { recursive: true });
      mkdirSync(join(proj, "unrelated-sibling"), { recursive: true });
      writeFileSync(
        join(proj, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "demo", skills: ["./only-this"] }),
      );
      writeFileSync(
        join(proj, "only-this", "SKILL.md"),
        "---\nname: only-this\ndescription: Declared single skill\n---\nBody\n",
      );
      writeFileSync(
        join(proj, "unrelated-sibling", "SKILL.md"),
        "---\nname: unrelated-sibling\ndescription: Should not be picked up\n---\nBody\n",
      );
      const discovered = discoverSkills(buildSkillRoots({ cwd: proj }), new Set());
      assert.deepEqual(
        discovered.skills.map((s) => s.name),
        ["only-this"],
      );
    } finally {
      svc.disposeWatchers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("F-P1-62: buildRemoteSkillCloneEnv scrubs host secrets, GIT_CONFIG_*, and GIT_SSH_COMMAND while keeping corporate CA", () => {
    const env = buildRemoteSkillCloneEnv(
      {
        PATH: ".;C:\\Windows\\System32",
        OPENAI_API_KEY: "sk-leaked-1234567890",
        SOKAMI_HOME: "F:\\secret",
        GIT_SSH_COMMAND: "evil-ssh",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: "evil.exe",
        GIT_EXTERNAL_DIFF: "evil-diff",
        NODE_EXTRA_CA_CERTS: "C:\\corp\\ca.pem",
      },
      "win32",
    );
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.SOKAMI_HOME, undefined);
    assert.equal(env.GIT_SSH_COMMAND, undefined);
    assert.equal(env.GIT_CONFIG_COUNT, undefined);
    assert.equal(env.GIT_CONFIG_KEY_0, undefined);
    assert.equal(env.GIT_CONFIG_VALUE_0, undefined);
    assert.equal(env.GIT_EXTERNAL_DIFF, undefined);
    assert.equal(env.GIT_ALLOW_PROTOCOL, "https");
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.GIT_CONFIG_GLOBAL, "NUL");
    assert.equal(env.NoDefaultCurrentDirectoryInExePath, "1");
    assert.equal(env.PATH, "C:\\Windows\\System32");
    assert.equal(env.NODE_EXTRA_CA_CERTS, "C:\\corp\\ca.pem");
  });
});
