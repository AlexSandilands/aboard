import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_HARNESSES,
  BRAND,
  brandEnv,
  CLI_SIGN_IN_CODE_PATH,
  commandAnswerPath,
  DEVICES_PATH,
  type CommandRun,
  type DeviceList,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardsServer, stopServers, type BoardsServer } from "../../server/src/test/boards.ts";
import { LOCAL_SIGN_IN } from "../../server/src/test/serverConfig.ts";
import { DISK_TEST_TIMEOUT, SERVER_WAIT } from "../../server/src/test/timeouts.ts";
import { memoryKeychain, removeHomes, testCli } from "./testCli.ts";

// The command line against a whole Cortex: `local` sign-in, whose pages are the owner, as a computer's own.

afterEach(async () => {
  await stopServers();
  removeHomes();
});

const start = () => boardsServer({ signIn: LOCAL_SIGN_IN });
const answer = (s: BoardsServer, id: string, yes: boolean) =>
  s.json<CommandRun>(commandAnswerPath(id), { method: "POST", json: { yes } });
const waiting = (s: BoardsServer) =>
  vi.waitFor(() => {
    const [run] = s.host.commands.waiting();
    if (!run) throw new Error("nothing waits");
    return run;
  }, SERVER_WAIT);
/** The command line of a computer that is signed in with a key of its own, as another than the server's is. */
function withKey(s: BoardsServer, own: Parameters<typeof testCli>[0] = {}) {
  const { token } = s.host.contexts()[0]!.services.devices.add({ kind: "cli", name: "laptop" });
  const t = testCli(own);
  Object.assign(t.cli.env, { [brandEnv("SERVER")]: s.server.url, [brandEnv("KEY")]: token });
  return t;
}

/** The board `s` has, with a project of the repository the folder of `gitOrigin` is a checkout of. */
const boardWith = (s: BoardsServer) => {
  const { services } = s.host.contexts()[0]!;
  const project = services.projects.create({ title: "App", repository: "github.com/acme/app" });
  return { services, project };
};
/** With a login in it, as some checkouts have. */
const gitOrigin = async () => "https://alex:s3cret@github.com/acme/app.git";

describe("a command for a task", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("adds one to the project of the folder, planned from a file, and shows its plan", async () => {
    const s = await start();
    const { services, project } = boardWith(s);
    const { type, home } = withKey(s, { gitOrigin });
    writeFileSync(join(home, "plan.md"), "## Build\n\n- [ ] Write it\n- [ ] Test it\n");
    const made = await type("tasks", "create", "Ship it", "--file", "plan.md", "--tier", "light", "--json");
    expect(made.exit).toBe(0);
    const { task } = JSON.parse(made.out);
    expect(services.tasks.detail(task.id)).toMatchObject({
      projectId: project.id,
      status: "planned",
      phases: [{ title: "Build", steps: [{ title: "Write it" }, { title: "Test it" }] }],
      suggestedModel: { tier: "light" },
    });
    // What is kept of the command has the address, and no login.
    const record = (await type("history", "--json")).out;
    expect(record).toContain("github.com/acme/app");
    expect(record).not.toContain("s3cret");
    expect((await type("plan", "show", "1")).out).toMatch(/#1 Ship it\n0 of 2 steps done/);
    writeFileSync(join(home, "steps.json"), JSON.stringify([{ step: "1.1", notes: "Half way" }]));
    expect((await type("plan", "edit", "1", "--file", "steps.json")).exit).toBe(0);
    expect(services.tasks.detail(task.id).phases[0]!.steps[0]!.notes).toBe("Half way");
  });

  it("asks for the project where the folder has no repository, and takes it by its name", async () => {
    const s = await start();
    const { services, project } = boardWith(s);
    const { type } = withKey(s);
    const lost = await type("tasks", "add", "Log it");
    expect(lost).toMatchObject({ exit: 2, out: "" });
    expect(lost.said).toMatch(/--project, or pass --general/);
    expect((await type("tasks", "add", "Log it", "--project", "app")).exit).toBe(0);
    expect((await type("tasks", "add", "Other", "--general")).exit).toBe(0);
    const unknown = await type("tasks", "add", "x", "--project", "Nope");
    expect(unknown.said).toMatch(/no project Nope.*App/);
    expect(services.tasks.summaries({ projectId: project.id }).map((t) => t.title)).toEqual(["Log it"]);
    expect((await type("tasks", "list", "--project", "github.com/acme/app")).out).toContain("Log it");
  });

  it("asks which board, when two have the project", async () => {
    const s = await start();
    boardWith(s);
    const home = await s.add("Home");
    s.host
      .contexts()
      .find((c) => c.server!.boardId === home.id)!
      .services.projects.create({ title: "App", repository: "github.com/acme/app" });
    const { type } = withKey(s, { gitOrigin });
    expect((await type("tasks", "add", "x", "--project", "App")).said).toContain("Name the board with --board");
    expect((await type("tasks", "add", "x")).said).toContain("--board");
    expect((await type("tasks", "add", "x", "--project", "App", "--board", "Home", "--json")).exit).toBe(0);
  });

  it("saves an image, over no other file and in no other folder", async () => {
    const s = await start();
    const { services, project } = boardWith(s);
    const task = services.tasks.create({ projectId: project.id, title: "Fix the layout" });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const image = services.attachments.upload({ taskId: task.id, filename: "bug.png", mime: "image/png", bytes });
    const { type, home } = withKey(s);
    const saved = await type("tasks", "image", "1", image.id, "--json");
    expect(JSON.parse(saved.out)).toMatchObject({ savedTo: join(home, "bug.png") });
    expect(saved.out).not.toContain(bytes.toString("base64"));
    expect(readFileSync(join(home, "bug.png"))).toEqual(bytes);
    const again = await type("tasks", "image", "1", image.id);
    expect(again).toMatchObject({ exit: 1, out: "" });
    expect(again.said).toContain("a file of that name already");
    expect((await type("tasks", "image", "1", image.id, "-o", "other.png")).out).toBe(
      `Saved ${join(home, "other.png")}`,
    );
  });
});

