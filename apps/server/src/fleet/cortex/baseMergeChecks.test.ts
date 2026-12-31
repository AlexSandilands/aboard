import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyFilePath } from "@repo/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardAndRunner } from "../../test/boardAndRunner.ts";
import { createGitFixture, git } from "../../test/gitRepo.ts";
import { asOwner } from "../../test/signIn.ts";
import { PROCESS_TEST_TIMEOUT } from "../../test/timeouts.ts";
import { createBaseMergeChecks } from "./baseMergeChecks.ts";

// Review PRs' base-merge check from Cortex to a machine and back, over the connection and with the operations the
// machine really registers. What it finds in each kind of move is tested in fleet/runner/baseMergeOperation.test.ts.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const COPIED = { title: "App", remote: "github.com/acme/app", remoteUrl: "https://github.com/acme/app" };

async function setup() {
  const repo = createGitFixture();
  cleanups.push(() => repo.cleanup());
  const { board, runner, machine, net, stop } = await createBoardAndRunner({ boardRole: "cortex", autoSetUp: false });
  cleanups.push(stop);
  const project = board.services.projects.create({ title: COPIED.title, repository: COPIED.remote });
  // The machine's checkout only sees what was pushed.
  const reader = join(repo.root, "reader");
  git(repo.root, "clone", "--quiet", repo.origin, reader);
  await runner.services.workingCopies.setCheckout({ id: project.id, ...COPIED }, reader);
  await board.integrations.fleet.check(machine.id);
  const task = asOwner(() => board.services.tasks.create({ projectId: project.id, title: "Ship it" }));
  const check = createBaseMergeChecks({
    services: () => board.services,
    fleet: () => board.integrations.fleet,
    work: () => board.integrations.remoteWork,
  });
  return { repo, machine, net, project, task, check };
}

describe("Review PRs' base-merge check on a machine", () => {
  it(
    "asks the machine with the checkout how the head moved, and shares its answer between reviewers",
    async () => {
      const { repo, machine, net, project, task, check } = await setup();
      const before = git(repo.checkout, "rev-parse", "feature");
      const file = join(repo.checkout, verifyFilePath());
      mkdirSync(dirname(file), { recursive: true });
      const command = [process.execPath, "-e", "console.log('verified')"];
      writeFileSync(file, `${JSON.stringify({ command, timeoutMinutes: 1 })}\n`);
      git(repo.checkout, "add", "-A");
      git(repo.checkout, "commit", "--quiet", "-m", "say how to verify");
      git(repo.checkout, "push", "--quiet", "origin", "main");
      git(repo.checkout, "checkout", "--quiet", "feature");
      git(repo.checkout, "merge", "--quiet", "--no-edit", "main");
      git(repo.checkout, "push", "--quiet", "origin", "feature");
      const after = git(repo.checkout, "rev-parse", "HEAD");

      const request = {
        taskId: task.id,
        projectId: project.id,
        args: { pr: { number: 7, headRef: "feature" }, before, after, base: "main", checks: [] },
      };
      net.sent.length = 0;
      // Each reviewer builds a request of its own.
      const [first, second] = await Promise.all([check(request), check(structuredClone(request))]);
      expect(first).toMatchObject({
        machine: { id: machine.id, name: machine.name },
        result: {
          headMove: { kind: "base_merge_clean", merges: [after] },
          verifyChanged: false,
          verify: { declared: true, ok: true },
        },
      });
      expect(second).toEqual(first);
      expect(net.sent.filter((r) => r.method === "POST" && r.path === "/fleet/jobs")).toHaveLength(1);
    },
    PROCESS_TEST_TIMEOUT,
  );
});
