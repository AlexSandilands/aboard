import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { asOwner } from "../test/signIn.ts";

describe("MCP on a cloud server", () => {
  let client: Client;
  let h: ReturnType<typeof createTestHarness>;
  const repository = "git@github.com:acme/app.git";

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    return {
      isError: result.isError ?? false,
      text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"),
    };
  };

  beforeEach(async () => {
    h = createTestHarness({ role: "cortex" });
    client = new Client({ name: "test-agent", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:4317");
        headers.set("authorization", `Bearer ${h.credential}`);
        return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
      },
    });
    await client.connect(transport);
    return () => client.close();
  });

  it("creates, plans and moves a task in a project named by its repository", async () => {
    const added = await call("add_to_backlog", { repository, title: "First" });
    expect(added.text).toContain("Created a NEW project app at github.com/acme/app");
    expect((await call("add_to_backlog", { repository, title: "Second" })).text).not.toContain("NEW project");
    const phases = [{ title: "Build", steps: [{ title: "Do it" }] }];
    expect((await call("set_plan", { task: "#1", phases })).isError).toBe(false);
    h.services.settings.update({ autoReview: true });
    const moved = await call("move_task", { task: "#1", status: "in_progress" });
    expect(moved.text).toContain("In Progress");
    const review = await call("move_task", { task: "#1", status: "review" });
    expect(review.isError).toBe(false);
    expect(h.services.tasks.detail(h.services.tasks.resolveId("#1")).reviews).toEqual([]);
    const task = await call("get_task", { task: "#1" });
    expect(task.text).toContain("Project: app (github.com/acme/app)");
    expect(task.text).toContain("\nBoard: Cortex\n");
    expect(task.text).not.toContain("agentSession");
    expect((await call("list_tasks", { repository })).text).toContain("#2");
  });

  it("reads no image by path, and lists a task's images by URL", async () => {
    await call("add_to_backlog", { repository, title: "First", labels: ["ui"] });
    const phases = [{ title: "Build", steps: [{ title: "Do it" }] }];
    const planned = await call("set_plan", { task: "#1", phases });
    expect(planned.text).not.toContain("Missing screen capture step");
    // A file this host has, which an agent elsewhere can't mean.
    const attached = await call("update_step", { task: "#1", step: "1.1", images: [import.meta.filename] });
    expect(attached.text).toContain("NEEDS_RUNNER");

    const taskId = h.services.tasks.resolveId("#1");
    const bytes = Buffer.from("iVBORw0KGgo=", "base64");
    const image = h.services.attachments.upload({ taskId, filename: "bug.png", mime: "image/png", bytes });
    const { text } = await call("get_task", { task: "#1" });
    // At the board's address: with no built web app, as here, that is Vite, which passes /api on.
    expect(text).toContain(`http://127.0.0.1:5317/api/attachments/${image.id} (bug.png`);
    expect((await h.request(`/api/attachments/${image.id}`)).status).toBe(200);
    expect((await call("move_task", { task: "#1", status: "review" })).text).not.toContain("screenshot");
  });

  describe("get_task_image", () => {
    const stored = {
      "bug.png": ["image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 0xff])],
      "menu.jpg": ["image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 9])],
      "phone.webp": ["image/webp", Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1")],
    } as const;
    const attach = (taskId: string, filename: keyof typeof stored) => {
      const [mime, bytes] = stored[filename];
      return h.services.attachments.upload({ taskId, filename, mime, bytes });
    };
    const ask = async (task: string, image: string) =>
      (await client.callTool({ name: "get_task_image", arguments: { task, image } })) as CallToolResult;
    let taskId: string;

    beforeEach(async () => {
      await call("add_to_backlog", { repository, title: "First" });
      await call("add_to_backlog", { repository, title: "Second" });
      taskId = h.services.tasks.resolveId("#1");
    });

    it("answers another task's image like one that doesn't exist, with the ids the task has", async () => {
      const mine = attach(taskId, "bug.png");
      const theirs = attach(h.services.tasks.resolveId("#2"), "menu.jpg");
      for (const id of [theirs.id, randomUUID()]) {
        const refused = await ask("#1", id);
        expect(refused.isError).toBe(true);
        expect(refused.content).toEqual([
          { type: "text", text: `NOT_FOUND: #1 has no image ${id}. Its images: ${mine.id} (bug.png).` },
        ]);
      }
      h.services.attachments.discard([mine.id]);
      expect((await call("get_task_image", { task: "#1", image: mine.id })).text).toContain("It has no images.");
    });
  });

  describe("the machine a task runs on", () => {
    const phases = [{ title: "Build", steps: [{ title: "Do it" }] }];
    const addMachine = (name: string, note: string | null = null) => {
      const routes = [{ kind: "socket" as const, deviceId: `device-${name}` }];
      const { id } = h.services.fleet.add({ instanceId: randomUUID(), name, routes });
      return h.services.fleet.update(id, { note });
    };
    const runOnOf = (ref: string) => h.services.tasks.summary(h.services.tasks.resolveId(ref)).runOn;

    it("sets the machine the user named, and says what it waits for", async () => {
      const bridge = addMachine("bridge");
      const engine = addMachine("engine");
      const created = await call("create_task", { repository, title: "First", phases, machine: "Bridge" });
      expect(runOnOf("#1")).toBe(bridge.id);
      expect(created.text).not.toContain("No machine");
      expect(created.text).toContain("Waiting for bridge: bridge is offline");
      await call("update_task", { task: "#1", machine: "engine" });
      expect(runOnOf("#1")).toBe(engine.id);
      expect((await call("update_task", { task: "#1", machine: null })).text).toContain("No machine: ");
      expect(runOnOf("#1")).toBeNull();
    });

    it("follows the project's default without asking", async () => {
      const bridge = addMachine("bridge");
      await call("add_to_backlog", { repository, title: "First" });
      h.services.projects.update(h.services.projects.list()[0]!.id, { runOn: bridge.id });
      const { text } = await call("add_to_backlog", { repository, title: "Second" });
      expect(text).not.toContain("No machine");
      expect(text).toContain("Waiting for bridge");
    });

    it("refuses an unknown machine, its own computer and a manual task's, making nothing", async () => {
      addMachine("bridge");
      for (const extra of [{ machine: "devbox" }, { machine: "here" }, { machine: "bridge", manual: true }]) {
        const refused = await call("create_task", { repository, title: "First", phases, ...extra });
        expect(refused.isError).toBe(true);
      }
      expect(h.services.projects.list().filter((p) => p.repository)).toEqual([]);
      expect((await call("create_task", { repository, title: "First", phases, machine: "devbox" })).text).toContain(
        "Connected machines: bridge.",
      );
    });

    it("sets Any machine for a task and an epic's tasks when the user says so, and says how it is picked", async () => {
      const bridge = addMachine("bridge");
      const created = await call("create_task", { repository, title: "First", phases, machine: "any" });
      expect(runOnOf("#1")).toBe("any");
      expect(created.text).not.toContain("No machine");
      const got = (await call("get_task", { task: "#1" })).text;
      expect(got).toContain("Machine: Any machine (the user's choice; the board picks a ready machine with room");
      // bridge is offline, so it says why the task waits.
      expect(got).toContain("It waits, as no machine can take it now: bridge is offline.");

      await call("create_epic", { repository, title: "Epic" });
      await call("create_task", { repository, title: "In it", phases, epic: "#2" });
      await call("create_task", { repository, title: "Pinned", phases, epic: "#2", machine: "bridge" });
      expect((await call("update_task", { task: "#2", machine: "Any machine" })).isError).toBe(false);
      expect(runOnOf("#2")).toBe("any");
      expect((await call("get_task", { task: "#3" })).text).toContain("Machine: Any machine (its epic's choice;");
      // Pinned inside it, the task waits for its own machine.
      expect((await call("get_task", { task: "#4" })).text).toContain("Waiting for bridge: bridge is offline");

      // The board's pick, once made, is the machine it goes to.
      const id = h.services.tasks.resolveId("#3");
      h.services.machinePicks.picked(id, { id: bridge.id, name: "bridge" }, "the only machine that can take it now");
      const picked = (await call("get_task", { task: "#3" })).text;
      expect(picked).toContain(
        "Machine: bridge, picked by the board as it started the task on Any machine (its epic's choice; the only " +
          "machine that can take it now)",
      );
      expect(picked).toContain("picked bridge: the only machine that can take it now");

      h.services.projects.update(h.services.projects.list()[0]!.id, { runOn: "any" });
      expect((await call("list_machines", { repository })).text).toContain("The project's tasks run on Any machine");
    });

    it("refuses to change the machine of a task that started", async () => {
      addMachine("bridge");
      await call("create_task", { repository, title: "First", phases });
      await call("move_task", { task: "#1", status: "in_progress" });
      expect((await call("update_task", { task: "#1", machine: "bridge" })).text).toContain("CONFLICT");
    });

    it("keeps the machines named for a new task when its project isn't set up on them, never where the project runs", async () => {
      const [bridge, engine, shuttle] = [addMachine("bridge"), addMachine("engine"), addMachine("shuttle")];
      await call("add_to_backlog", { repository, title: "First" });
      h.services.projects.update(h.services.projects.list()[0]!.id, { runOn: shuttle.id });
      vi.spyOn(h.integrations.machineProjects, "state").mockImplementation((id) =>
        id === bridge.id || id === engine.id ? "not-set-up" : "ready",
      );
      const only = `only:${[bridge.id, engine.id].sort().join(",")}`;
      const named = { repository, title: "Named", machines: ["engine", "bridge"] };
      for (const [tool, extra, ref] of [
        ["create_task", { phases }, "#2"],
        ["add_to_backlog", {}, "#3"],
      ] as const) {
        h.events.length = 0;
        const { text, isError } = await call(tool, { ...named, ...extra });
        expect(isError).toBe(false);
        expect(text).toContain(
          "isn't set up on bridge or engine: set it up on one of them first. The task waits for that",
        );
        expect(runOnOf(ref)).toBe(only);
        // Made in one write: nothing ever saw it follow the project to shuttle.
        const seen = h.events.flatMap((e) => (e.type === "task.upserted" ? [e.task.runOn] : []));
        expect(new Set(seen)).toEqual(new Set([only]));
      }
      // One machine alone as well.
      const alone = await call("create_task", { repository, title: "Alone", phases, machine: "engine" });
      expect(alone.text).toContain("isn't set up on engine: set it up first. The task waits for that");
      expect(runOnOf("#4")).toBe(engine.id);
      // Changing the choice of a task is refused, as the one it has stays.
      expect((await call("update_task", { task: "#4", machine: "bridge" })).text).toContain("CONFLICT");
      expect(runOnOf("#4")).toBe(engine.id);
    });

    it("refuses a new task for other machines than the one its project's folder is on, making nothing", async () => {
      const [engine] = [addMachine("engine"), addMachine("bridge"), addMachine("shuttle")];
      const onMachine = { machineId: engine.id, folder: "/srv/site" };
      const project = asOwner(() => h.services.projects.create({ title: "Site", onMachine }));
      h.events.length = 0;
      for (const [tool, extra] of [
        ["create_task", { phases }],
        ["add_to_backlog", {}],
      ] as const) {
        for (const choice of [
          { machine: "bridge" },
          { machine: "any" },
          { machines: ["bridge", "shuttle"] },
          { machines: ["engine", "bridge"] },
          { exceptMachines: ["engine"] },
        ]) {
          const { text, isError } = await call(tool, {
            projectId: project.id,
            title: "Elsewhere",
            ...extra,
            ...choice,
          });
          expect(isError).toBe(true);
          expect(text).toContain("CONFLICT");
          expect(text).toContain("Site is the folder /srv/site on engine, so its tasks run there only");
        }
      }
      expect(h.services.tasks.summaries()).toEqual([]);
      expect(h.events).toEqual([]);
      // Its own machine is fine to name.
      const made = await call("create_task", { projectId: project.id, title: "There", phases, machine: "engine" });
      expect(made.isError).toBe(false);
      expect(runOnOf("#1")).toBe(engine.id);
    });

    it("sets several machines, or any but some, when the user named them", async () => {
      const [bridge, engine, shuttle] = [addMachine("bridge"), addMachine("engine"), addMachine("shuttle")];
      const only = `only:${[bridge.id, engine.id].sort().join(",")}`;
      const created = await call("create_task", { repository, title: "First", phases, machines: ["Engine", "bridge"] });
      expect(runOnOf("#1")).toBe(only);
      expect(created.text).not.toContain("No machine");
      const got = (await call("get_task", { task: "#1" })).text;
      expect(got).toContain("Machine: bridge or engine (the user's choice; the board picks a ready machine with room");
      expect(got).toContain("It waits, as no machine can take it now: ");

      await call("update_task", { task: "#1", exceptMachines: ["shuttle"] });
      expect(runOnOf("#1")).toBe(`except:${shuttle.id}`);
      expect((await call("get_task", { task: "#1" })).text).toContain("Machine: any machine but shuttle (");
      // One machine is that machine.
      await call("add_to_backlog", { repository, title: "Second", machines: ["engine"] });
      expect(runOnOf("#2")).toBe(engine.id);

      h.services.projects.update(h.services.projects.list()[0]!.id, { runOn: only });
      h.services.fleet.update(shuttle.id, { takesWork: "picked" });
      const { text } = await call("list_machines", { repository });
      expect(text).toContain("The project's tasks run on bridge or engine: the board picks a ready one with room");
      expect(text).toContain("shuttle (only takes tasks the user picks it for): ");
    });

    it("refuses machines said two ways, unknown ones and a manual task's, making nothing", async () => {
      addMachine("bridge");
      for (const extra of [
        { machine: "bridge", machines: ["bridge"] },
        { machines: ["bridge"], exceptMachines: ["bridge"] },
        { machines: ["bridge", "devbox"] },
        { exceptMachines: ["any"] },
        { machines: [] },
        { exceptMachines: ["bridge"], manual: true },
      ]) {
        expect((await call("create_task", { repository, title: "First", phases, ...extra })).isError).toBe(true);
      }
      expect(h.services.projects.list().filter((p) => p.repository)).toEqual([]);
      await call("create_task", { repository, title: "First", phases, machine: "bridge" });
      const refused = await call("update_task", { task: "#1", machine: null, machines: ["bridge"] });
      expect(refused.text).toContain("Pass one of machine, machines and exceptMachines");
    });
  });

  it.each([
    ["start_task_thread", { task: "#1" }],
    ["message_task_thread", { task: "#1", text: "hi" }],
  ])("%s waits for the user to let agents start threads", async (name, args) => {
    await call("add_to_backlog", { repository, title: "First" });
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain("hasn't let agents start or message T3 Code threads");
  });
});
