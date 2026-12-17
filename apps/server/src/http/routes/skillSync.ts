import { SaveSkillInput, SetMachineSkillInput, SyncMachineSkillsInput, type SkillInfo } from "@repo/contracts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { handle, noContent, parseBody, parseQuery } from "../respond.ts";

const nameParam = (c: Context): string => c.req.param("name") ?? "";
const machineParam = (c: Context): string => c.req.param("machineId") ?? "";

/**
 * The board's skills and their sync to its machines (docs/features/agent-sessions.md#skills): `/api/skill-library`
 * is the skills Cortex holds, `/api/skill-sync` each machine's copy of them and the choices made for it, and
 * `/api/skills` the names a skill setting can pick from.
 */
export function registerSkillSyncRoutes(app: Hono, { services, integrations }: AppContext): void {
  const { skills } = services;
  const syncs = integrations.skillSyncs;

  app.get(
    "/api/skill-library",
    handle((c) => c.json(skills.list())),
  );
  app.post(
    "/api/skill-library",
    handle(async (c) => c.json(skills.add(await parseBody(c, SaveSkillInput)), 201)),
  );
  app.put(
    "/api/skill-library/:name",
    handle(async (c) => c.json(skills.update(nameParam(c), (await parseBody(c, SaveSkillInput)).body))),
  );
  app.delete(
    "/api/skill-library/:name",
    handle((c) => {
      skills.remove(nameParam(c));
      return noContent(c);
    }),
  );

  app.get(
    "/api/skill-sync",
    handle((c) => c.json(syncs.list())),
  );
  // Sync now: answers once the machine has, with what it found.
  app.post(
    "/api/skill-sync/:machineId/sync",
    handle(async (c) => {
      const { overwrite } = await parseBody(c, SyncMachineSkillsInput);
      return c.json(await syncs.sync(machineParam(c), { overwrite }));
    }),
  );
  // A machine's choice for one skill. The change reaches the machine with the next sync, which it starts.
  app.put(
    "/api/skill-sync/:machineId/skills/:name",
    handle(async (c) => {
      skills.setChoice(machineParam(c), nameParam(c), await parseBody(c, SetMachineSkillInput));
      return c.json(syncs.get(machineParam(c)));
    }),
  );

  /**
   * The skills a skill setting can name: the board's own (which every machine has, the built-ins aside, which each
   * setting offers as Built in) and those its machines said they have besides. `projectId` is taken and has no effect:
   * the board has no project's folder to look in.
   */
  app.get(
    "/api/skills",
    handle((c) => {
      parseQuery(c, z.object({ projectId: z.string().optional() }));
      const seen = new Set<string>();
      const first = (name: string) => {
        const key = name.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      };
      const held: SkillInfo[] = skills
        .list()
        .filter((s) => s.source !== "builtin" && first(s.name))
        .map((s) => ({
          source: "global",
          name: s.name,
          description: s.description,
          path: `~/.claude/skills/${s.name}/SKILL.md`,
          root: "The board's skills",
        }));
      const reported: SkillInfo[] = syncs.list().flatMap((machine) =>
        machine.others
          .filter((s) => first(s.name))
          .map((s) => ({
            source: "global" as const,
            name: s.name,
            description: s.description,
            path: `${s.root}/${s.name}/SKILL.md`,
            root: `${s.root} on ${machine.machineName}`,
          })),
      );
      return c.json([...held, ...reported]);
    }),
  );
}