describe("a command", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("prints what it gives, as text or as data", async () => {
    const s = await start();
    const { type } = withKey(s);
    const text = await type("boards", "list");
    expect(text).toMatchObject({ exit: 0, said: "" });
    expect(text.out).toContain("open");
    const data = await type("boards", "ls", "--json");
    expect(JSON.parse(data.out)).toMatchObject({ boards: [{ isDefault: true }] });
  });

  it("says what is wrong and exits by it, as JSON when asked", async () => {
    const s = await start();
    const { type } = withKey(s);
    expect(await type("boards", "show", "nope")).toMatchObject({ exit: 1, out: "" });
    const json = await type("boards", "show", "nope", "--json");
    expect(JSON.parse(json.out)).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(await type("frob")).toMatchObject({ exit: 2 });
    expect(JSON.parse((await type("frob", "--json")).out)).toMatchObject({ error: { code: "USAGE" } });
  });

  it("waits for the yes, and prints what came of it", async () => {
    const s = await start();
    const { type } = withKey(s, { tty: true });
    expect((await type("boards", "create", "Old")).exit).toBe(0);
    expect((await type("boards", "archive", "old")).exit).toBe(0);
    const deleting = type("boards", "delete", "old");
    await answer(s, (await waiting(s)).id, true);
    const { exit, out, said } = await deleting;
    expect([exit, out]).toEqual([0, "Deleted the board Old."]);
    expect(said).toContain("Delete the board “Old” for good?");
    expect((await s.list()).map((b) => b.name)).not.toContain("Old");
  });

  it("exits with 1 on a no, and with 3 when nobody reads along and no answer came", async () => {
    const s = await start();
    const { type } = withKey(s);
    await type("boards", "create", "Old");
    await type("boards", "archive", "old");
    const later = await type("boards", "delete", "old");
    expect(later).toMatchObject({ exit: 3, out: "" });
    const { id } = await waiting(s);
    expect(later.said).toContain(`requests wait ${id}`);
    expect(JSON.parse((await type("requests", "wait", id, "--no-wait", "--json")).out)).toMatchObject({
      request: { id, state: "waiting" },
    });
    await answer(s, id, false);
    expect(await type("requests", "wait", id)).toMatchObject({ exit: 1, said: expect.stringContaining("said no") });
  });

  it("is followed on over a Cortex that is away for a while, and says how to go on when it stays away", async () => {
    const s = await start();
    const { token } = s.host.contexts()[0]!.services.devices.add({ kind: "cli", name: "laptop" });
    /** How many of the next looks fail, as they do while Cortex restarts: from a proxy, and from itself or a runner. */
    let away = 0;
    const answers = [
      () => new Response("Bad gateway", { status: 502 }),
      () => Response.json({ error: { code: "UNAVAILABLE", message: "It is starting" } }, { status: 503 }),
    ];
    const t = testCli({
      tty: true,
      retryMs: 1,
      fetch: async (input, init) => (init?.method === "GET" && away-- > 0 ? answers[away % 2]!() : fetch(input, init)),
    });
    Object.assign(t.cli.env, { [brandEnv("SERVER")]: s.server.url, [brandEnv("KEY")]: token });
    await t.type("boards", "create", "Old");
    await t.type("boards", "archive", "old");
    away = 4;
    const deleting = t.type("boards", "delete", "old");
    const { id } = await waiting(s);
    await vi.waitFor(() => expect(away).toBeLessThan(0), SERVER_WAIT);
    away = Number.POSITIVE_INFINITY;
    await answer(s, id, false);
    away = 0;
    expect(await deleting).toMatchObject({ exit: 1, said: expect.stringContaining("said no") });

    const again = t.type("boards", "delete", "old");
    away = Number.POSITIVE_INFINITY;
    const lost = await again;
    expect(lost).toMatchObject({ exit: 4, out: "" });
    expect(lost.said).toContain(`requests wait ${(await waiting(s)).id}`);
  });

  it("is taken back by Ctrl-C while it waits", async () => {
    const s = await start();
    const { type, interrupt } = withKey(s, { tty: true });
    await type("boards", "create", "Old");
    await type("boards", "archive", "old");
    const deleting = type("boards", "delete", "old");
    await waiting(s);
    interrupt();
    expect(await deleting).toMatchObject({ exit: 130, said: expect.stringContaining("Taken back") });
    expect(s.host.commands.waiting()).toEqual([]);
  });

  it("isn't waited for with --no-wait, though it runs on", async () => {
    const s = await start();
    const { type } = withKey(s);
    const create = s.host.create.bind(s.host);
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    vi.spyOn(s.host, "create").mockImplementation(async (input) => (await held, create(input)));
    const started = Date.now();
    const slow = await type("boards", "create", "Slow", "--no-wait");
    expect(slow).toMatchObject({ exit: 3, out: "" });
    expect(Date.now() - started).toBeLessThan(10_000);
    go();
    const id = /requests wait (\w+)/.exec(slow.said)![1]!;
    expect((await type("requests", "wait", id)).out).toContain("Made the board Slow");
  });

  it("takes a text from the standard input, and a picture from this computer", async () => {
    const s = await start();
    const { services } = s.host.contexts()[0]!;
    const project = services.projects.create({ title: "Shop" });
    const task = services.tasks.create({
      projectId: project.id,
      title: "Fix it",
      plan: { phases: [{ title: "One", steps: [{ title: "Do it" }] }] },
    });
    const t = withKey(s, { stdin: async () => "from a pipe\n" });
    writeFileSync(join(t.home, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
    const done = await t.type("step", String(task.number), "1.1", "done", "--notes", "-", "--image", "shot.png");
    expect(done).toMatchObject({ exit: 0 });
    const step = services.tasks.detail(task.id).phases[0]!.steps[0]!;
    expect(step.status).toBe("done");
    expect(step.notes).toMatch(/^from a pipe\n\n!\[shot\.png\]/);
    expect(await t.type("step", String(task.number), "1.1", "--image", "gone.png")).toMatchObject({
      exit: 2,
      said: expect.stringContaining("no such file"),
    });
    expect((await t.type("open", String(task.number))).out).toContain(`/?task=${task.number}`);
    expect(t.opened).toHaveLength(1);
  });
});

describe("who asks", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("is an agent under one's host, and through no flag less than that", async () => {
    const s = await start();
    const t = withKey(s);
    t.cli.env[AGENT_HARNESSES["claude-code"].idEnvVar] = randomUUID();
    await t.type("boards", "create", "Side");
    expect(await t.type("boards", "archive", "side")).toMatchObject({ exit: 3 });
    expect(await waiting(s)).toMatchObject({ by: { agent: true, name: "claude-code on laptop" } });
  });

  it("is the agent under any value of --agent, and an empty one is refused", async () => {
    const s = await start();
    const t = withKey(s);
    t.cli.env[AGENT_HARNESSES["claude-code"].idEnvVar] = randomUUID();
    for (const flag of [["--agent="], ["--agent", ""], ["--agent", "  "], ["--agent", "x".repeat(61)]]) {
      expect(await t.type("whoami", ...flag)).toMatchObject({ exit: 2, out: "" });
    }
    expect(JSON.parse((await t.type("whoami", "--agent", "reviewer", "--json")).out)).toMatchObject({
      agent: true,
      name: "reviewer on laptop",
    });
    expect(await t.type("whoami", "--server=")).toMatchObject({ exit: 2 });
    expect((await t.type("doctor")).out).toContain("an agent (claude-code)");
  });

  it("is this computer's Cortex without signing in, and nobody without one", async () => {
    const s = await start();
    const here = testCli({ localCortex: s.server.url });
    expect((await here.type("whoami")).out).toContain("none needed on this computer");
    const alone = await testCli().type("status");
    expect(alone).toMatchObject({ exit: 4, said: expect.stringContaining("login") });
  });
});

