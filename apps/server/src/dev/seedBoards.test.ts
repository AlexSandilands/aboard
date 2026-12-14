import { afterEach, describe, expect, it } from "vitest";
import { boardsServer, stopServers } from "../test/boards.ts";
import { serverConfig } from "../test/serverConfig.ts";
import { seedBoards } from "./seedBoards.ts";

describe("the boards of a sandbox", () => {
  afterEach(stopServers);

  it("are one to switch to, an archived one and one that can't be opened, beside the server's first", async () => {
    const config = serverConfig();
    seedBoards(config.homeDir, { empty: true });
    const s = await boardsServer(config);
    expect((await s.list()).map(({ name, state }) => [name, state])).toEqual([
      ["Main", "open"],
      ["Old work", "archived"],
      ["Side projects", "failed"],
      ["Personal", "open"],
    ]);
  });
});
