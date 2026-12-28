import { randomUUID } from "node:crypto";
import {
  AgentHarness,
  GITHUB_APP_CONNECT_PATH,
  GITHUB_APP_PATH,
  MACHINE_PROTOCOL_VERSION,
  SETUP_PATH,
  type MachineDescriptor,
  type SetupStatus,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GhError, type RunGh } from "../integrations/git/gh.ts";
import { backupServer, contextOf, endBackups, REPO } from "../test/backups.ts";
import { boardsServer } from "../test/boards.ts";
import { createFakeBucket, TEST_BUCKET } from "../test/fakeBucket.ts";
import { createFakeGithub } from "../test/fakeGithub.ts";
import { createTestHarness } from "../test/harness.ts";
import { LOCAL_SIGN_IN, OWN_COMPUTER, TEST_SIGN_IN } from "../test/serverConfig.ts";
import { signInBrowser } from "../test/signIn.ts";

// What the setup guide's button and dots go by. What a machine does to be connected is boardAccess.test.ts's.

type Harness = ReturnType<typeof createTestHarness>;

const read = async (h: Harness): Promise<SetupStatus> =>
  (await (await (await signInBrowser(h)).request(SETUP_PATH)).json()) as SetupStatus;

/** A machine that joined, and what it said of its CLIs: nothing yet unless `registered` is given. */
function join(h: Harness, registered?: Partial<Record<AgentHarness, boolean>>) {
  const { device } = h.services.devices.add({ kind: "runner", name: "engine" });
  const instanceId = randomUUID();
  h.integrations.fleet.joined(device, {
    instanceId,
    name: "engine",
    protocolVersion: MACHINE_PROTOCOL_VERSION,
  } as MachineDescriptor);
  const { id } = h.services.fleet.byInstance(instanceId)!;
  if (!registered) return;
  h.services.fleet.storeReport(id, {
    providers: {
      ok: true,
      readAt: new Date().toISOString(),
      value: {
        mcpUrl: "http://127.0.0.1:4318/mcp",
        checkedAt: new Date().toISOString(),
        providers: AgentHarness.options
          .filter((provider) => registered[provider] !== undefined)
          .map((provider) => ({
            id: provider,
            cli: { found: true, path: null, version: null, error: null },
            mcp: { registered: registered[provider]!, connected: null, scope: "user", name: null, detail: null },
            t3: null,
            models: null,
          })),
      },
    },
  });
}

const use = (h: Harness, provider: AgentHarness) =>
  h.services.settings.update({ providers: [{ id: provider, enabled: true, cliPath: null }] });

afterEach(endBackups);
afterEach(() => vi.useRealTimers());

