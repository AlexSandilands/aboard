import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Seconds each slow file took on a Windows CI runner, rounded: the mean of two runs' logs (each file's line), with
 * the files under 4s left out. Measured in the shards this sequencer made, since a file runs slower beside other heavy
 * ones than alone. A file not listed counts as FAST_FILE. Stale numbers only make the shards less even,
 * so refresh them when one shard runs well past the others.
 */
const SECONDS: Record<string, number> = {
  "src/integrations/backup.test.ts": 124,
  "src/serverMoves/serverMoves.test.ts": 119,
  "src/integrations/fleet/outward.test.ts": 112,
  "src/sail/runner.test.ts": 99,
  "src/oldBoards/oldBoards.test.ts": 93,
  "src/boards/machines.test.ts": 65,
  "src/projectMoves/projectMoves.test.ts": 55,
  "src/integrations/cloudBackup.test.ts": 54,
  "src/sail/pushGuard.config.test.ts": 49,
  "src/sail/worktrees.test.ts": 49,
  "src/sail/pushGuard.test.ts": 47,
  "src/integrations/fleet/baseMergeOperation.test.ts": 42,
  "src/integrations/fleet/passThrough.test.ts": 39,
  "src/integrations/fleet/handoverBranches.test.ts": 26,
  "src/boards/boards.test.ts": 23,
  "src/integrations/fleet/reassign.test.ts": 23,
  "src/boards/backups.test.ts": 22,
  "src/sail/pushCheck.test.ts": 21,
  "src/db/database.test.ts": 20,
  "src/dev/seeds.test.ts": 20,
  "src/integrations/fleet/activityOperation.test.ts": 18,
  "src/integrations/fleet/handBack.test.ts": 18,
  "src/mcp/boardRouting.test.ts": 18,
  "src/sail/headMove.test.ts": 18,
  "src/integrations/fleet/projectWork.test.ts": 17,
  "src/integrations/fleet/remoteWork.test.ts": 17,
  "src/localRunner.test.ts": 16,
  "src/integrations/acp/driver.test.ts": 15,
  "src/sail/cleanup.test.ts": 15,
  "src/services/backup/backup.test.ts": 15,
  "src/backupCli.test.ts": 14,
  "src/sail/custom.test.ts": 13,
  "src/boards/legacyFolder.test.ts": 12,
  "src/runner/stores.test.ts": 11,
  "src/service/supervisor.test.ts": 10,
  "src/boards/shared.test.ts": 9,
  "src/config.test.ts": 7,
  "src/integrations/codeState.test.ts": 7,
  "src/integrations/fleet/projects.test.ts": 7,
  "src/integrations/fleet/sessionHistory.test.ts": 7,
  "src/integrations/headlessDrivers.conformance.test.ts": 7,
  "src/main.test.ts": 7,
  "src/server.test.ts": 7,
  "src/integrations/fleet/dispatchFence.test.ts": 6,
  "src/integrations/scriptRunner.test.ts": 6,
  "src/privateFile.test.ts": 6,
  "src/integrations/fleet/replace.test.ts": 5,
  "src/services/projects.test.ts": 5,
  "src/boards/bucketCopies.test.ts": 4,
  "src/integrations/fleet/machineStatus.test.ts": 4,
  "src/integrations/fleet/skillSyncs.test.ts": 4,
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
