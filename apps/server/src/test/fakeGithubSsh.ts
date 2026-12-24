import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testEnv } from "./gitEnv.ts";

/**
 * What git starts in place of ssh: it reads the key it is given, as a server learns it, and answers for the repositories
 * in a folder the way GitHub does, with the same sentences.
 */
const SSH = `
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const [statePath, ...args] = process.argv.slice(2);
const { folder, keys } = JSON.parse(readFileSync(statePath, "utf8"));
const refuse = (line, code) => { console.error(line); process.exit(code); };
const file = readFileSync(args[args.indexOf("-i") + 1], "utf8");
const bytes = Buffer.from(file.split("\\n").filter((line) => !line.startsWith("-----")).join(""), "base64");
let at = "openssh-key-v1\\0".length;
const field = () => { const size = bytes.readUInt32BE(at); at += 4 + size; return bytes.subarray(at - size, at); };
field(); field(); field(); at += 4;
const key = keys[field().toString("base64")];
if (args.at(-2) !== "git@github.com" || !key) refuse("git@github.com: Permission denied (publickey).", 255);
const [, command, repository] = /^git-(\\S+) '(.+)\\.git'$/.exec(args.at(-1));
if (key.repository !== repository) refuse("ERROR: Repository not found.", 1);
if (command === "receive-pack" && key.readOnly) {
  refuse("ERROR: The key you are authenticating with has been marked as read only.", 1);
}
const { GIT_DIR, ...env } = process.env;
process.exit(spawnSync("git", [command, folder + "/" + repository + ".git"], { stdio: "inherit", env }).status ?? 1);
`;

/** GitHub as a deploy key meets it: repositories in `root`, each with the keys its owner pasted. Uses real git. */
export function createGithubSsh(root: string) {
  const folder = join(root, "github").replaceAll("\\", "/");
  const state = { folder, keys: {} as Record<string, { repository: string; readOnly: boolean }> };
  const statePath = join(root, "github.json");
  const script = join(root, "ssh.mjs");
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  const publicRepositories = new Set<string>();
  let silent = false;
  mkdirSync(folder, { recursive: true });
  writeFileSync(script, SSH);
  save();
  const folderOf = (repository: string) => join(folder, `${repository}.git`);
  return {
    /** For `backupSsh`. */
    ssh: [process.execPath, script, statePath].map((part) => `"${part.replaceAll("\\", "/")}"`).join(" "),
    /** For `backupFetch`: whether a repository is public. */
    fetch: ((url: string) => {
      if (silent) return Promise.reject(new Error("timed out"));
      const [, repository] = /^https:\/\/github\.com\/(.+)\.git\//.exec(url)!;
      return Promise.resolve(new Response("", { status: publicRepositories.has(repository!) ? 200 : 401 }));
    }) as typeof fetch,
    createRepository(repository: string, opts: { public?: boolean } = {}) {
      mkdirSync(folderOf(repository), { recursive: true });
      const init = ["init", "--quiet", "--bare", "--initial-branch=main"];
      execFileSync("git", init, { cwd: folderOf(repository), env: testEnv() });
      if (opts.public) publicRepositories.add(repository);
    },
    /** Whether it says nothing to who asks if a repository is public, though git still works. */
    keepSilent(value: boolean) {
      silent = value;
    },
    makePublic: (repository: string) => publicRepositories.add(repository),
    makePrivate: (repository: string) => publicRepositories.delete(repository),
    /** Pastes a public key into the repository's deploy keys. */
    addKey(repository: string, publicKey: string, opts: { readOnly?: boolean } = {}) {
      state.keys[publicKey.split(" ")[1]!] = { repository, readOnly: opts.readOnly ?? false };
      save();
    },
    /** Returns what puts them back. */
    removeKeys() {
      const { keys } = state;
      state.keys = {};
      save();
      return () => {
        state.keys = keys;
        save();
      };
    },
    folderOf,
  };
}
