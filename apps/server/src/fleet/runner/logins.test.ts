import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { childEnvironment } from "../../integrations/childEnv.ts";
import { silentFolders } from "../../test/silentFolders.ts";
import { createFolderLooks, type FolderLooks } from "./folderLooks.ts";
import { createTurns } from "./folderReads.ts";
import {
  LOGIN_OK_CACHE_MS,
  PUSH_FAILED_CACHE_MS,
  PUSH_OK_CACHE_MS,
  createLoginDetector,
  type ProbeResult,
} from "./logins.ts";

const ok: ProbeResult = { code: 0, stdout: "", stderr: "" };
const failed: ProbeResult = { code: 1, stdout: "", stderr: "" };

/** A machine where `installed` are on the PATH and each command line answers as `answers` says (exit 1 otherwise). */
function machine(installed: string[], answers: Record<string, ProbeResult>) {
  const ran: string[] = [];
  const detector = createLoginDetector({
    env: {},
    find: (command) => (installed.includes(command) ? `/usr/bin/${command}` : null),
    run: (exe, args) => {
      const line = `${exe.replace("/usr/bin/", "")} ${args.join(" ")}`;
      ran.push(line);
      const key = Object.keys(answers).find((k) => line.startsWith(k));
      return Promise.resolve(key ? answers[key]! : failed);
    },
  });
  return { detector, ran };
}

const states = async (detector: { logins(): Promise<Array<{ name: string; state: string }>> }) =>
  Object.fromEntries((await detector.logins()).map((l) => [l.name, l.state]));

describe("a runner's logins", () => {
  it("reports each CLI as logged in, logged out or missing", async () => {
    const { detector } = machine(["claude", "gh", "git"], {
      "claude auth status": ok,
      "gh auth status": failed,
    });
    const logins = await detector.logins();
    expect(logins.map((l) => [l.name, l.state])).toEqual([
      ["claude", "ok"],
      ["codex", "missing"],
      ["gh", "logged-out"],
      ["git", "logged-out"],
    ]);
    expect(logins.find((l) => l.name === "gh")?.detail).toContain("gh auth login");
  });

  it("counts gh's credential helper as a way to push only while gh is logged in", async () => {
    const helper = {
      code: 0,
      stdout: "credential.https://github.com.helper !/usr/bin/gh auth git-credential\n",
      stderr: "",
    };
    const out = machine(["gh", "git"], { "git config": helper });
    expect(await states(out.detector)).toMatchObject({ gh: "logged-out", git: "logged-out" });
    const loggedIn = machine(["gh", "git"], { "git config": helper, "gh auth status": ok });
    expect(await states(loggedIn.detector)).toMatchObject({ gh: "ok", git: "ok" });
  });

  it("takes another credential helper, or an SSH key GitHub greets, as a way to push", async () => {
    const store = machine(["git"], { "git config": { code: 0, stdout: "credential.helper store\n", stderr: "" } });
    expect(await states(store.detector)).toMatchObject({ git: "ok" });
    const key = machine(["git", "ssh"], {
      "ssh -T": {
        code: 1,
        stdout: "",
        stderr: "Hi alex! You've successfully authenticated, but GitHub does not provide shell access.",
      },
    });
    expect(await states(key.detector)).toMatchObject({ git: "ok" });
  });

  it("answers within the wait with what was last known, and catches up afterwards", async () => {
    let release: (result: ProbeResult) => void = () => {};
    const detector = createLoginDetector({
      env: {},
      find: (command) => (command === "gh" ? "/usr/bin/gh" : null),
      run: () => new Promise((resolve) => (release = resolve)),
    });
    expect(await states({ logins: () => detector.loginsWithin(10) })).toMatchObject({ gh: "unknown", git: "unknown" });
    release(ok);
    expect(await states(detector)).toMatchObject({ gh: "ok", claude: "missing" });
    expect(await states({ logins: () => detector.loginsWithin(10) })).toMatchObject({ gh: "ok" });
  });

  it("says unknown when a check doesn't finish, and reuses an answer for a minute", async () => {
    const { detector, ran } = machine(["claude"], { "claude auth status": { code: null, stdout: "", stderr: "" } });
    expect(await states(detector)).toMatchObject({ claude: "unknown" });
    const count = ran.length;
    await detector.logins();
    expect(ran).toHaveLength(count);
  });

  it("logs only the logins whose state changed since the last check", async () => {
    let now = 0;
    const lines: string[] = [];
    const answers: Record<string, ProbeResult> = { "claude auth status": ok, "gh auth status": ok };
    const detector = createLoginDetector(
      {
        env: {},
        find: (command) => (["claude", "gh"].includes(command) ? `/usr/bin/${command}` : null),
        run: (exe, args) => {
          const line = `${exe.replace("/usr/bin/", "")} ${args.join(" ")}`;
          const key = Object.keys(answers).find((k) => line.startsWith(k));
          return Promise.resolve(key ? answers[key]! : failed);
        },
      },
      { now: () => now, log: { warn: () => {}, info: (line: string) => lines.push(line) } },
    );
    await detector.logins();
    expect(lines).toEqual([
      "[logins] claude unchecked → ok, codex unchecked → missing, gh unchecked → ok, git unchecked → missing",
    ]);
    now += 120_000;
    await detector.logins();
    expect(lines).toHaveLength(1);
    answers["gh auth status"] = failed;
    now += LOGIN_OK_CACHE_MS;
    await detector.logins();
    expect(lines.at(-1)).toBe("[logins] gh ok → logged-out");
  });

  it("asks about a login that works every few minutes, and about one that doesn't every minute", async () => {
    let now = 0;
    const ran: string[] = [];
    const detector = createLoginDetector(
      {
        env: {},
        find: (command) => (["claude", "codex"].includes(command) ? `/usr/bin/${command}` : null),
        run: (exe, args) => {
          ran.push(`${exe.replace("/usr/bin/", "")} ${args.join(" ")}`);
          return Promise.resolve(exe.endsWith("claude") ? ok : failed);
        },
      },
      { now: () => now },
    );
    const asked = async () => {
      ran.length = 0;
      await detector.logins();
      return ran.filter((line) => /^(claude|codex) /.test(line)).map((line) => line.split(" ")[0]);
    };
    expect(await asked()).toEqual(["claude", "codex"]);
    now += 61_000;
    expect(await asked()).toEqual(["codex"]);
    now += LOGIN_OK_CACHE_MS;
    expect(await asked()).toEqual(["claude", "codex"]);
    // A new login is asked about at once.
    detector.forget();
    expect(await asked()).toEqual(["claude", "codex"]);
  });

  it("leaves the logins to the machine's detector, on a runner's other stores", async () => {
    const ran: string[] = [];
    const probes = {
      env: {},
      find: (command: string) => (command === "claude" ? "/usr/bin/claude" : null),
      run: (exe: string) => {
        ran.push(exe);
        return Promise.resolve(ok);
      },
    };
    const first = createLoginDetector(probes);
    const second = createLoginDetector(probes, { machine: first });
    expect(await second.logins()).toBe(await first.logins());
    expect(ran.filter((exe) => exe.endsWith("claude"))).toHaveLength(1);
    second.forget();
    await first.logins();
    expect(ran.filter((exe) => exe.endsWith("claude"))).toHaveLength(2);
  });
});

