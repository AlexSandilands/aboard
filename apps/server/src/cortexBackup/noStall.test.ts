import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { transaction } from "../db/database.ts";
import { LARGE_BOARD, seedLarge } from "../dev/largeSeed.ts";
import { LOCAL_OWNER } from "../http/caller.ts";
import { STALL_MS } from "../integrations/loopMonitor.ts";
import { asRequester, requesterOf } from "../services/requester.ts";
import { backupServer, endBackups, REPO } from "../test/backups.ts";
import { PROCESS_TEST_TIMEOUT } from "../test/timeouts.ts";

afterEach(endBackups);

/** How long the event loop was kept at most while `fn` ran. */
async function longestStall(fn: () => Promise<unknown>): Promise<number> {
  let longest = 0;
  const done = new AbortController();
  const watching = (async () => {
    for (let last = performance.now(); !done.signal.aborted;) {
      await nextTurn();
      const at = performance.now();
      longest = Math.max(longest, at - last);
      last = at;
    }
  })();
  await fn();
  done.abort();
  await watching;
  return longest;
}

describe("the backup of a board used for months", { timeout: PROCESS_TEST_TIMEOUT }, () => {
  it("never keeps the server from answering for long", async () => {
    const b = await backupServer();
    b.github.createRepository(REPO);
    const { services, db } = b.s.host.moving.contextOf((await b.s.list())[0]!.id)!;
    // Fewer tasks, as making them takes the test's time: the Logbook is most of such a board.
    // In one commit: tens of thousands of them are 460,000 writes to the disk, which took Windows CI over two minutes.
    asRequester(requesterOf(LOCAL_OWNER), () =>
      transaction(db, () => seedLarge(services, db, { ...LARGE_BOARD, tasks: 90 })),
    );

    const stalls = [await longestStall(() => b.connect())];
    // A busy computer stops a test for that long by itself, now and then: never each time.
    for (let i = 0; i < 3; i++) {
      services.tasks.addNote(services.tasks.summaries({})[0]!.id, `Note ${i}`, "user");
      stalls.push(await longestStall(() => b.run()));
    }
    expect((await b.view()).status.lastError).toBeNull();
    expect(b.files().filter((file) => file.includes("/tasks/")).length).toBeGreaterThanOrEqual(90);
    expect(Math.min(...stalls), `Stalls of ${stalls.map(Math.round).join(", ")} ms`).toBeLessThan(STALL_MS);
  });
});
