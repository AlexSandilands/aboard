import { createHash } from "node:crypto";
import {
  ANY_MACHINE,
  isPickedByBoard,
  listAllows,
  machineListOf,
  machineListPhrase,
  awaitsFirstYes,
  checkCustomDefinition,
  customAutomationKey,
  customBlockedReason,
  isOnMode,
  type AutomationApproval,
  type AutomationRequest,
  type CustomAutomation,
  type CustomDefinition,
  type DraftAutomationInput,
  type Project,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";
import type { CustomAutomationsService } from "./customAutomations.ts";
import type { NotificationsService } from "./notifications.ts";
import { currentRequester } from "./requester.ts";
import type { SailService } from "./sail.ts";
import type { SkillsService } from "./skills.ts";
import type { SettingsService } from "./types.ts";

// What agents ask for on a cloud board's custom automations, and the owner's yes to it
// (docs/features/cortex.md#automations-agents-write). Nothing an agent writes runs, or changes what runs, before that
// yes, which names the version that was read: the whole definition, where it runs and on which machines.

export interface AutomationRequestsService {
  /** Saves what an agent asks for: a new automation, off, or a change beside the one it is to. Tells the owner. */
  propose(
    input: DraftAutomationInput,
    filled?: {
      inputs?: Record<string, string>;
      slots?: Record<string, string[]>;
      /** Absent keeps what a correction's automation was asked for; none at all is every project, as for a new one. */
      projectIds?: string[];
      /** Absent leaves the automation's own choice. */
      machineId?: string | null;
    },
  ): AutomationRequest;
  /** What a yes to the automation would do now; null when nothing waits for one: it is on, and nobody asked for a change. */
  get(id: string): AutomationRequest | null;
  /**
   * The owner's yes, signed in or through their connector; anyone else gets NEEDS_APPROVAL. CONFLICT when `version`
   * isn't what it would do now, VALIDATION while something it needs is missing.
   */
  approve(id: string, version: string): CustomAutomation;
  /**
   * Names what the automation runs as it is now and on which machines, in one project or in every one of every board
   * here, as `version` does for what waits: a yes to switch it on, given to one version, is for no other.
   */
  runsAs(id: string, projectId?: string | null): string;
  /** Takes a proposed change away, and an automation nobody said yes to with it. */
  dismiss(id: string): void;
  /** Marks read what this board told the owner of requests answered since, on another board of the server. */
  settle(): void;
  /**
   * What the automation has to do with this board's own projects and epics, apart from a switch for every board's: "on"
   * in one, in "preview" in one, "asked" for in one, or nothing.
   */
  concerns(custom: CustomAutomation): "on" | "preview" | "asked" | null;
  /**
   * The machine `next` would run on in each of this board's own projects a switch counts for, by the project's id: with
   * `everywhere` those that haven't switched it off, else those that have it on themselves, or in an epic.
   */
  machinesFor(custom: CustomAutomation, next: CustomDefinition, everywhere: boolean): ProjectMachine[];
}

type ProjectMachine = [projectId: string, machineId: string | null];

const KEY_PREFIX = "automation_request:";
const notificationKey = (id: string): string => `${KEY_PREFIX}${id}:`;

/** Why the connector can't take the yes to one that brings a skill. */
export const skillOnPage = (skill: string): string =>
  `It brings the skill "${skill}", which goes to every one of the user's machines, so the user says yes to it on its page on the board, where the skill's text is shown`;

/** Why no yes switches on one that is off and that nobody asked for: only its page has where it is to run. */
const SWITCHED_OFF = "It is off: switch it on in Settings → Automations, where its projects are picked";

const definitionOf = ({ name, trigger, filters, action }: CustomDefinition): CustomDefinition => ({
  name,
  trigger,
  filters,
  action,
});

export function createAutomationRequestsService(
  core: Core,
  deps: {
    inCloud: boolean;
    customAutomations: CustomAutomationsService;
    sail: SailService;
    settings: SettingsService;
    notifications: NotificationsService;
    skills: Pick<SkillsService, "keepFromAutomation" | "offReason" | "offReasonKept">;
    /** The other boards here that run: the automations are theirs too (ADR 0050), their projects aren't in this one. */
    others?: () => Array<{ name: string; requests: Pick<AutomationRequestsService, "concerns" | "machinesFor"> }>;
  },
): AutomationRequestsService {
  const { repos } = core;
  const { customAutomations, sail } = deps;

  /** Whether the project is here and not archived: Sail runs nothing in one that is. */
  const isOpen = (projectId: string): boolean => repos.projects.get(projectId)?.archivedAt === null;

  /** The epics the automation's switches count for, by id: one archived, or any for a schedule, has no say. */
  const epicsFor = ({ trigger }: Pick<CustomDefinition, "trigger">, ids: readonly (string | null)[]) =>
    trigger.kind === "schedule"
      ? []
      : ids.flatMap((id) => {
          const epic = id === null ? undefined : repos.tasks.get(id);
          return epic?.kind === "epic" && epic.archivedAt === null && isOpen(epic.projectId) ? [epic] : [];
        });

  const concerns: AutomationRequestsService["concerns"] = (custom) => {
    const own = sail.ownOn().get(customAutomationKey(custom.id));
    if (own) return own.preview ? "preview" : "on";
    const asked = awaitsFirstYes(custom) && custom.proposal!.projectIds.some((id) => repos.projects.get(id));
    return asked ? "asked" : null;
  };

  /**
   * Where a yes would switch it on: everywhere (null), or in these projects and epics. That is where it was asked for or
   * is in Preview. One that is off was switched off, and where it goes back on is the user's to pick on its page: nowhere
   * here, never everywhere instead.
   */
  const scopeOf = (custom: CustomAutomation): { projectIds: string[]; epicIds: string[] } | null => {
    const known = (ids: readonly (string | null)[]) => ids.filter((id): id is string => !!id && isOpen(id));
    if (custom.proposal && custom.proposal.definition === null) {
      const { projectIds } = custom.proposal;
      return projectIds.length === 0 ? null : { projectIds: known(projectIds), epicIds: [] };
    }
    const key = customAutomationKey(custom.id);
    const previewed = repos.sailSettings.all().filter((s) => s.automation === key && s.mode === "preview");
    if (previewed.some((s) => s.scopeKind === "board")) return null;
    const ids = (kind: "project" | "epic") => previewed.filter((s) => s.scopeKind === kind).map((s) => s.scopeId);
    return { projectIds: known(ids("project")), epicIds: epicsFor(custom, ids("epic")).map((epic) => epic.id) };
  };

  /** The machine its work in the project would run on; with a change, the one that comes with it. */
  const machineIn = (
    custom: CustomAutomation,
    next: CustomDefinition,
    project: Project,
  ): { id: string; name: string; leftOut?: boolean } | null => {
    const asked = custom.proposal?.machineId;
    const picked = asked === undefined ? (custom.machineId ?? null) : asked;
    const own = next.trigger.kind === "schedule" ? picked : null;
    const ownList = machineListOf(own);
    // A folder on a machine is worked on there or, where a list leaves that machine out, not at all (workPlaces.ts).
    if (project.onMachine) {
      const machine = repos.fleet.get(project.onMachine.machineId);
      if (!machine) return null;
      return { id: machine.id, name: machine.name, ...(listAllows(ownList, machine.id) ? {} : { leftOut: true }) };
    }
    // Any machine reads "on any machine": each run picks its own (ADR 0044).
    const names = new Map([...repos.fleet.all().map((m) => [m.id, m.name] as const), [ANY_MACHINE, "any machine"]]);
    if (ownList) return { id: own!, name: machineListPhrase(ownList, repos.fleet.all()) };
    if (own && names.has(own)) return { id: own, name: names.get(own)! };
    // Without a pick it is the project's, which is also where a task with no machine of its own goes.
    const runOn = project.runOn;
    const list = machineListOf(runOn);
    if (list) return { id: runOn!, name: machineListPhrase(list, repos.fleet.all()) };
    return runOn && names.has(runOn) ? { id: runOn, name: names.get(runOn)! } : null;
  };

  const machinesFor: AutomationRequestsService["machinesFor"] = (custom, next, everywhere) => {
    const key = customAutomationKey(custom.id);
    const own = repos.sailSettings.all().filter((s) => s.automation === key && s.scopeKind !== "board");
    const isOn = (s: (typeof own)[number]) => s.mode === "on" || s.mode === "preview";
    const inProjects = own.filter((s) => s.scopeKind === "project");
    const off = new Set(inProjects.filter((s) => s.mode === "off").map((s) => s.scopeId));
    const on = new Set([
      ...inProjects.filter(isOn).map((s) => s.scopeId),
      // On in an epic of a project that is off, it runs on that epic's tasks.
      ...epicsFor(
        next,
        own.filter((s) => s.scopeKind === "epic" && isOn(s)).map((s) => s.scopeId),
      ).map((epic) => epic.projectId),
    ]);
    return repos.projects
      .list()
      .filter((p) => on.has(p.id) || (everywhere && !off.has(p.id)))
      .map((p) => [p.id, machineIn(custom, next, p)?.id ?? null]);
  };

  /** In one order, whatever the order of the boards and their projects. */
  const inOrder = (machines: readonly ProjectMachine[]): ProjectMachine[] =>
    machines.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const requestOf = (custom: CustomAutomation): AutomationRequest | null => {
    const key = customAutomationKey(custom.id);
    const rows = repos.sailSettings
      .all()
      .filter((s) => s.automation === key)
      .sort((a, b) => `${a.scopeKind}${a.scopeId}`.localeCompare(`${b.scopeKind}${b.scopeId}`));
    const proposal = custom.proposal ?? null;
    const change = proposal?.definition ?? null;
    // By `ownOn`, as every other place that says whether it is on: an archived project's switch is on and runs nothing.
    const everyBoards = rows.find((s) => s.scopeKind === "board")?.mode;
    const own = sail.ownOn().get(key);
    const on = everyBoards === "on" || own?.preview === false;
    const others = (deps.others?.() ?? []).map(({ name, requests }) => ({
      name,
      requests,
      has: requests.concerns(custom),
    }));
    const here = concerns(custom);
    // On in another board's projects alone, a yes is still to give here for what this board's own have in Preview.
    if (!change && (on || (here === null && others.some((o) => o.has === "on")))) return null;
    const current = definitionOf(custom);
    const next = change ? definitionOf(change) : current;

    // A yes is given where its projects are shown. What is in Preview everywhere is every board's alike.
    const elsewhere =
      change || everyBoards === "preview" || here !== null
        ? undefined
        : others.find((o) => o.has === "asked" || o.has === "preview");

    const all = repos.projects.list();
    const chosen = change ? null : elsewhere ? { projectIds: [], epicIds: [] } : scopeOf(custom);
    const lost = chosen !== null && chosen.projectIds.length === 0 && chosen.epicIds.length === 0;
    const everywhere = change ? everyBoards !== undefined && isOnMode(everyBoards) : chosen === null;
    const off = new Set(rows.filter((s) => s.scopeKind === "project" && s.mode === "off").map((s) => s.scopeId));
    const enabled = new Set(
      rows
        .filter((s) => s.scopeKind === "project" && (change ? s.mode === "on" || s.mode === "preview" : false))
        .map((s) => s.scopeId),
    );
    const whole = new Set(
      all
        .filter((p) => chosen?.projectIds.includes(p.id) || enabled.has(p.id) || (everywhere && !off.has(p.id)))
        .map((p) => p.id),
    );
    // On in an epic of a project that is off, it runs on that epic's tasks: a yes is asked for there too.
    const inEpics = epicsFor(
      next,
      change
        ? rows.filter((s) => s.scopeKind === "epic" && (s.mode === "on" || s.mode === "preview")).map((s) => s.scopeId)
        : (chosen?.epicIds ?? []),
    );
    const epicsOf = (projectId: string) =>
      whole.has(projectId) ? [] : inEpics.filter((epic) => epic.projectId === projectId).map((epic) => epic.title);
    const projects = all.filter((p) => whole.has(p.id) || epicsOf(p.id).length > 0);

    const running = others.filter((o) => o.has === "on" || o.has === "preview");
    const live = change !== null && (everywhere || own !== undefined || running.length > 0);
    const switches = !change || live;
    const blocked = switches
      ? (customBlockedReason(next.action) ??
        (next.action.kind !== "agent"
          ? null
          : proposal?.skill
            ? deps.skills.offReasonKept(proposal.skill, custom.id)
            : deps.skills.offReason(next.action.skill)))
      : null;
    // Switched on again, it would run with a value that isn't that project's, or none. An edit clears it, and so does the
    // switch on its page, which the reason is shown beside.
    const unsettled =
      !change && custom.offBecause
        ? `An update changed what it runs with. Look at it on its page on the board, and save it there once it is right: ${custom.offBecause.replace(/\.$/, "")}`
        : null;
    const refusal = elsewhere
      ? `It is for projects of the board "${elsewhere.name}": say yes to it there`
      : lost && proposal
        ? "The projects it was asked for are archived or gone"
        : (proposal?.blocked ?? unsettled ?? (lost ? SWITCHED_OFF : null) ?? checkCustomDefinition(next) ?? blocked);
    const where = projects.map((p) => {
      const machine = machineIn(custom, next, p);
      const epics = epicsOf(p.id);
      return {
        id: p.id,
        title: p.title,
        machineId: machine?.id ?? null,
        machineName: machine?.name ?? null,
        ...(p.repository === null && !p.onMachine ? { noRepository: true } : {}),
        ...(machine?.leftOut ? { leftOut: true } : {}),
        ...(epics.length > 0 ? { epics } : {}),
      };
    });
    const affected = everywhere ? others : change ? running : [];
    const boards = affected.map((o) => o.name);
    const version = createHash("sha256")
      .update(
        JSON.stringify([
          current,
          next,
          proposal,
          custom.machineId ?? null,
          rows.map((s) => [s.scopeKind, s.scopeId, s.mode, s.config]),
          everywhere,
          where.map((p) => [p.id, p.machineId, p.epics ?? null]),
          boards,
          // The yes counts on those boards too, so it is for the machines there as well.
          inOrder(affected.flatMap((o) => o.requests.machinesFor(custom, next, everywhere))),
        ]),
      )
      .digest("base64url");
    return {
      automationId: custom.id,
      kind: change ? "change" : "switch_on",
      version,
      current,
      next,
      everywhere,
      projects: where,
      boards,
      live,
      refusal,
      note: proposal?.note ?? "",
      skill: proposal?.skill ?? null,
      by: proposal?.by ?? null,
      at: proposal?.at ?? null,
    };
  };

  return {
    concerns,
    machinesFor,

    propose(input, { inputs = {}, slots = {}, projectIds, machineId } = {}) {
      const by = currentRequester() ?? { kind: "board" as const, id: null, name: null };
      return core.write(() => {
        const custom = customAutomations.propose(
          input,
          { inputs, slots },
          {
            by,
            ...(projectIds === undefined ? {} : { projectIds }),
            ...(machineId === undefined ? {} : { machineId }),
          },
        );
        const proposal = custom.proposal!;
        // The newest is the one that waits.
        deps.notifications.resolve({ keyPrefix: notificationKey(custom.id) });
        const who = by.name ?? "An agent";
        deps.notifications.notify({
          kind: "automation_draft",
          title: proposal.definition ? `Change proposed to ${custom.name}` : `Automation written: ${custom.name}`,
          body: proposal.definition
            ? `${who} asks to change it. It goes on as it is until you say yes.`
            : `${who} wrote it. It is off until you say yes.`,
          dedupeKey: `${notificationKey(custom.id)}${core.now().getTime()}`,
        });
        return requestOf(custom)!;
      });
    },

    get: (id) => requestOf(customAutomations.get(id)),

    runsAs(id, projectId = null) {
      const custom = { ...customAutomations.get(id), proposal: null };
      const definition = definitionOf(custom);
      const project = projectId === null ? null : repos.projects.get(projectId);
      // A switch for every project is one for those of every board here.
      const machines: ProjectMachine[] = project
        ? [[project.id, machineIn(custom, definition, project)?.id ?? null]]
        : inOrder(
            [{ machinesFor }, ...(deps.others?.() ?? []).map((o) => o.requests)].flatMap((board) =>
              board.machinesFor(custom, definition, true),
            ),
          );
      return createHash("sha256")
        .update(JSON.stringify([definition, custom.machineId ?? null, custom.offBecause ?? null, machines]))
        .digest("base64url");
    },

    approve(id, version) {
      const by = currentRequester();
      if (deps.inCloud && by?.kind !== "owner" && by?.kind !== "connector") {
        throw new AppError(
          "NEEDS_APPROVAL",
          "Only the user says yes to an automation, signed in on the board or through their connector. Ask them to",
        );
      }
      return core.write(() => {
        const custom = customAutomations.get(id);
        const request = requestOf(custom);
        if (!request) throw new AppError("CONFLICT", `"${custom.name}" is on already, and no change to it is waiting`);
        if (request.version !== version) {
          throw new AppError(
            "CONFLICT",
            `"${custom.name}" changed since it was read, so nothing was switched on or changed. Read it again` +
              (by?.kind === "connector" ? ", and ask the user again." : "."),
          );
        }
        if (request.refusal) throw new AppError("VALIDATION", request.refusal);
        // A skill goes into every machine's agent apps, where every later session reads it: its text is read on the
        // review page, by the owner, not heard from an app (cortex.md#automations-agents-write).
        if (request.skill && by?.kind === "connector")
          throw new AppError("NEEDS_APPROVAL", skillOnPage(request.skill.name));
        const change = request.kind === "change";
        const approval: AutomationApproval = {
          how: by?.kind === "connector" ? "spoken" : "page",
          by: by ?? { kind: "owner", id: null, name: null },
          at: core.now().toISOString(),
          change,
        };
        const asked = custom.proposal?.machineId;
        customAutomations.setProposal(id, { proposal: null, approval });
        // The skill the file brought is kept now, and the action names it as kept (another skill may have its name).
        const kept = request.skill ? deps.skills.keepFromAutomation(request.skill, id) : null;
        const usingKept = <D extends Pick<CustomDefinition, "action">>(def: D): D =>
          kept && def.action.kind === "agent" ? { ...def, action: { ...def.action, skill: kept.name } } : def;
        if (!change && kept) customAutomations.update(id, usingKept(definitionOf(custom)), { notTheirs: true });
        if (change) {
          // The pin goes first when it goes: an automation set off by tasks has none.
          const pins = request.next.trigger.kind === "schedule";
          if (!pins && custom.machineId) customAutomations.setMachine(id, null);
          customAutomations.update(id, usingKept(request.next), { notTheirs: true });
          // One removed since it was asked for leaves it to each project's machine, as `machineIn` showed.
          if (pins && asked !== undefined) {
            const stands = isPickedByBoard(asked) || (asked !== null && repos.fleet.get(asked) !== null);
            customAutomations.setMachine(id, stands ? asked : null, { checked: true });
          }
        } else {
          const key = customAutomationKey(id);
          const scope = scopeOf(custom);
          if (scope === null) sail.setScope("board", null, key, { mode: "on" });
          for (const projectId of scope?.projectIds ?? []) sail.setScope("project", projectId, key, { mode: "on" });
          for (const epicId of scope?.epicIds ?? []) {
            sail.setScope("epic", epicId, key, { mode: "on" }, repos.tasks.get(epicId)!.projectId);
          }
        }
        deps.notifications.resolve({ keyPrefix: notificationKey(id) });
        return customAutomations.get(id);
      });
    },

    dismiss(id) {
      core.write(() => {
        const custom = customAutomations.get(id);
        if (awaitsFirstYes(custom)) customAutomations.delete(id);
        else if (custom.proposal) customAutomations.setProposal(id, { proposal: null });
        deps.notifications.resolve({ keyPrefix: notificationKey(id) });
      });
    },

    settle() {
      const waiting = new Set(repos.sailCustom.all().flatMap((c) => (c.proposal ? [c.id] : [])));
      const answered = new Set(
        repos.notifications.unreadKeys(KEY_PREFIX).flatMap((key) => {
          const id = key.slice(KEY_PREFIX.length).split(":")[0]!;
          return waiting.has(id) ? [] : [id];
        }),
      );
      for (const id of answered) deps.notifications.resolve({ keyPrefix: notificationKey(id) });
    },
  };
}
