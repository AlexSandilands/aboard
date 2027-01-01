import { normalizeWorkspaceKey } from "@repo/contracts";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createRepos } from "../db/repos/index.ts";
import { AppError } from "../errors.ts";
import { createTestHarness } from "../test/harness.ts";
import { createGitFixture, git } from "../test/gitRepo.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { checkoutRootOf, isPlainFolder, mainCheckoutOf, repositoryRootOf } from "./projects.ts";
import { defaultSettings } from "../test/fixtures.ts";

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return error instanceof AppError ? error.code : "NOT_APP_ERROR";
  }
  return undefined;
};

/** A machine's own server: it keeps its projects by their folders on it (a Cortex keys them by repository). */
const machineServer = () => createTestHarness({ role: "runner" });

describe("projects", () => {
  it.each(["this", "a Windows"])("resolves exact, nested and case-insensitive Windows paths on %s server", (server) => {
    if (server === "a Windows") {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "win32" });
      onTestFinished(() => void Object.defineProperty(process, "platform", platform));
    }
    const { services: s } = machineServer();
    const outer = s.projects.create({ workspaceRoot: "C:\\Code\\acme" });
    const inner = s.projects.create({ workspaceRoot: "C:\\Code\\acme\\apps\\web" });
    const unix = s.projects.create({ workspaceRoot: "/home/me/proj" });
    expect(outer.title).toBe("acme");
    expect(outer.workspaceKey).toBe("c:/code/acme");

    expect(s.projects.resolve({ workspacePath: "c:/code/ACME/" }).id).toBe(outer.id);
    expect(s.projects.resolve({ workspacePath: "C:\\Code\\acme\\apps\\server\\src" }).id).toBe(outer.id);
    expect(s.projects.resolve({ workspacePath: "C:\\Code\\acme\\apps\\web\\src" }).id).toBe(inner.id);
    expect(s.projects.resolve({ workspacePath: "/home/me/proj/sub" }).id).toBe(unix.id);
    // Segment boundary: a sibling folder sharing a prefix is not inside the project.
    expect(codeOf(() => s.projects.resolve({ workspacePath: "C:\\Code\\acme-old" }))).toBe("NOT_FOUND");
    expect(codeOf(() => s.projects.resolve({ workspacePath: "/home/me/PROJ" }))).toBe("NOT_FOUND");
    expect(codeOf(() => s.projects.resolve({}))).toBe("VALIDATION");
  });

  describe("by repository, on a machine", () => {
    const remote = "git@github.com:Acme/App.git";

    it("finds the one project a folder or an address means before it makes another, and never guesses between two", () => {
      const { services: s, events } = machineServer();
      const made = s.projects.resolve({ workspacePath: "D:\\Repos\\api" }, { autoCreate: true });
      expect(made).toMatchObject({ title: "api", workspaceRoot: "D:\\Repos\\api" });
      expect(events).toEqual([{ type: "project.upserted", project: made }]);
      expect(s.projects.resolve({ workspacePath: "d:/repos/api" }, { autoCreate: true }).id).toBe(made.id);
      expect(codeOf(() => s.projects.create({ workspaceRoot: "d:\\repos\\API\\" }))).toBe("CONFLICT");

      const app = s.projects.create({ workspaceRoot: "/code/app", repository: remote });
      expect(app.repository).toBe("github.com/acme/app");
      expect(s.projects.resolve({ repository: "https://github.com/acme/app" }).id).toBe(app.id);
      // The folder says more than the address, and a second clone of a repository the board has isn't a new project.
      expect(s.projects.resolve({ workspacePath: "d:/repos/api/src", repository: remote }).id).toBe(made.id);
      const clone = { workspacePath: "/tmp/clone", repository: remote };
      expect(s.projects.resolveOrCreate(clone)).toEqual({ project: app, created: false });
      expect(codeOf(() => s.projects.resolve({ repository: "github.com/acme/none" }))).toBe("NOT_FOUND");
      expect(codeOf(() => s.projects.resolve({ repository: "/code/app" }))).toBe("VALIDATION");

      const second = s.projects.create({ workspaceRoot: "/code/app/api", repository: remote });
      expect(() => s.projects.resolve({ repository: remote })).toThrow(second.id);
      expect(codeOf(() => s.projects.resolveOrCreate({ repository: remote }))).toBe("VALIDATION");
      s.projects.update(second.id, { archived: true });
      expect(s.projects.resolve({ repository: remote }).id).toBe(app.id);
    });

    it("keeps the address of a new project, and forgets it with a move to another folder", () => {
      const { services: s } = machineServer();
      const { project } = s.projects.resolveOrCreate({ workspacePath: "/code/app", repository: remote });
      expect(project).toMatchObject({ workspaceRoot: "/code/app", repository: "github.com/acme/app" });
      expect(s.projects.update(project.id, { title: "Mine" }).repository).toBe("github.com/acme/app");
      expect(s.projects.update(project.id, { workspaceRoot: null }).repository).toBe("github.com/acme/app");
      expect(s.projects.update(project.id, { workspaceRoot: "/code/b" }).repository).toBeNull();
      const both = { workspaceRoot: "/code/c", repository: "gitlab.com/acme/c" };
      expect(s.projects.update(project.id, both)).toMatchObject(both);
      expect(codeOf(() => s.projects.update(project.id, { repository: "nonsense" }))).toBe("VALIDATION");
    });
  });

  describe("by repository, in the cloud", () => {
    const remote = "git@github.com:Acme/App.git";
    const cloud = () => createTestHarness({ role: "cortex" }).services;

    it("makes one project for each repository and finds it again, archived or not", () => {
      const s = cloud();
      const made = s.projects.resolveOrCreate({ workspacePath: "/home/me/app", repository: remote });
      expect(made.created).toBe(true);
      expect(made.project).toMatchObject({ title: "app", repository: "github.com/acme/app", workspaceRoot: null });
      // The folder is another computer's, so it says nothing here.
      const again = { workspacePath: "/elsewhere", repository: "https://github.com/acme/app" };
      expect(s.projects.resolveOrCreate(again)).toEqual({ project: made.project, created: false });
      expect(codeOf(() => s.projects.create({ repository: remote }))).toBe("CONFLICT");
      const other = s.projects.create({ repository: "github.com/acme/other" });
      expect(codeOf(() => s.projects.update(other.id, { repository: remote }))).toBe("CONFLICT");
      // An archived one comes back rather than having a second beside it.
      for (const bringBack of [
        () => s.projects.create({ repository: remote }),
        () => s.projects.resolveOrCreate({ repository: remote }).project,
      ]) {
        s.projects.update(made.project.id, { archived: true });
        expect(bringBack()).toMatchObject({ id: made.project.id, archivedAt: null });
      }
    });
  });

  describe("by machine and folder, in the cloud", () => {
    const cloud = () => {
      const s = createTestHarness({ role: "cortex" }).services;
      const add = (name: string) =>
        s.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] }).id;
      return { s, engine: add("engine"), bridge: add("bridge") };
    };

    it("moves a machine's folders to its new install, leaving one the new install already has on the old machine", () => {
      const h = createTestHarness({ role: "cortex" });
      const s = h.services;
      const add = (name: string) =>
        s.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] }).id;
      const [engine, fresh] = [add("engine"), add("engine-new")];
      const notes = s.projects.create({ onMachine: { machineId: engine, folder: "/srv/notes" } });
      const site = s.projects.create({ onMachine: { machineId: engine, folder: "/srv/site" } });
      const kept = s.projects.create({ title: "site again", onMachine: { machineId: fresh, folder: "/srv/site" } });
      createRepos(h.db).fleet.give(engine, fresh);
      expect(s.projects.get(notes.id)).toMatchObject({ onMachine: { machineId: fresh }, runOn: fresh });
      // Its folder and where its work runs stay together, on the machine that was replaced.
      expect(s.projects.get(site.id)).toMatchObject({ onMachine: { machineId: engine }, runOn: engine });
      expect(s.projects.get(kept.id)).toMatchObject({ onMachine: { machineId: fresh }, runOn: fresh });
    });

    it("keeps the same folder on two machines as two projects, and refuses a second of one", () => {
      const { s, engine, bridge } = cloud();
      const one = s.projects.create({ onMachine: { machineId: engine, folder: "/srv/site" } });
      const two = s.projects.create({ onMachine: { machineId: bridge, folder: "/srv/site" } });
      expect(two.id).not.toBe(one.id);
      expect(s.projects.resolve({ workspacePath: "/srv/site", machineId: bridge }).id).toBe(two.id);
      expect(() => s.projects.create({ onMachine: { machineId: engine, folder: "/srv/site/" } })).toThrow(
        "A project already uses /srv/site/ on engine: site",
      );
      expect(codeOf(() => s.projects.create({ onMachine: { machineId: "gone", folder: "/srv" } }))).toBe("VALIDATION");
      expect(
        codeOf(() =>
          s.projects.create({ repository: "github.com/acme/app", onMachine: { machineId: engine, folder: "/x" } }),
        ),
      ).toBe("VALIDATION");
      // An archived one comes back rather than a second.
      s.projects.update(one.id, { archived: true });
      expect(s.projects.create({ onMachine: { machineId: engine, folder: "/srv/site" } }).id).toBe(one.id);
    });

    it("refuses to move a project to a folder that isn't a full path or has `..` in it", () => {
      const { s, engine } = cloud();
      const site = s.projects.create({ onMachine: { machineId: engine, folder: "/srv/site" } });
      for (const folder of ["/srv/repo/../other", "srv/other", "/srv/./other"]) {
        expect({
          folder,
          code: codeOf(() => s.projects.update(site.id, { onMachine: { machineId: engine, folder } })),
        }).toEqual({ folder, code: "VALIDATION" });
      }
      expect(s.projects.get(site.id).onMachine).toMatchObject({ machineId: engine, folder: "/srv/site" });
    });

    it("runs only on its machine, and re-points or re-keys by its repository", () => {
      const { s, engine, bridge } = cloud();
      const site = s.projects.create({ onMachine: { machineId: engine, folder: "/srv/site" } });
      expect(() => s.projects.update(site.id, { runOn: bridge })).toThrow(
        "site is the folder /srv/site on engine, so its tasks run there only",
      );
      expect(codeOf(() => s.projects.update(site.id, { runOn: "any" }))).toBe("CONFLICT");
      expect(codeOf(() => s.projects.machineChoice(site.id, bridge))).toBe("CONFLICT");
      expect(s.projects.machineChoice(site.id, engine)).toBe(engine);
      // Pointed at a folder on another machine, it runs there.
      const moved = s.projects.update(site.id, { onMachine: { machineId: bridge, folder: "/data/site" } });
      expect(moved).toMatchObject({ onMachine: { machineId: bridge, folder: "/data/site" }, runOn: bridge });
      // Given a repository, that is its key from then on.
      const keyed = s.projects.update(site.id, { repository: "git@github.com:acme/site.git" });
      expect(keyed).toMatchObject({ repository: "github.com/acme/site", onMachine: null, runOn: bridge });
      expect(codeOf(() => s.projects.update(site.id, { onMachine: { machineId: engine, folder: "/x" } }))).toBe(
        "VALIDATION",
      );
    });

    it("has machines sent Sail's settings again when a project's folder or key changes, not when its title does", () => {
      const h = createTestHarness({ role: "cortex" });
      const s = h.services;
      const engine = s.fleet.add({
        instanceId: randomUUID(),
        name: "engine",
        routes: [{ kind: "socket", deviceId: "e" }],
      });
      const site = s.projects.create({ onMachine: { machineId: engine.id, folder: "/srv/site" } });
      const sailChanges = () => h.events.filter((e) => e.type === "sail.changed").length;
      const before = sailChanges();
      s.projects.update(site.id, { title: "Site" });
      expect(sailChanges()).toBe(before);
      s.projects.update(site.id, { onMachine: { machineId: engine.id, folder: "/srv/site2" } });
      expect(sailChanges()).toBe(before + 1);
      s.projects.update(site.id, { repository: "github.com/acme/site" });
      expect(sailChanges()).toBe(before + 2);
    });
  });
});