/** What the owner's browser does with the page that `login` opened: reads the form, and presses a button. */
async function press(s: BoardsServer, url: string, decision: "allow" | "cancel") {
  const { pathname, search, searchParams } = new URL(url);
  expect((await s.request(`${pathname}${search}`)).status).toBe(200);
  const res = await s.request(pathname, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams([...searchParams, ["decision", decision]]).toString(),
  });
  expect(res.status).toBe(303);
  return fetch(res.headers.get("location")!);
}

describe("login", { timeout: DISK_TEST_TIMEOUT }, () => {
  /** A Cortex that needs a key, which `local` sign-in on the same computer doesn't. */
  const strict = async (own: Parameters<typeof testCli>[0] = {}) => {
    const s = await start();
    const asksForKeys: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const path = new URL(input).pathname;
      if (path.startsWith("/api/commands") && !headers.has("authorization")) {
        return Response.json({ error: { code: "UNAUTHORIZED", message: "Sign in" } }, { status: 401 });
      }
      return fetch(input, init);
    };
    return { s, t: testCli({ fetch: asksForKeys, ...own }) };
  };
  const cliKeys = async (s: BoardsServer) =>
    (await s.json<DeviceList>(DEVICES_PATH)).devices.filter((d) => d.kind === "cli");

  it("keeps a key the owner allowed in the browser, and ends it at logout", async () => {
    const { s, t } = await strict();
    const signingIn = t.type("login", s.server.url);
    await vi.waitFor(() => expect(t.opened).toHaveLength(1), SERVER_WAIT);
    expect((await press(s, t.opened[0]!, "allow")).status).toBe(200);
    expect(await signingIn).toMatchObject({ exit: 0, out: expect.stringContaining("Signed in to") });
    const file = join(t.home, "profiles.json");
    const others = process.platform === "win32" ? 0 : statSync(file).mode & 0o077;
    expect(others).toBe(0);
    expect((await t.type("whoami")).out).toContain("laptop");
    expect(await cliKeys(s)).toHaveLength(1);

    // Signing in again ends the key from before.
    const again = t.type("login");
    await vi.waitFor(() => expect(t.opened).toHaveLength(2), SERVER_WAIT);
    await press(s, t.opened[1]!, "allow");
    expect((await again).exit).toBe(0);
    expect(await cliKeys(s)).toHaveLength(1);

    expect((await t.type("logout")).exit).toBe(0);
    expect(await cliKeys(s)).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ current: null, profiles: [] });
  });

  it("puts the key in the keychain where there is one, and says when it was ended elsewhere", async () => {
    const keychain = memoryKeychain();
    const { s, t } = await strict({ keychain });
    const signingIn = t.type("login", s.server.url, "--name", "home");
    await vi.waitFor(() => expect(t.opened).toHaveLength(1), SERVER_WAIT);
    await press(s, t.opened[0]!, "allow");
    expect((await signingIn).out).toContain("keychain");
    const [key] = keychain.held.values();
    expect(readFileSync(join(t.home, "profiles.json"), "utf8")).not.toContain(key);
    expect((await t.type("boards", "list")).exit).toBe(0);

    const [device] = await cliKeys(s);
    expect((await s.request(`${DEVICES_PATH}/${device!.id}`, { method: "DELETE" })).ok).toBe(true);
    expect(await t.type("boards", "list")).toMatchObject({ exit: 4, said: expect.stringContaining("Sign in again") });
    expect((await t.type("profile", "remove", "home")).exit).toBe(0);
    expect(keychain.held.size).toBe(0);
  });

  it("gets nothing when the owner cancels", async () => {
    const { s, t } = await strict();
    const signingIn = t.type("login", s.server.url);
    await vi.waitFor(() => expect(t.opened).toHaveLength(1), SERVER_WAIT);
    await press(s, t.opened[0]!, "cancel");
    expect(await signingIn).toMatchObject({ exit: 1, said: expect.stringContaining("cancelled") });
    expect(existsSync(join(t.home, "profiles.json"))).toBe(false);
    // One that never had a key isn't told that it was ended.
    const { exit, said } = await t.type("status", "--server", s.server.url);
    expect([exit, said]).toEqual([4, expect.stringMatching(/isn't signed in to \S+\. Sign in with/)]);
  });

  /** Starts signing in, and gives the page it opened and the end of it. */
  const opening = async (t: ReturnType<typeof testCli>, ...words: string[]) => {
    const before = t.opened.length;
    const done = t.type("login", ...words);
    await vi.waitFor(() => expect(t.opened).toHaveLength(before + 1), SERVER_WAIT);
    return { page: t.opened[before]!, done };
  };
  const profilesOf = (t: ReturnType<typeof testCli>) =>
    JSON.parse(readFileSync(join(t.home, "profiles.json"), "utf8")) as {
      current: string;
      profiles: Array<{ name: string; url: string }>;
    };

  it("takes no other server's place when two are open at once, and leaves no key behind", async () => {
    const keychain = memoryKeychain();
    const { s: one, t } = await strict({ keychain });
    const two = await start();
    const first = await opening(t, one.server.url, "--name", "Work");
    const second = await opening(t, two.server.url, "--name", "work");
    await press(two, second.page, "allow");
    expect((await second.done).exit).toBe(0);
    await press(one, first.page, "allow");
    expect(await first.done).toMatchObject({ exit: 1, said: expect.stringContaining("wasn't kept") });
    expect(profilesOf(t)).toMatchObject({ current: "work", profiles: [{ name: "work", url: two.server.url }] });
    expect([await cliKeys(one), await cliKeys(two)]).toMatchObject([[], [{ name: "laptop" }]]);
    expect(keychain.held.size).toBe(1);
    expect((await t.type("whoami")).exit).toBe(0);
  });

  it("finds names of their own for two that weren't given one, and keeps one key for each server", async () => {
    const { s: one, t } = await strict();
    const two = await start();
    const logins = [
      await opening(t, one.server.url),
      await opening(t, two.server.url),
      await opening(t, one.server.url),
    ];
    for (const [i, s] of [one, two, one].entries()) {
      await press(s, logins[i]!.page, "allow");
      expect((await logins[i]!.done).exit).toBe(0);
    }
    const { profiles } = profilesOf(t);
    expect(profiles.map((p) => p.url)).toEqual([one.server.url, two.server.url]);
    expect(new Set(profiles.map((p) => p.name)).size).toBe(2);
    expect([(await cliKeys(one)).length, (await cliKeys(two)).length]).toEqual([1, 1]);
    for (const { name } of profiles) expect((await t.type("whoami", "--profile", name)).exit).toBe(0);
  });

  it("shows a code where there is no browser", async () => {
    let said = "";
    const { s, t } = await strict({ browse: async () => false, say: (text) => void (said += `${text}\n`) });
    const signingIn = t.type("login", s.server.url);
    const code = await vi.waitFor(() => /\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/.exec(said)![0], SERVER_WAIT);
    const typed = await s.request(CLI_SIGN_IN_CODE_PATH, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, decision: "allow" }).toString(),
    });
    expect(typed.status).toBe(200);
    expect(await signingIn).toMatchObject({ exit: 0 });
    expect(await cliKeys(s)).toHaveLength(1);
  });

  it("needs no key for this computer's own Cortex, and refuses what isn't one", async () => {
    const s = await start();
    const t = testCli();
    expect(await t.type("login", s.server.url)).toMatchObject({
      exit: 0,
      out: expect.stringContaining("needs no key"),
    });
    expect((await t.type("status")).exit).toBe(0);
    expect((await t.type("profile", "list")).out).toContain("* local");
    expect(await t.type("login", "http://127.0.0.1:9")).toMatchObject({ exit: 4 });
  });
});

