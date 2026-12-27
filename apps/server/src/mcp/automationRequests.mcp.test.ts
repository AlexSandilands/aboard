import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { customAutomationKey, type AutomationRequest, type SailOverview } from "@repo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asRequester } from "../services/requester.ts";
import { createTestHarness } from "../test/harness.ts";
import { asOwner, signInBrowser } from "../test/signIn.ts";
import { leaveUnplaced } from "../test/unplaced.ts";

type Harness = ReturnType<typeof createTestHarness>;
type Call = (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

const clients: Client[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connect(h: Harness, token: string): Promise<{ client: Client; call: Call }> {
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:4317/mcp"), {
    fetch: (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      headers.set("host", "127.0.0.1:4317");
      headers.set("authorization", `Bearer ${token}`);
      return Promise.resolve(h.request(url.pathname + url.search, { ...init, headers }));
    },
  });
  await client.connect(transport);
  clients.push(client);
  const call: Call = async (name, args = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    return { isError: result.isError ?? false, text };
  };
  return { client, call };
}

const addMachine = (h: Harness, name: string): string =>
  h.services.fleet.add({ instanceId: randomUUID(), name, routes: [{ kind: "socket", deviceId: name }] }).id;

const nightly = {
  name: "Nightly cleanup",
  trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
  action: { kind: "script", language: "node", body: "console.log('tidy')\nconsole.log('done')" },
};
const triage = {
  name: "Morning triage",
  trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1], time: "08:00" } },
  action: { kind: "agent", prompt: "Triage {{project.name}} for {{inputs.days}} days." },
  inputs: [{ name: "days", label: "Days to look back", type: "number", default: "1" }],
  slots: [{ name: "jira", label: "Jira tools", description: "search issues" }],
};

