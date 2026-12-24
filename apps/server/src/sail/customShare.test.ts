import {
  AUTOMATION_BUNDLE_VERSION,
  SCRIPT_BUNDLE_VERSION,
  PLAIN_BUNDLE_VERSION,
  customAutomationKey,
  CustomAction,
  automationBundle as automationBundleOf,
  type AutomationBundle,
  CreateCustomAutomationInput,
  type CustomAutomation,
} from "@repo/contracts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "../test/harness.ts";
import { signInBrowser } from "../test/signIn.ts";
import { createSailEngine, type SailEngine } from "./engine.ts";
import type { RunnerRequest } from "./types.ts";

const SKILL = "---\nname: triage\ndescription: Triage defects\n---\nLook at each defect.";

const engines: SailEngine[] = [];
const homes: string[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Action = CreateCustomAutomationInput["action"];

/** Cortex, which decides what automations run and keeps the board's skills. */
function setup(aheadMs = 2 * 3_600_000) {
  // The user's home is a throwaway folder, to show an export never reads skills from it.
  const home = mkdtempSync(join(tmpdir(), "share-test-home-"));
  homes.push(home);
  const h = createTestHarness({ userHome: home, integrations: { automations: [] } });
  const agentRuns: RunnerRequest[] = [];
  const engine = createSailEngine({
    services: () => h.services,
    bus: h.bus,
    runner: {
      start: (request) => {
        agentRuns.push(request);
        return Promise.resolve({ runner: "headless", result: null, output: { summary: "ok", handover: "" } });
      },
    },
    // Two hours on by default, so the hourly slot after the automation was made has come.
    now: () => new Date(Date.now() + aheadMs),
    debounceMs: 5,
    tickMs: 1_000_000,
    log: { warn: () => {} },
  });
  engines.push(engine);
  const skillDir = (name: string) => join(home, ".claude", "skills", name);
  const installSkill = (name: string, body = SKILL) => {
    mkdirSync(skillDir(name), { recursive: true });
    writeFileSync(join(skillDir(name), "SKILL.md"), body);
  };
  const json = async <T>(res: Response) => (await res.json()) as T;
  return { ...h, home, engine, agentRuns, skillDir, installSkill, json };
}

type Setup = ReturnType<typeof setup>;

/**
 * Where a write comes from: the board's page; a program with no Origin (on Cortex, one holding the owner's cookie: no
 * browser writes without one); or an agent's credential, which never changes what a start is made of on Cortex.
 */
type From = "page" | "no origin" | "agent";
const browsers = new WeakMap<Setup, ReturnType<typeof signInBrowser>>();
/** A write to Sail's routes as it comes `from` there. On Cortex only the owner's browser makes one. */
const write = async (s: Setup, path: string, init: { method: string; json: unknown }, from: From = "page") => {
  if (from === "agent") return s.request(path, init);
  if (!browsers.has(s)) browsers.set(s, signInBrowser(s));
  const browser = await browsers.get(s)!;
  return browser.request(path, { ...init, ...(from === "page" ? {} : { origin: null }) });
};
const post = (s: Setup, body: unknown, from: From = "page") =>
  write(s, "/api/sail/custom/import", { method: "POST", json: body }, from);

const jira = { name: "jira", label: "Jira tools", description: "search issues by JQL" };
const triageAction = (extra: Record<string, unknown> = {}): Action =>
  CustomAction.parse({
    kind: "agent",
    prompt: "Run {{inputs.jql}} and triage the defects.",
    skill: "triage",
    inputs: [{ name: "jql", label: "JQL", value: "type = Bug" }],
    slots: [jira],
    ...extra,
  });
const triage = (action: Action = triageAction()): CreateCustomAutomationInput => ({
  name: "Triage",
  trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } },
  projectIds: [],
  action,
});

const exportOf = async (s: Setup, custom: CustomAutomation) =>
  s.json<AutomationBundle>(await s.request(`/api/sail/custom/${custom.id}/export`));