describe("several servers", { timeout: DISK_TEST_TIMEOUT }, () => {
  const kept = (home: string) =>
    JSON.parse(readFileSync(join(home, "profiles.json"), "utf8")) as { current: string; profiles: { name: string }[] };

  it("are switched between by name, in any case, and none takes another's place", async () => {
    const [one, two] = [await start(), await start()];
    const t = testCli();
    await t.type("login", one.server.url, "--name", "Home");
    await t.type("login", two.server.url, "--name", "work");
    await one.add("One");
    await two.add("Two");
    expect((await t.type("boards", "list")).out).toContain("Two");
    expect(await t.type("profile", "use", "HOME")).toMatchObject({
      exit: 0,
      out: `Commands go to ${one.server.url} now.`,
    });
    expect((await t.type("boards", "list")).out).toContain("One");
    expect((await t.type("profile", "list")).out).toMatch(/^\* Home .*\n {2}work /);

    // Each of these would have left a profile with another's address, or two that are one to whoever types them.
    for (const words of [
      [two.server.url, "--name", "home"],
      [two.server.url, "--profile", "home"],
      ["--profile", "home", "--name", "work"],
    ]) {
      expect(await t.type("login", ...words)).toMatchObject({ exit: 2 });
    }
    expect(await t.type("login", "--profile", "home", "--name", "HOME")).toMatchObject({ exit: 0 });
    expect(kept(t.home)).toMatchObject({ current: "HOME", profiles: [{ name: "HOME" }, { name: "work" }] });
    expect((await t.type("profile", "remove", "Work")).exit).toBe(0);
    expect(kept(t.home).profiles.map((p) => p.name)).toEqual(["HOME"]);
  });
});

