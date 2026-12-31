import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTOMATION_BUNDLE_FORMAT,
  COMMAND_FILES_PATH,
  commandAnswerPath,
  commandFilePartPath,
  commandFilePath,
  commandNamed,
  COMMANDS,
  COMMANDS_PATH,
  type BoardUpload,
  type CommandName,
  type CommandReply,
  type ServerMovePreview,
  type ServerMoveView,
} from "@repo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardHost } from "../boards/host.ts";
import { actionOf } from "../commands/actions/index.ts";
import type { Config } from "../config.ts";
import type { SignInConfig } from "../signInConfig.ts";
import { REPO } from "../test/backups.ts";
import { createGithubSsh } from "../test/fakeGithubSsh.ts";
import { cli, connected, endMachines, pair } from "../test/joinedMachine.ts";
import { ownFetch } from "../test/ownFetch.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";
import { createConnectionFile } from "./runner/connectionFile.ts";

// The commands that wait for the owner's yes, each by every way in (ADR 0061): none runs before it.

type Args = Record<string, unknown>;
/** One way in: the owner's key, an agent with it, or an agent on a joined machine. */
interface Way {
  name: string;
  agent: boolean;
  run(command: string, args: Args): Promise<CommandReply & { error?: { message: string } }>;
  /** Sends a file ahead, as `boards import` takes it. */
  send(bytes: Buffer): Promise<string>;
}

