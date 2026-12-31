import type { DesktopPageAsk } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { createPageAsk } from "./pageAsk.ts";

const LOOK = { settings: [], card: [] };

function setup(sends = true) {
  const sent: DesktopPageAsk[] = [];
  const page = createPageAsk({
    waitMs: 30,
    send: (asked) => {
      if (sends) sent.push(asked);
      return sends;
    },
  });
  return { page, sent };
}

describe("asking the page about the look", () => {
  it("gives each ask its own answer, whatever order they come in", async () => {
    const { page, sent } = setup();
    const first = page.ask({ command: "app look", args: {} });
    const second = page.ask({ command: "app look", args: { contrast: 900 } });
    page.answered({ id: sent[1]!.id, answer: { ok: false, error: "Contrast goes from 50 to 200." } });
    page.answered({ id: sent[0]!.id, answer: { ok: true, data: LOOK } });
    expect(await first).toEqual({ ok: true, data: LOOK });
    expect(await second).toEqual({ ok: false, code: "REFUSED", error: "Contrast goes from 50 to 200." });
  });

  it("asks a page that loads meanwhile again, and nothing that was answered", async () => {
    const { page, sent } = setup();
    const first = page.ask({ command: "app look", args: {} });
    page.answered({ id: sent[0]!.id, answer: { ok: true, data: LOOK } });
    await first;
    const second = page.ask({ command: "app look", args: {} });
    // The page it went to is gone, with the ask.
    page.loaded();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toEqual(sent[1]);
    page.answered({ id: sent[2]!.id, answer: { ok: true, data: LOOK } });
    expect(await second).toMatchObject({ ok: true });
  });

  it("asks whether the page can go, and takes no other answer for a yes", async () => {
    const { page, sent } = setup();
    const leave = page.ask({ command: "leave" });
    page.answered({ id: sent[0]!.id, answer: { ok: true, data: { unsaved: true } } });
    expect(await leave).toEqual({ ok: true, data: { unsaved: true } });
    const odd = page.ask({ command: "leave" });
    page.answered({ id: sent[1]!.id, answer: { ok: true, data: LOOK } });
    expect(await odd).toMatchObject({ ok: false, code: "NOT_UNDERSTOOD" });
  });

  it("says so at once when no board is on screen", async () => {
    expect(await setup(false).page.ask({ command: "app theme", args: {} })).toMatchObject({ code: "NO_PAGE" });
  });

  it("gives up on a page that doesn't answer, and on one that answers something else", async () => {
    const { page, sent } = setup();
    const silent = page.ask({ command: "app theme", args: {} });
    page.answered("hello");
    page.answered({ id: "another", answer: { ok: true, data: LOOK } });
    expect(await silent).toMatchObject({ code: "NO_ANSWER" });
    const odd = page.ask({ command: "app theme", args: {} });
    page.answered({ id: sent[1]!.id, answer: { ok: true, data: { mode: "sepia" } } });
    expect(await odd).toMatchObject({ code: "NOT_UNDERSTOOD" });
  });
});
