import type { Project } from "@repo/contracts";
import { AppError } from "../errors.ts";
import { findProject } from "../mcp/shared.ts";
import type { Services } from "../services/types.ts";

/** The projects a person's name for one fits: its id, its title or its repository. */
export function projectsNamed(services: Services, ref: string): Project[] {
  const all = services.projects.list();
  const byId = all.find((p) => p.id === ref);
  if (byId) return [byId];
  const named = all.filter((p) => p.title.toLowerCase() === ref.toLowerCase());
  if (named.length > 0) return named;
  const byRepository = ref.includes("/") ? findProject(services, { repository: ref }) : null;
  return byRepository ? [byRepository] : [];
}

/** The project named by its title, its repository or its id. */
export function projectNamed(services: Services, ref: string): Project {
  const [found, ...others] = projectsNamed(services, ref);
  if (others.length > 0) {
    throw new AppError("VALIDATION", `${others.length + 1} projects are called ${ref}: pass its id`);
  }
  if (found) return found;
  const all = services.projects.list().map((p) => p.title);
  throw new AppError("VALIDATION", `No project "${ref}". The board has: ${all.join(", ") || "none"}.`);
}
