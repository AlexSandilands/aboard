import { afterEach, describe, expect, it, vi } from "vitest";
import { stopServers } from "../test/boards.ts";
import { commandLine } from "../test/commandLine.ts";

afterEach(stopServers);

const file = (name: string, says: string) => `---\nname: ${name}\ndescription: Looks\n---\n\n${says}\n`;

describe("skills", () => {
  it("adds, changes and deletes one only on a yes on the board, the owner's own too, with its whole text", async () => {
    const { services, own, answer } = await commandLine();
    const asked = await own("skills add", { body: file("look", "Look twice.") });
    expect(asked).toMatchObject({
      state: "waiting",
      run: { question: { title: "Add the skill look?", texts: [{ label: "look", before: null }] } },
    });
    expect(asked.run!.question!.texts![0]!.after).toContain("Look twice.");
    expect(services.skills.find("look")).toBeNull();
    const added = await answer(asked);
    expect(added.text).toContain("Added look.");
    // Whoever looks later is told what was asked, without the text.
    expect(added.run!.question!.texts).toBeUndefined();

    const body = file("look", "Look three times.");
    const change = await own("skills edit", { skill: "look", body });
    expect(change.run!.question!.texts).toEqual([
      { label: "look", before: services.skills.get("look").body, after: body },
    ]);
    await answer(change);
    expect((await own("skills show", { skill: "look" })).text).toContain("Look three times.");
    expect((await answer(await own("skills edit", { skill: "look", switch: "off" }))).text).toContain("is off");
    expect(services.skills.get("look").on).toBe(false);
    expect((await answer(await own("skills remove", { skill: "look" }))).text).toBe("Deleted look.");
    expect(services.skills.find("look")).toBeNull();
  });

  it("deletes no other skill than the one the yes was for", async () => {
    const { services, own, answer } = await commandLine();
    services.skills.add({ body: file("look", "One.") });
    const edited = await own("skills remove", { skill: "look" });
    services.skills.update("look", file("look", "Two."));
    expect((await answer(edited)).error).toContain("look was changed since this was asked");
    const replaced = await own("skills remove", { skill: "look" });
    services.skills.remove("look");
    services.skills.add({ body: file("look", "Another.") });
    expect((await answer(replaced)).error).toContain("look was changed since this was asked");
    expect(services.skills.get("look").body).toContain("Another.");
  });

  it("refuses a yes to a text that was changed since, and a change to the app's own", async () => {
    const { services, own, agent, answer } = await commandLine();
    const mine = services.skills.add({ body: file("look", "One.") });
    const asked = await agent("skills edit", { skill: "look", body: file("look", "Two.") });
    services.skills.setOn(mine.name, false);
    expect((await answer(asked)).error).toContain("was changed since this was asked");
    const builtin = services.skills.list().find((s) => s.source === "builtin")!.name;
    expect((await own("skills edit", { skill: builtin, body: "New" })).error).toContain("comes with the app");
    expect((await own("skills remove", { skill: builtin })).error).toContain("comes with the app");
    expect((await own("skills edit", { skill: builtin, switch: "on" })).error).toContain("is that way already");
    expect((await own("skills add", { body: "No name" })).error).toContain("Name the skill");
    expect((await own("skills add", { body: file("look", "Again") })).error).toContain("skills edit look");
    expect((await own("skills list")).text).toMatch(/look +off +yours/);
  });

  it("sends them to the machines, and has an agent wait only to write over what was changed there", async () => {
    const { server, services, agent, answer } = await commandLine();
    const { skillSyncs } = server.host.contexts()[0]!.integrations;
    services.skills.add({ body: file("look", "One.") });
    expect((await agent("skills sync")).error).toContain("No machine is connected");
    const machine = {
      machineId: "m",
      machineName: "engine",
      state: "synced",
      syncedAt: new Date().toISOString(),
      error: null,
      harnesses: [{ harness: "claude", path: "", installed: [], differs: ["look"], removed: [], kept: [] }],
      others: [],
    } as const;
    vi.spyOn(skillSyncs, "list").mockReturnValue([machine as never]);
    const sync = vi.spyOn(skillSyncs, "sync").mockResolvedValue(machine as never);
    const sent = await agent("skills sync");
    expect(sent.text).toContain("Sent the skills to 1 machine.");
    expect(sent.text).toContain("Changed there by hand, for Claude Code: look");
    expect(sync).toHaveBeenCalledWith("m", { overwrite: [] });
    const asked = await agent("skills sync", { overwrite: ["look"] });
    expect(asked).toMatchObject({ state: "waiting" });
    expect(sync).toHaveBeenCalledOnce();
    await answer(asked);
    expect(sync).toHaveBeenLastCalledWith("m", { overwrite: ["look"] });
  });
});

describe("suggestions", () => {
  const suggested = async () => {
    const line = await commandLine();
    const { services, agent } = line;
    services.skills.add({ body: file("look", "One.") });
    services.settings.update({
      reviewSkill: { source: "global", name: "look", path: "~/.claude/skills/look/SKILL.md" },
    });
    const { hash } = services.suggestions.read("skill:look");
    const made = await agent("suggestions write", {
      target: "skill:look",
      baseHash: hash,
      proposed: file("look", "Two."),
      rationale: "It misses the second",
    });
    expect(made.state).toBe("done");
    return line;
  };

  it("accepts one only on a yes on the board, with the text before and after", async () => {
    const { services, own, answer } = await suggested();
    expect((await own("suggestions list")).text).toContain("Suggested changes (1):");
    expect((await own("suggestions show", { target: "skill:look" })).text).toContain("Two.");
    const asked = await own("suggestions accept", { suggestion: "look" });
    expect(asked.run?.question).toMatchObject({
      body: "It misses the second",
      texts: [{ after: file("look", "Two.") }],
    });
    expect(services.skills.get("look").body).toContain("One.");
    expect((await answer(asked)).state).toBe("done");
    expect(services.skills.get("look").body).toContain("Two.");
    expect((await own("suggestions accept", { suggestion: "look" })).error).toContain("No open suggestion");
  });

  it("says so when the text changed while the yes was waited for", async () => {
    const { services, own, answer } = await suggested();
    const asked = await own("suggestions accept", { suggestion: "skill:look" });
    services.skills.update("look", file("look", "Three."));
    expect((await answer(asked)).error).toContain("changed after the agent read it");
    expect(services.skills.get("look").body).toContain("Three.");
  });

  it("rejects one at once for the owner, and on a yes for an agent", async () => {
    const { services, own, agent, answer } = await suggested();
    const asked = await agent("suggestions reject", { suggestion: "look" });
    expect(asked.state).toBe("waiting");
    await answer(asked, false);
    expect(services.suggestions.list().open).toBe(1);
    expect((await own("suggestions reject", { suggestion: "look" })).state).toBe("done");
    expect(services.suggestions.list().open).toBe(0);
  });
});
