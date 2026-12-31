import { createHash } from "node:crypto";
import {
  ANY_MACHINE,
  checkCommand,
  machineListOf,
  machineListText,
  ModelChoice,
  runnableChecks,
  type CommandArgs,
  type Project,
  type ProjectCheck,
  type ProjectChecklistView,
  type SetProjectChecklistInput,
  type UpdateProjectInput,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { machineArgs } from "../../mcp/machineNames.ts";
import { projectNamed } from "../projects.ts";
import { ago, columns, lines, plural, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { changes, shownValue, skillNamed, typedValue } from "../values.ts";

// A project's settings and its checklist (docs/features/fleet.md#a-projects-checklist).

/** The settings `projects set` changes, with what each is called. */
const NAMES = {
  title: "Name",
  repository: "Repository",
  runOn: "Runs on",
  targetBranch: "Target branch",
  reviewSkill: "Review skill",
  planSkill: "Planning skill",
  reviewModel: "Reviewer's model",
  icon: "Icon",
  archived: "Archived",
} as const satisfies Partial<Record<keyof UpdateProjectInput, string>>;
type Key = keyof typeof NAMES;
type Values = { [K in Key]?: UpdateProjectInput[K] };

const valueOf = (project: Project, key: Key): unknown =>
  key === "archived" ? project.archivedAt !== null : (project[key] ?? null);

/** What a project follows the board in while it has none of its own. */
const BOARDS: ReadonlySet<Key> = new Set<Key>(["reviewSkill", "planSkill", "reviewModel"]);

function shown({ services }: CommandOn, key: Key, value: unknown): string {
  if (key === "icon") {
    const icon = value as Project["icon"];
    return icon === null ? "none" : icon.kind === "emoji" ? icon.emoji : `a ${icon.kind}`;
  }
  if (value === null) return key === "targetBranch" ? "the default branch" : BOARDS.has(key) ? "the board's" : "none";
  if (key !== "runOn") return shownValue(value);
  const list = machineListOf(value as string);
  const machines = services.fleet.list();
  if (list) return machineListText(list, machines, { full: true });
  return value === ANY_MACHINE ? "Any machine" : (machines.find((m) => m.id === value)?.name ?? "a removed machine");
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

type SetAsked = CommandArgs<"projects set"> & { patch: Values; was: Values };
type DeleteAsked = CommandArgs<"projects delete"> & { was: { title: string; tasks: string } };

const change = (on: CommandOn, key: Key, before: unknown, after: unknown) => ({
  label: NAMES[key],
  before: shown(on, key, before),
  after: shown(on, key, after),
});

const changesOf = (on: CommandOn, { patch, was }: SetAsked) =>
  (Object.keys(patch) as Key[]).map((key) => change(on, key, was[key], patch[key]));

/** What a yes to deleting a project is for: each task that goes with it. */
const contents = ({ services }: CommandOn, { id, title }: Project): DeleteAsked["was"] => ({
  title,
  tasks: createHash("sha256").update(services.projects.allTaskIds(id).toSorted().join()).digest("base64url"),
});

/** The checks one on a line, so that a change in them shows. */
const listText = (enabled: boolean, checks: ReadonlyArray<Omit<ProjectCheck, "id">>): string =>
  [
    `Checks are ${enabled ? "on" : "off"}`,
    ...checks.map((check) => {
      const { minVersion, stdoutMatches, exitCode } = check.expect;
      const wants = [
        minVersion && `${minVersion} or later`,
        stdoutMatches && `matching /${stdoutMatches}/`,
        exitCode !== 0 && `exit code ${exitCode}`,
      ].filter(Boolean);
      return `${check.label}: ${checkCommand(check)}${wants.length > 0 ? `, ${wants.join(", ")}` : ""}${check.fix ? ` (fix: ${check.fix})` : ""}${check.accepted ? "" : " [proposed, doesn't run]"}`;
    }),
  ].join("\n");

type ChecksAsked = CommandArgs<"projects checks set"> & {
  next: SetProjectChecklistInput;
  was: SetProjectChecklistInput;
};

const checksOf = (project: Project): SetProjectChecklistInput => ({
  enabled: project.checklist?.enabled ?? false,
  checks: project.checklist?.checks ?? [],
});

function checksText(
  { projectId, checklist, stale, machines, generation }: ProjectChecklistView,
  on: CommandOn,
): string {
  const name = on.services.projects.get(projectId).title;
  if (!checklist || checklist.checks.length === 0) {
    return `${name} has no checks.${generation.state === "running" ? " An agent is reading its repository to propose some." : ""}`;
  }
  const proposed = checklist.checks.filter((c) => !c.accepted);
  return lines(
    `${name}'s checks are ${checklist.enabled ? "on" : "off"}.`,
    columns(checklist.checks.map((c) => [`  ${c.id}`, c.label, checkCommand(c), c.accepted ? "" : "proposed"])),
    proposed.length > 0 &&
      `${plural(proposed.length, "check")} an agent proposed ${proposed.length === 1 ? "waits" : "wait"} to be taken: ${toType(on, `projects checks set ${projectId} --accept <id>`)}`,
    stale && "The project's tools have changed since the list was made, so it may be out of date.",
    ...machines.map(({ name: machine, checks }) =>
      lines(
        `\n${machine}: ${checks.running ? "checking now" : checks.checkedAt ? `checked ${ago(checks.checkedAt)}` : "not checked yet"}`,
        checks.error,
        ...checks.rows.map((row) =>
          lines(
            `  ${row.state === "ok" ? "ok" : row.state}: ${row.label}${row.detail ? `. ${row.detail}` : ""}`,
            row.state !== "ok" && row.fix && `    Fix: ${row.fix}`,
          ),
        ),
      ),
    ),
  );
}

export const projectActions = [
  action("projects set", {
    prepare: async (args, on): Promise<SetAsked> => {
      const { services, ctx } = on;
      const project = projectNamed(services, args.projectId);
      const runOn = machineArgs(ctx, args);
      const model = (typed: string): ModelChoice => {
        const choice = typedValue(ModelChoice, typed);
        if (choice === undefined) {
          throw new AppError("VALIDATION", `"${typed}" is no model. \`models list\` has the ones to choose from`);
        }
        return choice as ModelChoice;
      };
      const given: Values = {
        ...(args.name === undefined ? {} : { title: args.name }),
        ...(args.newRepository === undefined
          ? {}
          : { repository: services.projects.repositoryFor(project.id, args.newRepository) }),
        ...(runOn === undefined ? {} : { runOn }),
        ...(args.targetBranch === undefined ? {} : { targetBranch: args.targetBranch }),
        ...(args.reviewSkill === undefined
          ? {}
          : { reviewSkill: args.reviewSkill === null ? null : skillNamed(on, args.reviewSkill) }),
        ...(args.planSkill === undefined
          ? {}
          : { planSkill: args.planSkill === null ? null : skillNamed(on, args.planSkill) }),
        ...(args.reviewModel === undefined
          ? {}
          : { reviewModel: args.reviewModel === null ? null : model(args.reviewModel) }),
        ...(args.icon === undefined ? {} : { icon: args.icon === null ? null : { kind: "emoji", emoji: args.icon } }),
        ...(args.archive === undefined ? {} : { archived: args.archive }),
      };
      if (Object.keys(given).length === 0) throw new AppError("VALIDATION", "Say what to change");
      // With no machine of its own it runs on the only one there is, which is no change where it does already.
      if (given.runOn !== undefined) given.runOn = services.projects.runOnWith(project.id, given);
      const patch = Object.fromEntries(
        Object.entries(given).filter(([key, value]) => !same(value, valueOf(project, key as Key))),
      ) as Values;
      if (Object.keys(patch).length === 0) throw new AppError("CONFLICT", `${project.title} is set that way already`);
      // Said now and not after a yes. One in another repository is looked for once the project has that repository.
      if (patch.targetBranch && patch.repository === undefined) {
        await ctx.integrations.checkTargetBranch(project.id, patch.targetBranch);
      }
      const was = Object.fromEntries(Object.keys(patch).map((key) => [key, valueOf(project, key as Key)])) as Values;
      return { ...args, projectId: project.id, patch, was };
    },
    ask: (args, on) => {
      const { title } = on.services.projects.get(args.projectId);
      const moves = args.patch.repository !== undefined || args.patch.runOn !== undefined;
      return {
        title: args.patch.archived ? `Archive the project ${title}?` : `Change the project ${title}?`,
        body: [
          args.patch.archived && "It leaves the board with its tasks, and keeps everything.",
          moves && "This decides which code its tasks work on, or which machine runs them.",
        ]
          .filter(Boolean)
          .join(" "),
        ...changes(changesOf(on, args)),
        yes: args.patch.archived ? "Archive project" : "Change project",
      };
    },
    run: async (args, on) => {
      const { services, ctx } = on;
      const project = services.projects.get(args.projectId);
      const moved = (Object.keys(args.was) as Key[]).find((key) => !same(valueOf(project, key), args.was[key]));
      if (moved) {
        throw new AppError("CONFLICT", `${project.title} was changed since this was asked. Look again, and ask again`);
      }
      const { note = null, ...updated } = await ctx.integrations.updateProject(project.id, args.patch);
      // What is saved can be less than what was asked, such as a branch the new repository hasn't, or more.
      const did = (Object.keys(NAMES) as Key[])
        .map((key) => ({ key, before: valueOf(project, key), after: valueOf(updated, key) }))
        .filter(({ before, after }) => !same(before, after))
        .map(({ key, before, after }) => change(on, key, before, after));
      return { project: updated, changes: did, note };
    },
    did: ({ changes: did, note }) => {
      const { facts, texts } = changes(did);
      return {
        facts: [
          ...(did.length === 0 ? [{ label: "Changed", value: "nothing" }] : facts),
          ...(note ? [{ label: "Note", value: note }] : []),
        ],
        ...(texts ? { texts } : {}),
      };
    },
    text: ({ project, changes: did, note }) =>
      lines(
        did.length === 0 ? `${project.title} is as it was.` : `Changed ${project.title}:`,
        ...did.map((c) => `  ${c.label}: ${c.before} → ${c.after}`),
        note,
      ),
  }),

  action("projects order", {
    prepare: (args, { services }) => {
      const projects = args.projects.map((ref) => projectNamed(services, ref).id);
      if (new Set(projects).size < projects.length) throw new AppError("VALIDATION", "Name each project once");
      return { projects };
    },
    ask: ({ projects }, { services }) => {
      // An archived one is told of only when it is named.
      const all = services.projects
        .list({ includeArchived: true })
        .filter((p) => !p.archivedAt || projects.includes(p.id));
      const first = projects.map((id) => services.projects.get(id));
      const rest = all.filter((p) => !projects.includes(p.id));
      const titles = (some: readonly Project[]): string => some.map((p) => p.title).join(", ");
      return {
        title: "Put the projects in another order?",
        body: `${titles(first)} ${first.length === 1 ? "comes" : "come"} first, and the others follow as they were.`,
        ...changes([{ label: "Order", before: titles(all), after: titles([...first, ...rest]) }]),
        yes: "Change order",
      };
    },
    run: ({ projects }, { services }) => {
      services.projects.reorder(projects);
      return { projects: services.projects.list().map(({ id, title }) => ({ id, title })) };
    },
    text: ({ projects }) => `The order now: ${projects.map((p) => p.title).join(", ")}.`,
  }),

  action("projects delete", {
    prepare: (args, on): DeleteAsked => {
      const project = projectNamed(on.services, args.projectId);
      return { projectId: project.id, was: contents(on, project) };
    },
    ask: ({ projectId }, { services }) => {
      const { title } = services.projects.get(projectId);
      const tasks = services.tasks.summaries({ projectId, includeArchived: true });
      const open = tasks.filter((t) => t.status !== "done" && !t.archivedAt).length;
      const trashed = services.projects.allTaskIds(projectId).length - tasks.length;
      return {
        title: `Delete the project ${title} for good?`,
        body: "Its tasks go with it: their plans, links, notes and images. Archiving it instead keeps them.",
        facts: [
          {
            label: "Tasks",
            value: `${tasks.length}, ${open} of them open${trashed > 0 ? `, and ${trashed} in the trash` : ""}`,
          },
        ],
        yes: "Delete project",
      };
    },
    run: ({ projectId, was }, on) => {
      const { services } = on;
      const project = services.projects.get(projectId);
      const { id, title } = project;
      if (!same(contents(on, project), was)) {
        throw new AppError("CONFLICT", `${title} or its tasks changed since this was asked. Look again, and ask again`);
      }
      services.projects.delete(id);
      return { deleted: { id, title } };
    },
    text: ({ deleted }) => `Deleted ${deleted.title} and its tasks.`,
  }),

  action("projects branches", {
    run: async ({ projectId, search }, { services, ctx }) => {
      const project = projectNamed(services, projectId);
      const found = await ctx.integrations.targetBranches(project.id, search ?? "");
      return {
        project: { id: project.id, title: project.title },
        targetBranch: project.targetBranch ?? null,
        ...found,
      };
    },
    text: ({ project, targetBranch, defaultBranch, branches, more }) =>
      lines(
        `${project.title}'s tasks go into ${targetBranch ?? defaultBranch ?? "the default branch"}.`,
        ...branches.map((name) => `  ${name}${name === defaultBranch ? " (default)" : ""}`),
        branches.length === 0 && "No branch has that in its name.",
        more && "There are more. Look for one with `--search`.",
      ),
  }),

  action("projects checks show", {
    run: ({ projectId }, { services, ctx }) =>
      ctx.integrations.projectChecks.view(projectNamed(services, projectId).id),
    text: checksText,
  }),

  action("projects checks run", {
    run: ({ projectId }, { services, ctx }) => {
      const { id } = projectNamed(services, projectId);
      const started = ctx.integrations.projectChecks.runNow(id);
      return { ...ctx.integrations.projectChecks.view(id), started };
    },
    text: ({ started, ...view }, on) => {
      const running = started.filter((m) => m.why === null);
      return lines(
        running.length > 0
          ? `Checking on ${running.map((m) => m.name).join(", ")}. ${toType(on, `projects checks show ${view.projectId}`)} says how it went.`
          : "No check was started.",
        ...started.filter((m) => m.why !== null).map((m) => `Not on ${m.name}: ${m.why}.`),
        started.length === 0 &&
          (runnableChecks(view.checklist).length > 0
            ? "The project isn't set up on any machine."
            : checksText({ ...view, machines: [] }, on)),
      );
    },
  }),

  action("projects checks set", {
    prepare: (args, { services }): ChecksAsked => {
      const project = projectNamed(services, args.projectId);
      const was = checksOf(project);
      const ids = new Set(was.checks.map((c) => c.id));
      if (args.checks && (args.accept || args.remove)) {
        throw new AppError("VALIDATION", "Give the whole list, or say which checks to take or remove, not both");
      }
      const unknown = [...(args.accept ?? []), ...(args.remove ?? [])].find((id) => !ids.has(id));
      if (unknown) throw new AppError("NOT_FOUND", `${project.title} has no check ${unknown}`);
      const next: SetProjectChecklistInput = {
        // The first checks somebody gives a project are to run.
        enabled: args.switch ? args.switch === "on" : project.checklist ? was.enabled : true,
        checks:
          args.checks ??
          was.checks
            .filter((c) => !args.remove?.includes(c.id!))
            .map((c) => (args.accept?.includes(c.id!) ? { ...c, accepted: true } : c)),
      };
      if (same(next, was)) throw new AppError("CONFLICT", `${project.title}'s checks are set that way already`);
      return { ...args, projectId: project.id, next, was };
    },
    ask: ({ projectId, next, was }, { services }) => ({
      title: `Change what ${services.projects.get(projectId).title} is checked for?`,
      body: "Each check runs on every machine the project is set up on, and only asks a tool for its version or a setting.",
      facts: [],
      texts: [
        { label: "Checks", before: listText(was.enabled, was.checks), after: listText(next.enabled, next.checks) },
      ],
      yes: "Change checks",
    }),
    run: ({ projectId, next, was }, { services, ctx }) => {
      const project = services.projects.get(projectId);
      if (!same(checksOf(project), was)) {
        throw new AppError("CONFLICT", "The checks were changed since this was asked. Look again, and ask again");
      }
      services.projects.setChecklist(project.id, next);
      ctx.integrations.projectChecks.runNow(project.id);
      return ctx.integrations.projectChecks.view(project.id);
    },
    text: checksText,
  }),
];
