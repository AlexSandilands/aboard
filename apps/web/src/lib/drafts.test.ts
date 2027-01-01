import type { AppSettings, UpdateSettingsInput } from "@repo/contracts";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { unsavedWork } from "~/components/desktop/appearanceAsk.logic";
import { addRow, removeAdded, useAddingStore } from "~/components/task/adding.logic";
import { settingsWriteOptions } from "~/state/settingsWrites";
import { holdDraft, holdsDrafts } from "./drafts";

/** Saves that the test lets through or refuses, in the order they were sent. */
function saves<T>() {
  const sent: { save: (value: T) => void; refuse: () => void }[] = [];
  const send = () =>
    new Promise<T>((resolve, reject) => sent.push({ save: resolve, refuse: () => reject(new Error("no")) }));
  return { sent, send };
}
const settle = () => new Promise((resolve) => setTimeout(resolve));

describe("unsaved work on the page", () => {
  it("is there until each editor has let go of its own", () => {
    expect(holdsDrafts(null)).toBe(false);
    const plan = holdDraft();
    const theme = holdDraft();
    plan();
    plan();
    expect(holdsDrafts(null)).toBe(true);
    theme();
    expect(holdsDrafts(null)).toBe(false);
  });

  it("counts a field somebody typed in that saves only as it is left", () => {
    expect(holdsDrafts({ value: "30", defaultValue: "10" })).toBe(true);
    expect(holdsDrafts({ value: "10", defaultValue: "10" })).toBe(false);
  });

  it("counts a step added to a plan until it is saved, or the user drops it after a refusal", async () => {
    const { sent, send } = saves<void>();
    addRow("phase", "one", send);
    addRow("phase", "two", send);
    await settle();
    sent[0]!.save();
    await settle();
    // The second waited for the first, and is on its way now.
    expect(holdsDrafts(null)).toBe(true);
    sent[1]!.refuse();
    await settle();
    expect(holdsDrafts(null)).toBe(true);
    removeAdded("phase", useAddingStore.getState().rows["phase"]![0]!.key);
    expect(holdsDrafts(null)).toBe(false);
  });

  it("counts a settings save under way and the one that waits for it, until each went through or failed", async () => {
    const { sent, send } = saves<AppSettings>();
    const client = new QueryClient();
    const options = settingsWriteOptions(client, send, () => {});
    const write = (input: UpdateSettingsInput) =>
      void new MutationObserver(client, options).mutate(input).catch(() => {});
    expect(unsavedWork(client, null)).toBe(false);
    write({});
    write({});
    await settle();
    sent[0]!.save({} as AppSettings);
    await settle();
    // The second is sent only now.
    expect(sent).toHaveLength(2);
    expect(unsavedWork(client, null)).toBe(true);
    sent[1]!.refuse();
    await settle();
    expect(unsavedWork(client, null)).toBe(false);
  });
});
