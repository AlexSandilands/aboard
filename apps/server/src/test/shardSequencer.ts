import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Seconds each slow file took on a Windows CI runner, rounded: the mean of two runs' logs (each file's line), with
 * the files under 4s left out. Measured in the shards this sequencer made, since a file runs slower beside other heavy
 * ones than alone. A file not listed counts as FAST_FILE. Stale numbers only make the shards less even,
 * so refresh them when one shard runs well past the others. Those of cortexBackup/ and
 * imagesFirst.test.ts are estimates.
 */
const SECONDS: Record<string, number> = {
  "src/serverMoves/serverMoves.test.ts": 119,
  "src/fleet/runner/outward.test.ts": 112,
  "src/cortexBackup/cortexBackup.test.ts": 100,
  "src/sail/actions.test.ts": 99,
  "src/oldBoards/oldBoards.test.ts": 93,
  "src/projectMoves/projectMoves.test.ts": 92,
  "src/cortexBackup/restore.test.ts": 70,
  "src/boards/boardMachines.test.ts": 65,
  "src/serverMoves/imagesFirst.test.ts": 50,
  "src/sail/pushGuard.config.test.ts": 49,
  "src/sail/worktrees.test.ts": 49,
  "src/projectMoves/taskMoves.test.ts": 47,
  "src/sail/pushGuard.test.ts": 47,
  "src/fleet/runner/baseMergeOperation.test.ts": 42,
  "src/fleet/runner/passThrough.test.ts": 39,
  "src/cortexBackup/takeOver.test.ts": 30,
  "src/fleet/runner/handoverBranches.test.ts": 26,
  "src/boards/boards.test.ts": 23,
  "src/fleet/cortex/reassign.test.ts": 23,
  "src/sail/pushCheck.test.ts": 21,
  "src/db/database.test.ts": 20,
  "src/dev/seeds.test.ts": 20,
  "src/fleet/runner/activityOperation.test.ts": 18,
  "src/fleet/handBack.test.ts": 18,
  "src/mcp/boardRouting.test.ts": 18,
  "src/sail/headMove.test.ts": 18,
  "src/fleet/cortex/projectWork.test.ts": 17,
  "src/fleet/cortex/remoteWork.test.ts": 17,
  "src/localRunner.test.ts": 16,
  "src/integrations/acp/driver.test.ts": 15,
  "src/sail/cleanup.test.ts": 15,
  "src/services/backup/backup.test.ts": 15,
  "src/cli/backup.test.ts": 14,
  "src/sail/custom.test.ts": 13,
  "src/boards/legacyFolder.test.ts": 12,
  "src/fleet/runner/stores.test.ts": 11,
  "src/osService/supervisor.test.ts": 10,
  "src/boards/shared.test.ts": 9,
  "src/config.test.ts": 7,
  "src/integrations/git/codeState.test.ts": 7,
  "src/fleet/cortex/projects.test.ts": 7,
  "src/fleet/runner/sessionHistory.test.ts": 7,
  "src/integrations/agents/headlessDrivers.conformance.test.ts": 7,
  "src/main.test.ts": 7,
  "src/server.test.ts": 7,
  "src/fleet/cortex/dispatchFence.test.ts": 6,
  "src/integrations/scriptRunner.test.ts": 6,
  "src/privateFile.test.ts": 6,
  "src/fleet/replace.test.ts": 5,
  "src/services/projects.test.ts": 5,
  "src/boards/bucketCopies.test.ts": 4,
  "src/fleet/machineStatus.test.ts": 4,
  "src/fleet/cortex/skillSyncs.test.ts": 4,
  "src/sail/automations/reviewPrs.test.ts": 4,
  "src/sail/epicBranch.test.ts": 4,
  "src/sail/runTools.e2e.test.ts": 4,
  "src/serverMoves/hosting.test.ts": 4,
};
const FAST_FILE = 0.5;

/**
 * Splits the server suite into CI's shards by how long each file takes, not by count: vitest's own split is by a hash
 * of the path, which put the five slowest files in one shard (Windows: 198s against 107s to 153s for the others). The
 * heaviest file goes first, each to the shard with the least so far; ties go by path, so every job agrees.
 */
export default class ShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { config } = this.ctx;
    if (!config.shard) return files;
    const { index, count } = config.shard;
    const weighed = files.map((spec) => {
      const path = relative(config.root, spec.moduleId).replaceAll("\\", "/");
      return { spec, path, seconds: SECONDS[path] ?? FAST_FILE };
    });
    weighed.sort((a, b) => b.seconds - a.seconds || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const load = Array.from({ length: count }, () => 0);
    const mine: TestSpecification[] = [];
    for (const file of weighed) {
      const lightest = load.indexOf(Math.min(...load));
      load[lightest]! += file.seconds;
      if (lightest === index - 1) mine.push(file.spec);
    }
    return mine;
  }
}
