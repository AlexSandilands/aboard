import { brandEnv } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { boardsAt } from "./localBoards.ts";

// The desktop app's board server, which a runner on the same computer reaches over HTTP.

describe("boardsAt", () => {
  it("asks with the runner's token, and says what is missing when the server wants another", async () => {
    const seen: Array<Record<string, string>> = [];
    const answer = (status: number, body: unknown) => async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string>);
      return Response.json(body, { status });
    };
    const url = "http://127.0.0.1:4317";

    const boards = boardsAt(url, "the-token", answer(200, { boards: [], current: "abcd1234", canManage: true }));
    expect(await boards.list()).toEqual([]);
    expect(seen[0]).toMatchObject({ origin: url, authorization: "Bearer the-token" });

    const refused = { error: { code: "VALIDATION", message: "Unauthorized" } };
    await expect(boardsAt(url, null, answer(401, refused)).list()).rejects.toThrow(
      `this machine has none: start it with the same ${brandEnv("TOKEN")}`,
    );
    expect(seen[1]).not.toHaveProperty("authorization");
    await expect(boardsAt(url, "old", answer(401, refused)).create({ name: "Errands", color: 1 })).rejects.toThrow(
      "this machine has another",
    );
  });
});
