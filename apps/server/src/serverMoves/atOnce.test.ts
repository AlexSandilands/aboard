import { expect, it } from "vitest";
import { sendAtOnce } from "./atOnce.ts";

const LIMITS = { parts: 3, bytes: 10 };
const items = (...sizes: number[]) => sizes.map((bytes, index) => ({ bytes, index }));

/** Sends that end only when told to, and what was on its way at the most. */
function held() {
  const going = new Map<number, { bytes: number; done: () => void; fail: (error: Error) => void }>();
  const started: number[] = [];
  const most = { parts: 0, bytes: 0 };
  return {
    going,
    started,
    most,
    send: (item: { bytes: number; index: number }) =>
      new Promise<void>((resolve, reject) => {
        started.push(item.index);
        const leave = (then: () => void) => () => {
          going.delete(item.index);
          then();
        };
        going.set(item.index, { bytes: item.bytes, done: leave(resolve), fail: (e) => leave(() => reject(e))() });
        most.parts = Math.max(most.parts, going.size);
        most.bytes = Math.max(
          most.bytes,
          [...going.values()].reduce((sum, g) => sum + g.bytes, 0),
        );
      }),
  };
}
const turn = () => new Promise((resolve) => setImmediate(resolve));

it("sends several at once, never more parts or bytes than the limits, and one larger than them alone", async () => {
  const at = held();
  const sent = sendAtOnce(items(1, 1, 1, 1, 6, 6, 20, 1), at.send, LIMITS, new AbortController().signal);
  expect(at.started).toEqual([0, 1, 2]);
  let besideTheLargest = -1;
  while (at.going.size > 0) {
    if (at.going.has(6)) besideTheLargest = at.going.size - 1;
    at.going.values().next().value!.done();
    await turn();
  }
  await sent;
  expect(at.started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(besideTheLargest).toBe(0);
  expect(at.most.parts).toBe(3);
  expect(at.most.bytes).toBe(20);
});

it("ends at once with the first failure or a stop, and sends nothing more, nor anything once stopped", async () => {
  const stop = new AbortController();
  const ends: [string, (at: ReturnType<typeof held>) => void][] = [
    ["gone", (at) => at.going.get(1)!.fail(new Error("gone"))],
    ["cancelled", () => stop.abort(new Error("cancelled"))],
  ];
  for (const [why, end] of ends) {
    const at = held();
    const sent = sendAtOnce(items(1, 1, 1, 1), at.send, LIMITS, stop.signal);
    end(at);
    await expect(sent).rejects.toThrow(why);
    // What was still on its way gets there: nothing follows it.
    at.going.get(0)!.done();
    await turn();
    expect({ why, started: at.started }).toEqual({ why, started: [0, 1, 2] });
  }
  const at = held();
  await expect(sendAtOnce(items(1), at.send, LIMITS, stop.signal)).rejects.toThrow("cancelled");
  expect(at.started).toEqual([]);
});