describe("app open", () => {
  it("starts the desktop app where it is, and says when it isn't there", async () => {
    const launched: string[] = [];
    const t = testCli({ platform: "win32", launch: async (command) => Boolean(launched.push(command)) });
    t.cli.env.LOCALAPPDATA = t.home;
    expect(await t.type("app", "open")).toMatchObject({ exit: 1, said: expect.stringContaining("wasn't found") });
    const folder = join(t.home, "Programs", BRAND.id);
    mkdirSync(folder, { recursive: true });
    const app = join(folder, `${BRAND.name}.exe`);
    writeFileSync(app, "");
    expect(await t.type("app", "open")).toMatchObject({ exit: 0, out: `Opened ${BRAND.name}.` });
    expect(launched).toEqual([app]);
  });
});

describe("finding what is wrong", { timeout: DISK_TEST_TIMEOUT }, () => {
  it("checks each part, and fails when one does", async () => {
    const s = await start();
    const good = await testCli({ localCortex: s.server.url }).type("doctor");
    expect(good).toMatchObject({ exit: 0 });
    expect(good.out).toMatch(/ok {2}Signed in/);
    const bad = await testCli().type("doctor", "--json");
    expect(bad.exit).toBe(1);
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false });
  });
});

describe("completion", () => {
  it("offers commands, flags and values, and a script for each shell", async () => {
    const { type } = testCli();
    const offered = async (...words: string[]) =>
      (await type("__complete", ...words)).out.split("\n").map((l) => l.split("\t")[0]);
    expect(await offered("bo")).toEqual(["boards"]);
    expect(await offered("boards", "re")).toEqual(["boards rename", "boards restore"].map((c) => c.split(" ")[1]));
    expect(await offered("logs", "--se")).toEqual(["--search", "--server"]);
    expect(await offered("step", "42", "2.3", "in")).toEqual(["in_progress"]);
    expect(await offered("step", "42", "2.3", "--image", "")).toEqual([":files"]);
    expect(await offered("tasks", "edit", "42", "--auto-review", "")).toEqual(["none"]);
    for (const shell of ["bash", "zsh", "fish"]) {
      expect((await type("completion", shell)).out).toContain("__complete");
    }
  });
});
