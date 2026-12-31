import type { MachinePick } from "@repo/contracts";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { machinePickQuery, pickBy } from "./queries";

// The worker's files share their modules: one loaded before would keep the real module, or that file's mock of it.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => vi.fn<(path: string) => Promise<{ pick: MachinePick }>>());
vi.mock("~/lib/api", async (original) => ({ ...(await original<object>()), api }));

const pick = (name: string): MachinePick => ({ machineId: name, name, reason: "the most free slots", runnersUp: [] });

it("never shows the pick made for another choice, while the new one is read", async () => {
  const client = new QueryClient();
  const answers: Array<(answer: { pick: MachinePick }) => void> = [];
  api.mockImplementation(() => new Promise((answer) => answers.push(answer)));
  const observer = new QueryObserver(client, machinePickQuery("t1", "any"));
  const stop = observer.subscribe(() => {});
  answers[0]!({ pick: pick("shuttle") });
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(pick("shuttle")));

  observer.setOptions(machinePickQuery("t1", "except:shuttle"));
  expect(observer.getCurrentResult().data).toBeUndefined();
  expect(answers).toHaveLength(2);
  answers[1]!({ pick: pick("engine") });
  await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual(pick("engine")));

  // From one list to another as well.
  observer.setOptions(machinePickQuery("t1", "only:bridge,shuttle"));
  expect(observer.getCurrentResult().data).toBeUndefined();
  stop();
});

it("asks nothing for a task the board picks no machine for", () => {
  api.mockClear();
  const stop = new QueryObserver(new QueryClient(), machinePickQuery("t1", null)).subscribe(() => {});
  expect(api).not.toHaveBeenCalled();
  stop();
});

it("takes a card's pick out of those read together only when it was made by the choice the card shows", () => {
  const picks = { t1: { by: "any", pick: pick("shuttle") } };
  expect(pickBy(picks, "t1", "any")).toEqual(pick("shuttle"));
  expect(pickBy(picks, "t1", "except:shuttle")).toBeNull();
  expect(pickBy(picks, "t2", "any")).toBeNull();
});
