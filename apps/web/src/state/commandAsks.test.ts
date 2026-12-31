import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pinBoard } from "~/lib/boardAddress";
import { answerCommand } from "./commandAsks";

pinBoard({ boards: [], current: "main" });

const fetched = vi.fn<typeof fetch>();
const answers = (status: number, body: unknown) =>
  fetched.mockResolvedValueOnce(
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
  );

beforeEach(() => {
  vi.stubGlobal("fetch", fetched);
  // Node 24 has no sessionStorage of its own, and `api` looks there for the board's token.
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => undefined });
});
afterEach(() => {
  fetched.mockReset();
  vi.unstubAllGlobals();
});

it("sends the owner's answer", async () => {
  answers(200, { id: "a" });
  expect(await answerCommand("a", true)).toBe("answered");
  expect(fetched.mock.calls[0]?.[1]).toMatchObject({ method: "POST", body: JSON.stringify({ yes: true }) });
});

it("tells one that came too late from one that failed", async () => {
  answers(409, { error: { code: "CONFLICT", message: "It was answered" } });
  expect(await answerCommand("a", true)).toBe("late");
  answers(500, { error: { code: "INTERNAL", message: "Broken" } });
  await expect(answerCommand("a", true)).rejects.toThrow("Broken");
});