describe("exporting a custom automation", () => {
  it("leaves out projects and slot tools, and carries the board's skill the action names", async () => {
    const s = setup();
    s.services.skills.add({ body: SKILL });
    const project = s.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    const custom = s.services.customAutomations.create({
      ...triage(triageAction({ slots: [{ ...jira, tools: ["mcp__issue-tracker__search_jira"] }] })),
      projectIds: [project.id],
    });
    const bundle = await exportOf(s, custom);
    expect(bundle).toMatchObject({
      version: PLAIN_BUNDLE_VERSION,
      name: "Triage",
      inputs: [{ name: "jql", default: "type = Bug" }],
      slots: [jira],
      skill: { name: "triage", body: SKILL },
    });
    const text = JSON.stringify(bundle);
    expect(text).not.toContain(project.id);
    expect(text).not.toContain("search_jira");
  });

  it("carries no skill the board doesn't hold, and never reads Cortex's own home", async () => {
    const s = setup();
    s.installSkill("triage");
    const custom = s.services.customAutomations.create(triage());
    expect((await exportOf(s, custom)).skill).toBeUndefined();
  });

  it("reads a skill the board doesn't hold from the machine the share dialog names", async () => {
    const s = setup();
    const custom = s.services.customAutomations.create(triage());
    const read = vi.spyOn(s.integrations.skillSyncs, "read").mockResolvedValue({ name: "triage", body: SKILL });
    const owner = await signInBrowser(s);
    const bundle = await s.json<AutomationBundle>(
      await owner.request(`/api/sail/custom/${custom.id}/export?machineId=m-1`),
    );
    expect(read).toHaveBeenCalledWith("m-1", "triage");
    expect(bundle.skill).toEqual({ name: "triage", body: SKILL });
  });

  it("reads a skill from a machine only for the owner at a browser, as what is on its disk is the user's", async () => {
    const s = setup();
    const custom = s.services.customAutomations.create(triage());
    const read = vi.spyOn(s.integrations.skillSyncs, "read").mockResolvedValue({ name: "triage", body: SKILL });
    const path = `/api/sail/custom/${custom.id}/export?machineId=m-1`;
    const bearer = (kind: "client" | "runner") => ({
      headers: { authorization: `Bearer ${s.services.devices.add({ kind, name: kind }).token}` },
    });
    // An agent or a script on this computer, another app's device, a machine's credential.
    for (const init of [undefined, bearer("client"), bearer("runner")]) {
      const res = await s.request(path, init);
      expect(res.status).toBe(403);
    }
    expect(read).not.toHaveBeenCalled();
    // Without a machine to read, the file goes as before, to anyone who may read the automation.
    expect((await s.request(`/api/sail/custom/${custom.id}/export`)).status).toBe(200);
  });
});