const temp: string[] = [];
afterEach(async () => {
  await endMachines();
  vi.restoreAllMocks();
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const skill = (name: string) => `---\nname: ${name}\ndescription: Looks\n---\n\nLook twice.\n`;
const automation = (name: string) => ({
  format: AUTOMATION_BUNDLE_FORMAT,
  version: 2,
  name,
  trigger: { kind: "schedule", schedule: { kind: "weekly", days: [1], time: "09:00" } },
  action: { kind: "script", language: "node", body: "console.log('one')\n" },
});
const MOVE: ServerMoveView = {
  id: "move1",
  to: "https://cortex.example.com",
  targetKind: "address",
  address: "https://cortex.example.com",
  stage: "verifying",
  progress: null,
  readOnly: true,
  error: null,
  refusals: [],
  signIn: "passkey",
  setupLink: null,
  runners: [],
  connectCommand: null,
  ownerSignedIn: true,
  keptUntil: null,
  startedAt: "2026-12-31T00:00:00.000Z",
  updatedAt: "2026-12-31T00:00:00.000Z",
};
const PREVIEW: ServerMovePreview = {
  signIn: "local",
  onThisComputer: false,
  refusals: [],
  counts: { boards: 2, tasks: 4, devices: 3, machines: 2, images: 1 },
  machines: [],
  back: null,
};

/** A server that has something for each of them to act on, and the ways in. */
async function everything() {
  const dir = mkdtempSync(join(tmpdir(), "rights-"));
  temp.push(dir);
  const github = createGithubSsh(dir);
  github.createRepository(REPO);
  github.createRepository("kay/next");
  const joined = await pair({ backupSsh: github.ssh, backupFetch: github.fetch });
  const { cortex, runner, own, link } = joined;
  link();
  await connected(runner);
  const { services, integrations, config } = cortex.ctx;
  const host = cortex.boards as BoardHost;

  const { token } = services.devices.add({ kind: "cli", name: "laptop" });
  const key = { authorization: `Bearer ${token}` };
  const sender =
    (url: string, headers: Record<string, string>, agent?: string) =>
    async (bytes: Buffer): Promise<string> => {
      const query = agent ? `?agent=${agent}` : "";
      const begun = await ownFetch(`${url}${COMMAND_FILES_PATH}${query}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ bytes: bytes.length, name: "all.boards" }),
      });
      const { id } = (await begun.json()) as BoardUpload;
      const part = await ownFetch(`${url}${commandFilePartPath(id, 0)}${query}`, {
        method: "PUT",
        headers,
        body: bytes,
      });
      expect(part.status).toBe(200);
      return id;
    };
  const agent = "claude-code";
  const way = (name: string, at: typeof cortex, more: Args, headers: Record<string, string> = {}): Way => ({
    name,
    agent: "agent" in more,
    run: async (command, args) => {
      const board = commandNamed(command)!.board === "none" ? {} : { board: "Main" };
      return (await cli(at, COMMANDS_PATH, { command, args, ...board, ...more }, headers)).body;
    },
    send: sender(at.url, headers, more.agent as string | undefined),
  });
  const ways = [
    way("the owner's key", cortex, {}, key),
    way("an agent with the owner's key", cortex, { agent }, key),
    way("an agent that says there was a yes", cortex, { agent, saidYes: true }, key),
    way("an agent on a machine", runner, { agent }),
    // On a machine whose agents may pass on a yes, which is for settings.
    way("an agent on a machine that says there was a yes", runner, { agent, saidYes: true }),
  ];

  const machine = services.fleet.list()[0]!;
  services.devices.setPassesOnYes(services.devices.list().find((d) => d.kind === "runner")!.id, true);
  const spare = services.devices.add({ kind: "runner", name: "spare" }).device;
  services.fleet.add({
    instanceId: "22222222-2222-4222-8222-222222222222",
    name: "old",
    routes: [{ kind: "socket", deviceId: spare.id }],
  });
  for (const name of ["first", "phone"]) services.devices.add({ kind: "browser", name });
  services.projects.create({ title: "Site", repository: "github.com/acme/site" });
  services.skills.add({ body: skill("look") });
  services.settings.update({
    reviewSkill: { source: "global", name: "look", path: "~/.claude/skills/look/SKILL.md" },
  });
  const { hash } = services.suggestions.read("skill:look");
  services.suggestions.suggest(
    { target: "skill:look", baseHash: hash, proposed: skill("look").replace("twice", "once"), rationale: "Shorter" },
    "claude",
  );
  const [owner, , , onMachine] = ways as [Way, Way, Way, Way, Way];
  const { name, trigger, action } = automation("Tidy");
  await onMachine.run("automations draft", { automation: { name, trigger, action }, projects: ["Site"] });
  await onMachine.run("tasks add", { title: "Ship it", general: true });
  const task = String(services.tasks.summaries({}).find((t) => t.gate?.needed)!.number);

  // The boards, with one in the backup alone, one archived, and a file of them all.
  const { publicKey } = (await (await own("/api/backup/key", { repository: REPO })).json()) as { publicKey: string };
  github.addKey(REPO, publicKey);
  for (const board of ["Home", "Gone"])
    expect((await owner.run("boards create", { name: board })).run?.state).toBe("done");
  expect((await own("/api/backup/connect", { publicKey, evenIf: null })).status).toBe(200);
  const boardNamed = (named: string) => host.list().find((board) => board.name === named)!;
  await host.archive(boardNamed("Gone").id);
  // The machine keeps its store of a board while it still takes that board's settings.
  await vi.waitFor(() => host.delete(boardNamed("Gone").id, "Gone"), { timeout: 10_000, interval: 50 });
  await owner.run("boards create", { name: "Old" });
  await host.archive(boardNamed("Old").id);
  const exported = await owner.run("boards export", { all: true });
  const fetched = await ownFetch(`${cortex.url}${commandFilePath(exported.run!.id)}`, { headers: key });
  const boardsFile = Buffer.from(await fetched.arrayBuffer());
  const next = (await (await own("/api/backup/key", { repository: "kay/next" })).json()) as { publicKey: string };
  github.addKey("kay/next", next.publicKey);

  return { ...joined, services, integrations, config: config as Config, host, key, machine, ways, task, boardsFile };
}
type Everything = Awaited<ReturnType<typeof everything>>;

/** What a command is called with, and what it needs beside what `everything` has. */
type Asks = Args | ((all: Everything, way: Way) => Args | Promise<Args>);

const moving = ({ host }: Everything) => {
  const sender = host.serverMoves!.sender;
  vi.spyOn(sender, "current").mockReturnValue({ ...sender.current(), move: MOVE });
  return sender;
};
const withPasskeys = ({ config, services }: Everything): void => {
  config.signIn = { ...config.signIn, provider: { kind: "passkey" } } as SignInConfig;
  vi.spyOn(services.passkeys, "list").mockReturnValue([
    { id: "p1", name: "YubiKey", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null },
  ]);
  vi.spyOn(services.passkeys, "revokeRefusal").mockReturnValue(null);
};

/** Every command that always asks. One that is new and not here fails the test. */
const ALWAYS: Record<string, Asks> = {
  "projects delete": { projectId: "Site" },
  "machines add": { address: "https://board.example.com" },
  "machines trust": ({ machine }) => ({ machine: machine.id, trust: "full" }),
  "machines replace": ({ integrations, machine }) => {
    vi.spyOn(integrations.fleet, "replaceRefusal").mockReturnValue(null);
    return { machine: "old", by: machine.id };
  },
  "machines remove": { machine: "old" },
  "devices allow": { device: "phone" },
  "devices sign-out": { device: "phone" },
  "keys create": { name: "codex" },
  "keys revoke": { key: "spare" },
  "tasks approve": ({ task }) => ({ tasks: [task] }),
  "automations approve": { automation: "Tidy" },
  "automations import": { automation: automation("Nightly") },
  "automations delete": { automation: "Tidy" },
  "skills add": { body: skill("see") },
  "skills edit": { skill: "look", switch: "off" },
  "skills remove": { skill: "look" },
  "suggestions accept": { suggestion: "look" },
  "boards delete": { board: "Old" },
  "boards import": async ({ boardsFile }, way) => ({ file: await way.send(boardsFile) }),
  "backup restore": { board: "Home" },
  "backup bring-back": { boards: ["Gone"] },
  "backup connect": { repository: "kay/next" },
  "backup disconnect": {},
  "github disconnect": ({ integrations }) => {
    vi.spyOn(integrations.githubApp!, "connected").mockReturnValue("ready" as never);
    return {};
  },
  "cortex move start": ({ host }) => {
    vi.spyOn(host.serverMoves!.sender, "preview").mockResolvedValue(PREVIEW);
    return { url: "https://cortex.example.com" };
  },
  "cortex move finish": (all) => {
    vi.spyOn(moving(all), "checkFinish").mockReturnValue();
    return {};
  },
  "cortex move rollback": (all) => {
    vi.spyOn(moving(all), "checkRollback").mockReturnValue();
    return {};
  },
  // Last, as they change how the server signs in.
  "passkeys remove": (all) => (withPasskeys(all), { passkey: "YubiKey" }),
};

/** The project Site has no folder on the machine yet, and an address to clone it from. */
const withoutFolder = ({ integrations, services, machine }: Everything): Args => {
  const site = services.projects.list().find((p) => p.title === "Site")!;
  vi.spyOn(integrations.machineProjects, "view").mockResolvedValue({
    blocked: null,
    projects: [
      {
        projectId: site.id,
        title: site.title,
        remote: "github.com/acme/site",
        state: "not-set-up",
        path: null,
        cloneUrls: [{ url: "git@github.com:acme/site.git", transport: "ssh", pushes: true }],
        clone: null,
      },
    ],
  });
  return { machine: machine.id, projectId: "Site", path: "~/site" };
};

/** The groups of `AGENTS`: what is about the server and its machines. */
const SERVER_GROUPS = new Set(["machines", "devices", "keys", "passkeys", "boards", "backup", "cortex"]);
/** Needs a release to go to: `commands/run.test.ts` has one, and an agent that waits. */
const ELSEWHERE = ["cortex update"];
/** Those about the server and its machines that run at once for the owner alone. One that is new and not here fails the test. */
const AGENTS: Record<string, Asks> = {
  "machines rename": { machine: "old", name: "older" },
  "machines note": { machine: "old", note: "in the attic" },
  "machines folder": (all) => {
    const check = { ok: true, path: "~/site", branch: "main", error: null };
    vi.spyOn(all.integrations.machineProjects, "check").mockResolvedValue(check);
    return withoutFolder(all);
  },
  "machines clone": (all) => withoutFolder(all),
  "machines fix": ({ integrations, machine }) => {
    vi.spyOn(integrations.machineFixes, "offered").mockReturnValue("brew install tmux");
    return { machine: machine.id, fix: "install-tmux" };
  },
  "machines update": ({ integrations }) => {
    vi.spyOn(integrations.fleet, "updateRefusal").mockReturnValue(null);
    return { machine: "old" };
  },
  "devices list": {},
  "devices rename": { device: "phone", name: "pocket" },
  "boards archive": { board: "Home" },
  "boards restore": { board: "Old" },
  "boards export": { all: true },
  "boards move": { projectId: "Site", to: "Home" },
  "backup key": { repository: "kay/other" },
  "cortex name": { name: "bridge" },
  "cortex time-zone": { zone: "Asia/Tokyo" },
  "passkeys list": (all) => (withPasskeys(all), {}),
  "passkeys rename": (all) => (withPasskeys(all), { passkey: "YubiKey", name: "Key" }),
};

describe("a command that waits for the owner's yes", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("doesn't run before it, whichever way it came in", async () => {
    const waiting = COMMANDS.filter((c) => c.right === "alwaysAsks").map((c) => c.name);
    expect(Object.keys(ALWAYS).toSorted()).toEqual(waiting.toSorted());
    const agents = COMMANDS.filter((c) => c.right === "agentAsks" && SERVER_GROUPS.has(c.name.split(" ")[0]!));
    expect([...Object.keys(AGENTS), ...ELSEWHERE].toSorted()).toEqual(agents.map((c) => c.name).toSorted());
    const all = await everything();

    /** Each that did anything but wait, by every way it was tried. */
    const wrong: string[] = [];
    let tried = 0;
    for (const [table, ways] of [
      [ALWAYS, all.ways],
      [AGENTS, all.ways.filter((way) => way.agent)],
    ] as const) {
      for (const [command, asks] of Object.entries(table)) {
        const run = vi.spyOn(actionOf(command as CommandName), "run");
        for (const way of ways) {
          tried++;
          const args = typeof asks === "function" ? await asks(all, way) : asks;
          const { error, run: asked, result } = await way.run(command, args);
          const waits = asked?.state === "waiting" && !result;
          // A no, so that the next may ask the same.
          if (waits) await all.own(commandAnswerPath(asked.id), { yes: false });
          if (waits && run.mock.calls.length === 0) continue;
          wrong.push(`${command}, by ${way.name}: ${error?.message ?? asked?.state ?? "read"}`);
        }
        run.mockRestore();
      }
    }
    expect(wrong).toEqual([]);
    expect(tried).toBe(waiting.length * 5 + Object.keys(AGENTS).length * 4);

    // Nor can any of them say the yes itself.
    const run = vi.spyOn(actionOf("machines remove"), "run");
    const { id } = (await all.ways[3]!.run("machines remove", { machine: "old" })).run!;
    const { token } = createConnectionFile((all.runner.ctx.config as Config).homeDir).read()!;
    const answers = [
      [all.cortex, all.key],
      [all.cortex, { authorization: `Bearer ${token}` }],
      [all.runner, {}],
    ] as const;
    const statuses = answers.map(async ([at, headers]) => {
      const init = { method: "POST", body: JSON.stringify({ yes: true }) };
      const sent = { "content-type": "application/json", ...headers };
      return (await ownFetch(`${at.url}${commandAnswerPath(id)}`, { ...init, headers: sent })).status;
    });
    expect(await Promise.all(statuses)).toEqual([403, 403, 404]);
    expect(run).not.toHaveBeenCalled();
    expect(all.services.fleet.list().map((m) => m.name)).toContain("old");
  });
});
