import { randomUUID } from "node:crypto";
import {
  ANY_MACHINE,
  awaitsFirstYes,
  actionScripts,
  AUTOMATION_DRAFT_TTL_DAYS,
  AUTOMATION_DRAFTS_MAX,
  ApplyAutomationDraftInput,
  bundleToDefinition,
  checkAutomationDraft,
  DraftAutomationInput,
  checkCustomDefinition,
  CUSTOM_NAME_MAX,
  ImportAutomationInput,
  parseAutomationBundle,
  customAutomationId,
  customAutomationKey,
  epicArmKey,
  CreateCustomAutomationInput,
  normalizeLabels,
  TaskStatus,
  UpdateCustomAutomationInput,
  type AutomationApproval,
  type AutomationBundle,
  type AutomationDraft,
  type AutomationProposal,
  type AutomationVariable,
  variableHasValue,
  variablesNamedBy,
  type CustomAutomation,
  type CustomDefinition,
  type ImportedAutomation,
  type TaskSummary,
  type TestScriptInput,
  type TestScriptResult,
} from "@repo/contracts";
import { nowIso } from "../db/database.ts";
import { AppError, notFound } from "../errors.ts";
import type { RepoUrls } from "../integrations/gitRemote.ts";
import type { RunScript } from "../integrations/scriptRunner.ts";
import type { Core } from "./core.ts";
import type { NotificationsService } from "./notifications.ts";
import type { SkillsService } from "./skills.ts";
import { createTestScript } from "./testScript.ts";

/**
 * The automations the user defines (docs/features/sail.md#custom-automations). Each is a catalogue entry
 * `custom:<id>`; its switches are ordinary Sail settings. Edited over REST only; over MCP an agent can only
 * draft one, which the user imports.
 */