describe("automations agents write on a cloud board", () => {
  let h: Harness;
  let agent: Awaited<ReturnType<typeof connect>>;
  let connector: Awaited<ReturnType<typeof connect>>;
  let alpha: string;
  let beta: string;
  let machineId: string;
  let owner: Awaited<ReturnType<typeof signInBrowser>>;

  const custom = (name = nightly.name) => h.services.customAutomations.list().find((c) => c.name === name)!;
  const modes = (name = nightly.name) =>
    h.services.sail
      .modes()
      .filter((m) => m.automation === customAutomationKey(custom(name).id))
      .map((m) => [m.scopeKind, m.scopeId, m.mode]);
  /** The version the connector is shown. */
  const version = async (name = nightly.name) =>
    /approve_automation\(automation: "[^"]+", version: "([^"]+)"\)/.exec(
      (await connector.call("get_automation", { automation: name })).text,
    )?.[1] ?? "none";
  const request = async (name = nightly.name) =>
    (await (await owner.request(`/api/sail/custom/${custom(name).id}/request`)).json()) as AutomationRequest | null;

  beforeEach(async () => {
    h = createTestHarness({ role: "cortex" });
    agent = await connect(h, h.credential!);
    connector = await connect(h, h.services.devices.add({ kind: "connector", name: "Claude" }).token);
    machineId = addMachine(h, "engine");
    owner = await signInBrowser(h);
    alpha = h.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" }).id;
    beta = h.services.projects.create({ title: "Beta", repository: "github.com/acme/beta" }).id;
    asOwner(() => h.services.projects.update(alpha, { runOn: machineId }));
  });

  it("saves one switched off, running nothing, whatever the switches are asked to do", async () => {
    const { text, isError } = await agent.call("draft_automation", { automation: nightly, projects: ["alpha"] });
    expect(isError).toBe(false);
    expect(text).toContain("switched off. Nothing runs yet.");
    expect(text).toContain("- Alpha: on engine");
    expect(text).toContain("there is no tool for you to do it");
    expect(text).toContain(`/settings/automations/custom/${custom().id}/review`);
    expect(modes()).toEqual([]);

    for (const mode of ["on", "preview"] as const) {
      expect(() =>
        asOwner(() => h.services.sail.setScope("board", null, customAutomationKey(custom().id), { mode })),
      ).toThrow("An agent wrote it");
    }
    const { needsYou } = (await (await owner.request("/api/sail")).json()) as SailOverview;
    expect(needsYou).toEqual([
      expect.objectContaining({ kind: "automation_request", name: nightly.name, change: false }),
    ]);
    expect(h.services.notifications.list().items[0]).toMatchObject({ title: `Automation written: ${nightly.name}` });
  });

  it("lets the user alone say yes: an agent has no tool for it and no way over REST", async () => {
    await agent.call("draft_automation", { automation: nightly });
    const names = async ({ client }: { client: Client }) => (await client.listTools()).tools.map((t) => t.name);
    expect(await names(connector)).toContain("approve_automation");
    expect(await names(agent)).not.toContain("approve_automation");
    const { id } = custom();
    const read = await version();
    expect((await agent.call("approve_automation", { automation: id, version: read })).isError).toBe(true);
    const headers = {
      authorization: `Bearer ${h.credential}`,
      host: "127.0.0.1:4317",
      "content-type": "application/json",
    };
    const refused = await h.app.request(`/api/sail/custom/${id}/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ version: read }),
    });
    expect(refused.status).toBe(403);
    for (const kind of ["client", "runner", "automation", "board"] as const) {
      expect(() =>
        asRequester({ kind, id: "x", name: "x" }, () => h.services.automationRequests.approve(id, read)),
      ).toThrow("Only the user says yes");
    }
    expect(() => h.services.automationRequests.approve(id, read)).toThrow("Only the user says yes");
    expect(modes()).toEqual([]);
  });

  it("records a spoken yes, with who passed it on, and switches it on where it was asked for", async () => {
    await agent.call("draft_automation", {
      automation: nightly,
      projects: ["github.com/acme/alpha"],
      machine: "engine",
    });
    const shown = await connector.call("get_automation", { automation: nightly.name });
    expect(shown.text).toContain("--- script ---\nconsole.log('tidy')\nconsole.log('done')\n--- end of script ---");
    expect(shown.text).toContain("It runs a script on the user's machine, as them.");
    const said = await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    expect(said.text).toContain(`"${nightly.name}" is on.`);
    expect(modes()).toEqual([["project", alpha, "on"]]);
    expect(custom()).toMatchObject({
      machineId,
      approval: { how: "spoken", by: { kind: "connector", name: "Claude" }, change: false },
    });
    expect(custom().proposal).toBeUndefined();
    expect(h.services.notifications.list().unread).toBe(0);
    expect((await connector.call("approve_automation", { automation: nightly.name, version: "x" })).text).toContain(
      "is on already",
    );
  });

  it("refuses a yes to anything that changed since it was read: the text, the projects' machines, the asked machine", async () => {
    await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
    const changes = [
      () =>
        agent.call("draft_automation", {
          automation: { ...nightly, action: { ...nightly.action, body: "console.log('other')" } },
          replaces: nightly.name,
          projects: ["Alpha"],
        }),
      () => asOwner(() => h.services.projects.update(alpha, { runOn: addMachine(h, "laptop") })),
      () => asOwner(() => h.services.customAutomations.setMachine(custom().id, machineId)),
    ];
    for (const change of changes) {
      const read = await version();
      await change();
      const refused = await connector.call("approve_automation", { automation: nightly.name, version: read });
      expect(refused.text).toContain("changed since it was read");
      expect(modes()).toEqual([]);
    }
    const said = await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    expect(said.isError).toBe(false);
  });

  it("keeps a change to one that is on beside it until the owner's yes", async () => {
    const own = asOwner(() =>
      h.services.customAutomations.create({
        name: nightly.name,
        trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
        action: { kind: "script", language: "node", body: "old()" },
        projectIds: [alpha],
      }),
    );
    asOwner(() => h.services.sail.setScope("project", alpha, customAutomationKey(own.id), { mode: "on" }));
    expect((await agent.call("draft_automation", { automation: nightly })).text).toContain("Pass replaces");
    const asked = await agent.call("draft_automation", { automation: nightly, replaces: nightly.name, note: "Tidier" });
    expect(asked.text).toContain("Nothing has changed yet.");
    expect(custom().action).toMatchObject({ body: "old()" });

    const waiting = (await request())!;
    expect(waiting).toMatchObject({ kind: "change", live: true, note: "Tidier", everywhere: false });
    // A newer one takes its place, so a yes to the first is refused.
    await agent.call("draft_automation", {
      automation: { ...nightly, name: "Nightly tidy" },
      replaces: own.id,
    });
    const approve = (read: string) =>
      owner.request(`/api/sail/custom/${own.id}/approve`, { method: "POST", json: { version: read } });
    expect((await approve(waiting.version)).status).toBe(409);
    const newest = (await request())!;
    expect((await approve(newest.version)).status).toBe(200);
    expect(custom("Nightly tidy")).toMatchObject({
      id: own.id,
      action: { body: nightly.action.body },
      approval: { how: "page", by: { kind: "owner" }, change: true },
    });
    expect(modes("Nightly tidy")).toContainEqual(["project", alpha, "on"]);
    expect(await request("Nightly tidy")).toBeNull();
  });

  it("takes a proposal away on the owner's no, and a new automation with it", async () => {
    await agent.call("draft_automation", { automation: nightly });
    const { id } = custom();
    expect((await owner.request(`/api/sail/custom/${id}/request`, { method: "DELETE" })).status).toBe(204);
    expect(h.services.customAutomations.list()).toEqual([]);

    const own = asOwner(() =>
      h.services.customAutomations.create({
        name: nightly.name,
        trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 24 } },
        action: { kind: "script", language: "node", body: "old()" },
      }),
    );
    await agent.call("draft_automation", { automation: nightly, replaces: nightly.name });
    await owner.request(`/api/sail/custom/${own.id}/request`, { method: "DELETE" });
    expect(custom()).toMatchObject({ id: own.id, action: { body: "old()" } });
    expect(custom().proposal).toBeUndefined();
  });

  it("can't be switched on with an empty tool slot", async () => {
    await agent.call("draft_automation", { automation: triage, projects: ["Alpha"] });
    const yes = async () =>
      connector.call("approve_automation", { automation: triage.name, version: (await request(triage.name))!.version });
    expect((await yes()).isError).toBe(true);
    await agent.call("draft_automation", {
      automation: triage,
      replaces: triage.name,
      projects: ["Alpha"],
      slots: { jira: ["mcp__jira__search"] },
      inputs: { days: "3" },
    });
    expect((await yes()).isError).toBe(false);
    expect(custom(triage.name).action).toMatchObject({
      inputs: [{ name: "days", value: "3" }],
      slots: [{ name: "jira", tools: ["mcp__jira__search"] }],
    });
  });

  it("switches one for every project on though one has no machine, and says that one waits", async () => {
    leaveUnplaced(h.services, beta);
    await agent.call("draft_automation", { automation: nightly });
    const said = await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    expect(said.text).toContain("- Alpha: on engine");
    expect(said.text).toContain("- Beta: no machine (Choose a machine: it waits until the user does)");
    expect(modes()).toEqual([["board", null, "on"]]);
    expect(h.services.workPlaces.placeOf(customAutomationKey(custom().id), beta).machineId).toBeNull();
  });

  it("doesn't switch one back on, and tells the connector and the user where that is done", async () => {
    const key = () => customAutomationKey(custom().id);
    const off = "It is off: switch it on in Settings → Automations, where its projects are picked";
    const refused = async (switches: unknown[]) => {
      const read = (await request())!;
      expect(read).toMatchObject({ kind: "switch_on", everywhere: false, projects: [], refusal: off });
      const shown = await connector.call("get_automation", { automation: nightly.name });
      expect(shown.text).toContain(`No yes to it is taken now: ${off}.`);
      expect(shown.text).not.toMatch(/approve_automation\(|The user's yes switches it on/);
      expect(
        await connector.call("approve_automation", { automation: nightly.name, version: read.version }),
      ).toMatchObject({ isError: true, text: expect.stringContaining(off) });
      const onPage = await owner.request(`/api/sail/custom/${custom().id}/approve`, {
        method: "POST",
        json: { version: read.version },
      });
      expect(onPage.status).toBe(400);
      expect(modes()).toEqual(switches);
    };

    await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
    await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    asOwner(() => h.services.sail.setScope("project", alpha, key(), { mode: "off" }));
    await refused([["project", alpha, "off"]]);
    for (const mode of ["on", "off"] as const) asOwner(() => h.services.sail.setScope("board", null, key(), { mode }));
    await refused([
      ["board", null, "off"],
      ["project", alpha, "off"],
    ]);

    // In Preview it is on somewhere, which is where a yes switches it on.
    asOwner(() => h.services.sail.setScope("project", beta, key(), { mode: "preview" }));
    expect(await request()).toMatchObject({ everywhere: false, projects: [{ title: "Beta" }], refusal: null });
    await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    expect(modes()).toEqual(expect.arrayContaining([["project", beta, "on"]]));
  });

  it("applies a change on the project's machine when the one it was asked for is removed", async () => {
    const forge = addMachine(h, "forge");
    await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
    await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    const changed = { ...nightly, action: { ...nightly.action, body: "tidy()" } };
    await agent.call("draft_automation", { automation: changed, replaces: nightly.name, machine: "forge" });
    const read = await version();
    expect((await request())!.projects).toMatchObject([{ machineName: "forge" }]);

    asOwner(() => h.services.fleet.remove(forge));
    const yes = (v: string) => connector.call("approve_automation", { automation: nightly.name, version: v });
    expect((await yes(read)).text).toContain("changed since it was read");
    expect((await request())!.projects).toMatchObject([{ machineName: "engine" }]);
    expect((await yes(await version())).isError).toBe(false);
    expect(custom()).toMatchObject({ machineId: null, action: { body: "tidy()" } });
  });

  it("asks for several machines, or any but some, and saves what the yes was given to", async () => {
    const forge = addMachine(h, "forge");
    const shuttle = addMachine(h, "shuttle");
    const only = `only:${[machineId, forge].sort().join(",")}`;
    const draft = { automation: nightly, projects: ["Alpha"] };
    const both = await agent.call("draft_automation", { ...draft, machine: "forge", machines: ["engine"] });
    expect(both.text).toContain("Pass one of machine, machines and exceptMachines");
    expect(h.services.customAutomations.list()).toEqual([]);

    const made = await agent.call("draft_automation", { ...draft, machines: ["forge", "engine"] });
    expect(made.text).toContain("Alpha: on engine or forge");
    await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    expect(custom().machineId).toBe(only);

    // A change to each kind the board picks for, which a yes saves as it was asked for.
    for (const [asked, words, saved] of [
      [{ exceptMachines: ["shuttle"] }, "on any machine but shuttle", `except:${shuttle}`],
      [{ machine: "any" }, "on any machine", "any"],
      [{ machines: ["forge"] }, "on forge", forge],
      [{ machines: ["engine", "forge"] }, "on engine or forge", only],
    ] as const) {
      const change = await agent.call("draft_automation", { automation: nightly, replaces: nightly.name, ...asked });
      expect(change.text).toContain(`Alpha: ${words}`);
      const yes = await connector.call("approve_automation", { automation: nightly.name, version: await version() });
      expect(yes.isError).toBe(false);
      expect(custom().machineId).toBe(saved);
    }
  });

  it("keeps a list asked for when one of its machines, or each of them, is removed before the yes", async () => {
    const [forge, shuttle] = [addMachine(h, "forge"), addMachine(h, "shuttle")];
    await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
    await connector.call("approve_automation", { automation: nightly.name, version: await version() });
    const change = { automation: nightly, replaces: nightly.name, machines: ["forge", "shuttle"] };
    for (const id of [forge, shuttle]) {
      await agent.call("draft_automation", id === forge ? change : { ...change, machines: ["shuttle", "engine"] });
      asOwner(() => h.services.fleet.remove(id));
      const yes = await connector.call("approve_automation", { automation: nightly.name, version: await version() });
      expect(yes.isError).toBe(false);
      // Never the project's machine instead: the user said which may run it.
      expect(custom().machineId).toContain(id);
    }
  });

  it("says the machine of a project that is a folder there, whatever the automation is asked to run on", async () => {
    addMachine(h, "forge");
    asOwner(() => h.services.projects.create({ title: "Notes", onMachine: { machineId, folder: "/srv/notes" } }));
    const made = await agent.call("draft_automation", { automation: nightly, projects: ["Notes"], machine: "forge" });
    expect(made.text).toContain("Notes: on engine");
  });

  it("says before the yes that nothing runs in a folder project whose machine the list leaves out", async () => {
    addMachine(h, "forge");
    addMachine(h, "shuttle");
    asOwner(() => h.services.projects.create({ title: "Notes", onMachine: { machineId, folder: "/srv/notes" } }));
    const draft = { automation: nightly, projects: ["Notes"] };
    const conflict = "Notes: Its folder is on engine, which this automation isn't allowed to run on";
    const made = await agent.call("draft_automation", { ...draft, machines: ["forge", "shuttle"] });
    expect(made.text).toContain(conflict);
    expect((await request())!.projects).toMatchObject([{ title: "Notes", machineName: "engine", leftOut: true }]);
    await connector.call("approve_automation", { automation: nightly.name, version: await version() });

    const change = { automation: nightly, replaces: nightly.name };
    expect((await agent.call("draft_automation", { ...change, exceptMachines: ["engine"] })).text).toContain(conflict);
    // Lists that let it on the folder's machine.
    for (const list of [{ machines: ["engine", "forge"] }, { exceptMachines: ["forge"] }]) {
      const allowed = await agent.call("draft_automation", { ...change, ...list });
      expect(allowed.text).toContain("Notes: on engine");
      expect((await request())!.projects[0]).not.toHaveProperty("leftOut");
    }
  });

  it("keeps a correction in the projects it was asked for, unless it names others", async () => {
    const fixed = { ...nightly, action: { ...nightly.action, body: "console.log('fixed')" } };
    const correct = (projects?: string[]) =>
      agent.call("draft_automation", { automation: fixed, replaces: nightly.name, ...(projects ? { projects } : {}) });
    const places = async () => {
      const { everywhere, projects } = (await request())!;
      return [everywhere, projects.map((p) => p.title)];
    };
    await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
    expect((await correct()).text).not.toContain("every project");
    expect(await places()).toEqual([false, ["Alpha"]]);
    await correct(["Beta"]);
    expect(await places()).toEqual([false, ["Beta"]]);
    await correct([]);
    expect(await places()).toMatchObject([true, expect.arrayContaining(["Alpha", "Beta"])]);

    // Gone since, they aren't every project instead.
    await correct(["Beta"]);
    asOwner(() => h.services.projects.delete(beta));
    await correct();
    expect(await request()).toMatchObject({
      everywhere: false,
      refusal: "The projects it was asked for are archived or gone",
    });
  });

  it("says when one is on in an epic only, and leaves it off once it is off there", async () => {
    const trigger = { kind: "status_change" as const, to: "done" as const, from: null };
    const own = asOwner(() =>
      h.services.customAutomations.create({
        name: nightly.name,
        trigger,
        action: { kind: "script", language: "node", body: "old()" },
        projectIds: [alpha],
      }),
    );
    const key = customAutomationKey(own.id);
    const epic = asOwner(() => h.services.tasks.create({ projectId: alpha, title: "Checkout", kind: "epic" }));
    const set = (kind: "project" | "epic", mode: "on" | "off") =>
      asOwner(() => h.services.sail.setScope(kind, kind === "epic" ? epic.id : alpha, key, { mode }, alpha));
    set("project", "off");
    set("epic", "on");

    const changed = {
      ...nightly,
      trigger,
      action: { ...nightly.action, body: "tidy()" },
    };
    await agent.call("draft_automation", { automation: changed, replaces: nightly.name });
    const shown = await connector.call("get_automation", { automation: nightly.name });
    expect(shown.text).toContain("- Alpha, only in its epic Checkout: on engine");
    expect(shown.text).not.toContain("no project");
    expect(await request()).toMatchObject({ live: true, everywhere: false, projects: [{ epics: ["Checkout"] }] });
    expect(
      (await connector.call("approve_automation", { automation: nightly.name, version: await version() })).isError,
    ).toBe(false);
    expect(modes()).toEqual(
      expect.arrayContaining([
        ["project", alpha, "off"],
        ["epic", epic.id, "on"],
      ]),
    );

    set("epic", "off");
    expect(await request()).toMatchObject({
      kind: "switch_on",
      everywhere: false,
      projects: [],
      refusal: expect.stringContaining("switch it on in Settings → Automations"),
    });
  });

  it("keeps the skill one brings with it, and puts it in the board's skills on the user's yes", async () => {
    const skill = { name: "tidy", body: "---\nname: tidy\ndescription: Tidies\n---\nTidy." };
    const withSkill = { ...nightly, name: "Tidy", action: { kind: "agent", prompt: "Tidy up.", skill: "tidy" }, skill };
    const drafted = await agent.call("draft_automation", { automation: withSkill });
    expect(drafted.isError).toBe(false);
    expect(drafted.text).toContain('It brings the skill "tidy"');
    expect(await request("Tidy")).toMatchObject({ skill });
    // Nothing is kept before the yes.
    expect(h.services.skills.find("tidy")).toBeNull();

    // It goes to every machine, so its text is read on the board's page: the connector can't take the yes.
    const shown = await connector.call("get_automation", { automation: "Tidy" });
    expect(shown.text).toContain("the user says yes to it on its page on the board, where the skill's text is shown");
    expect(shown.text).not.toContain("approve_automation(automation:");
    const read = (await request("Tidy"))!.version;
    const refused = await connector.call("approve_automation", { automation: "Tidy", version: read });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('It brings the skill "tidy"') });
    expect(h.services.skills.find("tidy")).toBeNull();
    expect(custom("Tidy").approval ?? null).toBeNull();

    const said = await owner.request(`/api/sail/custom/${custom("Tidy").id}/approve`, {
      method: "POST",
      json: { version: read },
    });
    expect(said.status).toBe(200);
    expect(h.services.skills.get("tidy")).toMatchObject({ source: "automation", automationId: custom("Tidy").id });
    expect(custom("Tidy").action).toMatchObject({ skill: "tidy" });

    // A change that brings its next text keeps the skill's switch, so while that is off a yes would leave it unable to run.
    h.services.skills.setOn("tidy", false);
    const next = { ...withSkill, skill: { ...skill, body: "Tidy more." } };
    expect((await agent.call("draft_automation", { automation: next, replaces: "Tidy" })).isError).toBe(false);
    expect(await request("Tidy")).toMatchObject({
      kind: "change",
      refusal: "Its skill tidy is off: switch it on in Settings → Skills",
    });
    h.services.skills.setOn("tidy", true);
    expect(await request("Tidy")).toMatchObject({ refusal: null });
  });

  it.each([
    ["sh", "jq -r '.vars | .region'"],
    ["sh", "jq -r '{vars} | .[] | .key'"],
    ["sh", "jq -r '. as $data | $data.vars | .region'"],
    ["sh", "jq -r '. as $data | $data.vars.region'"],
    ["node", "const { vars: { region } } = ctx;"],
    ["powershell", "$ctx | Select-Object -ExpandProperty vars"],
  ])("refuses a draft with a script or a check script that reads variables, in %s: %s", async (language, body) => {
    const check = { kind: "agent", prompt: "Do {{item.key}}", check: { language, body } };
    for (const action of [{ kind: "script", language, body }, check]) {
      const refused = await agent.call("draft_automation", { automation: { ...nightly, action } });
      expect(refused).toMatchObject({
        isError: true,
        text: expect.stringContaining("reads variables, which are gone"),
      });
    }
    expect(h.services.customAutomations.list()).toHaveLength(0);
  });

  describe("after the update that took variables away", () => {
    const WAS =
      "It is off in Alpha, where a variable it read had another value, or none. `key` was `BRD` and `API` in Alpha.";
    /** As db/variablesToInputs.ts leaves one. */
    const left = (name: string, row: { off_because?: string; action_json?: string; proposal_json?: string }) => {
      for (const [column, value] of Object.entries(row)) {
        h.db.prepare(`UPDATE sail_custom SET ${column} = ? WHERE name = ?`).run(value, name);
      }
    };
    const yes = async () =>
      connector.call("approve_automation", { automation: nightly.name, version: (await request())!.version });
    const unconverted = JSON.stringify({ kind: "script", language: "node", body: "const v = ctx.vars;" });

    it("says first what the user has to look at, before where to switch it back on", async () => {
      await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
      await yes();
      asOwner(() => h.services.sail.setScope("project", alpha, customAutomationKey(custom().id), { mode: "off" }));
      left(nightly.name, { off_because: WAS });

      const shown = await connector.call("get_automation", { automation: nightly.name });
      expect(shown.text).toContain(`After an update, the user has to check it: ${WAS}`);
      expect(shown.text).toContain("No yes to it is taken now: An update changed what it runs with.");
      expect(await yes()).toMatchObject({ isError: true, text: expect.stringContaining("`API` in Alpha") });
      expect(modes()).toEqual([["project", alpha, "off"]]);
      expect(custom().offBecause).toBe(WAS);

      asOwner(() => h.services.customAutomations.update(custom().id, { action: custom().action }));
      expect(await yes()).toMatchObject({
        isError: true,
        text: expect.stringContaining("switch it on in Settings → Automations"),
      });
      expect(modes()).toEqual([["project", alpha, "off"]]);
    });

    it("still doesn't once the user has said yes to a change, which is not their own save", async () => {
      await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
      await yes();
      asOwner(() => h.services.sail.setScope("project", alpha, customAutomationKey(custom().id), { mode: "off" }));
      left(nightly.name, { off_because: WAS });

      const changed = { ...nightly, action: { ...nightly.action, body: "console.log('neater')" } };
      await agent.call("draft_automation", { automation: changed, replaces: nightly.name });
      expect((await yes()).isError).toBe(false);
      expect(custom()).toMatchObject({ action: { body: "console.log('neater')" }, offBecause: WAS });
      expect(await yes()).toMatchObject({ isError: true, text: expect.stringContaining("`API` in Alpha") });
      expect(modes()).toEqual([["project", alpha, "off"]]);
    });

    it("takes no first yes to a script that still reads them, from the user's page either", async () => {
      await agent.call("draft_automation", { automation: nightly, projects: ["Alpha"] });
      left(nightly.name, { action_json: unconverted, off_because: "Variables are gone, and its script reads them." });
      const { id } = custom();
      const onPage = async () =>
        owner.request(`/api/sail/custom/${id}/approve`, {
          method: "POST",
          json: { version: (await request())!.version },
        });
      expect((await yes()).isError).toBe(true);
      expect((await onPage()).status).toBe(400);
      // Nor with nothing left to say why: the script itself is looked at.
      left(nightly.name, { off_because: "" });
      expect((await request())!.refusal).toContain("The script reads variables, which are gone");
      expect((await onPage()).status).toBe(400);
      expect(custom()).toMatchObject({ proposal: { definition: null } });
      expect(modes()).toEqual([]);

      // A correction can have kept the value that is wrong, so it is the user's to look at too.
      left(nightly.name, { off_because: WAS });
      await agent.call("draft_automation", { automation: nightly, replaces: nightly.name });
      expect(custom().offBecause).toBe(WAS);
      expect((await yes()).isError).toBe(true);
      asOwner(() => h.services.customAutomations.update(id, { action: custom().action }));
      expect((await yes()).isError).toBe(false);
    });

    it("doesn't apply a change it couldn't convert, until a new version takes its place", async () => {
      asOwner(() =>
        h.services.customAutomations.create({
          name: nightly.name,
          trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } },
          action: { kind: "script", language: "node", body: "old()" },
        }),
      );
      await agent.call("draft_automation", { automation: nightly, replaces: nightly.name });
      const blocked = "Variables are gone, and its script reads them in a way the update couldn't change";
      left(nightly.name, { proposal_json: JSON.stringify({ ...custom().proposal, blocked }) });
      expect(await yes()).toMatchObject({ isError: true, text: expect.stringContaining(blocked) });
      expect(custom().action).toMatchObject({ body: "old()" });

      await agent.call("draft_automation", { automation: nightly, replaces: nightly.name });
      expect((await yes()).isError).toBe(false);
      expect(custom().action).toMatchObject({ body: nightly.action.body });
    });
  });

  it("refuses an unknown project, and a machine for one that runs on tasks", async () => {
    expect((await agent.call("draft_automation", { automation: nightly, projects: ["Gamma"] })).text).toContain(
      'No project "Gamma"',
    );
    const merged = { ...nightly, trigger: { kind: "pr_event", event: "merged" } };
    expect((await agent.call("draft_automation", { automation: merged, machine: "engine" })).text).toContain(
      "only a scheduled automation is pinned",
    );
    expect(h.services.customAutomations.list()).toEqual([]);
  });
});
