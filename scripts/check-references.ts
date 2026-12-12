// Audit the local research inventory. Only --update can advance a checked-out branch.
import { execFile } from "node:child_process";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const args = process.argv.slice(2);
const offline = args.includes("--offline");
const update = args.includes("--update");
if (update && offline) throw Error("--offline cannot update checkouts");
const requested = new Set(args.filter((a) => a !== "--offline" && a !== "--update"));
const document = await readFile("docs/references.md", "utf8");
const inventory = new Map<string, { repo: string; ref: string; sha: string }>();
for (const line of document.split(/\r?\n/)) {
  const cells = line.split("|").map((s) => s.trim().replaceAll("`", ""));
  const name = cells[2]?.match(/^\.references\/([\w.-]+)$/)?.[1];
  const repo = cells[3]?.match(/\(https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\)/)?.[1];
  if (!name || !repo) continue;
  const ref = cells[4];
  const sha = cells[5];
  if (name === "." || name === ".." || !ref || !sha || !/^[a-f0-9]{40}$/.test(sha) || inventory.has(name))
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
  if (!(await lstat(cwd)).isDirectory()) throw Error("Expected an independent directory, not a link");
  const git = async (...params: string[]) =>
    (
      await run(
        "git",
        [
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "credential.helper=",
          ...params,
        ],
        {
          cwd,
          env: {
            ...process.env,
            GIT_NO_LAZY_FETCH: update ? "0" : "1",
            GIT_TERMINAL_PROMPT: "0",
            GIT_LFS_SKIP_SMUDGE: "1",
          },
          timeout: update ? 240000 : 15000,
        },
      )
    ).stdout.trim();
  const root = await git("rev-parse", "--show-prefix");
  if (root) throw Error("Missing independent Git checkout");
  const origin = (await git("remote", "get-url", "origin"))
    .replace(/\.git$/, "")
    .replace(/^git@github.com:/, "https://github.com/");
  if (origin.toLowerCase() !== `https://github.com/${repo}`.toLowerCase())
    throw Error("Origin differs from the documented upstream");
  let head = await git("rev-parse", "HEAD");
  const status = () => git("status", "--porcelain", "--untracked-files=all");
  const changes = await status();
  const notes: string[] = [];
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
      if (remote !== head && update && !notes.length) {
        // Fetch one branch only. A shallow snapshot may have no local path to the new tip yet.
        const shallow = (await git("rev-parse", "--is-shallow-repository")) === "true";
        const since = shallow
          ? [`--shallow-since=@${Number(await git("show", "-s", "--format=%ct", head)) - 259200}`]
          : [];
        await git(
          "fetch",
          "--no-auto-maintenance",
          "--no-recurse-submodules",
          "--no-tags",
          ...since,
          "origin",
          `refs/heads/${ref}:refs/remotes/origin/${ref}`,
        );
        const target = await git("rev-parse", `refs/remotes/origin/${ref}`);
        if (target !== remote) throw Error("Upstream changed during fetch. Check again.");
        if ((await git("merge-base", head, target)) !== head)
          throw Error("Local branch has diverged. Preserved checkout.");
        if (changes) {
          const edited = (await git("diff", "--name-only", "-z", "HEAD")).split("\0").filter(Boolean);
          if (
            edited.length &&
            (await git("--literal-pathspecs", "diff", "--name-only", "--no-renames", head, target, "--", ...edited))
          )
            throw Error("Upstream changes overlap local edits. Preserved checkout.");
        }
        if (
          (await git("branch", "--show-current")) !== ref ||
          (await git("rev-parse", "HEAD")) !== head ||
          (await status()) !== changes
        )
          throw Error("Checkout changed during fetch");
        await git("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", target);
        head = await git("rev-parse", "HEAD");
        if (head !== target || (await status()) !== changes) throw Error("Verify the checkout after update");
        console.log(name, "advanced", head, await git("show", "-s", "--format=%cs", head));
      }
      if (remote !== head) notes.push(`upstream=${remote.slice(0, 12)}`);
    }
  }
  if (head !== sha) notes.push(`docs=${sha.slice(0, 12)}`);
  if (changes) notes.push("local edits; preserved");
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
