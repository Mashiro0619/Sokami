import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  generateLicenseManifest,
  inferLicenseFromText,
  isAcceptableLicenseExpression,
  readLicenseText,
  validateLicenseManifest,
} from "./generate-licenses.ts";

const STANDARD_MIT = `The MIT License (MIT)

Copyright (c) Example Author

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const STANDARD_APACHE = `Apache License
Version 2.0, January 2004
http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

1. Definitions.`;

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scripts/generate-licenses.ts", () => {
  it("recognizes clean standalone MIT, ISC, and Apache-2.0 texts", () => {
    assert.equal(inferLicenseFromText(STANDARD_MIT), "MIT");
    assert.equal(
      inferLicenseFromText(
        `ISC License\n\nCopyright (c) 2026\n\nPermission to use, copy, modify, and/or distribute.\n\nTHE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES.`,
      ),
      "ISC",
    );
    assert.equal(inferLicenseFromText(STANDARD_APACHE), "Apache-2.0");
  });

  it("rejects dual-licensed, copyleft, exception, and restricted variants even beyond char 600", () => {
    const mitPlusGpl = `${STANDARD_MIT}\n\nGNU General Public License Version 3 applies to parts of this package.`;
    assert.equal(inferLicenseFromText(mitPlusGpl), undefined);

    const mitGoodNotEvil = `${STANDARD_MIT}\n\nThe Software shall be used for Good, not Evil.`;
    assert.equal(inferLicenseFromText(mitGoodNotEvil), undefined);

    const agplMentioningApache = `GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3\nCompatible with Apache License, Version 2.0.`;
    assert.equal(inferLicenseFromText(agplMentioningApache), undefined);

    const apacheCommonsClause = `${STANDARD_APACHE}\n\nSubject to the Commons Clause condition.`;
    assert.equal(inferLicenseFromText(apacheCommonsClause), undefined);

    const apacheLlvmException = `${STANDARD_APACHE}\n\nApache License, Version 2.0 WITH LLVM-exception`;
    assert.equal(inferLicenseFromText(apacheLlvmException), undefined);

    const bundled = `=== LICENSE ===\n${STANDARD_MIT}\n\n=== LICENSE-GPL ===\nGPL`;
    assert.equal(inferLicenseFromText(bundled), undefined);
  });

  it("collects multiple LICENSE-* and THIRD_PARTY_NOTICES files while skipping script files", () => {
    const dir = mkdtempSync(join(tmpdir(), "sokami-lic-"));
    cleanup.push(dir);
    writeFileSync(join(dir, "LICENSE-MIT"), "MIT text", "utf8");
    writeFileSync(join(dir, "LICENSE-MPL"), "MPL text", "utf8");
    writeFileSync(join(dir, "THIRD_PARTY_NOTICES.txt"), "Notice text", "utf8");
    writeFileSync(join(dir, "license-update.mjs"), "console.log('skip');", "utf8");

    const text = readLicenseText(dir);
    assert.ok(text !== undefined);
    assert.match(text, /LICENSE-MIT/u);
    assert.match(text, /LICENSE-MPL/u);
    assert.match(text, /THIRD_PARTY_NOTICES\.txt/u);
    assert.doesNotMatch(text, /license-update\.mjs/u);
  });

  it("validates SPDX expressions, allowing weak-copyleft OR alternatives and rejecting UNKNOWN/GPL-only", () => {
    assert.equal(isAcceptableLicenseExpression("MIT"), true);
    assert.equal(isAcceptableLicenseExpression("EPL-2.0 OR GPL-3.0-or-later"), true);
    assert.equal(isAcceptableLicenseExpression("(MPL-2.0 OR Apache-2.0)"), true);
    assert.equal(isAcceptableLicenseExpression("UNKNOWN"), false);
    assert.equal(isAcceptableLicenseExpression("UNLICENSED"), false);
    assert.equal(isAcceptableLicenseExpression("SEE LICENSE IN LICENSE.md"), false);
    assert.equal(isAcceptableLicenseExpression("GPL-3.0-only"), false);
    assert.equal(isAcceptableLicenseExpression("GPL-3.0-only AND Apache-2.0"), false);
    assert.equal(isAcceptableLicenseExpression("(MIT OR BSD-2-Clause) AND GPL-3.0-only"), false);
    assert.equal(isAcceptableLicenseExpression("GPL-3.0-only AND (MIT OR Apache-2.0)"), false);
    assert.equal(isAcceptableLicenseExpression("(MIT AND Apache-2.0) OR GPL-3.0-only"), true);
    assert.equal(isAcceptableLicenseExpression("Elastic-2.0"), false);
    assert.equal(isAcceptableLicenseExpression("MIT AND Elastic-2.0"), false);
    assert.equal(isAcceptableLicenseExpression("MIT OR Elastic-2.0"), true);
    assert.equal(isAcceptableLicenseExpression("((MIT)"), false);

    const issues = validateLicenseManifest({
      generatedAt: "2026-12-07T00:00:00.000Z",
      appVersion: "0.1.0",
      count: 2,
      packages: [
        { name: "ok", version: "1.0.0", license: "MIT" },
        { name: "bad", version: "2.0.0", license: "UNKNOWN" },
      ],
    });
    assert.equal(issues.length, 1);
    assert.match(issues[0] ?? "", /bad@2\.0\.0/u);
  });

  it("filters out foreign-platform native packages when generating for another OS/arch", () => {
    const manifest = generateLicenseManifest(process.cwd(), { platform: "darwin", arch: "arm64" });
    const names = manifest.packages.map((p) => p.name);
    assert.equal(
      names.some((n) => n.includes("win32-x64")),
      false,
      `darwin/arm64 manifest must not contain win32-x64 native packages: ${names.filter((n) => n.includes("win32-x64")).join(", ")}`,
    );
  });
});
