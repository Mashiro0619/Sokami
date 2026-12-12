import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { SokamiError } from "@sokami/contracts";
import { GitErrorCode } from "./protocol.ts";
import { runGit } from "./runner.ts";

const MAX_DIFF_CHARS = 16_000;

function failure(reason: string) {
  return new SokamiError(GitErrorCode.commandFailed, reason.trim() || "Could not read the staged Git tree");
}

async function revision(root: string, args: string[], stdin?: string) {
  const res = await runGit(args, { cwd: root, readOnly: true, ...(stdin === undefined ? {} : { stdin }) });
  const oid = res.stdout.trim();
  if (res.code !== 0 || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) throw failure(res.stderr);
  return oid;
}

export async function stagedSnapshot(root: string) {
  const head = await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: root, readOnly: true });
  if (head.code !== 0 && head.code !== 1) throw failure(head.stderr);
  const base =
    head.code === 0 ? head.stdout.trim() : await revision(root, ["hash-object", "-t", "tree", "--stdin"], "");
  const tree = await revision(root, ["write-tree"]);
  const id = createHash("sha256")
    .update(JSON.stringify([root, base, tree]))
    .digest("hex");
  return { id, base, tree, hasHead: head.code === 0 };
}

export async function verifyStagedSnapshot(root: string, expected: string) {
  if ((await stagedSnapshot(root)).id !== expected) {
    throw new SokamiError(GitErrorCode.staleIndex, "Staged changes have changed. Generate a new commit message.");
  }
}

/** Split only at real patch headers. Body lines always begin with ' ', '+' or '-'.
 * Bound both the retained text and an unterminated line (minified output). */
function collectExcerpts(files: readonly { binary: boolean }[], limit: number) {
  const decoder = new StringDecoder("utf8");
  const sections = files.map(() => "");
  let pending = "",
    index = -1,
    body = false;
  const line = (value: string) => {
    if (value.startsWith("diff --git ")) {
      index++;
      body = false;
      return;
    }
    const current = sections[index];
    if (current === undefined || files[index]?.binary || current.length >= limit) return;
    if (value.startsWith("@@ ")) body = true;
    if (body) sections[index] = current + `${value}\n`.slice(0, limit - current.length);
  };
  const consume = (chunk: string) => {
    const lines = chunk.split("\n");
    const tail = lines.pop() ?? "";
    for (const part of lines) {
      line(pending + part);
      pending = "";
    }
    pending = (pending + tail).slice(0, Math.max(limit, 16));
  };
  return {
    write(chunk: Buffer) {
      consume(decoder.write(chunk));
    },
    finish() {
      consume(decoder.end());
      if (pending) line(pending);
      return sections.map((text) => text.trimEnd());
    },
  };
}

/** The stats and excerpts are always read from the same two immutable Git objects. */
export async function stagedMessageContext(root: string, snapshot: Awaited<ReturnType<typeof stagedSnapshot>>) {
  const args = [
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--no-relative",
    snapshot.base,
    snapshot.tree,
    "--",
  ];
  const stats = await runGit(["diff", "--numstat", "-z", ...args], { cwd: root, readOnly: true });
  if (stats.code !== 0) throw failure(stats.stderr);
  const records = stats.stdout.split("\0").filter(Boolean);
  if (!records.length) throw new SokamiError(GitErrorCode.nothingToCommit, "No staged changes to describe");
  const listed: Array<{ label: string; binary: boolean }> = [];
  let remaining = MAX_DIFF_CHARS - 192;
  for (const record of records) {
    const parts = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!parts) throw failure("Could not parse Git file statistics");
    const label = `+${parts[1]} -${parts[2]} ${JSON.stringify(parts[3])}`;
    if (label.length + 2 > remaining) break;
    remaining -= label.length + 2;
    listed.push({ label, binary: parts[1] === "-" });
  }
  const textual = listed.filter((file) => !file.binary).length;
  const share = textual === 0 ? 0 : Math.floor(remaining / textual);
  let excerpts: string[] = [];
  if (share >= 32) {
    const collector = collectExcerpts(listed, share);
    const patch = await runGit(["diff", "--patch", "--unified=2", ...args], {
      cwd: root,
      readOnly: true,
      onStdout: collector.write,
    });
    if (patch.code !== 0) throw failure(patch.stderr);
    excerpts = collector.finish();
  }
  const excerptedFiles = excerpts.filter(Boolean).length;
  const header = `Staged files: ${records.length}; listed: ${listed.length}; bounded excerpts: ${excerptedFiles}.\n`;
  const text =
    header +
    listed.map((file, index) => (excerpts[index] ? `${file.label}\n${excerpts[index]}` : file.label)).join("\n");
  return { text, files: records.length, listedFiles: listed.length, excerptedFiles };
}