describe("importing a custom automation", () => {
  type Imported = { automation: CustomAutomation; skill: { name: string; renamed: boolean } | null };

  /** A file as another user's board would have exported it. */
  const fileOf = async () => {
    const other = setup();
    other.services.skills.add({ body: SKILL });
    return exportOf(other, other.services.customAutomations.create(triage()));
  };

  it("round-trips into an automation in Preview, with the importer's inputs, tools and projects", async () => {
    const bundle = await fileOf();
    const s = setup();
    const project = s.services.projects.create({ title: "Beta", repository: "github.com/acme/beta" });
    const res = await post(s, {
      bundle,
      inputs: { jql: "project = BETA" },
      slots: { jira: ["mcp__atlassian__search"] },
      projectIds: [project.id],
    });
    expect(res.status).toBe(201);
    const { automation } = await s.json<Imported>(res);
    expect(automation).toMatchObject({
      name: "Triage",
      filters: { labels: [], epicTasks: true },
      action: {
        kind: "agent",
        inputs: [{ name: "jql", value: "project = BETA", default: "type = Bug" }],
        slots: [{ name: "jira", tools: ["mcp__atlassian__search"] }],
      },
    });
    // In Preview until the user turns it on (it records what it would do), only in the project picked.
    const entry = s.services.sail
      .scope("project", project.id)
      .find((e) => e.automation === customAutomationKey(automation.id));
    expect(entry).toMatchObject({ mode: "preview", enabled: true, preview: true });
    expect(
      s.services.sail.scope("board", null).find((e) => e.automation === customAutomationKey(automation.id)),
    ).toMatchObject({ mode: "inherit", enabled: false });
  });

  it("keeps the skill it carries in the board's skills, renamed when another skill has its name, writing no file", async () => {
    const bundle = await fileOf();
    const s = setup();
    const installed = await s.json<Imported>(await post(s, { bundle, installSkill: true }));
    expect(installed.skill).toMatchObject({ name: "triage", renamed: false });
    expect(installed.automation.action).toMatchObject({ skill: "triage" });
    expect(s.services.skills.get("triage")).toMatchObject({
      source: "automation",
      automationId: installed.automation.id,
      body: SKILL,
    });
    expect(existsSync(s.skillDir("triage"))).toBe(false);
    // The same file again: the same skill serves.
    const again = await s.json<Imported>(await post(s, { bundle, installSkill: true }));
    expect(again.skill).toMatchObject({ name: "triage", renamed: false });
    // Another text under the name: kept apart, never over the other.
    const other = { ...bundle, skill: { name: "triage", body: "---\nname: triage\n---\nTheirs" } };
    const { automation, skill } = await s.json<Imported>(await post(s, { bundle: other, installSkill: true }));
    expect(skill).toMatchObject({ name: "triage-2", renamed: true });
    expect(automation.action).toMatchObject({ skill: "triage-2" });
    expect(s.services.skills.get("triage").body).toBe(SKILL);
    expect(s.services.skills.get("triage-2").body).toContain("name: triage-2");
  });

  it("keeps no skill unless asked, and then names none", async () => {
    const bundle = await fileOf();
    const s = setup();
    const { automation, skill } = await s.json<Imported>(await post(s, { bundle }));
    expect(skill).toBeNull();
    expect(s.services.skills.find("triage")).toBeNull();
    expect(automation.action).toMatchObject({ skill: "" });
  });

  it("gives a name that is taken a number", async () => {
    const bundle = await fileOf();
    const s = setup();
    s.services.customAutomations.create(triage());
    const first = await s.json<Imported>(await post(s, { bundle }));
    const second = await s.json<Imported>(await post(s, { bundle }));
    expect([first.automation.name, second.automation.name]).toEqual(["Triage (2)", "Triage (3)"]);
  });

  it("refuses what isn't an automation file, a newer version and a definition that can't run, keeping nothing", async () => {
    const bundle = await fileOf();
    const s = setup();
    const refused = async (body: unknown, message: RegExp) => {
      const res = await post(s, body);
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toMatch(message);
    };
    await refused({ bundle: { hello: "world" } }, /automation file/);
    await refused({ bundle: { ...bundle, version: AUTOMATION_BUNDLE_VERSION + 1 } }, /newer/);
    await refused({ bundle, slots: { jira: ["Bash"] }, installSkill: true }, /Bash|Use mcp__/);
    await refused(
      {
        bundle: {
          ...bundle,
          inputs: [{ name: "jql", label: "JQL", type: "number", default: "soon" }],
        },
        installSkill: true,
      },
      /enter a number/,
    );
    expect(s.services.skills.find("triage")).toBeNull();
    expect(s.services.customAutomations.list()).toHaveLength(0);
  });

  it("keeps a skill only from the board's page", async () => {
    const bundle = await fileOf();
    const s = setup();
    expect((await post(s, { bundle, installSkill: true }, "no origin")).status).toBe(403);
    expect(s.services.skills.find("triage")).toBeNull();
    expect(s.services.customAutomations.list()).toHaveLength(0);
  });

  it("keeps the skill under the name it is kept as, whatever the file's own name line says", async () => {
    const bundle = await fileOf();
    const s = setup();
    const body = "---\nname: commit\ndescription: x\n---\nBody\nname: not-this";
    const withBody = { ...bundle, skill: { name: "triage", body } };
    const { skill } = await s.json<Imported>(await post(s, { bundle: withBody, installSkill: true }));
    expect(skill).toMatchObject({ name: "triage", renamed: false });
    expect(s.services.skills.get("triage").body).toBe("---\nname: triage\ndescription: x\n---\nBody\nname: not-this");
    // No frontmatter at all: one is added.
    const bare = { ...bundle, name: "Plain", skill: { name: "plain", body: "Just text" } };
    await post(s, { bundle: bare, installSkill: true });
    expect(s.services.skills.get("plain").body).toBe("---\nname: plain\n---\nJust text");
    // A frontmatter block without a name gets one.
    const noName = { ...bundle, name: "NoName", skill: { name: "nn", body: "---\ndescription: d\n---\nT" } };
    await post(s, { bundle: noName, installSkill: true });
    expect(s.services.skills.get("nn").body).toBe("---\nname: nn\ndescription: d\n---\nT");
    // An empty frontmatter block is filled in, not followed by a second one.
    const empty = { ...bundle, name: "Empty", skill: { name: "em", body: "---\n---\nBody\n---\nmore" } };
    await post(s, { bundle: empty, installSkill: true });
    expect(s.services.skills.get("em").body).toBe("---\nname: em\n---\nBody\n---\nmore");
  });

  it("takes a shell command only from the board's page", async () => {
    const bundle = { ...(await fileOf()), inputs: [], slots: [], action: { kind: "shell", command: "make" } };
    const s = setup();
    // Cortex's guard refuses both before the route's own check: only the owner's page changes what Sail runs.
    expect((await post(s, { bundle }, "no origin")).status).toBe(403);
    expect((await post(s, { bundle }, "agent")).status).toBe(403);
    expect(s.services.customAutomations.list()).toHaveLength(0);
    expect((await post(s, { bundle })).status).toBe(201);
  });
});

