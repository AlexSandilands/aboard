import type { CommandRun } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { askFacts, isWeighty, runsOut } from "./commandAskDialog.logic";
import { askedBy, commandAskPopup, newCommandAsks, popupAsk } from "./commandAsks.logic";

const NOW = new Date("2026-12-15T12:00:00.000Z");

const ask = (over: Partial<CommandRun> = {}): CommandRun => ({
  id: "abcd2345",
  command: "boards archive",
  args: { board: "personal" },
  board: null,
  by: { agent: true, name: "claude-code on engine" },
  state: "waiting",
  question: {
    title: "Archive the board “Personal”?",
    body: "It becomes read-only.",
    facts: [{ label: "Board", value: "Personal" }],
    yes: "Archive board",
  },
  createdAt: "2026-12-15T11:55:00.000Z",
  expiresAt: "2026-12-15T12:12:00.000Z",
  answeredAt: null,
  answeredBy: null,
  endedAt: null,
  error: null,
  ...over,
});

describe("requests for a yes", () => {
  it("pop up once, and not for those that waited before the page opened", () => {
    const opened = newCommandAsks(null, [ask({ id: "a" })]);
    expect(opened.fresh).toEqual([]);
    const next = newCommandAsks(opened.known, [ask({ id: "a" }), ask({ id: "b" })]);
    expect(next.fresh.map(({ id }) => id)).toEqual(["b"]);
    expect(newCommandAsks(next.known, [ask({ id: "a" }), ask({ id: "b" })]).fresh).toEqual([]);
  });

  it("are found again from their pop-up, which no other pop-up is taken for", () => {
    const popup = commandAskPopup(ask());
    expect(popup).toMatchObject({ title: "Archive the board “Personal”?", taskId: null });
    expect(popupAsk(popup.id)).toBe("abcd2345");
    expect(popupAsk("manage-ask b1 2026")).toBeNull();
  });

  it("say whether an agent asks", () => {
    expect(askedBy(ask())).toBe("claude-code on engine, an agent");
    expect(askedBy(ask({ by: { agent: false, name: "shuttle" } }))).toBe("shuttle");
  });
});

describe("the window", () => {
  it("lists what the command is about, who asks, what they typed and how long it waits", () => {
    expect(askFacts(ask(), NOW)).toEqual([
      { label: "Board", value: "Personal" },
      { label: "Asked by", value: "claude-code on engine, an agent" },
      { label: "Command", value: "aboard boards archive personal", code: true },
      { label: "Runs out", value: "in 12 minutes" },
    ]);
  });

  it("leaves a text out of the command where it is shown in full below", () => {
    const args = { skill: "look", body: "---\nname: look\n---\nLook twice." };
    const command = (question: CommandRun["question"]) =>
      askFacts(ask({ command: "skills edit", args, question }), NOW).find(({ code }) => code)?.value;
    const { question } = ask();
    const texts = [{ label: "look", before: null, after: args.body }];
    expect(command({ ...question!, texts })).toBe('aboard skills edit look --body "…"');
    expect(command(question)).toContain("Look twice.");
  });

  it("still shows a command this version doesn't know", () => {
    expect(askFacts(ask({ command: "boards fly", question: null }), NOW)[1]?.value).toBe("aboard boards fly");
  });

  it("counts whole minutes, and never below one", () => {
    expect(runsOut("2026-12-15T13:00:00.000Z", NOW)).toBe("in an hour");
    expect(runsOut("2026-12-15T12:01:30.000Z", NOW)).toBe("in 2 minutes");
    expect(runsOut("2026-12-15T11:59:00.000Z", NOW)).toBe("in less than a minute");
  });

  it("weighs what waits for a yes whoever asks", () => {
    expect(isWeighty(ask({ command: "boards delete", question: null }))).toBe(true);
    expect(isWeighty(ask({ command: "boards archive" }))).toBe(false);
    // One setting is weightier than another.
    const { question } = ask();
    expect(isWeighty(ask({ command: "settings set" }))).toBe(false);
    expect(isWeighty(ask({ command: "settings set", question: { ...question!, always: true } }))).toBe(true);
  });
});
