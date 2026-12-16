import { afterEach, describe, expect, it } from "vitest";
import { boardsServer, stopServers } from "../test/boards.ts";
import { localCortexConfig } from "../test/serverConfig.ts";
import { seedBoards } from "./seedBoards.ts";

describe("the boards of a sandbox", () => {
  afterEach(stopServers);

  it("are one to switch to, an archived one and one that can't be opened, beside the server's first", async () => {
    // The sandbox's server: this computer's Cortex, which lets in a caller here with no credential.
    const config = localCortexConfig({}, { runner: false });
    seedBoards(config.homeDir);
    const s = await boardsServer(config);
    expect((await s.list()).map(({ name, state }) => [name, state])).toEqual([
      ["Main", "open"],
      ["Old work", "archived"],
      ["Side projects", "failed"],
      ["Personal", "open"],
    ]);
  });
});