describe("sharing a script", () => {
  const script = { kind: "script", language: "python", body: "print('hi')\n  # as written\n" } as const;
  const scriptAutomation = (): CreateCustomAutomationInput => ({
    name: "Check",
    trigger: { kind: "schedule", schedule: { kind: "hourly", everyHours: 1 } },
    projectIds: [],
    action: CustomAction.parse(script),
  });
  it("exports it as a version 2 file, and an agent's file stays at version 1", async () => {
    const s = setup();
    const bundle = await exportOf(s, s.services.customAutomations.create(scriptAutomation()));
    expect(bundle).toMatchObject({ version: SCRIPT_BUNDLE_VERSION, action: script });
    expect((await exportOf(s, s.services.customAutomations.create(triage()))).version).toBe(PLAIN_BUNDLE_VERSION);
  });

  it("imports only once the importer confirms, from the board's page, writing nothing otherwise", async () => {
    const bundle = automationBundleOf(CreateCustomAutomationInput.parse(scriptAutomation()));
    const s = setup();
    const unconfirmed = await post(s, { bundle });
    expect(unconfirmed.status).toBe(400);
    expect(JSON.stringify(await unconfirmed.json())).toMatch(/runs a script on your machine/);
    // Cortex's guard refuses a write with no Origin before the route's own check, and an agent's always.
    const noOrigin = await post(s, { bundle, confirmScript: true }, "no origin");
    expect(noOrigin.status).toBe(403);
    expect(JSON.stringify(await noOrigin.json())).toMatch(/Forbidden origin/);
    expect((await post(s, { bundle, confirmScript: true }, "agent")).status).toBe(403);
    expect(s.services.customAutomations.list()).toHaveLength(0);

    const res = await post(s, { bundle, confirmScript: true });
    expect(res.status).toBe(201);
    const { automation } = await s.json<{ automation: CustomAutomation }>(res);
    expect(automation.action).toMatchObject({ ...script, timeoutSeconds: 300 });
    // In Preview until the user turns it on: it records what it would do.
    const entry = s.services.sail.scope("board", null).find((e) => e.automation === customAutomationKey(automation.id));
    expect(entry).toMatchObject({ mode: "preview", enabled: true, preview: true });
  });

  it.each([
    ["sh", "jq -r '.vars | .region'"],
    ["sh", "jq -r '{vars} | .[] | .key'"],
    ["sh", "jq -r '. as $data | $data.vars | .region'"],
    ["sh", "jq -r '. as $data | $data.vars.region'"],
    ["node", "const { vars: { region } } = ctx;"],
    ["powershell", "$ctx | Select-Object -ExpandProperty vars"],
  ])("refuses a script or a check script that reads variables, in %s: %s", async (language, body) => {
    const s = setup();
    const check = CustomAction.parse({ kind: "agent", prompt: "Do {{item.key}}", check: { language, body } });
    for (const action of [CustomAction.parse({ kind: "script", language, body }), check]) {
      const bundle = automationBundleOf(CreateCustomAutomationInput.parse(triage(action)));
      const res = await post(s, { bundle, confirmScript: true });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain("reads variables, which are gone");
    }
    expect(s.services.customAutomations.list()).toHaveLength(0);
  });

  it("refuses a confirmation the service wasn't given, whoever calls it", () => {
    const s = setup();
    const bundle = automationBundleOf(CreateCustomAutomationInput.parse(scriptAutomation()));
    expect(() => s.services.customAutomations.importBundle({ bundle })).toThrow(/runs a script on your machine/);
    expect(s.services.customAutomations.importBundle({ bundle, confirmScript: true }).automation.action).toMatchObject(
      script,
    );
  });
});

