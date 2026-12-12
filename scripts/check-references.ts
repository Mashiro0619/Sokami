// Read-only audit of a named research checkout or the complete docs/references.md inventory.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const args = process.argv.slice(2);
const offline = args.includes("--offline");
const requested = new Set(args.filter((a) => a !== "--offline"));
const document = await readFile("docs/references.md", "utf8");
const inventory = new Map<string, { repo: string; ref: string; sha: string }>();
for (const line of document.split(/\r?\n/)) {
  const cells = line.split("|").map((s) => s.trim().replaceAll("`", ""));
  const name = cells[2]?.match(/^\.references\/([\w.-]+)$/)?.[1];
  const repo = cells[3]?.match(/\(https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\)/)?.[1];
  if (!name || !repo) continue;
  const ref = cells[4];
  const sha = cells[5];
  if (!ref || !sha || !/^[a-f0-9]{40}$/.test(sha) || inventory.has(name))
    throw Error(`Invalid reference row for ${name}`);
  inventory.set(name, { repo, ref, sha });
}
if (!inventory.size) throw Error("No reference rows found");
for (const name of requested) if (!inventory.has(name)) throw Error(`Not in docs/references.md: ${name}`);

async function inspect(name: string) {
  const named = inventory.get(name);
  if (!named) throw Error("Unregistered directory");
  const { repo, ref, sha } = named;
  const cwd = join(".references", name);
  const git = async (...params: string[]) =>
    (
      await run("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...params], {
        cwd,
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
        timeout: 15000,
      })
    ).stdout.trim();
  const root = await git("rev-parse", "--show-prefix");
  if (root) throw Error("Missing independent Git checkout");
  const origin = (await git("remote", "get-url", "origin"))
    .replace(/\.git$/, "")
    .replace(/^git@github.com:/, "https://github.com/");
  if (origin.toLowerCase() !== `https://github.com/${repo}`.toLowerCase())
    throw Error("Origin differs from the documented upstream");
  const head = await git("rev-parse", "HEAD");
  const changes = await git("status", "--porcelain", "--untracked-files=normal");
  const notes: string[] = [];
  if (head !== sha) notes.push(`docs=${sha.slice(0, 12)}`);
  if (changes) notes.push("local edits; preserve checkout");
  if (ref.startsWith("tag:")) {
    const tag = ref.slice(4);
    if ((await git("rev-parse", `refs/tags/${tag}^{commit}`)) !== head) notes.push("tag differs");
  } else if ((await git("branch", "--show-current")) !== ref) notes.push("branch differs");
  if (!offline) {
    // Ask the registered public upstream, never a URL or command supplied by a checkout.
    const api = async (path: string, jq: string) =>
      (
        await run("gh", ["api", `repos/${repo}${path ? `/${path}` : ""}`, "--jq", jq], {
          timeout: 30000,
          env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
        })
      ).stdout.trim();
    if (ref.startsWith("tag:")) {
      const release = await api("releases/latest", ".tag_name");
      if (release !== ref.slice(4)) notes.push(`release=${release}`);
    } else {
      // A quota or transient API failure should not invalidate unrelated checkouts.
      // Git's HEAD advertisement also detects a renamed default branch.
      let remote: string;
      try {
        const { stdout } = await run(
          "git",
          ["-c", "credential.helper=", "ls-remote", "--symref", `https://github.com/${repo}.git`, "HEAD"],
          {
            timeout: 20000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          },
        );
        const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(stdout)?.[1];
        const sha = /^([a-f0-9]{40})\s+HEAD$/m.exec(stdout)?.[1];
        if (!branch || !sha) throw new Error("Missing upstream HEAD advertisement");
        if (branch !== ref) notes.push(`default=${branch}`);
        remote = sha;
      } catch {
        const branch = await api("", ".default_branch");
        if (branch !== ref) notes.push(`default=${branch}`);
        remote = await api("commits/HEAD", ".sha");
      }
      if (!/^[a-f0-9]{40}$/.test(remote)) throw Error("Unrecognized remote HEAD");
      if (remote !== head) notes.push(`upstream=${remote.slice(0, 12)}`);
    }
  }
  console.log(name, head.slice(0, 12), notes.join(", ") || (offline ? "local match" : "match"));
  return notes.length;
}

const names = requested.size
  ? [...requested]
  : [
      ...new Set([
        ...inventory.keys(),
        ...(await readdir(".references", { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name),
      ]),
    ];
let review = 0;
let failed = 0;
const queue = names.values();
await Promise.all(
  Array.from({ length: 4 }, async () => {
    for (const name of queue) {
      try {
        if (await inspect(name)) review++;
      } catch (error) {
        failed++;
        console.error(name, error instanceof Error ? error.message.split("\n")[0] : String(error));
      }
    }
  }),
);
console.log(`${names.length} checked; ${review} require review; ${failed} could not be verified`);
process.exitCode = failed ? 2 : review ? 1 : 0;