describe("pushing from each project's checkout", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  /** A folder that passes for a checkout: it has a `.git`. */
  const checkout = () => {
    const dir = mkdtempSync(join(tmpdir(), `${BRAND.id}-push-`));
    mkdirSync(join(dir, ".git"));
    dirs.push(dir);
    return dir;
  };

  const noCredentials: ProbeResult = {
    code: 128,
    stdout: "",
    stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
  };

  /** A runner whose git answers `push` with `push` and `get-url` with `url`; gh logged in or not. */
  function runner(opts: {
    url: string;
    push: ProbeResult | (() => Promise<ProbeResult>);
    gh?: boolean | "missing";
    dir?: string;
    unborn?: boolean;
    looks?: FolderLooks;
  }) {
    let clock = 0;
    const runs: Array<{ args: string[]; env: Record<string, string> | undefined }> = [];
    const dir = opts.dir ?? checkout();
    const detector = createLoginDetector(
      {
        env: { PATH: "/usr/bin", GIT_SSH_COMMAND: "ssh -i ~/.ssh/work" },
        find: (command) =>
          command === "git" || (command === "gh" && opts.gh !== "missing") ? `/usr/bin/${command}` : null,
        run: (exe, args, _timeout, env) => {
          runs.push({ args, env });
          if (exe.endsWith("gh")) return Promise.resolve(opts.gh === false ? failed : ok);
          if (args.includes("get-url")) return Promise.resolve({ code: 0, stdout: `${opts.url}\n`, stderr: "" });
          if (args.includes("rev-parse")) return Promise.resolve(opts.unborn ? failed : ok);
          if (args.includes("push")) return typeof opts.push === "function" ? opts.push() : Promise.resolve(opts.push);
          return Promise.resolve(failed);
        },
      },
      {
        now: () => clock,
        machineName: () => "engine",
        pushTargets: () => [{ projectId: "p1", title: "aboard", dir }],
        looks: opts.looks,
      },
    );
    /** Asks, then lets the background check finish, and asks again. */
    const settle = async () => {
      detector.pushes();
      await vi.waitFor(() => expect(detector.pushes()?.[0]?.state).not.toBe("unknown"));
      return detector.pushes()![0]!;
    };
    return { detector, runs, settle, tick: (ms: number) => (clock += ms) };
  }

  it("says nothing when the runner has no projects, so the git login stands for the machine", () => {
    expect(createLoginDetector({ env: {}, find: () => null }).pushes()).toBeNull();
  });

  it("fails an HTTPS push with no credentials, with gh's fix when gh is logged in", async () => {
    const push = await runner({ url: "https://github.com/acme/aboard.git", push: noCredentials }).settle();
    expect(push).toMatchObject({
      transport: "https",
      host: "github.com",
      state: "failing",
      command: "gh auth setup-git",
    });
    expect(push.detail).toBe(
      "HTTPS push to github.com has no credentials. Run `gh auth setup-git` on engine (gh is logged in), or use an SSH remote.",
    );
  });

  it.each([
    ["when the check looks first", false],
    ["when a status looked at the folder first", true],
  ])("says a folder didn't answer, never that it isn't set up, and starts no git in it, %s", async (_when, first) => {
    const dir = checkout();
    const drive = silentFolders(dir);
    const looks = createFolderLooks({ files: drive.files, turn: createTurns() });
    if (first) await looks.look([dir], 20);
    const r = runner({ url: "https://github.com/acme/aboard.git", push: ok, dir, looks });
    r.detector.pushes();
    await vi.waitFor(
      () =>
        expect(r.detector.pushes()?.[0]).toMatchObject({
          state: "unknown",
          detail: "Its folder didn't answer; check the drive it is on.",
        }),
      { timeout: 10_000 },
    );
    expect(r.runs.filter((run) => run.args.includes("push"))).toEqual([]);
  });

  it("asks for gh's login first when gh isn't logged in, and names no gh fix for another host", async () => {
    const out = await runner({ url: "https://github.com/acme/aboard.git", push: noCredentials, gh: false }).settle();
    expect(out).toMatchObject({ state: "failing", command: "gh auth login" });
    expect(out.detail).toContain("`gh auth login` on engine, then `gh auth setup-git`");
    const other = await runner({ url: "https://gitlab.example.com/acme/app.git", push: noCredentials }).settle();
    expect(other).toMatchObject({ host: "gitlab.example.com", state: "failing", command: null });
    expect(other.detail).toContain("credential helper for gitlab.example.com");
  });

  it("names no command when gh isn't installed, since `gh auth login` would fail", async () => {
    const push = await runner({
      url: "https://github.com/acme/aboard.git",
      push: noCredentials,
      gh: "missing",
    }).settle();
    expect(push).toMatchObject({ state: "failing", command: null });
    expect(push.detail).toContain("Install gh on engine");
  });

  it("doesn't fail a checkout with no commit yet, which has nothing to push", async () => {
    const r = runner({ url: "https://github.com/acme/empty.git", push: ok, unborn: true });
    r.detector.pushes();
    await vi.waitFor(() =>
      expect(r.detector.pushes()?.[0]).toMatchObject({
        state: "unknown",
        detail: "Checked once the checkout has a commit.",
      }),
    );
    expect(r.runs.some((run) => run.args.includes("push"))).toBe(false);
  });

  it("passes when the dry run gets through, over HTTPS with a helper or SSH with a key", async () => {
    expect(await runner({ url: "https://github.com/acme/aboard.git", push: ok }).settle()).toMatchObject({
      transport: "https",
      state: "ok",
      detail: null,
    });
    expect(await runner({ url: "git@github.com:acme/aboard.git", push: ok }).settle()).toMatchObject({
      transport: "ssh",
      host: "github.com",
      state: "ok",
    });
  });

  it("says an SSH key was refused, and quotes git for anything else", async () => {
    const refused = await runner({
      url: "ssh://git@github.com/acme/aboard.git",
      push: {
        code: 128,
        stdout: "",
        stderr: "git@github.com: Permission denied (publickey).\nfatal: Could not read\n",
      },
    }).settle();
    expect(refused.detail).toContain("Add an SSH key github.com accepts on engine");
    const missing = await runner({
      url: "https://github.com/acme/gone.git",
      push: { code: 128, stdout: "", stderr: "remote: Repository not found.\nfatal: repository 'x' not found\n" },
    }).settle();
    expect(missing.detail).toBe("HTTPS push to github.com failed. git said: repository 'x' not found.");
  });

  it("dry-runs a push of HEAD to a branch nobody has, skipping hooks, with every prompt off", async () => {
    const { runs, settle } = runner({ url: "https://github.com/acme/aboard.git", push: ok });
    await settle();
    const push = runs.find((r) => r.args.includes("push"))!;
    expect(push.args.slice(2)).toEqual([
      "push",
      "--dry-run",
      "--no-verify",
      "origin",
      `HEAD:refs/heads/${BRAND.id}-push-probe`,
    ]);
    expect(push.env).toMatchObject({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "true",
      SSH_ASKPASS_REQUIRE: "never",
      GCM_INTERACTIVE: "never",
      // The user's own ssh command keeps its key; the options go after it.
      GIT_SSH_COMMAND: "ssh -i ~/.ssh/work -o BatchMode=yes -o ConnectTimeout=10",
    });
    expect(push.env?.GIT_ALLOW_PROTOCOL).not.toContain("ext");
  });

  it("reads unknown while a check runs or when it doesn't finish, and never waits for it", async () => {
    let release: ((result: ProbeResult) => void) | null = null;
    const { detector } = runner({
      url: "https://github.com/acme/aboard.git",
      push: () => new Promise((resolve) => (release = resolve)),
    });
    expect(detector.pushes()?.[0]).toMatchObject({ state: "unknown", detail: "Being checked." });
    // The folder is looked up first, so the push starts some time after it was asked for.
    const finish = await vi.waitFor(() => {
      if (!release) throw new Error("the push hasn't started");
      return release;
    });
    finish({ code: null, stdout: "", stderr: "" });
    await vi.waitFor(() => expect(detector.pushes()?.[0]?.detail).toContain("didn't finish within 20s"));
  });

  it("shows a project with no checkout as not cloned", async () => {
    const gone = join(tmpdir(), `${BRAND.id}-no-such-checkout`);
    const push = await runner({ url: "x", push: ok, dir: gone }).settle();
    expect(push).toMatchObject({
      state: "not-cloned",
      transport: null,
      detail: "Checked once its folder is set up here.",
    });
  });

  it("checks a pass again after 10 minutes and a failure after a minute", async () => {
    let answer = noCredentials;
    const r = runner({ url: "https://github.com/acme/aboard.git", push: () => Promise.resolve(answer) });
    const pushes = () => r.runs.filter((run) => run.args.includes("push")).length;
    expect((await r.settle()).state).toBe("failing");
    r.tick(PUSH_FAILED_CACHE_MS - 1);
    r.detector.pushes();
    expect(pushes()).toBe(1);
    answer = ok;
    r.tick(2);
    r.detector.pushes();
    await vi.waitFor(() => expect(r.detector.pushes()?.[0]?.state).toBe("ok"));
    r.tick(PUSH_OK_CACHE_MS - 1);
    r.detector.pushes();
    expect(pushes()).toBe(2);
    r.tick(2);
    r.detector.pushes();
    await vi.waitFor(() => expect(pushes()).toBe(3));
  });
});

describe("a dry-run push in a real repository", () => {
  it("gets through to a local origin without running the pre-push hook", async () => {
    const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-push-real-`));
    try {
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
          cwd,
          env: childEnvironment(),
          stdio: "pipe",
        });
      const origin = join(root, "origin.git");
      const repo = join(root, "repo");
      mkdirSync(origin);
      mkdirSync(repo);
      git(origin, "init", "--quiet", "--bare");
      git(repo, "init", "--quiet");
      writeFileSync(join(repo, "a.txt"), "a\n");
      git(repo, "add", "a.txt");
      git(repo, "commit", "--quiet", "-m", "a");
      git(repo, "remote", "add", "origin", origin);
      const marker = join(root, "hook-ran");
      writeFileSync(join(repo, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
      const detector = createLoginDetector({}, { pushTargets: () => [{ projectId: "p1", title: "repo", dir: repo }] });
      detector.pushes();
      await vi.waitFor(() => expect(detector.pushes()?.[0]?.state).toBe("ok"), { timeout: 20_000 });
      expect(existsSync(marker)).toBe(false);
      // Nothing was pushed: a dry run sends nothing.
      expect(execFileSync("git", ["branch", "--list"], { cwd: origin, encoding: "utf8" }).trim()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