describe("settings", () => {
  it("never returns the token", () => {
    const { services: s } = createTestHarness();
    expect(s.settings.get()).toEqual(defaultSettings);
    const updated = s.settings.update({ t3Token: "secret", githubPolling: false });
    expect(updated).toMatchObject({ t3TokenSet: true, githubPolling: false });
    expect(JSON.stringify(updated)).not.toContain("secret");
    expect(s.settings.t3Token()).toBe("secret");
    expect(s.settings.update({ t3Token: null }).t3TokenSet).toBe(false);
  });
});

describe("repositoryRootOf", () => {
  /** A temp folder by its real path, which is how git names the checkouts it finds. */
  const tempFolder = () => realpathSync.native(mkdtempSync(join(tmpdir(), "tb-repo-")));

  it("ignores variables that would point git at another repository", () => {
    const other = tempFolder();
    git(other, "init", "-q", other);
    const notes = tempFolder();
    vi.stubEnv("GIT_DIR", join(other, ".git"));
    vi.stubEnv("GIT_WORK_TREE", other);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(isPlainFolder(notes)).toBe(true);
  });

  // A space ending a folder's name is part of it off Windows, where no folder's name may end in one.
  it.skipIf(process.platform === "win32")("keeps a space that ends the checkout's name, as git names it", () => {
    const root = tempFolder();
    git(root, "init", "-q", join(root, "repo "));
    git(root, "init", "-q", join(root, "repo"));
    mkdirSync(join(root, "repo ", "apps"));
    expect(repositoryRootOf(join(root, "repo ", "apps"))).toBe(join(root, "repo "));
    expect(checkoutRootOf(join(root, "repo ", "apps"))).toBe(join(root, "repo "));
    // Its project's key can't be told from the sibling's (keys are trimmed), so it is refused, never filed there.
    const s = machineServer().services;
    const sibling = s.projects.resolveOrCreate({ workspacePath: join(root, "repo") }).project;
    expect(codeOf(() => s.projects.resolveOrCreate({ workspacePath: join(root, "repo ", "apps") }))).toBe("CONFLICT");
    expect(s.projects.list().map((p) => p.id)).toEqual([sibling.id]);
  });

  it("takes a `.git` file pointing at a gitdir that is gone for a checkout git can't read, not a plain folder", () => {
    const root = tempFolder();
    mkdirSync(join(root, "broken"));
    writeFileSync(join(root, "broken", ".git"), `gitdir: ${join(root, "nowhere")}\n`);
    expect(isPlainFolder(join(root, "broken"))).toBe(false);
  });

  // A space ending a folder's name is part of it off Windows.
  it.skipIf(process.platform === "win32")(
    "brings back no archived sibling for a checkout whose name ends in a space",
    () => {
      const root = tempFolder();
      git(root, "init", "-q", join(root, "repo "));
      mkdirSync(join(root, "repo"));
      const s = machineServer().services;
      const sibling = s.projects.create({ workspaceRoot: join(root, "repo") });
      s.projects.update(sibling.id, { archived: true });
      expect(codeOf(() => s.projects.resolveOrCreate({ workspacePath: join(root, "repo ") }))).toBe("CONFLICT");
      expect(s.projects.get(sibling.id).archivedAt).not.toBeNull();
    },
  );

  // A space or line break ending a folder's name is part of it off Windows.
  it.skipIf(process.platform === "win32").each(["repo ", "repo\r", "repo\n"])(
    "finds a checkout named %j again from its subfolder",
    (name) => {
      const root = tempFolder();
      git(root, "init", "-q", join(root, name));
      mkdirSync(join(root, name, "apps"));
      const apps = join(root, name, "apps");
      expect(repositoryRootOf(apps)).toBe(join(root, name));
      const s = machineServer().services;
      const made = s.projects.resolveOrCreate({ workspacePath: apps });
      expect(made).toMatchObject({ created: true, project: { workspaceRoot: join(root, name) } });
      expect(s.projects.resolveOrCreate({ workspacePath: apps })).toEqual({ project: made.project, created: false });
    },
  );

  // POSIX: Linux reads `//srv` as a path of its own, with a backslash part of a name.
  it.skipIf(process.platform === "win32")("reads a path starting `//` the POSIX way off Windows", () => {
    const s = machineServer().services;
    s.projects.create({ workspaceRoot: "//srv/repo/inside" });
    expect(s.projects.knows({ workspacePath: "//srv/repo\\inside" })).toBe(false);
    expect(s.projects.knows({ workspacePath: "//srv/repo/inside/apps" })).toBe(true);
  });

  it.skipIf(process.platform === "win32")("brings back no archived folder for `..` that leads out of it", () => {
    const root = tempFolder();
    mkdirSync(join(root, "repo"));
    mkdirSync(join(root, "other"));
    const s = machineServer().services;
    const repo = s.projects.create({ workspaceRoot: join(root, "repo") });
    s.projects.update(repo.id, { archived: true });
    const made = s.projects.resolveOrCreate({ workspacePath: `${join(root, "repo")}/../other` });
    expect(made).toMatchObject({ created: true, project: { workspaceRoot: join(root, "other") } });
    expect(s.projects.get(repo.id).archivedAt).not.toBeNull();
  });

  // A backslash is part of a name off Windows.
  it.skipIf(process.platform === "win32")(
    "finds no lookalike's project for a link whose real folder only reads like one",
    () => {
      const root = tempFolder();
      mkdirSync(join(root, "repo\\inside", "apps"), { recursive: true });
      mkdirSync(join(root, "repo", "inside"), { recursive: true });
      symlinkSync(join(root, "repo\\inside", "apps"), join(root, "alias"));
      const s = machineServer().services;
      s.projects.create({ workspaceRoot: join(root, "repo", "inside") });
      expect(s.projects.knows({ workspacePath: join(root, "alias") })).toBe(false);
    },
  );

  it("doesn't read a folder that isn't on this computer as one under the server's own folder", () => {
    const s = machineServer().services;
    s.projects.create({ workspaceRoot: process.cwd() });
    expect(s.projects.knows({ workspacePath: "D:\\work\\app" })).toBe(false);
    expect(s.projects.knows({ workspacePath: "relative/nowhere" })).toBe(false);
  });

  /** A repository with `inside`, a plain `notes/child`, `alias` linked to `repo/inside` and `repo/out` to `notes/child`. */
  const linked = () => {
    const root = tempFolder();
    git(root, "init", "-q", join(root, "repo"));
    mkdirSync(join(root, "repo", "inside"), { recursive: true });
    mkdirSync(join(root, "notes", "child"), { recursive: true });
    // Junctions on Windows, which need no rights there; links elsewhere.
    symlinkSync(join(root, "repo", "inside"), join(root, "alias"), "junction");
    symlinkSync(join(root, "notes", "child"), join(root, "repo", "out"), "junction");
    return { alias: join(root, "alias"), out: join(root, "repo", "out") };
  };

  // Windows takes `..` off a path before the file system sees it; elsewhere it is the link target's parent.
  it.skipIf(process.platform === "win32")("judges `..` after a link from where the link leads", () => {
    const { alias, out } = linked();
    expect(isPlainFolder(`${alias}/..`)).toBe(false);
    expect(isPlainFolder(`${out}/..`)).toBe(true);
  });

  describe("GIT_CEILING_DIRECTORIES named through a link", () => {
    /** `entries` after the run's own ceiling, which keeps a `.git` above the temp folder out. */
    const ceilings = (...entries: string[]) => {
      vi.unstubAllEnvs();
      vi.stubEnv("GIT_CEILING_DIRECTORIES", [process.env.GIT_CEILING_DIRECTORIES ?? "", ...entries].join(delimiter));
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
    };
    /** The checkout git itself finds from `cwd`, or null where it finds none. */
    const gitTop = (cwd: string): string | null => {
      try {
        return git(cwd, "rev-parse", "--show-toplevel");
      } catch {
        return null;
      }
    };
    /** A checkout `app` with `c/notes`, `link` leading to `c` and `c/out` to `<outside>/unrelated/child`. */
    const checkout = () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-repo-")));
      const app = join(root, "app");
      mkdirSync(join(app, "c", "notes"), { recursive: true });
      git(root, "init", "-q", app);
      mkdirSync(join(root, "unrelated", "child"), { recursive: true });
      symlinkSync(join(app, "c"), join(app, "link"));
      symlinkSync(join(root, "unrelated", "child"), join(app, "c", "out"));
      return { root, app, notes: join(app, "link", "notes") };
    };

    // POSIX links, which git resolves as Node does.
    it.skipIf(process.platform === "win32")("stops at a ceiling named through a link, as git does", () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-repo-")));
      mkdirSync(join(root, "real", "ceiling", "notes"), { recursive: true });
      git(root, "init", "-q", join(root, "real"));
      symlinkSync(join(root, "real", "ceiling"), join(root, "link"));
      ceilings(join(root, "link"));
      for (const notes of [join(root, "link", "notes"), join(root, "real", "ceiling", "notes")]) {
        expect(gitTop(notes)).toBeNull();
        expect(isPlainFolder(notes)).toBe(true);
      }
    });

    it.skipIf(process.platform === "win32")(
      "looks past a ceiling whose `..` after a link leads out of the checkout, as git does",
      () => {
        const { app, notes } = checkout();
        ceilings(`${app}/c/out/..`);
        expect(gitTop(notes)).toBe(app);
        expect(isPlainFolder(notes)).toBe(false);
      },
    );

    it.skipIf(process.platform === "win32")(
      "stops at a ceiling that is a link to a folder on the way, unless an empty entry before it says take it as written",
      () => {
        const { app, notes } = checkout();
        ceilings(join(app, "link"));
        expect(gitTop(notes)).toBeNull();
        expect(isPlainFolder(notes)).toBe(true);
        // Git doesn't resolve the entries after an empty one: `app/link` is then no folder the walk passes.
        ceilings("", join(app, "link"));
        expect(gitTop(notes)).toBe(app);
        expect(isPlainFolder(notes)).toBe(false);
      },
    );

    it.skipIf(process.platform === "win32")(
      "skips a ceiling git skips: relative, or one whose real path can't be read",
      () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-repo-")));
        const ceiling = join(root, "real", "ceiling");
        mkdirSync(join(ceiling, "notes"), { recursive: true });
        git(root, "init", "-q", join(root, "real"));
        symlinkSync(join(root, "nowhere"), join(ceiling, "dangling"));
        const notes = join(ceiling, "notes");
        for (const entry of [`${ceiling}/nonexistent/..`, `${ceiling}/dangling/..`, relative(process.cwd(), ceiling)]) {
          ceilings(entry);
          expect({ entry, top: gitTop(notes) }).toEqual({ entry, top: join(root, "real") });
          expect({ entry, plain: isPlainFolder(notes) }).toEqual({ entry, plain: false });
        }
      },
    );

    it.skipIf(process.platform === "win32")(
      "takes an entry after an empty one as written, `..` and all, as git does",
      () => {
        const { app, notes } = checkout();
        ceilings("", `${app}/c/out/..`);
        expect(gitTop(notes)).toBe(app);
        expect(isPlainFolder(notes)).toBe(false);
        // A trailing slash is the folder itself.
        ceilings("", `${app}/c/`);
        expect(gitTop(notes)).toBeNull();
        expect(isPlainFolder(notes)).toBe(true);
      },
    );

    /** A checkout `app` with `c/notes` and a file `c/file`, made without links so it runs on Windows too. */
    const plainCheckout = () => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tb-repo-")));
      const app = join(root, "app");
      mkdirSync(join(app, "c", "notes"), { recursive: true });
      writeFileSync(join(app, "c", "file"), "");
      git(root, "init", "-q", app);
      return { app, notes: join(app, "c", "notes") };
    };
    /** Git's answer from `notes` and the board's three: plain, the repository root and the checkout root. */
    const answers = (notes: string) => ({
      git: gitTop(notes),
      plain: isPlainFolder(notes),
      root: repositoryRootOf(notes),
    });

    // POSIX: Windows takes `..` off before it looks, so `file/..` is `c` there.
    it.skipIf(process.platform === "win32")("honours a ceiling of a file followed by `/..`, as git does", () => {
      const { app, notes } = plainCheckout();
      ceilings(`${app}/c/file/..`);
      expect(answers(notes)).toEqual({ git: null, plain: true, root: notes });
    });
  });
});