export interface CustomAutomationsService {
  /** Oldest first. */
  list(): CustomAutomation[];
  get(id: string): CustomAutomation;
  /**
   * Saves it in Preview, everywhere or only in `projectIds`. Throws VALIDATION for a definition that can't run,
   * NOT_FOUND for an unknown project, CONFLICT for a name taken.
   */
  create(input: CreateCustomAutomationInput): CustomAutomation;
  /**
   * Saves an automation from a shared file, in Preview like any new one: its inputs and slots filled in as given,
   * only in `projectIds` when there are any, under a free name ("Name (2)" when taken). The skill in the file is kept in
   * the board's skills only when the importer asked for it, and the automation names the name it got. Throws VALIDATION
   * for a file that isn't one, is from a newer version or doesn't make a definition that can run.
   */
  importBundle(input: ImportAutomationInput): ImportedAutomation;
  /**
   * Keeps an automation an agent drafted for the user to review and import (docs/features/sail.md#drafts). Saves
   * no automation: only the user's import does. Throws VALIDATION listing every problem, so the agent can fix them all.
   */
  draft(input: DraftAutomationInput, createdBy: string): AutomationDraft;
  /** The drafts waiting, newest first; expired ones are left out. */
  drafts(): AutomationDraft[];
  /** Throws NOT_FOUND once it has expired or was imported or dismissed. */
  getDraft(id: string): AutomationDraft;
  dismissDraft(id: string): void;
  /**
   * Applies a draft that replaces a custom automation: the automation takes the draft's definition in place, keeping
   * its id, switches and run history. Inputs and slots keep their current values unless given. Deletes
   * the draft. Throws VALIDATION for a draft that makes a new automation or changes a script not confirmed, NOT_FOUND
   * when the draft or its automation is gone.
   */
  applyDraft(id: string, input: ApplyAutomationDraftInput): ImportedAutomation;
  /**
   * On a cloud board: what an agent's file makes (docs/features/cortex.md#automations-agents-write). A new automation is
   * saved with no switch set, so it is off, and waits for the owner's yes; a change is kept beside the automation it is
   * to, over any waiting before it. Throws as `draft` does.
   */
  propose(
    input: DraftAutomationInput,
    filled: { inputs: Record<string, string>; slots: Record<string, string[]> },
    asked: Omit<AutomationProposal, "definition" | "note" | "skill" | "at" | "projectIds"> & { projectIds?: string[] },
  ): CustomAutomation;
  /** Takes what waits away, or records the yes that took it; nothing else of the automation changes. */
  setProposal(id: string, patch: { proposal: null; approval?: AutomationApproval }): CustomAutomation;
  /** A changed trigger or filters arm it again, so events before the change don't fire. */
  update(id: string, input: UpdateCustomAutomationInput): CustomAutomation;
  /** Its switches go with it; its runs stay as history. */
  delete(id: string): void;
  /**
   * Pins a scheduled automation to a connected machine, whose Sail then runs it there (null: the board). Throws
   * VALIDATION for one without a schedule (a task's automation runs where the task is), NOT_FOUND for an unknown
   * machine.
   */
  setMachine(id: string, machineId: string | null): CustomAutomation;
  /**
   * Runs a draft script once, now, in a project's folder (it really executes: nothing about it is a dry run) and says
   * what it did. Nothing is saved. Throws NOT_FOUND for an unknown project or task, VALIDATION for a project with no
   * folder, CONFLICT while another test is running.
   */
  testScript(input: TestScriptInput): Promise<TestScriptResult>;
  /**
   * Ignores events before now in these scopes (project ids, or `epicArmKey(epicId)`): the automation was just
   * switched on there, or Sail resumed. Other scopes keep events they haven't acted on yet (held for quiet hours
   * or a cap).
   */
  rearm(id: string, scopeKeys: readonly string[]): void;
  /**
   * Variables changed: each automation that names one starts afresh in the projects (and their epics with an arming
   * of their own) that lacked one of its variables before and have them all now, so what happened while a value was
   * missing doesn't all fire at once. `before` and `after` are each project's effective variables.
   */
  rearmWhereFilled(
    before: ReadonlyMap<string, Record<string, string>>,
    after: ReadonlyMap<string, Record<string, string>>,
  ): void;
  /**
   * These epics now have a setting of their own, so their tasks no longer read the project's arming time. Carry it
   * over to the epic (the later of the project's and any the epic has), so an epic that was already on keeps the
   * same floor: neither older events (from before the project was switched on) nor newer (dropping held ones).
   */
  inheritEpicArming(id: string, epicIds: readonly string[]): void;
  /**
   * When each of these tasks or epics last changed scope: moved project, moved epic, or was archived or unarchived. Events before
   * then happened outside the scope the automation is looking at now.
   */
  scopeChangedAt(ids: readonly string[]): Map<string, string>;
  /** The column each task last moved from, for status-change triggers with a `from`. */
  statusFrom(taskIds: readonly string[]): Map<string, TaskStatus | null>;
}

