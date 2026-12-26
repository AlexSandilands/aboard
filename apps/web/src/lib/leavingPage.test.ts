import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stillHere } from "./leavingPage";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("says nothing while the next page can still come, then that this one stayed", async () => {
  const heard = vi.fn<(back: boolean) => void>();
  void stillHere(new EventTarget()).then(heard);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(heard).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(heard).toHaveBeenCalledExactlyOnceWith(false);
});

it("knows a page the user came back to", async () => {
  const page = new EventTarget();
  const here = stillHere(page);
  page.dispatchEvent(new Event("pageshow"));
  expect(await here).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