describe("a required tool slot", () => {
  const key = (custom: CustomAutomation) => encodeURIComponent(customAutomationKey(custom.id));
  const filled = triageAction({
    allowedTools: ["WebFetch"],
    slots: [{ ...jira, tools: ["mcp__issue-tracker__search_jira"] }],
  });

  it("can't be switched on while empty, and says what is missing", async () => {
    const s = setup();
    const custom = s.services.customAutomations.create(triage());
    const refused = await write(s, `/api/sail/board/${key(custom)}`, { method: "PUT", json: { mode: "on" } });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain("Won't work until you fill in: Jira tools");
    const catalogue = await s.json<{ automations: Array<{ key: string; blocked: string | null }> }>(
      await s.request("/api/sail"),
    );
    expect(catalogue.automations.find((a) => a.key === customAutomationKey(custom.id))?.blocked).toMatch(/Jira tools/);

    await write(s, `/api/sail/custom/${custom.id}`, { method: "PATCH", json: { action: filled } });
    const on = await write(s, `/api/sail/board/${key(custom)}`, { method: "PUT", json: { mode: "on" } });
    expect(on.status).toBe(200);
  });

  it("gives the run its tools and tells the prompt which they are, and starts nothing once emptied", async () => {
    const s = setup();
    const project = s.services.projects.create({ title: "Alpha", repository: "github.com/acme/alpha" });
    const custom = s.services.customAutomations.create(triage(filled));
    s.services.sail.setScope("board", null, customAutomationKey(custom.id), { mode: "on" });
    await s.engine.pass();
    await s.engine.idle();
    expect(s.agentRuns).toHaveLength(1);
    const request = s.agentRuns[0]!;
    expect(request.tools).toEqual(["WebFetch", "mcp__issue-tracker__search_jira"]);
    expect(request.prompt).toContain("Run type = Bug and triage the defects.");
    expect(request.prompt).toContain("- Jira tools (search issues by JQL): mcp__issue-tracker__search_jira");
    expect(s.services.sail.runsForProject(project.id)).toHaveLength(1);

    // Emptying the slot of an automation that is already on stops it rather than starting an agent without its tools.
    s.services.customAutomations.update(custom.id, { action: triageAction() });
    s.services.customAutomations.rearm(custom.id, [project.id]);
    await s.engine.pass();
    await s.engine.idle();
    expect(s.agentRuns).toHaveLength(1);
  });
});
