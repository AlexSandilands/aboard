import { createHash } from "node:crypto";
import {
  ANY_MACHINE,
  awaitsFirstYes,
  customAutomationId,
  customAutomationKey,
  customBlockedReason,
  effectiveVariables,
  isOnMode,
  missingVariables,
  type AutomationApproval,
  type AutomationRequest,
  type CustomAutomation,
  type CustomDefinition,
  type DraftAutomationInput,
  type Project,
  type SailOnMode,
  type SailSetting,
} from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Core } from "./core.ts";
import type { CustomAutomationsService } from "./customAutomations.ts";
import type { NotificationsService } from "./notifications.ts";
import { currentRequester } from "./requester.ts";
import type { SailService } from "./sail.ts";
import { SAIL_LAST_PLACES_KEY } from "./sailKeys.ts";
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
  /** Takes a proposed change away, and an automation nobody said yes to with it. */
  dismiss(id: string): void;
  /** Marks read what this board told the owner of requests answered since, on another board of the server. */
  settle(): void;
  /**
   * What the automation has to do with this board's own projects and epics, apart from a switch for every board's: "on"
   * in one, in "preview" in one, "asked" for in one or last on there (what a yes would go back to, archived since or
   * not), or nothing.
   */
  concerns(custom: CustomAutomation): "on" | "preview" | "asked" | null;
  /**
   * Notes for every board the projects and epics of this one an automation was last on in, when it wasn't on for every
   * project. One deleted, or this board archived, takes its switch along, and all that is left to go back to would be
   * where it was on, or only previewed, before that. Run inside each write, before a later one can take the switch away.
   */
  notePlaces(): void;
}

/** Where an automation was last on when not for every project: projects and epics of any board, by id, gone or not. */
interface LastPlaces {
  /** On when it was really on in them, if only at first; Preview when it was never more. */
  mode: SailOnMode;
  places: string[];
}

const KEY_PREFIX = "automation_request:";
/** Really on before counts over only previewed before: a new one starts in Preview, so it has been that somewhere. */
const ON_MODES: readonly SailOnMode[] = ["on", "preview"];
const notificationKey = (id: string): string => `${KEY_PREFIX}${id}:`;

