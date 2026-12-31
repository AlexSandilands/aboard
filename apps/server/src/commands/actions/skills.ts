import { createHash } from "node:crypto";
import {
  type BoardSkill,
  type CommandArgs,
  type MachineSkillSync,
  PROVIDERS,
  ProviderId,
  SaveSkillInput,
  type SkillSyncHarness,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { machineRef } from "../../mcp/machineNames.ts";
import { ago, columns, lines, plural, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

// The board's skills (docs/features/mcp.md#the-boards-skills). What the owner says yes to is a whole text, so the
// question carries it.

const SOURCES: Record<BoardSkill["source"], string> = {
  builtin: "comes with the app",
  user: "yours",
  automation: "came with an automation",
};

const usedBy = ({ services }: CommandOn, name: string): string[] =>
  services.suggestions.editable().find((p) => p.target.kind === "skill" && p.target.name === name)?.usedBy ?? [];

const usedFact = (on: CommandOn, name: string) => {
  const used = usedBy(on, name);
  return used.length > 0 ? [{ label: "Used by", value: used.join(", ") }] : [];
};

const appOf = (harness: SkillSyncHarness): string => {
  const id = ProviderId.options.find((p) => PROVIDERS[p].skill === harness);
  return id ? PROVIDERS[id].label : harness;
};

/** One machine's last sync, and what there isn't as the board has it. */
function syncText(sync: MachineSkillSync): string {
  const states: Record<MachineSkillSync["state"], string> = {
    synced: `synced ${sync.syncedAt ? ago(sync.syncedAt) : ""}`.trim(),
    syncing: "syncing now",
    failed: "the last sync failed",
    never: "not synced yet",
    unsupported: "its runner is too old to be sent skills: update it",
  };
  return lines(
    `${sync.machineName}: ${states[sync.state]}${sync.error ? `. ${sync.error}` : ""}`,
    ...sync.harnesses
      .filter((h) => h.differs.length > 0)
      .map((h) => `  Changed there by hand, for ${appOf(h.harness)}: ${h.differs.join(", ")}`),
    sync.others.length > 0 && `  Its own: ${sync.others.map((s) => s.name).join(", ")}`,
  );
}

type AddAsked = CommandArgs<"skills add"> & { name: string };
type EditAsked = CommandArgs<"skills edit"> & { was: Pick<BoardSkill, "on" | "updatedAt"> };
type RemoveAsked = CommandArgs<"skills remove"> & { was: Pick<BoardSkill, "on" | "updatedAt"> & { text: string } };
type SyncAsked = CommandArgs<"skills sync"> & { machines: Array<{ id: string; name: string }> };

/** What a yes to its removal is for: another skill can have its name by then. */
const asIs = ({ on, updatedAt, body }: BoardSkill): RemoveAsked["was"] => ({
  on,
  updatedAt,
  text: createHash("sha256").update(body).digest("base64url"),
});

export const skillActions = [
  action("skills list", {
    run: (_args, on) => ({
      skills: on.services.skills.list().map(({ body: _body, files, ...skill }) => ({
        ...skill,
        files: Object.keys(files),
        usedBy: usedBy(on, skill.name),
      })),
      machines: on.ctx.integrations.skillSyncs.list(),
    }),
    text: ({ skills, machines }) =>
      lines(
        columns(
          skills.map((s) => [
            s.name,
            s.on ? "on" : "off",
            SOURCES[s.source],
            s.usedBy.length > 0 ? `used by ${s.usedBy.join(", ")}` : "",
          ]),
        ),
        machines.length > 0 && "",
        ...machines.map(syncText),
      ),
  }),

  action("skills show", {
    run: ({ skill }, { services }) => services.skills.get(skill),
    text: ({ body }) => body,
  }),

  action("skills add", {
    // The skills are one set for every board.
    shared: () => true,
    prepare: (args, { services }): AddAsked => {
      const name = args.name ?? services.skills.nameIn(args.body);
      const taken = services.skills.find(name);
      if (taken) {
        throw new AppError(
          "CONFLICT",
          `The board has a skill called ${taken.name} already. \`skills edit ${taken.name}\` changes it`,
        );
      }
      return { ...args, name };
    },
    ask: ({ name, body }) => ({
      title: `Add the skill ${name}?`,
      body: "Every machine gets it, and agents follow what it says. Read it before you say yes.",
      facts: [],
      texts: [{ label: name, before: null, after: body }],
      yes: "Add skill",
    }),
    run: ({ name, body }, { services }) => {
      const { body: _body, ...skill } = services.skills.add(SaveSkillInput.parse({ name, body }));
      return skill;
    },
    text: ({ name }, on) => `Added ${name}. The machines get it in a moment: ${toType(on, "skills list")} shows it.`,
  }),

  action("skills edit", {
    shared: () => true,
    prepare: (args, { services }): EditAsked => {
      const skill = services.skills.get(args.skill);
      if (args.switch === undefined && args.body === undefined) {
        throw new AppError("VALIDATION", "Give its new text with --file, or `on` or `off`");
      }
      if (args.body !== undefined && skill.source === "builtin") {
        throw new AppError(
          "VALIDATION",
          `${skill.name} comes with the app and changes with it. Add a skill of your own in its place`,
        );
      }
      const switched = args.switch !== undefined && (args.switch === "on") !== skill.on;
      if (!switched && (args.body === undefined || args.body === skill.body)) {
        throw new AppError("CONFLICT", `${skill.name} is that way already`);
      }
      return { ...args, skill: skill.name, was: { on: skill.on, updatedAt: skill.updatedAt } };
    },
    ask: (args, on) => {
      const { name, body, on: isOn } = on.services.skills.get(args.skill);
      const off = args.switch === "off";
      return {
        title: args.body === undefined ? `Switch the skill ${name} ${args.switch}?` : `Change the skill ${name}?`,
        body:
          args.body !== undefined
            ? "Agents on every machine follow what it says. Read what changes before you say yes."
            : off
              ? "No machine has it any more, and what is set to use it goes without. The board keeps it."
              : "Every machine gets it again.",
        facts: [
          ...(args.switch === undefined ? [] : [{ label: "Switch", value: `${isOn ? "on" : "off"} → ${args.switch}` }]),
          ...usedFact(on, name),
        ],
        ...(args.body === undefined ? {} : { texts: [{ label: name, before: body, after: args.body }] }),
        yes: args.body === undefined ? `Switch ${args.switch}` : "Change skill",
      };
    },
    run: ({ skill: name, body, switch: to, was }, { services }) => {
      const skill = services.skills.get(name);
      if (skill.on !== was.on || skill.updatedAt !== was.updatedAt) {
        throw new AppError("CONFLICT", `${name} was changed since this was asked. Look again, and ask again`);
      }
      if (body !== undefined && body !== skill.body) services.skills.update(name, body);
      if (to !== undefined) services.skills.setOn(name, to === "on");
      const { body: _body, ...now } = services.skills.get(name);
      return now;
    },
    text: ({ name, on: isOn }) =>
      `Changed ${name}, which is ${isOn ? "on. The machines get it in a moment" : "off, so no machine has it"}.`,
  }),

  action("skills remove", {
    shared: () => true,
    prepare: (args, { services }): RemoveAsked => {
      const skill = services.skills.get(args.skill);
      const { name, source } = skill;
      if (source === "builtin") {
        throw new AppError(
          "VALIDATION",
          `${name} comes with the app. \`skills edit ${name} off\` takes it off every machine`,
        );
      }
      return { skill: name, was: asIs(skill) };
    },
    ask: ({ skill }, on) => ({
      title: `Delete the skill ${skill} for good?`,
      body: "It leaves every machine too, and what is set to use it goes without.",
      facts: usedFact(on, skill),
      yes: "Delete skill",
    }),
    run: ({ skill, was }, { services }) => {
      const now = asIs(services.skills.get(skill));
      if (now.on !== was.on || now.updatedAt !== was.updatedAt || now.text !== was.text) {
        throw new AppError("CONFLICT", `${skill} was changed since this was asked. Look again, and ask again`);
      }
      services.skills.remove(skill);
      return { removed: skill };
    },
    text: ({ removed }) => `Deleted ${removed}.`,
  }),

  action("skills sync", {
    shared: () => true,
    prepare: ({ machine, overwrite }, { ctx, services }): SyncAsked => {
      const only = machine === undefined ? null : machineRef(ctx, machine);
      const machines = ctx.integrations.skillSyncs
        .list()
        .filter((m) => only === null || m.machineId === only)
        .map((m) => ({ id: m.machineId, name: m.machineName }));
      if (machines.length === 0) throw new AppError("CONFLICT", "No machine is connected to send skills to");
      return {
        machines,
        ...(overwrite === undefined ? {} : { overwrite: overwrite.map((name) => services.skills.get(name).name) }),
      };
    },
    // Writing over what somebody changed there can't be taken back.
    right: ({ overwrite }) => (overwrite && overwrite.length > 0 ? "agentAsks" : "anyone"),
    ask: ({ machines, overwrite = [] }) => ({
      title: `Write the board's ${overwrite.join(", ")} over the copies changed on machines?`,
      body: "What was changed there by hand is lost.",
      facts: [{ label: "Machines", value: machines.map((m) => m.name).join(", ") }],
      yes: "Write over them",
    }),
    run: async ({ machines, overwrite = [] }, { ctx }) => {
      const synced = await Promise.all(
        machines.map(async ({ id, name }) => {
          try {
            return { machine: name, sync: await ctx.integrations.skillSyncs.sync(id, { overwrite }), error: null };
          } catch (error) {
            return { machine: name, sync: null, error: error instanceof Error ? error.message : String(error) };
          }
        }),
      );
      const failed = synced.filter((s) => s.error !== null);
      if (failed.length === synced.length) {
        throw new AppError("CONFLICT", failed.map((f) => `${f.machine}: ${f.error}`).join(". "));
      }
      return { synced };
    },
    text: ({ synced }) =>
      lines(
        `Sent the skills to ${plural(synced.filter((s) => s.sync !== null).length, "machine")}.`,
        ...synced.map(({ machine, sync, error }) => (sync ? syncText(sync) : `${machine}: ${error}`)),
      ),
  }),
];