describe("git worktrees", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  const key = (path: string | null | undefined) => (path ? normalizeWorkspaceKey(path) : null);

  it("finds the main checkout's project for a worktree of it, deepest first, until the worktree has its own", async () => {
    const fx = createGitFixture();
    try {
      // By their real paths: git writes those.
      const [main, root] = [realpathSync.native(fx.checkout), realpathSync.native(fx.root)];
      mkdirSync(join(main, "apps", "web"), { recursive: true });
      writeFileSync(join(main, "apps", "web", "keep"), "");
      git(main, "add", ".");
      git(main, "commit", "--quiet", "-m", "web");
      // One beside the checkout, and one inside it, where Claude Code puts its worktrees.
      const beside = join(root, "wt");
      const inside = join(main, ".claude", "worktrees", "wt");
      git(main, "worktree", "add", "--quiet", "-b", "beside", beside);
      git(main, "worktree", "add", "--quiet", "-b", "inside", inside);
      // A junction on Windows, which needs no rights there; a link elsewhere.
      const link = join(root, "link");
      symlinkSync(join(beside, "apps"), link, "junction");
      const plain = join(root, "plain");
      mkdirSync(plain);

      for (const path of [join(beside, "apps", "web"), join(link, "web")]) {
        const at = mainCheckoutOf(path);
        expect([key(at?.path), key(at?.main)]).toEqual([key(join(main, "apps", "web")), key(main)]);
      }
      expect(key(mainCheckoutOf(join(beside, "apps"))?.worktree)).toBe(key(beside));
      for (const path of [main, plain, "Z:/does/not/exist"]) expect([path, mainCheckoutOf(path)]).toEqual([path, null]);

      const { services: s } = machineServer();
      // Not known yet: made at the main checkout, also for a folder only the worktree's branch has.
      const fresh = join(beside, "packages", "new");
      mkdirSync(fresh, { recursive: true });
      const { project: repo, created } = s.projects.resolveOrCreate({ workspacePath: fresh });
      expect([created, key(repo.workspaceRoot), repo.title]).toEqual([true, key(main), "app"]);
      const web = s.projects.create({ workspaceRoot: join(main, "apps", "web") });
      for (const worktree of [beside, inside]) {
        expect(s.projects.resolveOrCreate({ workspacePath: worktree })).toEqual({ project: repo, created: false });
        // The one inside the checkout lies in the repository's own project too, which is less deep.
        expect(s.projects.resolve({ workspacePath: join(worktree, "apps", "web") }).id).toBe(web.id);
      }
      expect(s.projects.list()).toHaveLength(2);
      // Outside any repository, a folder is taken as given.
      expect(s.projects.resolveOrCreate({ workspacePath: plain }).project.workspaceRoot).toBe(plain);

      const own = s.projects.create({ workspaceRoot: beside });
      s.projects.update(repo.id, { archived: true });
      for (const path of [join(beside, "apps"), `${beside}/./apps`]) {
        expect(s.projects.resolveOrCreate({ workspacePath: path }).project.id).toBe(own.id);
      }
      expect(s.projects.get(repo.id).archivedAt).not.toBeNull();
    } finally {
      await fx.cleanup();
    }
  });

  it("doesn't map submodules or worktrees of a bare repository", async () => {
    const fx = createGitFixture();
    try {
      // A submodule's .git file points at its gitdir, which has no commondir.
      const sub = join(fx.root, "sub");
      mkdirSync(join(fx.root, "modules", "sub"), { recursive: true });
      mkdirSync(sub);
      writeFileSync(join(sub, ".git"), `gitdir: ${join(fx.root, "modules", "sub")}\n`);
      expect(mainCheckoutOf(sub)).toBeNull();
      const bareWorktree = join(fx.root, "bare-wt");
      git(fx.origin, "worktree", "add", "--quiet", bareWorktree, "main");
      expect(mainCheckoutOf(bareWorktree)).toBeNull();
    } finally {
      await fx.cleanup();
    }
  });
});
