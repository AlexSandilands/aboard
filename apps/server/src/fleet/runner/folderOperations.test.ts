import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, type ApiErrorBody, type FsBrowseResult, type ProjectIconCandidates } from "@repo/contracts";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { signInBrowser } from "../../test/signIn.ts";
import { iconCandidatesWithBytes } from "./folderOperations.ts";

// The folder and icon pickers on Cortex, which has no disk of the user's: `fs.browse` lists a machine's folders and
// `project.icons` sends the images in a project's folder there with their bytes (docs/features/fleet.md#projects-on-a-machine).

const dirs: string[] = [];
const tempDir = () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `${BRAND.id}-folder-ops-`)));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

const put = (root: string, path: string, size = 10) => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), "x".repeat(size));
};
const noGit = async () => ({ code: 128, stdout: "", stderr: "not a git repository" });

describe("the images the icon picker is sent", () => {
  it("never sends a file through a link out of the folder", async () => {
    const root = tempDir();
    const outside = tempDir();
    put(outside, "secret.png");
    symlinkSync(join(outside, "secret.png"), join(root, "logo.png"));
    put(root, "ok.png");
    expect((await iconCandidatesWithBytes(root, noGit)).map((c) => c.path)).toEqual(["ok.png"]);
  });
});

/** Another machine's credential, as its runner sends it. */
const runnerCredential = (board: Awaited<ReturnType<typeof pair>>["board"]) => ({
  headers: { authorization: `Bearer ${board.services.devices.add({ kind: "runner", name: "spare" }).token}` },
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: testEnv(), stdio: "ignore" });

async function pair() {
  const home = tempDir();
  for (const name of ["Projects", "Notes", ".hidden"]) mkdirSync(join(home, name));
  const app = join(home, "Projects", "app");
  mkdirSync(app, { recursive: true });
  git(app, "init", "--quiet");
  git(app, "remote", "add", "origin", "https://github.com/acme/app.git");
  put(app, "public/favicon.png", 5);
  const made = await createBoardAndRunner({
    autoSetUp: false,
    runner: { runnerHost: { home: () => home } },
  });
  stops.push(made.stop);
  const project = made.board.services.projects.create({ title: "App", repository: "github.com/acme/app" });
  return { ...made, home, project };
}

describe("a machine's folders, from the board", () => {
  it("is the owner's, at a browser, over its route", async () => {
    const { board, machine, home } = await pair();
    const path = `/api/fleet/${machine.id}/fs/browse?path=${encodeURIComponent("~")}`;
    // `board.request` is an agent's credential on Cortex; a machine's opens no /api route at all.
    expect((await board.request(path)).status).toBe(403);
    expect((await board.request(path, runnerCredential(board))).status).toBe(403);
    const owner = await signInBrowser(board);
    const res = await owner.request(path);
    expect(res.status).toBe(200);
    expect(((await res.json()) as FsBrowseResult).path).toBe(home);
  });
});

describe("a project's icon candidates, from a machine", () => {
  it("are the owner's, at a browser, over their route", async () => {
    const { board, machine, project } = await pair();
    await board.integrations.machineProjects.set(machine.id, project.id, "~/Projects/app");
    const path = `/api/projects/${project.id}/icon-candidates?machine=${machine.id}`;
    expect((await board.request(path)).status).toBe(403);
    expect((await board.request(path, runnerCredential(board))).status).toBe(403);
    const owner = await signInBrowser(board);
    const res = await owner.request(path);
    expect(res.status).toBe(200);
    expect(((await res.json()) as ProjectIconCandidates).candidates.map((c) => c.path)).toEqual(["public/favicon.png"]);
    const unknown = await owner.request("/api/projects/nope/icon-candidates");
    expect(((await unknown.json()) as ApiErrorBody).error.code).toBe("NOT_FOUND");
  });
});
