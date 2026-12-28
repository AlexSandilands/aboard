import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRAND,
  PROJECT_ICON_CANDIDATE_MAX_BYTES,
  PROJECT_ICON_CANDIDATES_MAX_TOTAL_BYTES,
  type ApiErrorBody,
  type FsBrowseResult,
  type ProjectIconCandidates,
} from "@repo/contracts";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { testEnv } from "../../test/gitEnv.ts";
import { signInBrowser } from "../../test/signIn.ts";
import { redact } from "../../integrations/agents/claudeTranscript.ts";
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
  it("carries each one's bytes as a data URL, best first", async () => {
    const root = tempDir();
    put(root, "photo.png", 3);
    put(root, "assets/logo.svg", 4);
    const found = await iconCandidatesWithBytes(root, noGit);
    expect(found).toEqual([
      { path: "assets/logo.svg", name: "logo.svg", bytes: 4, dataUrl: "data:image/svg+xml;base64,eHh4eA==" },
      { path: "photo.png", name: "photo.png", bytes: 3, dataUrl: "data:image/png;base64,eHh4" },
    ]);
  });

  it("leaves out a file over the cap, and stops once the answer holds as much as it may", async () => {
    const root = tempDir();
    put(root, "favicon.png", PROJECT_ICON_CANDIDATE_MAX_BYTES + 1);
    const each = PROJECT_ICON_CANDIDATE_MAX_BYTES;
    const fit = Math.floor(PROJECT_ICON_CANDIDATES_MAX_TOTAL_BYTES / each);
    for (let i = 0; i < fit + 2; i++) put(root, `logo-${String(i).padStart(2, "0")}.png`, each);
    const found = await iconCandidatesWithBytes(root, noGit);
    expect(found.map((c) => c.path)).not.toContain("favicon.png");
    expect(found).toHaveLength(fit);
    expect(found.reduce((sum, c) => sum + c.bytes, 0)).toBeLessThanOrEqual(PROJECT_ICON_CANDIDATES_MAX_TOTAL_BYTES);
  });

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
  it("lists the machine's folders from its user's home, and a folder under it", async () => {
    const { board, machine, home } = await pair();
    const listed = await board.integrations.machineProjects.browse(machine.id, undefined);
    expect(listed).toMatchObject({ path: home, entries: [{ name: "Notes" }, { name: "Projects" }] });
    // A home that isn't in git itself, and a folder that is.
    expect(listed.git).toBe(false);
    expect((await board.integrations.machineProjects.browse(machine.id, "~/Projects/app/public")).git).toBe(true);
    const app = { name: "app", fullPath: join(home, "Projects", "app") };
    expect((await board.integrations.machineProjects.browse(machine.id, "~/Projects")).entries).toEqual([
      { ...app, git: true, repository: "github.com/acme/app" },
    ]);
    await expect(board.integrations.machineProjects.browse(machine.id, "~/nope")).rejects.toMatchObject({
      code: "CONFLICT",
      // As the board reports it, redacted: a temp path's random folder names may look like a key.
      message: redact(`Folder not found: ${join(home, "nope")}`),
    });
  });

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

  it("asks a machine too old to list its folders to update", async () => {
    const { board, machine, net } = await pair();
    net.rewrite = async (path, res) => {
      if (path !== "/machine/descriptor") return res;
      const body = (await res.json()) as { capabilities: string[] };
      return Response.json({ ...body, capabilities: body.capabilities.filter((c) => c !== "fsBrowse") });
    };
    await board.integrations.fleet.check(machine.id);
    await expect(board.integrations.machineProjects.browse(machine.id, undefined)).rejects.toThrow(
      "engine runs a version that can't list its folders; update it first",
    );
  });
});

describe("a project's icon candidates, from a machine", () => {
  it("are read in the project's folder on the machine named, or one that has the project", async () => {
    const { board, machine, project } = await pair();
    await board.integrations.machineProjects.set(machine.id, project.id, "~/Projects/app");
    const named = await board.integrations.machineProjects.icons(project.id, machine.id);
    expect(named).toEqual({
      machineId: machine.id,
      candidates: [
        { path: "public/favicon.png", name: "favicon.png", bytes: 5, dataUrl: "data:image/png;base64,eHh4eHg=" },
      ],
    });
    expect(await board.integrations.machineProjects.icons(project.id, null)).toEqual(named);
  });

  it("are read in a folder project's folder on its machine before any of its tasks ran there", async () => {
    const { board, machine, home } = await pair();
    const folder = join(home, "Notes");
    put(folder, "icon.svg", 4);
    const notes = board.services.projects.create({ onMachine: { machineId: machine.id, folder } });
    expect((await board.integrations.machineProjects.icons(notes.id, machine.id)).candidates).toEqual([
      { path: "icon.svg", name: "icon.svg", bytes: 4, dataUrl: "data:image/svg+xml;base64,eHh4eA==" },
    ]);
  });

  it("are refused on a machine that doesn't have the project, saying so", async () => {
    const { board, machine, project } = await pair();
    await expect(board.integrations.machineProjects.icons(project.id, machine.id)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(board.integrations.machineProjects.icons(project.id, null)).rejects.toThrow(/No machine can do this/);
  });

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
