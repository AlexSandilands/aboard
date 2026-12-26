import {
  type AddedProject,
  CreateProjectInput,
  SetProjectChecklistInput,
  MAX_BRANCH_NAME,
  type ProjectBranches,
  type ProjectChecklistView,
  type ProjectIconCandidates,
  type UpdatedProject,
  UpdateProjectInput,
} from "@repo/contracts";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { ownerAtBrowser } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { handle, noContent, parseBody, parseQuery, queryFlag, idParam } from "../respond.ts";

/** /api/projects */
export function registerProjectRoutes(app: Hono, { services, integrations }: AppContext): void {
  app.get(
    "/api/projects",
    handle((c) => {
      const { includeArchived } = parseQuery(c, z.object({ includeArchived: queryFlag }));
      return c.json(services.projects.list({ includeArchived }));
    }),
  );
  app.post(
    "/api/projects",
    handle(async (c) => {
      const input = await parseBody(c, CreateProjectInput);
      // Which machine's folder a project is decides where its work runs, as every other change to a project does
      // (OWNERS_WRITES): only the owner says so here. An agent's folder is named through its own machine's runner.
      if (input.onMachine && !ownerAtBrowser(c)) {
        return forbidden(c, "Only the owner can make a project of a folder on a machine, signed in with a browser");
      }
      // One that names another key as well is for `create` to refuse, as it does.
      if (input.onMachine && !input.repository && !input.workspaceRoot) {
        // Which project that is depends on the folder's repository (docs/features/cortex.md#adding-a-folder).
        const added = await integrations.folderProjects.add(input.onMachine, input);
        return c.json(added satisfies AddedProject, added.outcome === "existing" ? 200 : 201);
      }
      return c.json(services.projects.create(input) satisfies AddedProject, 201);
    }),
  );
  // The lane for work with no code project; brought back if it was archived or deleted.
  app.post(
    "/api/projects/general",
    handle((c) => c.json(services.projects.general())),
  );
  app.post(
    "/api/projects/reorder",
    handle(async (c) => {
      const { ids } = await parseBody(c, z.object({ ids: z.array(z.string()) }));
      services.projects.reorder(ids);
      return noContent(c);
    }),
  );
  app.patch(
    "/api/projects/:id",
    handle(async (c) => {
      const input = await parseBody(c, UpdateProjectInput);
      if (input.targetBranch) await integrations.checkTargetBranch(idParam(c), input.targetBranch);
      return c.json((await integrations.folderProjects.update(idParam(c), input)) satisfies UpdatedProject);
    }),
  );
  // A project with tasks a machine holds is deleted once they are back: 202 with the project, saying what it waits for.
  app.delete(
    "/api/projects/:id",
    handle((c) => {
      services.projects.delete(idParam(c));
      return noContent(c);
    }),
  );
  // The branches of its repository, for the target branch picker (docs/features/github-prs.md#target-branches).
  app.get(
    "/api/projects/:id/branches",
    handle(async (c) => {
      const { query } = parseQuery(c, z.object({ query: z.string().max(MAX_BRANCH_NAME).optional() }));
      return c.json((await integrations.targetBranches(idParam(c), query ?? "")) satisfies ProjectBranches);
    }),
  );
  // The project's checklist on each machine (docs/features/fleet.md#a-projects-checklist). Only these
  // routes write it: no MCP tool does, since what runs on a user's machines is theirs to choose.
  app.get(
    "/api/projects/:id/checklist",
    handle((c) => c.json(integrations.projectChecks.view(idParam(c)) satisfies ProjectChecklistView)),
  );
  app.put(
    "/api/projects/:id/checklist",
    handle(async (c) => {
      const id = idParam(c);
      services.projects.setChecklist(id, await parseBody(c, SetProjectChecklistInput));
      // An accepted or edited check is shown as it runs now, not in ten minutes.
      integrations.projectChecks.runNow(id);
      return c.json(integrations.projectChecks.view(id) satisfies ProjectChecklistView);
    }),
  );
  app.post(
    "/api/projects/:id/checklist/generate",
    handle((c) => {
      const id = idParam(c);
      integrations.projectChecks.generate(id);
      return c.json(integrations.projectChecks.view(id) satisfies ProjectChecklistView, 202);
    }),
  );
  app.post(
    "/api/projects/:id/checklist/run",
    handle((c) => {
      const id = idParam(c);
      integrations.projectChecks.runNow(id);
      return c.json(integrations.projectChecks.view(id) satisfies ProjectChecklistView);
    }),
  );
  // Images in the project's folder on a machine for the icon picker, with their bytes: the one chosen is stored with
  // the project (as an image icon), so it shows while every machine is offline. The owner's, as is setting the icon.
  app.get(
    "/api/projects/:id/icon-candidates",
    handle(async (c) => {
      if (!ownerAtBrowser(c)) return forbidden(c, "Only the owner can pick a project's icon, signed in with a browser");
      const { machine } = parseQuery(c, z.object({ machine: z.string().min(1).max(200).optional() }));
      const found = await integrations.machineProjects.icons(idParam(c), machine ?? null);
      return c.json(found satisfies ProjectIconCandidates);
    }),
  );
}
