import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { signLatestYmlPayload } from "../apps/desktop/src/main/updater.ts";
import { collectRelease } from "./release-assets.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "sokami-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "input");
  const output = join(root, "staged");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const candidate = {
    version: "0.1.0",
    sha: "f".repeat(40),
    windowsSignature: "NotSigned",
    macArch: "arm64",
    publicKey,
  };
  const setup = "Sokami-Setup-0.1.0.exe";
  const manifest = `version: 0.1.0\npath: ${setup}\nfiles:\n  - url: ${setup}\n    size: 4\nsha512: ${createHash("sha512").update("test").digest("base64")}\n`;
  function group(name: string, platform: string, items: Record<string, string>) {
    const folder = join(source, name);
    mkdirSync(folder, { recursive: true });
    const sums = [];
    for (const [file, content] of Object.entries(items)) {
      writeFileSync(join(folder, file), content);
      sums.push(`${createHash("sha512").update(content).digest("hex")}  ${file}`);
    }
    writeFileSync(join(folder, `SHA512SUMS-${platform}.txt`), sums.join("\n"));
  }
  group("sokami-windows-x64", "win", {
    [setup]: "test",
    "Sokami-0.1.0-Portable.exe": "test",
    "Sokami-0.1.0-win.zip": "test",
    "latest.yml": manifest,
    "latest.yml.sig": signLatestYmlPayload(manifest, privateKey),
  });
  group("sokami-macos", "mac", { "Sokami-0.1.0-mac-arm64.zip": "test", "Sokami-0.1.0-mac-arm64.dmg": "test" });
  group("sokami-linux-x64", "linux", { "Sokami-0.1.0-x86_64.AppImage": "test", "Sokami-0.1.0-amd64.deb": "test" });
  group("internal-android-unsigned", "android", { "Sokami-0.1.0-android-unsigned.apk": "unsigned" });
  return { candidate, source, output, group, setup };
}
test("unsigned APKs and their checksums are never included in the draft", async (t) => {
  const { candidate, source, output } = fixture(t);
  const result = await collectRelease(source, output, candidate);
  assert.equal(result.android, "unavailable");
  assert.equal(result.assets.length, 9);
  assert.ok(readdirSync(output).every((name) => !name.endsWith(".apk")));
  assert.doesNotMatch(readFileSync(join(output, "SHA512SUMS.txt"), "utf8"), /\.apk/);
});
test("only include the Android build with verified signer identity", async (t) => {
  const { candidate, source, output, group } = fixture(t);
  group("sokami-android", "android", { "Sokami-0.1.0-android.apk": "signed" });
  const result = await collectRelease(source, output, { ...candidate, androidCertificate: "b".repeat(64) });
  assert.equal(result.android, "signed");
  assert.equal(result.assets.find((asset) => asset.platform === "android")?.signature, `apksigner:${"b".repeat(64)}`);
});
test("changed artifacts and untrusted manifest signatures fail draft preparation", async (t) => {
  const { candidate, source, output, setup } = fixture(t);
  await assert.rejects(collectRelease(source, output, { ...candidate, publicKey: "not a valid key" }), /signature/);
  writeFileSync(join(source, "sokami-windows-x64", setup), "different");
  await assert.rejects(collectRelease(source, `${output}-changed`, candidate), /mismatch/);
});