/** Why the connector can't take the yes to one that brings a skill. */
export const skillOnPage = (skill: string): string =>
  `It brings the skill "${skill}", which goes to every one of the user's machines, so the user says yes to it on its page on the board, where the skill's text is shown`;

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
    skills: Pick<SkillsService, "keepFromAutomation">;
    /** The other boards here that run: the automations are theirs too (ADR 0050), their projects aren't in this one. */
    others?: () => Array<{ name: string; requests: Pick<AutomationRequestsService, "concerns"> }>;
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

  /** Whether the switch has a say: not one of an archived project or epic, nor an epic's for a schedule. */
  const counts = (custom: CustomAutomation, row: SailSetting): boolean =>
    row.scopeKind === "board" ||
    (row.scopeKind === "project" ? isOpen(row.scopeId!) : epicsFor(custom, [row.scopeId]).length > 0);

  /** When the switch went off or, for one still on, stopped counting as its project or epic was archived or deleted. */
  const wentOffAt = (custom: CustomAutomation, row: SailSetting): string => {
    // Not when the row last changed: an edit of its settings leaves the switch as it was.
    if (!isOnMode(row.mode)) return row.lastOnAt ?? row.updatedAt;
    // After any time.
    if (counts(custom, row)) return "~";
    const epic = row.scopeKind === "epic" ? repos.tasks.getAny(row.scopeId!) : null;
    const project = repos.projects.get(epic?.projectId ?? row.scopeId!);
    const ended = [epic?.archivedAt, epic?.deletedAt, project?.archivedAt].flatMap((at) => at ?? []).sort();
    // Nothing dates a trigger that became a schedule, which an epic's switch has no say in: it was on when written.
    return ended[0] ?? row.updatedAt;
  };

  /**
   * Of switches that have all been on, the ones it was last on by. A row remembers that for good, so one that went off
   * before or with the switch above it only says what came earlier: on in one project, then everywhere, then off was
   * last on everywhere. One that went off after the switch above it was on by itself since.
   */
  const lastOnBy = (custom: CustomAutomation, rows: readonly SailSetting[]): SailSetting[] => {
    const wentOff = new Map(rows.map((row) => [row, wentOffAt(custom, row)] as const));
    const isLater = (row: SailSetting, than: SailSetting): boolean => wentOff.get(row)! > wentOff.get(than)!;
    const isAbove = (above: SailSetting, row: SailSetting): boolean =>
      above.scopeKind === "board"
        ? row.scopeKind !== "board"
        : above.scopeKind === "project" &&
          row.scopeKind === "epic" &&
          repos.tasks.get(row.scopeId ?? "")?.projectId === above.scopeId;
    return rows.filter((row) =>
      rows.every(
        (other) => !(isAbove(other, row) && !isLater(row, other)) && !(isAbove(row, other) && isLater(other, row)),
      ),
    );
  };

  const lastOnIn = (custom: CustomAutomation, rows: readonly SailSetting[], mode: SailOnMode): SailSetting[] =>
    lastOnBy(
      custom,
      rows.filter((s) => s.lastOnMode === mode),
    );

  /** What `notePlaces` keeps, by key; nothing for one last on for every project, or never on. */
  const lastPlaces = (): Record<string, LastPlaces> =>
    (repos.settings.get(SAIL_LAST_PLACES_KEY) as Record<string, LastPlaces> | undefined) ?? {};

  /**
   * The switches one that was on before goes back to, as far as this board can tell: every board's, or some of its own.
   * None when it was last on where this board can't see: in a project deleted since, or in another board's.
   */
  const backTo = (custom: CustomAutomation): SailSetting[] => {
    const key = customAutomationKey(custom.id);
    const rows = repos.sailSettings.all().filter((s) => s.automation === key);
    const everyBoards = rows.filter((s) => s.scopeKind === "board" && s.mode === "preview");
    const previewed = rows.filter((s) => s.scopeKind !== "board" && s.mode === "preview" && counts(custom, s));
    const last = lastPlaces()[key];
    const candidates = last ? rows.filter((s) => last.places.includes(s.scopeId ?? "")) : rows;
    const before = ON_MODES.map((mode) => lastOnIn(custom, candidates, mode));
    return [everyBoards, previewed, ...before].find((found) => found.length > 0) ?? [];
  };

  const notePlaces: AutomationRequestsService["notePlaces"] = () => {
    const rows = repos.sailSettings.all().filter((s) => customAutomationId(s.automation) !== null);
    if (rows.length === 0) return;
    const noted = new Map(Object.entries(lastPlaces()));
    let changed = false;
    for (const key of new Set(rows.map((s) => s.automation))) {
      const its = rows.filter((s) => s.automation === key);
      const everyBoards = its.find((s) => s.scopeKind === "board")?.mode;
      if (everyBoards === "on" || (everyBoards === "preview" && noted.get(key)?.mode === "preview")) {
        changed = noted.delete(key) || changed;
      }
      if (everyBoards === "on") continue;
      const was = noted.get(key);
      const isNews = ({ scopeKind, scopeId, lastOnMode }: SailSetting): boolean =>
        scopeKind !== "board" &&
        lastOnMode !== null &&
        !(was?.mode === "on" && lastOnMode === "preview") &&
        !(was?.mode === lastOnMode && was.places.includes(scopeId!));
      // This is read in every write, so it looks up no more than those it may have to note.
      if (!its.some(isNews)) continue;
      const custom = repos.sailCustom.get(customAutomationId(key)!);
      if (!custom) continue;
      const last = ON_MODES.map((mode) => ({ mode, by: lastOnIn(custom, its, mode) })).find(({ by }) => by.length > 0);
      if (!last || last.by.some((s) => s.scopeKind === "board") || !last.by.some(isNews)) continue;
      // Beside those of the other boards. Really on somewhere, where it was only previewed before doesn't count any more.
      const places = new Set([...(was?.mode === last.mode ? was.places : []), ...last.by.map((s) => s.scopeId!)]);
      noted.set(key, { mode: last.mode, places: [...places] });
      changed = true;
    }
    if (!changed) return;
    const kept = [...noted].filter(([key]) => repos.sailCustom.get(customAutomationId(key)!));
    core.write((fx) => {
      repos.settings.set(SAIL_LAST_PLACES_KEY, Object.fromEntries(kept));
      fx.sail();
    });
  };

  const concerns: AutomationRequestsService["concerns"] = (custom) => {
    const own = sail.ownOn().get(customAutomationKey(custom.id));
    if (own) return own.preview ? "preview" : "on";
    const asked = awaitsFirstYes(custom)
      ? custom.proposal!.projectIds.some((id) => repos.projects.get(id))
      : backTo(custom).some((s) => s.scopeKind !== "board");
    return asked ? "asked" : null;
  };

  /**
   * Where a yes would switch it on: everywhere (null), or in these projects and epics. One that was on before goes back
   * where it was, and none left of either is nowhere, never everywhere instead.
   */
  const scopeOf = (custom: CustomAutomation): { projectIds: string[]; epicIds: string[] } | null => {
    const known = (ids: readonly (string | null)[]) => ids.filter((id): id is string => !!id && isOpen(id));
    if (custom.proposal && custom.proposal.definition === null) {
      const { projectIds } = custom.proposal;
      return projectIds.length === 0 ? null : { projectIds: known(projectIds), epicIds: [] };
    }
    const were = backTo(custom);
    if (were.some((s) => s.scopeKind === "board")) return null;
    const ids = (kind: "project" | "epic") => were.filter((s) => s.scopeKind === kind).map((s) => s.scopeId);
    return { projectIds: known(ids("project")), epicIds: epicsFor(custom, ids("epic")).map((epic) => epic.id) };
  };

  /** The machine its work in the project would run on; with a change, the one that comes with it. */
  const machineIn = (custom: CustomAutomation, next: CustomDefinition, project: Project) => {
    const asked = custom.proposal?.machineId;
    const picked = asked === undefined ? (custom.machineId ?? null) : asked;
    // Any machine reads "on any machine": each run picks its own (ADR 0044).
    const names = new Map([...repos.fleet.all().map((m) => [m.id, m.name] as const), [ANY_MACHINE, "any machine"]]);
    if (next.trigger.kind === "schedule" && picked && names.has(picked))
      return { id: picked, name: names.get(picked)! };
    // Without a pick it is the project's, which is also where a task with no machine of its own goes.
    const runOn = project.runOn;
    return runOn && names.has(runOn) ? { id: runOn, name: names.get(runOn)! } : null;
  };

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
    const others = (deps.others?.() ?? []).map(({ name, requests }) => ({ name, has: requests.concerns(custom) }));
    const here = concerns(custom);
    // On in another board's projects, what this board's own go back to is still for a yes given here.
    if (!change && (on || (here === null && others.some((o) => o.has === "on")))) return null;
    const current = definitionOf(custom);
    const next = change ? definitionOf(change) : current;

    // A yes is given where its projects are shown. What is in Preview everywhere, or was last on there, is every board's
    // alike.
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

    const board = deps.settings.get().automationVariables;
    const lacking = projects.filter((p) => missingVariables(next.action, effectiveVariables(board, p)).length > 0);
    const running = others.filter((o) => o.has === "on" || o.has === "preview");
    const live = change !== null && (everywhere || own !== undefined || running.length > 0);
    const switches = !change || live;
    const blocked = switches ? customBlockedReason(next.action) : null;
    const unset = [
      ...new Set(lacking.flatMap((p) => missingVariables(next.action, effectiveVariables(board, p)))),
    ].join(", ");
    const refusal = elsewhere
      ? `It is for projects of the board "${elsewhere.name}": say yes to it there`
      : lost
        ? proposal
          ? "The projects it was asked for are archived or gone"
          : "Where it was on is archived or gone: switch it on where you want it in Settings → Automations"
        : blocked
          ? blocked
          : switches && lacking.length > 0 && (!everywhere || lacking.length === projects.length)
            ? `It reads variables with no value (${unset}) in ${lacking.map((p) => p.title).join(", ")}: set them in Settings → Agent controls first`
            : null;
    const where = projects.map((p) => {
      const machine = machineIn(custom, next, p);
      const epics = epicsOf(p.id);
      return {
        id: p.id,
        title: p.title,
        machineId: machine?.id ?? null,
        machineName: machine?.name ?? null,
        ...(p.repository === null ? { noRepository: true } : {}),
        ...(epics.length > 0 ? { epics } : {}),
      };
    });
    const boards = (everywhere ? others : change ? running : []).map((o) => o.name);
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
          lacking.map((p) => p.id),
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
      skips: lacking.map((p) => p.title),
      note: proposal?.note ?? "",
      skill: proposal?.skill ?? null,
      by: proposal?.by ?? null,
      at: proposal?.at ?? null,
    };
  };

  return {
    concerns,
    notePlaces,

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
        if (!change && kept) customAutomations.update(id, usingKept(definitionOf(custom)));
        if (change) {
          // The pin goes first when it goes: an automation set off by tasks has none.
          const pins = request.next.trigger.kind === "schedule";
          if (!pins && custom.machineId) customAutomations.setMachine(id, null);
          customAutomations.update(id, usingKept(request.next));
          // One removed since it was asked for leaves it to each project's machine, as `machineIn` showed.
          if (pins && asked !== undefined)
            customAutomations.setMachine(id, asked && repos.fleet.get(asked) ? asked : null);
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
