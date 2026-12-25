import {
  SKILL_READ_OPERATION,
  SKILLS_SYNC_OPERATION,
  type SkillReadResult,
  type SkillsSyncResult,
} from "@repo/contracts";
import type { SkillSyncService } from "../../services/skillSync.ts";
import { defineOperation, type MachineOperation } from "./operations.ts";

// The machine's side of the board's skills (docs/features/mcp.md#the-boards-skills): `skills.sync` writes the list
// Cortex sends into the agent apps here, and `skill.read` hands Cortex one of the skills here.

export function skillOperations(skills: () => SkillSyncService): MachineOperation[] {
  return [
    defineOperation({
      spec: SKILLS_SYNC_OPERATION,
      run: async ({ args }): Promise<SkillsSyncResult> => skills().sync(args),
    }),
    defineOperation({
      spec: SKILL_READ_OPERATION,
      run: async ({ args }): Promise<SkillReadResult> => ({
        skill: skills().read(args.name, args.harness),
        ...(args.harness ? { harness: args.harness } : {}),
      }),
    }),
  ];
}