describe("what is set up", () => {
  it("has nothing on a cloud Cortex that just started, and doesn't know of a backup it has none of", async () => {
    const h = createTestHarness({ signIn: TEST_SIGN_IN });
    h.services.projects.ensureGeneral();
    expect(await read(h)).toEqual({
      agents: "missing",
      github: "missing",
      projects: "missing",
      sail: "missing",
      backup: "unknown",
    });
  });

  it("isn't answered to someone who isn't signed in, and a runner has none", async () => {
    expect((await createTestHarness().request(SETUP_PATH, { headers: { authorization: "" } })).status).toBe(401);
    expect((await createTestHarness({ role: "runner" }).request(SETUP_PATH)).status).toBe(404);
  });

  describe("agents", () => {
    it("aren't known of while a machine hasn't said what it has", async () => {
      const h = createTestHarness();
      use(h, "codex");
      join(h);
      expect((await read(h)).agents).toBe("unknown");
      // Nor while it couldn't read them.
      const [machine] = h.services.fleet.list();
      const failed = { ok: false as const, readAt: new Date().toISOString(), error: "claude --version timed out" };
      h.services.fleet.storeReport(machine!.id, { providers: failed });
      expect((await read(h)).agents).toBe("unknown");
      // Another that has none of them doesn't settle it, one with a connected one does.
      join(h, { codex: false });
      expect((await read(h)).agents).toBe("unknown");
      join(h, { codex: true });
      expect((await read(h)).agents).toBe("done");
    });

    it("are missing where none is connected, or the one that is, is switched off", async () => {
      const h = createTestHarness();
      join(h, { codex: true, "claude-code": false });
      expect((await read(h)).agents).toBe("missing");
      use(h, "claude-code");
      expect((await read(h)).agents).toBe("missing");
      use(h, "codex");
      expect((await read(h)).agents).toBe("done");
    });

    it("can be one that calls a cloud Cortex itself, once it did", async () => {
      const h = createTestHarness();
      const { token } = h.services.devices.add({ kind: "client", name: "Laptop" });
      expect((await read(h)).agents).toBe("missing");
      await h.request("/api/board", { headers: { authorization: `Bearer ${token}` } });
      expect((await read(h)).agents).toBe("done");
    });
  });

  it("asks this computer's gh once, and doesn't know until it answered", async () => {
    const answers = async (runGh: RunGh) => {
      const h = createTestHarness({ ...OWN_COMPUTER, integrations: { runGh } });
      const first = (await (await h.request(SETUP_PATH)).json()) as SetupStatus;
      await h.integrations.checkGh();
      return [first.github, ((await (await h.request(SETUP_PATH)).json()) as SetupStatus).github];
    };
    expect(await answers(createFakeGithub().runGh)).toEqual(["unknown", "done"]);
    const none: RunGh = () => Promise.reject(new GhError("no gh", true));
    expect(await answers(none)).toEqual(["unknown", "missing"]);
  });

  it("looks at a gh that isn't signed in again, and tells the open pages once it is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const signedIn = createFakeGithub().runGh;
    let runGh: RunGh = () => Promise.reject(new GhError("no gh", true));
    let calls = 0;
    const h = createTestHarness({
      ...OWN_COMPUTER,
      integrations: {
        runGh: (...args) => {
          calls++;
          return runGh(...args);
        },
      },
    });
    const github = async () => ((await (await h.request(SETUP_PATH)).json()) as SetupStatus).github;
    const told = () => h.events.filter((e) => e.type === "integrations.changed").length;
    await h.integrations.checkGh();
    expect(await github()).toBe("missing");
    runGh = signedIn;
    // Just looked at, as every open page asks.
    const before = calls;
    expect(await github()).toBe("missing");
    expect([calls, told()]).toEqual([before, 0]);

    vi.setSystemTime(Date.now() + 6_000);
    expect(await github()).toBe("missing");
    await vi.waitFor(() => expect(told()).toBe(1));
    expect(await github()).toBe("done");
    // Once it is reached there is nothing to look for.
    vi.setSystemTime(Date.now() + 6_000);
    const after = calls;
    await github();
    expect([calls, told()]).toEqual([after, 1]);
  });

  it("counts a project of any board, but not General or an archived one", async () => {
    const s = await boardsServer({ signIn: LOCAL_SIGN_IN });
    const setup = () => s.json<SetupStatus>(SETUP_PATH);
    const [first] = await s.list();
    const { projects } = contextOf(s, first!).services;
    projects.ensureGeneral();
    const shop = projects.create({ title: "Shop", repository: "https://github.com/kay/shop" });
    projects.update(shop.id, { archived: true });
    expect((await setup()).projects).toBe("missing");
    const other = await s.add("Home");
    contextOf(s, other).services.projects.create({ title: "Site", repository: "https://github.com/kay/site" });
    expect((await setup()).projects).toBe("done");
  });

  it("goes on in the board that connecting GitHub started from, though GitHub's return names none", async () => {
    const s = await boardsServer({ signIn: LOCAL_SIGN_IN });
    const other = await s.add("Home");
    const at = other.path.replace(/\/$/, "");
    expect(at).toBe(`/b/${other.id}`);
    await s.request(`${at}${GITHUB_APP_CONNECT_PATH}?from=setup`);
    const back = await s.request(`${GITHUB_APP_PATH}/installed?installation_id=1`, { redirect: "manual" });
    expect(new URL(back.headers.get("location")!).pathname).toBe(`${at}/setup`);
  });

  it("counts an automation that is on anywhere", async () => {
    const h = createTestHarness();
    h.services.sail.setScope("board", null, "review_prs", { mode: "off" });
    expect((await read(h)).sail).toBe("missing");
    const { id } = h.services.projects.create({ title: "Shop", repository: "https://github.com/kay/shop" });
    h.services.sail.setScope("project", id, "review_prs", { mode: "on" });
    expect((await read(h)).sail).toBe("done");
    h.services.sail.setScope("project", id, "review_prs", { mode: "inherit" });
    h.services.sail.setScope("board", null, "review_prs", { mode: "preview" });
    expect((await read(h)).sail).toBe("done");
  });

  it("doesn't count one that is on only for a project or an epic that is archived", async () => {
    const h = createTestHarness();
    const { sail, projects, tasks } = h.services;
    const on = async () => (await read(h)).sail;
    const { id } = projects.create({ title: "Shop", repository: "https://github.com/kay/shop" });
    sail.setScope("project", id, "review_prs", { mode: "on" });
    projects.update(id, { archived: true });
    expect(await on()).toBe("missing");
    projects.update(id, { archived: false });
    expect(await on()).toBe("done");

    sail.setScope("project", id, "review_prs", { mode: "inherit" });
    const epic = tasks.create({ projectId: id, title: "Checkout", kind: "epic" } as never);
    sail.setScope("epic", epic.id, "start_planned", { mode: "on" }, id);
    expect(await on()).toBe("done");
    tasks.update(epic.id, { archived: true }, "user");
    expect(await on()).toBe("missing");
  });

  it("counts a repository, or a cloud server's bucket", async () => {
    const t = await backupServer();
    const setup = () => t.s.json<SetupStatus>(SETUP_PATH);
    expect((await setup()).backup).toBe("missing");
    t.github.createRepository(REPO);
    await t.connect();
    expect((await setup()).backup).toBe("done");
    const cloud = await boardsServer({ bucket: TEST_BUCKET }, { bucketFetch: createFakeBucket().fetch });
    expect(cloud.host.readable()[0]!.ctx.server!.backup()!.keeps()).toBe(true);
  });
});
