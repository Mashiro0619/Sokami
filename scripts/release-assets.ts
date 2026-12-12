// Validate the exact assets built by the per-platform jobs before making a draft. No network or signing keys.
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hashArtifact } from "../apps/desktop/packaging/package.ts";
import { parseLatestYml, verifyLatestYmlSignature } from "../apps/desktop/src/main/updater.ts";

interface Candidate {
  readonly version: string;
  readonly sha: string;
  readonly macArch: string;
  readonly windowsSignature: string;
  readonly publicKey?: string;
  readonly androidCertificate?: string;
}

export async function collectRelease(source: string, output: string, candidate: Candidate) {
  const { version, sha, macArch, androidCertificate } = candidate;
  if (!/^[0-9a-f]{40}$/.test(sha) || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version))
    throw new Error("Invalid release version or Git SHA");
  if (macArch !== "x64" && macArch !== "arm64") throw new Error("Missing macOS architecture");
  if (androidCertificate && !/^[a-f0-9]{64}$/.test(androidCertificate))
    throw new Error("Missing verified Android signing identity");

  const setup = `Sokami-Setup-${version}.exe`;
  const prefix = `Sokami-${version}`;
  const groups = [
    {
      folder: "sokami-windows-x64",
      platform: "win",
      arch: "x64",
      files: [
        setup,
        `${prefix}-Portable.exe`,
        `${prefix}-win.zip`,
        "latest.yml",
        ...(candidate.publicKey ? ["latest.yml.sig"] : []),
      ],
    },
    {
      folder: "sokami-macos",
      platform: "mac",
      arch: macArch,
      files: [`${prefix}-mac-${macArch}.dmg`, `${prefix}-mac-${macArch}.zip`],
    },
    {
      folder: "sokami-linux-x64",
      platform: "linux",
      arch: "x64",
      files: [`${prefix}-x86_64.AppImage`, `${prefix}-amd64.deb`],
    },
    ...(androidCertificate
      ? [{ folder: "sokami-android", platform: "android", arch: "universal", files: [`${prefix}-android.apk`] }]
      : []),
  ];
  await mkdir(output);
  const assets = [];
  const checksums: string[] = [];
  for (const { folder, platform, arch, files } of groups) {
    const dir = join(source, folder);
    const sums = new Map<string, string>();
    const raw = await readFile(join(dir, `SHA512SUMS-${platform}.txt`), "utf8");
    for (const line of raw.trimEnd().split(/\r?\n/)) {
      const match = /^([0-9a-f]{128}) [ *](.+)$/.exec(line);
      if (!match?.[1] || !match[2] || !files.includes(match[2]) || sums.has(match[2]))
        throw new Error(`Unexpected checksum entry in ${folder}`);
      sums.set(match[2], match[1]);
    }
    for (const file of files) {
      const src = join(dir, file);
      if (!(await lstat(src)).isFile()) throw new Error(`Expected regular file ${file}`);
      const dest = join(output, file);
      await copyFile(src, dest, constants.COPYFILE_EXCL);
      const hash = await hashArtifact(dest);
      const digest = Buffer.from(hash.sha512, "base64").toString("hex");
      if (sums.get(file) !== digest) throw new Error(`Release SHA-512 mismatch: ${file}`);
      checksums.push(`${digest}  ${file}`);
      assets.push({
        file,
        platform,
        arch,
        size: hash.size,
        sha512: digest,
        signature:
          file === setup
            ? candidate.windowsSignature
            : platform === "android"
              ? `apksigner:${androidCertificate}`
              : file === "latest.yml"
                ? candidate.publicKey
                  ? "Ed25519"
                  : "unsigned"
                : "not-verified",
        runtimeAcceptance: "pending",
      });
    }
  }
  const raw = await readFile(join(output, "latest.yml"));
  const manifest = parseLatestYml(raw.toString("utf8"));
  const installer = assets.find((a) => a.file === setup);
  if (
    manifest.version !== version ||
    manifest.path !== setup ||
    manifest.size !== installer?.size ||
    Buffer.from(manifest.sha512, "base64").toString("hex") !== installer?.sha512
  )
    throw new Error("latest.yml does not describe the staged Windows installer");
  if (
    candidate.publicKey &&
    !verifyLatestYmlSignature(raw, await readFile(join(output, "latest.yml.sig"), "utf8"), candidate.publicKey)
  )
    throw new Error("Invalid update manifest signature");
  const record = { version, sha, android: androidCertificate ? "signed" : "unavailable", assets };
  const recordName = "release-evidence.json";
  const path = join(output, recordName);
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`);
  checksums.push(`${Buffer.from((await hashArtifact(path)).sha512, "base64").toString("hex")}  ${recordName}`);
  await writeFile(join(output, "SHA512SUMS.txt"), `${checksums.join("\n")}\n`);
  return record;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const {
    RUNNER_TEMP,
    GITHUB_REF_NAME,
    GITHUB_SHA,
    MAC_ARCH,
    WINDOWS_SIGNATURE,
    ANDROID_CERTIFICATE,
    SOKAMI_UPDATE_PUBLIC_KEY,
  } = process.env;
  if (!RUNNER_TEMP || !GITHUB_REF_NAME?.startsWith("v") || !GITHUB_SHA || !MAC_ARCH || !WINDOWS_SIGNATURE)
    throw new Error("Missing release job metadata");
  await collectRelease(join(RUNNER_TEMP, "release-input"), join(RUNNER_TEMP, "release-assets"), {
    version: GITHUB_REF_NAME.slice(1),
    sha: GITHUB_SHA,
    macArch: MAC_ARCH,
    windowsSignature: WINDOWS_SIGNATURE,
    ...(ANDROID_CERTIFICATE ? { androidCertificate: ANDROID_CERTIFICATE } : {}),
    ...(SOKAMI_UPDATE_PUBLIC_KEY?.trim() ? { publicKey: SOKAMI_UPDATE_PUBLIC_KEY } : {}),
  });
}
