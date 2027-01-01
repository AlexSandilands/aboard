import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENT_HARNESSES,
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
});

describe("a command", { timeout: DISK_TEST_TIMEOUT }, () => {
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
});
