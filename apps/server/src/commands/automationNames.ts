import type { SailAutomation } from "@repo/contracts";
import { AppError } from "../errors.ts";
import type { Services } from "../services/types.ts";
import { projectNamed } from "./projects.ts";

/** The one of `all` with this title or key. */
export function automationIn<A extends Pick<SailAutomation, "key" | "title">>(all: readonly A[], ref: string): A {
  const wanted = ref.trim().toLowerCase();
  const byKey = all.find((a) => a.key.toLowerCase() === wanted);
  if (byKey) return byKey;
  const named = all.filter((a) => a.title.toLowerCase() === wanted);
  if (named.length > 1) {
    throw new AppError(
      "VALIDATION",
      `${named.length} automations are called ${ref}. Pass the key of one: ${named.map((a) => a.key).join(", ")}`,
    );
  }
  if (named[0]) return named[0];
  throw new AppError("NOT_FOUND", `No automation "${ref}". \`automations list\` has them`);
}

/** Every automation the settings page lists: the built-ins and the user's own. */
export const automationsOf = (services: Services): SailAutomation[] => services.sail.overview().automations;

export const automationNamed = (services: Services, ref: string): SailAutomation =>
  automationIn(automationsOf(services), ref);

/** Where a switch of an automation is: for every project, for one, or for an epic's tasks. */
export type SailPlace =
  | { kind: "board"; id: null; projectId?: undefined }
  | { kind: "project"; id: string; projectId?: undefined }
  | { kind: "epic"; id: string; projectId: string };

export function placeNamed(services: Services, args: { projectId?: string; epic?: string }): SailPlace {
  if (args.epic !== undefined) {
    const epic = services.tasks.summary(services.tasks.resolveId(args.epic));
    if (epic.kind !== "epic") throw new AppError("VALIDATION", `${epic.title} is a task, not an epic`);
    if (args.projectId !== undefined && projectNamed(services, args.projectId).id !== epic.projectId) {
      throw new AppError("VALIDATION", "That epic is in another project: leave the project out");
    }
    return { kind: "epic", id: epic.id, projectId: epic.projectId };
  }
  if (args.projectId !== undefined) return { kind: "project", id: projectNamed(services, args.projectId).id };
  return { kind: "board", id: null };
}

/** The place as a sentence ends with it: "in every project", "in Aboard". */
export function placeText(services: Services, place: SailPlace): string {
  if (place.kind === "board") return "in every project";
  if (place.kind === "project") return `in ${services.projects.get(place.id).title}`;
  return `for the epic ${services.tasks.summary(place.id).title}`;
}
