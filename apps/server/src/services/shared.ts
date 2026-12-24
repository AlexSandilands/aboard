import { effectiveVariables, type BoardEvent } from "@repo/contracts";
import type { AutomationRequestsService } from "./automationRequests.ts";
import type { Core } from "./core.ts";
import type { CustomAutomationsService } from "./customAutomations.ts";
import { loadSailStatus, type SailService } from "./sail.ts";
import { storedProviderList } from "./settings.ts";
import { switchesFollowed, type SharedChange } from "./sharedRepos.ts";
import type { SkillsService } from "./skills.ts";

/** How a board follows what another board here changed for all of them (ADR 0050). */
export interface SharedService {
  /**
   * Another board wrote `change`, which is read from the server's database already: the open pages hear of it, what it
   * switched on here starts from now, and what this board keeps of an automation or a skill that is gone goes too.
   */
  follow(change: SharedChange): void;
  /** The same for a board that didn't run meanwhile, as it starts: it was archived, being brought in, or didn't open. */
  catchUp(): void;
}

export function createSharedService(
  core: Core,
  deps: {
    sail: Pick<SailService, "switchedElsewhere" | "startAfresh">;
    customAutomations: Pick<CustomAutomationsService, "sweepSwitches" | "rearmWhereFilled">;
    automationRequests: Pick<AutomationRequestsService, "settle">;
    skills: Pick<SkillsService, "forgetGone">;
    /** Whether the board is archived, so nothing on it can be written. */
    readOnly: () => boolean;
  },
): SharedService {
  const { repos, server } = core;
  // The board's own, not `repos.settings`: which of the two has each count is `SETTING_OWNERS`' to say.
  const switches = switchesFollowed(repos.settings, server.settings);
  /**
   * Whether `catchUp` ran. The boards of a server start one after another, and one that starts may tell of a change the
   * next hears of before its turn: what that one missed until then is still for its own `catchUp` to find.
   */
  let caughtUp = false;

  /** What of this board's went with automations another one deleted. */
  const sweep = () => {
    deps.customAutomations.sweepSwitches();
    deps.automationRequests.settle();
    deps.skills.forgetGone();
  };

  return {
    follow(change) {
      if (deps.readOnly()) {
        const events: BoardEvent[] = [
          ...(change.settings ? [{ type: "settings.changed" as const }] : []),
          ...(change.skills ? [{ type: "skills.changed" as const }] : []),
          ...(change.sail ? [{ type: "sail.changed" as const, sail: loadSailStatus(repos) }] : []),
          ...(change.providers
            ? [
                {
                  type: "providers.changed" as const,
                  providers: storedProviderList(repos.settings.get("providers")),
                },
              ]
            : []),
        ];
        for (const event of events) core.bus.publish(event);
        return;
      }
      core.write((fx) => {
        if (change.settings) fx.settings();
        if (change.providers) fx.providers();
        if (change.sail) fx.sail();
        if (change.skills) fx.skills();
        // Whether a review is stuck depends on the limit, so reviewed cards change with it.
        if (change.reviewLimit) for (const taskId of repos.reviews.taskIds()) fx.task(taskId);
        if (change.automations || change.skills) sweep();
        if (change.lifted) deps.sail.startAfresh();
        else deps.sail.switchedElsewhere(change.switched);
        const { variablesWere } = change;
        if (variablesWere) {
          const projects = repos.projects.list(true);
          const now = server.settings.get("automationVariables") as typeof variablesWere | undefined;
          const each = (board: typeof variablesWere) =>
            new Map(projects.map((p) => [p.id, effectiveVariables([...board], p)] as const));
          deps.customAutomations.rearmWhereFilled(each(variablesWere), each(now ?? []));
        }
        if (caughtUp) switches.note();
      });
    },

    catchUp() {
      core.write(() => {
        sweep();
        if (switches.upToDate()) return;
        deps.sail.startAfresh();
        switches.note();
      });
      caughtUp = true;
    },
  };
}

/**
 * Calls `tell` whenever where this board's projects and epics have an automation on themselves has changed, which the
 * other boards show ("On in projects of Personal"). Compared after each write instead of noted where a switch is
 * written: a project archived or deleted, or an epic brought back, changes it as well.
 */
export function tellOwnSwitches(core: Core, sail: Pick<SailService, "ownOn">, tell: () => void): void {
  const now = () => JSON.stringify([...sail.ownOn()].sort(([a], [b]) => a.localeCompare(b)));
  let told = now();
  const compare = () => {
    const on = now();
    if (on === told) return;
    told = on;
    tell();
  };
  core.afterCommit(compare);
  // A project moved here or away and a restored backup are written past `core.write`.
  core.bus.subscribe((event) => {
    if (event.type === "board.reset") compare();
  });
}
