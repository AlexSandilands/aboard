import {
  BRAND,
  canJoinAt,
  commandNamed,
  fixOffer,
  fixTitle,
  joinCommands,
  joinUrlFrom,
  machineReadiness,
  NONE,
  T3_LINKS_REPAIR_DOES,
  typedCommand,
  type CallerTrust,
  type CommandArgs,
  type CommandName,
  type Machine,
  type MachineFixId,
  type MachineFixProgress,
  type MachineProjectsView,
  type MachineProjectView,
  type NewJoinCode,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { setMachineTrust } from "../../fleet/cortex/trust.ts";
import { oneNamed } from "../named.ts";
import { ago, columns, facts, inTime, lines, plural } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { serverOf } from "./server.ts";

// The machines tasks run on (docs/features/fleet.md). They are the server's, whichever board is asked (ADR 0038); a
// project's folder on one is its board's.

const fleetOf = (on: CommandOn) => on.ctx.integrations.fleet;

/** A machine by its name or id. */
export const machineNamed = (on: CommandOn, named: string): Machine =>
  oneNamed(fleetOf(on).list().machines, named, { what: "machine", many: "machines", list: "machines list" });

/** The same to change it, which a server that moved away, or whose boards are all archived, doesn't take. */
function machineToChange(on: CommandOn, named: string): Machine {
  const refused = serverOf(on).readOnly();
  if (refused) throw new AppError("CONFLICT", refused);
  return machineNamed(on, named);
}

/** A command to type about this machine, whatever its name is. */
const typed = (name: CommandName, args: Record<string, unknown>): string =>
  `\`${typedCommand(commandNamed(name)!, args)}\``;

const CONNECTIONS: Record<Machine["connection"], string> = {
  connected: "online",
  connecting: "connecting",
  unreachable: "offline",
  "needs-update": "needs an update before it can take work",
  revoked: "no longer takes this Cortex's key",
};

/** What becomes of the tasks its agents create, as its page says it. */
const TRUST: Record<CallerTrust, string> = {
  ask: "wait for you to approve them",
  trusted: "are approved and go to Backlog",
  full: "are approved, and Sail starts the flagged ones with no step of yours",
  self: "are yours: it is Cortex's own computer",
};

const TAKES: Record<Machine["takesWork"], string> = {
  yes: "any",
  picked: "only those you pick it for",
  no: "none that are new",
};

interface Missing {
  name: string;
  words: string;
  detail: string | null;
  /** The fix Cortex can ask for, when there is one it may ask for now. */
  fix: MachineFixId | null;
  withAgent: boolean;
  /** What the user runs there themselves. */
  command: string | null;
}

interface MachineView {
  machine: Machine;
  /** What is missing, or doesn't work, for the providers in use. */
  missing: Missing[];
  fixes: MachineFixProgress[];
  folders: MachineProjectsView;
}

async function viewOf(on: CommandOn, machine: Machine): Promise<MachineView> {
  const { machineFixes, machineProjects } = on.ctx.integrations;
  const fixes = machineFixes.list(machine.id);
  const rows = machineReadiness(machine, fleetOf(on).list().providersInUse).groups.flatMap((group) => group.missing);
  const missing = [...new Map(rows.map((row) => [row.id, row])).values()].map((row): Missing => {
    const failed = fixes.some((fix) => fix.fix === row.fixId && fix.commandFailed);
    const offer = fixOffer(machine, row, failed);
    const offered = offer.command !== null || offer.repair === true || offer.agent;
    return {
      name: row.name,
      words: row.words,
      detail: row.detail,
      fix: offered ? row.fixId : null,
      withAgent: offer.agent,
      command: row.fix?.where === "machine" ? row.fix.command : null,
    };
  });
  return { machine, missing, fixes, folders: await machineProjects.view(machine.id) };
}

function folderState({ state, path, clone, seenAt }: MachineProjectView): string {
  if (clone?.state === "running") return `cloning into ${clone.path}${clone.progress ? `: ${clone.progress}` : ""}`;
  if (clone?.state === "failed") return `couldn't be cloned: ${clone.error ?? "no reason was given"}`;
  const last = seenAt ? `, as of ${ago(seenAt)}` : "";
  if (state === "ready") return `${path ?? "set up"}${last}`;
  if (state === "missing") return `${path ?? "its folder"} isn't there any more${last}`;
  return state === "not-set-up" ? "not set up" : "not known";
}

function viewText({ machine: m, missing, fixes, folders }: MachineView): string {
  const update = m.update && m.update.state !== "idle" ? m.update : null;
  const fixLine = ({ fix, withAgent, command }: Missing): string | null => {
    if (!fix) return command ? `Run there: ${command}` : null;
    const line = typed("machines fix", { machine: m.name, fix, ...(withAgent ? { withAgent } : {}) });
    return `Fix: ${line}`;
  };
  return lines(
    m.name,
    facts([
      ["Id", m.id],
      ["State", lines(CONNECTIONS[m.connection], m.error && `(${m.error})`).replaceAll("\n", " ")],
      ["Last seen", m.connection !== "connected" && m.lastSeenAt && ago(m.lastSeenAt)],
      [
        "Version",
        m.version && `${m.version}${m.versionState === "older" ? `, older than Cortex's ${BRAND.version}` : ""}`,
      ],
      [
        "Update",
        update &&
          (update.state === "failed"
            ? `failed: ${update.error ?? "no reason was given"}`
            : `${update.state}${update.targetVersion ? `, to ${update.targetVersion}` : ""}`),
      ],
      ["System", [m.os?.name, m.kind].filter(Boolean).join(", ")],
      ["Note", m.note],
      ["Takes tasks", TAKES[m.takesWork]],
      ["Tasks its agents make", TRUST[m.trust]],
      ["Agents at work", m.agentsAtWork !== null && String(m.agentsAtWork)],
    ]),
    missing.length > 0 && "\nMissing, or not working:",
    ...missing.map((row) =>
      lines(`  ${row.name}: ${row.words}${row.detail ? `. ${row.detail}` : ""}`, fixLine(row) && `    ${fixLine(row)}`),
    ),
    fixes.length > 0 && "\nFixes asked for:",
    ...fixes.map((fix) => `  ${fixTitle(fix.fix)}: ${fix.state}${fix.error ? `. ${fix.error}` : ""}`),
    "\nProjects:",
    folders.blocked && `  ${folders.blocked}.`,
    folders.projects.length > 0
      ? columns(folders.projects.map((project) => [`  ${project.title}`, folderState(project)]))
      : "  none with a repository",
  );
}

/** What every board has there, for a question about losing it. */
function heldThere(on: CommandOn, id: string): { held: number; running: number } {
  const contexts = serverOf(on)
    .boards.readable()
    .map(({ ctx }) => ctx);
  const held = contexts.reduce((sum, ctx) => sum + ctx.services.holds.forMachine(id).length, 0);
  return {
    held,
    running:
      fleetOf(on)
        .list()
        .machines.find((m) => m.id === id)?.agentsAtWork ?? 0,
  };
}

const about = (m: Machine) => [
  { label: "Machine", value: m.name },
  { label: "State", value: CONNECTIONS[m.connection] },
];

/** A project's folder there, with what a clone of it could be made from. Throws while it can't be changed. */
async function folderOf(on: CommandOn, machine: Machine, projectId: string): Promise<MachineProjectView> {
  const { blocked, projects } = await on.ctx.integrations.machineProjects.view(machine.id);
  if (blocked) throw new AppError("CONFLICT", blocked);
  if (machine.connection !== "connected") {
    throw new AppError(
      "CONFLICT",
      `${machine.name} is ${CONNECTIONS[machine.connection]}, so nothing can be set there now`,
    );
  }
  const project = projects.find((p) => p.projectId === projectId);
  if (!project) {
    const { title } = on.services.projects.get(projectId);
    throw new AppError("VALIDATION", `${title} has no repository, so it needs no folder on a machine`);
  }
  return project;
}

type FolderAsked = CommandArgs<"machines folder"> & { branch: string | null; was: string | null };
type CloneAsked = CommandArgs<"machines clone"> & { url: string };
type FixAsked = CommandArgs<"machines fix"> & { command: string | null };
type ReplaceAsked = CommandArgs<"machines replace"> & { instanceId: string };

interface NewMachine {
  /** The code and the lines with it. Null once it was given: neither is kept. */
  join: { code: string; install: string | null; connect: string } | null;
  expiresAt: string;
}

/** The address a new machine is to use. Throws, with what to do, when none is known that would answer. */
function joinUrl(on: CommandOn, typedAddress: string | undefined): string {
  const { joinAddress } = fleetOf(on).list();
  const url = typedAddress === undefined ? joinAddress.url : joinUrlFrom(typedAddress);
  if (typedAddress !== undefined && url === null) throw new AppError("VALIDATION", `${typedAddress} is no address`);
  if (canJoinAt(url, joinAddress)) return url;
  throw new AppError(
    "CONFLICT",
    url === null && joinAddress.listens
      ? "Cortex doesn't know at which address another machine reaches it. Give it with --address"
      : "Cortex answers on its own computer only, so no other machine could join. Start it so that your private network reaches it, or give the address of an https proxy in front of it with --address",
  );
}

export const machineActions = [
  action("machines show", {
    run: ({ machine }, on) => viewOf(on, machineNamed(on, machine)),
    text: viewText,
  }),

  action("machines check", {
    run: async ({ machine }, on) => viewOf(on, await fleetOf(on).check(machineNamed(on, machine).id)),
    text: viewText,
  }),

  action("machines rename", {
    prepare: ({ machine, name }, on) => {
      const now = machineToChange(on, machine);
      if (now.name === name) throw new AppError("CONFLICT", `It is called ${name} already`);
      return { machine: now.id, name };
    },
    ask: ({ machine, name }, on) => {
      const { name: was } = machineNamed(on, machine);
      return {
        title: `Rename the machine ${was}?`,
        body: "Every board calls it by the new name.",
        facts: [{ label: "Name", value: `${was} → ${name}` }],
        yes: "Rename machine",
      };
    },
    run: ({ machine, name }, on) => {
      const { id, name: was } = machineToChange(on, machine);
      return { id, was, name: fleetOf(on).update(id, { name }).name };
    },
    text: ({ was, name }) => `${was} is called ${name} now.`,
  }),

  action("machines note", {
    prepare: ({ machine, note }, on) => {
      const now = machineToChange(on, machine);
      const next = note.toLowerCase() === NONE ? NONE : note;
      if ((now.note ?? NONE) === next) throw new AppError("CONFLICT", `${now.name}'s note says that already`);
      return { machine: now.id, note: next };
    },
    ask: ({ machine, note }, on) => {
      const { name, note: was } = machineNamed(on, machine);
      return {
        title: `Change the note of ${name}?`,
        body: "Agents read it too, when they are to say which machine a task could run on.",
        facts: [{ label: "Note", value: `${was ?? NONE} → ${note}` }],
        yes: "Change note",
      };
    },
    run: ({ machine, note }, on) => {
      const { id } = machineToChange(on, machine);
      const { name, note: now } = fleetOf(on).update(id, { note: note === NONE ? null : note });
      return { id, name, note: now };
    },
    text: ({ name, note }) => (note ? `${name}: ${note}` : `${name} has no note now.`),
  }),

  action("machines folder", {
    prepare: async (args, on): Promise<FolderAsked> => {
      const machine = machineToChange(on, args.machine);
      const { path: was } = await folderOf(on, machine, args.projectId);
      const check = await on.ctx.integrations.machineProjects.check(machine.id, args.projectId, args.path);
      if (!check.ok) throw new AppError("CONFLICT", check.error ?? `${args.path} can't be used`);
      return { ...args, machine: machine.id, path: check.path ?? args.path, branch: check.branch, was };
    },
    ask: ({ machine, projectId, path, branch, was }, on) => ({
      title: `Use this folder for ${on.services.projects.get(projectId).title} on ${machineNamed(on, machine).name}?`,
      body: "Its tasks work in copies of this folder there from now on. Nothing in it is changed.",
      facts: [
        { label: "Folder", value: was && was !== path ? `${was} → ${path}` : path },
        ...(branch ? [{ label: "Branch there now", value: branch }] : []),
      ],
      yes: "Use folder",
    }),
    run: async ({ machine: named, projectId, path }, on) => {
      const machine = machineToChange(on, named);
      const check = await on.ctx.integrations.machineProjects.set(machine.id, projectId, path);
      if (!check.ok) throw new AppError("CONFLICT", check.error ?? `${path} can't be used`);
      return {
        machine: machine.name,
        project: on.services.projects.get(projectId).title,
        path: check.path ?? path,
        branch: check.branch,
      };
    },
    text: ({ machine, project, path }) => `${project} works in ${path} on ${machine} now.`,
  }),

  action("machines clone", {
    prepare: async (args, on): Promise<CloneAsked> => {
      const machine = machineToChange(on, args.machine);
      const { cloneUrls, clone, title } = await folderOf(on, machine, args.projectId);
      if (clone?.state === "running") {
        throw new AppError("CONFLICT", `${title} is being cloned on ${machine.name} already`);
      }
      const from = cloneUrls.find(({ transport }) => !args.over || transport === args.over);
      if (!from) throw new AppError("CONFLICT", `${title}'s repository has no address to clone it from`);
      return { ...args, machine: machine.id, url: from.url };
    },
    ask: ({ machine, projectId, path, url }, on) => ({
      title: `Clone ${on.services.projects.get(projectId).title} on ${machineNamed(on, machine).name}?`,
      body: "The machine clones it with its own login, and its tasks work in copies of it there.",
      facts: [
        { label: "From", value: url },
        { label: "Into", value: path },
      ],
      yes: "Clone",
    }),
    run: ({ machine: named, projectId, path, url }, on) => {
      const machine = machineToChange(on, named);
      on.ctx.integrations.machineProjects.clone(machine.id, projectId, { path, url });
      return { machine: machine.name, project: on.services.projects.get(projectId).title, path, url };
    },
    text: ({ machine, project, path }) =>
      `Cloning ${project} into ${path} on ${machine}. ${typed("machines show", { machine })} says how far it is.`,
  }),

  action("machines fix", {
    prepare: ({ machine: named, fix, withAgent }, on): FixAsked => {
      const machine = machineToChange(on, named);
      const command = on.ctx.integrations.machineFixes.offered(machine.id, {
        fix,
        mode: withAgent ? "agent" : "command",
      });
      return { machine: machine.id, fix, ...(withAgent ? { withAgent } : {}), command };
    },
    ask: ({ machine, fix, withAgent, command }, on) => ({
      title: `${fixTitle(fix)} on ${machineNamed(on, machine).name}?`,
      body: withAgent
        ? "Claude Code on that machine tries it, without becoming root."
        : command
          ? "The machine runs this command, then checks again."
          : `${T3_LINKS_REPAIR_DOES}.`,
      facts: command ? [{ label: "Command", value: command }] : [],
      yes: "Fix it",
    }),
    run: ({ machine: named, fix, withAgent, command }, on) => {
      const machine = machineToChange(on, named);
      const input = { fix, mode: withAgent ? "agent" : "command" } as const;
      const { machineFixes } = on.ctx.integrations;
      if (machineFixes.offered(machine.id, input) !== command) {
        throw new AppError("CONFLICT", `What fixes this on ${machine.name} has changed since. Ask again`);
      }
      machineFixes.start(machine.id, input);
      return { machine: machine.name, fix, title: fixTitle(fix) };
    },
    text: ({ machine, title }) =>
      `Started on ${machine}: ${title}. ${typed("machines show", { machine })} says how it goes.`,
  }),

  action("machines update", {
    prepare: ({ machine: named, now }, on) => {
      const machine = machineToChange(on, named);
      const refused = fleetOf(on).updateRefusal(machine.id);
      if (refused) throw new AppError("CONFLICT", refused);
      if (machine.versionState === "same") {
        throw new AppError("CONFLICT", `${machine.name} runs Cortex's version already, ${machine.version}`);
      }
      return { machine: machine.id, ...(now ? { now } : {}) };
    },
    ask: ({ machine: id, now }, on) => {
      const { name, version, runsInFlight } = machineNamed(on, id);
      return {
        title: `Update ${name}?`,
        body: now
          ? "Its runner updates and restarts at once. What runs there now is cut off."
          : "Its runner updates and restarts once what runs there has ended.",
        facts: [
          { label: "Version", value: `${version ?? "not known"} → ${BRAND.version}` },
          ...(runsInFlight ? [{ label: "Running there", value: plural(runsInFlight, "run") }] : []),
        ],
        yes: "Update machine",
      };
    },
    run: async ({ machine: named, now }, on) => {
      const { id, name } = machineToChange(on, named);
      const { update } = await fleetOf(on).requestUpdate(id, now ?? false);
      if (update?.state === "failed") {
        throw new AppError("CONFLICT", `${name} didn't take the update: ${update.error ?? "it gave no reason"}`);
      }
      return { id, name, update, version: BRAND.version };
    },
    text: ({ name, update, version }) =>
      update?.state === "waiting"
        ? `${name} updates to ${version} once what runs there has ended.`
        : `${name} is updating to ${version}. ${typed("machines show", { machine: name })} says how it goes.`,
  }),

  action("machines add", {
    prepare: (args, on) => {
      const refused = serverOf(on).readOnly();
      if (refused) throw new AppError("CONFLICT", refused);
      // Settled now, so that the yes is for the address that is shown.
      return { address: joinUrl(on, args.address) };
    },
    ask: ({ address }, on) => ({
      title: "Make a code to join a new machine?",
      body: `Whoever has the code can join one machine within 10 minutes. It is shown once, to ${on.caller.name}.`,
      facts: [
        { label: "The machine connects to", value: address },
        { label: "Tasks its agents make", value: TRUST.ask },
      ],
      yes: "Make code",
    }),
    run: ({ address }, on): NewMachine => {
      const url = joinUrl(on, address);
      const code: NewJoinCode = on.services.joinCodes.create();
      // Under no board's address: a machine works for all of them.
      const commands = joinCommands(url, fleetOf(on).list(), code, "");
      if (!commands) throw new AppError("CONFLICT", "Cortex can't be reached at that address any more");
      return { join: { code: code.code, ...commands }, expiresAt: code.expiresAt };
    },
    kept: (made) => ({ ...made, join: null }),
    text: ({ join, expiresAt }) =>
      join
        ? lines(
            "Paste this in a terminal on the new machine:",
            `\n  ${join.install ?? join.connect}\n`,
            join.install && `Where the runner is installed already: ${join.connect}`,
            !join.install &&
              `It needs ${BRAND.name}'s runner first: Cortex runs from source, so it has none to give out.`,
            `The code works once, ends ${inTime(expiresAt)}, and isn't shown again. \`machines list\` shows the machine once it has joined.`,
          )
        : "The code was made and shown to whoever asked. It isn't kept: `machines add` makes another.",
  }),

  action("machines trust", {
    prepare: ({ machine: named, trust }, on) => {
      const machine = machineToChange(on, named);
      // What `set` refuses, without setting it.
      if (machine.trust === "self") {
        throw new AppError("CONFLICT", `${machine.name} is Cortex's own computer: its agents always act for you`);
      }
      return { machine: machine.id, trust };
    },
    ask: ({ machine: id, trust }, on) => {
      const machine = machineNamed(on, id);
      return {
        title: `Change how far the agents on ${machine.name} are trusted?`,
        body:
          trust === "full"
            ? "A task they make can start with no step of yours, once it is flagged for Sail."
            : trust === "trusted"
              ? "The tasks they make need no approval of yours. You plan them."
              : "Nothing they make starts until you approve it.",
        facts: [
          { label: "Now their tasks", value: TRUST[machine.trust] },
          { label: "Then they", value: TRUST[trust] },
        ],
        yes: "Change trust",
      };
    },
    run: ({ machine, trust }, on) => {
      const { id, name } = machineToChange(on, machine);
      return { id, name, trust, was: setMachineTrust(on.ctx, id, trust) };
    },
    text: ({ name, trust }) => `Tasks that agents on ${name} make ${TRUST[trust]}.`,
  }),

  action("machines replace", {
    prepare: (args, on): ReplaceAsked => {
      const old = machineToChange(on, args.machine);
      const fresh = machineNamed(on, args.by);
      if (old.id === fresh.id)
        throw new AppError("VALIDATION", "Name two machines: the old one, then the one that joined anew");
      const refused = fleetOf(on).replaceRefusal(old.id, fresh.id);
      if (refused) throw new AppError("CONFLICT", refused);
      return { machine: old.id, by: fresh.id, instanceId: fresh.instanceId };
    },
    ask: ({ machine, by }, on) => {
      const [old, fresh] = [machineNamed(on, machine), machineNamed(on, by)];
      const { held } = heldThere(on, old.id);
      return {
        title: `Replace the old ${old.name} with ${fresh.name}?`,
        body: `Only when the old install of ${old.name} is gone: it can't connect any more. ${fresh.name} takes its name, settings and tasks. Started tasks go on from what was last pushed, and work that never was is lost.`,
        facts: [
          { label: "Old", value: `${old.name}${old.lastSeenAt ? `, last seen ${ago(old.lastSeenAt)}` : ""}` },
          { label: "New", value: `${fresh.name}, ${CONNECTIONS[fresh.connection]}` },
          { label: "Tasks the old one holds", value: String(held) },
        ],
        yes: "Replace machine",
      };
    },
    run: ({ machine, by, instanceId }, on) => {
      const old = machineToChange(on, machine);
      // The owner's own: the yes is theirs, whoever asked.
      return { name: fleetOf(on).replace(old.id, { id: by, instanceId }, "user").name };
    },
    text: ({ name }) =>
      `The new install is ${name} now. Its projects' folders and logins have to be set up again: ${typed("machines show", { machine: name })} lists what is missing.`,
  }),

  action("machines remove", {
    prepare: ({ machine }, on) => ({ machine: machineToChange(on, machine).id }),
    ask: ({ machine: id }, on) => {
      const machine = machineNamed(on, id);
      const { held, running } = heldThere(on, id);
      return {
        title: `Remove ${machine.name} from every board?`,
        body: machine.thisComputer
          ? "It is the runner on Cortex's own computer: it joins again when Cortex next starts."
          : "Its key ends, and the tasks it holds come back to the board. The runner stays installed there, and can join again.",
        facts: [
          ...about(machine),
          { label: "Tasks it holds", value: String(held) },
          ...(running > 0 ? [{ label: "Agents at work there", value: String(running) }] : []),
        ],
        yes: "Remove machine",
      };
    },
    run: async ({ machine }, on) => {
      const { id, name } = machineToChange(on, machine);
      await fleetOf(on).remove(id);
      return { id, name };
    },
    text: ({ name }) => `Removed ${name}.`,
  }),
];
