import { execFileSync } from "node:child_process";
import { ROOT } from "./git.ts";
import { type TestMap, unpackMap } from "./testMap.ts";

/**
 * Where the full run keeps what it learned: one commit without a parent on a ref outside the branches and tags, which
 * only the full run on main writes. Everyone who can fetch the repository can read it, with no sign-in of its own.
 */
export const STORE_REF = "refs/full-run/latest";
export const MAP_FILE = "test-map.br";
export const STATE_FILE = "state.json";

export function fetchStore(): boolean {
  return tryGitFor(15_000, ["fetch", "--quiet", "--no-tags", "origin", `+${STORE_REF}:${STORE_REF}`]);
}

function tryGitFor(timeout: number, args: string[], cwd = ROOT): boolean {
  try {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    execFileSync("git", args, { cwd, timeout, env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function readStored(name: string): Buffer | null {
  try {
    return execFileSync("git", ["cat-file", "blob", `${STORE_REF}:${name}`], {
      cwd: ROOT,
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/** The newest test map, or why there is none to go by. */
export function loadMap(): TestMap | { missing: string } {
  // Offline, the map fetched last still does: lines that moved since are followed through git.
  fetchStore();
  const packed = readStored(MAP_FILE);
  if (!packed) return { missing: "there is no test map yet (the full run on main records it)" };
  let map: TestMap;
  try {
    map = unpackMap(packed);
  } catch (error) {
    return { missing: error instanceof Error ? error.message : String(error) };
  }
  return fetchCommit(map.commit)
    ? map
    : { missing: `the test map's commit ${map.commit.slice(0, 9)} can't be fetched` };
}

/**
 * Makes sure that a commit is here. CI's checkout has the last commits only and gets just this one. Asking a full clone
 * for one commit would cut its history off there, and that of every worktree it has.
 */
export function fetchCommit(commit: string, cwd = ROOT): boolean {
  const run = (...args: string[]) => tryGitFor(30_000, args, cwd);
  const have = () => run("cat-file", "-e", `${commit}^{commit}`);
  if (have()) return true;
  const shallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd, encoding: "utf8" }).trim();
  run("fetch", "--quiet", "--no-tags", ...(shallow === "true" ? ["--depth=1"] : []), "origin", commit);
  return have();
}