export function createCustomAutomationsService(
  core: Core,
  deps: {
    runScript: RunScript;
    taskSummary: (id: string) => TaskSummary;
    repoUrl: RepoUrls;
    boardVariables: () => readonly AutomationVariable[];
    /** On a cloud server: the machine a script's test runs on (testScript.ts). */
    testOn?: Parameters<typeof createTestScript>[0]["machineFor"];
    notifications?: NotificationsService;
    /** The built-in automations, so a draft that tries to replace one is told it can't. */
    builtIn?: () => readonly { key: string; title: string }[];
    /** The board's skills, where a skill a file brings is kept. */
    skills: Pick<SkillsService, "keepFromAutomation" | "forgetAutomation">;
  },
): CustomAutomationsService {
  const { repos } = core;
  const testScript = createTestScript({
    runScript: deps.runScript,
    project: (id) => repos.projects.get(id),
    task: deps.taskSummary,
    repoUrl: deps.repoUrl,
    boardVariables: deps.boardVariables,
    ...(deps.testOn ? { machineFor: deps.testOn } : {}),
  });

  const get = (id: string): CustomAutomation => {
    const custom = repos.sailCustom.get(id);
    if (!custom) throw notFound("Custom automation", id);
    return custom;
  };

  /** Normalises and checks a definition, throwing what's wrong with it. */
  const checked = (def: CustomDefinition, selfId?: string): CustomDefinition => {
    let labels: string[];
    try {
      labels = normalizeLabels(def.filters.labels);
    } catch (error) {
      throw new AppError("VALIDATION", (error as Error).message);
    }
    const next = { ...def, filters: { ...def.filters, labels } };
    const problem = checkCustomDefinition(next);
    if (problem) throw new AppError("VALIDATION", problem);
    const taken = repos.sailCustom.byName(next.name);
    if (taken && taken.id !== selfId) {
      throw new AppError("CONFLICT", `There is already a custom automation called "${taken.name}"`);
    }
    return next;
  };

  const assertPins = (def: Pick<CustomDefinition, "name" | "trigger">, machineId: string | null): void => {
    if (machineId === null) return;
    if (def.trigger.kind !== "schedule") {
      throw new AppError(
        "VALIDATION",
        `${def.name} runs on tasks, so it runs wherever each task is; only a scheduled automation is pinned`,
      );
    }
    // Each run picks its own on a cloud server (ADR 0044); a board on a computer runs it itself or on one machine.
    if (machineId === ANY_MACHINE) {
      if (repos.inCloud) return;
      throw new AppError(
        "VALIDATION",
        "Any machine is a cloud board's: here an automation runs on one machine or this one",
      );
    }
    if (!repos.fleet.get(machineId)) throw new AppError("NOT_FOUND", `Machine ${machineId} not found`);
  };

  const checkProjects = (projectIds: readonly string[]): void => {
    for (const projectId of projectIds) {
      if (!repos.projects.get(projectId)) throw notFound("Project", projectId);
    }
  };

  /**
   * Saves a checked definition as a new automation, armed from now, in Preview for the board (or for `projectIds`
   * only): it records what it would do until the user turns it on (docs/features/sail.md#preview).
   */
  const insert = (input: CustomDefinition & { projectIds?: readonly string[] }, id = randomUUID()): CustomAutomation =>
    core.write((fx) => {
      const { projectIds = [], ...def } = input;
      checkProjects(projectIds);
      const now = nowIso();
      const custom: CustomAutomation = {
        id,
        ...checked(def),
        armedAt: now,
        armedProjects: {},
        createdAt: now,
        updatedAt: now,
      };
      repos.sailCustom.insert(custom);
      // Everywhere is the board in Preview; Only in… is those projects in Preview with the board off, as the Where it
      // runs widget writes it.
      const scopes =
        projectIds.length > 0
          ? projectIds.map((projectId) => ["project", projectId] as const)
          : [["board", null] as const];
      for (const [scopeKind, scopeId] of new Map(scopes.map((s) => [s[1], s])).values()) {
        repos.sailSettings.upsert({
          scopeKind,
          scopeId,
          automation: customAutomationKey(custom.id),
          mode: "preview",
          config: {},
          lastOnMode: "preview",
          lastOnAt: null,
          updatedAt: now,
        });
      }
      fx.sail();
      return custom;
    });

  /** The name, or "Name (2)", "Name (3)" ... when taken, cut to fit. */
  const freeName = (name: string): string => {
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : ` (${n})`;
      const candidate = `${name.slice(0, CUSTOM_NAME_MAX - suffix.length).trimEnd()}${suffix}`;
      if (!repos.sailCustom.byName(candidate)) return candidate;
    }
  };

  const unexpired = (draft: AutomationDraft | null): draft is AutomationDraft =>
    draft !== null && Date.parse(draft.expiresAt) > core.now().getTime();

  const getDraft = (id: string): AutomationDraft => {
    const draft = repos.sailDrafts.get(id);
    if (!unexpired(draft)) {
      throw new AppError("NOT_FOUND", "This draft is gone: it was imported or dismissed, or it expired");
    }
    return draft;
  };

  /** The custom automation a draft's `replaces` names: by id, `custom:<id>` key or name. Refuses a built-in one. */
  const replaced = (ref: string): CustomAutomation => {
    const id = customAutomationId(ref) ?? ref;
    const found = repos.sailCustom.get(id) ?? repos.sailCustom.byName(ref);
    if (found) return found;
    const builtIn = deps.builtIn?.().find((a) => a.key === ref || a.title.toLowerCase() === ref.toLowerCase());
    if (builtIn) {
      throw new AppError(
        "VALIDATION",
        `replaces names ${builtIn.title}, a built-in automation: a draft can only replace a custom one. Tell the user which of its settings to change instead.`,
      );
    }
    throw new AppError(
      "NOT_FOUND",
      `replaces: no custom automation "${ref}". Pass the id of a custom automation (custom:<id>) or its exact name, or leave replaces out to draft a new one.`,
    );
  };

  /**
   * What an automation becomes when a file's version of it is applied: inputs and slots keep their current values unless
   * `filled` has one.
   */
  const changeOf = (
    current: CustomAutomation,
    bundle: AutomationBundle,
    { inputs, slots }: { inputs: Record<string, string>; slots: Record<string, string[]> },
    skill?: string | null,
  ): CustomDefinition => {
    const currentInputs = new Map(current.action.inputs.map((i) => [i.name, i.value]));
    const currentSlots = new Map(
      current.action.kind === "agent" ? current.action.slots.map((s) => [s.name, s.tools]) : [],
    );
    const fill = {
      inputs: Object.fromEntries(
        bundle.inputs.flatMap((i) => {
          const value = inputs[i.name] ?? currentInputs.get(i.name);
          return value === undefined ? [] : [[i.name, value]];
        }),
      ),
      slots: Object.fromEntries(bundle.slots.map((s) => [s.name, slots[s.name] ?? currentSlots.get(s.name) ?? []])),
    };
    // Where it runs is the user's, not the draft's: its switches stay as they are, and so does Tasks in epics.
    const { name, trigger, filters, action } = CreateCustomAutomationInput.parse(
      bundleToDefinition(bundle, { ...fill, ...(skill === undefined ? {} : { skill }) }),
    );
    // A schedule has no task, so it can't skip any.
    const epicTasks = trigger.kind === "schedule" || current.filters.epicTasks;
    // So is the provider for its own MCP servers: a draft never carries one (bundleToDefinition drops it).
    const kept =
      action.kind === "agent" && current.action.kind === "agent" && current.action.mcpProvider
        ? { ...action, mcpProvider: current.action.mcpProvider }
        : action;
    return { name, trigger, filters: { ...filters, epicTasks }, action: kept };
  };

  /** The file an agent sent, or a VALIDATION naming every problem with it. */
  const draftedBundle = (automation: Record<string, unknown>): AutomationBundle => {
    const checkedDraft = checkAutomationDraft(automation);
    if (checkedDraft.ok) return checkedDraft.bundle;
    const { errors } = checkedDraft;
    throw new AppError(
      "VALIDATION",
      errors.length === 1
        ? `The automation can't be drafted: ${errors[0]}`
        : `The automation can't be drafted, ${errors.length} problems:\n${errors.map((e) => `- ${e}`).join("\n")}`,
    );
  };

  const service: CustomAutomationsService = {
    list: () => repos.sailCustom.all(),

    testScript,

    get,

    create: (input) => insert(CreateCustomAutomationInput.parse(input)),

    importBundle(input) {
      const {
        bundle: file,
        inputs,
        slots,
        projectIds,
        installSkill: wantSkill,
        confirmScript,
        draftId,
      } = ImportAutomationInput.parse(input);
      const parsed = parseAutomationBundle(file);
      if (!parsed.ok) throw new AppError("VALIDATION", parsed.error);
      const { bundle } = parsed;
      // Here, not in the route, so nothing that imports can skip it: a script is someone else's code, run as the user.
      if (!confirmScript && actionScripts(bundle.action).length > 0) {
        throw new AppError(
          "VALIDATION",
          "This file runs a script on your machine as you. Read it and confirm (confirmScript) to import it",
        );
      }
      const fill = { inputs, slots, projectIds };
      const named = (skill?: string | null) =>
        CreateCustomAutomationInput.parse({
          ...bundleToDefinition(bundle, { ...fill, ...(skill === undefined ? {} : { skill }) }),
          name: freeName(bundle.name),
        });
      // Check everything before keeping a skill, so a file that can't run leaves nothing behind.
      checked(named(bundle.skill?.name));
      checkProjects(projectIds);
      return core.write((fx) => {
        const id = randomUUID();
        const kept = bundle.skill && wantSkill ? deps.skills.keepFromAutomation(bundle.skill, id) : null;
        const automation = insert(named(kept?.name), id);
        if (draftId && repos.sailDrafts.delete(draftId)) fx.sail();
        return { automation, skill: kept };
      });
    },

    draft(input, createdBy) {
      const { automation, note, replaces } = DraftAutomationInput.parse(input);
      const target = replaces ? replaced(replaces) : null;
      const bundle = draftedBundle(automation);
      return core.write((fx) => {
        const now = core.now();
        const draft: AutomationDraft = {
          id: randomUUID(),
          bundle,
          note,
          replaces: target?.id ?? null,
          createdBy,
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + AUTOMATION_DRAFT_TTL_DAYS * 86_400_000).toISOString(),
        };
        repos.sailDrafts.insert(draft);
        // Pruned here rather than on a timer: nothing is added without passing through, and reads skip expired rows.
        repos.sailDrafts.prune(draft.createdAt, AUTOMATION_DRAFTS_MAX);
        deps.notifications?.notify({
          kind: "automation_draft",
          title: target ? `Change proposed to ${target.name}` : `Automation drafted: ${draft.bundle.name}`,
          body: target
            ? `${createdBy} proposed a change for you to review. Nothing changes until you apply it.`
            : `${createdBy} drafted it for you to review. Nothing runs until you import it.`,
          dedupeKey: `automation_draft:${draft.id}`,
        });
        fx.sail();
        return draft;
      });
    },

    propose(input, filled, asked) {
      const { automation, note, replaces } = DraftAutomationInput.parse(input);
      const target = replaces ? replaced(replaces) : null;
      const bundle = draftedBundle(automation);
      checkProjects(asked.projectIds ?? []);
      const taken = repos.sailCustom.byName(bundle.name);
      if (taken && !target) {
        throw new AppError(
          "CONFLICT",
          `There is already a custom automation called "${taken.name}". Pass replaces: "${taken.name}" to change it, or use another name`,
        );
      }
      const now = core.now().toISOString();
      // The skill waits with it, and is kept in the board's skills only on the owner's yes (automationRequests.approve).
      const waiting = { ...asked, note, skill: bundle.skill ?? null, at: now };
      return core.write((fx) => {
        fx.sail();
        const fresh = target !== null && awaitsFirstYes(target);
        if (target && !fresh) {
          const definition = checked(changeOf(target, bundle, filled), target.id);
          if (asked.machineId !== undefined) assertPins(definition, asked.machineId);
          const next = { ...target, proposal: { ...waiting, projectIds: [], definition } };
          repos.sailCustom.update(next);
          return next;
        }
        const made = repos.sailCustom.all().filter(awaitsFirstYes);
        if (!target && made.length >= AUTOMATION_DRAFTS_MAX) {
          throw new AppError(
            "CONFLICT",
            `${made.length} automations already wait for the user's yes. Ask them about those first`,
          );
        }
        const def = target
          ? checked(changeOf(target, bundle, filled), target.id)
          : checked(CreateCustomAutomationInput.parse(bundleToDefinition(bundle, filled)));
        const { name, trigger, filters, action } = def;
        if (asked.machineId !== undefined) assertPins(def, asked.machineId);
        // A correction keeps where it was asked for, or a script meant for one project would wait to run in all of them.
        const {
          machineId = target?.machineId ?? null,
          projectIds = target?.proposal?.projectIds ?? [],
          ...rest
        } = waiting;
        const next: CustomAutomation = {
          id: target?.id ?? randomUUID(),
          name,
          trigger,
          filters,
          action,
          armedAt: now,
          armedProjects: {},
          machineId: trigger.kind === "schedule" ? machineId : null,
          proposal: { ...rest, projectIds, definition: null },
          createdAt: target?.createdAt ?? now,
          updatedAt: now,
        };
        if (target) repos.sailCustom.update(next);
        else repos.sailCustom.insert(next);
        return next;
      });
    },

    setProposal(id, patch) {
      return core.write((fx) => {
        const next = { ...get(id), ...patch };
        repos.sailCustom.update(next);
        fx.sail();
        return next;
      });
    },

    drafts: () => repos.sailDrafts.all().filter(unexpired),

    getDraft,

    dismissDraft(id) {
      core.write((fx) => {
        getDraft(id);
        repos.sailDrafts.delete(id);
        fx.sail();
      });
    },

    applyDraft(id, input) {
      const { inputs, slots, installSkill: wantSkill, confirmScript } = ApplyAutomationDraftInput.parse(input);
      const draft = getDraft(id);
      if (!draft.replaces) {
        throw new AppError("VALIDATION", "This draft is a new automation, not a change: import it instead");
      }
      const current = repos.sailCustom.get(draft.replaces);
      if (!current) {
        throw new AppError(
          "NOT_FOUND",
          "The automation this draft changes was deleted. Dismiss the draft, or ask for a new one",
        );
      }
      const { bundle } = draft;
      // Here, not in the route, so nothing can skip it: a changed script is someone else's code, run as the user.
      const scripts = actionScripts(bundle.action);
      const scriptsChanged = JSON.stringify(scripts) !== JSON.stringify(actionScripts(current.action));
      if (scripts.length > 0 && scriptsChanged && !confirmScript) {
        throw new AppError(
          "VALIDATION",
          "This change runs a new script on your machine as you. Read it and confirm (confirmScript) to apply it",
        );
      }
      const define = (skill?: string | null) => changeOf(current, bundle, { inputs, slots }, skill);
      // A skill the draft carries is kept only with consent: in place of the one this automation brought, else never
      // over another skill (a taken name is kept apart). Without it the automation keeps naming its own skill when the
      // draft names the same one, and names none for a skill it would have needed the draft's copy of, as an import does.
      const keepSkill = current.action.kind === "agent" && bundle.skill?.name === current.action.skill;
      // Check everything before keeping a skill, so a change that can't be saved leaves nothing behind.
      checked(define(bundle.skill?.name), current.id);
      return core.write((fx) => {
        const kept = bundle.skill && wantSkill ? deps.skills.keepFromAutomation(bundle.skill, current.id) : null;
        const def = define(kept ? kept.name : keepSkill ? bundle.skill!.name : undefined);
        const automation = service.update(current.id, def);
        if (repos.sailDrafts.delete(draft.id)) fx.sail();
        return { automation, skill: kept };
      });
    },

    setMachine(id, machineId) {
      return core.write((fx) => {
        const current = get(id);
        assertPins(current, machineId);
        const next = {
          ...current,
          machineId,
          updatedAt: core.now().toISOString(),
        };
        repos.sailCustom.update(next);
        fx.sail();
        return next;
      });
    },
    update(id, input) {
      const patch = UpdateCustomAutomationInput.parse(input);
      return core.write((fx) => {
        const current = get(id);
        const def = checked(
          {
            name: patch.name ?? current.name,
            trigger: patch.trigger ?? current.trigger,
            // A patch's filters are merged over the current ones, so one that leaves epicTasks out keeps it.
            filters: { ...current.filters, ...patch.filters },
            action: patch.action ?? current.action,
          },
          id,
        );
        const now = nowIso();
        // Under another trigger, or over tasks it didn't cover, what happened before isn't what the user asked to act
        // on. Nor when it needs other variables: projects it skipped for lack of one would act on everything held.
        const rearmed =
          JSON.stringify(def.trigger) !== JSON.stringify(current.trigger) ||
          JSON.stringify(def.filters) !== JSON.stringify(current.filters) ||
          JSON.stringify(variablesNamedBy(def.action)) !== JSON.stringify(variablesNamedBy(current.action));
        const next: CustomAutomation = {
          ...current,
          ...def,
          ...(rearmed ? { armedAt: now, armedProjects: {} } : {}),
          updatedAt: now,
        };
        repos.sailCustom.update(next);
        // A schedule has no task, so epics have no say: drop their switches rather than leave them hidden, to come back
        // if the trigger changes again.
        if (def.trigger.kind === "schedule") {
          const key = customAutomationKey(id);
          for (const s of repos.sailSettings.all()) {
            if (s.scopeKind === "epic" && s.automation === key) repos.sailSettings.delete("epic", s.scopeId, key);
          }
        }
        fx.sail();
        return next;
      });
    },

    delete(id) {
      core.write((fx) => {
        get(id);
        // The table's trigger deletes its settings rows.
        repos.sailCustom.delete(id);
        // A skill it brought stays, as the user's: other automations or sessions may use it.
        deps.skills.forgetAutomation(id);
        deps.notifications?.resolve({ keyPrefix: `automation_request:${id}:` });
        fx.sail();
      });
    },

    rearm(id, scopeKeys) {
      if (scopeKeys.length === 0) return;
      core.write((fx) => {
        const current = repos.sailCustom.get(id);
        if (!current) return;
        const now = nowIso();
        const armedProjects = { ...current.armedProjects };
        for (const key of scopeKeys) armedProjects[key] = now;
        repos.sailCustom.update({ ...current, armedProjects });
        fx.sail();
      });
    },

    rearmWhereFilled(before, after) {
      for (const custom of repos.sailCustom.all()) {
        const named = variablesNamedBy(custom.action);
        if (named.length === 0) continue;
        const filled = [...after].flatMap(([projectId, vars]) =>
          named.some((n) => !variableHasValue(before.get(projectId) ?? {}, n)) &&
          named.every((n) => variableHasValue(vars, n))
            ? [projectId]
            : [],
        );
        if (filled.length === 0) continue;
        // An epic with a setting or arming of its own reads its own time instead of the project's, so it starts afresh too.
        const key = customAutomationKey(custom.id);
        const epicIds = new Set([
          ...repos.sailSettings
            .all()
            .filter((s) => s.scopeKind === "epic" && s.automation === key && s.scopeId)
            .map((s) => s.scopeId!),
          ...Object.keys(custom.armedProjects)
            .filter((k) => k.startsWith(epicArmKey("")))
            .map((k) => k.slice(epicArmKey("").length)),
        ]);
        const epics = [...epicIds].filter((epicId) => {
          const epic = repos.tasks.get(epicId);
          return epic !== null && filled.includes(epic.projectId);
        });
        service.rearm(custom.id, [...filled, ...epics.map(epicArmKey)]);
      }
    },

    inheritEpicArming(id, epicIds) {
      core.write(() => {
        const current = repos.sailCustom.get(id);
        if (!current) return;
        const armedProjects = { ...current.armedProjects };
        let changed = false;
        for (const epicId of epicIds) {
          const epic = repos.tasks.get(epicId);
          const inherited = epic ? armedProjects[epic.projectId] : undefined;
          const own = armedProjects[epicArmKey(epicId)];
          if (inherited && (!own || Date.parse(inherited) > Date.parse(own))) {
            armedProjects[epicArmKey(epicId)] = inherited;
            changed = true;
          }
        }
        if (changed) repos.sailCustom.update({ ...current, armedProjects });
      });
    },

    scopeChangedAt(ids) {
      return new Map(
        // `archived` matters for an epic: once archived it no longer counts, and its tasks follow the project.
        repos.logbook
          .latestOfType(ids, ["epic_changed", "moved_project", "unarchived", "archived"])
          .map((e) => [e.taskId, e.at]),
      );
    },

    statusFrom(taskIds) {
      return new Map(
        // Closing a task moves it to Done with a `closed` event, which carries `from` too.
        repos.logbook.latestOfType(taskIds, ["status_changed", "closed"]).map((e) => {
          const from = TaskStatus.safeParse(e.payload.from);
          return [e.taskId, from.success ? from.data : null];
        }),
      );
    },
  };
  return service;
}
